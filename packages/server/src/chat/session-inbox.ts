// Session inbox: persisted bus for messages addressed to a chat
// session, with a process-local fast path through any active
// harness.
//
// Public surface:
//   - enqueue(ctx, sessionId, message)
//       Persist + try-deliver. Always resolves; persistence
//       failure is logged + swallowed because the caller is
//       usually a worker pool that can't usefully retry.
//   - drainPending(ctx, sessionId)
//       Pop all pending messages for a session. Used by the chat
//       handler before prompt() to inject queued messages as a
//       system-note prefix.
//   - renderForPrompt(messages)
//       Format the drained rows into a single text block ready
//       to be prepended to the user's next prompt. Empty input
//       returns an empty string.
//
// Storage shape lives in migrations/007-session-inbox.ts.

import { randomUUID } from "node:crypto";
import type { TenantContext } from "../core/index.js";
import { createNotification } from "../core/notifications-store.js";
import type {
  InboxMessage,
  InboxMessageKind,
} from "@tianshu-ai/plugin-sdk";
import { getActiveHarness } from "./active-harnesses.js";

import { createLogger } from "../setup/logger.js";

const log = createLogger("session-inbox");


/**
 * How long enqueue() waits before flushing accumulated pending
 * messages to a live harness as a single batched followUp.
 *
 * Why we debounce instead of forwarding immediately:
 *   When a chat agent kicks off N parallel tasks (typical:
 *   `task_create` with `tasks: [...]` of 4-6 entries), they tend
 *   to finish within seconds of each other. Each independent
 *   followUp() lands as a separate `user` message in the
 *   session, so the agent sees N independent prompts and answers
 *   each one in full — read_file, evaluate, summarise. Across 4
 *   tasks that's 4 turns of reactive narration before the user
 *   gets the floor back, which is the "messy" feeling Yu
 *   reported. Debouncing a short window lets the inbox bundle
 *   them into one followUp like "4 tasks done, here are the
 *   summaries", which the agent can ack in one turn.
 *
 * 1500ms is a guess: long enough to coalesce a parallel batch,
 * short enough that a single isolated done feels live. Tune later.
 */
const FLUSH_DEBOUNCE_MS = 1500;

/**
 * Per-session pending-flush timers. We never queue more than one
 * timer per session; if more inbox rows arrive while the timer
 * is armed, they're picked up by the eventual drainPending in
 * the timer body. The Map is module-scoped because the registry
 * of active harnesses is too — they share the same single-process
 * lifetime.
 */
const pendingFlushTimers = new Map<string, NodeJS.Timeout>();

/**
 * Sessions for which an idle background turn is currently in
 * flight. Used as a re-entrancy guard: if more inbox rows land
 * while the background turn is mid-LLM-call, we don't kick a
 * second turn — the running turn will see the new pending rows
 * via drainPending at the start of its prompt build.
 */
const idleTurnsInFlight = new Set<string>();

/**
 * Sessions for which a `flushSessionInbox` invocation is
 * currently running (covers both active-harness path and the
 * idle-runner path — they're alternatives, never concurrent for
 * the same session).
 *
 * Without this guard, two in-flight flushes for the same
 * session can each call `drainPendingTentative`, see the same
 * still-pending row (because tentative drain doesn't mark), and
 * each push it to the harness, producing duplicate inbox
 * messages in the chat. The lock means the second flush waits
 * for the first to complete, then runs its own drain on whatever
 * rows remain pending.
 *
 * Timeout escape hatch (Yu, 2026-09-17 09:00: "有时候这样的情况会
 * 过好一会才会出 notification"): flushInFlight is a Map from
 * sessionId to the timestamp when we grabbed the lock, not a plain
 * Set. If a flush has been "in flight" for longer than
 * FLUSH_STUCK_MS, we assume it wedged (provider hang, event-loop
 * stall, unhandled exception that skipped the finally block) and
 * treat the lock as released. A subsequent enqueue will start a
 * fresh flush instead of forever queueing behind the wedged one.
 *
 * The stale lock isn't cleared automatically — the fresh flush
 * that overrides it will overwrite the timestamp when it acquires,
 * and its own finally block will delete the entry. If the wedged
 * request eventually completes (unlikely but possible), its
 * finally will delete a lock it no longer owns; that's fine.
 */
