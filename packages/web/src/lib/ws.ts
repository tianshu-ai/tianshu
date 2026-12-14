// Single WebSocket connection to /ws shared across the app.
//
// We auto-reconnect with exponential backoff so a server restart
// (`npm run dev` reload) doesn't strand the UI. Subscribers register a
// listener with `on(type, handler)` and get back an `off()` function.

import type { WireMessage } from "../types/chat";

/** Wire shape for a tool display hint from the server. */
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

export type ServerEvent =
  | { type: "connected"; tenantId: string; userId: string; serverVersion?: string; toolDisplay?: WireToolDisplay[] }
  | { type: "history"; messages: WireMessage[]; hasMore: boolean; turnsBefore?: number; activeSessionId?: string }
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
  /**
   * A transient LLM call failure is being retried (rate limit /
   * network / expired token). Emitted once per retry attempt so the
   * UI can show a small "retrying…" notice. Informational only: the
   * stream continues on success, or ends with `stream_error` if all
   * attempts are exhausted.
   */
  | {
      type: "model_retry";
      attempt: number;
      maxAttempts: number;
      kind: string;
      delayMs: number;
      rateLimited: boolean;
      message: string;
      contentStreamed: boolean;
      sessionId?: string;
    }
  /**
   * Discard the in-progress streaming bubble. Sent when a mid-stream
   * failure is retried after content already streamed — the retry
   * rebuilds the message, so the client clears what it has before the
   * replay's deltas arrive.
   */
  | { type: "stream_reset"; sessionId?: string }
  | { type: "tool_call_pending"; callId: string; name: string; sessionId?: string }
  | { type: "tool_call_update"; callId: string; name: string; data: unknown; sessionId?: string }
  | { type: "tool_call"; callId: string; name: string; arguments: Record<string, unknown>; sessionId?: string }
  | { type: "tool_result"; callId: string; name: string; ok: boolean; text: string; sessionId?: string; ui?: Array<{ uri: string; mimeType: string; html: string }> }
  | { type: "decision_route"; phase: number; count?: number; workers?: Array<{ slug: string; confidence: number }>; confidence?: number; latencyMs?: number }
  | { type: "decision_tools"; phase: number; count?: number; groups?: Array<{ id: string; confidence: number }>; confidence?: number; latencyMs?: number }
  | { type: "history_truncated"; messageId: string; removed: number }
  | {
      type: "session_chain";
      sessions: {
        id: string;
        status: string;
        createdAt: number;
        endedAt: number | null;
        summaryPreview: string | null;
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
    }
  | {
      type: "plugins_changed";
      enabled: PluginsChangedDelta[];
      disabled: PluginsChangedDelta[];
    }
  /**
   * A channel produced a new inbound message (or removed a
   * session). Plugin sidebar sections subscribed to this event
   * re-poll their session lists so newly-arrived threads pop
   * in immediately rather than waiting for the 30s polling
   * fallback.
   */
  | { type: "channel_session_changed"; channelId: string }
  /**
   * The host's tool catalog drifted vs. the version this user's
   * active session was last stamped under — typically because
   * the server was upgraded while the tab was closed. Fired once
   * at WS connect time when there's anything to surface.
   */
  | {
      type: "tool_catalog_changed";
      fromVersion: string | null;
      toVersion: string;
      newTools: ReadonlyArray<{ name: string; pluginId: string }>;
    }
  /**
   * Generic passthrough for a plugin's `ctx.broadcast(type, payload)`,
   * wrapped host-side. `event` is `<pluginId>:<type>` (e.g.
   * "workboard:workboard.task"); plugin frontends filter on it and
   * read `payload`. Lets plugin UIs react to server pushes instead of
   * polling on a timer.
   */
  | { type: "plugin_event"; event: string; payload: unknown }
  | { type: "follow_up_ack"; status: "queued" | "upgraded" }
  | { type: "queue_update"; queue: Array<{ id: string; content: string; createdAt: number }> }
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
      /** Echoed back so a scoped search ignores results for another session. */
      sessionId?: string;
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

export interface PluginsChangedDelta {
  pluginId: string;
  displayName: string;
  tools: string[];
  toolsets: string[];
}

type EventType = ServerEvent["type"];
type Handler<T extends EventType> = (msg: Extract<ServerEvent, { type: T }>) => void;
// Internal storage type — use a generic-erased handler so the Map can
// hold mixed-type handler sets without per-Set generics gymnastics.
type AnyHandler = (msg: ServerEvent) => void;

export type ConnStatus = "open" | "closed";
type StatusHandler = (status: ConnStatus) => void;

/** Build-time version injected by Vite (from package.json). */
const CLIENT_VERSION = __APP_VERSION__;

class TianshuWs {
  private ws: WebSocket | null = null;
  private listeners = new Map<EventType, Set<AnyHandler>>();
  private statusListeners = new Set<StatusHandler>();
  private connectAttempts = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private outgoingQueue: string[] = [];
  /** Set when a queued prompt is flushed on reconnect; chat-store
   *  reads + clears this in its `connected` handler to restore
   *  _awaitingResponse after HMR or page reload. */
  _flushedPrompt = false;

  /** Subscribe to connection open/close transitions. Returns an
   *  unsubscribe fn. Used by the chat store to detect a stream that
   *  was orphaned by a socket drop (server restart, network blip). */
  onStatus(h: StatusHandler): () => void {
    this.statusListeners.add(h);
    return () => {
      this.statusListeners.delete(h);
    };
  }

  private emitStatus(status: ConnStatus): void {
    for (const h of this.statusListeners) {
      try {
        h(status);
      } catch {
        // a throwing status listener must not break the socket.
      }
    }
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.connectAttempts = 0;
      const queued = this.outgoingQueue.splice(0);
      let hadPrompt = false;
      for (const m of queued) {
        ws.send(m);
        if (!hadPrompt) {
          try {
            const obj = JSON.parse(m);
            if (obj.type === "prompt" || obj.type === "edit_resend") hadPrompt = true;
          } catch { /* ignore */ }
        }
      }
      this._flushedPrompt = hadPrompt;
      // If a prompt was flushed, inject a synthetic stream_start
      // AFTER the server's `connected` event (which resets streaming
      // state). We do this by hooking the `connected` listener
      // one-shot: it fires after all existing `connected` handlers
      // have run, so our synthetic stream_start wins.
      if (hadPrompt) {
        const off = this.on("connected", () => {
          off();
          // Microtask: run after all synchronous `connected` handlers.
          queueMicrotask(() => {
            const subs = this.listeners.get("stream_start");
            if (subs) {
              const ev = { type: "stream_start" } as ServerEvent;
              for (const h of subs) h(ev);
            }
          });
        });
      }
      this.emitStatus("open");
    });
    ws.addEventListener("message", (ev) => {
      let parsed: ServerEvent;
      try {
        parsed = JSON.parse(ev.data as string) as ServerEvent;
      } catch {
        return;
      }
      // Version mismatch check: if the server was upgraded while
      // this tab was open, force a page reload so the client picks
      // up the new bundle. Only fires once per page load — if the
      // reload didn't fix it (e.g. cached index.html), don't loop.
      if (
        parsed.type === "connected" &&
        parsed.serverVersion &&
        CLIENT_VERSION &&
        parsed.serverVersion !== CLIENT_VERSION
      ) {
        const key = "tianshu_version_reload";
        const last = sessionStorage.getItem(key);
        if (last !== parsed.serverVersion) {
          console.warn(
            `[ws] version mismatch: client=${CLIENT_VERSION} server=${parsed.serverVersion}, reloading`,
          );
          sessionStorage.setItem(key, parsed.serverVersion);
          window.location.reload();
          return;
        }
        // Already reloaded once for this server version — don't loop.
        console.warn(
          `[ws] version mismatch persists after reload: client=${CLIENT_VERSION} server=${parsed.serverVersion}`,
        );
      }
      const subs = this.listeners.get(parsed.type);
      if (!subs) return;
      for (const h of subs) h(parsed);
    });
    ws.addEventListener("close", () => {
      this.ws = null;
      this.emitStatus("closed");
      this.scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      // close handler will trigger reconnect; nothing to do here.
    });
  }

  private scheduleReconnect(): void {
    if (this.connectTimer) return;
    this.connectAttempts += 1;
    const delay = Math.min(15000, 500 * 2 ** Math.min(5, this.connectAttempts));
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      this.connect();
    }, delay);
  }

  /** Whether the underlying WebSocket is currently connected. */
  get isOpen(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /** Expose the raw WebSocket for direct listeners (e.g. Moss-Live binary audio). */
  getSocket(): WebSocket | null {
    return this.ws;
  }

  send(payload: { type: string; [k: string]: unknown }): void {
    const data = JSON.stringify(payload);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.outgoingQueue.push(data);
      this.connect();
      return;
    }
    this.ws.send(data);
  }

  on<T extends EventType>(type: T, h: Handler<T>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const erased = h as unknown as AnyHandler;
    set.add(erased);
    return () => {
      set!.delete(erased);
    };
  }
}

export const tianshuWs = new TianshuWs();
