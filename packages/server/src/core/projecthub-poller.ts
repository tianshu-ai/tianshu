// ProjectHub issue poller — one loop for the whole process.
//
// Why a single loop: every user has their own Redmine API key, so the
// result sets differ per user. But 21 users must not mean 21 timers.
// One loop walks (tenant → user) sequentially with a gap between
// requests, so a tick costs one HTTP call at a time and Redmine never
// sees a burst.
//
// Shape: sweep → sleep → sweep. A sweep walks every tenant and every
// user that has a key, one request at a time, then the loop sleeps and
// the sleep length backs off when nothing was found:
//   60s (hit) → 120s → 240s → 480s → 600s (cap, keeps drifting quietly)
//   any hit snaps it straight back to 60s
//
// The loop always runs — notifications must not depend on whether anyone
// has the app open.
//
// The cursor lives in memory per (tenant, user): a restart re-baselines
// instead of replaying days of history.

import type { Database } from "better-sqlite3";
import { createNotification, readPrefs } from "./notifications-store.js";
import { createLogger } from "../setup/logger.js";

const PREF_KEY = "projecthub.connection";

/**
 * One full sweep = every (tenant, user), then sleep. The sleep is what
 * adapts:
 *   60s after a sweep that found changes (stay responsive)
 *   doubles on each quiet sweep: 120s → 240s → 480s → 600s (cap)
 * A single hit resets it to the base.
 */
const BASE_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 600_000;
/** Gap between per-user requests inside one tick (avoids a burst). */
const REQUEST_GAP_MS = 400;

/**
 * Persisted per (tenant, user) in projecthub_poll_cursors.
 *
 * watermark — newest updated_on we have fully processed. Anything
 *             strictly newer is news.
 * seen      — issueId → `${updated_on}|${status}` of the last version we
 *             notified. updated_on has second granularity, so two issues
 *             can share a timestamp and a re-sweep must not re-notify.
 */
interface Cursor {
  watermark: string;
  seen: Map<string, string>;
  quiet: number;
}

export interface PollTarget {
  tenantId: string;
  tenantDb: Database;
  userId: string;
  baseUrl: string;
  apiKey: string;
}

const log = createLogger("projecthub-poller");

function liveKey(tenantId: string, userId: string): string {
  return `${tenantId}\u0000${userId}`;
}

/** Read the persisted cursor, or null when this user was never polled. */
function loadCursor(db: Database, tenantId: string, userId: string): Cursor | null {
  try {
    const row = db
      .prepare(
        `SELECT watermark, seen, quiet FROM projecthub_poll_cursors
          WHERE tenant_id = ? AND user_id = ?`,
      )
      .get(tenantId, userId) as
      | { watermark: string | null; seen: string; quiet: number }
      | undefined;
    if (!row) return null;
    let seen: Record<string, string> = {};
    try {
      seen = JSON.parse(row.seen ?? "{}") as Record<string, string>;
    } catch {
      /* corrupt row: start from empty rather than fail the sweep */
    }
    return {
      watermark: row.watermark ?? "",
      seen: new Map(Object.entries(seen)),
      quiet: row.quiet ?? 0,
    };
  } catch {
    return null;
  }
}

/** Upsert the cursor. Best-effort: a write failure only costs a re-scan. */
function saveCursor(
  db: Database,
  tenantId: string,
  userId: string,
  cursor: Cursor,
): void {
  try {
    db.prepare(
      `INSERT INTO projecthub_poll_cursors
         (tenant_id, user_id, watermark, seen, quiet, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, user_id) DO UPDATE SET
         watermark = excluded.watermark,
         seen = excluded.seen,
         quiet = excluded.quiet,
         updated_at = excluded.updated_at`,
    ).run(
      tenantId,
      userId,
      cursor.watermark,
      JSON.stringify(Object.fromEntries(cursor.seen)),
      cursor.quiet,
      Date.now(),
    );
  } catch {
    /* advisory */
  }
}

/**
 * One process-wide poller. `start()` is idempotent.
 */
class ProjectHubPoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Targets seen in the last sweep, kept for the status endpoint. */
  private lastTargets: PollTarget[] = [];
  private intervalMs = BASE_INTERVAL_MS;
  private lastSweptCount = 0;

  /** How many (tenant,user) cursors are live — i.e. baselines established. */
  /** Baselines persisted for the last sweep's targets. */
  private cursorSize(): number {
    let n = 0;
    for (const t of this.lastTargets) {
      if (loadCursor(t.tenantDb, t.tenantId, t.userId)) n += 1;
    }
    return n;
  }

  snapshot(): {
    cursors: number;
    intervalSec: number;
    lastSwept: number;
    users: string[];
    /** Per-user watermark — the newest change already accounted for. */
    watermarks: Record<string, string>;
  } {
    const watermarks: Record<string, string> = {};
    const users: string[] = [];
    for (const t of this.lastTargets) {
      const c = loadCursor(t.tenantDb, t.tenantId, t.userId);
      if (!c) continue;
      const key = `${t.tenantId}/${t.userId}`;
      users.push(key);
      watermarks[key] = c.watermark;
    }
    return {
      cursors: users.length,
      intervalSec: Math.round(this.intervalMs / 1000),
      lastSwept: this.lastSweptCount,
      users,
      watermarks,
    };
  }
  private targetProvider: (() => PollTarget[]) | null = null;

  start(targetProvider: () => PollTarget[]): void {
    this.targetProvider = targetProvider;
    if (this.timer) return;
    this.schedule(BASE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.targetProvider = null;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.intervalMs = ms;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (this.running) {
      this.schedule(this.intervalMs);
      return;
    }
    this.running = true;

    let changed = 0;
    try {
      // Always poll: notifications must not depend on who has the app open.
      const targets = this.targetProvider?.() ?? [];
      this.lastSweptCount = targets.length;
      this.lastTargets = targets;

      for (const target of targets) {
        // A long tick must not overlap the next one.
        if (this.timer === null && !this.running) break;
        try {
          changed += await this.pollOne(target);
        } catch {
          /* a failing user must not stop the loop */
        }
        await sleep(REQUEST_GAP_MS);
      }
    } finally {
      this.running = false;
    }

    // Adaptive backoff: quiet sweeps stretch the interval.
    const next = changed > 0
      ? BASE_INTERVAL_MS
      : Math.min(this.intervalMs * 2, MAX_INTERVAL_MS);
    log.info(
      `sweep done: ${this.lastSweptCount} target(s), ${changed} with news, ` +
        `baselined=${this.cursorSize()}, next in ${Math.round(next / 1000)}s`,
    );
    this.schedule(next);
  }

  /** Returns 1 when something new was written, else 0. */
  private async pollOne(target: PollTarget): Promise<number> {
    const cursor = loadCursor(target.tenantDb, target.tenantId, target.userId);

    const params = new URLSearchParams();
    params.set("status_id", "*");
    params.set("sort", "updated_on:desc");
    params.set("limit", "50");
    if (cursor?.watermark) {
      // Redmine accepts >=; the fingerprint filter drops the equal case.
      params.set("updated_on", `>=${cursor.watermark}`);
    }

    const url =
      `${target.baseUrl.replace(/\/+$/, "")}/issues.json?${params.toString()}`;
    const res = await fetch(url, {
      headers: {
        "X-Redmine-API-Key": target.apiKey,
        Accept: "application/json",
      },
    });
    if (!res.ok) return 0;

    const body = (await res.json()) as {
      issues?: Array<{
        id: number;
        subject?: string;
        status?: { name?: string };
        updated_on?: string;
        project?: { id?: number; identifier?: string; name?: string };
      }>;
    };

    const issues = body.issues ?? [];
    if (issues.length === 0) return 0;

    const newest = issues[0]?.updated_on ?? "";

    // ── First sighting: record the watermark, notify nothing. ──
    if (!cursor) {
      const seen = new Map<string, string>();
      for (const i of issues) {
        seen.set(String(i.id), fpOf(i));
      }
      saveCursor(target.tenantDb, target.tenantId, target.userId, {
        watermark: newest,
        seen,
        quiet: 0,
      });
      log.info(
        `baseline ${target.tenantId}/${target.userId}: ` +
          `${issues.length} issue(s), watermark=${newest || "n/a"}`,
      );
      return 0;
    }

    // ── Later sweeps: only strictly-newer-than-watermark counts. ──
    const candidates = issues.filter(
      (i) => (i.updated_on ?? "") > cursor.watermark,
    );

    const toNotify: typeof candidates = [];
    for (const issue of candidates) {
      const id = String(issue.id);
      const fp = fpOf(issue);
      if (cursor.seen.get(id) === fp) continue; // this version is old news
      cursor.seen.set(id, fp);
      toNotify.push(issue);
    }

    // Advance the watermark even when nothing was notifiable, so the
    // query window stays small on the next sweep.
    if (newest > cursor.watermark) cursor.watermark = newest;

    if (toNotify.length === 0) {
      cursor.quiet += 1;
      saveCursor(target.tenantDb, target.tenantId, target.userId, cursor);
      return 0;
    }

    cursor.quiet = 0;

    // Keep `seen` bounded: retain fingerprints of issues still listed.
    if (cursor.seen.size > 500) {
      const live = new Set(issues.map((i) => String(i.id)));
      for (const id of cursor.seen.keys()) {
        if (!live.has(id)) cursor.seen.delete(id);
      }
    }
    saveCursor(target.tenantDb, target.tenantId, target.userId, cursor);

    // One notification per issue, newest ten only — a bulk import must
    // not flood the bell.
    for (const issue of toNotify.slice(0, 10)) {
      if (issue.status?.name === "已关闭" || issue.status?.name === "已解决") {
        continue;
      }
      createNotification({
        tenantId: target.tenantId,
        userId: target.userId,
        kind: "issue_changed",
        title: `问题 #${issue.id} 有更新`,
        body: [issue.subject, issue.status?.name, issue.project?.name]
          .filter(Boolean)
          .join(" · "),
        targetTab: "projects",
        source: "projecthub",
        // "<issueId>@<projectIdentifier>" lets the panel open the right
        // project instead of guessing; the row still keys on the issue.
        refId: issue.project?.identifier
          ? `${issue.id}@${issue.project.identifier}`
          : String(issue.id),
      });
    }
    return 1;
  }
}

