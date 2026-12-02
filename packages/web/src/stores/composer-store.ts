// Composer state store.
//
// Holds the staged-attachments list + the registered draft transforms
// so plugin components (anywhere in the tree) and the ChatInput share
// a single source of truth.
//
// We keep this in zustand rather than a plain React context because
// (a) plugin components and the ChatInput live in unrelated subtrees
//     under ChatLayout, and re-rendering them coherently from a
//     context provider further up requires careful memoisation;
// (b) `submitWithTransforms()` and `disableSend` are called from
//     non-React code paths (the chat-store action that ultimately
//     runs WebSocket sends), and a hook-free getter is convenient.

import { create } from "zustand";
import type {
  Attachment,
  ComposerApi,
  DraftTransform,
} from "@tianshu-ai/plugin-sdk/client";

/** A piece of context pinned to the composer — the agent receives it
 *  as a prefix block so it knows what the user is referring to. */
export interface PinnedContext {
  id: string;
  /**
   * What the pinned item is. `contact` exists because a messenger
   * contact is not a task: the chip renders with a people icon, and the
   * prompt block says "contact", which is what tells the model that
   * send_message is the relevant tool rather than a task operation.
   */
  /**
   * What the pinned item is. Each kind has its own instruction block in
   * `buildContextPrefix` (the model needs to know whether it is being
   * asked to read a file, act on a task, or message someone) and its
   * own chip style in the bubble.
   */
  kind:
    | "task"
    | "message"
    | "file"
    | "folder"
    | "contact"
    | "worker"
    | "board"
    | "datasource";
  label: string;
  /** Short summary injected into the prompt prefix. */
  summary: string;
}

interface ComposerState {
  attachments: Attachment[];
  /** Registered draft transforms in registration order. */
  transforms: DraftTransform[];
  /** Monotonic counter for attachment ids. Reset on clearAll(). */
  _nextId: number;
  /** Pinned context items — the agent sees these as a reference block. */
  pinnedContexts: PinnedContext[];

  // ── mutations exposed via the public API ──
  addAttachment: (a: Omit<Attachment, "id">) => string;
  updateAttachment: (
    id: string,
    patch: Partial<Omit<Attachment, "id">>,
  ) => void;
  removeAttachment: (id: string) => void;
  registerDraftTransform: (fn: DraftTransform) => () => void;
  pinContext: (ctx: PinnedContext) => void;
  unpinContext: (id: string) => void;
  clearPinnedContexts: () => void;

  // ── helpers used by ChatInput ──
  clearAll: () => void;
  /** Build a prefix string from all pinned contexts for injection into the prompt. */
  buildContextPrefix: () => string;
  /** The prefix as the USER should see it: pinned items as compact
   *  mentions ("@张三"), never the instructions that go to the model.
   *  Empty when nothing is pinned. */
  buildDisplayPrefix: () => string;
  /**
   * True if the composer should refuse to send because at least one
   * attachment has not finished uploading. Errored attachments do
   * **not** block — the user can remove them or send anyway.
   */
  hasPending: () => boolean;
  /**
   * Run the user's draft text through all registered transforms in
   * order. Returns the final text. Skips transforms when there are
   * no attachments AND no transforms (fast path).
   */
  applyTransforms: (text: string) => Promise<string>;
}

