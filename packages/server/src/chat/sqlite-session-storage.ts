/**
 * DEBUG LOGGING GATE
 *
 * This file used to unconditionally console.log every getPathToRoot
 * call plus one line per entry in the branch (200+ lines per
 * request on a 44-turn session). At scale this saturated stdout,
 * blocked the Node.js event loop, and produced the observed
 * "tianshu server hung for 44s" symptom Yu reported 2026-09-13:
 * during the hang, local-bridge WebSocket clients accumulated
 * ECONNREFUSED / "no response for 900+s" → "assuming dead link".
 *
 * All storage debug logs are now gated behind TIANSHU_STORAGE_DEBUG=1.
 * The scan-and-log loop inside getPathToRoot (which JSON.stringified
 * every entry to find toolu_bdrk_* ids for the log line) is also
 * skipped entirely when the gate is off — the CPU cost was itself
 * part of the hang, not just the log I/O.
 *
 * SECOND-ORDER RULE (2026-09-14): if you're temporarily adding a
 * console.log to trace a specific bug, wrap it in `dbg()` from the
 * start — never a bare console.log. Commit 69e5ff4 added two raw
 * investigation and forgot to gate them; they then flooded every
 * production log until Yu asked for them to be removed on 09-14.
 * The `dbg()` helper below exists precisely so this cost is opt-in.
 */
const STORAGE_DEBUG = process.env.TIANSHU_STORAGE_DEBUG === "1";
function dbg(msg: string): void {
  if (STORAGE_DEBUG) log.info(msg);
}

// SQLite-backed implementation of pi-agent-core's
// `SessionStorage<TMetadata>` interface.
//
// Why this exists: pi's harness reads/writes a session as a tree
// of typed entries (message, compaction, label, model_change, ...).
// Tianshu has its own `messages` SQLite table (extended in
// migration 003 with entry_type / entry_details / parent_id) and
// wants to keep using it — so we expose pi's interface as a thin
// adapter on top of the SQL.
//
// Mapping cheat sheet:
//   pi entry             | tianshu messages row
//   ---------------------|----------------------------------------------
//   { type: "message" }  | role ∈ {user,assistant,tool},
//                          content = JSON.stringify(AgentMessage),
//                          entry_type = "message",
//                          entry_details = NULL
//   any other type       | role = "system",
//                          content = "" (unused),
//                          entry_type = entry.type,
//                          entry_details = JSON.stringify(rest of entry)
//
// `parent_id` always points at the entry that came immediately
// before this one in the active branch (NULL for the first entry).
// `sessions.leaf_id` records the most-recently-appended entry in
// the active branch.
//
// `findEntries(type)` reverses: pulls rows by entry_type, then
// reconstructs the typed entry from `entry_details` (plus core
// fields).

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  Entry,
  SessionMetadata,
} from "./pi-compat/index.js";
import type {
  AssistantMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { TenantContext } from "../core/index.js";
import {
  cacheGet,
  cachePut,
  fitImageContent,
  fitToLimit,
  imageFitCacheKey,
} from "./image-fit.js";

import { createLogger } from "../setup/logger.js";

const log = createLogger("sqlite-session-storage");


/**
 * How `getPathToRoot` should hydrate stored `{type:"image"}` parts
 * before handing the path back to pi's LLM call site.
 *
 * `userHome` is the per-user root the wire-side `path` field is
 * relative to (e.g. `/tenant/users/<userId>`). `imageMaxBytes` is
 * the model's encoded-base64 budget; `supportsImages` is the
 * vision flag from `ResolvedModelInfo`.
 *
 * Caller leaves this unset on storages that don't drive an LLM
 * call (manual compact, repo-level fork, tests). In that case
 * `getPathToRoot` returns image parts with their stored shape
 * untouched. */
export interface ImageInflateOptions {
  userHome: string;
  imageMaxBytes: number;
  supportsImages: boolean;
}

interface MessagesRow {
  id: string;
  session_id: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  parent_id: string | null;
  entry_type: string;
  entry_details: string | null;
  created_at: number;
}

interface SessionRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  status: string;
  kind: string;
  worker_role: string | null;
  title: string | null;
  leaf_id: string | null;
  created_at: number;
}

export interface SqliteSessionMetadata extends SessionMetadata {
  /** Tenant id. Same value for the lifetime of a session. */
  tenantId: string;
  /** Owner user id. */
  userId: string;
  /** Worker / chat / system kind, mirrors `sessions.kind`. */
  kind: "user" | "worker" | "system";
  /** Optional worker role tag (e.g. "llm"). */
  workerRole: string | null;
  /** Parent session id (for forks). Undefined for root sessions.
   *  Storage layer stores NULL in SQL; the mapper below converts
   *  `NULL → undefined` so the type matches pi 0.85's SessionMetadata
   *  contract (`parentSessionId?: string`). */
  parentSessionId?: string;
  /** Session display title. */
  title: string | null;
}

