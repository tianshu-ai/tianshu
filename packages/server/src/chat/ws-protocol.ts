// WebSocket protocol for the (PR #21) minimal chat surface.
//
// Server → Client events follow the pi-ai naming so we can pass deltas
// through with zero translation later when worker streams arrive.
//
// Wire format is JSON, one message per WebSocket frame.

import type { ChatMessage } from "./messages.js";

// ─── Client → Server ──────────────────────────────────────────────

export type ClientMsg =
  | { type: "hello" }
  /**
   * Initial / refresh history fetch.
   *
   * Returns the most recent `limit` messages (ascending by
   * created_at, like a chat log). Default 100; max 500. Older
   * messages can be paged in via `history_more`.
   *
   * Without paging, busy users can rack up thousands of messages
   * across sessions and a fresh socket would have to ship the
   * whole transcript on connect — both server (one big query +
   * frame) and client (one big render) suffer. With paging, the
   * usual fast-path stays fast and only users who scroll up pay
   * the cost of older history.
   */
  | { type: "history"; limit?: number; sessionId?: string }
  /**
   * Page in older history, exclusive of `before`. Cursor is the
   * oldest message id currently in the client's store; server
   * returns the next `limit` messages older than that id.
   */
  | {
      type: "history_more";
      before: string;
      limit?: number;
      sessionId?: string;
    }
  | {
      type: "prompt";
      content: string;
      /**
       * What the user actually wrote. `content` can carry scaffolding
       * the model needs — pinned-context blocks, <send-to> instructions
       * added when the user @-mentions a contact — and that text must
       * not be rendered as part of the user's own message.
       */
      displayText?: string;
      /** Optional model id (e.g. 'anthropic/claude-sonnet-4-6'). When
       *  absent the server falls back to config.defaultModel. */
      modelId?: string;
      /** Yu, 2026-09-19: whether the client currently has voice mode
       *  on. When true, the server injects a system-prompt fragment
       *  asking tianshu to append a <voice_summary>...</voice_summary>
       *  block so TTS reads a natural short spoken version rather than
       *  the entire markdown reply. Absent/false means text-only. */
      voiceMode?: boolean;
      /** When true the user switched to "task mode" — the agent should
       *  plan and execute autonomously, reporting back only on
       *  completion or when blocked. */
      taskMode?: boolean;
      /** Optional session id. When provided, the prompt is routed to
       *  this specific session instead of the user's default active
       *  session. The session must already exist and belong to this
       *  user. Use this for shell plugins that maintain their own
       *  dedicated session. */
      sessionId?: string;
      /**
       * Files staged in the composer (per ADR-0003 §12).
       *
       * For image attachments the server constructs a multimodal
       * UserMessage and inlines the file as base64 right before each
       * LLM call. For non-image attachments the server adds a text
       * note pointing at `path` so the agent can `read_file` it.
       *
       * Paths are user-home-relative ("/uploads/x.png" → the file
       * lives at `<userHome>/uploads/x.png`).
       */
      attachments?: WireAttachment[];
    }
  /**
   * Re-run the last turn of the current session WITHOUT inserting a
   * new user message. Used by the client's auto-retry loop after a
   * failed / interrupted run: the user's prompt is already persisted,
   * so we resume it via `harness.continue()` rather than resending a
   * duplicate prompt. No-op if the session's last message isn't a
   * user/tool-result message (nothing to continue).
   */
  | { type: "retry"; modelId?: string }
  | { type: "abort" }
  /** User responded to an ask_user interaction. */
  | { type: "interaction_response"; id: string; value: string | string[] }
  /** Edit & resend: truncate all messages after `messageId`, then
   *  send `text` as a new user message. If `text` is omitted, the
   *  original message content is reused (pure retry from that point). */
  | { type: "edit_resend"; messageId: string; text?: string }
  /** Follow-up message sent while the agent is mid-turn.
   *  Routed through lane.followUp() so the agent picks it up
   *  at the next tool boundary without aborting. */
  | { type: "follow_up"; content: string }
  /** Remove a queued message before it's sent to the agent. */
  | { type: "queue_remove"; queueId: string }
  /** Force-send a queued message as an immediate follow_up,
   *  interrupting the current turn. */
  | { type: "queue_send_now"; queueId: string }
  /** Edit a queued message's content before it reaches the agent. */
  | { type: "queue_edit"; queueId: string; content: string }
  /** Reorder the queue — send the full ordered list of ids. */
  | { type: "queue_reorder"; order: string[] }
  | { type: "search"; query: string; limit?: number; sessionId?: string }
  | { type: "history_around"; messageId: string; context?: number }
  | { type: "history_more_after"; after: string; limit?: number }
  /** Request the compact session chain for the recompact picker. */
  | { type: "session_chain" }
  /** Re-compact a specific session in the chain. */
  | { type: "recompact"; targetSessionId: string; modelId?: string }
  // ── Moss-Live realtime voice (tunneled through chat WS) ──
  | { type: "moss_live_start" }
  | { type: "moss_live_stop" }
  | { type: "moss_live_event"; event: Record<string, unknown> }
  | { type: "moss_live_audio"; audio: string };

