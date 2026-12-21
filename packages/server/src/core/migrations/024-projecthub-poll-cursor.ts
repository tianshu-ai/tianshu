// Migration 024 — ProjectHub poll cursors.
//
// Remembers, per (tenant, user), the newest issue change that has
// already been considered so a restart does not replay history and two
// processes watching the same tracker do not double-notify.
//
// `watermark` is the newest Redmine `updated_on` string we have fully
// processed (ISO-8601, lexicographically comparable). Anything strictly
// newer is news.
//
// `seen` is a JSON map issueId → `${updated_on}|${status}` of the last
// version we notified about. It exists because updated_on only has
// second granularity: two issues can share a timestamp, and a re-sweep
// must not re-notify the same version.

import type { Database } from "better-sqlite3";

export const ID = "024-projecthub-poll-cursor";

export function up(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projecthub_poll_cursors (
      tenant_id   TEXT NOT NULL,
      user_id     TEXT NOT NULL,

      -- Newest updated_on we have processed (ISO-8601 string).
      watermark   TEXT,
      -- JSON: { "<issueId>": "<updated_on>|<status>" }
      seen        TEXT NOT NULL DEFAULT '{}',

      updated_at  INTEGER NOT NULL,
      -- How many consecutive sweeps found nothing (drives the backoff).
      quiet       INTEGER NOT NULL DEFAULT 0,

      PRIMARY KEY (tenant_id, user_id)
    );
  `);
}
