// Per-tenant message persistence helpers.
//
// PR #21 implements the simplest possible "endless conversation" semantics
// promised by ADR-0001 §5:
//   - one active session per user at any time
//   - all messages live forever in the messages table
//   - compact / search_history come later
//
// Everything is synchronous (better-sqlite3) to keep the call sites
// readable. Indexes on (user_id, status) and (session_id, created_at)
// keep the hot paths fast.

import { randomUUID } from "node:crypto";
import { getPackageVersion } from "../setup/repo-root.js";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { TenantContext } from "../core/index.js";

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  createdAt: number;
  turnNumber?: number | null;
}

export interface ChatSession {
  id: string;
  userId: string;
  parentId: string | null;
  status: "active" | "compacted" | "archived";
  kind: "user" | "worker" | "system";
  title: string | null;
  createdAt: number;
}

/**
 * Create a fresh `kind="worker"` session, owned by the requesting
 * user. Each task gets its own worker session so the message
 * history is bounded to one task's worth of work — this lets the
 * UI show "What did Worker X do for task T?" cleanly without a
 * bunch of unrelated turns leaking in.
 *
 * `parentSessionId` is the `kind='user'` session that requested
 * the worker (i.e. the orchestrator chat the user is talking to).
 * It's stored so a future `/admin/sessions` view can render the
 * worker session as a child of the user session.
 */