function shortId(n: number): string {
  return `att-${n.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export const useComposerStore = create<ComposerState>((set, get) => ({
  attachments: [],
  transforms: [],
  _nextId: 1,

  addAttachment: (a) => {
    const n = get()._nextId;
    const id = shortId(n);
    set((s) => ({
      _nextId: s._nextId + 1,
      attachments: [...s.attachments, { ...a, id }],
    }));
    return id;
  },

  updateAttachment: (id, patch) =>
    set((s) => {
      const idx = s.attachments.findIndex((a) => a.id === id);
      if (idx < 0) return {};
      const next = s.attachments.slice();
      next[idx] = { ...next[idx]!, ...patch };
      return { attachments: next };
    }),

  removeAttachment: (id) =>
    set((s) => ({ attachments: s.attachments.filter((a) => a.id !== id) })),

  registerDraftTransform: (fn) => {
    // Idempotent: don't double-register the same fn (e.g. across HMR
    // re-runs of a plugin's effect).
    set((s) =>
      s.transforms.includes(fn) ? {} : { transforms: [...s.transforms, fn] },
    );
    return () => {
      set((s) => ({ transforms: s.transforms.filter((t) => t !== fn) }));
    };
  },

  pinnedContexts: [],

  pinContext: (ctx) =>
    set((s) => {
      if (s.pinnedContexts.some((c) => c.id === ctx.id)) return {};
      return { pinnedContexts: [...s.pinnedContexts, ctx] };
    }),

  unpinContext: (id) =>
    set((s) => ({ pinnedContexts: s.pinnedContexts.filter((c) => c.id !== id) })),

  clearPinnedContexts: () => set({ pinnedContexts: [] }),

  clearAll: () => set({ attachments: [], pinnedContexts: [] }),

  buildContextPrefix: () => {
    const { pinnedContexts } = get();
    if (pinnedContexts.length === 0) return "";
    const blocks = pinnedContexts.map((c) => {
      // A contact is an ACTION, not background: the user wrote the
      // message *to* that contact. Wrapping it in [pinned …] made the
      // model read it as reference material and ask questions instead
      // of delivering anything.
      if (c.kind === "contact") {
        const name = c.label.replace(/^@/, "");
        return [
          `<send-to contact="${name}">`,
          `The user's message below is addressed to ${name}.`,
          `Deliver it with send_message(to="${name}", message=<the user's message>).`,
          `Do not answer the message yourself, and do not add content the user did not write.`,
          `</send-to>`,
        ].join("\n");
      }
      return `[pinned ${c.kind}: ${c.label}]\n${c.summary}\n[/pinned]`;
    });
    return blocks.join("\n") + "\n\n";
  },

  buildDisplayPrefix: () => {
    const { pinnedContexts } = get();
    if (pinnedContexts.length === 0) return "";
    // The persisted/echoed text has to keep enough structure for the
    // bubble to rebuild its chips, but must not contain the instruction
    // blocks the model needs (<send-to …>).
    //
    //   contact   → "@张三"        (already human-readable)
    //   everything → the [pinned …] block, which MessageBubble's
    //                extractPinnedContext turns back into a chip
    //
    // Emitting only the label (the previous behaviour) produced a bare
    // "workbuddy_ui.png" with no chip — nothing for the extractor to
    // find.
    // Every kind, contact included, uses the [pinned …] shape:
    // MessageBubble's extractPinnedContext already understands it and
    // turns it back into a chip. Emitting a bare "@张三" for contacts
    // gave the extractor nothing to match, so that bubble rendered as
    // plain text while a pinned file rendered as a chip.
    //
    // The instruction block the model needs (<send-to …>) stays out —
    // it is scaffolding, and the chip carries the same information.
    const blocks = pinnedContexts.map(
      (c) => `[pinned ${c.kind}: ${c.label}]\n${c.summary}\n[/pinned]`,
    );
    return blocks.join("\n") + "\n\n";
  },

  hasPending: () => get().attachments.some((a) => a.status === "uploading"),

  applyTransforms: async (text) => {
    const { transforms, attachments } = get();
    if (transforms.length === 0) return text;
    // Only pass ready attachments to transforms — errored ones the
    // user explicitly chose to ignore by sending. We deliberately
    // include them only via the hasPending() gate, not the payload.
    const ready = attachments.filter((a) => a.status === "ready");
    let acc = text;
    for (const t of transforms) {
      acc = await t(acc, ready);
    }
    return acc;
  },
}));

/** Stable accessor that mirrors `ComposerApi` for `useComposer()`. */
export function getComposerApi(): ComposerApi {
  const s = useComposerStore.getState();
  return {
    get attachments() {
      return useComposerStore.getState().attachments;
    },
    addAttachment: s.addAttachment,
    updateAttachment: s.updateAttachment,
    removeAttachment: s.removeAttachment,
    registerDraftTransform: s.registerDraftTransform,
  };
}

// Expose to plugins (workboard etc.) for pinContext integration.
(window as any).__tianshuComposerStore = useComposerStore;