/**
 * Sidecar slot the chat handler uses to attach `attachments[]`
 * to the next user message the harness creates. Workboard /
 * worker callers don't need this; chat callers set it just before
 * `harness.prompt()` and clear it inside the consumer.
 *
 * Why it's a per-storage field rather than a parameter: the
 * harness owns user-message creation, so we have no callsite to
 * pass attachments through. The closure-style sidecar lets the
 * storage stamp them onto the JSON for the *first* user-role
 * message it sees, then forget.
 */
export interface PendingUserAttachments {
  /** Cleared after the first user message lands. Subsequent
   *  user messages in the same turn (e.g. follow-up after a
   *  tool result) won't pick this up. */
  attachments: unknown[];
}

/**
 * How many recent user turns to load full content for. Older entries
 * get a lightweight stub instead — `progressiveHistoryTransform`
 * would replace them with archived markers anyway, so we skip the
 * expensive JSON parse at the SQL level.
 *
 * Must be >= the `recentTurnsToKeep` value used by
 * `progressiveHistoryTransform` (default 5). We use a slightly
 * higher margin (8) so the orphan filters still have enough
 * real content to inspect in the transition zone.
 */
const CONTENT_PROJECTION_RECENT_TURNS = 8;

// pi 0.85 no longer exports SessionStorage; the equivalent contract
// (Storage) lives at a lower level and is implemented by
// packages/server/src/chat/sqlite-storage.ts. This class stays as
// tianshu-specific glue: it owns the attachments/inbox-event handoff
// slots the chat handler stamps onto the next user message, and it
// exposes the legacy image-inflate + progressive-history helpers that
// existing recall-tool / handler paths still consume against a raw SQL
// projection of the messages table.
export class SqliteSessionStorage
{
  /** Optional: when set, the next user-role message persisted
   *  through `appendEntry` gets the `attachments` array spliced
   *  into its JSON content as a sibling field. Cleared after one
   *  use. */
  pendingUserAttachments: PendingUserAttachments | null = null;
  /** Inbox events to splice onto the next persisted user message. */
  pendingInboxEvents: unknown[] | null = null;
  /**
   * What the user typed, without the scaffolding that rides along in
   * the message text (pinned-context blocks, <send-to> instructions).
   *
   * Spliced onto the next persisted user message so `toWire` can echo
   * the user's own words. Without it the optimistic bubble shows the
   * clean text, then the server's echo replaces it with the raw
   * content and the UI visibly re-renders mid-flash.
   */
  pendingDisplayText: string | null = null;

  /** Optional: when set, `getPathToRoot` reads the bytes for every
   *  `{type:"image"}` part it finds in a user message, runs them
   *  through `fitToLimit`, and emits a fresh ImageContent with
   *  inline base64. Failed reads degrade to a short text note —
   *  same shape the chat handler used to write before N+6.4. */
  imageInflate: ImageInflateOptions | null = null;

  private _cachedPath: { leafId: string; entries: Entry[] } | null = null;

  constructor(
    private readonly ctx: TenantContext,
    private readonly sessionId: string,
    options: { imageInflate?: ImageInflateOptions } = {},
  ) {
    this.imageInflate = options.imageInflate ?? null;
  }

  async getMetadata(): Promise<SqliteSessionMetadata> {
    const row = this.ctx.db
      .prepare<[string], SessionRow>(
        `SELECT id, user_id, parent_id, status, kind, worker_role, title, leaf_id, created_at
         FROM sessions WHERE id = ?`,
      )
      .get(this.sessionId);
    if (!row) throw new Error(`session not found: ${this.sessionId}`);
    return {
      id: row.id,
      createdAt: row.created_at,
      tenantId: this.ctx.tenantId,
      userId: row.user_id,
      kind: row.kind as SqliteSessionMetadata["kind"],
      workerRole: row.worker_role,
      parentSessionId: row.parent_id ?? undefined,
      title: row.title,
      storageVersion: 1,
    };
  }

  async getSessionName(): Promise<string | undefined> {
    const row = this.ctx.db
      .prepare<[string], { title: string | null }>(
        `SELECT title FROM sessions WHERE id = ?`,
      )
      .get(this.sessionId);
    return row?.title ?? undefined;
  }

  async getSessionStats(): Promise<{ messageCount: number; cachedTokens: number; uncachedTokens: number; totalTokens: number; costTotal: number }> {
    const count = this.ctx.db
      .prepare<[string], { cnt: number }>(
        `SELECT COUNT(*) as cnt FROM messages WHERE session_id = ?`,
      )
      .get(this.sessionId);
    return {
      messageCount: count?.cnt ?? 0,
      cachedTokens: 0,
      uncachedTokens: 0,
      totalTokens: 0,
      costTotal: 0,
    };
  }

