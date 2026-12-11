/**
 * ChatTranscript — renders a session's message history using the same
 * MessageBubble as the main chat UI. Exposed to plugins via
 * UiPrimitives so they don't need to duplicate rendering logic.
 *
 * Props:
 *   sessionId — the session to render
 *   tailing   — when true, polls for new messages (live view)
 *   className — optional CSS class for the scroll container
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { setWorkspaceScope, WorkspaceScopeContext } from "../lib/workspace-uri";
import type { WireMessage } from "../types/chat";
import { mergeToolTurns } from "../lib/merge-tool-turns";
import { useT } from "../hooks/useT";
import MessageBubble, { MessageReadOnlyContext } from "./MessageBubble";
import ChatPositionRail from "./ChatPositionRail";
import ChatSearchPanel from "./ChatSearchPanel";

/**
 * Where a transcript's messages come from.
 *
 *   "chat"  — the signed-in user's own session (`/api/sessions/:id/messages`).
 *   "admin" — any session in the tenant, read-only, viewed by a super-admin
 *             (`/api/admin/usage/session/:id`). The payload is the same shape;
 *             the difference is authorisation and which workspace the reader
 *             may reach.
 */
export type TranscriptSource = "chat" | "admin";

interface Props {
  sessionId: string;
  tailing?: boolean;
  className?: string;
  source?: TranscriptSource;
  /** Required when source is "admin": the tenant to read from. */
  tenantId?: string;
  /**
   * Whose workspace the transcript's `workspace:///` links mean.
   *
   * An admin reading someone else's conversation must not resolve those
   * paths against their own home — that shows the wrong files, and at worst
   * leaks the reader's. Populated from the session owner.
   */
  workspaceUser?: string;
  /** Controlled by the host page's toolbar when provided. */
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
}