export interface WireAttachment {
  /** User-home-relative path, always starts with "/". */
  path: string;
  /** RFC 6838 mime type ("image/png", "application/pdf", …). */
  mimeType: string;
  /** Original filename for UI display. Optional. */
  name?: string;
  /** Byte size on disk, when the client knows. Optional. */
  size?: number;
}

// ─── Server → Client ──────────────────────────────────────────────

/** Wire shape for a tool display hint, collected from plugin manifests. */
export interface WireToolDisplay {
  tool: string;
  input?: {
    format: "terminal" | "key-value" | "sql" | "code" | "hidden";
    labels?: Record<string, string>;
    pick?: string[];
    omit?: string[];
  };
  output?: {
    format: "terminal" | "markdown" | "table" | "json" | "code" | "files" | "plain";
    extract?: string;
    language?: string;
  };
}

export type ServerMsg =
  | { type: "connected"; tenantId: string; userId: string; serverVersion?: string; toolDisplay?: WireToolDisplay[] }
  /**
   * Replaces the client's current message list. Sent on initial
   * `history` request and after a session switch. `hasMore` tells
   * the client whether older pages exist (drives the "Load
   * earlier" button visibility).
   */
  | { type: "history"; messages: WireMessage[]; hasMore: boolean; turnsBefore?: number; activeSessionId?: string }
  /**
   * Prepends an older page to the client's current message list.
   * Sent in response to `history_more`. `messages` are still in
   * ascending order (oldest first).
   */
  | {
      type: "history_page";
      messages: WireMessage[];
      hasMore: boolean;
      before: string;
    }
  | { type: "message_added"; message: WireMessage; sessionId?: string }
  | { type: "stream_start" }
  | { type: "stream_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "stream_end"; message: WireMessage }
  | { type: "stream_error"; reason: string }
  /** History was truncated by an edit_resend. Client should reload. */
  | { type: "history_truncated"; messageId: string; removed: number }
  /**
   * A transient LLM call failure is being retried. Emitted once per
   * retry attempt so the UI can show a small "retrying…" notice with
   * the reason and how long we're waiting. Purely informational — the
   * stream continues normally on success, or ends with `stream_error`
   * if all attempts are exhausted.
   */
  | {
      type: "model_retry";
      /** 1-based attempt that just failed (the retry is attempt+1). */
      attempt: number;
      /** Total attempts allowed (including the first try). */
      maxAttempts: number;
      /** Short reason label, e.g. "http-429" / "network" / "rate-limit". */
      kind: string;
      /** Backoff before the next attempt, in ms. */
      delayMs: number;
      /** True when the failure is a rate limit (drives a distinct icon). */
      rateLimited: boolean;
      /** Human-readable one-liner for the notice. */
      message: string;
      /** True when partial content had already streamed before the
       *  failure; the client should reset its in-progress bubble (a
       *  `stream_reset` is also sent) so the rebuilt answer doesn't
       *  duplicate the aborted half. */
      contentStreamed: boolean;
      sessionId?: string;
    }
  /**
   * Discard the in-progress streaming bubble. Sent when a mid-stream
   * failure is being retried and content had already streamed — the
   * retry rebuilds the message from scratch, so the client clears what
   * it has before the replay's deltas arrive. Followed by fresh
   * `stream_delta`s (no new `stream_start`).
   */
  | { type: "stream_reset"; sessionId?: string }
  /** Early notice: the model started streaming a tool call. Sent as
   *  soon as the tool name is known (arguments still streaming).
   *  The UI can render a skeleton chip immediately. Followed by the
   *  full `tool_call` event once arguments are complete and execution
   *  begins. */
  | {
      type: "tool_call_pending";
      callId: string;
      name: string;
      sessionId?: string;
    }
  /** Streaming argument delta for a tool call. Sent while the model
   *  is still generating the tool's JSON arguments (between
   *  tool_call_pending and tool_call). The UI can use this to show
   *  e.g. write_file content as it streams in. */
  | {
      type: "tool_call_delta";
      callId: string;
      name: string;
      delta: string;
      sessionId?: string;
    }
  /** Streaming progress from a tool call (e.g. bridge exec stdout,
   *  browser screenshot). Sent between tool_call and tool_call_result. */
  | {
      type: "tool_call_update";
      callId: string;
      name: string;
      data: unknown;
      sessionId?: string;
    }
  /** Agent invoked a tool. Sent before the tool runs so the UI can
   *  render an in-progress chip. */
  | {
      type: "tool_call";
      callId: string;
      name: string;
      arguments: Record<string, unknown>;
      sessionId?: string;
    }
  /** Tool finished. `text` is the human-readable summary the LLM will
   *  see; `ok` lets the UI tint failures. */
  | {
      type: "tool_result";
      callId: string;
      name: string;
      ok: boolean;
      text: string;
      sessionId?: string;
      /** MCP-UI resources returned by the tool (ui:// resources).
       *  The chat UI renders each in a sandboxed iframe and bridges
       *  the MCP-UI postMessage protocol. Absent for ordinary
       *  text/image results. */
      ui?: Array<{ uri: string; mimeType: string; html: string }>;
    }
  /** A compaction pass just landed. Sent for both auto-compact (
   *  triggered by pi's `shouldCompact()` against the model's
   *  context window) and manual `/compact` invocations. The UI
   *  shows a "📌 history compacted" marker so the user knows
   *  their next replies are running on a summary of the older
   *  conversation. */
  | {
      type: "session_chain";
      sessions: {
        id: string;
        status: string;
        createdAt: number;
        endedAt: number | null;
        /** First ~500 chars of the compacted summary, if any. */
        summaryPreview: string | null;
        /** Full summary text. */
        summaryFull: string | null;
        messageCount: number;
      }[];
    }
  | {
      type: "history_compacted";
      reason: "auto" | "manual";
      oldSessionId: string;
      newSessionId: string;
      summarisedCount: number;
      keptCount: number;
      durationMs: number;
      /** Estimated context tokens before compaction. Only set on
       *  the harness-driven auto-compact path; the legacy
       *  /compact slash command still leaves this undefined. */
      tokensBefore?: number;
    }
  /** Plugin enable/disable just landed. `enabled` lists plugin ids
   *  that came online (and what they brought — tools / toolsets);
   *  `disabled` lists what went away. The chat shell renders a
   *  brief notice; the agent loop also gets a synthetic system
   *  message so the model knows its tool surface changed. */
  | {
      type: "plugins_changed";
      enabled: PluginsChangedDelta[];
      disabled: PluginsChangedDelta[];
    }
  /**
   * Channel sessions changed (created / deleted / message landed).
   * Plugins listening on this re-poll their session lists; the
   * host sidebar reflects new threads without waiting for the
   * next interval.
   *
   * `channelId` is the channel that produced the event ("wechat"
   * / etc.) so listeners can filter — a plugin doesn't care
   * about another channel's churn.
   */
  | { type: "channel_session_changed"; channelId: string }
  /**
   * Tool catalog drifted vs. what this connection's last session
   * was stamped under — typically because the host was upgraded
   * while the user was offline (or while their tabs were closed).
   * The chat UI shows a small banner; the agent's next turn picks
   * up the same delta from history via flushToolDeltaForSession.
   *
   * Fired once per WS connection at attach time — every member of
   * a tenant gets one when they next connect after an upgrade,
   * regardless of whether they themselves triggered any plugin
   * change. New tools, removed tools, version-bump-with-no-tool-
   * change all reuse this event so the client doesn't need to
   * model every case.
   */
  | {
      type: "tool_catalog_changed";
      fromVersion: string | null;
      toVersion: string;
      newTools: ReadonlyArray<{ name: string; pluginId: string }>;
    }
  /**
   * Generic passthrough for a plugin's `ctx.broadcast(type, payload)`.
   * The host wraps it as `{type:"plugin_event", event:"<pluginId>:<type>",
   * payload}` so plugin frontends can subscribe over the shared /ws
   * without adding a bespoke ServerMsg variant per plugin event.
   * (workboard uses event "workboard:workboard.task" to push kanban
   * task updates so the board can drop its 3s poll.)
   */
  | { type: "plugin_event"; event: string; payload: unknown }
  /** Acknowledges a follow_up message. `queued` means the agent will
   *  consume it at the next tool boundary. `upgraded` means the
   *  followUp was rejected (harness idle/closed) and the server
   *  automatically re-sent it as a full prompt. */
  | { type: "follow_up_ack"; status: "queued" | "upgraded" }
  /** Full queue state pushed whenever the pending message queue changes. */
  | { type: "queue_update"; queue: WireQueueEntry[] }
  /** ask_user tool suspended — render option buttons in the UI. */
  | {
      type: "interaction_request";
      id: string;
      sessionId: string;
      question: string;
      options: Array<{ value: string; label: string; description?: string }>;
      multiSelect?: boolean;
    }
  | {
      type: "search_result";
      query: string;
      hits: Array<{
        id: string;
        sessionId: string;
        role: string;
        snippet: string;
        createdAt: number;
      }>;
    }
  | {
      type: "history_around";
      messageId: string;
      messages: WireMessage[];
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
    }
  | {
      type: "history_page_after";
      messages: WireMessage[];
      hasMore: boolean;
      after: string;
    };

/** A message waiting in the pending queue. */
export interface WireQueueEntry {
  id: string;
  content: string;
  createdAt: number;
  /** Where this message came from (wechat, a2a, etc). Omitted for user-typed follow-ups. */
  source?: { type: string; contactName?: string; contactId?: string };
}

export interface PluginsChangedDelta {
  pluginId: string;
  displayName: string;
  /** Tools the plugin advertises in its manifest contributes.tools[]. */
  tools: string[];
  /** Toolsets the plugin advertises in its manifest contributes.toolsets[]. */
  toolsets: string[];
}

/**
 * Display-only metadata for an assistant message. Populated by
 * `toWire()` from the persisted `AssistantMessage` (pi-ai records
 * model + usage on every turn). The chat shell renders these in a
 * tiny line under the bubble — mirrors the closed-source predecessor
 * (`packages/web/src/components/MessageBubble.tsx` MessageMeta).
 *
 * `contextWindow` lets the UI compute “12% ctx” without having to
 * call the model registry itself; we resolve it server-side from the
 * tenant config.
 */
export interface WireMessageMeta {
  /** Provider/model id as recorded by pi-ai (e.g. "claude-sonnet-4-6"). */
  model?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens: number;
  };
  /** Active model's context window at the time we serialised, so the
   *  client doesn't need to look it up. */
  contextWindow?: number;
  /** Structured event metadata for system-injected messages (cron,
   *  task completions, etc.). Present → render as an event card. */
  event?: {
    source: string;    // "cron" | "task" | ...
    title: string;
    firedAt?: string;  // ISO timestamp
    jobId?: string;
    scheduleType?: string; // "cron" | "once"
  };
}