  async getPathToRootOrCompaction(leafId: string | null): Promise<Entry[]> {
    return this.getPathToRoot(leafId);
  }

  async getLeafId(): Promise<string | null> {
    const row = this.ctx.db
      .prepare<[string], { leaf_id: string | null }>(
        `SELECT leaf_id FROM sessions WHERE id = ?`,
      )
      .get(this.sessionId);
    return row?.leaf_id ?? null;
  }

  async setLeafId(leafId: string | null): Promise<void> {
    this.ctx.db
      .prepare<[string | null, string], unknown>(
        `UPDATE sessions SET leaf_id = ? WHERE id = ?`,
      )
      .run(leafId, this.sessionId);
  }

  async createEntryId(): Promise<string> {
    return `msg_${randomUUID()}`;
  }

  async appendEntry(entry: Entry): Promise<void> {
    this._cachedPath = null;
    // If the chat handler stashed attachments for this turn,
    // splice them onto the first user message we persist.
    let mutated = entry;
    if (
      this.pendingUserAttachments &&
      entry.type === "message" &&
      entry.message.role === "user"
    ) {
      const m = entry.message as unknown as Record<string, unknown>;
      const merged = {
        ...m,
        attachments: this.pendingUserAttachments.attachments,
      };
      mutated = {
        ...entry,
        message: merged as unknown as typeof entry.message,
      };
      this.pendingUserAttachments = null;
    }
    // Splice the user's own text onto the same message, so the bubble
    // never shows scaffolding — even for the one frame between the
    // optimistic insert and the server echo.
    if (
      this.pendingDisplayText !== null &&
      mutated.type === "message" &&
      mutated.message.role === "user"
    ) {
      const m = mutated.message as unknown as Record<string, unknown>;
      mutated = {
        ...mutated,
        message: {
          ...m,
          displayText: this.pendingDisplayText,
        } as unknown as typeof mutated.message,
      };
      this.pendingDisplayText = null;
    }
    // Splice inbox events onto user message (same pattern).
    if (
      this.pendingInboxEvents &&
      mutated.type === "message" &&
      mutated.message.role === "user"
    ) {
      const m = mutated.message as unknown as Record<string, unknown>;
      mutated = {
        ...mutated,
        message: { ...m, inboxEvents: this.pendingInboxEvents } as unknown as typeof mutated.message,
      };
      this.pendingInboxEvents = null;
    }
    const row = entryToRow(this.sessionId, mutated);
    this.ctx.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          string | null,
          string,
          string | null,
          number,
        ],
        unknown
      >(
        `INSERT INTO messages
           (id, session_id, role, content, parent_id, entry_type, entry_details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.session_id,
        row.role,
        row.content,
        row.parent_id,
        row.entry_type,
        row.entry_details,
        row.created_at,
      );
    // Advance the leaf so the next appendMessage call picks this
    // row as its parent. Pi's Session class reads the leafId at
    // turn-start time but never writes it back — the storage owns
    // that responsibility. Without this, every entry in a turn
    // gets the SAME parent (the leaf at turn-start), which makes
    // path-to-root walk only return one entry.
    await this.setLeafId(mutated.id);
  }

  async getEntry(id: string): Promise<Entry | undefined> {
    const row = this.ctx.db
      .prepare<[string, string], MessagesRow>(
        `SELECT id, session_id, role, content, parent_id, entry_type, entry_details, created_at
         FROM messages WHERE session_id = ? AND id = ?`,
      )
      .get(this.sessionId, id);
    return row ? rowToEntry(row) : undefined;
  }

  async findEntries<TType extends Entry["type"]>(
    type: TType,
  ): Promise<Array<Extract<Entry, { type: TType }>>> {
    const rows = this.ctx.db
      .prepare<[string, string], MessagesRow>(
        `SELECT id, session_id, role, content, parent_id, entry_type, entry_details, created_at
         FROM messages WHERE session_id = ? AND entry_type = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(this.sessionId, type);
    return rows.map((r) => rowToEntry(r) as never);
  }

  // pi 0.85 dropped the `label` EntryType and stores labels via
  // Session.setLabel / Session.getLabel (backed by pi's Value<string>
  // KV). Callers that used to reach into SqliteSessionStorage.getLabel
  // now go through the pi session facade instead — no local shim.