const flushInFlight = new Map<string, number>();
const FLUSH_STUCK_MS = 60_000;

/**
 * Runs an inbox-driven background turn on an idle session. Wired
 * by the host at startup via `bindIdleRunner` so this module
 * stays free of `runPrompt` import (avoids a cycle:
 * handler.ts → session-inbox.ts → handler.ts).
 *
 * Contract:
 *   - Resolves *only after* the LLM turn has fully finished
 *     (assistant message persisted, stream_end emitted).
 *   - Throws on infrastructure errors so flushSessionInbox can
 *     log them; LLM-internal errors (provider failure, etc.)
 *     should already be surfaced via `stream_error` events from
 *     the runner itself.
 */
export type IdleTurnRunner = (params: {
  sessionId: string;
  userId: string;
  promptText: string;
}) => Promise<void>;

let boundIdleRunner: IdleTurnRunner | null = null;

/**
 * Host calls this once at startup to wire in the runner. We
 * accept null to support test reset.
 */
export function bindIdleRunner(runner: IdleTurnRunner | null): void {
  boundIdleRunner = runner;
}

interface InboxRow {
  id: string;
  target_session_id: string;
  payload: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
}

export interface DeliveredMessage {
  id: string;
  createdAt: number;
  message: InboxMessage;
}

/**
 * Persist `message` for `targetSessionId` and arm a debounced
 * flush to the live harness, if one is registered.
 *
 * We always write the DB row first so a process crash never
 * loses a message — the `pending` row will be flushed on the
 * next prompt regardless of what the live deliver does.
 *
 * The flush is debounced (FLUSH_DEBOUNCE_MS) and batched: when
 * a parallel batch of tasks finishes within the window, the
 * timer body drains ALL pending rows for the session and sends
 * them as a single combined followUp. This is the difference
 * between the agent seeing 4 separate "task done" prompts (and
 * answering each in full) vs. one "4 tasks done" prompt it can
 * acknowledge in one turn.
 */