/** Single tool call inside an assistant message. */
export interface WireToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Tool result content surfaced for one tool call. */
export interface WireToolResult {
  callId: string;
  name: string;
  ok: boolean;
  text: string;
}

/** Ordered building blocks for an assistant message — preserves the
 *  pi-ai `content` array's interleaving of text and tool calls so
 *  the UI can render them in author order. Legacy `text` +
 *  `toolCalls` are still populated for backwards-compat. */
export type WireAssistantBlock =
  | { kind: "text"; text: string }
  | {
      kind: "toolCall";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };

/**
 * Wire shape for one persisted message. The DB stores either a plain
 * string (legacy) or a JSON-serialised pi-ai Message; on the wire we
 * always present a clean `{ text, toolCalls?, toolResult? }` triple
 * so the UI never has to JSON.parse content itself.
 */
export interface WireMessage {
  id: string;
  sessionId: string;
  role: ChatMessage["role"];
  /** Real user turn number assigned to this turn (starts from 1). */
  turnNumber?: number;
  /** Human-readable text. Empty string for tool-only assistant turns. */
  text: string;
  /** Model thinking/reasoning content, if any. */
  thinking?: string;
  /** Tool calls authored by the assistant in this message, if any. */
  toolCalls?: WireToolCall[];
  /** Ordered text + tool-call blocks; only set on assistant messages.
   *  Older client builds ignore this and fall back to
   *  `text + toolCalls`. */
  blocks?: WireAssistantBlock[];
  /** When this message is a tool result, the structured details. */
  toolResult?: WireToolResult;
  /** Files attached to this user message (path + mimeType only — the
   *  raw bytes stay on disk). The UI renders thumbnails / chips. */
  attachments?: WireAttachment[];
  /** Display-only metadata for assistant messages (model, token
   *  usage, context window). Undefined for user / tool rows. */
  meta?: WireMessageMeta;
  /** Structured inbox events attached to this message (cron fires,
   *  recovery notes, etc.). Frontend renders these as event cards. */
  inboxEvents?: WireInboxEvent[];
  /** Source metadata when this user message originated from an
   *  external messenger channel (wechat, a2a, etc.). The frontend
   *  renders these as messenger-style cards instead of plain bubbles. */
  messengerSource?: WireMessengerSource;
  /** Decision model routing metadata for this user message. */
  decisionRoute?: {
    count: number;
    workers: { slug: string; confidence: number }[];
    phase1Ms: number;
    phase2Ms: number;
  };
  /** Decision model tool group selection for this user message. */
  decisionTools?: {
    groups: Array<{ id: string; confidence: number }>;
    phase1Ms: number;
    phase2Ms: number;
    needsWiki?: boolean;
    historyDepth?: number;
  };
  createdAt: number;
}

