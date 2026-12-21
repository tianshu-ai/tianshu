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
import { createNotification } from "./notifications-store.js";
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

interface Cursor {
  /** Newest updated_on seen, ISO-ish string from Redmine. */
  updatedOn: string;
  /** Consecutive sweeps with nothing new (drives the backoff). */
  quiet: number;
  /**
   * Fingerprint per issue of the last *notified* state:
   * `${updated_on}|${status}`. Guards against re-notifying the same
   * version when the cursor granularity is coarser than Redmine's
   * (two issues sharing an updated_on, a re-sweep after a failure, or
   * a clock skew that leaves the cursor behind).
   */
  notified: Map<string, string>;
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

/**
 * One process-wide poller. `start()` is idempotent.
 */
class ProjectHubPoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private cursors = new Map<string, Cursor>();
  private intervalMs = BASE_INTERVAL_MS;
  private lastSweptCount = 0;

  /** How many (tenant,user) cursors are live — i.e. baselines established. */
  private cursorSize(): number {
    return this.cursors.size;
  }

  snapshot(): {
    cursors: number;
    intervalSec: number;
    lastSwept: number;
    users: string[];
  } {
    return {
      cursors: this.cursors.size,
      intervalSec: Math.round(this.intervalMs / 1000),
      lastSwept: this.lastSweptCount,
      users: [...this.cursors.keys()].map((k) => k.replace("\u0000", "/")),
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
    const key = liveKey(target.tenantId, target.userId);
    const cursor = this.cursors.get(key);

    const params = new URLSearchParams();
    params.set("status_id", "*");
    params.set("sort", "updated_on:desc");
    params.set("limit", "50");
    if (cursor?.updatedOn) {
      // Redmine accepts >=; we filter the equal case out below.
      params.set("updated_on", `>=${cursor.updatedOn}`);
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
        project?: { name?: string };
      }>;
    };

    const issues = body.issues ?? [];
    if (issues.length === 0) return 0;

    const newest = issues[0]?.updated_on ?? "";
    const firstRun = !cursor;

    if (firstRun) {
      // Baseline only: don't notify for history the user already knows.
      const notified = new Map<string, string>();
      for (const i of issues) {
        notified.set(String(i.id), `${i.updated_on ?? ""}|${i.status?.name ?? ""}`);
      }
      this.cursors.set(key, { updatedOn: newest, quiet: 0, notified });
      log.info(
        `baseline ${target.tenantId}/${target.userId}: ` +
          `${issues.length} issue(s), newest=${newest || "n/a"}`,
      );
      return 0;
    }

    // Candidates: anything at or after the cursor (Redmine's >=).
    // The fingerprint below decides what is actually new.
    const candidates = issues.filter(
      (i) => (i.updated_on ?? "") >= cursor.updatedOn,
    );

    const toNotify: typeof candidates = [];
    for (const issue of candidates) {
      const id = String(issue.id);
      const fp = `${issue.updated_on ?? ""}|${issue.status?.name ?? ""}`;
      if (cursor.notified.get(id) === fp) continue; // same version, seen it
      toNotify.push(issue);
      cursor.notified.set(id, fp);
    }

    if (toNotify.length === 0) {
      cursor.quiet += 1;
      // Still advance the cursor so the window does not grow forever.
      if (newest > cursor.updatedOn) cursor.updatedOn = newest;
      return 0;
    }

    if (newest > cursor.updatedOn) cursor.updatedOn = newest;
    cursor.quiet = 0;

    // Cap the memory: keep the fingerprints of the issues we still see.
    if (cursor.notified.size > 500) {
      const live = new Set(issues.map((i) => String(i.id)));
      for (const id of cursor.notified.keys()) {
        if (!live.has(id)) cursor.notified.delete(id);
      }
    }

    // One notification per issue, newest ten only — a bulk import must
    // not flood the bell.
    for (const issue of toNotify.slice(0, 10)) {
      // Skip statuses nobody wants pinging about.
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
        refId: String(issue.id),
      });
    }
    return 1;
  }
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
