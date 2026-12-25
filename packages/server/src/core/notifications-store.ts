// Notification store — user-facing notifications.
//
// Separate from session inbox: that queues turns for the agent, this is
// what the human sees in the bell menu. Writes are best-effort and must
// never throw into a chat turn.

import { randomUUID } from "node:crypto";
import { getDefaultPool } from "./db-pool.js";
import { broadcastToUser } from "../chat/active-harnesses.js";

export type NotificationKind =
  | "task_done"
  | "task_failed"
  | "ask_user"
  | "issue_changed";

export interface NotificationRow {
  id: string;
  kind: NotificationKind | string;
  title: string;
  body: string | null;
  targetTab: string;
  /** Plugin or host that raised it (projecthub, workboard, chat, system). */
  source: string | null;
  refId: string | null;
  sessionId: string | null;
  createdAt: number;
  readAt: number | null;
}

export interface CreateNotificationInput {
  tenantId: string;
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  targetTab?: string;
  /** Plugin or host that raised it — drives the bell's icon. */
  source?: string;
  refId?: string;
  sessionId?: string;
}

/**
 * Record a notification. Returns the id, or null when the write failed
 * (callers treat this as non-fatal).
 */
/**
 * Per-user notification preferences, stored in user_preferences under
 * "notification.prefs". Missing keys default to enabled, so a user who
 * never opened Settings still gets everything.
 */
export interface NotificationPrefs {
  taskDone: boolean;
  issueChanged: boolean;
}

const PREFS_KEY = "notification.prefs";

const DEFAULT_PREFS: NotificationPrefs = {
  taskDone: true,
  issueChanged: true,
};

export function readPrefs(tenantId: string, userId: string): NotificationPrefs {
  try {
    const db = getDefaultPool().get(tenantId);
    const row = db
      .prepare(
        "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?",
      )
      .get(userId, PREFS_KEY) as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(row.value) as Partial<NotificationPrefs>;
    return { ...DEFAULT_PREFS, ...parsed };
  } catch {
    // Prefer delivering over silently dropping: a broken prefs read must
    // not look like "everything disabled".
    return { ...DEFAULT_PREFS };
  }
}

/** Which preference governs a kind. Unknown kinds are always delivered. */
function prefKeyForKind(kind: string): keyof NotificationPrefs | null {
  switch (kind) {
    case "task_done":
    case "task_failed":
      return "taskDone";
    case "issue_changed":
      return "issueChanged";
    default:
      return null;
  }
}

export function createNotification(input: CreateNotificationInput): string | null {
  try {
    // Respect the user's opt-outs before touching the table.
    const gate = prefKeyForKind(input.kind);
    if (gate) {
      const prefs = readPrefs(input.tenantId, input.userId);
      if (!prefs[gate]) return null;
    }

    const db = getDefaultPool().get(input.tenantId);
    const id = `ntf_${randomUUID()}`;
    db.prepare(
      `INSERT INTO notifications
         (tenant_id, user_id, id, kind, title, body, target_tab, ref_id, session_id, created_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.tenantId,
      input.userId,
      id,
      input.kind,
      input.title,
      input.body ?? null,
      input.targetTab ?? "chat",
      input.refId ?? null,
      input.sessionId ?? null,
      Date.now(),
      // Infer a source when the caller did not pass one, so the bell can
      // pick a meaningful icon for rows written by older call sites.
      input.source ?? inferSource(input.kind),
    );

    // Push it to every open client for this user so a phone can raise a
    // system notification immediately instead of waiting for its next poll.
    // Best-effort: a closed socket must never fail the write.
    try {
      broadcastToUser(input.tenantId, input.userId, {
        type: "notification_added",
        notification: {
          id,
          kind: input.kind,
          title: input.title,
          body: input.body ?? null,
          targetTab: input.targetTab ?? "chat",
          source: input.source ?? inferSource(input.kind),
          refId: input.refId ?? null,
          sessionId: input.sessionId ?? null,
          createdAt: Date.now(),
          readAt: null,
        },
      } as any);
    } catch {
      /* no live sockets */
    }

    return id;
  } catch {
    return null;
  }
}

/** Default source per kind, used when a caller omits it. */
function inferSource(kind: string): string {
  switch (kind) {
    case "issue_changed":
      return "projecthub";
    case "task_done":
    case "task_failed":
      return "workboard";
    case "ask_user":
      return "chat";
    default:
      return "system";
  }
}

/** Newest-first page, plus the unread count for the bell badge. */
export function listNotifications(
  tenantId: string,
  userId: string,
  opts: { limit?: number; before?: number; unreadOnly?: boolean } = {},
): { items: NotificationRow[]; unread: number } {
  const db = getDefaultPool().get(tenantId);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);

  const where = ["tenant_id = ?", "user_id = ?"];
  const params: unknown[] = [tenantId, userId];
  if (opts.before) {
    where.push("created_at < ?");
    params.push(opts.before);
  }
  if (opts.unreadOnly) where.push("read_at IS NULL");

  const rows = db
    .prepare(
      `SELECT id, kind, title, body, target_tab, source, ref_id, session_id, created_at, read_at
         FROM notifications
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT ?`,
    )
    .all(...params, limit) as Array<Record<string, unknown>>;

  const unreadRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM notifications
        WHERE tenant_id = ? AND user_id = ? AND read_at IS NULL`,
    )
    .get(tenantId, userId) as { n: number };

  return {
    items: rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      title: String(r.title),
      body: r.body == null ? null : String(r.body),
      targetTab: String(r.target_tab ?? "chat"),
      // Old rows predate the source column; infer so they still get a
      // meaningful icon instead of the generic bell.
      source: r.source == null ? inferSource(String(r.kind)) : String(r.source),
      refId: r.ref_id == null ? null : String(r.ref_id),
      sessionId: r.session_id == null ? null : String(r.session_id),
      createdAt: Number(r.created_at),
      readAt: r.read_at == null ? null : Number(r.read_at),
    })),
    unread: Number(unreadRow?.n ?? 0),
  };
}

/** Mark specific rows read; with no ids, mark everything read. */
export function markRead(
  tenantId: string,
  userId: string,
  ids?: string[],
): number {
  const db = getDefaultPool().get(tenantId);
  const now = Date.now();
  if (ids && ids.length > 0) {
    const placeholders = ids.map(() => "?").join(",");
    const res = db
      .prepare(
        `UPDATE notifications SET read_at = ?
          WHERE tenant_id = ? AND user_id = ? AND read_at IS NULL
            AND id IN (${placeholders})`,
      )
      .run(now, tenantId, userId, ...ids);
    return res.changes;
  }
  const res = db
    .prepare(
      `UPDATE notifications SET read_at = ?
        WHERE tenant_id = ? AND user_id = ? AND read_at IS NULL`,
    )
    .run(now, tenantId, userId);
  return res.changes;
}