/** Source metadata for user messages that came from a messenger channel. */
export interface WireMessengerSource {
  type: string;         // "wechat" | "a2a" | "feishu" | ...
  contactName?: string;
  contactId?: string;
  /** Conversation topic for multi-agent exchanges (A2A). */
  topic?: string;
  /** Stable id shared by every message in one topic. */
  topicId?: string;
  /** True on the final message of a conversation. */
  topicClosed?: boolean;
}

/** Structured event from the session inbox for UI card rendering. */
export interface WireInboxEvent {
  kind: string;
  source?: string;
  title?: string;
  firedAt?: string;
  jobId?: string;
  scheduleType?: string;
  text: string;
  meta?: Record<string, unknown>;
}

/**
 * Optional helper a caller can supply so we can stamp
 * `contextWindow` onto the meta of an assistant message. Stays
 * optional because tests and the legacy plain-text path don't have
 * a tenant config in scope. */
export interface ToWireOpts {
  contextWindowFor?: (modelId: string) => number | undefined;
}

export function toWire(m: ChatMessage, opts: ToWireOpts = {}): WireMessage {
  const base = {
    id: m.id,
    sessionId: m.sessionId,
    role: m.role,
    createdAt: m.createdAt,
    ...(typeof m.turnNumber === "number" && m.turnNumber > 0 ? { turnNumber: m.turnNumber } : {}),
  };

  // Try parsing the content as a structured pi-ai Message; fall back
  // to treating it as plain text (legacy path).
  const parsed = tryParse(m.content);
  if (parsed && typeof parsed === "object" && parsed !== null && "role" in parsed) {
    const obj = parsed as Record<string, unknown>;
    if (obj.role === "assistant" && Array.isArray(obj.content)) {
      const parts = obj.content as Array<Record<string, unknown>>;
      const blocks: WireAssistantBlock[] = [];
      for (const c of parts) {
        if (c.type === "text" && typeof c.text === "string") {
          blocks.push({ kind: "text", text: c.text });
        } else if (c.type === "toolCall") {
          blocks.push({
            kind: "toolCall",
            id: String(c.id ?? ""),
            name: String(c.name ?? ""),
            arguments: (c.arguments as Record<string, unknown>) ?? {},
          });
        }
        else if (c.type === "thinking" && typeof c.thinking === "string") {
          // Collect thinking content for the wire message
          blocks.push({ kind: "thinking" as any, text: c.thinking });
        }
      }
      const text = blocks
        .filter((b): b is Extract<WireAssistantBlock, { kind: "text" }> => b.kind === "text")
        .map((b) => b.text)
        .join("");
      const toolCalls = blocks
        .filter(
          (b): b is Extract<WireAssistantBlock, { kind: "toolCall" }> =>
            b.kind === "toolCall",
        )
        .map(({ kind: _k, ...rest }) => rest);
      const thinking = blocks
        .filter((b): b is any => (b as any).kind === "thinking")
        .map((b: any) => b.text)
        .join("");
      // Remove thinking blocks from the blocks array sent to the UI
      const visibleBlocks = blocks.filter((b) => (b as any).kind !== "thinking");
      const meta = extractAssistantMeta(obj, opts);
      return {
        ...base,
        text,
        ...(thinking ? { thinking } : {}),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        blocks: visibleBlocks.length > 0 ? visibleBlocks : undefined,
        meta,
      };
    }
    if (obj.role === "toolResult") {
      const content = Array.isArray(obj.content) ? (obj.content as Array<Record<string, unknown>>) : [];
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("");
      // Persisted pi-ai toolResult messages carry the raw plugin
      // ToolResult on `details` (agent-tool-adapter stashes it), whose
      // data.mcpUi holds any MCP-UI resources. Re-surface the full
      // {uri, mimeType, html} on the wire so the chat UI can render
      // the interactive iframe even in a fresh browser session (the
      // html was previously dropped here, relying on per-tab
      // sessionStorage which breaks across browsers/tabs).
      const details = obj.details as
        | { data?: { mcpUi?: unknown } }
        | undefined;
      const mcpUi = details?.data?.mcpUi;
      const ui =
        Array.isArray(mcpUi) && mcpUi.length > 0
          ? mcpUi
              .map((u) => {
                const r = u as { uri?: unknown; mimeType?: unknown; html?: unknown };
                return {
                  uri: typeof r.uri === "string" ? r.uri : "",
                  mimeType:
                    typeof r.mimeType === "string" ? r.mimeType : "text/html",
                  ...(typeof r.html === "string" ? { html: r.html } : {}),
                };
              })
              .filter((r) => r.uri)
          : undefined;
      return {
        ...base,
        text,
        toolResult: {
          callId: String(obj.toolCallId ?? ""),
          name: String(obj.toolName ?? ""),
          ok: !obj.isError,
          text,
          ...(ui && ui.length > 0 ? { ui } : {}),
        },
      };
    }
    // pi followUp persists user messages with content as a plain
    // string (not the Array<ContentPart> form that prompt uses).
    if (obj.role === "user" && typeof obj.content === "string") {
      const stored = Array.isArray(obj.attachments)
        ? (obj.attachments as Array<Record<string, unknown>>)
            .map((a) => ({
              path: typeof a.path === "string" ? a.path : "",
              mimeType: typeof a.mimeType === "string" ? a.mimeType : "application/octet-stream",
              name: typeof a.name === "string" ? a.name : undefined,
              size: typeof a.size === "number" ? a.size : undefined,
            }))
            .filter((a) => a.path.length > 0)
        : [];
      return { ...base, text: obj.content as string, ...(stored.length > 0 ? { attachments: stored } : {}) };
    }
    if (obj.role === "user" && Array.isArray(obj.content)) {
      const parts = obj.content as Array<Record<string, unknown>>;
      const rawText = parts
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("");
      // Strip the agent-facing "[Attached file: name (mime) — available
      // at ./uploads/...]" markers we inject server-side so the user's
      // bubble shows their actual prose. The chip strip rendered from
      // `attachments[]` already conveys what's attached. The DB still
      // carries the marker for the agent's pi-ai context.
      // Rows written by the queue drain can carry their own
      // displayText — what the user typed, without the scaffolding the
      // model needs. Prefer it so a queued message renders like a
      // normal one instead of showing <send-to …> until the next reload.
      const storedDisplayText =
        typeof obj.displayText === "string" && obj.displayText.length > 0
          ? obj.displayText
          : undefined;
      let text = storedDisplayText ?? stripAgentAttachmentMarkers(rawText);
      // Attachment metadata: prefer the sibling `attachments` field
      // (server-set by SqliteSessionStorage.appendEntry for every
      // attachment, image or not). Fall back to deriving it from
      // ImageContent parts so legacy rows written before that field
      // existed still render.
      const stored = Array.isArray(obj.attachments)
        ? (obj.attachments as Array<Record<string, unknown>>)
            .map((a) => ({
              path: typeof a.path === "string" ? a.path : "",
              mimeType:
                typeof a.mimeType === "string"
                  ? a.mimeType
                  : "application/octet-stream",
              name: typeof a.name === "string" ? a.name : undefined,
              size: typeof a.size === "number" ? a.size : undefined,
            }))
            .filter((a) => a.path.length > 0)
        : [];
      const fromImageParts =
        stored.length === 0
          ? (() => {
              // Track inline-only image index separately so the
              // /api/message-image/:msgId/:idx route can look up
              // the correct part.
              let inlineIdx = 0;
              return parts
                .filter((c) => c.type === "image")
                .map((c) => {
                  const hasPath = typeof c.path === "string" && c.path.length > 0;
                  const hasData = typeof c.data === "string" && (c.data as string).length > 0;
                  const mime = typeof c.mimeType === "string"
                    ? c.mimeType
                    : "application/octet-stream";
                  if (hasPath) {
                    return {
                      path: c.path as string,
                      mimeType: mime,
                      name: typeof c.name === "string" ? c.name : undefined,
                      size: typeof c.size === "number" ? c.size : undefined,
                    };
                  }
                  if (hasData) {
                    // Clipboard-pasted inline image: synthesize a path
                    // pointing to the message-image API endpoint.
                    const idx = inlineIdx++;
                    return {
                      path: `/api/message-image/${m.id}/${idx}`,
                      mimeType: mime,
                      name: "pasted image",
                      size: undefined,
                    };
                  }
                  return { path: "", mimeType: mime, name: undefined, size: undefined };
                })
                .filter((a) => a.path.length > 0);
            })()
          : [];
      const attachments =
        stored.length > 0 ? stored : fromImageParts;
      // Extract inbox events: from stored JSON field OR from text tag
      const rawEvents = Array.isArray(obj.inboxEvents) ? obj.inboxEvents as Record<string, unknown>[] : [];
      let inboxEvents: WireInboxEvent[] = rawEvents
        .map((e) => ({
          kind: String(e.kind ?? "system_note"),
          source: typeof e.source === "string" ? e.source : undefined,
          title: typeof e.title === "string" ? e.title : undefined,
          firedAt: typeof e.firedAt === "string" ? e.firedAt : undefined,
          jobId: typeof e.jobId === "string" ? e.jobId : undefined,
          scheduleType: typeof e.scheduleType === "string" ? e.scheduleType : undefined,
          text: String(e.text ?? ""),
          meta: e.meta && typeof e.meta === "object" ? e.meta as Record<string, unknown> : undefined,
        }))
        .filter((e) => e.text.length > 0);
      // Fallback: extract from text tag if not in JSON field
      if (inboxEvents.length === 0) {
        const fromText = extractInboxEventsFromText(text);
        if (fromText) {
          inboxEvents = fromText.events;
          text = fromText.cleanText;
        }
      }
      // Extract messengerSource from <!--messenger-source:...--> tag in text
      const msFromText = extractMessengerSource(text);
      if (msFromText) text = msFromText.cleanText;
      // Extract decision route from <!--decision-route:...--> tag in text
      const drFromText = extractDecisionRoute(text);
      if (drFromText) text = drFromText.cleanText;
      // Extract decision hint from <!--decision-hint:...--> tag in text (strip for UI)
      text = stripDecisionHint(text);
      // Extract decision tools from <!--decision-tools:...--> tag in text
      const dtFromText = extractDecisionTools(text);
      if (dtFromText) text = dtFromText.cleanText;
      return {
        ...base,
        text,
        attachments: attachments.length > 0 ? attachments : undefined,
        inboxEvents: inboxEvents.length > 0 ? inboxEvents : undefined,
        messengerSource: msFromText?.source,
        decisionRoute: drFromText?.route,
        decisionTools: dtFromText?.tools,
      };
    }
  }
  // Legacy: content is a bare string.
  const legacyEvents = extractInboxEventsFromText(m.content);
  return {
    ...base,
    text: legacyEvents ? legacyEvents.cleanText : m.content,
    inboxEvents: legacyEvents?.events,
  };
}

