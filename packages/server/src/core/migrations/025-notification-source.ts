// Migration 025 — where a notification came from.
//
// The bell shows the source plugin's own icon so a row reads as
// "projecthub" or "workboard" at a glance instead of a generic glyph.
//
// Values are plugin ids (projecthub, workboard, chat) or a host tag
// (system). Null for rows written before this migration.

import type { Database } from "better-sqlite3";

export const ID = "025-notification-source";

export function up(db: Database): void {
  const cols = db
    .prepare("PRAGMA table_info(notifications)")
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "source")) {
    db.exec("ALTER TABLE notifications ADD COLUMN source TEXT");
  }
}