export async function enqueue(
  ctx: TenantContext,
  targetSessionId: string,
  message: InboxMessage,
): Promise<string> {
  const id = `inbox_${randomUUID()}`;
  const now = Date.now();
  const payload = JSON.stringify(message);
  // Debug: trace who is calling inbox enqueue
  log.info(`[inbox-enqueue] target=${targetSessionId} kind=${message.kind} text=${message.text.slice(0, 60)}`);
  log.info(`[inbox-enqueue] stack: ${new Error().stack?.split('\n').slice(1, 4).join(' <- ')}`);
  
  ctx.db
    .prepare(
      `INSERT INTO session_inbox
         (id, target_session_id, payload, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(id, targetSessionId, payload, now);
  log.info(`[inbox-enqueue] id=${id} target=${targetSessionId} kind=${message.kind} text=${(message as any).text?.slice(0, 60)}`);

  // Always debounce-and-flush. The flush body picks the right
  // delivery mode based on session state at the time it runs:
  //   - active harness  → batched harness.followUp(...)
  //   - idle session    → background runPrompt() turn (so the
  //                       agent reacts even when the user isn't
  //                       sending anything)
  //   - re-entrant idle → skip; the in-flight turn will pick up
  //                       new pending rows itself.
  // Mirror human-facing events into the notification table so the bell
  // works across devices. Best-effort: a failure here must never break
  // the agent's inbox delivery.
  try {
    const userId = ownerUserId(ctx, targetSessionId);
    if (userId) {
      const text = message.text ?? "";
      const meta = (message as {
        meta?: { taskId?: string; workerAgentId?: string };
      }).meta;

      if (message.kind === "task_done") {
        const parsed = parseTaskEvent(text);
        createNotification({
          tenantId: ctx.tenantId,
          userId,
          kind: "task_done",
          title: parsed.title || "任务完成",
          body: parsed.detail,
          targetTab: "tasks",
          source: "workboard",
          refId: meta?.taskId,
          sessionId: targetSessionId,
        });
      } else if (
        message.kind === "task_intervention_required" ||
        message.kind === "task_stalled"
      ) {
        const parsed = parseTaskEvent(text);
        createNotification({
          tenantId: ctx.tenantId,
          userId,
          kind: "task_failed",
          title: parsed.title || "任务需要处理",
          body: parsed.detail,
          targetTab: "tasks",
          source: "workboard",
          refId: meta?.taskId,
          sessionId: targetSessionId,
        });
      }
    }
  } catch {
    /* notifications are advisory */
  }

  scheduleFlush(ctx, targetSessionId);
  return id;
}

/**
 * Pull the useful parts out of a workboard inbox message.
 *
 * The raw text is shaped roughly like:
 *
 *   ✅ **Task completed**: 连通性测试:写探针文件
 *
 *   探针文件已写入：tmp/workboard-probe.txt，内容为「probe-ok …」
 *
 *   ⏱ 6s · 🤖 cap-developer
 *   [tmp/workboard-probe.txt](workspace://tmp/workboard-probe.txt)
 *
 * Feeding that straight into a notification duplicates the title in the
 * body and trails a metadata line and file links. Instead:
 *   title  — the text after "Task completed:"
 *   detail — the first prose paragraph, trimmed to one line, length-capped
 */
function parseTaskEvent(raw: string): { title: string; detail: string | null } {
  const lines = raw.split("\n").map((l) => l.trim());

  // Title: the line carrying "Task completed"/"Task needs attention".
  const headline = lines.find((l) =>
    /\*\*(Task completed|Task needs attention)\*\*/i.test(l),
  ) ?? lines.find((l) => l.length > 0) ?? "";
  const title = cleanNotificationText(
    headline.replace(/^\s*[✅⚠️]?\s*\*\*(Task completed|Task needs attention)\*\*\s*:?\s*/iu, ""),
  );

  // Detail: the first paragraph that is not the headline, not the
  // meta line (⏱/🤖), and not a bare file link.
  const detail =
    lines
      .filter((l) => l.length > 0 && l !== headline)
      .filter((l) => !/^[⏱🤖]/.test(l))
      .filter((l) => !/^\[[^\]]+\]\(workspace:\/\/[^)]*\)$/.test(l))
      .map((l) => cleanNotificationText(l))
      .find((l) => l.length > 0) ?? "";

  return { title, detail: detail.slice(0, 120) || null };
}

/** First non-empty line, trimmed — notification titles stay short. */
function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim().length > 0) ?? "").trim().slice(0, 80);
}

/**
 * Strip the markdown scaffolding these inbox messages carry: bold markers,
 * workspace:// links, leading emoji + label ("✅ **Task completed**: ").
 * Notifications render as plain text, so anything markdown-flavoured is
 * just noise.
 */
function cleanNotificationText(text: string): string {
  return text
    // leading "✅ **Task completed**: " / "⚠️ **Task needs attention**: "
    .replace(/^\s*[✅⚠️]?\s*\*\*[^*]+\*\*\s*:?\s*/u, "")
    // bold / italic / inline-code markers
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    // [label](workspace://path) → label
    .replace(/\[([^\]]+)\]\(workspace:\/\/[^)]*\)/g, "$1")
    // any leftover scheme links
    .replace(/\(workspace:\/\/[^)]*\)/g, "")
    .trim();
}

/**
 * Schedule a debounced `flushSessionInbox` for `sessionId`. No-op
 * if a timer is already pending. Reused by both the public
 * enqueue path and the post-flush "more arrived while we were
 * working" follow-up.
 */
function scheduleFlush(ctx: TenantContext, sessionId: string): void {
  if (pendingFlushTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    pendingFlushTimers.delete(sessionId);
    void runFlushWithLock(ctx, sessionId);
  }, FLUSH_DEBOUNCE_MS);
  pendingFlushTimers.set(sessionId, timer);
}

/**
 * Wrap `flushSessionInbox` with the per-session lock. If a flush
 * is already running, just re-arm the timer so the next slot
 * picks up whatever is still pending.
 */
async function runFlushWithLock(
  ctx: TenantContext,
  sessionId: string,
): Promise<void> {
  // Honour an existing in-flight flush UNLESS it looks wedged.
  // Yu 2026-09-17 09:00: notifications sometimes surface "过好一会"
  // (many seconds to minutes) after an abort. The likeliest cause
  // is a prior flush that wedged in the idle-runner path (provider
  // hang, event-loop stall, etc.) and never released this Set entry
  // — every subsequent enqueue then went through scheduleFlush,
  // adding another 1.5s debounce and never actually starting a
  // real turn.
  //
  // Treat any lock older than FLUSH_STUCK_MS as released. The new
  // flush overwrites the timestamp on acquire; its finally block
  // deletes only its own entry (identified by the timestamp).
  const heldSince = flushInFlight.get(sessionId);
  if (heldSince != null && Date.now() - heldSince < FLUSH_STUCK_MS) {
    scheduleFlush(ctx, sessionId);
    return;
  }
  if (heldSince != null) {
    log.warn(
      `[session-inbox] flush lock for ${sessionId} held for ${Date.now() - heldSince}ms; assuming wedged and overriding`,
    );
  }
  const myAcquiredAt = Date.now();
  flushInFlight.set(sessionId, myAcquiredAt);
  try {
    await flushSessionInbox(ctx, sessionId, ownerUserId(ctx, sessionId));
  } finally {
    // Only delete the lock if it's still ours. A concurrent
    // override (from the wedge-recovery branch above) may have
    // taken the slot in the meantime; leave that one alone.
    if (flushInFlight.get(sessionId) === myAcquiredAt) {
      flushInFlight.delete(sessionId);
    }
    // Pending arrivals during the flush — schedule another pass.
    if (countPending(ctx, sessionId) > 0) {
      scheduleFlush(ctx, sessionId);
    }
  }
}

/** Look up the owner of a session. Used by the idle path to
 *  attribute the background turn to the right user. */
function ownerUserId(ctx: TenantContext, sessionId: string): string | null {
  const row = ctx.db
    .prepare<[string], { user_id: string }>(
      `SELECT user_id FROM sessions WHERE id = ?`,
    )
    .get(sessionId);
  return row?.user_id ?? null;
}

/**
 * Drain pending inbox rows for `sessionId` and forward them as a
 * single batched `harness.followUp(...)` call.
 *
 * Race notes:
 *   - drainPending is its own SQLite transaction (select +
 *     update-to-delivered) so two concurrent flushes can't both
 *     claim the same row.
 *   - If the harness vanished between schedule and fire, we abort
 *     before draining — the rows stay pending and the next user
 *     prompt picks them up.
 *   - If `followUp` throws after we already marked rows
 *     delivered (in-band shutdown race), the rows are lost from
 *     the inbox surface. The user still sees the task statuses
 *     in the kanban, so this is a soft failure.
 */
async function flushSessionInbox(
  ctx: TenantContext,
  sessionId: string,
  userId: string | null,
): Promise<void> {
  // Active harness: try the cheap path — push the rendered batch
  // through `harness.followUp` so pi consumes it on the next
  // provider-turn boundary.
  //
  // CRITICAL: rows stay `pending` here. `harness.followUp(...)`
  // only enqueues the text; pi consumes it at the next turn
  // boundary. If the active turn errors out before that
  // (provider terminated, abort, network blip), the queued text
  // is silently dropped. Marking rows delivered prematurely
  // would lose them forever.
  //
  // The actual marker writeback happens in handler.ts's
  // bridgeHarnessEventToWs when a `user` message_end fires whose
  // content matches an inbox id — that's the only point at which
  // we know pi truly persisted the followUp into the session
  // transcript. See `markDeliveredFromMessage` below.
  //
  // If `followUp` itself throws (harness phase=idle, between
  // turns), we fall through to the idle-runner path so the rows
  // get processed by a fresh background turn.
  // pi 0.85: registry now stores {harness, lane, context}; followUp
  // moved from the harness to AgentLane.
  const entry = getActiveHarness(sessionId);
  if (entry) {
    log.info(`active harness found for ${sessionId}, using followUp`);
    const drained = drainPendingTentative(ctx, sessionId);
    if (drained.length === 0) return;
    try {
      await entry.lane.followUp(
        renderForPrompt(drained),
        undefined,
        entry.context,
      );
      log.info(`followUp queued OK for ${sessionId}`);
      // Rows are now 'in_flight'. markDeliveredFromMessage will
      // transition them to 'delivered' once the message is persisted.
      return;
    } catch (err) {
      // eslint-disable-next-line no-console
      log.warn(
        `[session-inbox] live followUp rejected for ${sessionId}:`,
        err instanceof Error ? err.message : err,
      );
      // Reset in_flight → pending so the next flush (or the
      // handler's post-turn drain) picks them up.
      resetInFlight(ctx, drained.map((d) => d.id));
      // Do NOT fall through to idle-runner while a harness is
      // registered — launching a second runPrompt on the same
      // session causes two harnesses to race and abort each
      // other. The pending rows will be flushed when the active
      // turn ends (handler's post-turn logic or next user prompt).
      log.info(`rows reset to pending, will retry after active turn ends`);
      return;
    }
  }

  log.info(`no active harness for ${sessionId}, using idle-runner`);
  // Idle session: kick a background turn so the agent reacts
  // without waiting for the user to type. Guards:
  //   - Need an idle runner (host wires it; tests can leave it
  //     null and the rows stay pending).
  //   - Need a userId (orphan session w/o user_id row → give up;
  //     pending rows will get flushed on next user prompt if
  //     anyone ever reconnects).
  //   - Need re-entrancy guard so a second enqueue mid-turn
  //     doesn't kick a second turn; the running turn sees its
  //     own new rows on the next drainPending.
  //
  // Yu, 2026-09-18 22:14: previously all four guards returned
  // silently, producing dead conversations with only the "using
  // idle-runner" log line to go on. Warn on each skip reason so
  // the log trail actually explains where the recovery went.
  if (!boundIdleRunner) {
    log.warn(
      `[session-inbox] idle-runner not bound; ${sessionId} rows stay pending until next user prompt`,
    );
    return;
  }
  if (!userId) {
    log.warn(
      `[session-inbox] no userId on session ${sessionId}; giving up on background turn`,
    );
    return;
  }
  if (idleTurnsInFlight.has(sessionId)) {
    log.info(
      `[session-inbox] idle turn already in flight for ${sessionId}; new rows will be picked up by the running drain`,
    );
    return;
  }

  const drained = drainPending(ctx, sessionId);
  if (drained.length === 0) {
    log.info(
      `[session-inbox] no pending rows to drain for ${sessionId} (race with another flush?)`,
    );
    return;
  }
  const promptText = renderForPrompt(drained);

  idleTurnsInFlight.add(sessionId);
  try {
    await boundIdleRunner({ sessionId, userId, promptText });
  } catch (err) {
    // eslint-disable-next-line no-console
    log.warn(
      `[session-inbox] idle background turn failed for ${sessionId}:`,
      err instanceof Error ? err.message : err,
    );
  } finally {
    idleTurnsInFlight.delete(sessionId);
  }
  // The runFlushWithLock wrapper checks for newly-pending rows
  // after we return and schedules another pass; nothing to do
  // here.
}

function countPending(ctx: TenantContext, sessionId: string): number {
  const row = ctx.db
    .prepare<[string], { n: number }>(
      `SELECT count(*) AS n FROM session_inbox
       WHERE target_session_id = ? AND status = 'pending'`,
    )
    .get(sessionId);
  return row?.n ?? 0;
}

/**
 * Atomically pop all pending messages for a session, oldest
 * first, marking them as delivered.
 *
 * Used by the prompt path (handler.ts) where the rendered text
 * is appended verbatim to the user's message and the agent sees
 * it for sure. The active-harness flush path uses
 * `drainPendingTentative` + `markDelivered` instead so a failed
 * `harness.followUp` doesn't lose the rows.
 */
export function drainPending(
  ctx: TenantContext,
  sessionId: string,
): DeliveredMessage[] {
  const txn = ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare<[string], InboxRow>(
        `SELECT * FROM session_inbox
         WHERE target_session_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId);
    if (rows.length === 0) return [];
    const now = Date.now();
    const update = ctx.db.prepare(
      `UPDATE session_inbox SET status = 'delivered', delivered_at = ? WHERE id = ?`,
    );
    for (const r of rows) update.run(now, r.id);
    return rows;
  });
  const rows = txn();
  return rows.map(rowToDelivered);
}