/** Extract <!--inbox-events:JSON--> tag from message text. */
function extractInboxEventsFromText(text: string): { cleanText: string; events: WireInboxEvent[] } | null {
  const match = text.match(/<!--inbox-events:(\[.*?\])-->/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]) as Array<Record<string, unknown>>;
    const events: WireInboxEvent[] = raw.map((e) => ({
      kind: String(e.kind ?? "system_note"),
      source: typeof e.source === "string" ? e.source : undefined,
      title: typeof e.title === "string" ? e.title : undefined,
      firedAt: typeof e.firedAt === "string" ? e.firedAt : undefined,
      jobId: typeof e.jobId === "string" ? e.jobId : undefined,
      scheduleType: typeof e.scheduleType === "string" ? e.scheduleType : undefined,
      text: String(e.text ?? ""),
      meta: e.meta && typeof e.meta === "object" ? e.meta as Record<string, unknown> : undefined,
    })).filter((e) => e.text.length > 0);
    if (events.length === 0) return null;
    // Strip the tag from the visible text
    const cleanText = text.replace(/<!--inbox-events:\[.*?\]-->\n?/, "");
    return { cleanText, events };
  } catch {
    return null;
  }
}

/** Extract <!--messenger-source:{...}--> tag from message text. */
function extractMessengerSource(text: string): { cleanText: string; source: WireMessengerSource } | null {
  const re = /<!--messenger-source:(\{.*?\})-->\n?/;
  const match = re.exec(text);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]) as Record<string, unknown>;
    const source: WireMessengerSource = {
      type: String(raw.type ?? "unknown"),
      contactName: typeof raw.contactName === "string" ? raw.contactName : undefined,
      contactId: typeof raw.contactId === "string" ? raw.contactId : undefined,
      ...(typeof raw.topic === "string" ? { topic: raw.topic } : {}),
      ...(typeof raw.topicId === "string" ? { topicId: raw.topicId } : {}),
      ...(raw.topicClosed === true ? { topicClosed: true } : {}),
    };
    const cleanText = text.replace(re, "");
    return { cleanText, source };
  } catch {
    return null;
  }
}