/** Fingerprint of one issue version: updated_on plus status. */
function fpOf(issue: {
  updated_on?: string;
  status?: { name?: string };
}): string {
  return `${issue.updated_on ?? ""}|${issue.status?.name ?? ""}`;
}


function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export const projectHubPoller = new ProjectHubPoller();

/** Snapshot for `/api/notifications/poller` — is the baseline done yet? */
export function pollerStatus(): {
  cursors: number;
  intervalSec: number;
  lastSwept: number;
  users: string[];
  watermarks: Record<string, string>;
} {
  return projectHubPoller.snapshot();
}

/**
 * Enumerate every (tenant, user) that has a usable ProjectHub binding.
 * Called once per tick, so it must stay cheap: one query per tenant DB.
 */
export function collectPollTargets(
  tenants: Array<{ tenantId: string; db: Database; baseUrl?: string }>,
): PollTarget[] {
  const out: PollTarget[] = [];
  for (const t of tenants) {
    let rows: Array<{ user_id: string; value: string }> = [];
    try {
      rows = t.db
        .prepare(
          "SELECT user_id, value FROM user_preferences WHERE key = ?",
        )
        .all(PREF_KEY) as Array<{ user_id: string; value: string }>;
    } catch {
      continue;
    }
    for (const row of rows) {
      try {
        const cfg = JSON.parse(row.value) as {
          apiKey?: string;
          baseUrl?: string;
        };
        if (!cfg.apiKey) continue;
        // A user who turned 项目更新 off costs nothing: no request, no
        // cursor row, no notification.
        if (!readPrefs(t.tenantId, row.user_id).issueChanged) continue;
        const baseUrl = cfg.baseUrl ?? t.baseUrl ?? "";
        // No reachable tracker for this tenant → nothing to poll.
        if (!baseUrl) continue;
        out.push({
          tenantId: t.tenantId,
          tenantDb: t.db,
          userId: row.user_id,
          baseUrl,
          apiKey: cfg.apiKey,
        });
      } catch {
        /* malformed row */
      }
    }
  }
  return out.filter((t) => t.baseUrl);
}
