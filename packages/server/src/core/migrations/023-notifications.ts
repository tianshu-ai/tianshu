// Migration 023 — notifications (user-facing).
//
// Distinct from `session_inbox` (007), which queues turns for the *agent*.
// This table holds what the *human* should see: a worker finished, an
// agent is blocked on ask_user, an issue changed.
//
// Rows are written by the server (best-effort, never blocking a turn) and
// read by the web/desktop/mobile client for the notification center.
//
// Read state is per user, so `read_at` lives on the row keyed by
// (tenant_id, user_id). A user with two devices shares one read flag,
// which is the B+C behaviour we want.

import type { Database } from "better-sqlite3";

export const ID = "023-notifications";

export function up(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      -- tenant first: every query must scope by it (project red line).
      tenant_id   TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      id          TEXT NOT NULL,

      kind        TEXT NOT NULL,              -- task_done | task_failed | ask_user | issue_changed
      title       TEXT NOT NULL,
      body        TEXT,
      -- Where a tap should land: chat | tasks | projects | boards
      target_tab  TEXT NOT NULL DEFAULT 'chat',
      -- The thing that caused it (task id, issue id, interaction id)
      ref_id      TEXT,
      session_id  TEXT,

      created_at  INTEGER NOT NULL,
      read_at     INTEGER,                     -- null = unread

      PRIMARY KEY (tenant_id, user_id, id)
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_unread
      ON notifications(tenant_id, user_id, read_at, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_notifications_recent
      ON notifications(tenant_id, user_id, created_at DESC);
  `);
}
