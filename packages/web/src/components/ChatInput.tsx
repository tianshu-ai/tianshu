import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Send, Square, Upload, X } from "lucide-react";
import { useChatStore } from "../stores/chat-store";
import { tianshuWs } from "../lib/ws";
import { useComposerStore } from "../stores/composer-store";
import { MessageQueue } from "./MessageQueue";
import { useVoiceInput } from "../hooks/useVoiceInput";
import { useVoiceMode } from "../hooks/useVoiceMode";
import ModelSelector from "./ModelSelector";
import ContextRing from "./ContextRing";
import PluginComposerActions from "./PluginComposerActions";
import ComposerAttachments from "./ComposerAttachments";
import type { WireAttachment } from "../types/chat";
import { useT } from "../hooks/useT";
import AtMentionPopup from "./AtMentionPopup";
import PinnedContextChips from "./PinnedContextChips";
import SlashCommandPopup from "./SlashCommandPopup";
import RecompactPicker from "./RecompactPicker";

/**
 * Bottom composer.
 *
 * Voice input: click mic or hold Alt+V (push-to-talk).
 * - Click: toggle record on/off
 * - Hold Alt+V: record while held, release → transcribe
 */
export default function ChatInput() {
  const t = useT();
  const isStreaming = useChatStore((s) => s.isStreaming);
  const awaitingResponse = useChatStore((s) => s._awaitingResponse);
  const activeInteraction = useChatStore((s) => s.activeInteraction);
  // When an ask_user interaction is pending, the agent loop is
  // suspended (isStreaming=true) but the user should still be able
  // to type a free-form answer. Treat it as "not streaming" for
  // the composer's disabled/send logic.
  // Also treat _awaitingResponse (prompt sent, no stream_start yet)
  // as streaming — covers the WS reconnect window where the prompt
  // was re-sent from the outgoing queue but stream_start hasn't
  // arrived yet.
  const effectiveStreaming = (isStreaming || awaitingResponse) && !activeInteraction;
  const isCompacting = useChatStore((s) => s.isCompacting);
  const sendPrompt = useChatStore((s) => s.sendPrompt);
  const abort = useChatStore((s) => s.abort);

  // Yu, 2026-09-19: voice mode piggy-backs on each prompt so the
  // server can inject a system-prompt fragment asking tianshu to
  // append a <voice_summary>...</voice_summary> block. Sent per-
  // turn so a user can toggle mid-conversation and see the effect
  // on the very next reply without re-negotiating anything.
  const voiceEnabled = useVoiceMode().enabled;

  const attachmentCount = useComposerStore((s) => s.attachments.length);
  const hasPending = useComposerStore((s) => s.hasPending());
  const applyTransforms = useComposerStore((s) => s.applyTransforms);
  const clearAll = useComposerStore((s) => s.clearAll);

  const [draft, setDraft] = useState("");
  const [selectedTags, setSelectedTags] = useState<{ label: string; value: string }[]>([]);
  const [atMention, setAtMention] = useState<{ active: boolean; filter: string; startPos: number }>({ active: false, filter: "", startPos: 0 });
  const [slashCmd, setSlashCmd] = useState<{ active: boolean; filter: string }>({ active: false, filter: "" });
  const [recompactOpen, setRecompactOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingSendRef = useRef<string | null>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const addAtt = useComposerStore((s) => s.addAttachment);
  const updateAtt = useComposerStore((s) => s.updateAttachment);

  // ── Drag & drop onto composer ────────────────────────────
  useEffect(() => {
    const zone = dropZoneRef.current;
    if (!zone) return;
    let counter = 0;
    const enter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      counter++;
      if (counter === 1) setDragActive(true);
    };
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    };
    const leave = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      counter--;
      if (counter <= 0) { counter = 0; setDragActive(false); }
    };
    const drop = (e: DragEvent) => {
      counter = 0;
      setDragActive(false);
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      for (const file of Array.from(e.dataTransfer.files)) {
        const MAX = 50 * 1024 * 1024;
        if (file.size > MAX) {
          addAtt({ name: file.name, size: file.size, status: "error", error: `Exceeds ${MAX / 1024 / 1024} MB`, mimeType: file.type || "application/octet-stream" });
          continue;
        }
        const id = addAtt({ name: file.name, size: file.size, status: "uploading", mimeType: file.type || "application/octet-stream" });
        void (async () => {
          try {
            const resp = await fetch("/api/p/files/upload", {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
              body: file,
            });
            if (!resp.ok) {
              updateAtt(id, { status: "error", error: `${resp.status}: ${(await resp.text()).slice(0, 200)}` });
              return;
            }
            const json = (await resp.json()) as { path: string; size: number };
            updateAtt(id, { status: "ready", path: json.path, size: json.size });
          } catch (err) {
            updateAtt(id, { status: "error", error: err instanceof Error ? err.message : String(err) });
          }
        })();
      }
    };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", over);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    return () => {
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", over);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
    };
  }, [addAtt, updateAtt]);
  const pendingDraft = useChatStore((s) => s.pendingDraft);

  // Consume pendingDraft from InteractionButtons
  useEffect(() => {
    if (pendingDraft !== null) {
      if (typeof pendingDraft === "string") {
        setDraft(pendingDraft);
      } else {
        // Object form: add as tag chip, send value on submit
        setSelectedTags((prev) => {
          // Toggle: if already selected, remove it
          const exists = prev.some((t) => t.value === pendingDraft.send);
          if (exists) return prev.filter((t) => t.value !== pendingDraft.send);
          return [...prev, { label: pendingDraft.display, value: pendingDraft.send }];
        });
        pendingSendRef.current = null; // will be built from tags on send
      }
      useChatStore.setState({ pendingDraft: null });
      ref.current?.focus();
    }
  }, [pendingDraft]);
  const pttRef = useRef(false); // push-to-talk active

  // ── Voice input (server-side ASR) ────────────────────────
  const onVoiceResult = useCallback((text: string) => {
    setDraft((prev) => (prev ? prev + " " + text : text));
  }, []);
  const { recording, toggle: toggleVoice, voiceLoading, available: asrAvailable, shortcut } = useVoiceInput(onVoiceResult);

  // ── Push-to-talk: Alt+V ──────────────────────────────────
  useEffect(() => {
    // Parse shortcut like "ctrl+shift+m" into modifier checks
    const parts = shortcut.toLowerCase().split("+").map((s) => s.trim());
    const needCtrl = parts.includes("ctrl");
    const needShift = parts.includes("shift");
    const needAlt = parts.includes("alt");
    const needMeta = parts.includes("meta") || parts.includes("cmd");
    const mainKey = parts.find((p) => !["ctrl", "shift", "alt", "meta", "cmd"].includes(p)) || "m";

    const matchesShortcut = (e: KeyboardEvent) =>
      e.key.toLowerCase() === mainKey &&
      e.ctrlKey === needCtrl &&
      e.shiftKey === needShift &&
      e.altKey === needAlt &&
      e.metaKey === needMeta;

    const onKeyDown = (e: KeyboardEvent) => {
      if (matchesShortcut(e) && asrAvailable && !pttRef.current && !recording && !voiceLoading) {
        e.preventDefault();
        pttRef.current = true;
        void toggleVoice();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (pttRef.current && recording &&
        (e.key.toLowerCase() === mainKey || e.key === "Control" || e.key === "Shift" || e.key === "Alt" || e.key === "Meta")
      ) {
        e.preventDefault();
        pttRef.current = false;
        void toggleVoice();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [recording, voiceLoading, toggleVoice, shortcut, asrAvailable]);

  // auto-resize textarea
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft]);

  // Whether the user has typed text that can be sent as a follow-up
  // during an active agent turn.
  const canFollowUp = effectiveStreaming && draft.trim().length > 0;

  const sendAllowed = (() => {
    if (canFollowUp) return true;
    if (effectiveStreaming) return false; // stop button handles abort
    if (isCompacting) return false;
    if (submitting) return false;
    if (hasPending) return false;
    return draft.trim().length > 0 || attachmentCount > 0 || selectedTags.length > 0;
  })();

  const submit = async () => {
    // Message queue: when the agent is mid-turn, messages go into
    // the pending queue instead of being sent immediately. The user
    // sees them in the queue UI above the composer, NOT in the chat.
    // No optimistic insert — the message appears in chat only when
    // the server actually sends it to the agent (via drain or send-now).
    if (canFollowUp) {
      const trimmed = draft.trimEnd();
      if (!trimmed) return;
      const contextPrefix = useComposerStore.getState().buildContextPrefix();
      const readyFU = useComposerStore.getState().attachments.filter((a) => a.status === "ready" && !!a.path);
      const wireFU: WireAttachment[] = readyFU.map((a) => ({
        path: a.path!, mimeType: a.mimeType ?? "application/octet-stream", name: a.name, size: a.size,
      }));
      // Same split as the normal send path: `content` carries the
      // scaffolding the model needs, `displayText` is what the user
      // typed. Without it the queued bubble renders "<send-to …>"
      // verbatim until the server's echo replaces it.
      const fuDisplayPrefix = useComposerStore.getState().buildDisplayPrefix();
      const fuDisplayText = (fuDisplayPrefix + trimmed).trim();
      tianshuWs.send({
        type: "follow_up",
        content: contextPrefix + trimmed,
        ...(fuDisplayText ? { displayText: fuDisplayText } : {}),
        ...(wireFU.length > 0 ? { attachments: wireFU } : {}),
      } as any);
      setDraft("");
      useComposerStore.getState().clearPinnedContexts();
      useComposerStore.getState().clearAll();
      return;
    }
    if (effectiveStreaming) return; // shouldn't reach here
    if (submitting || hasPending) return;
    const trimmed = draft.trimEnd();
    if (!trimmed && attachmentCount === 0 && selectedTags.length === 0) return;

    // If there's a pending ask_user interaction, resolve it with
    // the user's free-form text instead of sending a normal prompt.
    if (activeInteraction) {
      // Combine tag values + free-form text
      const tagValues = selectedTags.map((t) => t.value).join(", ");
      const responseValue = tagValues
        ? (trimmed ? `${tagValues}, ${trimmed}` : tagValues)
        : trimmed;
      tianshuWs.send({
        type: "interaction_response",
        id: activeInteraction.id,
        value: responseValue,
      });
      useChatStore.setState({ activeInteraction: null });
      setSelectedTags([]);
      setDraft("");
      return;
    }

    // /recompact opens the picker instead of sending
    if (trimmed === "/recompact") {
      setDraft("");
      setRecompactOpen(true);
      return;
    }

    setSubmitting(true);
    try {
      const contextPrefix = useComposerStore.getState().buildContextPrefix();
      const finalText = await applyTransforms(contextPrefix + trimmed);
      const ready = useComposerStore.getState().attachments.filter((a) => a.status === "ready" && !!a.path);
      const wire: WireAttachment[] = ready.map((a) => ({
        path: a.path!, mimeType: a.mimeType ?? "application/octet-stream", name: a.name, size: a.size,
      }));
      // Build text to send: tags (values) + draft text
      const tagValues = selectedTags.map((t) => t.value).join(", ");
      const textToSend = tagValues
        ? (finalText.trim() ? `${tagValues}, ${finalText}` : tagValues)
        : finalText;
      // What the user sees in their own bubble: the pinned items as
      // compact mentions ("@张三"), then their text. The contextPrefix
      // the model receives is scaffolding and stays out of the UI —
      // otherwise "<send-to contact=…>" shows up in the middle of a
      // message the user only meant as "@张三 今天天气怎么样".
      const displayPrefix = useComposerStore.getState().buildDisplayPrefix();
      const displayText = (displayPrefix + (trimmed || "")).trim() ||
        (wire.length > 0 ? "" : tagValues);
      if (textToSend.trim().length > 0 || wire.length > 0) {
        sendPrompt(
          textToSend,
          wire.length > 0 ? wire : undefined,
          {
            ...(voiceEnabled ? { voiceMode: true } : {}),
            ...(displayText ? { displayText } : {}),
          },
        );
      }
      setSelectedTags([]);
      setDraft("");
      clearAll();
    } finally {
      setSubmitting(false);
    }
  };

  // Voice button title with shortcut hint
  const isMac = navigator.platform?.startsWith("Mac") || navigator.userAgent?.includes("Mac");
  const displayShortcut = shortcut
    .replace(/ctrl/i, isMac ? "⌃" : "Ctrl")
    .replace(/shift/i, isMac ? "⇧" : "Shift")
    .replace(/alt/i, isMac ? "⌥" : "Alt")
    .replace(/meta|cmd/i, isMac ? "⌘" : "Win")
    .replace(/\+/g, isMac ? "" : "+")
    .toUpperCase();
  const voiceTitle = recording
    ? t("chat.stopListening")
    : voiceLoading
      ? t("chat.transcribing")
      : `${t("chat.voiceInput")} (${displayShortcut})`;

  return (
    <div
      className={
        voiceEnabled
          ? "border-t border-border-subtle bg-bg-base px-6 py-5"
          : "border-t border-border-subtle bg-bg-base px-4 py-3"
      }
    >
      <div
        ref={dropZoneRef}
        className={
          voiceEnabled
            ? `relative mx-auto flex max-w-5xl flex-col gap-3 rounded-3xl border bg-bg-surface/80 backdrop-blur-sm p-5 focus-within:border-accent transition-colors duration-150 ${
                dragActive ? "border-brand-400 bg-brand-500/5" : "border-border-default"
              }`
            : `relative mx-auto flex max-w-3xl flex-col gap-2 rounded-2xl border bg-bg-surface/80 backdrop-blur-sm p-3 focus-within:border-accent transition-colors duration-150 ${
                dragActive ? "border-brand-400 bg-brand-500/5" : "border-border-default"
              }`
        }
      >
        {/* Drop overlay inside composer */}
        <div
          className={`absolute inset-0 z-10 flex flex-col items-center justify-center rounded-2xl transition-all duration-200 pointer-events-none ${
            dragActive ? "opacity-100 scale-100" : "opacity-0 scale-95"
          }`}
          style={{ transitionProperty: "opacity, transform" }}
        >
          <div className="absolute inset-0 rounded-2xl bg-bg-elevated/90 backdrop-blur-sm" />
          <div className="absolute inset-1 rounded-xl border-2 border-dashed border-brand-400/60 animate-pulse" />
          <div className="relative flex flex-col items-center gap-2">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-500/15 animate-bounce" style={{ animationDuration: "1.5s" }}>
              <Upload size={20} className="text-brand-400" />
            </div>
            <div className="text-center">
              <div className="text-sm font-semibold text-fg-default">{t("chat.dropFiles")}</div>
              <div className="mt-0.5 text-xs text-fg-faint">{t("chat.dropFilesHint")}</div>
            </div>
          </div>
        </div>
        <MessageQueue />
        <ComposerAttachments />
                <PinnedContextChips />
        {/* Compacting overlay */}
        {isCompacting && (
          <div className="absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-bg-elevated/80 backdrop-blur-sm">
            <div className="flex items-center gap-2 text-sm text-fg-muted">
              <Loader2 size={16} className="animate-spin" />
              <span>{t("chat.compacting")}</span>
            </div>
          </div>
        )}
        <div className="relative">
          <AtMentionPopup
            active={atMention.active}
            filter={atMention.filter}
            onClose={() => { setAtMention({ active: false, filter: "", startPos: 0 }); ref.current?.focus(); }}
            onAccept={() => {
              // Remove the "@..." text from draft
              const before = draft.slice(0, atMention.startPos);
              const afterAt = draft.slice(atMention.startPos);
              const cleaned = afterAt.replace(/^@[^@\s]*\s?/, "");
              setDraft(before + cleaned);
              setAtMention({ active: false, filter: "", startPos: 0 });
              ref.current?.focus();
            }}
            anchorRef={ref as React.RefObject<HTMLElement | null>}
          />
          <SlashCommandPopup
            active={slashCmd.active}
            filter={slashCmd.filter}
            onSelect={(cmd) => {
              if (cmd === "/recompact") {
                setDraft("");
                setSlashCmd({ active: false, filter: "" });
                setRecompactOpen(true);
              } else {
                setDraft(cmd);
                setSlashCmd({ active: false, filter: "" });
              }
              ref.current?.focus();
            }}
            onClose={() => { setSlashCmd({ active: false, filter: "" }); ref.current?.focus(); }}
            anchorRef={ref as React.RefObject<HTMLElement | null>}
          />
          <RecompactPicker
            active={recompactOpen}
            onClose={() => { setRecompactOpen(false); ref.current?.focus(); }}
            anchorRef={ref as React.RefObject<HTMLElement | null>}
          />
        </div>
        {selectedTags.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2 pb-1">
            {selectedTags.map((tag) => (
              <span
                key={tag.value}
                className="inline-flex items-center gap-1 rounded-full bg-accent/15 border border-accent/30 px-2.5 py-0.5 text-xs font-medium text-accent"
              >
                {tag.label}
                <button
                  type="button"
                  onClick={() => setSelectedTags((prev) => prev.filter((t) => t.value !== tag.value))}
                  className="ml-0.5 rounded-full p-0.5 hover:bg-accent/20 transition-colors"
                >
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ref}
          value={draft}
          onChange={(e) => {
            const val = e.target.value;
            setDraft(val);
            // Detect @ trigger
            const pos = e.target.selectionStart ?? val.length;
            const before = val.slice(0, pos);
            const atMatch = before.match(/@([^@\s]*)$/);
            if (atMatch) {
              setAtMention({ active: true, filter: atMatch[1] ?? "", startPos: before.length - atMatch[0].length });
            } else if (atMention.active) {
              setAtMention({ active: false, filter: "", startPos: 0 });
            }
            // Detect / command trigger: only at the start of input
            const slashMatch = val.match(/^\/([a-z]*)$/);
            if (slashMatch) {
              setSlashCmd({ active: true, filter: slashMatch[1] ?? "" });
            } else if (slashCmd.active) {
              setSlashCmd({ active: false, filter: "" });
            }
          }}
          onKeyDown={(e) => {
            // Don't submit while @ popup is open
            if ((atMention.active || slashCmd.active) && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) return;
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void submit();
            }
          }}
          disabled={isCompacting}
          rows={1}
          placeholder={
            recording
              ? t("chat.recording")
              : t("chat.placeholder")
          }
          className={
            voiceEnabled
              ? "resize-none bg-transparent text-xl leading-relaxed text-fg-default placeholder:text-fg-faint focus:outline-none sm:text-2xl"
              : "min-h-[28px] resize-none bg-transparent text-[14px] leading-relaxed text-fg-default placeholder:text-fg-faint focus:outline-none"
          }
        />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1">
            <PluginComposerActions />
          </div>
          <div className="flex items-center gap-2">
            <ContextRing />
            <ModelSelector />
            {!effectiveStreaming && asrAvailable && (
              <button
                type="button"
                onClick={() => void toggleVoice()}
                disabled={voiceLoading}
                className={`relative rounded-lg p-1.5 transition-colors ${
                  recording
                    ? "text-danger bg-danger/10"
                    : voiceLoading
                      ? "text-fg-faint opacity-50 cursor-wait"
                      : "text-fg-muted hover:bg-bg-hover hover:text-fg-default"
                }`}
                title={voiceTitle}
                aria-label={t("chat.voiceInput")}
              >
                {voiceLoading ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <>
                    <Mic size={18} />
                    {recording && (
                      <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-danger animate-pulse" />
                    )}
                  </>
                )}
              </button>
            )}
            {effectiveStreaming ? (
              canFollowUp ? (
                <button
                  type="button"
                  onClick={() => void submit()}
                  className="rounded-lg p-1.5 text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg-default"
                  title={t("chat.followUp")}
                  aria-label={t("chat.followUp")}
                >
                  <Send size={18} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={abort}
                  className="rounded-lg p-1.5 text-danger transition-colors hover:bg-bg-hover hover:text-danger"
                  title={t("chat.stop")}
                >
                  <Square size={18} />
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!sendAllowed}
                className="rounded-lg p-1.5 text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg-default disabled:cursor-not-allowed disabled:opacity-30"
                title={hasPending ? t("chat.waitingUploads") : t("chat.send")}
                aria-label={t("chat.send")}
              >
                <Send size={18} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