/** Strip <!--decision-hint:...--> tag from user message text (UI should not see the hint). */
function stripDecisionHint(text: string): string {
  return text.replace(/<!--decision-hint:([\s\S]*?)-->/g, "");
}

/** Extract the decision hint text from a raw message (for LLM injection). */
export function extractDecisionHint(text: string): string | null {
  const re = /<!--decision-hint:([\s\S]*?)-->/;
  const match = re.exec(text);
  return match ? match[1] : null;
}

/** Extract <!--decision-route:{...}--> tag from user message text. */
function extractDecisionRoute(text: string): { cleanText: string; route: { count: number; workers: { slug: string; confidence: number }[]; phase1Ms: number; phase2Ms: number } } | null {
  const re = /<!--decision-route:(\{.*?\})-->\n?/;
  const match = re.exec(text);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]);
    const cleanText = text.replace(re, "");
    return { cleanText, route: raw };
  } catch {
    return null;
  }
}

/** Extract <!--decision-tools:{...}--> tag from user message text. */
function extractDecisionTools(text: string): { cleanText: string; tools: { groups: Array<{ id: string; confidence: number }>; phase1Ms: number; phase2Ms: number } } | null {
  const re = /<!--decision-tools:(\{.*?\})-->\n?/;
  const match = re.exec(text);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]);
    const cleanText = text.replace(re, "");
    return { cleanText, tools: raw };
  } catch {
    return null;
  }
}