export function createWorkerSession(
  ctx: TenantContext,
  args: {
    userId: string;
    workerRole?: string | null;
    parentSessionId?: string | null;
    title?: string | null;
  },
): ChatSession {
  const id = `session_${randomUUID()}`;
  const now = Date.now();
  ctx.db
    .prepare<
      [string, string, string | null, string, string, string | null, string | null, number],
      unknown
    >(
      `INSERT INTO sessions
         (id, user_id, parent_id, status, kind, worker_role, title, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      args.userId,
      args.parentSessionId ?? null,
      "active",
      "worker",
      args.workerRole ?? null,
      args.title ?? null,
      now,
    );
  return {
    id,
    userId: args.userId,
    parentId: args.parentSessionId ?? null,
    status: "active",
    kind: "worker",
    title: args.title ?? null,
    createdAt: now,
  };
}

/** Mark a session archived (status='archived', ended_at=now). Used
 *  when a worker session finishes so it doesn't keep showing up as
 *  active in admin tooling. */
export function archiveSession(
  ctx: TenantContext,
  sessionId: string,
): void {
  ctx.db
    .prepare<[number, string], unknown>(
      `UPDATE sessions SET status = 'archived', ended_at = ? WHERE id = ?`,
    )
    .run(Date.now(), sessionId);
}

/** Look up the user's currently-active session, creating one on demand. */
export function ensureActiveSession(ctx: TenantContext, userId: string): ChatSession {
  const existing = ctx.db
    .prepare<
      [string],
      {
        id: string;
        user_id: string;
        parent_id: string | null;
        status: string;
        kind: string;
        title: string | null;
        created_at: number;
      }
    >(
      `SELECT id, user_id, parent_id, status, kind, title, created_at
       FROM sessions
       WHERE user_id = ? AND status = 'active' AND kind = 'user'
         AND channel_id IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get(userId);
  if (existing) {
    return rowToSession(existing);
  }
  const id = `session_${randomUUID()}`;
  const now = Date.now();
  // Stamp the host's `package.json/version` onto fresh sessions so
  // the boot-time tool-delta detector knows what tool catalog the
  // user started this conversation under. Missing version (dev
  // checkout with a corrupt package.json, packaging glitch) is
  // logged-and-swallowed at getPackageVersion's call site — we
  // store NULL and the detector treats that as "don't know, skip".
  const appVersion = getPackageVersion();
  ctx.db
    .prepare<
      [string, string, string, string, number, string | null],
      unknown
    >(
      `INSERT INTO sessions
         (id, user_id, status, kind, created_at, created_under_app_version)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, userId, "active", "user", now, appVersion);
  return {
    id,
    userId,
    parentId: null,
    status: "active",
    kind: "user",
    title: null,
    createdAt: now,
  };
}

export function appendMessage(
  ctx: TenantContext,
  session: ChatSession,
  msg: { role: ChatMessage["role"]; content: string },
): ChatMessage {
  const id = `msg_${randomUUID()}`;
  const now = Date.now();
  ctx.db
    .prepare<
      [string, string, string, string, number],
      unknown
    >(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, session.id, msg.role, msg.content, now);
  return { id, sessionId: session.id, role: msg.role, content: msg.content, createdAt: now };
}

/**
 * Persist a structured pi-ai Message (assistant w/ tool calls,
 * toolResult, etc.). The full Message JSON goes into `content` and
 * the row's role tracks the pi-ai role mapping (`toolResult` →
 * `"tool"` so the existing role union covers it).
 *
 * Mirrors the closed-source repo's pattern of stuffing the entire
 * AgentMessage JSON into a single column — keeps the schema simple
 * and lets us re-hydrate the agent's exact message shape on resume.
 */
export function appendAgentMessage(
  ctx: TenantContext,
  session: ChatSession,
  msg: AssistantMessage | ToolResultMessage | UserMessage,
): ChatMessage {
  const id = `msg_${randomUUID()}`;
  const now = Date.now();
  const role: ChatMessage["role"] =
    msg.role === "toolResult" ? "tool" : msg.role;
  const content = JSON.stringify(msg);
  ctx.db
    .prepare<
      [string, string, string, string, number],
      unknown
    >(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, session.id, role, content, now);
  return { id, sessionId: session.id, role, content, createdAt: now };
}

/**
 * Re-hydrate persisted rows into the structured pi-ai Message log
 * the agent loop expects. Plain-text rows (role=user with non-JSON
 * content, the legacy form) are upgraded into pi-ai UserMessage/
 * AssistantMessage shells.
 */
/**
 * Re-hydrate persisted rows from a SPECIFIC session into the
 * structured pi-ai Message log. Use this for the LLM hot path so
 * compacted (=archived) parent sessions don't bleed back into the
 * agent's context. The wider `loadAgentHistory(userId)` overload
 * exists for compatibility and now wraps this one against the
 * user's active session.
 */
export function loadAgentHistoryForSession(
  ctx: TenantContext,
  sessionId: string,
  defaults: {
    api: AssistantMessage["api"];
    provider: AssistantMessage["provider"];
    model: string;
  },
): { messages: Message[]; rows: ChatMessage[] } {
  const rows = listMessagesForSession(ctx, sessionId);
  const out: Message[] = [];
  for (const r of rows) {
    const parsed = tryParseMessage(r.content);
    if (
      parsed &&
      (parsed.role === "user" ||
        parsed.role === "assistant" ||
        parsed.role === "toolResult")
    ) {
      // Skip broken assistant rows (stopReason=error/aborted).
      //
      // Motivation (Yu, 2026-09-16 20:38, session_fd95eae5): a
      // provider 400 ("The conversation must end with a user
      // message") wrote a broken assistant row to SQLite with
      // stopReason="error". Every subsequent turn on that session
      // loaded the broken row into messages, and pi-agent-core
      // eventually shipped a request whose last message was that
      // very broken assistant — provider 400'd again in a tight
      // loop.
      //
      // The row is preserved on disk (session tree entry stays
      // untouched, UI still renders the failed turn). We only
      // drop it from the LLM-visible history the next turn is
      // built on. A dropped assistant is also assumed to have
      // no meaningful toolCalls to answer — pi never got to run
      // them — so we do NOT need to also drop trailing tool
      // results: the tool result chain is entirely broken here
      // and any lingering toolResult rows will be filtered by
      // the existing orphan sweeps (filterOrphanedToolResults,
      // stripNestedOrphanToolBlocks).
      if (
        parsed.role === "assistant" &&
        (parsed.stopReason === "error" || parsed.stopReason === "aborted")
      ) {
        continue;
      }
      out.push(parsed);
      continue;
    }
    if (r.role === "user") {
      out.push({
        role: "user",
        content: [{ type: "text", text: r.content }],
        timestamp: r.createdAt,
      });
    } else if (r.role === "assistant") {
      out.push({
        role: "assistant",
        content: [{ type: "text", text: r.content }],
        api: defaults.api,
        provider: defaults.provider,
        model: defaults.model,
        usage: zeroUsage(),
        stopReason: "stop",
        timestamp: r.createdAt,
      });
    }
  }
  return { messages: filterOrphanToolResults(out), rows };
}

/**
 * Drop toolResult messages whose toolCallId does not appear in any
 * assistant message's tool_call blocks.  After compaction the summary
 * replaces earlier messages, so fork_tail tool_result rows may
 * reference tool_call ids that no longer exist.  The LLM returns 400
 * "tool_call_id … is not found" for these orphans.
 */
export function filterOrphanToolResults(messages: Message[]): Message[] {
  const toolCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const block of m.content) {
        const b = block as unknown as Record<string, unknown>;
        if (b.type === "toolCall" && typeof b.id === "string") {
          toolCallIds.add(b.id);
        }
      }
    }
  }
  return messages.filter((m) => {
    if (m.role === "toolResult" && "toolCallId" in m) {
      return toolCallIds.has(
        (m as unknown as Record<string, unknown>).toolCallId as string,
      );
    }
    return true;
  });
}

export function loadAgentHistory(
  ctx: TenantContext,
  userId: string,
  defaults: {
    api: AssistantMessage["api"];
    provider: AssistantMessage["provider"];
    model: string;
  },
): Message[] {
  const rows = listMessagesForUser(ctx, userId);
  const out: Message[] = [];
  for (const r of rows) {
    const parsed = tryParseMessage(r.content);
    if (parsed && (parsed.role === "user" || parsed.role === "assistant" || parsed.role === "toolResult")) {
      out.push(parsed);
      continue;
    }
    // Legacy plain-text row (PR #21a and earlier).
    if (r.role === "user") {
      out.push({
        role: "user",
        content: [{ type: "text", text: r.content }],
        timestamp: r.createdAt,
      });
    } else if (r.role === "assistant") {
      out.push({
        role: "assistant",
        content: [{ type: "text", text: r.content }],
        api: defaults.api,
        provider: defaults.provider,
        model: defaults.model,
        usage: zeroUsage(),
        stopReason: "stop",
        timestamp: r.createdAt,
      });
    }
    // tool / system rows that aren't structured JSON are dropped —
    // they predate persistence support and have nothing to replay.
  }
  return out;
}

function tryParseMessage(content: string): Message | null {
  if (!content || content[0] !== "{") return null;
  try {
    const obj = JSON.parse(content) as { role?: unknown };
    if (
      obj &&
      typeof obj === "object" &&
      typeof obj.role === "string" &&
      (obj.role === "user" || obj.role === "assistant" || obj.role === "toolResult")
    ) {
      return obj as Message;
    }
    return null;
  } catch {
    return null;
  }
}

function zeroUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Return the user's full conversation, chronological. PR #21 keeps it simple. */
/** Per-session, chronological. Used by the chat hot path (which
 *  must not pull in messages from compacted parent sessions). */
/**
 * Paged variant of listMessagesForSession. Used by the WebSocket
 * history handler when the client pins to a specific session
 * (channel sessions in the sidebar, for instance). Same paging
 * semantics as listMessagesForUserPage — (created_at, id) cursor,
 * configurable limit, hasMore probe — just filtered to one
 * session id.
 */
export function listMessagesForSessionPage(
  ctx: TenantContext,
  sessionId: string,
  opts: { limit?: number; before?: string } = {},
): MessagePage {
  const requested = Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(HISTORY_PAGE_MAX, Number(opts.limit)))
    : HISTORY_PAGE_DEFAULT;
  const probe = requested + 1;

  let cursor: { ts: number; id: string } | null = null;
  if (opts.before) {
    const row = ctx.db
      .prepare<[string, string], { id: string; created_at: number }>(
        `SELECT id, created_at FROM messages WHERE id = ? AND session_id = ?`,
      )
      .get(opts.before, sessionId);
    if (row) cursor = { ts: row.created_at, id: row.id };
  }

  const rows = cursor
    ? ctx.db
        .prepare<
          [string, number, number, string, number],
          {
            id: string;
            session_id: string;
            role: string;
            content: string;
            created_at: number;
          }
        >(
          `SELECT id, session_id, role, content, created_at, turn_number
             FROM messages
            WHERE session_id = ?
              AND (created_at < ? OR (created_at = ? AND id < ?))
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(sessionId, cursor.ts, cursor.ts, cursor.id, probe)
    : ctx.db
        .prepare<
          [string, number],
          {
            id: string;
            session_id: string;
            role: string;
            content: string;
            created_at: number;
          }
        >(
          `SELECT id, session_id, role, content, created_at, turn_number
             FROM messages
            WHERE session_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(sessionId, probe);

  const hasMore = rows.length > requested;
  const trimmed = hasMore ? rows.slice(0, requested) : rows;
  // SELECTed in DESC order so the cursor logic works; flip to ASC
  // for the wire reply since the chat shell reads oldest-first.
  trimmed.reverse();

  let turnsBefore = 0;
  if (trimmed.length > 0) {
    const oldest = trimmed[0];
    const maxTurnRow = ctx.db
      .prepare<[string, number], { max_turn: number | null; c: number }>(
        `SELECT MAX(turn_number) as max_turn, count(*) as c FROM messages
         WHERE session_id = ? AND role = 'user' AND created_at < ?`,
      )
      .get(sessionId, oldest.created_at);
    turnsBefore = maxTurnRow?.max_turn ?? maxTurnRow?.c ?? 0;
  }

  return {
    messages: trimmed.map((r: any) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      turnNumber: r.turn_number ?? null,
    })),
    hasMore,
    turnsBefore,
  };
}

export function listMessagesForSession(
  ctx: TenantContext,
  sessionId: string,
): ChatMessage[] {
  return ctx.db
    .prepare<
      [string],
      {
        id: string;
        session_id: string;
        role: string;
        content: string;
        created_at: number;
      }
    >(
      `SELECT id, session_id, role, content, created_at, turn_number
       FROM messages
       WHERE session_id = ?
       ORDER BY created_at ASC`,
    )
    .all(sessionId)
    .map((r: any) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      turnNumber: r.turn_number ?? null,
    }));
}

export function listMessagesForUser(ctx: TenantContext, userId: string): ChatMessage[] {
  return ctx.db
    .prepare<
      [string],
      {
        id: string;
        session_id: string;
        role: string;
        content: string;
        created_at: number;
      }
    >(
      `SELECT m.id, m.session_id, m.role, m.content, m.created_at, m.turn_number
       FROM messages m
       JOIN sessions s ON m.session_id = s.id
       WHERE s.user_id = ?
         AND s.kind = 'user'
         AND s.channel_id IS NULL
         AND s.status IN ('active', 'compacted')
       ORDER BY m.created_at ASC`,
    )
    .all(userId)
    .map((r: any) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      turnNumber: r.turn_number ?? null,
    }));
}

/** Hard caps on page size. Server enforces; clients can request
 *  smaller. The 500 ceiling is generous — most chat UIs render at
 *  most ~50 at a time — but caps catastrophic misuse. */
export const HISTORY_PAGE_DEFAULT = 100;
export const HISTORY_PAGE_MAX = 500;

export interface MessagePage {
  /** Oldest-first slice of the user's transcript. */
  messages: ChatMessage[];
  /** True when at least one message older than the slice exists.
   *  Drives the "Load earlier" button on the client. */
  hasMore: boolean;
  /** Number of user-role messages that exist before the oldest
   *  message in this page. Lets the client compute correct
   *  turn numbers when history has been compacted. */
  turnsBefore: number;
}

/**
 * Return the most recent `limit` messages for `userId`, optionally
 * walking back from a `before` cursor (exclusive).
 *
 * The query trick: we sort DESC + LIMIT to pick the right slice,
 * then reverse in JS so the public API stays oldest-first (the
 * format the chat UI prepends / appends without re-sorting).
 *
 * `hasMore` is computed by asking for one extra row; if the DB
 * returned `limit + 1`, there's more older content and we drop
 * the spare. This is one round-trip with one index seek.
 */
export function listMessagesForUserPage(
  ctx: TenantContext,
  userId: string,
  opts: { limit?: number; before?: string } = {},
): MessagePage {
  const requested = Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(HISTORY_PAGE_MAX, Number(opts.limit)))
    : HISTORY_PAGE_DEFAULT;
  const probe = requested + 1;

  // Resolve `before` to a (created_at, id) tuple so we can do a
  // strict "older than" comparison that survives same-ms inserts.
  // If `before` doesn't resolve to an existing row we ignore the
  // cursor and return the latest page — stale ids come up when
  // the user follows a deep link to a deleted message.
  //
  // Note we filter by `s.kind = 'user'` everywhere here. The chat
  // UI is for the user's chat sessions only; worker sessions
  // (kind='worker') belong to the workboard plugin's transcript
  // surface and have their own viewer (`/tasks/:id/history`).
  // Mixing them here used to surface empty assistant messages
  // from worker LLM runs in the user's chat scrollback.
  let cursor: { ts: number; id: string } | null = null;
  if (opts.before) {
    const row = ctx.db
      .prepare<[string, string], { id: string; created_at: number }>(
        `SELECT m.id, m.created_at FROM messages m
         JOIN sessions s ON m.session_id = s.id
         WHERE m.id = ? AND s.user_id = ? AND s.kind = 'user'
              AND s.channel_id IS NULL`,
      )
      .get(opts.before, userId);
    if (row) cursor = { ts: row.created_at, id: row.id };
  }

  const rows = cursor
    ? ctx.db
        .prepare<
          [string, number, number, string, number],
          {
            id: string;
            session_id: string;
            role: string;
            content: string;
            created_at: number;
          }
        >(
          `SELECT m.id, m.session_id, m.role, m.content, m.created_at, m.turn_number
           FROM messages m
           JOIN sessions s ON m.session_id = s.id
           WHERE s.user_id = ? AND s.kind = 'user'
             AND s.channel_id IS NULL
             AND s.status IN ('active', 'compacted')
             AND (m.entry_type IS NULL OR m.entry_type = 'message')
             AND (m.created_at < ?
                  OR (m.created_at = ? AND m.id < ?))
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT ?`,
        )
        .all(userId, cursor.ts, cursor.ts, cursor.id, probe)
    : ctx.db
        .prepare<
          [string, number],
          {
            id: string;
            session_id: string;
            role: string;
            content: string;
            created_at: number;
          }
        >(
          `SELECT m.id, m.session_id, m.role, m.content, m.created_at, m.turn_number
           FROM messages m
           JOIN sessions s ON m.session_id = s.id
           WHERE s.user_id = ? AND s.kind = 'user'
             AND s.channel_id IS NULL
             AND s.status IN ('active', 'compacted')
             AND (m.entry_type IS NULL OR m.entry_type = 'message')
           ORDER BY m.created_at DESC, m.id DESC
           LIMIT ?`,
        )
        .all(userId, probe);

  const hasMore = rows.length > requested;
  const sliced = hasMore ? rows.slice(0, requested) : rows;
  // Public API returns oldest-first.
  sliced.reverse();

  // Count user-role messages before the oldest message in this page.
  let turnsBefore = 0;
  if (sliced.length > 0) {
    const oldest = sliced[0];
    const maxTurnRow = ctx.db
      .prepare<
        [string, number],
        { max_turn: number | null; c: number }
      >(
        `SELECT MAX(m.turn_number) as max_turn, count(*) as c
         FROM messages m
         JOIN sessions s ON m.session_id = s.id
         WHERE s.user_id = ? AND s.kind = 'user'
           AND s.channel_id IS NULL
           AND s.status IN ('active', 'compacted')
           AND (m.entry_type IS NULL OR m.entry_type = 'message')
           AND m.created_at < ?`,
      )
      .get(userId, oldest.created_at);
    turnsBefore = maxTurnRow?.max_turn ?? maxTurnRow?.c ?? 0;
  }

  return {
    hasMore,
    turnsBefore,
    messages: sliced.map((r: any) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      turnNumber: r.turn_number ?? null,
    })),
  };
}

/** Load a page of messages AFTER a given cursor (newer messages). */
export function listMessagesForUserPageAfter(
  ctx: TenantContext,
  userId: string,
  opts: { limit?: number; after?: string } = {},
): MessagePage {
  const requested = Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(HISTORY_PAGE_MAX, Number(opts.limit)))
    : HISTORY_PAGE_DEFAULT;
  const probe = requested + 1;

  let cursor: { ts: number; id: string } | null = null;
  if (opts.after) {
    const row = ctx.db
      .prepare<[string, string], { id: string; created_at: number }>(
        `SELECT m.id, m.created_at FROM messages m
         JOIN sessions s ON m.session_id = s.id
         WHERE m.id = ? AND s.user_id = ? AND s.kind = 'user'
               AND s.channel_id IS NULL`,
      )
      .get(opts.after, userId);
    if (row) cursor = { ts: row.created_at, id: row.id };
  }

  const rows = cursor
    ? ctx.db
        .prepare<
          [string, number, number, string, number],
          { id: string; session_id: string; role: string; content: string; created_at: number; turn_number?: number | null }
        >(
          `SELECT m.id, m.session_id, m.role, m.content, m.created_at, m.turn_number
           FROM messages m
           JOIN sessions s ON m.session_id = s.id
           WHERE s.user_id = ? AND s.kind = 'user'
             AND s.channel_id IS NULL
             AND s.status IN ('active', 'compacted')
             AND (m.entry_type IS NULL OR m.entry_type = 'message')
             AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))
           ORDER BY m.created_at ASC, m.id ASC
           LIMIT ?`,
        )
        .all(userId, cursor.ts, cursor.ts, cursor.id, probe)
    : [];

  const hasMore = rows.length > requested;
  const sliced = rows.slice(0, requested);

  let turnsBefore = 0;
  if (sliced.length > 0) {
    const oldest = sliced[0];
    const maxTurnRow = ctx.db
      .prepare<
        [string, number],
        { max_turn: number | null; c: number }
      >(
        `SELECT MAX(m.turn_number) as max_turn, count(*) as c
         FROM messages m
         JOIN sessions s ON m.session_id = s.id
         WHERE s.user_id = ? AND s.kind = 'user'
           AND s.channel_id IS NULL
           AND s.status IN ('active', 'compacted')
           AND (m.entry_type IS NULL OR m.entry_type = 'message')
           AND m.created_at < ?`,
      )
      .get(userId, oldest.created_at);
    turnsBefore = maxTurnRow?.max_turn ?? maxTurnRow?.c ?? 0;
  }

  return {
    hasMore,
    turnsBefore,
    messages: sliced.map((r: any) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      turnNumber: r.turn_number ?? null,
    })),
  };
}

/**
 * Find a session by id, scoped to a specific user. Returns undefined
 * if the session doesn't exist or belongs to a different user.
 */
export function findSessionById(
  ctx: TenantContext,
  userId: string,
  sessionId: string,
): ChatSession | undefined {
  const row = ctx.db
    .prepare<
      [string, string],
      {
        id: string;
        user_id: string;
        parent_id: string | null;
        status: string;
        kind: string;
        title: string | null;
        created_at: number;
      }
    >(
      `SELECT id, user_id, parent_id, status, kind, title, created_at
       FROM sessions WHERE id = ? AND user_id = ?`,
    )
    .get(sessionId, userId);
  return row ? rowToSession(row) : undefined;
}

function rowToSession(r: {
  id: string;
  user_id: string;
  parent_id: string | null;
  status: string;
  kind: string;
  title: string | null;
  created_at: number;
}): ChatSession {
  return {
    id: r.id,
    userId: r.user_id,
    parentId: r.parent_id,
    status: r.status as ChatSession["status"],
    kind: r.kind as ChatSession["kind"],
    title: r.title,
    createdAt: r.created_at,
  };
}

// ── Search ──────────────────────────────────────────────────────

export interface SearchHit {
  id: string;
  sessionId: string;
  role: ChatMessage["role"];
  /** Raw content (JSON or plain text). Caller uses toWire() for display. */
  content: string;
  createdAt: number;
  /** Snippet of the matched text (plain, no JSON wrappers). */
  snippet: string;
}

/**
 * Full-text search across a user's chat messages. Returns up to
 * `limit` hits (newest first) whose plain-text content contains
 * `query` (case-insensitive LIKE). Only searches user + assistant
 * messages in non-channel, non-worker sessions.
 */
export function searchMessages(
  ctx: TenantContext,
  userId: string,
  query: string,
  opts: { limit?: number; sessionId?: string } = {},
): SearchHit[] {
  const limit = Math.min(opts.limit ?? 30, 100);
  const like = `%${query}%`;

  // Scoped to one session chain: the admin viewer reads a single user's
  // conversation, and "search this conversation" must mean that conversation
  // and its compacted ancestors — not every session the tenant holds.
  if (opts.sessionId) {
    const chain: string[] = [];
    let cur: string | undefined = opts.sessionId;
    for (let guard = 0; cur && guard < 100; guard++) {
      chain.push(cur);
      const row: { parent_id: string | null } | undefined = ctx.db
        .prepare<[string], { parent_id: string | null }>(
          "SELECT parent_id FROM sessions WHERE id = ?",
        )
        .get(cur);
      cur = row?.parent_id ?? undefined;
    }
    const placeholders = chain.map(() => "?").join(",");
    const rows = ctx.db
      .prepare<
        unknown[],
        { id: string; session_id: string; role: string; content: string; created_at: number }
      >(
        `SELECT m.id, m.session_id, m.role, m.content, m.created_at
           FROM messages m
          WHERE m.session_id IN (${placeholders})
            AND (m.entry_type IS NULL OR m.entry_type = 'message')
            AND m.role IN ('user','assistant')
            AND m.content LIKE ?
          ORDER BY m.created_at DESC
          LIMIT ?`,
      )
      .all(...chain, like, limit);
    return rows.map((r) => toHit(r, query));
  }

  const rows = ctx.db
    .prepare<
      [string, string, number],
      {
        id: string;
        session_id: string;
        role: string;
        content: string;
        created_at: number;
      }
    >(
      `SELECT m.id, m.session_id, m.role, m.content, m.created_at
       FROM messages m
       JOIN sessions s ON m.session_id = s.id
       WHERE s.user_id = ? AND s.kind = 'user'
         AND s.channel_id IS NULL
         AND s.status IN ('active', 'compacted')
         AND (m.entry_type IS NULL OR m.entry_type = 'message')
         AND m.role IN ('user', 'assistant')
         AND m.content LIKE ?
       ORDER BY m.created_at DESC
       LIMIT ?`,
    )
    .all(userId, like, limit);

  return rows.map((r) => toHit(r, query));
}

/** Shared by both search paths: plain-text window around the match. */
function toHit(
  r: { id: string; session_id: string; role: string; content: string; created_at: number },
  query: string,
): SearchHit {
    // Extract a plain-text snippet from the content for display.
    let plain = r.content;
    if (plain.startsWith("{")) {
      try {
        const parsed = JSON.parse(plain) as Record<string, unknown>;
        if (typeof parsed.content === "string") {
          plain = parsed.content;
        } else if (Array.isArray(parsed.content)) {
          plain = (parsed.content as Array<Record<string, unknown>>)
            .filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string)
            .join(" ");
        }
      } catch { /* use raw */ }
    }
    // Find a window around the first match
    const lowerPlain = plain.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const idx = lowerPlain.indexOf(lowerQuery);
    let snippet: string;
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(plain.length, idx + query.length + 40);
      snippet = (start > 0 ? "…" : "") + plain.slice(start, end) + (end < plain.length ? "…" : "");
    } else {
      snippet = plain.slice(0, 80) + (plain.length > 80 ? "…" : "");
    }

    return {
      id: r.id,
      sessionId: r.session_id,
      role: r.role as ChatMessage["role"],
      content: r.content,
      createdAt: r.created_at,
      snippet,
    };
}

/**
 * Delete all messages in a session that were created after the given
 * message. The anchor message itself is also deleted (the caller will
 * re-insert the edited version). Returns the number of rows removed.
 */
export function truncateAfterMessage(
  ctx: TenantContext,
  sessionId: string,
  messageId: string,
): number {
  // Look up the anchor message's created_at so we can use it as a
  // threshold. We also delete the anchor itself (>= not >) because
  // the caller replaces it with the edited text.
  const anchor = ctx.db
    .prepare<[string, string], { created_at: number }>(
      `SELECT created_at FROM messages WHERE id = ? AND session_id = ?`,
    )
    .get(messageId, sessionId);
  if (!anchor) return 0;
  const result = ctx.db
    .prepare<[string, number], unknown>(
      `DELETE FROM messages WHERE session_id = ? AND created_at >= ?`,
    )
    .run(sessionId, anchor.created_at);
  return result.changes;
}

/**
 * Append an `[interrupted]` suffix to a message's content so the UI
 * (and future context builds) know this assistant turn was cut short
 * by a user-initiated abort. No-op if the message doesn't exist or
 * already ends with the marker.
 */
export function markMessageInterrupted(
  ctx: TenantContext,
  messageId: string,
): boolean {
  const MARKER = "\n\n[interrupted]";
  const row = ctx.db
    .prepare<[string], { content: string }>(
      `SELECT content FROM messages WHERE id = ?`,
    )
    .get(messageId);
  if (!row || row.content.endsWith(MARKER)) return false;

  let updated: string;
  // If content is structured JSON (pi-ai Message), inject the marker
  // into the last text block so the JSON stays parseable by toWire.
  // Appending raw text after the closing `}` breaks JSON.parse and
  // causes the entire JSON to render as plain text in the UI.
  if (row.content.startsWith("{")) {
    try {
      const parsed = JSON.parse(row.content);
      if (parsed && parsed.role === "assistant" && Array.isArray(parsed.content)) {
        // Find the last text block and append the marker.
        const parts = parsed.content as Array<{ type: string; text?: string }>;
        const lastText = [...parts].reverse().find((p) => p.type === "text");
        if (lastText && typeof lastText.text === "string") {
          lastText.text += MARKER;
        } else {
          // No text block — add one.
          parts.push({ type: "text", text: MARKER.trimStart() });
        }
        updated = JSON.stringify(parsed);
      } else {
        // JSON but not an assistant message — append outside.
        updated = row.content + MARKER;
      }
    } catch {
      // Not valid JSON despite starting with { — plain text path.
      updated = row.content + MARKER;
    }
  } else {
    // Plain text content (legacy path).
    updated = row.content + MARKER;
  }

  ctx.db
    .prepare<[string, string], unknown>(
      `UPDATE messages SET content = ? WHERE id = ?`,
    )
    .run(updated, messageId);
  return true;
}

// ── history_around: load messages surrounding a target message ────

export function getMessagesAroundId(
  ctx: TenantContext,
  userId: string,
  messageId: string,
  contextSize: number,
): { messages: ChatMessage[]; hasMoreBefore: boolean; hasMoreAfter: boolean } | null {
  // Find the target message and its timestamp
  const target = ctx.db
    .prepare<[string, string], { id: string; session_id: string; created_at: number }>(
      `SELECT m.id, m.session_id, m.created_at FROM messages m
       JOIN sessions s ON m.session_id = s.id
       WHERE m.id = ? AND s.user_id = ? AND s.kind = 'user'
             AND s.channel_id IS NULL`,
    )
    .get(messageId, userId);
  if (!target) return null;

  const half = Math.ceil(contextSize / 2);

  // Messages before (inclusive of target), oldest first
  const beforeRows = ctx.db
    .prepare<[string, number, number, string, number], { id: string; session_id: string; role: string; content: string; created_at: number }>(
      `SELECT m.id, m.session_id, m.role, m.content, m.created_at
       FROM messages m
       JOIN sessions s ON m.session_id = s.id
       WHERE s.user_id = ? AND s.kind = 'user' AND s.channel_id IS NULL
         AND s.status IN ('active', 'compacted')
         AND (m.entry_type IS NULL OR m.entry_type = 'message')
         AND (m.created_at < ? OR (m.created_at = ? AND m.id <= ?))
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ?`,
    )
    .all(userId, target.created_at, target.created_at, target.id, half + 1);

  // Messages after target, oldest first
  const afterRows = ctx.db
    .prepare<[string, number, number, string, number], { id: string; session_id: string; role: string; content: string; created_at: number }>(
      `SELECT m.id, m.session_id, m.role, m.content, m.created_at
       FROM messages m
       JOIN sessions s ON m.session_id = s.id
       WHERE s.user_id = ? AND s.kind = 'user' AND s.channel_id IS NULL
         AND s.status IN ('active', 'compacted')
         AND (m.entry_type IS NULL OR m.entry_type = 'message')
         AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))
       ORDER BY m.created_at ASC, m.id ASC
       LIMIT ?`,
    )
    .all(userId, target.created_at, target.created_at, target.id, half + 1);

  const hasMoreBefore = beforeRows.length > half;
  const hasMoreAfter = afterRows.length > half;

  // Trim to requested size
  const before = beforeRows.slice(0, half).reverse(); // oldest first
  const after = afterRows.slice(0, half);

  // Combine: before (includes target) + after
  const combined = [...before, ...after];
  // Dedupe (target might appear in both)
  const seen = new Set<string>();
  const unique = combined.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });

  const messages: ChatMessage[] = unique.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    role: r.role as ChatMessage["role"],
    content: r.content,
    createdAt: r.created_at,
  }));
  return { messages, hasMoreBefore, hasMoreAfter };
}