  async getPathToRoot(leafId: string | null): Promise<Entry[]> {
    dbg(`[storage] getPathToRoot called, session=${this.sessionId}, leafId=${leafId?.slice(0, 8)}`);
    if (!leafId) return [];

    // ── Per-instance cache: same leafId within a turn skips re-query ──
    if (this._cachedPath?.leafId === leafId) {
      dbg(`[storage] getPathToRoot cache hit, session=${this.sessionId}`);
      return this._cachedPath.entries;
    }

    // ── Phase 1: Recursive CTE — walk parent_id chain from leaf ──
    // Only loads the active branch, not dead forks or orphaned rows.
    // Skeleton query omits `content` and `entry_details` (the heavy
    // columns) so we can decide which rows need full hydration.
    interface SkeletonRow {
      id: string;
      session_id: string;
      role: string;
      parent_id: string | null;
      entry_type: string;
      created_at: number;
    }
    const skeleton = this.ctx.db
      .prepare<[string, string, string], SkeletonRow>(
        `WITH RECURSIVE ancestors AS (
           SELECT id, session_id, role, parent_id, entry_type, created_at
             FROM messages WHERE session_id = ? AND id = ?
           UNION ALL
           SELECT m.id, m.session_id, m.role, m.parent_id, m.entry_type, m.created_at
             FROM messages m JOIN ancestors a ON m.id = a.parent_id
             WHERE m.session_id = ?
         )
         SELECT * FROM ancestors ORDER BY created_at ASC`,
      )
      .all(this.sessionId, leafId, this.sessionId);

    if (skeleton.length === 0) return [];

    // ── Phase 2: Content projection — only load content for recent entries ──
    // Count user-turn boundaries from the tail to find the cutoff.
    // Entries beyond CONTENT_PROJECTION_RECENT_TURNS user turns get
    // a stub — progressiveHistoryTransform would archive them anyway.
    let userTurnsSeen = 0;
    let contentBoundaryIdx = 0;
    for (let i = skeleton.length - 1; i >= 0; i--) {
      const row = skeleton[i]!;
      if (row.role === "user" && row.entry_type === "message") {
        userTurnsSeen++;
        if (userTurnsSeen >= CONTENT_PROJECTION_RECENT_TURNS) {
          contentBoundaryIdx = i;
          break;
        }
      }
    }

    // Batch-fetch full rows only for the recent window.
    const recentIds = skeleton.slice(contentBoundaryIdx).map((r) => r.id);
    const fullRowMap = new Map<string, MessagesRow>();

    // SQLite max variable number is 999; batch in chunks.
    for (let i = 0; i < recentIds.length; i += 400) {
      const batch = recentIds.slice(i, i + 400);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.ctx.db
        .prepare<unknown[], MessagesRow>(
          `SELECT id, session_id, role, content, parent_id, entry_type, entry_details, created_at
           FROM messages WHERE session_id = ? AND id IN (${placeholders})`,
        )
        .all(this.sessionId, ...batch);
      for (const r of rows) fullRowMap.set(r.id, r);
    }

    // ── Phase 3: Assemble the path ──
    let path: Entry[] = skeleton.map((s) => {
      const full = fullRowMap.get(s.id);
      if (full) return rowToEntry(full);
      // Old entry beyond the content boundary — lightweight stub.
      return rowToEntry({
        id: s.id,
        session_id: s.session_id,
        role: s.role as MessagesRow["role"],
        content: s.entry_type === "message" ? stubContentForRole(s.role) : "",
        parent_id: s.parent_id,
        entry_type: s.entry_type,
        entry_details: s.entry_type !== "message" ? "{}" : null,
        created_at: s.created_at,
      });
    });

    if (this.imageInflate) {
      const inflate = this.imageInflate;
      path = await Promise.all(
        path.map(async (entry) =>
          entry.type === "message" && entry.message.role === "user"
            ? {
                ...entry,
                message: await inflateUserImages(entry.message, inflate),
              }
            : entry,
        ),
      );
    }
    // Filter orphaned toolResult entries (can appear after compaction
    // removes the assistant message containing the toolCall but keeps
    // the toolResult). Without this, Anthropic rejects with 400.
    if (STORAGE_DEBUG) {
      dbg(`[storage] getPathToRoot: ${path.length} entries before filter, session=${this.sessionId}`);
      for (const entry of path) {
        const json = JSON.stringify(entry);
        const idMatches = json.match(/toolu_bdrk_[A-Za-z0-9]+/g);
        if (idMatches) {
          for (const id of new Set(idMatches)) {
            const isToolCall = json.includes(`"type":"toolCall"`) && json.includes(`"id":"${id}"`);
            const isToolResult = json.includes(`"toolCallId":"${id}"`);
            const entryType = entry.type;
            const role =
              entryType === "message" ? (entry as { message: { role: string } }).message.role : entryType;
            if (isToolCall) dbg(`[storage]   toolCall id=${id} role=${role} entry=${entry.id}`);
            if (isToolResult) dbg(`[storage]   toolResult ref=${id} role=${role} entry=${entry.id}`);
            if (!isToolCall && !isToolResult)
              dbg(
                `[storage]   OTHER ref=${id} role=${role} entry=${entry.id} snippet=${json.slice(
                  json.indexOf(id) - 30,
                  json.indexOf(id) + 60,
                )}`,
              );
          }
        }
      }
    }
    const filtered = filterOrphanedToolResults(path);
    const patched = patchDanglingToolCalls(filtered);
    const refiltered = filterOrphanedToolResults(patched);
    const sanitized = stripNestedOrphanToolBlocks(refiltered);
    dbg(
      `[storage] getPathToRoot: ${sanitized.length} entries after filter (removed ${path.length - sanitized.length})`,
    );

    this._cachedPath = { leafId, entries: sanitized };
    return sanitized;
  }