/** Pull display-only meta off a parsed pi-ai AssistantMessage.
 *  Returns undefined when nothing useful is present (legacy rows
 *  without a usage block, etc.). */
function extractAssistantMeta(
  obj: Record<string, unknown>,
  opts: ToWireOpts,
): WireMessageMeta | undefined {
  const model =
    typeof obj.model === "string" && obj.model.length > 0
      ? (obj.model as string)
      : undefined;
  const provider =
    typeof obj.provider === "string" && obj.provider.length > 0
      ? (obj.provider as string)
      : undefined;
  let usage: WireMessageMeta["usage"];
  const u = obj.usage as Record<string, unknown> | undefined;
  if (u && typeof u === "object") {
    const input = numericField(u, "input");
    const output = numericField(u, "output");
    const cacheRead = numericField(u, "cacheRead");
    const cacheWrite = numericField(u, "cacheWrite");
    const storedTotal = numericField(u, "totalTokens");
    if (input != null || output != null || storedTotal != null) {
      // Always recompute: legacy rows stored totalTokens = input+output,
      // missing cache tokens. Recompute when cache is present.
      const hasCache = (cacheRead ?? 0) + (cacheWrite ?? 0) > 0;
      const computedTotal = hasCache
        ? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : storedTotal ?? (input ?? 0) + (output ?? 0);
      usage = {
        input: input ?? 0,
        output: output ?? 0,
        ...(cacheRead ? { cacheRead } : {}),
        ...(cacheWrite ? { cacheWrite } : {}),
        totalTokens: computedTotal,
      };
    }
  }
  if (!model && !usage) return undefined;
  // pi-ai stores `model` as the bare model id and `provider` as the
  // provider id; tenant config keys models by `<provider>/<model>`.
  // Compose the lookup id when both are present so we don't have to
  // teach `contextWindowFor` about that split. If model already
  // contains a provider prefix (e.g. "sap-proxy/claude-opus-4-7"),
  // don't double it.
  const fullId =
    model && model.includes("/")
      ? model
      : provider && model
        ? `${provider}/${model}`
        : model;
  const contextWindow = fullId
    ? opts.contextWindowFor?.(fullId) ?? undefined
    : undefined;
  return { model, usage, contextWindow };
}

function numericField(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function tryParse(s: string): unknown {
  if (!s || s[0] !== "{") return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// Match the marker formats the chat handler injects so the agent
// has a path for non-image attachments. Conservative — we only
// strip our own markers, not arbitrary square-bracketed text the
// user might have typed. Two phrasings are matched:
//   - `— available at .<path>`  (legacy, written by pre-N+6.4
//     persistUserPrompt rows still in the DB)
//   - `— readable at .<path>`   (current, written by
//     prepareUserInput)
const ATTACHMENT_MARKER_RE =
  /\[Attached file: [^\]]*— (?:available|readable) at [^\]]*\]/g;

function stripAgentAttachmentMarkers(text: string): string {
  if (!text.includes("[Attached file: ")) return text;
  const stripped = text.replace(ATTACHMENT_MARKER_RE, "");
  // Collapse the leftover blank lines / trailing whitespace.
  return stripped
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .trim();
}