export default function ChatTranscript({
  sessionId,
  tailing,
  className,
  source = "chat",
  tenantId,
  workspaceUser,
  searchOpen: searchOpenProp,
  onSearchOpenChange,
}: Props) {
  const [messages, setMessages] = useState<WireMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // true = the reader is at the bottom and should follow new content.
  const stickRef = useRef(true);
  /**
   * Paging state for the admin viewer.
   *
   * A main session is a CHAIN: compaction closes a session and opens a child
   * that names it as parent, so a year of conversation is many sessions
   * linked by parent_id. Reading the newest only, or reading all of it at
   * once, is wrong in both directions — so the walk pages backwards within a
   * session and then crosses into its parent, exactly as the chat does.
   */
  const [cursor, setCursor] = useState<{ sessionId: string; before: string | null } | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [searchOpenInternal, setSearchOpenInternal] = useState(false);
  // The admin page owns the toolbar; when it supplies the flag, honour it.
  const searchOpen = searchOpenProp ?? searchOpenInternal;
  const setSearchOpen = (v: boolean | ((p: boolean) => boolean)) => {
    const next = typeof v === "function" ? v(searchOpen) : v;
    setSearchOpenInternal(next);
    onSearchOpenChange?.(next);
  };
  const [highlightId, setHighlightId] = useState<string | null>(null);
  // A ref cannot drive rendering: `stickRef` flips but nothing re-renders, so
  // the jump button either never appeared or never went away. State mirrors it
  // for display; the ref stays for the scroll callbacks that run per frame.
  // Same polarity as ChatArea's showScrollDown, named for what it means:
  // true = the reader has left the bottom and the jump button should show.
  const [showScrollDown, setShowScrollDown] = useState(false);

  const t = useT();

  const fetchMessages = useCallback(async () => {
    try {
      const url = source === "admin"
        ? `/api/admin/usage/session/${encodeURIComponent(sessionId)}?tenantId=${encodeURIComponent(tenantId ?? "")}&limit=50`
        : `/api/sessions/${encodeURIComponent(sessionId)}/messages`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const data = (await res.json()) as {
        messages: WireMessage[];
        hasMore?: boolean;
        nextBefore?: string | null;
        nextSessionId?: string | null;
      };
      setMessages(data.messages ?? []);
      if (source === "admin") {
        setHasMore(!!data.hasMore);
        setCursor({
          sessionId: data.nextSessionId ?? sessionId,
          before: data.nextSessionId ? null : (data.nextBefore ?? null),
        });
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionId, source, tenantId]);

  /**
   * Load the page before what is on screen.
   *
   * Prepends, then restores the scroll position by the height that was added
   * — without that the view jumps to the top of the new page and the reader
   * loses their place.
   */
  const loadOlder = useCallback(async () => {
    if (source !== "admin" || !cursor || loadingOlder || !hasMore) return;
    const el = scrollRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    setLoadingOlder(true);
    try {
      const q = new URLSearchParams({
        tenantId: tenantId ?? "",
        limit: "50",
      });
      if (cursor.before) q.set("before", cursor.before);
      const res = await fetch(
        `/api/admin/usage/session/${encodeURIComponent(cursor.sessionId)}?${q}`,
        { credentials: "include" },
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        messages: WireMessage[];
        hasMore?: boolean;
        nextBefore?: string | null;
        nextSessionId?: string | null;
      };
      const older = data.messages ?? [];
      setMessages((prev) => [...older, ...(prev ?? [])]);
      setHasMore(!!data.hasMore);
      setCursor({
        sessionId: data.nextSessionId ?? cursor.sessionId,
        before: data.nextSessionId ? null : (data.nextBefore ?? null),
      });
      // Keep the viewport anchored where it was.
      requestAnimationFrame(() => {
        if (!el) return;
        el.scrollTop = el.scrollHeight - prevHeight;
      });
    } catch {
      /* a failed page just leaves the boundary in place */
    } finally {
      setLoadingOlder(false);
    }
  }, [source, cursor, loadingOlder, hasMore, tenantId]);

  /**
   * Load one page and report whether the call was accepted.
   *
   * The guard inside `loadOlder` reads `loadingOlder`/`hasMore` from state,
   * which a caller cannot observe changing. Returning a boolean lets the
   * search-jump loop know when to stop rather than re-reading a stale value.
   */
  const loadOlderOnce = useCallback(async (): Promise<boolean> => {
    if (source !== "admin" || !cursor || loadingOlder || !hasMore) return false;
    await loadOlder();
    return true;
  }, [source, cursor, loadingOlder, hasMore, loadOlder]);

  // Initial fetch
  useEffect(() => {
    void fetchMessages();
  }, [fetchMessages]);

  // Tail while tailing
  useEffect(() => {
    if (!tailing) return;
    const iv = setInterval(() => void fetchMessages(), 3000);
    return () => clearInterval(iv);
  }, [tailing, fetchMessages]);

  // Auto-scroll. The first page must land at the newest message — an admin
  // opening a conversation expects the present, not the beginning of a year
  // of history.
  const didInitialScroll = useRef(false);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || messages === null) return;
    if (!didInitialScroll.current) {
      // The first page arrives while the list is still being laid out, so
      // scrollHeight is not final in this commit. Pin to the bottom on the
      // next frame, and again once images finish — a message with an
      // attachment grows after its first paint and would leave the view a
      // screen short of the newest message.
      didInitialScroll.current = true;
      // Pin unconditionally for the first page: opening a conversation means
      // "take me to the newest message". The stickRef guard belongs to the
      // follow-new-content case — checking it here means the first paint,
      // where the flag has not been measured yet, cancels the scroll and the
      // view stays at the top.
      const pin = () => {
        el.scrollTop = el.scrollHeight;
      };
      pin();
      const raf = requestAnimationFrame(pin);
      const t1 = setTimeout(pin, 60);
      const t2 = setTimeout(pin, 200);
      const t3 = setTimeout(pin, 500);
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(t1);
        clearTimeout(t2);
        clearTimeout(t3);
      };
    }
    if (!stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  // ─── Scroll following ───────────────────────────────────────────
  //
  // Transcribed from ChatArea's block, not adapted: show/hide by distance from
  // the bottom, follow content growth while near the bottom, and re-check on
  // every grow. Picking individual pieces out of that logic produced a button
  // that appeared and disappeared for reasons the reader could not predict.

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      console.error("[scroller]", el.scrollHeight, el.clientHeight, el.scrollTop, "dist", distFromBottom);
      setShowScrollDown(distFromBottom > 200);
      stickRef.current = distFromBottom < 150;
    };
    // Prime it once: without this the first render reports "at bottom" simply
    // because nothing has measured yet.
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let prevH = el.scrollHeight;
    const ro = new ResizeObserver(() => {
      const h = el.scrollHeight;
      if (h === prevH) return;
      const grew = h > prevH;
      prevH = h;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (grew && dist < 300) {
        el.scrollTop = el.scrollHeight;
      }
      const after = el.scrollHeight - el.scrollTop - el.clientHeight;
      setShowScrollDown(after > 200);
      stickRef.current = after < 150;
    });
    ro.observe(el.firstElementChild ?? el);
    return () => ro.disconnect();
  }, []);

  const merged = useMemo(
    () => (messages ? mergeToolTurns(messages) : []),
    [messages],
  );

  // Point workspace:// paths at the right home while this transcript is on
  // screen. An admin reading another user's conversation must see that
  // user's attachments, not their own; and the chat's own view clears the
  // scope so it keeps resolving normally.
  useEffect(() => {
    if (source === "admin" && workspaceUser) {
      setWorkspaceScope({ tenantId, userId: workspaceUser });
    } else {
      setWorkspaceScope(undefined);
    }
    return () => setWorkspaceScope(undefined);
  }, [source, tenantId, workspaceUser]);

  // Value for render-time reads. The module-level cell is still set below for
  // the markdown transform, which is called outside React's tree.
  const scopeValue =
    source === "admin" && workspaceUser
      ? { tenantId, userId: workspaceUser }
      : undefined;

  return (
    <WorkspaceScopeContext.Provider value={scopeValue}>
    <MessageReadOnlyContext.Provider value={source === "admin"}>
    <div className="flex h-full min-h-0 w-full flex-col">
      {searchOpen && source === "admin" && (
        <ChatSearchPanel
          sessionId={sessionId}
          onClose={() => setSearchOpen(false)}
          onJumpTo={(msgId) => {
            const jump = () => {
              const el = document.getElementById(`msg-${msgId}`);
              if (!el) return false;
              setHighlightId(msgId);
              el.scrollIntoView({ behavior: "smooth", block: "center" });
              setTimeout(() => setHighlightId(null), 3000);
              return true;
            };
            if (jump()) return;

            // Search spans the whole chain, so a hit is often several pages
            // above what is on screen. Page backwards until it appears.
            //
            // Each step waits a frame before looking: loadOlder() only queues
            // a state update, so the message is not in the DOM yet on the
            // line after it — checking immediately always missed, and the
            // loop then bailed out on a stale hasMore.
            void (async () => {
              for (let i = 0; i < 60; i++) {
                const loaded = await loadOlderOnce();
                await new Promise((r) => requestAnimationFrame(() => r(null)));
                if (jump()) return;
                if (!loaded) return;
              }
            })();
          }}
        />
      )}
      {/* Structurally identical to ChatArea's transcript. Every class here is
          load-bearing: `flex-1 min-h-0` on the wrapper gives it the remaining
          height without growing to content; `h-full` on the scroller then
          resolves against that definite height. Drop any one and the scroller
          becomes as tall as its content — nothing overflows, no scroll event
          fires, and the jump button never appears. */}
      <div className="relative flex-1 min-h-0">
      <div
        ref={scrollRef}
        data-scroll-container

        className="relative h-full overflow-y-auto pl-8 pr-4 py-6"
      >
        {/* Inside the scroller and `sticky`, exactly as the chat page mounts
            it: the rail's position is computed against this container, and
            anywhere else `sticky` has no ancestor to stick to and simply
            stretches with the content. */}
        {merged.length > 3 && (
          <ChatPositionRail
            messages={merged}
            scrollRef={scrollRef}
            turnsBefore={0}
          />
        )}
      {error && (
        <div className="rounded border border-rose-700/40 bg-rose-950/30 px-3 py-2 text-xs text-danger">
          {error}
        </div>
      )}
      {messages === null && (
        <div className="text-xs italic text-fg-faint p-4">Loading…</div>
      )}
      {messages !== null && merged.length === 0 && (
        <div className="text-xs italic text-fg-faint p-4">No messages yet.</div>
      )}
      {/* Admin view gets more room than the chat: it is a review surface on a
          desktop, and the markdown tables and tool output read badly at the
          chat's 768px. The chat's own container maxes the bubble width
          separately, so widening here does not stretch message bubbles. */}
      {/* The container spans the pane; only the bubbles inside it are capped.
          Constraining the container was what left the admin view as a narrow
          column centred in a 1300px pane, while the chat page fills its width
          and lets each bubble choose its own size. */}
      <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-4">
        {/* Explicit button, matching how the chat loads history: reaching the
            top of a transcript is easy to do by accident, and auto-loading
            there rewrites the scroll position under the reader. Loading is a
            deliberate action. */}
        {source === "admin" && hasMore && (
          <div className="flex justify-center py-2">
            <button
              type="button"
              onClick={() => void loadOlder()}
              disabled={loadingOlder}
              className="rounded-md border border-border-default px-3 py-1 text-[11px] text-fg-muted hover:bg-bg-hover hover:text-fg-default disabled:opacity-50"
            >
              {loadingOlder ? t("usage.loadingOlder") : t("usage.loadOlder")}
            </button>
          </div>
        )}
        {/* Compaction summaries are ordinary assistant rows — the host writes
            them into the new session as `[Conversation summary — …]` — so they
            render here the same way the user saw them. No extra card. */}
        {merged.map((m) => (
          // The anchor id is what search jumps to: the panel calls
          // scrollIntoView on `msg-<id>`, and without it a hit resolves to
          // nothing and the click appears to do nothing.
          <div
            key={m.id}
            id={`msg-${m.id}`}
            className={
              highlightId === m.id || (m.mergedIds ?? []).includes(highlightId ?? "")
                ? "rounded-xl bg-accent/5 ring-2 ring-accent/60 transition-all duration-500"
                : "transition-all duration-500"
            }
          >
            {/* A coalesced turn renders as one bubble but stands for several
                message ids. Empty anchors make each folded id reachable, so a
                search hit inside the turn scrolls here instead of nowhere —
                and lands on the same bubble the reader sees. */}
            {(m.mergedIds ?? [])
              .filter((mid) => mid !== m.id)
              .map((mid) => (
                <span key={mid} id={`msg-${mid}`} className="block h-0 scroll-mt-24" />
              ))}
            <MessageBubble m={m} />
          </div>
        ))}
      </div>
      </div>
      {/* Same affordance as the chat page: one round button at the bottom
          right, outside the scroller so it stays put while the content moves.
          `stickRef` is the same "reader is at the bottom" signal the scroller
          already maintains. */}
      {source === "admin" && showScrollDown && (
        <button
          type="button"
          onClick={() => {
            const el = scrollRef.current;
            if (!el) return;
            stickRef.current = true;
            setShowScrollDown(false);
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          }}
          className="absolute bottom-3 right-5 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-bg-elevated/90 text-fg-muted shadow-lg ring-1 ring-border-subtle backdrop-blur-sm transition-all hover:bg-bg-hover hover:text-fg-default"
          title={t("chat.jumpToLatest")}
        >
          <ChevronDown size={16} />
        </button>
      )}
      </div>
    </div>
    </MessageReadOnlyContext.Provider>
    </WorkspaceScopeContext.Provider>
  );
}