  async getEntries(): Promise<Entry[]> {
    const rows = this.ctx.db
      .prepare<[string], MessagesRow>(
        `SELECT id, session_id, role, content, parent_id, entry_type, entry_details, created_at
         FROM messages WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(this.sessionId);
    return rows.map(rowToEntry);
  }
}

// ─── row ↔ entry conversion ─────────────────────────────────────

function entryToRow(
  sessionId: string,
  entry: Entry,
): {
  id: string;
  session_id: string;
  role: MessagesRow["role"];
  content: string;
  parent_id: string | null;
  entry_type: string;
  entry_details: string | null;
  created_at: number;
} {
  // pi 0.85 `Entry.timestamp` is already an epoch number; older
  // callers passed ISO strings. Accept both defensively.
  const rawTs = (entry as { timestamp: number | string }).timestamp;
  const created_at =
    typeof rawTs === "number"
      ? rawTs
      : Date.parse(rawTs) || Date.now();
  if (entry.type === "message") {
    const m = entry.message;
    const role: MessagesRow["role"] =
      m.role === "toolResult" ? "tool" : (m.role as MessagesRow["role"]);
    return {
      id: entry.id,
      session_id: sessionId,
      role,
      content: JSON.stringify(m),
      parent_id: entry.parentId,
      entry_type: "message",
      entry_details: null,
      created_at,
    };
  }
  // Non-message entries are stamped with role='system'; the actual
  // payload lives in `entry_details`. We strip the four base
  // fields the writer already encodes elsewhere (id / parentId /
  // timestamp / type) and stash the remaining typed fields under
  // entry_details. The cast through Record satisfies the
  // type-checker; entry-shape correctness is the caller's concern.
  const erased = entry as unknown as Record<string, unknown>;
  const rest = { ...erased };
  delete rest.id;
  delete rest.parentId;
  delete rest.timestamp;
  delete rest.type;
  return {
    id: entry.id,
    session_id: sessionId,
    role: "system",
    content: "",
    parent_id: entry.parentId,
    entry_type: entry.type,
    entry_details: JSON.stringify(rest),
    created_at,
  };
}

function rowToEntry(row: MessagesRow): Entry {
  const base = {
    id: row.id,
    parentId: row.parent_id,
    // pi 0.85: Entry.timestamp is a number (epoch ms), not an ISO
    // string.
    timestamp: row.created_at,
    // pi 0.85 requires seq on every Entry; legacy rows may hold
    // NULL, which we surface as 0 ("before any committed write").
    seq: 0,
  };
  if (row.entry_type === "message") {
    const message = parseMessage(row.content, row.role);
    return { type: "message", ...base, message } as unknown as Entry;
  }
  const parsed = row.entry_details ? safeParse(row.entry_details) : null;
  const details =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  // Cast through unknown — the `details` JSON keys have to line up
  // with the typed entry's fields (we control the writer).
  return { type: row.entry_type, ...base, ...details } as unknown as Entry;
}

function parseMessage(content: string, role: MessagesRow["role"]): AgentMessage {
  const parsed = safeParse(content);
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as { role?: unknown }).role === "string"
  ) {
    return parsed as AgentMessage;
  }
  // Legacy plain-text rows: best-effort upgrade.
  if (role === "user") {
    return {
      role: "user",
      content: [{ type: "text", text: content } as never],
      timestamp: Date.now(),
    } as UserMessage;
  }
  if (role === "assistant") {
    return {
      role: "assistant",
      content: [{ type: "text", text: content } as never],
      stopReason: "stop",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: 0,
      } as never,
      api: "anthropic" as never,
      provider: "unknown" as never,
      model: "unknown",
      timestamp: Date.now(),
    } as unknown as AssistantMessage;
  }
  if (role === "tool") {
    return {
      role: "toolResult",
      toolCallId: "",
      toolName: "",
      content: [{ type: "text", text: content } as never],
      isError: false,
      timestamp: Date.now(),
    } as unknown as ToolResultMessage;
  }
  // 'system' entries shouldn't reach this path (we route non-message
  // entries through entry_details). Fallback to a synthetic user
  // message to keep types happy.
  return {
    role: "user",
    content: [{ type: "text", text: content } as never],
    timestamp: Date.now(),
  } as UserMessage;
}

/**
 * Hydrate a user message's `{type:"image"}` parts before the LLM
 * call.
 *
 * Stored shape: `{ type:"image", path, mimeType, name?, size?,
 * data:"" }`. The chat handler writes this when the user uploads
 * a file (size + path are stable, base64 isn't — stuffing it on
 * disk would bloat every read). At LLM-call time we resolve the
 * path under `userHome`, run the bytes through `fitToLimit` (which
 * caches by path|mtime|maxBytes) and emit a fresh ImageContent
 * with inline base64.
 *
 * Three failure shapes degrade to a short text note instead of
 * poisoning the request:
 *   - vision-incapable model → `[Attached image (no vision support):
 *     <name>]`
 *   - file vanished or read errored → `[Attached image: <name> —
 *     read failed: <reason>]`
 *   - already-inlined image (no `path`) → pass through verbatim
 */
async function inflateUserImages(
  msg: AgentMessage,
  options: ImageInflateOptions,
): Promise<AgentMessage> {
  if (msg.role !== "user" || !Array.isArray(msg.content)) return msg;
  const parts = msg.content as unknown as Array<Record<string, unknown>>;
  let mutated = false;
  const out: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (part.type !== "image") {
      out.push(part);
      continue;
    }
    const data = typeof part.data === "string" ? part.data : "";
    const filePath =
      typeof part.path === "string" && part.path.length > 0
        ? (part.path as string)
        : "";
    const name =
      typeof part.name === "string"
        ? (part.name as string)
        : filePath
          ? path.basename(filePath)
          : "image";
    if (data.length > 0) {
      // Already inlined (e.g. a turn we just persisted). Re-fit only
      // when the raw bytes are large enough that the image MIGHT
      // exceed the provider's 8000px dimension limit or byte budget.
      // A 8000×8000 JPEG at q=85 is ~2–3 MB raw → ~3–4 MB base64, so
      // anything under 1 MB base64 is safe to pass through. This
      // avoids decoding tiny or synthetic base64 (e.g. in tests) that
      // isn't a valid image buffer.
      const REFIT_THRESHOLD = 1_000_000; // 1 MB base64 chars
      if (data.length > REFIT_THRESHOLD) {
        try {
          const fitted = await fitImageContent(
            { type: "image", data, mimeType: typeof part.mimeType === "string" ? part.mimeType : "image/png" },
            options.imageMaxBytes,
          );
          out.push({ ...part, data: fitted.data, mimeType: fitted.mimeType });
          if (fitted.data !== data) mutated = true;
        } catch {
          // fitImageContent failed (e.g. corrupt data) — degrade to text.
          out.push({ type: "text", text: `[Attached image: ${name} — recompression failed]` });
          mutated = true;
        }
      } else {
        out.push(part);
      }
      continue;
    }
    if (!options.supportsImages) {
      out.push({
        type: "text",
        text: `[Attached image (current model has no vision support): ${name}]`,
      });
      mutated = true;
      continue;
    }
    if (!filePath) {
      // Nothing to read — strip and degrade.
      out.push({
        type: "text",
        text: `[Attached image: ${name} — read failed (empty payload)]`,
      });
      mutated = true;
      continue;
    }
    const abs = path.join(
      options.userHome,
      filePath.startsWith("/") ? filePath.slice(1) : filePath,
    );
    try {
      const stat = fs.statSync(abs);
      const cacheKey = imageFitCacheKey(
        abs,
        stat.mtimeMs,
        options.imageMaxBytes,
      );
      const cached = cacheGet(cacheKey);
      let buf: Buffer;
      let mimeType: string;
      if (cached) {
        buf = cached.buf;
        mimeType = cached.mimeType;
      } else {
        const raw = fs.readFileSync(abs);
        const mt = typeof part.mimeType === "string" ? part.mimeType : "";
        const fitted = await fitToLimit(raw, mt, options.imageMaxBytes);
        buf = fitted.buf;
        mimeType = fitted.mimeType;
        cachePut(cacheKey, buf, mimeType);
      }
      out.push({
        type: "image",
        data: buf.toString("base64"),
        mimeType,
      });
      mutated = true;
    } catch (err) {
      const reason =
        (err as { message?: string } | null)?.message ?? "read failed";
      out.push({
        type: "text",
        text: `[Attached image: ${name} — read failed: ${reason}]`,
      });
      mutated = true;
    }
  }
  if (!mutated) return msg;
  return { ...msg, content: out } as unknown as AgentMessage;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ─── Content projection stubs ─────────────────────────────────────
// Minimal valid JSON for each role so rowToEntry/parseMessage produce
// a well-typed entry without loading the real (potentially huge) content.

const STUB_USER = JSON.stringify({
  role: "user",
  content: [{ type: "text", text: "[archived]" }],
  timestamp: 0,
});
const STUB_ASSISTANT = JSON.stringify({
  role: "assistant",
  content: [{ type: "text", text: "[archived]" }],
  stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
  api: "unknown",
  provider: "unknown",
  model: "unknown",
  timestamp: 0,
});
const STUB_TOOL = JSON.stringify({
  role: "toolResult",
  toolCallId: "",
  toolName: "",
  content: [{ type: "text", text: "[archived]" }],
  isError: false,
  timestamp: 0,
});

function stubContentForRole(role: string): string {
  if (role === "user") return STUB_USER;
  if (role === "assistant") return STUB_ASSISTANT;
  if (role === "tool") return STUB_TOOL;
  return "";
}

// ─── Orphan filter ────────────────────────────────────────────────────
/**
 * Remove toolResult entries whose toolCallId doesn't match any toolCall
 * in a prior assistant message. Prevents Anthropic 400 after compaction.
 */
function filterOrphanedToolResults(path: Entry[]): Entry[] {
  // Anthropic requires every tool_result to reference a tool_use from
  // the IMMEDIATELY PRECEDING assistant message. After compaction,
  // ordering can break this invariant. We fix it by tracking which
  // toolCall ids are in the "current" (most recent) assistant message
  // and dropping any toolResult that references a different one.
  //
  // Walk entries in order. Track the last-seen assistant's toolCall ids.
  // Any toolResult whose toolCallId is NOT in that set gets dropped.

  // First pass: flatten the path into a linear message sequence
  // (expanding retainedTails inline).
  interface MsgRef {
    role: string;
    toolCallId?: string;
    toolCallIds?: Set<string>; // for assistant msgs
    entryIdx: number;
    tailIdx?: number; // if inside a retainedTail
  }
  const msgs: MsgRef[] = [];
  for (let i = 0; i < path.length; i++) {
    const entry = path[i];
    if (entry.type === "message") {
      const msg = (entry as { message: { role: string; toolCallId?: string; content?: unknown[] } }).message;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const ids = new Set<string>();
        for (const part of msg.content) {
          const p = part as { type?: string; id?: string };
          if (p.type === "toolCall" && p.id) ids.add(p.id);
        }
        msgs.push({ role: "assistant", toolCallIds: ids, entryIdx: i });
      } else if (msg.role === "toolResult") {
        msgs.push({ role: "toolResult", toolCallId: msg.toolCallId, entryIdx: i });
      } else {
        msgs.push({ role: msg.role, entryIdx: i });
      }
    } else if (entry.type === "compaction") {
      const ce = entry as { retainedTail?: Array<{ role: string; toolCallId?: string; content?: unknown[] }> };
      msgs.push({ role: "compaction", entryIdx: i });
      if (Array.isArray(ce.retainedTail)) {
        for (let t = 0; t < ce.retainedTail.length; t++) {
          const msg = ce.retainedTail[t];
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            const ids = new Set<string>();
            for (const part of msg.content) {
              const p = part as { type?: string; id?: string };
              if (p.type === "toolCall" && p.id) ids.add(p.id);
            }
            msgs.push({ role: "assistant", toolCallIds: ids, entryIdx: i, tailIdx: t });
          } else if (msg.role === "toolResult") {
            msgs.push({ role: "toolResult", toolCallId: msg.toolCallId, entryIdx: i, tailIdx: t });
          } else {
            msgs.push({ role: msg.role, entryIdx: i, tailIdx: t });
          }
        }
      }
    }
  }

  // Second pass: walk msgs in order, track last assistant's toolCallIds,
  // collect indices of orphaned toolResults to remove.
  let lastAssistantIds = new Set<string>();
  const orphanEntryIndices = new Set<number>(); // top-level entry indices to drop
  const orphanTailPositions: Map<number, Set<number>> = new Map(); // entryIdx -> tailIdx set
  for (const m of msgs) {
    if (m.role === "assistant" && m.toolCallIds) {
      lastAssistantIds = m.toolCallIds;
    } else if (m.role === "toolResult") {
      // Empty or missing toolCallId is always orphaned (stub rows,
      // truncated streams). Non-empty ids must match the immediately
      // preceding assistant's toolCall set.
      if (!m.toolCallId || !lastAssistantIds.has(m.toolCallId)) {
        // Orphan: this toolResult's id is not in the immediately preceding assistant
        if (m.tailIdx !== undefined) {
          if (!orphanTailPositions.has(m.entryIdx)) orphanTailPositions.set(m.entryIdx, new Set());
          orphanTailPositions.get(m.entryIdx)!.add(m.tailIdx);
        } else {
          orphanEntryIndices.add(m.entryIdx);
        }
      }
    }
  }

  const removed = orphanEntryIndices.size + [...orphanTailPositions.values()].reduce((n, s) => n + s.size, 0);
  if (removed > 0) {
    dbg(`[storage] filterOrphanedToolResults: removing ${removed} positionally-orphaned toolResult(s)`);
  }
  if (removed === 0) return path;

  // Third pass: build filtered path
  const filtered: Entry[] = [];
  for (let i = 0; i < path.length; i++) {
    if (orphanEntryIndices.has(i)) continue;
    const entry = path[i];
    const tailDrops = orphanTailPositions.get(i);
    if (tailDrops && entry.type === "compaction") {
      const ce = entry as { retainedTail?: unknown[] };
      if (Array.isArray(ce.retainedTail)) {
        const cleanTail = ce.retainedTail.filter((_: unknown, t: number) => !tailDrops.has(t));
        filtered.push({ ...entry, retainedTail: cleanTail } as unknown as Entry);
        continue;
      }
    }
    filtered.push(entry);
  }
  return filtered;
}

/**
 * Strip toolCall blocks from assistant messages when no matching
 * toolResult exists anywhere in the path. This happens when a
 * harness abort / cancel interrupts tool execution after the
 * assistant message was persisted but before the toolResult landed.
 * Anthropic rejects requests where tool_use has no tool_result.
 */
function patchDanglingToolCalls(path: Entry[]): Entry[] {
  const allToolResultIds = new Set<string>();
  for (const entry of path) {
    if (entry.type !== "message") continue;
    const msg = (entry as { message: { role: string; toolCallId?: string } }).message;
    if (msg.role === "toolResult" && msg.toolCallId) {
      allToolResultIds.add(msg.toolCallId);
    }
  }
  // Also scan compaction retainedTails
  for (const entry of path) {
    if (entry.type !== "compaction") continue;
    const ce = entry as { retainedTail?: Array<{ role: string; toolCallId?: string }> };
    if (!Array.isArray(ce.retainedTail)) continue;
    for (const msg of ce.retainedTail) {
      if (msg.role === "toolResult" && msg.toolCallId) {
        allToolResultIds.add(msg.toolCallId);
      }
    }
  }

  let modified = false;
  const result = path.map((entry) => {
    if (entry.type !== "message") return entry;
    const msg = (entry as { message: { role: string; content?: unknown[] } }).message;
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return entry;

    const cleaned = msg.content.filter((block: unknown) => {
      const b = block as { type?: string; id?: string };
      if ((b.type === "toolCall" || b.type === "tool_use") && b.id && !allToolResultIds.has(b.id)) {
        dbg(`[storage] patchDanglingToolCalls: stripping ${b.type} id=${b.id} (no matching toolResult) from entry=${entry.id}`);
        modified = true;
        return false;
      }
      return true;
    });

    if (cleaned.length === msg.content.length) return entry;
    return {
      ...entry,
      message: { ...msg, content: cleaned },
    } as unknown as Entry;
  });

  if (modified) {
    dbg(`[storage] patchDanglingToolCalls: patched assistant entries`);
  }
  return result;
}

/**
 * Strip nested toolCall/toolResult blocks from toolResult messages
 * whose IDs don't match any toolCall in the preceding assistant message.
 *
 * This handles the case where a toolResult entry's content array
 * contains embedded toolCall blocks from an aborted turn — IDs that
 * were never in the assistant's toolCall list.
 */
function stripNestedOrphanToolBlocks(path: Entry[]): Entry[] {
  // Collect all toolCall ids from assistant messages.
  const allToolCallIds = new Set<string>();
  for (const entry of path) {
    if (entry.type !== "message") continue;
    const msg = (entry as { message: { role: string; content?: unknown[] } }).message;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as { type?: string; id?: string };
        if ((p.type === "toolCall" || p.type === "tool_use") && p.id) allToolCallIds.add(p.id);
      }
    }
  }
  let modified = false;
  const result = path.map((entry) => {
    if (entry.type !== "message") return entry;
    const msg = (entry as { message: { role: string; content?: unknown[] } }).message;
    if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return entry;

    // Scan content for embedded toolCall blocks with orphan IDs
    const cleaned = msg.content.filter((block: unknown) => {
      const b = block as { type?: string; id?: string; toolCallId?: string };
      // Remove toolCall blocks whose ID isn't in any assistant
      if (b.type === "toolCall" && b.id && !allToolCallIds.has(b.id)) {
        dbg(`[storage] stripNestedOrphanToolBlocks: removing embedded toolCall id=${b.id} from toolResult entry=${entry.id}`);
        modified = true;
        return false;
      }
      // Remove toolResult blocks whose toolCallId isn't in any assistant
      if (b.type === "toolResult" && b.toolCallId && !allToolCallIds.has(b.toolCallId)) {
        dbg(`[storage] stripNestedOrphanToolBlocks: removing embedded toolResult ref=${b.toolCallId} from entry=${entry.id}`);
        modified = true;
        return false;
      }
      return true;
    });

    if (cleaned.length === msg.content.length) return entry;
    // Return a patched entry with cleaned content
    return {
      ...entry,
      message: { ...msg, content: cleaned },
    } as unknown as Entry;
  });

  if (modified) {
    dbg(`[storage] stripNestedOrphanToolBlocks: patched entries in path`);
  }
  return result;
}