/**
 * Read pending rows and atomically transition them to 'in_flight'
 * so they won't be picked up by countPending or another flush
 * cycle. Caller is responsible for eventual `markDelivered(ids)`
 * after the side-effect (e.g. `harness.followUp`) is confirmed
 * to have succeeded via `markDeliveredFromMessage`.
 *
 * If the side-effect throws, the caller should call
 * `resetInFlight(ids)` to move them back to 'pending' so the
 * next flush picks them up again — nothing is lost.
 *
 * The previous implementation left rows as 'pending' during
 * tentative drain, which caused the finally-block's countPending
 * check to re-schedule flushes indefinitely (the "loop trigger"
 * bug). Transitioning to 'in_flight' breaks that cycle.
 */
export function drainPendingTentative(
  ctx: TenantContext,
  sessionId: string,
): DeliveredMessage[] {
  const txn = ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare<[string], InboxRow>(
        `SELECT * FROM session_inbox
         WHERE target_session_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId);
    if (rows.length > 0) {
      const now = Date.now();
      const update = ctx.db.prepare(
        `UPDATE session_inbox SET status = 'in_flight', delivered_at = ? WHERE id = ?`,
      );
      for (const r of rows) update.run(now, r.id);
    }
    return rows;
  });
  const rows = txn();
  return rows.map(rowToDelivered);
}

/**
 * Reset in_flight rows back to pending. Called when followUp
 * throws so the next flush can retry delivery.
 */
/**
 * Cancel all pending flush timers. Call before closing the DB in
 * tests to prevent orphan timer callbacks from hitting a closed
 * database (the "database connection is not open" flaky failure).
 */
export function clearPendingFlushTimers(): void {
  for (const timer of pendingFlushTimers.values()) clearTimeout(timer);
  pendingFlushTimers.clear();
  flushInFlight.clear();
  idleTurnsInFlight.clear();
}

/**
 * Reset in_flight rows back to pending. Called when followUp
 * throws so the next flush can retry delivery.
 */
export function resetInFlight(
  ctx: TenantContext,
  ids: string[],
): void {
  if (ids.length === 0) return;
  const update = ctx.db.prepare(
    `UPDATE session_inbox SET status = 'pending', delivered_at = NULL WHERE id = ? AND status = 'in_flight'`,
  );
  const txn = ctx.db.transaction(() => {
    for (const id of ids) update.run(id);
  });
  txn();
}

/**
 * Scan a freshly-persisted user message text for inbox markers
 * and mark each matched row delivered. Called by the handler
 * when pi emits message_end for a `user` role row — that's the
 * one event that proves pi has actually consumed a followUp.
 *
 * Markers are emitted by `renderForPrompt` as
 *   <inbox kind="..." id="inbox_...">
 */
export function markDeliveredFromMessage(
  ctx: TenantContext,
  text: string,
): void {
  if (!text.includes("<inbox kind=")) return;
  const ids: string[] = [];
  // The text we get here is whatever the handler reads back from
  // the `messages.content` column. For chat-handler callsite that
  // column stores `JSON.stringify(AgentMessage)`, so the literal
  // bytes are JSON-escaped: <inbox kind=\"task_done\" id=\"inbox_x\">.
  // For tool-result / tenant-config paths the same function gets
  // called with raw markdown, where the bytes are exactly
  // <inbox kind="task_done" id="inbox_x">. Match BOTH forms so the
  // bug-of-the-day in 2026-06-28 (inbox notification repeating 8
  // times because regex only matched raw) cannot recur.
  //
  // Compiled pattern explained:
  //   <inbox\s+kind=\\?"[^"\\]*\\?"\s+id=\\?"(inbox_[^"\\]+)\\?"
  //   ^                ^^^^                ^^^^         ^^^^
  //   literal          optional escape     optional escape
  //   tag              before quote        before quote
  // [^"\\]+ excludes both the quote char and the backslash so we
  // stop at the right boundary regardless of escape level.
  const re =
    /<inbox\s+kind=\\?"[^"\\]*\\?"\s+id=\\?"(inbox_[^"\\]+)\\?"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    ids.push(m[1]);
  }
  if (ids.length > 0) markDelivered(ctx, ids);
}

/**
 * Mark the given rows delivered. Idempotent: re-marking a row
 * already delivered is a no-op (the WHERE clause filters by
 * status='pending').
 */
export function markDelivered(
  ctx: TenantContext,
  ids: string[],
): void {
  if (ids.length === 0) return;
  const now = Date.now();
  const update = ctx.db.prepare(
    `UPDATE session_inbox
     SET status = 'delivered', delivered_at = ?
     WHERE id = ? AND status IN ('pending', 'in_flight')`,
  );
  const txn = ctx.db.transaction(() => {
    for (const id of ids) update.run(now, id);
  });
  txn();
}

function rowToDelivered(row: InboxRow): DeliveredMessage {
  let parsed: InboxMessage;
  try {
    parsed = JSON.parse(row.payload) as InboxMessage;
  } catch {
    parsed = { kind: "system_note", text: row.payload };
  }
  return { id: row.id, createdAt: row.created_at, message: parsed };
}

/**
 * Render a list of drained messages into a single text block
 * suitable for prepending to the user's next prompt.
 *
 * Empty input ⇒ empty string (callers can `${rendered}${userText}`
 * unconditionally).
 *
 * Format intentionally uses XML-ish tags so the LLM can tell
 * "messages addressed to me while I was idle" apart from the
 * user's own input. The tags carry the kind so the agent has a
 * hint about what to do:
 *   - `task_done` is informational; brief acknowledge.
 *   - `task_intervention_required` (post-008) means a worker
 *     hit a failure / timeout and the orchestrator NEEDS the
 *     main agent to pick: task_nudge, task_retry_fresh,
 *     task_extend_timeout, or task_abort. Don't just
 *     acknowledge — act.
 *   - `task_stalled` is the legacy spelling of the above.
 */
/** Structured event extracted from an inbox message for UI rendering. */
export interface InboxEvent {
  kind: string;         // "system_note" | "inbox_recovery_note" | "a2a_message" | ...
  source?: string;      // "cron" | "task" | ...
  title?: string;
  firedAt?: string;
  jobId?: string;
  scheduleType?: string;
  text: string;         // raw body text
  meta?: Record<string, unknown>; // pass-through for frontend (e.g. a2a sender)
}

/** Extract structured events from delivered inbox messages. */
export function extractEvents(messages: DeliveredMessage[]): InboxEvent[] {
  return messages.map((m) => {
    const meta = (m.message.meta ?? {}) as Record<string, unknown>;
    return {
      kind: m.message.kind,
      source: typeof meta.source === "string" ? meta.source : undefined,
      title: typeof meta.title === "string" ? meta.title : undefined,
      firedAt: typeof meta.firedAt === "string" ? meta.firedAt : undefined,
      jobId: typeof meta.jobId === "string" ? meta.jobId : undefined,
      scheduleType: typeof meta.scheduleType === "string" ? meta.scheduleType : undefined,
      text: m.message.text,
      meta: Object.keys(meta).length > 0 ? meta : undefined,
    };
  });
}

export function renderForPrompt(messages: DeliveredMessage[]): string {
  if (messages.length === 0) return "";
  // A2A messages are rendered as agent bubbles in the UI; they don't
  // need the system-note prompt wrapper (the agent doesn't need to
  // "acknowledge" them like task notifications).
  const systemMessages = messages.filter((m) => m.message.kind !== "a2a_message");
  const blocks = systemMessages.map((m) => {
    return `<inbox kind="${m.message.kind}" id="${m.id}">\n${m.message.text}\n</inbox>`;
  });
  // Framing: tell the agent these are notifications, not user
  // requests. The earlier wording ("Acknowledge them as
  // appropriate") had the agent diving into per-task analysis
  // — reading the result file, evaluating quality — which is
  // useful when the user asks for it but very noisy when 4
  // parallel tasks finish in a row.
  //
  // The new wording: brief acknowledge, then yield. The agent
  // still has the kanban + task_get_history if it wants to dig.
  // Note for the LLM: split guidance by kind so an
  // intervention_required block prompts a decision while a
  // task_done block stays informational.
  const hasIntervention = systemMessages.some(
    (m) =>
      m.message.kind === "task_intervention_required" ||
      m.message.kind === "task_stalled",
  );
  const guidance = hasIntervention
    ? `${messages.length} background notification${messages.length === 1 ? "" : "s"} arrived. At least one is a task_intervention_required: read its meta + the task's history if useful, then call ONE of task_nudge / task_retry_fresh / task_extend_timeout / task_abort to keep the work moving. For task_done blocks, brief acknowledge is enough.`
    : `${systemMessages.length} background notification${systemMessages.length === 1 ? "" : "s"} arrived while you were idle. Briefly acknowledge them in one short message (one line per notification is enough) and stop \u2014 do NOT investigate, evaluate, or take new action unless the user explicitly asks.`;
  // Embed structured event data as a machine-readable JSON tag so
  // toWire can extract it regardless of how the message was stored
  // (handler path OR followUp path). The frontend reads the parsed
  // WireMessage.inboxEvents, never this raw tag.
  const events = extractEvents(messages);
  const eventTag = events.length > 0
    ? `<!--inbox-events:${JSON.stringify(events)}-->`
    : "";
  // If only a2a messages and no system messages, skip the system-note block entirely
  if (systemMessages.length === 0) {
    return eventTag ? eventTag + "\n" : "";
  }
  return [
    eventTag,
    "<system-note>",
    guidance,
    "",
    ...blocks,
    "</system-note>",
    "",
  ].join("\n");
}



/** Test-only convenience: surface kinds for assertions. */
export const KNOWN_KINDS: readonly InboxMessageKind[] = [
  "task_done",
  "task_intervention_required",
  "task_stalled",
  "system_note",
  "a2a_message",
];
