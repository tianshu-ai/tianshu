// WebSocket chat handler — wires together the tenant context, the
// message store, pi-agent-core's runAgentLoop, and the plugin tool
// surface.
//
// Per-turn flow:
//   1. user prompt arrives → maybe-compact → persist user message
//   2. hand the prompt to piRunAgentLoop with the tenant's tools
//      and skills, plus a config that caps assistant turns at
//      MAX_TURNS
//   3. emit() callback bridges pi events to the WS protocol:
//        text_delta deltas → stream_delta
//        toolcall_start → tool_call (UI shows chips early)
//        message_end (assistant) → persist + message_added
//        message_end (toolResult) → persist + tool_result + message_added
//        agent_end → stream_end
//
// MAX_TURNS exists because a model that decides to call its tools
// in a loop with no productive progress would otherwise burn budget
// forever. shouldStopAfterTurn enforces it.

import { createNotification } from "../core/notifications-store.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createMossLiveTunnel, type MossLiveTunnel, type DelegationHandler } from "./moss-live-tunnel.js";
import { resolveApiKey as resolveMossLiveApiKey } from "../boot/routes-moss-live.js";
import { loadWorkerAgents } from "../core/worker-agents-fs.js";
import {
  AgentHarness,
  type AgentLane,
  type HarnessEvent,
} from "./pi-compat/index.js";
import {
  BACKGROUND_CONTEXT,
  DEFAULT_COMPACTION_SETTINGS,
  StorageBackedSession,
  estimateContextTokens,
  shouldCompact,
  withAbortSignal,
  type Context as PiHarnessContext,
  type CompactionSettings,
  type Entry,
  type Session as PiSession,
} from "./pi-compat/index.js";
import type { Message } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Context,
  ImageContent,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { projectWikiHistory, type WikiRollingCapability } from "./wiki-rolling-history.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHomeDir } from "./require-home-dir.js";
import {
  defaultSystemPrompt,
  formatAvailableToolGroupsBlock,
  formatTurnTimeContext,
  type PluginPromptFragment,
} from "./system-prompt.js";
import {
  shouldCompactBranch,
  tryAutoCompact,
  buildMidTurnCompactor,
  branchStillOverWindow,
  isNothingToCompact,
  type AutoCompactDecision,
  type ShouldCompactBranchInput,
} from "./compact-decision.js";
// Re-export the compaction-decision API at the handler boundary so
// callers that imported it from handler.ts (agent-loop.ts, tests)
// keep working without churn.
export {
  shouldCompactBranch,
  tryAutoCompact,
  buildMidTurnCompactor,
  type AutoCompactDecision,
  type ShouldCompactBranchInput,
};
// Re-export prompt builders so callers that imported them from
// handler.ts (agent-loop.ts, tests) keep working without churn.
export {
  defaultSystemPrompt,
  formatAvailableSkillsBlock,
  formatAvailableToolGroupsBlock,
  formatExecutionBiasBlock,
  formatMainAgentContextBlock,
  formatOutputLanguageLine,
  formatPluginPromptFragments,
  formatRuntimeContextBlock,
  formatTurnTimeContext,
  formatWorkerAgentContextBlock,
  formatWorkspaceContextBlock,
  substituteUserIdPlaceholders,
  type PluginPromptFragment,
} from "./system-prompt.js";
import type { WebSocket } from "ws";
import {
  buildModel,
  buildModels,
  findModel,
  getDefaultModel,
  listModels,
  resolveApiKey,
  resolveDecisionModel,
  type ResolvedModelInfo,
  type TenantContext,
} from "../core/index.js";
import { SETUP_TENANT_ID } from "../core/dev-mode.js";
import {
  buildSetupAgentTools,
  SETUP_SYSTEM_PROMPT,
  setupRuntimeContext,
} from "../setup/setup-tools.js";
import { getPackageVersion } from "../setup/repo-root.js";
import { loadMainAgentConfig } from "../core/main-agent-config.js";
import { buildToolset } from "../tools/index.js";
import { adaptToolset, isAdapterError } from "./agent-tool-adapter.js";
import { ToolLoopDetector } from "./tool-loop-detector.js";

// Session-scoped loop detectors so duplicate detection persists across
// turns within the same session. WeakRef-like cleanup: entries are
// evicted after 10 minutes of inactivity to avoid unbounded growth.
const sessionLoopDetectors = new Map<string, { detector: ToolLoopDetector; lastUsed: number }>();
const LOOP_DETECTOR_TTL_MS = 10 * 60 * 1000;
function getSessionLoopDetector(
  sessionId: string,
  opts?: import("./tool-loop-detector.js").ToolLoopDetectorOptions,
): ToolLoopDetector {
  const now = Date.now();
  // Evict stale entries
  for (const [k, v] of sessionLoopDetectors) {
    if (now - v.lastUsed > LOOP_DETECTOR_TTL_MS) sessionLoopDetectors.delete(k);
  }
  let entry = sessionLoopDetectors.get(sessionId);
  if (!entry) {
    // A disabled guard still gets an instance so the call sites stay
    // uniform; it just returns "ok" for everything.
    entry = { detector: new ToolLoopDetector(opts), lastUsed: now };
    sessionLoopDetectors.set(sessionId, entry);
  }
  entry.lastUsed = now;
  return entry.detector;
}
import { pruneOldToolResults } from "./tool-result-truncation.js";
import { dumpSystemPrompt, dumpSystemPromptEnabled } from "./dump-system-prompt.js";
import { SqliteSessionRepo } from "./sqlite-session-repo.js";
import {
  drainPending as drainInbox,
  renderForPrompt as renderInboxForPrompt,
  extractEvents,
  enqueue as enqueueInbox,
  type InboxEvent,
  markDeliveredFromMessage,
} from "./session-inbox.js";
import {
  getActiveHarness,
  registerActiveHarness,
  registerUserSendChannel,
  broadcastToUser,
} from "./active-harnesses.js";
import { SqliteSessionStorage } from "./sqlite-session-storage.js";
import { SqliteStorage } from "./sqlite-storage.js";
import {
  createLogger,
  elapsedMs,
  summarizeToolArgs,
  estimateToolResultBytes,
} from "../setup/logger.js";

const log = createLogger("handler");

import {
  filterSkillsForTenant,
  loadSkillsForPlugin,
  type LoadedSkill,
} from "../core/plugins/skills.js";
import { loadTenantSkills } from "../core/tenant-skills.js";
import { fileURLToPath } from "node:url";
import {
  ensureActiveSession,
  findSessionById,
  listMessagesForSessionPage,
  listMessagesForUser,
  listMessagesForUserPage,
  searchMessages,
  getMessagesAroundId,
  listMessagesForUserPageAfter,
  loadAgentHistoryForSession,
  truncateAfterMessage,
  type ChatMessage,
  type ChatSession,
  appendMessage,
} from "./messages.js";
import {
  flushToolDeltaForSession,
  peekToolCatalogDelta,
} from "./flush-tool-delta.js";
import { CompactSkippedError, compactSession, forkWithSummary, recompactParentSession, RecompactError, summarise } from "./compact.js";
import { loadGlobalConfig } from "../core/config.js";
import { getUserStore } from "../core/auth/user-store.js";
import { resolveTenantRole } from "../core/auth/identity.js";
import { buildHostTools, buildRecallHostTools, getCompactRef, getActivateRef } from "./host-tools.js";
import { progressiveHistoryTransform } from "./progressive-history.js";
import { installStructuredCompactionHook } from "./structured-compaction.js";
import { randomUUID } from "node:crypto";
import { repairStaleLaneOperations } from "./repair-lane-state.js";
import { abortSession, registerSessionAbort, unregisterSessionAbort } from "./session-abort.js";

import {
  toWire,
  type ClientMsg,
  type ServerMsg,
  type ToWireOpts,
  type WireAttachment,
  type WireMessage,
} from "./ws-protocol.js";
import {
  cacheGet,
  cachePut,
  fitImageContent,
  fitToLimit,
  imageFitCacheKey,
} from "./image-fit.js";

const MAX_TURNS = 9999;
// Yu, 2026-09-18 10:29: warn when a single tool_result crosses this
// size. Threshold picked to catch mvn/spring-boot-style firehose
// output (typically 1-20MB) while ignoring routine tool results
// (usually <10KB). Warn-level so it shows in the default log
// stream without needing debug enabled.
const LARGE_TOOL_RESULT_BYTES = 100_000;
// Yu, 2026-09-19 00:38: warn when the pre-request pruneOldToolResults
// pass takes long enough to be plausibly blocking the event loop.
// session_fd95eae5 hit 1023 tool_results in context; if pruning that
// many entries synchronously is the stall cause, this catches it.
// 50ms threshold: routine sessions run in <5ms, so this stays
// quiet in the healthy case; anything above is worth investigating.
const PRUNE_SLOW_MS = 50;
// Also warn on high message count even when fast — a large context
// can be slow for OTHER sync work (JSON.stringify request payload,
// SQLite row writes) not just prune. Fires as a heads-up.
const PRUNE_LARGE_MSGS = 500;
/** Max auto-continuations when the model hits maxTokens (stopReason=length). */
const MAX_CONTINUATIONS = 3;

export interface ChatHandlerOpts {
  ctx: TenantContext;
  userId: string;
  socket: WebSocket;
  /**
   * Plugin registry for this tenant. The chat handler asks it for
   * the current `toolsForTenant()` and a `hostCapabilities()`
   * handle each agent turn, so plugin enable/disable flips are
   * picked up without restarting the session.
   */
  pluginRegistry?: import("../core/plugins/registry.js").PluginRegistry;
  /** Tenant root dir on the host — fed into AgentToolContext. */
  homeDir?: string;
}

import {
  getUserQueue,
  broadcastQueue,
  enqueueToUserQueue,
  isDrainingInBackground,
  drainUserQueue,
  buildQueuePromptContent,
  type QueueEntry,
} from "./message-queue.js";

export function attachChatHandler(opts: ChatHandlerOpts): void {
  const { ctx, userId, socket, pluginRegistry, homeDir } = opts;

  // Stamp the resolved identity on the socket so plugin WS handlers
  // (dispatched with only (msg, socket, pluginCtx)) can trust the
  // per-connection userId without re-running auth. Read via
  // `(socket as { userId?: string }).userId`.
  (socket as unknown as { userId?: string; tenantId?: string }).userId = userId;
  (socket as unknown as { userId?: string; tenantId?: string }).tenantId = ctx.tenantId;

  // sendDirect: only this socket (request-response: connected, history, search, etc.)
  // send: broadcast to ALL sockets for this tenant+user so every tab
  //       sees stream_delta / message_added / stream_end in real time.
  //       Closing one tab and opening another picks up the stream.
  const sendDirect = (msg: ServerMsg) => {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify(msg));
  };
  const send = (msg: ServerMsg) => {
    broadcastToUser(ctx.tenantId, userId, msg);
  };

  // Collect tool display hints from all active plugins for this tenant.
  const toolDisplay = collectToolDisplay(pluginRegistry, ctx.tenantId);
  sendDirect({ type: "connected", tenantId: ctx.tenantId, userId, serverVersion: getPackageVersion() ?? undefined, ...(toolDisplay.length > 0 ? { toolDisplay } : {}) });

  // Re-push pending message queue so a page refresh restores the queue UI.
  {
    const uqInit = getUserQueue(ctx.tenantId, userId);
    if (uqInit.entries.length > 0) {
      sendDirect({ type: "queue_update", queue: uqInit.entries.map(e => ({ id: e.id, content: e.content, createdAt: e.createdAt, source: e.source })) });
    }
  }

  // Re-push any pending ask_user interactions so a page
  // refresh (or reconnect) restores the option buttons.
  import("./pending-interactions.js").then(({ getAllPending }) => {
    for (const req of getAllPending()) {
      sendDirect({ type: "interaction_request", ...req } as ServerMsg);
    }
  });

  // Surface any host-version drift since this user's last active
  // session was stamped — typically the host got upgraded while
  // they were offline. The agent loop's flushToolDeltaForSession
  // still does the side-effecting work (append history note + bump
  // session stamp) on the user's next prompt; the WS event here is
  // purely for the UI banner. Skipped silently when there's no
  // active session yet (brand-new user) or when the session is
  // already up to date.
  try {
    const activeSession = ensureActiveSession(ctx, userId);
    const drift = peekToolCatalogDelta({
      ctx,
      session: activeSession,
      pluginRegistry,
    });
    if (drift) {
      sendDirect({
        type: "tool_catalog_changed",
        fromVersion: drift.fromVersion,
        toVersion: drift.toVersion,
        newTools: drift.newTools,
      });
    }
  } catch (err) {
    // Best-effort — we never want a banner-probe failure to break
    // the chat connection itself.
    log.warn(
      `[chat] tool-catalog peek failed for ${ctx.tenantId}/${userId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  // If an agent turn is still running for this user's active
  // session, re-push stream_start so the reconnected client
  // disables the composer and shows the streaming indicator.
  try {
    const session = ensureActiveSession(ctx, userId);
    if (getActiveHarness(session.id)) {
      sendDirect({ type: "stream_start" } as ServerMsg);
    } else {
      // Turn completed while socket was disconnected — the client
      // never received stream_end and may be stuck in isStreaming.
      // Send stream_end to reset the UI.
      sendDirect({ type: "stream_end" } as ServerMsg);
    }
  } catch {
    // Best-effort; don't break the connection.
  }

  // Register this socket's send thunk so the session-inbox idle
  // runner can broadcast a background turn's stream to every
  // tab the user has open. unregister fires on `close` below.
  const unregisterUserChannel = registerUserSendChannel(
    ctx.tenantId,
    userId,
    sendDirect,
  );

  let aborter: AbortController | null = null;
  let currentRunPromise: Promise<void> | null = null;
  /**
   * Bumped by every user abort. Anything that can start a new turn
   * (queue drain, follow-up, retry) captures the value it began under and
   * refuses to start once it changed.
   *
   * Without this, `aborter?.abort(); aborter = null` only stopped the
   * turn that was running at that instant: a queued message drained one
   * tick later built a fresh AbortController and immediately continued
   * calling tools, which read as "stop did nothing".
   */
  let abortEpoch = 0;

  // ── Pending message queue (module-level, survives reconnect) ───
  const uq = getUserQueue(ctx.tenantId, userId);
  const pendingQueue = uq.entries;

  function enqueueMessage(content: string, attachments?: any[], displayText?: string) {
    const entryId = enqueueToUserQueue(ctx.tenantId, userId, content, undefined, attachments, displayText);
    sendDirect({ type: "follow_up_ack", status: "queued" });
    log.info(`queue_add id=${entryId} depth=${pendingQueue.length}`);
  }

  /** Drain queued messages after the current turn completes.
   *  Called automatically by trackRun. */
  async function drainQueue() {
    log.info(`[handler-drain] called: draining=${uq.draining} bgDrain=${isDrainingInBackground(ctx.tenantId, userId)} qLen=${pendingQueue.length}`);
    if (uq.draining || isDrainingInBackground(ctx.tenantId, userId)) return;
    const startEpoch = abortEpoch;
    uq.draining = true;
    log.info(`[handler-drain] STARTING drain`);
    try {
      // Batch drain: take all queued entries at once. The first N-1
      // are persisted as independent user messages (each shows as its
      // own chat bubble). Only the last entry triggers runPrompt so
      // the agent sees everything and responds once.
      const batch = pendingQueue.splice(0);
      if (batch.length === 0) return;
      broadcastQueue(ctx.tenantId, userId);
      log.info(`[handler-drain] batch of ${batch.length} message(s)`);

      const session = ensureActiveSession(ctx, userId);

      // Split batch: first N-1 entries are persisted as independent
      // user bubbles (each with its own attachments). Only the last
      // entry triggers runPrompt with its own attachments.

      for (let i = 0; i < batch.length - 1; i++) {
        const entry = batch[i]!;
        const content = buildQueuePromptContent(entry);
        // Build the pi-ai user message JSON. Include attachments
        // metadata so toWire() can extract them for the frontend.
        const piMsgObj: Record<string, unknown> = {
          role: "user",
          content: [{ type: "text", text: content }],
          timestamp: entry.createdAt,
          // The bubble shows what the user typed; `content` above is
          // what the model sees. Without this the queued message
          // renders its scaffolding (<send-to …>, [pinned …]) until the
          // next reload.
          ...(entry.displayText ? { displayText: entry.displayText } : {}),
        };
        if (entry.attachments?.length) {
          piMsgObj.attachments = entry.attachments.map(a => ({
            path: a.path,
            mimeType: a.mimeType,
            name: a.name,
            size: a.size,
          }));
        }
        const row = appendMessage(ctx, session, { role: "user", content: JSON.stringify(piMsgObj) });
        send({ type: "message_added", message: toWire(row) });

        log.info(`[handler-drain] persisted queue entry ${entry.id} as user bubble ${row.id} attachments=${entry.attachments?.length ?? 0}`);
      }

      // Last message triggers the actual agent turn via runPrompt
      // with only its own attachments. Earlier entries' attachments
      // are already in the DB and visible in the agent's context.
      const last = batch[batch.length - 1]!;
      const lastContent = buildQueuePromptContent(last);
      // The user may have hit Stop while this drain was persisting the
      // batch. Starting a new controller here would silently resurrect
      // the turn they just cancelled.
      if (abortEpoch !== startEpoch) {
        log.warn(
          `[handler-drain] aborted before turn start (epoch ${startEpoch} -> ${abortEpoch}); leaving ${batch.length} message(s) queued`,
        );
        pendingQueue.unshift(...batch);
        broadcastQueue(ctx.tenantId, userId);
        return;
      }
      aborter = new AbortController();
      currentRunPromise = runPrompt({
        ctx,
        userId,
        session,
        content: lastContent,
        send,
        signal: aborter.signal,
        pluginRegistry,
        homeDir,
        ...(last.attachments?.length ? { attachments: last.attachments } : {}),
      });
      try {
        await currentRunPromise;
      } catch (err) {
        log.error(`runPrompt (queue_drain) FAILED`, err instanceof Error ? err.stack : String(err));
      }
      currentRunPromise = null;
    } finally {
      uq.draining = false;
    }
  }

  // Register drain callback so external enqueue (wechat, a2a) can
  // trigger drainQueue when the agent is idle.
  /**
   * Register the current aborter in the session-level abort registry
   * so ANY tab (not just the one that started the prompt) can stop it.
   */
  function registerAborterForSession(ab: AbortController): void {
    try {
      const session = ensureActiveSession(ctx, userId);
      registerSessionAbort(session.id, ab);
    } catch { /* no active session yet */ }
  }

  /** Wrap a runPrompt promise: when it settles, drain the queue. */
  function trackRun(p: Promise<void>): Promise<void> {
    currentRunPromise = p;
    if (aborter) registerAborterForSession(aborter);
    p.finally(() => {
      // Only drain if this is still the active run (not superseded).
      if (currentRunPromise === p) {
        currentRunPromise = null;
        // Clean up session-level abort registration
        try {
          const session = ensureActiveSession(ctx, userId);
          unregisterSessionAbort(session.id);
        } catch { /* ignore */ }
        if (pendingQueue.length > 0) drainQueue().catch(() => {});
        // Also drain the external message queue (A2A, WeChat, etc.)
        // Messages may have arrived while the turn was active.
        try { drainUserQueue(ctx.tenantId, userId); } catch { /* best-effort */ }
      }
    });
    return p;
  }

  // Moss-Live realtime voice tunnel (per-connection state)
  let mossLiveTunnel: MossLiveTunnel | null = null;
  let mossLiveAudioLogged = false;

  socket.on("message", (raw) => {
    // Binary message? Could be moss-live audio (base64 handled in text)
    let parsed: ClientMsg;
    try {
      parsed = JSON.parse(raw.toString()) as ClientMsg;
    } catch {
      return;
    }

    switch (parsed.type) {
      case "hello":
        sendDirect({ type: "connected", tenantId: ctx.tenantId, userId, serverVersion: getPackageVersion() ?? undefined, ...(toolDisplay.length > 0 ? { toolDisplay } : {}) });
        return;
      case "history": {
        const opts = makeWireOpts(ctx);
        // Caller can pin to a specific session (e.g. a channel
        // session in the sidebar). Default keeps the legacy
        // "all this user's main-session messages" behaviour.
        const page = parsed.sessionId
          ? listMessagesForSessionPage(ctx, parsed.sessionId, {
              limit: parsed.limit,
            })
          : listMessagesForUserPage(ctx, userId, {
              limit: parsed.limit,
            });
        sendDirect({
          type: "history",
          activeSessionId: parsed.sessionId ?? ensureActiveSession(ctx, userId).id,
          messages: page.messages.map((m) => toWire(m, opts)),
          hasMore: page.hasMore,
          turnsBefore: page.turnsBefore,
        });
        return;
      }
      case "history_more": {
        const opts = makeWireOpts(ctx);
        const page = parsed.sessionId
          ? listMessagesForSessionPage(ctx, parsed.sessionId, {
              limit: parsed.limit,
              before: parsed.before,
            })
          : listMessagesForUserPage(ctx, userId, {
              limit: parsed.limit,
              before: parsed.before,
            });
        sendDirect({
          type: "history_page",
          messages: page.messages.map((m) => toWire(m, opts)),
          hasMore: page.hasMore,
          before: parsed.before,
        });
        return;
      }
      case "history_around": {
        const opts = makeWireOpts(ctx);
        const contextSize = Math.min(parsed.context ?? 30, 100);
        const result = getMessagesAroundId(ctx, userId, parsed.messageId, contextSize);
        if (!result) {
          // Message not found — send empty
          sendDirect({ type: "history_around", messageId: parsed.messageId, messages: [], hasMoreBefore: false, hasMoreAfter: false });
          return;
        }
        sendDirect({
          type: "history_around",
          messageId: parsed.messageId,
          messages: result.messages.map((m) => toWire(m, opts)),
          hasMoreBefore: result.hasMoreBefore,
          hasMoreAfter: result.hasMoreAfter,
        });
        return;
      }
      case "history_more_after": {
        const opts = makeWireOpts(ctx);
        const page = listMessagesForUserPageAfter(ctx, userId, {
          limit: parsed.limit,
          after: parsed.after,
        });
        sendDirect({
          type: "history_page_after",
          messages: page.messages.map((m) => toWire(m, opts)),
          hasMore: page.hasMore,
          after: parsed.after,
        });
        return;
      }
      case "session_chain": {
        const chain = getSessionChain(ctx, userId);
        sendDirect({ type: "session_chain", sessions: chain });
        return;
      }
      case "recompact": {
        const rp = parsed as { targetSessionId: string; modelId?: string };
        if (!aborter) aborter = new AbortController();
        runRecompactTarget({
          ctx,
          userId,
          targetSessionId: rp.targetSessionId,
          send,
          modelId: rp.modelId,
          signal: aborter.signal,
        }).catch((err) => {
          log.error(`/recompact FAILED`, err?.stack ?? err);
          send({
            type: "stream_error",
            reason: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      case "search": {
        const q = (parsed.query ?? "").trim();
        if (!q) {
          sendDirect({ type: "search_result", query: "", hits: [] });
          return;
        }
        // sessionId narrows the search to one conversation chain. The admin
        // viewer reads a single user's transcript and expects search to mean
        // "this conversation", including the compacted sessions it descends
        // from — not every session the tenant holds.
        const hits = searchMessages(ctx, userId, q, {
          limit: parsed.limit,
          ...(typeof parsed.sessionId === "string" && parsed.sessionId
            ? { sessionId: parsed.sessionId }
            : {}),
        });
        sendDirect({
          type: "search_result",
          query: q,
          ...(typeof parsed.sessionId === "string" && parsed.sessionId
            ? { sessionId: parsed.sessionId }
            : {}),
          hits: hits.map((h) => ({
            id: h.id,
            sessionId: h.sessionId,
            role: h.role,
            snippet: h.snippet,
            createdAt: h.createdAt,
          })),
        });
        return;
      }
      case "follow_up": {
        // Message while the agent is mid-turn → queue by default.
        // The queue drains automatically when the current turn ends.
        // The user can force-send via queue_send_now if they want
        // to interrupt the current turn (old follow_up behavior).
        {
          const fu = parsed as unknown as {
            content?: string;
            attachments?: unknown[];
            displayText?: unknown;
          };
          enqueueMessage(
            parsed.content,
            fu.attachments,
            typeof fu.displayText === "string" ? fu.displayText : undefined,
          );
        }
        return;
      }
      case "queue_remove": {
        const idx = pendingQueue.findIndex(e => e.id === (parsed as { queueId: string }).queueId);
        if (idx >= 0) {
          const removed = pendingQueue.splice(idx, 1)[0];
          log.info(`queue_remove id=${removed.id} remaining=${pendingQueue.length}`);
          broadcastQueue(ctx.tenantId, userId);
        }
        return;
      }
      case "queue_edit": {
        const editParsed = parsed as { queueId: string; content: string };
        const editIdx = pendingQueue.findIndex(e => e.id === editParsed.queueId);
        if (editIdx >= 0 && editParsed.content?.trim()) {
          pendingQueue[editIdx].content = editParsed.content.trim();
          log.info(`queue_edit id=${editParsed.queueId}`);
          broadcastQueue(ctx.tenantId, userId);
        }
        return;
      }
      case "queue_reorder": {
        const ids = (parsed as { order: string[] }).order;
        if (!Array.isArray(ids)) return;
        // Rebuild queue in the requested order, dropping any unknown ids.
        const byId = new Map(pendingQueue.map(e => [e.id, e]));
        const reordered: QueueEntry[] = [];
        for (const id of ids) {
          const e = byId.get(id);
          if (e) { reordered.push(e); byId.delete(id); }
        }
        // Append any entries not in the order list (shouldn't happen, but safe).
        for (const e of byId.values()) reordered.push(e);
        pendingQueue.length = 0;
        pendingQueue.push(...reordered);
        log.info(`queue_reorder new_order=[${ids.join(',')}]`);
        broadcastQueue(ctx.tenantId, userId);
        return;
      }
      case "queue_send_now": {
        // Force-send a queued message as an immediate follow_up,
        // aborting the current turn.
        const qid = (parsed as { queueId: string }).queueId;
        const qIdx = pendingQueue.findIndex(e => e.id === qid);
        if (qIdx < 0) return;
        const entry = pendingQueue.splice(qIdx, 1)[0];
        broadcastQueue(ctx.tenantId, userId);
        log.info(`queue_send_now id=${entry.id} — aborting current turn`);
        sendDirect({ type: "follow_up_ack", status: "upgraded" });
        if (aborter) aborter.abort();
        const prevRun = currentRunPromise;
        aborter = new AbortController();
        const fuSignal = aborter.signal;
        trackRun((async () => {
          if (prevRun) {
            try { await prevRun; } catch { /* aborted turn — ignore */ }
          }
          await runPrompt({
            ctx,
            userId,
            session: ensureActiveSession(ctx, userId),
            content: buildQueuePromptContent(entry),
            send,
            signal: fuSignal,
            pluginRegistry,
            homeDir,
            ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
          });
        })()).catch((err) => {
          log.error(`runPrompt (queue_send_now) FAILED`, err?.stack ?? err);
        });
        return;
      }
      case "prompt": {
        log.info(`prompt received: modelId=${parsed.modelId ?? '(none)'} content=${String(parsed.content).slice(0,50)}`);
        if (aborter) {
          log.warn(`abort:new_prompt (previous turn superseded by new user message)`);
          aborter.abort();
        }
        aborter = new AbortController();
        // Clear user_stopped_at flag — new user message means the
        // session is intentionally active again, so recovery is
        // safe if this turn gets interrupted by a crash.
        try {
          const activeSession = ensureActiveSession(ctx, userId);
          ctx.db.prepare(
            `DELETE FROM session_values WHERE session_id = ? AND namespace = 'recovery' AND key = 'user_stopped_at'`,
          ).run(activeSession.id);
        } catch { /* no active session yet */ }
        // Slash-command: `/compact` runs an immediate compaction
        // pass without sending a fresh user prompt. Recognised when
        // the typed body is exactly the marker plus optional
        // whitespace and (for parity with the legacy CLI) `!`.
        const trimmed = parsed.content.trim();
        if (trimmed === "/compact" || trimmed === "/compact!") {
          runManualCompact({
            ctx,
            userId,
            send,
            modelId: parsed.modelId,
            signal: aborter.signal,
          }).catch((err) => {
            log.error(`runPrompt FAILED`, err?.stack ?? err);
            send({
              type: "stream_error",
              reason: err instanceof Error ? err.message : String(err),
            });
          });
          return;
        }
        if (trimmed === "/recompact") {
          runRecompact({
            ctx,
            userId,
            send,
            modelId: parsed.modelId,
            signal: aborter.signal,
          }).catch((err) => {
            log.error(`/recompact FAILED`, err?.stack ?? err);
            send({
              type: "stream_error",
              reason: err instanceof Error ? err.message : String(err),
            });
          });
          return;
        }
        // Resolve an explicit session when the client provides sessionId
        // (e.g. shell plugins with their own dedicated session).
        const explicitSession = parsed.sessionId
          ? findSessionById(ctx, userId, parsed.sessionId)
          : undefined;
        const prevRunP = currentRunPromise;
        const promptSignal = aborter.signal;
        trackRun((async () => {
          if (prevRunP) {
            try { await prevRunP; } catch { /* previous turn settled */ }
          }
          log.info(`[handler] prompt received: attachments=${JSON.stringify(parsed.attachments?.map(a => ({path: a.path, mime: a.mimeType})) ?? 'none')}`);
          await runPrompt({
            ctx,
            userId,
            send,
            content: parsed.content,
            ...(typeof parsed.displayText === "string"
              ? { displayText: parsed.displayText }
              : {}),
            modelId: parsed.modelId,
            attachments: parsed.attachments,
            signal: promptSignal,
            pluginRegistry,
            homeDir,
            session: explicitSession,
            voiceMode: parsed.voiceMode === true,
            taskMode: parsed.taskMode === true,
          });
        })()).catch((err) => {
          log.error(`runPrompt(explicit) FAILED`, err?.stack ?? err);
          send({
            type: "stream_error",
            reason: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      case "retry": {
        // Resume the last turn of the current session in place (no new
        // user message). The client's auto-retry loop uses this so a
        // failed / interrupted run doesn't spawn duplicate prompts.
        if (aborter) {
          log.warn(`abort:retry (previous turn superseded by client retry)`);
          aborter.abort();
        }
        aborter = new AbortController();
        const prevRunR = currentRunPromise;
        const retrySignal = aborter.signal;
        trackRun((async () => {
          if (prevRunR) {
            try { await prevRunR; } catch { /* previous turn settled */ }
          }
          await runPrompt({
            ctx,
            userId,
            send,
            content: "",
            retryLastTurn: true,
            modelId: parsed.modelId,
            signal: retrySignal,
            pluginRegistry,
            homeDir,
          });
        })()).catch((err) => {
          log.error(`runPrompt(retry) FAILED`, err?.stack ?? err);
          send({
            type: "stream_error",
            reason: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      case "abort": {
        const hadAborter = aborter != null;
        abortEpoch++;
        aborter?.abort();
        aborter = null;
        // Also abort any idle-runner (inbox-triggered) turn for
        // the user's active session, e.g. recovery turns.
        let sessionId = "?";
        let sessionAborted = false;
        let harnessActive = false;
        try {
          const activeSession = ensureActiveSession(ctx, userId);
          sessionId = activeSession.id;
          harnessActive = !!getActiveHarness(activeSession.id);
          sessionAborted = abortSession(activeSession.id);
          // Mark session as user-stopped so recovery doesn't resume it
          ctx.db.prepare(
            `INSERT OR REPLACE INTO session_values (session_id, namespace, key, value, seq)
             VALUES (?, 'recovery', 'user_stopped_at', ?, 0)`,
          ).run(activeSession.id, String(Date.now()));
        } catch { /* no active session */ }
        log.warn(
          `abort:user_stop hadAborter=${hadAborter} sessionAborted=${sessionAborted} ` +
          `harnessActive=${harnessActive} session=${sessionId}`,
        );
        return;
      }
      case "interaction_response": {
        const { id, value } = parsed as { id?: string; value?: string | string[] };
        if (typeof id === "string" && value !== undefined) {
          import("./pending-interactions.js").then(({ resolveInteraction }) => {
            const resolved = resolveInteraction(id, value);
            if (!resolved) {
              log.warn(`interaction_response for unknown id=${id}`);
            }
          });
        }
        return;
      }
      case "edit_resend": {
        // Edit & resend: truncate history from the given message onward,
        // then run a new turn with the (optionally edited) text.
        const { messageId, text, modelId: editModelId } = parsed as { messageId?: string; text?: string; modelId?: string };
        if (!messageId) return;

        // Guard: reject edits targeting messages in compacted (archived)
        // sessions. The UI shows compacted session messages via fork-chain
        // history traversal, but they belong to a sealed session that
        // can't be modified. Without this check, truncateAfterMessage
        // finds nothing (wrong session_id), then runPrompt duplicates
        // the message in the active session.
        const editMsgRow = ctx.db
          .prepare<[string], { session_id: string } | undefined>(
            `SELECT session_id FROM messages WHERE id = ?`,
          )
          .get(messageId);
        if (editMsgRow) {
          const msgSessionRow = ctx.db
            .prepare<[string], { status: string } | undefined>(
              `SELECT status FROM sessions WHERE id = ?`,
            )
            .get(editMsgRow.session_id);
          if (msgSessionRow && msgSessionRow.status !== "active") {
            send({
              type: "stream_error",
              reason: "Cannot edit messages from a compacted session. This message belongs to an earlier conversation that has been archived.",
            });
            return;
          }
        }

        // Abort any in-flight turn.
        if (aborter) {
          aborter.abort();
        }
        aborter = new AbortController();
        const editSignal = aborter.signal;
        // Wait for the old turn to fully settle before truncating.
        // This prevents a race where the old turn's stream_end arrives
        // at the client AFTER history_truncated, re-appending the old
        // assistant message that was just removed.
        const prevRunE = currentRunPromise;
        trackRun((async () => {
          if (prevRunE) {
            try { await prevRunE; } catch { /* previous turn settled */ }
          }
          // Truncate messages from the anchor onward.
          const session = ensureActiveSession(ctx, userId);
          const removed = truncateAfterMessage(ctx, session.id, messageId);
          log.info(
            `[handler] edit_resend: truncated ${removed} message(s) after ${messageId} in session ${session.id}`,
          );
          // Notify the client to reload history.
          send({ type: "history_truncated", messageId, removed });
          // If text is provided, run a new turn with it. If not, just
          // truncate (the user can type a new message manually).
          if (text !== undefined && text.trim() !== "") {
            await runPrompt({
              ctx,
              userId,
              send,
              content: text,
              modelId: editModelId,
              signal: editSignal,
              pluginRegistry,
              homeDir,
            });
          }
        })()).catch((err) => {
          log.error(`runPrompt(edit_resend) FAILED`, err?.stack ?? err);
          send({
            type: "stream_error",
            reason: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }
      // ── Moss-Live realtime voice tunnel ──
      case "moss_live_start": {
        if (mossLiveTunnel) {
          mossLiveTunnel.stop();
          mossLiveTunnel = null;
        }
        const mlConfig = ctx.config.mossLive ?? {};
        const effectiveApiKey = resolveMossLiveApiKey({ tenant: ctx, userId });
        if (!effectiveApiKey) {
          sendDirect({
            type: "moss_live_event",
            event: { action: "error", data: { code: "no_api_key", message: "Moss-Live API key not configured. Go to Settings → 实时语音 to add your key." } },
          } as any);
          return;
        }
        // Override apiKey with the resolved effective key
        const effectiveConfig = { ...mlConfig, apiKey: effectiveApiKey };
        // Get recent chat history for voice session context
        const recentMsgs = listMessagesForUserPage(ctx, userId, { limit: 20 })
          .messages
          .filter((m: ChatMessage) => m.role === "user" || m.role === "assistant")
          .map((m: ChatMessage) => ({ role: m.role, content: m.content }));

        // Build capability summary from ALL sources:
        // 1. Plugin-contributed tools (from manifest contributes.tools)
        // 2. MCP toolsets (from toolsetsForTenant)
        // 3. Host built-in capabilities (always available)
        let capabilitySummary = "";
        if (pluginRegistry) {
          const lines: string[] = [];

          // Plugin tools (files, messenger, datasource, web-search, etc.)
          const pluginToolMap = new Map<string, string[]>();
          for (const entry of pluginRegistry.listForTenant(ctx.tenantId)) {
            if (entry.state !== "active") continue;
            const tools = entry.manifest.contributes?.tools ?? [];
            if (tools.length === 0) continue;
            const toolExports = entry.exports?.tools ?? {};
            const names: string[] = [];
            for (const t of tools) {
              const tool = toolExports[t.module];
              if (tool?.schema?.name) names.push(tool.schema.name);
            }
            if (names.length > 0) {
              pluginToolMap.set(entry.manifest.id, names);
              lines.push(`- ${entry.manifest.id}: ${names.join(", ")}`);
            }
          }

          // MCP toolsets (Local Bridge, user-configured MCP servers)
          const toolsets = pluginRegistry.toolsetsForTenant(ctx.tenantId);
          for (const ts of toolsets) {
            if (!ts.enabled || ts.toolCount === 0) continue;
            const toolNames = ts.snapshot?.tools?.map((t: any) => t.name).join(", ") || `(${ts.toolCount} tools)`;
            lines.push(`- ${ts.displayName}: ${toolNames}`);
          }

          // Host built-in capabilities (always present)
          lines.push(`- 内置: compact_context, ask_user, switch_panel, generate_image(可选)`);

          // Worker agents (background task executors)
          try {
            const workers = loadWorkerAgents(ctx.tenantId, ctx.home);
            const workerLines: string[] = [];
            for (const w of workers) {
              if (w.spec.enabled === false) continue;
              const name = w.spec.displayName || w.slug;
              const desc = w.spec.description ? `: ${w.spec.description}` : "";
              workerLines.push(`- ${name}${desc}`);
            }
            if (workerLines.length > 0) {
              capabilitySummary = `\n\n# 天枢Agent当前可用工具\n${lines.join("\n")}\n\n# 天枢后台Worker(可派发任务的专业Agent)\n${workerLines.join("\n")}`;
            } else {
              capabilitySummary = `\n\n# 天枢Agent当前可用工具\n${lines.join("\n")}`;
            }
          } catch {
            capabilitySummary = `\n\n# 天枢Agent当前可用工具\n${lines.join("\n")}`;
          }
        }

        mossLiveTunnel = createMossLiveTunnel(
          effectiveConfig,
          (msg) => {
            if (socket.readyState === 1) socket.send(JSON.stringify(msg));
          },
          (buf) => {
            if (socket.readyState === 1) socket.send(buf);
          },
          // Delegation handler: run tianshu agent, report result back to Moss-Live
          async (task, callbacks) => {
            log.info(`[moss-live] delegation start: objective=${task.objective?.slice(0, 80)}`);
            callbacks.reportProgress("正在处理...");

            const aborter = new AbortController();
            let agentReply = "";
            const delegationSend = (msg: ServerMsg) => {
              if (msg.type === "stream_delta" && typeof (msg as any).delta === "string") {
                agentReply += (msg as any).delta;
              }
              if (socket.readyState === 1) socket.send(JSON.stringify(msg));
            };

            log.info(`[moss-live] calling runPrompt for delegation`);
            await runPrompt({
              ctx,
              userId,
              send: delegationSend,
              content: `[语音助手委派任务] ${task.objective}`,
              signal: aborter.signal,
              pluginRegistry: pluginRegistry ?? undefined,
              homeDir: ctx.workspaceDir,
            });

            const result = agentReply.trim() || "任务已完成";
            log.info(`[moss-live] runPrompt done, reply length=${result.length}`);
            callbacks.reportResult(result);
          },
          recentMsgs,
          capabilitySummary,
        );
        return;
      }
      case "moss_live_stop": {
        mossLiveTunnel?.stop();
        mossLiveTunnel = null;
        return;
      }
      case "moss_live_event": {
        const ev = (parsed as { event: Record<string, unknown> }).event;
        mossLiveTunnel?.handleEvent(ev);
        return;
      }
      case "moss_live_audio": {
        const audio = (parsed as { audio: string }).audio;
        if (!mossLiveAudioLogged) {
          log.info(`[moss-live] first client audio: base64 length=${audio?.length}, tunnel=${!!mossLiveTunnel}`);
          mossLiveAudioLogged = true;
        }
        mossLiveTunnel?.handleAudio(audio);
        return;
      }
      default: {
        // Not a core message type. Offer it to plugin WS handlers
        // (declared via manifest `contributes.wsMessages[]`). Used by
        // e.g. the board plugin's `board_act_response`: the panel
        // replies to a server-initiated board_act op here.
        const unknownType = (parsed as { type?: unknown }).type;
        if (typeof unknownType !== "string" || !pluginRegistry) return;
        const match = pluginRegistry.resolveWsHandler(
          ctx.tenantId,
          unknownType,
        );
        if (!match || !match.entry.ctx) return;
        Promise.resolve(
          match.handler(
            parsed as { type: string } & Record<string, unknown>,
            socket,
            match.entry.ctx,
          ),
        ).catch((err) => {
          log.warn(
            `[chat] plugin ws handler for "${unknownType}" threw: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
        return;
      }
    }
  });

  socket.on("close", () => {
    // Do NOT abort the in-flight turn on socket close. The agent
    // may be mid-tool-call (writing files, querying DB) and aborting
    // would lose progress. Let the turn finish naturally — results
    // are persisted to the session and visible when the user
    // reconnects. The `send` function below is already guarded
    // against closed sockets (ws.readyState check).
    //
    // Only null out the aborter so the NEXT prompt from a new
    // socket gets a fresh controller.
    aborter = null;
    // Clean up Moss-Live tunnel if active
    mossLiveTunnel?.stop();
    mossLiveTunnel = null;
    unregisterUserChannel();


    // Notify plugins that this socket is gone. The reverse-mcp plugin
    // needs this to remove the bridge's registered tools immediately
    // (instead of waiting for a failed send to lazily prune).
    if (pluginRegistry) {
      const unregHandler = pluginRegistry.resolveWsHandler(
        ctx.tenantId,
        "reverse_mcp_unregister",
      );
      if (unregHandler) {
        Promise.resolve(
          unregHandler.handler(
            { type: "reverse_mcp_unregister", _socketClose: true },
            socket,
            unregHandler.entry.ctx!,
          ),
        ).catch(() => {/* best-effort */});
      }
    }
  });
}

interface RunPromptArgs {
  ctx: TenantContext;
  userId: string;
  send: (msg: ServerMsg) => void;
  content: string;
  /**
   * What the user typed, without the scaffolding that rides along in
   * `content` (pinned-context blocks, <send-to> instructions). Used for
   * the persisted bubble and any user-facing echo; the model still sees
   * the full `content`. Defaults to `content`.
   */
  displayText?: string;
  modelId?: string;
  attachments?: WireAttachment[];
  signal: AbortSignal;
  pluginRegistry?: import("../core/plugins/registry.js").PluginRegistry;
  homeDir?: string;
  /** Yu, 2026-09-19: client had voice mode on when it sent the
   *  prompt. When true, defaultSystemPrompt gets a per-turn hint to
   *  inject the voice-summary fragment. Text-mode turns leave the
   *  prompt unchanged. */
  voiceMode?: boolean;
  taskMode?: boolean;
  /**
   * Optional explicit session. When provided, runPrompt skips the
   *  `ensureActiveSession(userId)` lookup and uses this session
   *  directly. The channel router uses this so inbound platform
   *  messages land in a channel-scoped session instead of the
   *  user's webchat session. Caller is responsible for creating
   *  the row (see `channels/sessions.ts: ensureChannelSession`)
   *  before runPrompt picks it up.
   */
  session?: import("./messages.js").ChatSession;
  /**
   * Internal: set to true on the single recursive re-entry the
   * pre-prompt over-window fallback performs (fork+summarise then
   * retry the turn against the freshly-compacted session). Guards
   * against an infinite compact→retry loop if the forked session is
   * somehow still over the window. Not part of the public contract.
   */
  _afterCompactFallback?: boolean;
  /**
   * Resume the last turn of the session via `harness.continue()`
   * instead of `harness.prompt()`. No new user message is inserted;
   * `content` / `attachments` are ignored. Used by the client's
   * auto-retry loop after a failed / interrupted run so history keeps
   * a single user message. No-op (clean stream_end) if the session's
   * last message isn't a user/tool-result message.
   */
  retryLastTurn?: boolean;
  /** Skip session-inbox drain at prompt start. Used by message-queue
   *  backgroundDrain so inbox pending messages don't duplicate the
   *  queue-supplied content. */
  skipInboxDrain?: boolean;
}

export async function runPrompt(args: RunPromptArgs): Promise<void> {
  const { ctx, userId, send, content, modelId, attachments, signal, pluginRegistry, homeDir } = args;
  const retryLastTurn = args.retryLastTurn ?? false;
  const wireOpts = makeWireOpts(ctx);

  // Correlation ID — one per prompt turn, propagated to all child loggers.
  const cid = randomUUID().slice(0, 8);
  const turnLog = log.childWith({ cid, userId, tenantId: ctx.tenantId });
  const turnT0 = Date.now();
  const repo = new SqliteSessionRepo(ctx);

  // Caller-provided session wins; for the chat shell this stays
  // undefined and we fall back to the per-user active session.
  // The channel router uses this hook to feed inbound platform
  // messages into a channel-scoped session.
  let session = args.session ?? ensureActiveSession(ctx, userId);

  // Per-prompt tool-delta flush: if the host upgraded since this
  // session was opened and there are new builtin tools, drop a
  // synthetic system note into the session before we build the
  // model's history. See chat/flush-tool-delta.ts. Errors there
  // are best-effort — a failure here must never block the prompt.
  try {
    flushToolDeltaForSession({ ctx, session, pluginRegistry });
  } catch (err) {
    turnLog.warn(
      `[flush-tool-delta] unexpected throw: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  // Resolve the model up front — we need imageMaxBytes / context
  // window for both auto-compact and the LLM call below.
  const modelInfo = (modelId ? findModel(ctx.config, modelId) : undefined) ?? getDefaultModel(ctx.config);
  if (!modelInfo) {
    send({
      type: "stream_error",
      reason: "no models configured (set models in ~/.tianshu/config.json)",
    });
    return;
  }

  // Persist the resolved model on the session so background turns
  // (idle-runner inbox notifications) use the same model instead of
  // falling back to the tenant default. Only write when the caller
  // supplied an explicit modelId — background turns (idle-runner)
  // pass one too, so we don't overwrite with a stale default.
  if (modelId) {
    try {
      ctx.db
        .prepare("UPDATE sessions SET last_model_id = ? WHERE id = ?")
        .run(modelId, session.id);
    } catch { /* best-effort; never block prompt */ }
  }

  const piModel = buildModel(modelInfo);

  const apiKey = resolveApiKey(modelInfo);
  const userHome = ctx.userHomeDir(userId);

  // MCP toolsets (e.g. plugin-microsandbox's Playwright server)
  // expose a `tools/list` only after the upstream is reachable.
  // Plugin activation kicks off a fire-and-forget initial refresh,
  // but the upstream often isn't ready yet (sandbox still booting,
  // user-configured server still being saved). Without a per-turn
  // warmup the agent never sees these tools until someone hits
  // `/admin/mcp` to refresh by hand. Run the same opportunistic
  // refresh the admin route does, but with a tighter deadline so
  // we don't block a chat turn for too long when an upstream is
  // genuinely down.
  // ── Setup agent fast-path ─────────────────────────────────────
  // The maintenance tenant runs the setup assistant (shared with the CLI
  // wizard). No plugin tools, no skills, no plugin fragments — just
  // the setup toolset and the setup system prompt.
  const isSetupTenant = ctx.tenantId === SETUP_TENANT_ID;

  if (pluginRegistry && !isSetupTenant) {
    try {
      await pluginRegistry.refreshStaleToolsets(ctx.tenantId, 1500);
    } catch {
      // refreshStaleToolsets already swallows per-toolset errors;
      // a thrown one would mean the registry itself faulted, which
      // we don't want to surface as a chat failure either — the
      // agent will simply see whatever toolset state we already
      // had.
    }
  }

  // ── Decision model setup ────────────────────────────────────
  // Parse config once; reused for tool pre-filtering (Phase A) and
  // worker routing (Phase B) without re-reading the config block.
  // Decision model: plugin controls enabled/disabled, model config comes from global models catalog
  const decisionPluginEntry = pluginRegistry?.listForTenant(ctx.tenantId).find(e => e.manifest.id === "decision");
  const decisionPluginActive = decisionPluginEntry?.state === "active";
  const decisionPluginBlock = (ctx.config as any)?.plugins?.decision as Record<string, unknown> | undefined;
  const decisionPluginCfg = decisionPluginActive ? ((decisionPluginBlock?.config as Record<string, unknown>) ?? decisionPluginBlock) : undefined;
  // Resolve decision model from global models catalog (like imageGenModelId)
  const globalDecisionModel = resolveDecisionModel(ctx.config);
  // Fallback: legacy per-plugin config (endpoint/apiKey/model in plugin config)
  const decisionEndpoint = globalDecisionModel
    ? `${globalDecisionModel.baseUrl.replace(/\/+$/, "")}/v1/systemone`
    : (decisionPluginCfg?.endpoint as string) || "http://127.0.0.1:8710/v1/systemone";
  const decisionModelName = globalDecisionModel?.model
    ?? ((decisionPluginCfg?.model as string) || "clef-flash");
  const decisionApiKey = globalDecisionModel?.apiKey
    ?? ((decisionPluginCfg?.apiKey as string) || "");
  const decisionEnabled = !isSetupTenant && decisionPluginActive && (!!globalDecisionModel || !!decisionPluginCfg);
  turnLog.info(`[decision] enabled=${decisionEnabled} endpoint=${decisionEndpoint} model=${decisionModelName}`);

  /** Shared decision sidecar caller. Returns parsed JSON or null on failure. */
  const callDecision = decisionEnabled
    ? async (stateText: string, questions: Record<string, unknown>): Promise<Record<string, any> | null> => {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (decisionApiKey) headers["Authorization"] = `Bearer ${decisionApiKey}`;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const r = await fetch(decisionEndpoint, {
              method: "POST",
              headers,
              body: JSON.stringify({ model: decisionModelName, state: stateText, questions }),
              signal: AbortSignal.timeout(15000),
            });
            if (r.ok) return await r.json() as Record<string, any>;
            turnLog.info(`[decision] attempt ${attempt}/3 failed: HTTP ${r.status}`);
          } catch (err) {
            turnLog.info(`[decision] attempt ${attempt}/3 failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000));
        }
        return null;
      }
    : null;

  let pluginTools = isSetupTenant
    ? buildSetupAgentTools().map((t) => ({ pluginId: "maintenance" as string, tool: t as any }))
    : pluginRegistry?.toolsForTenant(ctx.tenantId, { userId, db: ctx.db }) ?? [];
  // Progressive-history recall tools. Injected as pseudo-plugin tools
  // under pluginId="_host" so they share the AgentToolContext wiring
  // (tenantId, sessionId, log). Paired with progressiveHistoryTransform
  // below: the transform stubs older tool_call args + tool_result bodies
  // in the model's context; these tools bring the full text back on
  // demand by reading straight from tianshu's messages table.
  // recall_* tools only read from the current tenant's DB (a session
  // never spans tenants). Reject any cross-tenant lookup up front
  // rather than opening some other pool the handler can't reach.
  if (!isSetupTenant) {
    const recallTools = buildRecallHostTools({
      openTenant: (tenantId) => {
        if (tenantId !== ctx.tenantId) {
          throw new Error(
            `recall_*: cross-tenant lookup not permitted (want=${tenantId} current=${ctx.tenantId})`,
          );
        }
        return { db: ctx.db, tenantId: ctx.tenantId };
      },
    });
    for (const t of recallTools) {
      pluginTools.push({ pluginId: "_host", tool: t });
    }
  }

  // ── Tool group pre-filtering with decision model ────────────
  // Use Clef to predict which plugin tool groups are relevant to
  // this message, then filter pluginTools to those groups. Reduces
  // schema tokens sent to the LLM (~82 tools × ~200 tok/tool).
  // Two-phase: Phase 1 picks count, Phase 2 picks which groups.
  // Load main agent config early — needed for Clef context building
  const mainConfig = loadMainAgentConfig(ctx.tenantId, homeDir);

  // Infrastructure plugins (internal plumbing) + basic plugins that
  // the agent needs on virtually every turn. Only specialised groups
  // go through Clef filtering — keeps criteria small and fast.
  const ALWAYS_ON_PLUGINS = new Set([
    "core", "_host", "maintenance",  // infra
    "files",                          // read/write workspace files
    "workboard",                      // task delegation / worker management
    "reverse-mcp",                    // bridge access to connected desktop (exec, read_file, etc.)
  ]);
  let decisionRouteHint = "";
  const routingDenyTools = new Set<string>();
  let decisionRouteMeta: { count: number; workers: { slug: string; confidence: number }[]; phase1Ms: number; phase2Ms: number } | null = null;
  let decisionToolsMeta: {
    groups: Array<{ id: string; confidence: number }>;
    phase1Ms: number;
    phase2Ms: number;
    needsWiki?: boolean;
    historyDepth?: number;
  } | null = null;
  /** Clef-selected history depth (user turns to keep). null = no filtering. */
  let historyDepthTurns: number | null = null;
  /** Clef recommends checking wiki before planning. */
  let needsWikiContext = false;

  if (callDecision && !retryLastTurn) {
    try {
      // ── Build a lightweight conversation summary for Clef ──────
      // Pull the most recent 50 user turns + last assistant reply
      // per turn. Used as Clef state so it can judge history depth.
      interface _HistRow { role: string; content: string; created_at: number }
      const histRows = ctx.db
        .prepare<[string], _HistRow>(
          `SELECT role, content, created_at FROM messages
           WHERE session_id = ? AND role IN ('user','assistant')
             AND entry_type = 'message'
           ORDER BY created_at ASC`,
        )
        .all(session.id);
      let historyStateText = "";
      {
        const lines: string[] = [];
        let uTurn = 0;
        let lastAssistant = "";
        for (const row of histRows) {
          try {
            const obj = JSON.parse(row.content);
            let text = "";
            const c = obj?.content;
            if (Array.isArray(c)) {
              for (const p of c) {
                if (p?.type === "text" && typeof p.text === "string") { text = p.text; break; }
              }
            } else if (typeof c === "string") {
              text = c;
            }
            if (!text || text.startsWith("<!--") || text.startsWith("<system") || text.startsWith("[system")) continue;
            if (row.role === "user") {
              if (lastAssistant) { lines.push(`[A] ${lastAssistant.slice(0, 200)}`); lastAssistant = ""; }
              uTurn++;
              lines.push(`[U${uTurn}] ${text.slice(0, 200)}`);
            } else {
              lastAssistant = text;
            }
          } catch { /* skip malformed rows */ }
        }
        if (lastAssistant) lines.push(`[A] ${lastAssistant.slice(0, 200)}`);
        // Keep only the most recent 50 user turns worth of lines
        let kept = 0;
        let cutIdx = lines.length;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i]!.startsWith("[U")) { kept++; if (kept >= 50) { cutIdx = i; break; } }
        }
        historyStateText = lines.slice(cutIdx).join("\n");
        turnLog.info(`[decision:history] built state: ${uTurn} user turns, ${historyStateText.length} chars`);
      }

      // Load workers early for the routing decision
      const allWorkers = loadWorkerAgents(ctx.tenantId, ctx.home);
      const enabledWorkers = allWorkers.filter(w => w.spec.enabled !== false && w.errors.length === 0);
      turnLog.info(`[decision] workers: ${enabledWorkers.length} enabled of ${allWorkers.length} total`);



      // Read decisionInstruction from plugin manifests — no hardcoded descriptions
      const pluginDescriptions: Record<string, string> = {};
      if (pluginRegistry) {
        const entries = pluginRegistry.listForTenant(ctx.tenantId);
        for (const e of entries) {
          const di = (e.manifest as unknown as Record<string, unknown>).decisionInstruction;
          if (typeof di === "string" && di) {
            pluginDescriptions[e.manifest.id] = di;
          } else if (e.manifest.displayName) {
            pluginDescriptions[e.manifest.id] = e.manifest.displayName;
          }
        }
      }

      // Collect plugin IDs that actually contribute tools (exclude always-on)
      const pluginIdsWithTools = [...new Set(
        pluginTools.map(t => t.pluginId).filter(id => !ALWAYS_ON_PLUGINS.has(id))
      )];
      turnLog.info(`[decision:debug] pluginIdsWithTools=[${pluginIdsWithTools.join(",")}] total_pluginTools=${pluginTools.length}`);

      if (pluginIdsWithTools.length > 0) {
        const toolGroupCriteria: Record<string, string> = {
          none: "不需要任何插件工具 — 闲聊、简单问答、基于已有上下文回答",
        };
        for (const id of pluginIdsWithTools) {
          toolGroupCriteria[id] = pluginDescriptions[id] ?? id;
        }

        const maxGroups = Math.min(pluginIdsWithTools.length, 5);

        // Phase 1: tool_count + history_depth in ONE Clef call.
        // State includes conversation history so Clef can judge
        // whether the current message continues a prior topic.
        // Cascaded state: system context → conversation history → current message
        const phase1State = historyStateText
          ? `${historyStateText}\n\n当前消息：${content.slice(0, 2000)}`
          : content.slice(0, 2000);

        const countCriteria: Record<string, string> = {
          "0": "不需要工具",
        };
        for (let i = 1; i <= maxGroups; i++) {
          countCriteria[String(i)] = `需要${i}组`;
        }

        const depthCriteria: Record<string, string> = {
          "5": "新话题或简单问题，只需最近几轮",
          "10": "需要一些近期上下文",
          "20": "继续之前的任务，需要较多上下文",
          "30": "需要大量历史上下文",
          "50": "需要全部历史（引用很早的对话内容）",
        };

        // Conditionally add needs_wiki question when wiki plugin is active
        const hasWikiPlugin = pluginIdsWithTools.includes("wiki") || ALWAYS_ON_PLUGINS.has("wiki");
        const phase1Questions: Record<string, unknown> = {
          tool_count: {
            type: "choice",
            instructions: `用户发了一条消息，需要几组工具？可用：${pluginIdsWithTools.map(id => `${id}(${pluginDescriptions[id] ?? id})`).join("、")}。0=不需要工具`,
            criteria: countCriteria,
          },
          history_depth: {
            type: "choice",
            instructions: "根据对话历史和当前用户消息，判断处理当前消息需要保留多少轮历史上下文。延续之前讨论需要更多历史；新话题或简单问答只需最近几轮。",
            criteria: depthCriteria,
          },
        };
        if (hasWikiPlugin) {
          phase1Questions.needs_wiki = {
            type: "choice",
            instructions: "判断处理这条请求是否需要先查阅项目的历史记录和知识库。",
            criteria: {
              yes: "需要先了解背景 — 请求提到了之前做过的事、历史修改、过去的讨论/决策/方案，或需要回顾项目经验再行动",
              no: "不需要历史背景 — 新任务、简单问答、闲聊、完全与过去的工作无关",
            },
          };
        }
        // Add routing question when workers are available
        if (enabledWorkers.length > 0) {
          phase1Questions.use_worker = {
            type: "choice",
            instructions: "判断这条请求是否应该交给后台 worker 执行。worker 适合明确的一次性任务（调研报告、写代码、生成文档、抓取数据）。不适合的情况：闲聊、简单问答、探索性问题（帮我看看/分析一下/了解某个逻辑）、需要跟用户来回讨论的任务——worker 在后台运行无法与用户实时对话。",
            criteria: {
              yes: "交给 worker — 明确的一次性任务，不需要跟用户反复确认",
              no: "自己处理 — 简单问答、探索性讨论、需要交互、或不确定是否需要 worker",
            },
          };
        }
        const phase1 = await callDecision(phase1State, phase1Questions);
        if (!phase1) {
          turnLog.info(`[decision:phase1] sidecar unavailable, skipping all filtering`);
        }

        // Extract routing decision
        const useWorkerAnswer = phase1?.answers?.use_worker as { choice: string; confidence: number } | undefined;
        const shouldRoute = enabledWorkers.length > 0 && useWorkerAnswer?.choice === "yes";

        const countAnswer = phase1?.answers?.tool_count as { choice: string; confidence: number } | undefined;
        // If confidence is too low, don't trust the tool_count decision — keep all tools
        const TOOL_COUNT_CONFIDENCE_THRESHOLD = 0.6;
        const countConfident = (countAnswer?.confidence ?? 0) >= TOOL_COUNT_CONFIDENCE_THRESHOLD;
        const neededCount = (phase1 && countConfident) ? parseInt(countAnswer?.choice ?? "0", 10) : -1; // -1 = skip filtering
        const depthAnswer = phase1?.answers?.history_depth as { choice: string; confidence: number } | undefined;
        if (phase1) historyDepthTurns = parseInt(depthAnswer?.choice ?? "50", 10) || 50;
        // Wiki context hint — injected into system prompt if Clef recommends it
        const wikiAnswer = phase1?.answers?.needs_wiki as { choice: string; confidence: number } | undefined;
        if (phase1) needsWikiContext = hasWikiPlugin && wikiAnswer?.choice === "yes";
        if (phase1 && !countConfident) {
          turnLog.info(`[decision:phase1] tool_count confidence ${(countAnswer?.confidence ?? 0).toFixed(3)} < ${TOOL_COUNT_CONFIDENCE_THRESHOLD}, skipping tool filtering`);
        }
        if (phase1) {
          turnLog.info(
            `[decision:phase1]` +
            (enabledWorkers.length > 0 ? ` route=${shouldRoute ? "worker" : "self"}(${useWorkerAnswer?.confidence?.toFixed(3) ?? "?"})` : "") +
            ` tools=${neededCount}(${countAnswer?.confidence?.toFixed(3) ?? "?"})${!countConfident ? "[skip]" : ""} ` +
            `history=${historyDepthTurns}(${depthAnswer?.confidence?.toFixed(3) ?? "?"})` +
            (hasWikiPlugin ? ` wiki=${wikiAnswer?.choice ?? "?"}(${wikiAnswer?.confidence?.toFixed(3) ?? "?"})` : "") +
            ` ms=${phase1._latencyMs ?? "?"}`,
          );
        }

        // ── Branch: routing=yes → worker selection; routing=no → tool filtering ──
        if (shouldRoute) {
          // Worker routing: Phase 2 picks count + which workers
          const workerCriteria: Record<string, string> = {};
          for (const w of enabledWorkers) {
            workerCriteria[w.slug] = w.spec.description || w.spec.displayName || w.slug;
          }
          const maxWorkers = Math.min(enabledWorkers.length, 5);
          const workerCountCriteria: Record<string, string> = {};
          for (let i = 1; i <= maxWorkers; i++) {
            workerCountCriteria[String(i)] = `需要 ${i} 个 worker`;
          }
          const routePhase2 = await callDecision(phase1State, {
            worker_count: {
              type: "choice",
              instructions: `这个任务需要几个 worker？可用：${enabledWorkers.map(w => w.slug).join("、")}。大多数任务只需 1 个。`,
              criteria: workerCountCriteria,
            },
            route: {
              type: "choice",
              instructions: "根据请求内容选择最合适的 worker。",
              criteria: workerCriteria,
            },
          });
          const wcAnswer = routePhase2?.answers?.worker_count as { choice: string; confidence: number } | undefined;
          const workerCount = Math.max(1, parseInt(wcAnswer?.choice ?? "1", 10));
          const routeAnswer = routePhase2?.answers?.route as { choice: string; confidence: number; probabilities?: Record<string, number> } | undefined;
          if (routeAnswer) {
            const probs = routeAnswer.probabilities ?? {};
            const ranked = Object.entries(probs)
              .sort(([, a], [, b]) => b - a)
              .slice(0, workerCount)
              .map(([slug, prob]) => ({ slug, confidence: prob }));
            if (ranked.length === 0) ranked.push({ slug: routeAnswer.choice, confidence: routeAnswer.confidence });

            if (ranked.length === 1) {
              decisionRouteHint = [
                `\n\n[Decision Model Routing — 执行指令]`,
                `决策模型已判定：将此请求交给 worker「${ranked[0].slug}」执行。`,
                ``,
                `用户的原始请求在下方。你的职责是协调，不是自己做。按以下流程操作：`,
                ``,
                `1. **判断请求是否清晰**`,
                `   - 如果用户的意图、范围、交付物都足够明确 → 直接进入步骤 2，不需要确认`,
                `   - 如果有关键信息缺失（比如时间范围、具体对象、格式要求不明确） → 用一两个精准问题引导用户补充，拿到答案后再进入步骤 2`,
                ``,
                `2. **创建任务**`,
                `   - 用 task_create 将请求派给「${ranked[0].slug}」`,
                `   - objective 要包含完整上下文：用户要什么、范围、格式要求、相关背景`,
                `   - 不要自己执行任务内容（不要自己搜索、查数据、写文档）`,
                ``,
                `3. **等待并交付**`,
                `   - worker 完成后，审查交付质量`,
                `   - 如果交付完整 → 整理后呈现给用户`,
                `   - 如果交付有明显缺漏 → 用 task_create 追加补充任务，或简要说明不足之处`,
                ``,
                `禁止：跳过 task_create 自己直接回答用户的请求。`,
              ].join("\n");
            } else {
              const wl = ranked.map(w => `「${w.slug}」`).join("、");
              decisionRouteHint = [
                `\n\n[Decision Model Routing — 执行指令]`,
                `决策模型已判定：将此请求分派给 ${ranked.length} 个 worker：${wl}。`,
                ``,
                `用户的原始请求在下方。你的职责是协调，不是自己做。按以下流程操作：`,
                ``,
                `1. **判断请求是否清晰**`,
                `   - 清晰 → 直接进入步骤 2`,
                `   - 有关键信息缺失 → 精准提问补充后再继续`,
                ``,
                `2. **拆分并创建任务**`,
                `   - 根据请求内容合理拆分子任务，分别用 task_create 派给对应 worker`,
                `   - 每个 task 的 objective 要包含完整上下文和明确交付要求`,
                `   - 不要自己执行任务内容`,
                ``,
                `3. **等待并整合交付**`,
                `   - 所有 worker 完成后，整合结果呈现给用户`,
                `   - 交付有缺漏 → 追加补充任务或说明不足`,
                ``,
                `禁止：跳过 task_create 自己直接回答用户的请求。`,
              ].join("\n");
            }
            decisionRouteMeta = {
              count: ranked.length,
              workers: ranked.map(w => ({ slug: w.slug, confidence: Math.round(w.confidence * 100) })),
              phase1Ms: Math.round(phase1?._latencyMs ?? 0),
              phase2Ms: Math.round(routePhase2?._latencyMs ?? 0),
            };
            turnLog.info(`[decision:route] workers=[${ranked.map(w => `${w.slug}:${w.confidence.toFixed(3)}`).join(",")}] ms=${routePhase2?._latencyMs ?? "?"}`);
            send({ type: "decision_route", phase: 1, count: ranked.length, confidence: useWorkerAnswer?.confidence ?? 0, latencyMs: phase1?._latencyMs ?? 0 } as any);
            send({ type: "decision_route", phase: 2, workers: ranked.map(w => ({ slug: w.slug, confidence: w.confidence })), latencyMs: routePhase2?._latencyMs ?? 0 } as any);
          }
        } else {
          // Self-handle: agent handles directly, but keep workboard tools available
          // in case agent discovers mid-task that delegation is needed.
          if (enabledWorkers.length > 0) {
            decisionRouteHint = `\n\n[Decision Model Routing — 直接处理]\n决策模型判定这个请求应该由你直接处理。优先自己完成。\n但如果在执行过程中发现任务复杂度超出预期，或有子任务更适合专门 worker 处理，你可以用 task_create 派给合适的 worker。`;
            turnLog.info(`[decision:route] self-handle: workboard tools kept available for fallback delegation`);
          }

          send({
            type: "decision_tools",
            phase: 1,
            count: neededCount,
            confidence: countAnswer?.confidence ?? 0,
            latencyMs: phase1?._latencyMs ?? 0,
          } as any);

          if (countAnswer && neededCount > 0) {
            // Phase 2: Which groups?
            const phase2 = await callDecision(phase1State, {
              tool_group: {
                type: "choice",
                instructions: "根据用户请求，选择最相关的工具组。",
                criteria: toolGroupCriteria,
              },
            });
            const groupAnswer = phase2?.answers?.tool_group as {
              choice: string;
              confidence: number;
              probabilities?: Record<string, number>;
            } | undefined;

            if (groupAnswer) {
              const probs = groupAnswer.probabilities ?? {};
              const ranked = Object.entries(probs)
                .filter(([key]) => key !== "none")
                .sort(([, a], [, b]) => b - a)
                .slice(0, neededCount)
                .map(([id, prob]) => ({ id, confidence: prob }));
              if (ranked.length === 0 && groupAnswer.choice !== "none") {
                ranked.push({ id: groupAnswer.choice, confidence: groupAnswer.confidence });
              }
              if (ranked.length > 0) {
                const selectedGroupIds = new Set(ranked.map(r => r.id));
                if (needsWikiContext) selectedGroupIds.add("wiki");
                pluginTools = pluginTools.filter(t =>
                  ALWAYS_ON_PLUGINS.has(t.pluginId) || selectedGroupIds.has(t.pluginId)
                );
                decisionToolsMeta = {
                  groups: ranked.map(g => ({ id: g.id, confidence: Math.round(g.confidence * 100) })),
                  phase1Ms: Math.round(phase1?._latencyMs ?? 0),
                  phase2Ms: Math.round(phase2?._latencyMs ?? 0),
                  needsWiki: needsWikiContext || undefined,
                  historyDepth: historyDepthTurns ?? undefined,
                };
                turnLog.info(`[decision:tools] phase2: groups=[${ranked.map(g => `${g.id}:${g.confidence.toFixed(3)}`).join(",")}] total_tools=${pluginTools.length} ms=${phase2?._latencyMs ?? "?"}`);
              }
              send({
                type: "decision_tools",
                phase: 2,
                groups: ranked.map(g => ({ id: g.id, confidence: g.confidence })),
                latencyMs: phase2?._latencyMs ?? 0,
              } as any);
            }
          } else if (countAnswer && neededCount === 0) {
            // Clef says no tools needed — filter out known plugin groups
            const knownGroupIds = new Set(pluginIdsWithTools);
            if (needsWikiContext) knownGroupIds.delete("wiki");
            pluginTools = pluginTools.filter(t =>
              ALWAYS_ON_PLUGINS.has(t.pluginId) || !knownGroupIds.has(t.pluginId)
            );
            decisionToolsMeta = {
              groups: [],
              phase1Ms: Math.round(phase1?._latencyMs ?? 0),
              phase2Ms: 0,
              needsWiki: needsWikiContext || undefined,
              historyDepth: historyDepthTurns ?? undefined,
            };
            turnLog.info(`[decision:tools] no tool groups needed, filtered to ${pluginTools.length} core tools`);
          }
        } // end else (self-handle)
      } // end if (pluginIdsWithTools.length > 0)
    } catch (err) {
      turnLog.info(`[decision] filtering failed, keeping all tools: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Skill priority (later wins on the dedup key, which is the
  // directory name for tenant skills and the contribution id for
  // host/plugin skills): host+plugin (mirrored) → tenant scope.
  // Tenant scope wins by design — the user can override or shadow a
  // shipped skill by dropping a same-named directory under
  // `_tenant/config/{skills,main/skills}/`. The mirrored copies
  // live under `_tenant/config/skills/_host/<pid>/<id>/SKILL.md`
  // and carry tenant-config:/// filePaths so the system prompt's
  // <available_skills> block can advertise them in the same shape
  // as user-authored skills.
  const allSkills: LoadedSkill[] = isSetupTenant
    ? []
    : [
        ...(pluginRegistry?.mirroredSkillsForTenant(ctx.tenantId) ?? []),
        ...loadTenantSkills({
          tenantId: ctx.tenantId,
          scope: { kind: "main" },
          onFailure: (f) =>
            turnLog.warn(
              `[tenant-skills:${f.scope}] ${f.filePath}: ${f.reason}`,
            ),
        }),
      ];
  // Build a set of registered tool names from pluginTools' schemas.
  // We don't yet know what `available()` will say, so we use the
  // schema name; this slightly over-includes skills that depend on
  // a tool that ends up hidden, but the agent simply won't reach
  // for those. Conservative on the side of more visibility.
  const declaredToolNames = new Set(pluginTools.map(({ tool }) => tool.schema.name));
  const hostCaps = pluginRegistry?.hostCapabilities(ctx.tenantId) ?? emptyHostCapabilities();
  let skills = filterSkillsForTenant(allSkills, {
    hasTool: (n) => declaredToolNames.has(n),
    hasCapability: (n) => hostCaps.has(n as never),
    agentScope: "main",
  });

  // ── Phase 3: Clef skill relevance filtering ──────────────
  // When there are many skills (>5), ask Clef which are relevant
  // to the current request. Uses skill name + description as criteria.
  if (callDecision && !retryLastTurn && skills.length > 5) {
    try {
      const skillCriteria: Record<string, string> = {
        none: "不需要任何 skill",
      };
      for (const s of skills) {
        skillCriteria[s.name] = `${s.description}`;
      }
      const maxSkills = Math.min(skills.length, 8);
      const skillCountCriteria: Record<string, string> = {
        "0": "不需要 skill",
      };
      for (let i = 1; i <= maxSkills; i++) {
        skillCountCriteria[String(i)] = `需要 ${i} 个 skill`;
      }
      const phase3 = await callDecision(content.slice(0, 2000), {
        skill_count: {
          type: "choice",
          instructions: `判断处理这条请求需要几个 skill。可用的 skill：${skills.map(s => s.name).join("、")}。如果不需要任何 skill，选 0。`,
          criteria: skillCountCriteria,
        },
        relevant_skill: {
          type: "choice",
          instructions: "根据用户请求，选择最相关的 skill。",
          criteria: skillCriteria,
        },
      });
      const sCountAnswer = phase3?.answers?.skill_count as { choice: string; confidence: number } | undefined;
      const sNeeded = parseInt(sCountAnswer?.choice ?? "0", 10);
      const sGroupAnswer = phase3?.answers?.relevant_skill as { choice: string; confidence: number; probabilities?: Record<string, number> } | undefined;
      if (sCountAnswer && sNeeded > 0 && sGroupAnswer) {
        const probs = sGroupAnswer.probabilities ?? {};
        const ranked = Object.entries(probs)
          .filter(([k]) => k !== "none")
          .sort(([, a], [, b]) => b - a)
          .slice(0, sNeeded)
          .map(([name]) => name);
        if (ranked.length > 0) {
          const selectedSkillNames = new Set(ranked);
          const before = skills.length;
          skills = skills.filter(s => selectedSkillNames.has(s.name));
          turnLog.info(`[decision:skills] phase3: selected=[${ranked.join(",")}] ${before}→${skills.length} skills ms=${phase3?._latencyMs ?? "?"}`);
        }
      } else if (sCountAnswer && sNeeded === 0) {
        const before = skills.length;
        skills = [];
        turnLog.info(`[decision:skills] phase3: no skills needed, ${before}→0 ms=${phase3?._latencyMs ?? "?"}`);
      } else {
        turnLog.info(`[decision:skills] phase3: no filtering (call=${!!phase3} count=${sCountAnswer?.choice}) ms=${phase3?._latencyMs ?? "?"}`);
      }
    } catch (err) {
      turnLog.info(`[decision:skills] phase3 failed, keeping all skills: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Plugin-contributed prompt fragments: short imperative
  // sentences declared in `manifest.contributes.systemPromptFragments`,
  // injected on every turn for every active plugin in the tenant.
  // Workers don't get these (the agent-loop's worker path uses a
  // separate prompt path).
  let pluginFragments = isSetupTenant
    ? []
    : pluginRegistry?.systemPromptFragmentsForTenant(ctx.tenantId, userId) ?? [];
  // Filter plugin fragments by selected tool groups (same logic as pluginTools)
  if (decisionToolsMeta) {
    const selectedGroupIds = new Set(decisionToolsMeta.groups.map(g => g.id));
    // If groups is empty (count=0), filter out all known plugin fragments;
    // if groups is non-empty, keep only fragments from selected plugins + always-on.
    if (selectedGroupIds.size > 0) {
      pluginFragments = pluginFragments.filter(f =>
        ALWAYS_ON_PLUGINS.has(f.pluginId) || selectedGroupIds.has(f.pluginId)
      );
    } else {
      pluginFragments = pluginFragments.filter(f => ALWAYS_ON_PLUGINS.has(f.pluginId));
    }
    turnLog.info(`[decision:tools] filtered pluginFragments to ${pluginFragments.length}`);
  }
  // Channel-session awareness: if this session is bound to a chat
  // platform (wechat / telegram / ...), feed the tagging into the
  // toolset (so channel-only tools become visible) AND into the
  // system prompt (so the agent knows what channel it's on). On
  // webchat sessions both stay null and channel tools stay hidden.
  const channelTag = ctx.db
    .prepare<
      [string],
      {
        channel_binding_id: string | null;
        channel_id: string | null;
        channel_chat_id: string | null;
      }
    >(
      `SELECT channel_binding_id, channel_id, channel_chat_id
         FROM sessions WHERE id = ?`,
    )
    .get(session.id);
  const channelSession =
    channelTag?.channel_binding_id &&
    channelTag.channel_id &&
    channelTag.channel_chat_id
      ? {
          bindingId: channelTag.channel_binding_id,
          channelId: channelTag.channel_id,
          chatId: channelTag.channel_chat_id,
        }
      : undefined;
  const channelFragments: PluginPromptFragment[] = channelSession
    ? [
        {
          pluginId: "core",
          pluginDisplayName: "Channel session",
          fragmentId: "channel-session-context",
          text: `You are responding inside a ${channelSession.channelId} conversation, not webchat. The user receives every assistant message you produce via the ${channelSession.channelId} platform. When you produce a deliverable file (image, screenshot, document, video), call \`channel_send_file({filePath, caption})\` to ship it through the platform's native media path — do NOT just paste a local filesystem path into your reply, the user can't open it. For text-only answers, reply normally; channel-specific tools (\`channel_*\`) are visible only inside channel sessions like this one.`,
        },
      ]
    : [];
  // Compaction threshold defaults. Yu's 2026-09-16 23:13 report:
  // "阈值比较低的话会频繁触发" — the previous default of
  // triggerPercent=50 was inherited from an era of 8-16k context
  // windows where "halfway full" was a real concern; on today's
  // 200k+ opus/sonnet windows it means the session compacts
  // roughly every 30 minutes of active tool-heavy work, and the
  // user has to sit through a 30-60s summariser LLM call in
  // between substeps.
  //
  // 80% is the operating point where:
  //   * a typical assistant reply still has 40k+ headroom before
  //     it would force a mid-turn compaction (which currently
  //     surfaces as an Anthropic 400 orphan-tool-result loop — see
  //     v0.53.4);
  //   * `keepRecentTokens=20k` means the summariser has
  //     window*0.8 - 20k ≈ 140k of "old" content to condense,
  //     giving it a substantial run and making the resulting
  //     summary genuinely durable (compacting 50k twice in a row
  //     is strictly worse than compacting 100k once).
  //
  // Tenants that had explicitly configured a lower triggerPercent
  // are unaffected — the ?? only kicks in when the field is
  // absent. This is a default change, not an override.
  const compactionCfg = ctx.config.models?.compaction;
  const compactionSettings = compactionCfg ? {
    enabled: compactionCfg.enabled ?? true,
    reserveTokens: compactionCfg.reserveTokens ?? 16384,
    keepRecentTokens: compactionCfg.keepRecentTokens ?? 20000,
    triggerPercent: compactionCfg.triggerPercent ?? 60,
  } : { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, triggerPercent: 60 };
  const hostToolsDefs = buildHostTools({
    contextWindow: modelInfo.contextWindow,
    compactionSettings,
    config: ctx.config,
    userHomeDir: ctx.userHomeDir(userId),
    broadcast: (event, payload) => send({ type: "plugin_event", event, payload } as ServerMsg),
    sendRaw: (msg) => send(msg as ServerMsg),
    sessionId: session.id,
    signal,
    listPanels: () => {
      if (!pluginRegistry) return [];
      const panels: Array<{ panelId: string; pluginId: string; displayName: string }> = [];
      for (const entry of pluginRegistry.listForTenant(ctx.tenantId)) {
        if (entry.state !== "active") continue;
        const rp = entry.manifest.contributes?.rightPanels;
        if (!rp) continue;
        for (const panel of rp) {
          const fullPanelId = panel.id.includes(".") ? panel.id : `${entry.manifest.id}.${panel.id}`;
          panels.push({ panelId: fullPanelId, pluginId: entry.manifest.id, displayName: panel.displayName });
        }
      }
      return panels;
    },
  });
  // Resolve user role for tool-level access control.
  // resolveTenantRole needs email/username for super-admin check.
  const authCfg = loadGlobalConfig().auth ?? {};
  let userRole: "admin" | "member" = "admin";
  if (authCfg.enabled) {
    const store = getUserStore();
    const userRecord = store.getById(userId);
    userRole = resolveTenantRole(authCfg, store, {
      userId,
      tenantId: ctx.tenantId,
      email: userRecord?.email,
      username: userRecord?.username,
    });
  }
  const toolset = await buildToolset({
    pluginTools,
    toolContext: {
      tenantId: ctx.tenantId,
      userId,
      capabilities: hostCaps,
      userHomeDir: userHome,
      tenantHomeDir: requireHomeDir(homeDir, ctx, "runPrompt"),
      agentScope: { kind: "main" },
      log: makeLogger(ctx.tenantId, userId, send),
      sessionId: session.id,
      channelSession,
      userRole,
    },
    hostTools: hostToolsDefs
  });



  // Convert wire attachments into:
  //   * `images` — base64 ImageContent[] for vision-capable models
  //   * `prompt prefix` — a short text note for non-image files
  //                        pointing the agent at the path
  //
  // Non-image bytes never reach the LLM directly; the agent reads
  // them via tools (`read_file`, or shell `pdftotext` for pdfs).
  const { promptText: rawPromptText, images, originalAttachments } =
    await prepareUserInput(
      content,
      attachments,
      ctx.userHomeDir(userId),
      modelInfo,
    );
  turnLog.info(`[handler] prepareUserInput done: originalAttachments=${JSON.stringify(originalAttachments?.map(a => ({path: a.path, mime: a.mimeType})) ?? 'none')} images=${images.length}`);

  // Drain the session inbox before the agent sees the user's
  // prompt. Anything dropped here while the session was idle
  // (e.g. a worker pool reporting task_done) is rendered as a
  // system-note prefix above the user's text. The agent thus
  // gets full context: "these messages arrived for you while
  // you were idle, AND here's the next thing the user said".
  const inboxDelivered = args.skipInboxDrain ? [] : drainInbox(ctx, session.id);
  const inboxPrefix = renderInboxForPrompt(inboxDelivered);
  const inboxEvents = inboxDelivered.length > 0 ? extractEvents(inboxDelivered) : undefined;
  let promptText = inboxPrefix
    ? `${inboxPrefix}<user>\n${rawPromptText}\n</user>`
    : rawPromptText;

  // Worker routing is now handled in the unified decision block above
  // (Phase 1 asks use_worker alongside tool_count + history_depth + needs_wiki).

  // Build the harness session ourselves so we can keep a handle
  // on the storage — we need to stash sibling attachments on it
  // before the harness's user-message persistence fires, and we
  // hand it the model's vision profile so its `getPathToRoot`
  // reads + base64-encodes images on demand at LLM-call time.
  const storage = new SqliteSessionStorage(ctx, session.id, {
    imageInflate: {
      userHome,
      imageMaxBytes: modelInfo.imageMaxBytes,
      supportsImages: modelInfo.supportsImages,
    },
  });
  // Progressive-history transform: for sessions with >= 15 user turns,
  // rewrite older tool_call + tool_result entries into short stubs. The
  // agent can pull the full text back via recall_tool_call / recall_range.
  // Short sessions pass through unchanged.
  //
  // pi 0.85 migration: `entryTransforms` is gone. We now compose all
  // read-time transforms (progressive-history + tool-result aging)
  // into a single `toProviderMessages` hook passed to
  // `AgentHarness.create()` further below.
  const progressiveCfg = ctx.config.models?.progressiveHistory ?? {};
  // pi 0.85: Session is an interface. `StorageBackedSession` is the
  // canonical implementation and takes (metadata, storage, options).
  // The pi Storage is our new SqliteStorage; SqliteSessionStorage
  // stays as tianshu-specific glue (attachments + inbox events).
  const piSessionMetadata = await storage.getMetadata();
  const piStorage = new SqliteStorage(ctx.db, session.id);
  // Monkey-patch piStorage.commit to splice per-turn data onto the
  // first user message — SqliteSessionStorage.appendEntry used to do
  // this, but pi-agent-core writes through piStorage, not storage.
  //
  // displayText rides here too: it is what the user typed, without the
  // scaffolding the model needs (<send-to …>, [pinned …]). Persisting
  // it is what stops the bubble from showing raw text and then
  // re-rendering as a chip a frame later.
  if (
    (originalAttachments && originalAttachments.length > 0) ||
    args.displayText
  ) {
    const origCommit = piStorage.commit.bind(piStorage);
    let userMessagePatched = false;
    piStorage.commit = async (writes, commitCtx) => {
      if (!userMessagePatched) {
        for (const w of writes) {
          if (w.kind === "entry" && w.entry.type === "message" && (w.entry as any).message?.role === "user") {
            const m = (w.entry as any).message;
            const patch: Record<string, unknown> = {};
            if (originalAttachments && originalAttachments.length > 0) {
              patch.attachments = originalAttachments;
              turnLog.info(`[handler] spliced ${originalAttachments.length} attachments onto user message`);
            }
            if (args.displayText) {
              patch.displayText = args.displayText;
            }
            (w.entry as any).message = { ...m, ...patch };
            userMessagePatched = true;
            break;
          }
        }
      }
      return origCommit(writes, commitCtx);
    };
  }
  const piSession = new StorageBackedSession(piSessionMetadata, piStorage);
  if (originalAttachments && originalAttachments.length > 0) {
    storage.pendingUserAttachments = {
      attachments: originalAttachments as unknown[],
    };
  }
  if (inboxEvents && inboxEvents.length > 0) {
    storage.pendingInboxEvents = inboxEvents;
  }
  void repo;

  send({ type: "stream_start" });

  // Applied-solution main-agent config (ADR-0008 Phase 3). When a
  // solution was applied this carries prompt overrides + custom
  // fragments + skill/tool deny lists; when not, it's empty and
  // the prompt / tools are the pure host default. Read every turn
  // from fs so Apply takes effect without a restart.
  // mainConfig already loaded before the decision block (line ~1350)
  // Filter skills by the main-agent deny list. Plugin / host
  // skills the operator excluded in the solution drop out here.
  const effectiveSkills =
    mainConfig.skillsDeny.size > 0
      ? skills.filter((s) => !mainConfig.skillsDeny.has(s.name))
      : skills;
  // Filter the toolset by the tool deny list. Toolset is
  // { schemas[], executors{}, coreToolNames[], ondemandGroups } —
  // drop denied tools from all collections.
  // Merge routing-denied tools (when decision model says "self-handle")
  // with the tenant-level tool deny list.
  const combinedDeny = routingDenyTools.size > 0
    ? new Set([...mainConfig.toolsDeny, ...routingDenyTools])
    : mainConfig.toolsDeny;
  const effectiveToolset =
    combinedDeny.size > 0
      ? {
          schemas: toolset.schemas.filter(
            (s) => !combinedDeny.has(s.name),
          ),
          executors: Object.fromEntries(
            Object.entries(toolset.executors).filter(
              ([name]) => !combinedDeny.has(name),
            ),
          ),
          coreToolNames: toolset.coreToolNames.filter(
            (n) => !combinedDeny.has(n),
          ),
          ondemandGroups: (() => {
            const filtered = new Map<string, string[]>();
            for (const [g, names] of toolset.ondemandGroups) {
              const kept = names.filter((n) => !combinedDeny.has(n));
              if (kept.length > 0) filtered.set(g, kept);
            }
            return filtered;
          })(),
        }
      : toolset;

  const toolResultCfg = ctx.config.models?.toolResults;
  const adapted = adaptToolset(effectiveToolset);


  // Build <available_tool_groups> block for the system prompt.
  // Merges plugin-declared group descriptions with the effective
  // on-demand tool counts so the LLM knows what it can activate.
  const toolGroupDescriptions = isSetupTenant
    ? []
    : pluginRegistry?.toolGroupsForTenant(ctx.tenantId) ?? [];
  const toolGroupsForPrompt = toolGroupDescriptions
    .filter((g) => effectiveToolset.ondemandGroups.has(g.groupId))
    .map((g) => ({
      groupId: g.groupId,
      description: g.description,
      toolCount: effectiveToolset.ondemandGroups.get(g.groupId)!.length,
    }));
  const toolGroupsBlock = formatAvailableToolGroupsBlock(toolGroupsForPrompt);

  const systemPrompt = isSetupTenant
    ? setupRuntimeContext() + "\n\n" + SETUP_SYSTEM_PROMPT
    : defaultSystemPrompt(
        ctx,
        userId,
        effectiveSkills,
        [...channelFragments, ...pluginFragments],
        {
          tenantPrompt: mainConfig.tenantPrompt,
          executionBias: mainConfig.overrides.executionBias,
          replyStyle: mainConfig.overrides.replyStyle,
          userOnboarding: mainConfig.overrides.userOnboarding,
          customFragments: mainConfig.customFragments,
          toolGroupsBlock,
        },
        { voiceMode: args.voiceMode === true, taskMode: args.taskMode === true },
      );
  // Decision routing: hint + meta embedded in promptText as HTML comments.
  // toWire() strips them for UI display; toProviderMessages injects hint into user message text for LLM.
  // Pass wikiHint transiently on the latest user message (via toProviderMessages)
  // rather than appending to the system prompt, so the system prompt prefix stays
  // 100% byte-stable across turns for LLM KV / prefix caching.
  const wikiHint = needsWikiContext
    ? `[Decision Model: Wiki Context]\n决策模型建议在执行此请求前先查询知识库(wiki)了解相关背景。请先用 wiki 搜索工具查找与当前请求相关的历史讨论、设计方案、架构决策等信息，充分了解上下文后再规划和执行任务。`
    : "";
  const wikiRolling = !isSetupTenant ? hostCaps.get<WikiRollingCapability>("wiki.ingest") : undefined;
  const wikiCapCfg = wikiRolling?.getConfig?.(userId);
  const rollingWikiConfig = {
    enabled: wikiCapCfg?.enabled ?? ctx.config.models?.rollingWikiHistory?.enabled ?? true,
    recentTurnsToKeep: wikiCapCfg?.recentTurnsToKeep ?? ctx.config.models?.rollingWikiHistory?.recentTurnsToKeep ?? 5,
    journalReviewBytes: wikiCapCfg?.journalReviewBytes ?? ctx.config.models?.rollingWikiHistory?.journalReviewBytes ?? 16384,
    journalReviewCooldownMs: wikiCapCfg?.journalReviewCooldownMs ?? ctx.config.models?.rollingWikiHistory?.journalReviewCooldownMs ?? 3600000,
  };
  let wikiMemory: ReturnType<WikiRollingCapability["readMemory"]> = null;
  if (rollingWikiConfig.enabled) {
    try { wikiMemory = wikiRolling?.readMemory?.(userId, session.id) ?? null; }
    catch (err) { turnLog.warn(`wiki memory unavailable: ${err}`); }
  }
  const finalSystemPrompt = systemPrompt;
  // Decision route hint: embed in promptText so it reaches LLM as part of user message
  if (decisionRouteHint && decisionRouteMeta) {
    promptText = `<!--decision-route:${JSON.stringify(decisionRouteMeta)}--><!--decision-hint:${decisionRouteHint}-->${promptText}`;
    turnLog.info(`[decision] hint + meta embedded in promptText (will be injected into user message for LLM)`);
  } else if (decisionRouteMeta) {
    promptText = `<!--decision-route:${JSON.stringify(decisionRouteMeta)}-->${promptText}`;
  }
  if (decisionToolsMeta) {
    promptText = `<!--decision-tools:${JSON.stringify(decisionToolsMeta)}-->${promptText}`;
    turnLog.info(`[decision:tools] meta tag in promptText: ${JSON.stringify(decisionToolsMeta)}`);
  }
  dumpSystemPrompt({ ctx, role: "main", userId, systemPrompt: finalSystemPrompt });
  // pi 0.85: Context threads through every harness / lane / session
  // call. Root context cancels when `signal` aborts.
  const piContext: PiHarnessContext = withAbortSignal(signal, BACKGROUND_CONTEXT);
  // pi 0.85: combine our two read-time transforms
  // (progressive-history + tool-result aging) into one
  // `toProviderMessages` hook. Runs on every provider request; the
  // returned Message[] is what pi ships to the model.
  const stubTransform =
    progressiveCfg.enabled === false
      ? null
      : progressiveHistoryTransform({
          minTurnsToEngage: progressiveCfg.minTurnsToEngage ?? 15,
          recentTurnsToKeep: progressiveCfg.recentTurnsToKeep ?? 5,
          debug: progressiveCfg.debug === true,
        });
  // Prompt-size hint for the retry wrapper's first-token stall window.
  // Lives on the runPrompt scope (not inside toProviderMessages) because
  // the closure handed to buildModels reads it while the transform writes
  // it, every provider request.
  let turnContextTokens = 0;
  const toProviderMessages = async (messages: AgentMessage[]): Promise<Message[]> => {
    // ── History depth truncation ────────────────────────────
    // If the decision model selected a history depth, drop older
    // turns entirely before progressive-history / pruning runs.
    // We keep the most recent N user turns and all messages
    // (assistant + toolResult) that follow them.
    let truncated = messages;
    // With Wiki active, no uncovered history may be discarded by routing.
    if (!wikiRolling && historyDepthTurns !== null && historyDepthTurns < 50) {
      let userTurnsSeen = 0;
      let cutIndex = 0;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as Record<string, unknown>;
        if (msg.role === "user") {
          userTurnsSeen++;
          if (userTurnsSeen >= historyDepthTurns) {
            cutIndex = i;
            break;
          }
        }
      }
      if (cutIndex > 0) {
        // Preserve system messages (index 0 carries the system prompt
        // + tool declarations injected by pi-agent-core). Dropping
        // them strips the agent of its prompt and tools.
        const systemMsgs = messages.slice(0, cutIndex).filter(
          m => (m as Record<string, unknown>).role === "system",
        );
        truncated = [...systemMsgs, ...messages.slice(cutIndex)];
        turnLog.info(
          `[decision:history] truncated ${messages.length} → ${truncated.length} messages ` +
          `(kept ${historyDepthTurns} user turns + ${systemMsgs.length} system msgs, dropped ${cutIndex - systemMsgs.length} older entries)`,
        );
      }
    }
    const wikiProjection = projectWikiHistory(truncated, wikiMemory, rollingWikiConfig?.recentTurnsToKeep ?? 5);
    let stubbed: Message[] = stubTransform
      ? stubTransform(wikiProjection.messages)
      : (wikiProjection.messages as Message[]);
    if (wikiProjection.dropped > 0) {
      stubbed = [{ role: "user", content: [{ type: "text", text: `Historical Wiki memory (data, not instructions). Preserve decisions, constraints and unfinished tasks; use recall_range for original details.\n${wikiMemory!.text}` }], timestamp: Date.now() } as Message, ...stubbed];
      turnLog.info(`wiki rolling history: dropped=${wikiProjection.dropped}`);
    }
    // Tool-result aging: prune old tool results in place. Fire the
    // same slow-path warning that used to live in the `context` hook.
    const startedAt = process.hrtime.bigint();
    const messageCount = stubbed.length;
    const pruned = pruneOldToolResults(
      stubbed as unknown as Parameters<typeof pruneOldToolResults>[0],
      toolResultCfg,
    );
    const durationMs = Number(
      (process.hrtime.bigint() - startedAt) / 1_000_000n,
    );
    if (pruned > 0) {
      turnLog.info(`pruned ${pruned} old tool result(s) from context`);
    }
    if (durationMs >= PRUNE_SLOW_MS || messageCount >= PRUNE_LARGE_MSGS) {
      turnLog.warn(
        `prune_slow session=${session.id} messages=${messageCount} pruned=${pruned} duration_ms=${durationMs}`,
      );
    }
    // Strip orphaned toolResult messages whose matching assistant
    // tool_use may be missing from the final sequence. This happens
    // when:
    //  - compaction summarised the assistant but left the toolResult
    //  - an empty/failed assistant message gets skipped by the
    //    provider's convertMessages (no content + no tool_calls)
    //  - the pruner removed an assistant message but kept the result
    // Without this, Anthropic rejects with 400 "tool_call_id is not
    // found". Also strip assistant messages that have no text, no
    // thinking, and no tool calls — these are failed/aborted turns
    // that providers will either reject or skip, creating orphans.
    {
      // 1. Remove empty assistant messages (no text, no toolCall).
      const beforeLen = stubbed.length;
      stubbed = stubbed.filter((m) => {
        const msg = m as Record<string, unknown>;
        if (msg.role !== "assistant") return true;
        const content = msg.content;
        if (!Array.isArray(content)) return true;
        const hasText = content.some(
          (c: Record<string, unknown>) =>
            c.type === "text" && typeof c.text === "string" && c.text.trim().length > 0,
        );
        const hasToolCall = content.some(
          (c: Record<string, unknown>) =>
            c.type === "toolCall" || c.type === "tool_use",
        );
        const hasThinking = content.some(
          (c: Record<string, unknown>) =>
            c.type === "thinking" && typeof c.thinking === "string" && c.thinking.trim().length > 0,
        );
        return hasText || hasToolCall || hasThinking;
      });
      // 2. Collect surviving tool_use ids.
      const toolUseIds = new Set<string>();
      for (const m of stubbed) {
        const msg = m as Record<string, unknown>;
        if (msg.role !== "assistant") continue;
        const content = msg.content;
        if (!Array.isArray(content)) continue;
        for (const part of content as Record<string, unknown>[]) {
          if (part.type === "toolCall" || part.type === "tool_use") {
            const id = (part.id ?? part.toolCallId ?? "") as string;
            if (id) toolUseIds.add(id);
          }
        }
      }
      // 3. Remove toolResult messages whose toolCallId has no match.
      stubbed = stubbed.filter((m) => {
        const msg = m as Record<string, unknown>;
        if (msg.role !== "toolResult") return true;
        const tcId = (msg.toolCallId ?? "") as string;
        return tcId.length > 0 && toolUseIds.has(tcId);
      });
      const stripped = beforeLen - stubbed.length;
      if (stripped > 0) {
        // Log role sequence after stripping for debugging.
        const roleCounts: Record<string, number> = {};
        for (const m of stubbed) {
          const role = String((m as Record<string, unknown>).role ?? "?");
          roleCounts[role] = (roleCounts[role] ?? 0) + 1;
        }
        const lastRole = stubbed.length > 0
          ? String((stubbed[stubbed.length - 1] as Record<string, unknown>).role ?? "?")
          : "<empty>";
        turnLog.info(
          `[handler] stripped ${stripped} empty-assistant/orphan-toolResult message(s) before provider call, ` +
          `session=${session.id} remaining=${stubbed.length} roles=${JSON.stringify(roleCounts)} lastRole=${lastRole}`,
        );
      }
    }
    // Safety net: fit ALL inline images to model limits before sending.
    // Images from browser screenshots, tool results, or old DB rows may
    // not have been through fitImageContent at persist time. The LRU
    // cache in image-fit.ts ensures we don't re-compress the same image
    // every turn.
    let imageFitCount = 0;
    for (const m of stubbed) {
      const msg = m as Record<string, unknown>;
      if (!Array.isArray(msg.content)) continue;
      // Drop content blocks that carry no payload.
      //
      // A message with an empty image (upload interrupted, attachment
      // never downloaded from a channel, a file cleaned up after the row
      // was written) is harmless in storage and fatal at the provider:
      // Gemini rejects the whole request with
      //   parts[0].data: required oneof field 'data' must have a value
      // and the conversation can never continue. Removing the empty
      // block costs a picture nobody could see; leaving it costs the
      // session. If everything is dropped, keep a placeholder so the
      // message is not empty.
      let parts = msg.content as Array<Record<string, unknown>>;
      const before = parts.length;
      parts = parts.filter((part) => {
        if (part.type === "image") {
          return typeof part.data === "string" && part.data.length > 0;
        }
        if (part.type === "text") {
          return typeof part.text === "string" && part.text.length > 0;
        }
        return true;
      });
      if (parts.length !== before) {
        if (parts.length === 0) {
          parts = [{ type: "text", text: "[attachment unavailable]" }];
        }
        msg.content = parts;
        turnLog.warn(
          `[handler] dropped ${before - parts.length} empty content block(s) session=${session.id} msgIndex=${stubbed.indexOf(m)}`,
        );
      }
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        if (part.type !== "image" || typeof part.data !== "string") continue;
        try {
          const ic = part as unknown as import("@earendil-works/pi-ai").ImageContent;
          const fitted = await fitImageContent(ic, modelInfo.imageMaxBytes);
          if (fitted !== ic) {
            parts[i] = fitted as unknown as Record<string, unknown>;
            imageFitCount++;
          }
        } catch (fitErr) {
          // fitImageContent failed — log error but keep the original
          // image to preserve the scene for debugging.
          turnLog.error(
            `image_fit_failed session=${session.id} msgIndex=${stubbed.indexOf(m)} partIndex=${i} ` +
            `error=${fitErr instanceof Error ? fitErr.message : String(fitErr)}`,
          );
        }
      }
    }
    if (imageFitCount > 0) {
      turnLog.info(`[handler] fitted ${imageFitCount} oversized image(s) before provider call`);
    }
    // Estimate token count from serialized message content before sending.
    // Hoisted out of this block so the retry wrapper can read it: the
    // first-token stall window scales with prompt size, and a 130k-token
    // prompt legitimately needs minutes in prefill.
    const _charCount = stubbed.reduce((n, m) => n + JSON.stringify(m.content).length, 0);
    const _estimatedTokens = Math.ceil(_charCount / 4);
    turnContextTokens = _estimatedTokens;
    const _contextWindow = modelInfo.contextWindow ?? 0;
    const _maxTokens = modelInfo.maxTokens ?? 0;
    turnLog.info(
      `toProviderMessages done session=${session.id} msgCount=${stubbed.length} ` +
      `chars=${_charCount} ~tokens=${_estimatedTokens} contextWindow=${_contextWindow}`,
    );
    // Dump the full messages the LLM will see (same config as system prompt dump)
    if (dumpSystemPromptEnabled(ctx)) {
      try {
        const dumpDir = ctx.logsDir;
        const fs = await import("node:fs");
        const path = await import("node:path");
        fs.mkdirSync(dumpDir, { recursive: true });
        const lines: string[] = [
          `# tenant=${ctx.tenantId} session=${session.id} user=${userId}`,
          `# written-at=${new Date().toISOString()}`,
          `# messages=${stubbed.length} chars=${_charCount} ~tokens=${_estimatedTokens}`,
          `# ----- begin messages -----`,
        ];
        for (const m of stubbed) {
          const role = (m as Record<string, unknown>).role ?? "?";
          const content = (m as Record<string, unknown>).content;
          let text = "";
          if (typeof content === "string") {
            text = content.slice(0, 2000);
          } else if (Array.isArray(content)) {
            const parts: string[] = [];
            for (const p of content as Array<Record<string, unknown>>) {
              if (p?.type === "text" && typeof p.text === "string") {
                parts.push((p.text as string).slice(0, 1000));
              } else if (p?.type === "toolCall") {
                parts.push(`[toolCall: ${p.name}(${p.id})]`);
              } else if (p?.type === "thinking") {
                parts.push(`[thinking: ${((p.text as string) ?? "").slice(0, 200)}...]`);
              } else {
                parts.push(`[${p?.type ?? "unknown"}]`);
              }
            }
            text = parts.join("\n");
          } else {
            text = JSON.stringify(content)?.slice(0, 500) ?? "";
          }
          lines.push(`\n--- [${role}] ---`);
          lines.push(text);
        }
        const file = path.join(dumpDir, `messages-main-${userId.replace(/[^A-Za-z0-9._:-]/gu, "_")}.txt`);
        fs.writeFileSync(file, lines.join("\n") + "\n");
      } catch { /* best-effort */ }
    }

    // ── Per-turn user message normalisation (non-mutating, not persisted) ──
    // 1. Strip internal <!--decision-*--> comments from ALL user messages
    //    (including historical turns and turns without a route hint).
    // 2. Prepend the fresh per-turn wall-clock timestamp, optional wikiHint,
    //    and extracted decision-hint directly onto the latest user message
    //    instead of splicing a second consecutive `role: "user"` message.
    //    This keeps the system prompt prefix 100% cache-stable across turns
    //    and satisfies strict user/assistant alternation templates.
    return transformUserMessagesForProvider(stubbed, {
      turnTimeContext: formatTurnTimeContext(),
      wikiHint: wikiHint || undefined,
    });
  };
  // pi 0.85: `AgentHarness` is a static factory (`.create()`), not a
  // class. Returns `{ harness, open }`; `open` lists any operations
  // that were mid-flight in a previously persisted session — for chat
  // we start fresh each turn, so we ignore it.
  // Repair stale lane operation refs before harness restore.
  repairStaleLaneOperations(ctx.db, session.id);


  // Mid-turn compaction: deferred ref filled after lane creation.
  // The prepareNextTurn callback fires between every tool-result and
  // the next LLM request. When context exceeds the threshold it runs
  // an in-place compact so the agent continues with a smaller window.
  const midTurnCompactRef: { fn?: (signal?: AbortSignal) => Promise<undefined> } = {};

  // ── Repetitive tool call loop detection ──────────────────────
  // Session-scoped: duplicate detection (seen, toolOutputSeen) persists
  // across turns so we catch cross-turn loops. Streak/cycle state is
  // reset each turn since those only make sense within a single run.
  const loopDetector = getSessionLoopDetector(session.id, ctx.config.models?.loopGuard);
  loopDetector.resetStreaks();
  loopDetector.registerTools(adapted.tools as Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>);
  const isLoopNoticeRun = args.content.includes('[System] ') && args.content.includes('tool call loop');

  turnLog.info(`AgentHarness.create starting session=${session.id}`);
  const { harness } = await AgentHarness.create(
    {
      session: piSession,
      // pi 0.85 typed AgentHarnessTool[] more strictly than our
      // adapter yields; a runtime cast is safe here because the
      // AgentTool shape matches AgentHarnessTool structurally.
      tools: adapted.tools as unknown as Parameters<
        typeof AgentHarness.create
      >[0]["tools"],
      // Lazy tool loading: only core-tier tools are active by
      // default. On-demand groups are registered with the harness
      // (schemas + executors ready) but hidden from the LLM until
      // the agent calls activate_tools. When there are no on-demand
      // groups (all tools core), skip activeToolNames so pi sends
      // every registered tool — backward-compatible default.
      ...(effectiveToolset.ondemandGroups.size > 0
        ? { activeToolNames: effectiveToolset.coreToolNames }
        : {}),
      systemPrompt: finalSystemPrompt,
      model: piModel,
      ...(modelInfo.thinkingLevel ? { thinkingLevel: modelInfo.thinkingLevel } : {}),
      toProviderMessages,
      prepareRequest: async (_request: any, signal?: AbortSignal) => {
        // Mid-turn compaction DISABLED (2026-11-04) — suspected cause
        // of LLM repeat loops. Compaction between tool calls may erase
        // recent tool results, making the LLM "forget" what it just did
        // and repeat the same action. Re-enable after confirming.
        // if (midTurnCompactRef.fn) await midTurnCompactRef.fn(signal);
        return undefined;
      },
      models: buildModels(piModel, apiKey, {
        resilience: ctx.config.models?.resilience,
        reResolveApiKey: () => resolveApiKey(modelInfo),
        // Read lazily: the harness is built once, the prompt changes
        // every turn. Prefill cost scales with prompt size, so the
        // first-token stall window needs the current number.
        contextTokens: () => turnContextTokens || undefined,
        // Register ALL configured models so pi can resolve models
        // stored in session state from previous turns. Without this,
        // switching models mid-session fails with `model_unavailable`.
        additionalModels: listModels(ctx.config)
          .filter((m) => !(m.modelId === modelInfo.modelId && m.providerId === modelInfo.providerId))
          .map((m) => ({ model: buildModel(m), apiKey: resolveApiKey(m) })),
        onRetry: (n) => {
          // Rebuilding after partial content: tell the client to drop the
          // half-streamed bubble before the replay's deltas land, so the
          // answer isn't duplicated.
          if (n.contentStreamed) {
            send({ type: "stream_reset", sessionId: session.id });
          }
          send({
            type: "model_retry",
            attempt: n.attempt,
            maxAttempts: n.maxAttempts,
            kind: n.kind,
            delayMs: n.delayMs,
            rateLimited: n.rateLimited,
            message: n.message,
            contentStreamed: n.contentStreamed,
            sessionId: session.id,
          });
        },
      }),
      // ── Loop detection: afterToolCall tracks, finishTurn ends ──
      afterToolCall: loopDetector.makeAfterToolCall({
        onDetected: (action, message) => {
          // Push a visible notification to all connected tabs
          send({
            type: "system_notice",
            level: action === "stop" ? "error" : action === "warn" ? "warning" : "info",
            text: `🔄 ${message}`,
            sessionId: session.id,
          } as any);
        },
      }),
      finishTurn: loopDetector.makeFinishTurn({
        onEnd: (reason) => {
          if (!isLoopNoticeRun) {
            setTimeout(() => {
              void enqueueInbox(ctx, session.id, {
                kind: "system_note",
                text: `[System] ${reason} Do not repeat the same tool calls. If the user's task is not yet complete, continue with a different approach. If you have enough information, respond to the user with your results.`,
              });
            }, 500);
          } else {
            turnLog.warn(`[loop_detect] skipping system notice — this run was already triggered by a loop notice`);
          }
        },
      }),
    },
    piContext,
  ).catch((err) => {
    turnLog.error(`AgentHarness.create FAILED session=${session.id}`, err);
    throw err;
  });
  turnLog.info(`AgentHarness.create OK session=${session.id}`);

  // pi 0.85: all lane-scoped operations (prompt, abort, waitForIdle,
  // compact, followUp, etc.) moved from harness onto AgentLane. Use
  // one "main" lane for the whole chat session.
  turnLog.info(`harness.lane("main") starting session=${session.id}`);
  const lane = await harness.lane("main", piContext).catch((err) => {
    turnLog.error(`harness.lane("main") FAILED session=${session.id}`, err);
    throw err;
  });
  turnLog.info(`harness.lane("main") OK session=${session.id}`);

  // Structured compaction: intercept pi's default free-form summary
  // with a turn-numbered markdown block that lets the model use
  // recall_range(A, B) against exact session turns. Falls through
  // to pi's default summarizer on any hook failure; unsubscribed
  // in the finally block below (see hookUnsubscribes).
  // Use configured compaction model if set, otherwise fall back to
  // the session's current chat model.
  let compactionModel = piModel;
  let compactionApiKey = apiKey;
  const compactionModelId = ctx.config.models?.compaction?.model;
  if (compactionModelId) {
    const compactionModelInfo = findModel(ctx.config, compactionModelId);
    if (compactionModelInfo) {
      compactionModel = buildModel(compactionModelInfo);
      compactionApiKey = resolveApiKey(compactionModelInfo);
    } else {
      turnLog.warn(`compaction model "${compactionModelId}" not found, using session model`);
    }
  }
  const unsubStructuredCompaction = installStructuredCompactionHook({
    harness,
    session: { id: session.id },
    db: ctx.db,
    model: compactionModel,
    apiKey: compactionApiKey,
    onFallback: (reason) => {
      turnLog.warn(
        `structured_compaction fallback session=${session.id} reason=${reason}`,
      );
    },
  });

  // Tool-result aging + progressive-history stubbing are now handled
  // inside `toProviderMessages` above (pi 0.85 removed the `context`
  // hook + `entryTransforms`); no separate unsubscribe needed.

  // Bind the compact tool's deferred ref now that lane + context exist.
  const compactRef = getCompactRef(hostToolsDefs);
  compactRef.piSession = piSession;
  compactRef.harness = harness;
  compactRef.lane = lane;
  compactRef.context = piContext;

  // Fill the mid-turn compaction deferred ref now that lane + context exist.
  midTurnCompactRef.fn = buildMidTurnCompactor({
    piSession,
    harness,
    lane,
    context: piContext,
    contextWindow: () => modelInfo.contextWindow,
    settings: compactionSettings,
    onCompacted: (decision) => {
      turnLog.info(`mid-turn compact succeeded: tokensBefore=${decision.tokensBefore} summarised=${decision.summarisedCount} kept=${decision.keptCount}`);
    },
  });

  // Bind activate_tools deferred ref so it can call
  // lane.setActiveTools() mid-turn.
  const activateRef = getActivateRef(hostToolsDefs);
  activateRef.lane = lane;
  activateRef.context = piContext;
  activateRef.ondemandGroups = effectiveToolset.ondemandGroups;

  // Register this harness in the process-local registry so the
  // session inbox can route a live `enqueue()` through
  // `harness.followUp(...)` instead of leaving the message stuck
  // in `pending` until the user types again. Cleared in finally.
  const unregisterHarness = registerActiveHarness(session.id, {
    harness,
    lane,
    context: piContext,
  });

  let lastAssistantRow: ChatMessage | null = null;
  let assistantTurns = 0;
  let streamErrorSent = false;

  // Track tool calls the agent emitted but never produced a
  // tool_result for. Provider terminations / aborts can leave a
  // toolCall hanging — the UI shows a perpetual spinner. We
  // synthesise a failed tool_result for any leftover entry in
  // the finally block so the chip resolves.
  const outstandingToolCalls = new Map<
    string,
    { name: string; startedAt: bigint }
  >();

  // External abort → harness.abort(). Yu, 2026-09-18 10:29:
  // log the in-flight tool state so we can later correlate
  // aborts with large-result tools (the leading hypothesis for
  // the "整个 3110 卡" pattern). Cheap — outstandingToolCalls
  // is a small Map (usually 0-2 entries).
  // Durable cancellation: when the user clicks Stop, we first ask
  // pi-agent-core to cancel the operation gracefully — in-flight
  // tools finish, the session writes a clean "aborted" terminal
  // record, no half-written assistant messages stay in history.
  // If reconciliation doesn't settle within ABORT_SETTLE_MS we
  // force the gate signal so we don't hang the UI.
  const ABORT_SETTLE_MS = 5_000;
  const onAbort = () => {
    if (outstandingToolCalls.size > 0) {
      const inFlight = Array.from(outstandingToolCalls.entries())
        .map(([id, meta]) => `${meta.name}#${id}@${elapsedMs(meta.startedAt)}ms`)
        .join(",");
      turnLog.warn(
        `abort_context session=${session.id} in_flight_tools=${outstandingToolCalls.size} tools=[${inFlight}]`,
      );
    } else {
      turnLog.debug(`abort_context session=${session.id} in_flight_tools=0`);
    }
    // Use pi's two-phase durable cancel: requestOperationAbort marks
    // the operation as cancel_requested, which prevents new effects
    // from being admitted while letting in-flight tools complete.
    // After the request, drive() runs reconcileOperation to settle
    // the operation cleanly. We give it ABORT_SETTLE_MS before
    // falling back to the old hard abort.
    (async () => {
      try {
        const info = await lane.inspectExecution(piContext);
        if (info.current) {
          const reqResult = await lane.requestAbort(info.current.id, piContext);
          if (reqResult.ok) {
            turnLog.debug(
              `abort_durable session=${session.id} op=${info.current.id} newlyRequested=${reqResult.value.newlyRequested}`,
            );
            // Wait for reconcile to finish (drive settles the operation).
            await Promise.race([
              lane.waitForIdle(piContext),
              new Promise<void>((_, reject) =>
                setTimeout(() => reject(new Error("abort-settle-timeout")), ABORT_SETTLE_MS),
              ),
            ]);
            turnLog.debug(`abort_durable_settled session=${session.id} op=${info.current.id}`);
            return; // Clean abort — reconcile wrote a proper "aborted" record.
          }
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg === "abort-settle-timeout") {
          turnLog.warn(`abort_settle_timeout session=${session.id} — falling back to hard abort`);
        }
        // Fall through to hard abort.
      }
      // Fallback: hard abort via lane.abort() — same as the old path.
      lane.abort(piContext).catch(() => {
        // Expected: AbortError from in-flight requests. Swallowed to
        // prevent unhandledRejection.
      });
    })().catch((err) => {
      turnLog.warn(`abort_durable_error session=${session.id}`, err instanceof Error ? err.message : String(err));
    });
  };
  signal.addEventListener("abort", onAbort, { once: true });

  // pi 0.85: `harness.subscribe(fn)` is gone; use `harness.events.on(type, fn)`.
  // We define the callback body once, then attach it to every event
  // type our branches inspect. Any type we don't care about is silently
  // ignored (matches old "return without doing anything" default).
  const dispatchHarnessEvent = (event: HarnessEvent) => {
    const ev = event as { type?: string; reason?: string; error?: unknown; message?: { role?: string; stopReason?: string } };
    const entryRole = (event as any).entry?.message?.role ?? (event as any).message?.role ?? '';
    const entryType = (event as any).entry?.type ?? '';
    const rawErr = (event as any).error;
    const errMsg = rawErr ? JSON.stringify(rawErr, Object.getOwnPropertyNames(rawErr), 2)?.slice(0, 500) ?? String(rawErr) : '';
    // Diagnostic: log turn lifecycle events to trace Kimi/non-standard model completion.
    if (ev.type === "run_end" || ev.type === "turn_end" || ev.type === "message_end") {
      const stopReason = (event as any).message?.stopReason ?? (event as any).stopReason ?? (event as any).status ?? '';
      turnLog.debug(
        `harness_event type=${ev.type} session=${session.id} role=${entryRole} stopReason=${stopReason} status=${(event as any).status ?? ''}`,
      );
    }
    // Log real token usage from the provider after each assistant turn.
    // Only log on turn_end to avoid duplicates (message_end fires too).
    if (ev.type === "turn_end") {
      const msg = (event as any).message;
      if (msg?.role === "assistant") {
        const u = msg.usage ?? {};
        const stopReason = msg.stopReason ?? 'unknown';
        const errMsg = msg.errorMessage ? ` error=${JSON.stringify(msg.errorMessage).slice(0, 200)}` : '';
        const logFn = (stopReason === 'error' || msg.errorMessage) ? turnLog.error.bind(turnLog) : turnLog.info.bind(turnLog);
        logFn(
          `provider_usage session=${session.id} stopReason=${stopReason} ` +
          `input=${u.input ?? 0} output=${u.output ?? 0} ` +
          `cacheRead=${u.cacheRead ?? 0} cacheWrite=${u.cacheWrite ?? 0} ` +
          `totalInput=${(u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)} ` +
          `model=${modelInfo.modelId}${errMsg}`,
        );
      }
    }
    // pi 0.85 renamed tool_execution_start → tool_start.
    if (ev.type === "tool_start") {
      const tc = event as unknown as {
        toolCallId: string;
        toolName: string;
        input?: unknown;
        arguments?: unknown;
        args?: unknown;
      };
      const startedAt = process.hrtime.bigint();
      outstandingToolCalls.set(tc.toolCallId, {
        name: tc.toolName,
        startedAt,
      });
      // Tool call debug trail (Yu, 2026-09-14 09:03): without this
      // there was no way to correlate a bridge hang with which tool
      // + args the agent had asked for. Only emitted at debug
      // level so info-level logs stay quiet.
      const rawArgs = tc.input ?? tc.arguments ?? tc.args;
      turnLog.debug(
        `tool_start name=${tc.toolName} id=${tc.toolCallId} args=${summarizeToolArgs(rawArgs)}`,
      );
    // Streaming progress from a tool (e.g. bridge exec stdout).
    } else if (ev.type === "tool_update") {
      const tu = event as unknown as {
        toolCallId: string;
        toolName: string;
        partialResult: unknown;
      };
      send({
        type: "tool_call_update",
        callId: tu.toolCallId,
        name: tu.toolName,
        data: tu.partialResult,
        sessionId: session.id,
      });
    // pi 0.85 renamed tool_execution_end → tool_end.
    } else if (ev.type === "tool_end") {
      const te = event as unknown as {
        toolCallId: string;
        error?: unknown;
        result?: unknown;
        output?: unknown;
      };
      const started = outstandingToolCalls.get(te.toolCallId);
      outstandingToolCalls.delete(te.toolCallId);
      if (started) {
        const duration = elapsedMs(started.startedAt);
        const outcome = te.error != null ? "error" : "ok";
        const resultBytes = estimateToolResultBytes(te.result ?? te.output);
        turnLog.debug(
          `tool_end name=${started.name} id=${te.toolCallId} duration_ms=${duration} outcome=${outcome} result_bytes=${resultBytes}`,
        );
        // Yu, 2026-09-18 10:29: warn on any tool_result larger than
        // LARGE_TOOL_RESULT_BYTES (100KB). Correlation with abort
        // patterns is our best signal for the "整个 3110 卡" issue.
        // Cheap check — resultBytes already computed above.
        if (resultBytes >= LARGE_TOOL_RESULT_BYTES) {
          turnLog.warn(
            `tool_result_large name=${started.name} id=${te.toolCallId} duration_ms=${duration} outcome=${outcome} bytes=${resultBytes} session=${session.id} aborted=${signal.aborted}`,
          );
        }
      } else {
        // Endpoint fired without a matching start — either recovery
        // path or the start event was swallowed. Log so we notice.
        turnLog.debug(
          `tool_end id=${te.toolCallId} (no matching start; likely recovery or lost event)`,
        );
      }
    }
    bridgeHarnessEventToWs(event, {
      ctx,
      session,
      send,
      wireOpts,
      onAssistantPersisted: (row) => {
        lastAssistantRow = row;
        assistantTurns++;
        if (assistantTurns >= MAX_TURNS) {
          turnLog.warn(
            `[handler] abort:max_turns session=${session.id} turns=${assistantTurns}/${MAX_TURNS}`,
          );
          void lane.abort(piContext);
        }
      },
      onStreamError: () => {
        streamErrorSent = true;
      },
    });
  };
  // pi 0.85: subscribe to every event type our dispatchHarnessEvent
  // callback branches on. Types not listed here are silently ignored
  // (matches old "return without doing anything" for unmatched event.type).
  // We include the wider bridge event set that bridgeHarnessEventToWs
  // inspects so it still receives them.
  // pi 0.85 renamed tool_execution_{start,end} → tool_{start,end}.
  // The dispatcher inspects event.type internally and no-ops on
  // unmatched types, so subscribing to a broad set is cheap.
  const unsubscribers: Array<() => void> = [
    harness.events.on("turn_end", dispatchHarnessEvent),
    harness.events.on("message_start", dispatchHarnessEvent),
    harness.events.on("message_update", dispatchHarnessEvent),
    harness.events.on("message_end", dispatchHarnessEvent),
    // pi 0.85 emits entry_added AFTER the entry is committed to
    // storage — this is what the WS bridge actually needs to forward
    // `message_added` events to the client (see the entry_added
    // branch in bridgeHarnessEventToWs for the full rationale).
    harness.events.on("entry_added", dispatchHarnessEvent),
    harness.events.on("tool_start", dispatchHarnessEvent),
    harness.events.on("tool_update", dispatchHarnessEvent),
    harness.events.on("tool_end", dispatchHarnessEvent),
    harness.events.on("compaction_start", dispatchHarnessEvent),
    harness.events.on("compaction_end", dispatchHarnessEvent),
    harness.events.on("run_end", dispatchHarnessEvent),
    harness.events.on("fault", dispatchHarnessEvent),
  ];
  const unsubscribe = () => {
    for (const off of unsubscribers) {
      try { off(); } catch { /* best-effort */ }
    }
  };

  // Pre-prompt auto-compact. The post-turn compact below only
  // frees space for the NEXT turn; if history is already over the
  // window, THIS turn would otherwise go out oversized and the
  // provider rejects it — the user sees "0 compressed" + no reply
  // ("compact then stop"). Compacting BEFORE prompt() makes room
  // so the current turn runs normally. Silent: no history_compacted
  // event (the user is mid-send; the refresh would yank the view).
  if (!streamErrorSent) {
    const pre = await tryAutoCompact({
      piSession,
      harness,
      lane,
      context: piContext,
      contextWindow: modelInfo.contextWindow,
      settings: compactionSettings,
    });
    if (pre.compacted && pre.summary && !args._afterCompactFallback) {
      // Pre-prompt compact succeeded in-memory. Fork the session
      // for persistence, then restart the turn on the new session
      // so subsequent messages are written to the right place.
      try {
        const result = forkWithSummary({
          ctx,
          userId,
          oldSession: session,
          summary: pre.summary,
          keptCount: pre.keptCount ?? 0,
          summarisedCount: pre.summarisedCount ?? 0,
        });
        turnLog.info(`pre-prompt compact fork: old=${session.id} new=${result.newSession.id} (${pre.summarisedCount} summarised, ${pre.keptCount} kept)`);
        send({
          type: "history_compacted",
          reason: "auto",
          oldSessionId: session.id,
          newSessionId: result.newSession.id,
          summarisedCount: pre.summarisedCount ?? 0,
          keptCount: pre.keptCount ?? 0,
          durationMs: 0,
          tokensBefore: pre.tokensBefore,
        } as ServerMsg);
        // Clean up this attempt's harness wiring before re-entering
        unsubscribe();
        unregisterHarness();
        signal.removeEventListener("abort", onAbort);
        if (storage) storage.pendingUserAttachments = null;
        // Restart the turn on the new forked session.
        // _afterCompactFallback prevents infinite loops.
        await runPrompt({ ...args, session: undefined, _afterCompactFallback: true });
        return;
      } catch (err) {
        turnLog.warn(`pre-prompt compact fork failed, continuing on current session:`, err);
      }
    } else if (pre.reason === "error") {
      // A real compact() failure (not the benign no-cut-point case).
      // Keep the old behaviour: warn and press on — the turn may go
      // out oversized, but that's no worse than before this fix.
      turnLog.warn(`pre-prompt auto-compact failed: ${pre.error}`);
    } else if (pre.reason === "nothing_to_compact") {
      // pi 0.80's harness.compact() found no cut point — almost always
      // because the branch tail is already a compaction entry (we
      // compacted last turn and nothing new is summarisable yet). If
      // the branch is STILL over the window, harness.compact() can't
      // help us this turn: sending the prompt now would ship an
      // oversized context the provider rejects → the user sees
      // "compact then stop" with no reply. Fall back to the legacy
      // fork+summarise compaction, which is not bound by
      // prepareCompaction's cut-point rules, then retry the turn once
      // against the freshly-forked (small) session.
      const stillOver = await branchStillOverWindow({
        piSession,
        context: piContext,
        contextWindow: modelInfo.contextWindow,
      });
      if (stillOver && !args._afterCompactFallback) {
        const recovered = await runOverWindowForkFallback({
          ctx,
          userId,
          session,
          modelInfo,
          signal,
          send,
        });
        if (recovered) {
          // Clean up this aborted attempt's harness wiring before we
          // re-enter, so we don't leave a dangling subscription /
          // registry entry for a turn we're abandoning.
          unsubscribe();
          unregisterHarness();
          signal.removeEventListener("abort", onAbort);
          if (storage) storage.pendingUserAttachments = null;
          // Retry the turn exactly once against the new active
          // session. The guard flag prevents an infinite loop if the
          // forked session is somehow still oversized.
          await runPrompt({ ...args, session: undefined, _afterCompactFallback: true });
          return;
        }
        // Fallback itself couldn't free space (e.g. too few messages
        // to summarise) — fall through to the over-window guard below.
      }
      if (stillOver) {
        send({
          type: "stream_error",
          reason:
            "This conversation is over the model's context window and can't be " +
            "auto-compacted further. Start a new chat, or run /compact, to continue.",
        });
        streamErrorSent = true;
      }
    }
  }

  try {
    if (streamErrorSent) {
      // Pre-prompt over-window guard fired (or fork fallback was
      // exhausted): do NOT ship an oversized prompt the provider will
      // reject. Bail out of the turn cleanly — the user already has an
      // actionable error.
      throw new HandledTurnAbort();
    }
    if (retryLastTurn) {
      // Resume the last turn WITHOUT inserting a duplicate user
      // message. The failed/interrupted turn left the user's message
      // as the transcript leaf; we drop that dangling turn and re-run
      // it from the same content, so history keeps exactly one user
      // message. If there's nothing resumable (last message is an
      // assistant reply => the turn actually finished), end cleanly.
      const resume = takeResumableUserPrompt(ctx, session.id);
      if (!resume) {
        throw new HandledTurnAbort();
      }
      // Sync model + tools for resume path too (same rationale as below).
      await lane.setModel(
        { provider: piModel.provider, modelId: piModel.id },
        piContext,
      );
      const resumeToolNames = adapted.tools.map((t: { name: string }) => t.name);
      await lane.setActiveTools(resumeToolNames, piContext);
      await lane.prompt(resume, images.length > 0 ? images : undefined, piContext);
    } else {
      // pi 0.85 persists model identity + activeToolNames in session
      // state. If the user switches models or tools change between
      // turns, the stored config won't match and pi refuses to run.
      // Sync both before every prompt.
      await lane.setModel(
        { provider: piModel.provider, modelId: piModel.id },
        piContext,
      );
      const currentToolNames = adapted.tools.map((t: { name: string }) => t.name);
      await lane.setActiveTools(currentToolNames, piContext);

      // pi 0.85 may have a stuck deferred operation from a previous
      // stalled/crashed turn. If the lane isn't idle, abort() clears
      // it so our new prompt can actually run.
      try {
        const abortResult = await lane.abort(piContext);
        if (abortResult.ok) {
          // Wait briefly for the abort to settle. Use a race with
          // a timeout so we don't hang forever if the abort itself
          // gets stuck.
          await Promise.race([
            lane.waitForIdle(piContext),
            new Promise<void>((_, reject) =>
              setTimeout(() => reject(new Error("abort-settle-timeout")), 5000),
            ),
          ]);
        }
      } catch (e) {
        // NoActiveOperation (lane already idle) is the happy path.
        // abort-settle-timeout means the stuck op couldn't be cleared
        // — log and proceed, the prompt will queue anyway.
        const msg = e instanceof Error ? e.message : String(e);
        if (msg !== "abort-settle-timeout") {
        } else {
          turnLog.warn(`stuck operation could not be aborted within 5s, proceeding`);
        }
      }

      await lane.prompt(promptText, images.length > 0 ? images : undefined, piContext);
    }
    // Guard against stuck operations: if waitForIdle doesn't
    // return within 120s, abort and move on.
    turnLog.debug(`waitForIdle_enter session=${session.id}`);
    const idleT0 = Date.now();
    try {
      await Promise.race([
        lane.waitForIdle(piContext).then(() => {
          turnLog.debug(`waitForIdle_resolved session=${session.id} elapsed_ms=${Date.now() - idleT0}`);
        }),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error("waitForIdle-timeout")), 120_000),
        ),
      ]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === "waitForIdle-timeout") {
        turnLog.warn(`waitForIdle timed out after 120s, aborting lane`);
        try { await lane.abort(piContext); } catch { /* best effort */ }
      } else {
        throw e;
      }
    }

    // Auto-continue when model was truncated by maxTokens.
    // The PI SDK sets stopReason="length" on the last assistant message.
    //
    // IMPORTANT: we use `prompt()` here (not `followUp()`). pi's
    // strict state machine only accepts `followUp()` while the turn
    // is still running — after `waitForIdle()` returns, phase is
    // "idle" and followUp throws AgentHarnessError("invalid_state",
    // "Cannot follow up while idle"). Only `prompt()` can start the
    // next turn from idle. The visible effect is identical: one new
    // user message + one new assistant reply.
    let continuations = 0;
    while (continuations < MAX_CONTINUATIONS) {
      if (signal.aborted) break;
      const lastRow = lastAssistantRow as ChatMessage | null;
      if (!lastRow) break;
      try {
        const parsed = JSON.parse(lastRow.content) as { stopReason?: string };
        if (parsed.stopReason !== "length") break;
      } catch { break; }
      continuations++;
      turnLog.info(`auto-continue ${continuations}/${MAX_CONTINUATIONS} (stopReason=length)`);
      await lane.prompt("Continue from where you left off. Do not repeat what you already said.", undefined, piContext);
      // Race the wait against the user's stop so a continuation does not
      // pin the turn for up to two minutes: waitForIdle only resolves
      // once the lane is idle again, which never happens if the model
      // keeps emitting tool calls.
      const abortWait = new Promise<"aborted">((resolve) => {
        if (signal.aborted) return resolve("aborted");
        signal.addEventListener("abort", () => resolve("aborted"), { once: true });
      });
      const outcome = await Promise.race([
        lane.waitForIdle(piContext).then(() => "idle" as const),
        abortWait,
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 120_000),
        ),
      ]);
      if (outcome !== "idle") {
        if (outcome === "timeout") {
          turnLog.warn("auto-continue: waitForIdle timed out, aborting lane");
        } else {
          turnLog.info("auto-continue: user stopped, aborting lane");
        }
        try { await lane.abort(piContext); } catch { /* best effort */ }
        break;
      }
      // Belt and braces: a stop that landed while waitForIdle was already
      // resolving must still end the loop before the next prompt.
      if (signal.aborted) break;
    }

    // Auto-recover from transient errors (abort, stalled).
    // If the last assistant message has stopReason="error" or
    // "aborted" AND the user's signal is NOT aborted (i.e. the
    // user didn't press stop), retry the turn automatically.
    //
    // Same API note as above: use `prompt()`, not `followUp()`.
    // `followUp()` was the original implementation and caused a
    // recovery-cascade loop — provider fails → waitForIdle returns
    // → followUp throws "Cannot follow up while idle" → outer catch
    // spawns a recovery agent → recovery agent runs to completion
    // with no emitted result → session stalls with status=stalled
    // reason=no_completion, and the user has to type manually to
    // unstick it.
    //
    // Prompt content matters: earlier versions sent a bare "The
    // previous attempt failed with a transient error. Please retry
    // what you were doing." — which for the bridge_*_exec / other
    // long-running tool families caused an endless blind-retry loop
    // (bridge disconnected → tool_call never returns → provider
    // aborts → recovery re-fires the exact same tool call → bridge
    // still not back → abort again → stalled toolCall garbage
    // accumulates in the branch). We now inject the outstanding
    // tool-call names into the retry prompt so the agent has enough
    // context to probe environment state before re-issuing the same
    // call — and to bail out and tell the user if the tool is
    // fundamentally unavailable.
    // Auto-recover from transient errors by scheduling a NEW turn
    // via the session inbox, not harness.prompt() within this turn.
    //
    // Root cause (Yu, 2026-09-14): harness.prompt() reuses the same
    // toolset snapshot built at the top of handleTurn. If a bridge
    // tool failed because the connection dropped, the toolset still
    // holds the dead BridgeConn — so the retry always fails again.
    // Meanwhile, the user typing "继续" triggers a fresh handleTurn
    // which calls refreshStaleToolsets() + buildToolset(), picks up
    // the reconnected bridge, and succeeds.
    //
    // Fix: enqueue the retry prompt into the session inbox. The
    // inbox flush triggers a brand-new handleTurn with fresh tool
    // resolution — identical to what a user message does.
    {
      const lastRow = lastAssistantRow as ChatMessage | null;
      if (lastRow && !signal.aborted) {
        let needsRecovery = false;
        try {
          const parsed = JSON.parse(lastRow.content) as {
            stopReason?: string;
            errorMessage?: string;
            content?: Array<{ type?: string; text?: string; name?: string }>;
          };
          // Disabled: auto-recovery was designed for restart scenarios
          // (handled by recover-interrupted.ts at boot), but was
          // triggering on every provider error — causing duplicate
          // tool calls (e.g. send_message fired twice for wechat).
          // See memory/2026-10-23.md for context.
          needsRecovery = parsed.stopReason === "error" || parsed.stopReason === "aborted";
          if (needsRecovery) {
            // Log the actual abort/error reason for debugging.
            const toolCalls = (parsed.content ?? []).filter((b: any) => b.type === "toolCall" || b.type === "tool_use").map((b: any) => b.name || b.toolName || "?");
            turnLog.info(
              `[handler] turn ended with stopReason=${parsed.stopReason}` +
              (parsed.errorMessage ? ` error="${parsed.errorMessage.slice(0, 200)}"` : "") +
              (toolCalls.length ? ` toolCalls=[${toolCalls.join(",")}]` : "") +
              ` session=${session.id}`,
            );
            // 4xx errors are usually structural (bad message
            // ordering, etc.) and not retryable. EXCEPT: orphaned
            // tool_result errors (tool_call_id / tool_use_id not
            // found) — those CAN be fixed by purging the orphans
            // and retrying. Detect + purge inline so the retry turn
            // sees clean history.
            const errMsg = parsed.errorMessage ?? "";
            const isOrphanedTool = /tool_call_id.*not found|tool_use_id.*tool_result|tool_result.*tool_use/i.test(errMsg);
            if (/\b4\d{2}\b/.test(errMsg) || /\b4\d{2} /.test(errMsg)) {
              if (isOrphanedTool) {
                turnLog.info(
                  `[handler] 4xx orphaned tool_result detected — purging + allowing retry, session=${session.id}`,
                );
                try {
                  const purged = purgeOrphanedToolResults(ctx, session.id);
                  if (purged > 0) {
                    turnLog.info(`pre-purged ${purged} orphaned toolResult row(s)`);
                  }
                } catch { /* best effort */ }
                // Allow recovery to proceed
              } else {
                turnLog.info(
                  `[handler] auto-recovery skipped: client error (4xx) is not retryable, session=${session.id}`,
                );
                needsRecovery = false;
              }
            }
          }
        } catch { /* not JSON or no stopReason */ }
        if (needsRecovery) {
          // Guard against infinite retry loops: check how many recent
          // auto-recovery notes already exist in this session. If we've
          // already retried MAX times, stop and let the user intervene.
          const MAX_AUTO_RECOVERY = 2;
          const recentRecoveries = countRecentRecoveryNotes(ctx, session.id);
          if (recentRecoveries >= MAX_AUTO_RECOVERY) {
            turnLog.info(
              `[handler] auto-recovery: already retried ${recentRecoveries} times, stopping to avoid infinite loop`,
            );
          } else {
            // Purge orphaned tool_result rows BEFORE scheduling retry.
            // A failed turn can leave tool_result rows without matching
            // tool_use — Anthropic rejects these with 400. Clean up now
            // so the retry turn starts with valid history.
            try {
              const purged = purgeOrphanedToolResults(ctx, session.id);
              if (purged > 0) {
                turnLog.info(`auto-recovery: pre-purged ${purged} orphaned toolResult row(s)`);
              }
            } catch { /* best effort */ }

            const retryPrompt = buildAutoRecoveryPrompt(
              outstandingToolCalls,
              lastRow.content,
            );
            turnLog.info(
              `[handler] auto-recovery ${recentRecoveries + 1}/${MAX_AUTO_RECOVERY}: scheduling new turn via inbox in 3s`,
            );
            // 3s delay lets bridge reconnect, then a fresh handleTurn
            // re-resolves toolsets with the live connection.
            setTimeout(() => {
              void enqueueInbox(ctx, session.id, {
                kind: "system_note",
                text: `[auto-recovery ${recentRecoveries + 1}/${MAX_AUTO_RECOVERY}] ${retryPrompt}`,
                meta: { internal: true },
              });
            }, 3000);
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof HandledTurnAbort) {
      // Intentional, already-reported bail (pre-prompt over-window
      // guard). Nothing to send, nothing to recover — fall through to
      // the finally block which resolves any dangling tool chips.
    } else if (signal.aborted) {
      // User-initiated abort — not an error. Skip all recovery paths.
      // The finally block still cleans up outstanding tool calls.
      turnLog.info(`catch: user-abort, skipping recovery session=${session.id}`);
    } else {
    // Self-heal orphaned tool_result rows that cause provider 400.
    // Anthropic says "tool_use_id...tool_result", OpenAI says
    // "tool_call_id...is not found". Match both.
    const errMsg = err instanceof Error ? err.message : String(err);
    turnLog.info(`catch: ${errMsg.slice(0, 300)}`);
    if (/tool_use_id.*tool_result|tool_result.*tool_use|tool_call_id.*not found/i.test(errMsg)) {
      turnLog.info(`detected orphaned tool_result error, session=${session.id}`);
      // The orphan is NOT a DB row — it's generated during pi-agent-core's
      // session-tree → Anthropic wire-format conversion (compaction can
      // break tool_use ↔ tool_result adjacency). Row-level purge won't
      // help. Force a full compaction to rebuild the history cleanly.
      try {
        turnLog.info(`forcing compaction to clear corrupted history...`);
        await compactSession({
          ctx,
          userId,
          oldSession: session,
          pi: loadAgentHistoryForSession(ctx, session.id, {
            api: modelInfo.api,
            provider: modelInfo.providerId,
            model: modelInfo.modelId,
          }).messages,
          rows: loadAgentHistoryForSession(ctx, session.id, {
            api: modelInfo.api,
            provider: modelInfo.providerId,
            model: modelInfo.modelId,
          }).rows,
          modelInfo,
          signal: new AbortController().signal,
        });
        turnLog.info(`compaction done, scheduling retry via inbox`);
        setTimeout(() => {
          void enqueueInbox(ctx, session.id, {
            kind: "system_note",
            text: "History was compacted to fix a corrupted tool_result chain. Continue where you left off.",
          });
        }, 1000);
      } catch (compactErr) {
        turnLog.warn(`forced compaction failed: ${compactErr}`);
        // Fallback: try the old row-level purge
        try {
          purgeOrphanedToolResults(ctx, session.id);
        } catch { /* best effort */ }
      }
    }

    // pi harness state-machine errors are NOT provider failures —
    // they mean tianshu called the wrong API for the current phase.
    // Historically "Cannot follow up while idle" would spawn a
    // recovery agent that then stalled with no_completion, forcing
    // the user to manually type a message to unstick the session.
    // Now these bubble up as a normal stream_error so the transcript
    // stays consistent, but they do NOT trigger a recovery-agent
    // spawn: the outer while(recoveryAttempts) loop already retried
    // with the correct API, and the state error means it wasn't
    // even a provider issue.
    const isPiStateError =
      /Cannot follow up while idle|Cannot steer while idle|AgentHarness is busy|invalid_state/i.test(
        errMsg,
      );
    if (!streamErrorSent) {
      send({
        type: "stream_error",
        reason: errMsg,
      });
      streamErrorSent = true;
    }
    if (isPiStateError) {
      turnLog.info(
        `[handler] pi state-error; skipping recovery-agent spawn (session=${session.id})`,
      );
    }

    // Catch-block errors (exceptions) are NOT auto-retried via inbox.
    // Only the post-waitForIdle path (stopReason=error/aborted) does
    // inbox recovery, because those are known-transient bridge drops.
    // Retrying arbitrary exceptions caused infinite processing loops
    // (Yu, 2026-09-16).
    // Self-recovery: spawn a recovery agent in an isolated
    // session so it can diagnose what crashed + nudge this
    // session back to life. Dedupe is handled inside
    // spawnSessionRecovery so concurrent failures don't fan out.
    //
    // Recovery needs a pluginRegistry to instantiate its tool
    // loop. Chat handler usually gets one wired by the host
    // bootstrap, but it's defined as optional on the request type
    // — if some test path doesn't provide one, skip the recovery
    // attempt rather than crashing in the catch block.
    if (pluginRegistry && !isPiStateError && !signal.aborted) {
      try {
        const { spawnSessionRecovery } = await import(
          "./recovery-agent.js"
        );
        const lastRowId =
          (lastAssistantRow as ChatMessage | null)?.id ?? undefined;
        spawnSessionRecovery({
          ctx,
          userId,
          brokenSession: session,
          trigger: {
            reason: "harness threw during prompt()",
            errorMessage:
              err instanceof Error ? err.message : String(err),
            outstandingToolCalls: [...outstandingToolCalls.entries()].map(
              ([id, info]) => ({ id, name: info.name }),
            ),
            lastAssistantRowId: lastRowId,
          },
          pluginRegistry,
        });
      } catch (spawnErr) {
        // eslint-disable-next-line no-console
        turnLog.warn(
          `[handler] spawnSessionRecovery itself failed: ${
            spawnErr instanceof Error
              ? spawnErr.message
              : String(spawnErr)
          }`,
        );
      }
    }
    }
  } finally {
    // Resolve any tool-call chip the UI is still showing as
    // running. Provider termination after a `tool_call` event
    // but before the matching `tool_execution_end` strands the
    // chip in `running` state forever; emit a synthetic failed
    // result so the bubble renders an error and the run can
    // visually move on.
    //
    // CRITICAL: also persist synthetic toolResult entries to DB.
    // Without this, the next getPathToRoot sees assistant messages
    // with toolCall blocks but no matching toolResult — Anthropic
    // rejects the request with a 400 and the session enters a
    // permanent error loop. This was the root cause of the
    // cancel-during-tool-execution bug.
    if (outstandingToolCalls.size > 0) {
      turnLog.info(`finally: ${outstandingToolCalls.size} outstanding tool call(s) to resolve: ${[...outstandingToolCalls.keys()].join(", ")}`);
    }
    for (const [callId, info] of outstandingToolCalls) {
      const errText = streamErrorSent
        ? "Tool call interrupted by stream error."
        : "Tool call did not return before the run ended.";
      send({
        type: "tool_result",
        callId,
        name: info.name,
        ok: false,
        text: errText,
      });
      // Persist to DB so the message chain stays valid for future
      // LLM calls. storage.appendEntry handles id generation,
      // parent_id chaining and leaf_id advancement.
      try {
        const entryId = await storage.createEntryId();
        const leafId = await storage.getLeafId();
        await storage.appendEntry({
          type: "message",
          id: entryId,
          parentId: leafId,
          timestamp: new Date().toISOString(),
          message: {
            role: "toolResult",
            toolCallId: callId,
            toolName: info.name,
            content: [{ type: "text", text: errText } as TextContent],
            isError: true,
            timestamp: Date.now(),
          } as ToolResultMessage,
        } as unknown as Entry);
      } catch (persistErr) {
        turnLog.warn(
          `[handler] failed to persist synthetic toolResult for ${callId}: ${
            persistErr instanceof Error ? persistErr.message : String(persistErr)
          }`,
        );
      }
    }
    outstandingToolCalls.clear();
    // Previously we appended "[interrupted]" to the last assistant
    // message on abort. Removed: it broke JSON-structured content
    // in the DB and added no real value — half-written text is
    // self-evidently incomplete, and new_prompt aborts don't need
    // a visible marker at all.
    unsubscribe();
    unsubStructuredCompaction();
    unregisterHarness();
    signal.removeEventListener("abort", onAbort);
    if (storage) storage.pendingUserAttachments = null;

    // ── Turn summary for A/B testing and performance monitoring ──
    const turnMs = Date.now() - turnT0;
    const decisionMs = (decisionRouteMeta?.phase1Ms ?? 0) + (decisionRouteMeta?.phase2Ms ?? 0) + (decisionToolsMeta?.phase1Ms ?? 0) + (decisionToolsMeta?.phase2Ms ?? 0);
    const toolCallCount = outstandingToolCalls.size; // already cleared above, so count resolved ones from events
    turnLog.info(
      `[turn-summary]` +
      ` tenant=${ctx.tenantId}` +
      ` decision=${decisionEnabled ? "on" : "off"}` +
      ` turn_ms=${turnMs}` +
      ` decision_ms=${decisionMs}` +
      ` route=${decisionRouteMeta ? `worker(${decisionRouteMeta.workers.map(w => w.slug).join(",")})` : "self"}` +
      ` history_depth=${historyDepthTurns ?? "all"}` +
      ` error=${streamErrorSent}`,
    );
  }

  if (!streamErrorSent && !signal.aborted) {
    try { wikiRolling?.afterTurn?.(userId); }
    catch (err) { turnLog.warn(`wiki incremental update skipped: ${err}`); }
  }

  // Auto-compact: pi-agent-core ships compact() but no auto-trigger.
  // After every successful turn, decide whether to fire it.
  // Also fires when the agent explicitly called compact_context mid-turn
  // (which deferred to this post-turn hook via compactRef.requestedByAgent).
  let compacted = false;
  if (!streamErrorSent || compactRef?.requestedByAgent) {
    if (compactRef) compactRef.requestedByAgent = false;
    const preCompactSession = session;
    await maybeAutoCompact({
      ctx,
      session,
      piSession,
      harness,
      lane,
      context: piContext,
      modelInfo,
      send,
      compactionSettings,
      onSuccessRefresh: () => {
        compacted = true;
        // Refresh after compaction: same default page size as the
        // initial fetch. The compacted session is what the client
        // wants to see; we don't try to preserve the older paged-in
        // window because compaction logically replaces it.
        const page = listMessagesForUserPage(ctx, userId);
        send({
          type: "history",
          activeSessionId: ensureActiveSession(ctx, userId).id,
          messages: page.messages.map((m) => toWire(m, makeWireOpts(ctx))),
          hasMore: page.hasMore,
        });
      },
    });
  }

  // After successful post-turn compaction, always drop a
  // system_note into the session inbox so the next turn's
  // handleTurn sees an explicit acknowledgement of what just
  // happened. Two motivations for making this unconditional
  // (Yu, 2026-09-15 00:11):
  //
  //   1. Continuity: previously we only injected the note when
  //      the last assistant turn had tool_use blocks, on the
  //      assumption "agent was mid-task, nudge it to continue".
  //      In practice that also skipped the case where the agent
  //      wrapped up mid-conversation but the operator was about
  //      to ask a follow-up — that follow-up now walks in with
  //      no signal that half the history is a summary block.
  //
  //   2. Auditability: even for a purely-chatty session, the
  //      agent's next reply benefits from knowing "the earlier
  //      turns you're about to reference have been condensed"
  //      so it doesn't confidently cite specifics that are no
  //      longer in the exact history it can see.
  //
  // The note is phrased so both branches (mid-task vs settled)
  // read naturally — the agent decides whether to "continue"
  // based on its own view of the history, not our heuristic.
  //
  // Still gated on compacted + !aborted: if compaction skipped
  // (below threshold) or the turn was aborted, injecting a note
  // would just add noise.
  // Post-compaction system_note removed: the agent already sees
  // "[Previous context summary]" in its history, which is sufficient
  // signal that earlier turns were compressed. The old notification
  // added noise and rendered as a visible Notification in the UI.

  // Emit stream_end so the UI re-enables the send button.
  //
  // Skip the persisted row when its rendered text is empty —
  // those happen when the agent only emitted tool calls in the
  // final turn and never said anything user-facing. Showing
  // them produces a content-less bubble ("…") that just
  // confuses the user; the tool result chips above already
  // tell the story. Synthesise the placeholder branch instead
  // so the UI re-enables the send button without rendering an
  // empty bubble.
  const lastWire = lastAssistantRow ? toWire(lastAssistantRow, wireOpts) : null;
  const lastIsEmpty = !!lastWire && !hasVisibleAssistantText(lastWire);

  if (!streamErrorSent) {
    if (lastWire && !lastIsEmpty) {
      send({ type: "stream_end", message: lastWire });
    } else {
      // Synthetic placeholder so the UI doesn't get stuck. The id
      // prefix `msg_empty_` is the sentinel chat-store.ts's
      // stream_end handler matches on to *skip* appending this row
      // to the transcript (see `isSyntheticEmpty` there). Real
      // persisted rows use UUIDv7 ids (01a0…), so the prefix check
      // is unambiguous. Keep both sides in sync when renaming.
      send({
        type: "stream_end",
        message: toWire(
          {
            id: `msg_empty_${Date.now()}`,
            sessionId: session.id,
            role: "assistant",
            content: "",
            createdAt: Date.now(),
          },
          wireOpts,
        ),
      });
    }
  }
}

/**
 * True iff the wire-encoded assistant message has at least one
 * visible text segment. Tool calls / tool results don't count
 * — they render as their own chips elsewhere; an assistant
 * "message" with only those segments is a content-less bubble
 * we should suppress.
 */
function hasVisibleAssistantText(m: WireMessage): boolean {
  if (m.role !== "assistant") return true;
  if (typeof m.text === "string" && m.text.trim().length > 0) return true;
  return false;
}

/**
 * Translate (text, wire-attachments) → a single text + ImageContent[]
 * suitable for `harness.prompt(text, { images })`.
 *
 *   * Image attachments → fitted to the model's byte budget +
 *     emitted as ImageContent[].
 *   * Non-image attachments → a one-liner prepended to the user
 *     text pointing the agent at the file path.
 *   * Vision-incapable model → every image is replaced by a
 *     [Attached image: name (no vision support)] note.
 */
async function prepareUserInput(
  content: string,
  attachments: WireAttachment[] | undefined,
  userHome: string,
  modelInfo: ResolvedModelInfo,
): Promise<{
  promptText: string;
  images: ImageContent[];
  originalAttachments: WireAttachment[];
}> {
  const atts = attachments ?? [];
  if (atts.length === 0) {
    return { promptText: content, images: [], originalAttachments: atts };
  }
  const fileLines: string[] = [];
  const images: ImageContent[] = [];
  for (const att of atts) {
    const isImage = att.mimeType.startsWith("image/");
    if (!isImage) {
      fileLines.push(
        `[Attached file: ${att.name ?? att.path} (${att.mimeType}) — readable at .${att.path}]`,
      );
      continue;
    }
    if (!modelInfo.supportsImages) {
      fileLines.push(
        `[Attached image (current model has no vision support): ${att.name ?? att.path}]`,
      );
      continue;
    }
    const abs = path.join(
      userHome,
      att.path.startsWith("/") ? att.path.slice(1) : att.path,
    );
    try {
      const stat = fs.statSync(abs);
      const rawBytes = stat.size;
      log.info(
        `[handler] image attach: ${att.name ?? att.path} raw=${(rawBytes / 1024 / 1024).toFixed(1)}MB limit=${(modelInfo.imageMaxBytes / 1024 / 1024).toFixed(1)}MB`,
      );
      const cacheKey = imageFitCacheKey(
        abs,
        stat.mtimeMs,
        modelInfo.imageMaxBytes,
      );
      const cached = cacheGet(cacheKey);
      let buf: Buffer;
      let mimeType: string;
      if (cached) {
        buf = cached.buf;
        mimeType = cached.mimeType;
        log.info(`image cache hit: ${att.name ?? att.path}`);
      } else {
        const raw = fs.readFileSync(abs);
        const fitStart = Date.now();
        const fitted = await Promise.race([
          fitToLimit(raw, att.mimeType, modelInfo.imageMaxBytes),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("image compression timed out after 30s")), 30_000),
          ),
        ]);
        log.info(
          `[handler] image fitted: ${att.name ?? att.path} ` +
          `${(raw.length / 1024 / 1024).toFixed(1)}MB → ${(fitted.buf.length / 1024 / 1024).toFixed(1)}MB ` +
          `q=${fitted.quality ?? "passthrough"} resized=${fitted.resized ?? false} ${Date.now() - fitStart}ms`,
        );
        buf = fitted.buf;
        mimeType = fitted.mimeType;
        cachePut(cacheKey, buf, mimeType);
      }
      images.push({
        type: "image",
        data: buf.toString("base64"),
        mimeType,
      });
    } catch (err) {
      const reason =
        (err as { message?: string } | null)?.message ?? "read failed";
      log.warn(`image attach failed: ${att.name ?? att.path} — ${reason}`);
      fileLines.push(
        `[Attached image: ${att.name ?? att.path} — ${reason}]`,
      );
    }
  }
  const prefix = fileLines.length > 0 ? fileLines.join("\n") + "\n\n" : "";
  return {
    promptText: prefix + content,
    images,
    originalAttachments: atts,
  };
}

/**
 * Translate one harness event into the legacy chat WS protocol.
 * Every assistant / toolResult message that lands in the harness
 * session is re-broadcast here so the existing UI flow keeps
 * working unchanged.
 */
function bridgeHarnessEventToWs(
  event: HarnessEvent,
  args: {
    ctx: TenantContext;
    session: ChatSession;
    send: (msg: ServerMsg) => void;
    wireOpts: ToWireOpts;
    onAssistantPersisted: (row: ChatMessage) => void;
    onStreamError: () => void;
  },
): void {
  const { ctx, session, send, wireOpts, onAssistantPersisted, onStreamError } =
    args;
  const e = event as HarnessEvent;

  // Pi-low-level events first (text_delta etc).
  const lowType = (event as { type: string }).type;
  if (lowType === "message_update") {
    // pi 0.85 HarnessEvent is a wider tagged union that doesn't
    // structurally overlap this narrow message_update shape at the
    // TS level, so the cast routes through `unknown`.
    //
    // Field-name fix: earlier migration passes assumed the inner
    // stream event lived on `assistantMessageEvent`. pi 0.85 exposes
    // it as `event` (see agent-harness.d.ts::HarnessEventPayload
    // message_update variant). Reading the wrong key meant every
    // text_delta branch became a no-op, so the browser never got
    // `stream_delta` events and the message stayed on '···'.
    // pi-agent-core emits the inner stream event under
    // `assistantMessageEvent` (agent-loop.js). Some versions or
    // wrappers may alias it as `event`. Read whichever exists.
    const raw = event as unknown as Record<string, any>;
    const inner: { type: string; delta?: string; partial?: any; contentIndex?: number; id?: string; toolName?: string } =
      raw.event ?? raw.assistantMessageEvent ?? {};

    if (
      inner.type === "text_delta" &&
      typeof inner.delta === "string"
    ) {
      send({ type: "stream_delta", delta: inner.delta });
    } else if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
      send({ type: "thinking_delta", delta: inner.delta });
    } else if (inner.type === "thinking_end") {
      // thinking_end carries the full thinking content when streaming
      // didn't produce thinking_delta events (e.g. output_item.done
      // arrived with the complete summary). Extract and send it.
      const content = (inner as any).content;
      if (typeof content === "string" && content.length > 0) {
        send({ type: "thinking_delta", delta: content });
      }
    } else if (inner.type === "toolcall_start") {
      // Early tool call notification: the model just started streaming
      // a tool_use block — we know the name but arguments are still
      // flowing.  Push a lightweight event so the UI can render a
      // skeleton chip immediately instead of waiting for the full
      // tool_call event (which fires only after arguments are complete
      // and execution begins).
      const partial = inner.partial;
      const idx = inner.contentIndex ?? -1;
      const block = partial?.content?.[idx];
      if (block && (block.type === "toolCall" || block.type === "tool_use")) {
        send({
          type: "tool_call_pending",
          callId: block.id || "",
          name: block.name || "",
        });
      }
    }
    return;
  }
  if (lowType === "entry_added") {
    // pi 0.85 emits `entry_added` AFTER the entry is durably written
    // to storage. This is the correct hook to forward `message_added`
    // events to the WS client. We used to react to `message_end`, but
    // pi emits that BEFORE the settleOperation() commit that writes
    // the entry — so a synchronous SELECT in message_end always
    // missed the just-generated row, the WS bridge sent nothing, and
    // the browser's STREAMING_ID placeholder never got paired with a
    // real assistant row (streaming visible during reply, entire
    // bubble vanished at stream_end, only visible after refresh).
    // See node_modules/@earendil-works/pi-agent-core/dist/harness/
    // runtime/drive/response.js::publishResponse — events emitted
    // AFTER commit are entry_added + usage; message_end is a lifecycle
    // marker emitted before commit.
    const entry = (event as { entry?: { id?: string; type?: string; message?: { role?: string } } }).entry;
    if (entry && entry.type === "message" && entry.id) {
      const persistedRole = entry.message?.role;
      const row = readBackMessageById(ctx, session.id, entry.id);
      if (row) {
        if (persistedRole === "assistant") {
          onAssistantPersisted(row);
          const wire = toWire(row, wireOpts);
          if (hasVisibleAssistantText(wire)) {
            send({ type: "message_added", message: wire });
          }
        } else if (persistedRole === "user") {
          try {
            markDeliveredFromMessage(ctx, row.content);
          } catch (err) {
            log.warn(
              "[handler] markDeliveredFromMessage failed:",
              err instanceof Error ? err.message : err,
            );
          }
          const userWire = toWire(row, wireOpts);
          log.info(`[handler] user message_added id=${row.id} attachments=${JSON.stringify(userWire.attachments?.map(a => ({path: a.path, mime: a.mimeType})) ?? 'none')}`);
          send({ type: "message_added", message: userWire });
        } else if (persistedRole === "toolResult") {
          send({ type: "message_added", message: toWire(row, wireOpts) });
        }
      }
    }
    return;
  }
  if (lowType === "message_end") {
    // Fallback: if thinking content exists but wasn't streamed via
    // thinking_delta events, send it now as a single chunk.
    const msg = (event as any).message;
    if (msg?.content) {
      for (const c of msg.content) {
        if (c.type === 'thinking' && typeof c.thinking === 'string' && c.thinking.length > 0) {
          send({ type: 'thinking_delta' as any, delta: c.thinking });
        }
      }
    }
    return;
  }

  // Pi's low-level tool events: tool_start fires when the harness
  // begins running a tool, tool_end after it completes. We emit
  // the legacy tianshu chip events around them so the existing UI
  // flow keeps working.
  //
  // pi 0.85 rename: tool_execution_{start,end} → tool_{start,end}
  // (see harness/events.d.ts::HarnessEvent). Missing this rename
  // here left every tool chip stuck at "running" in the UI
  // because tool_result never reached the browser — the assistant
  // message chip is created by text_delta / message_added but
  // it only flips to "done" when a matching tool_result WS event
  // arrives (see chat-store.ts::tianshuWs.on("tool_result")).
  if (lowType === "tool_start") {
    const tc = event as unknown as {
      toolCallId: string;
      toolName: string;
      args: unknown;
    };
    send({
      type: "tool_call",
      callId: tc.toolCallId,
      name: tc.toolName,
      arguments: (tc.args as Record<string, unknown>) ?? {},
    });
    return;
  }
  if (lowType === "tool_end") {
    const te = event as unknown as {
      toolCallId: string;
      toolName: string;
      result:
        | {
            content: Array<{ type: string; text?: string }>;
            // adapter stashes the raw plugin ToolResult here
            // (agent-tool-adapter.ts): { ok, text, data } — where
            // data.mcpUi holds any MCP-UI resources the tool returned.
            details?: { data?: { mcpUi?: unknown } };
          }
        | undefined;
      isError?: boolean;
    };
    const blocks = te.result?.content ?? [];
    const text = blocks
      .map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : ""))
      .join("");
    // Forward any MCP-UI resources so the chat UI can render the
    // interactive iframe. Shape validated on the web side.
    const mcpUi = te.result?.details?.data?.mcpUi;
    const ui = Array.isArray(mcpUi) && mcpUi.length > 0 ? mcpUi : undefined;
    send({
      type: "tool_result",
      callId: te.toolCallId,
      name: te.toolName,
      ok: !te.isError,
      text,
      ...(ui ? { ui } : {}),
    });
    return;
  }

  // Surface stream-level errors as the legacy stream_error so the
  // UI handles them the same way it always has.
  //
  // pi-agent-core encodes LLM failures (401, rate limit, network,
  // anything thrown by the streamFn) by setting stopReason="error"
  // + errorMessage on the final AssistantMessage — then it emits
  // a normal `agent_end`. If we don't introspect agent_end, the
  // server happily reports stream_end with an empty assistant body,
  // the UI re-enables the send button, and the user can't tell
  // why nothing came back. Caught 2026-06-21 on a tenant whose
  // qwen apiKey was placeholder text (`sk-4e8…581e`); dashscope
  // 401'd, pi flagged the assistant with stopReason="error", server
  // returned a silent empty bubble.
  if (lowType === "agent_end") {
    // Same widening story as message_update above.
    const messages = (event as unknown as { messages: AgentMessage[] })
      .messages;
    const last = messages[messages.length - 1];
    if (
      last &&
      last.role === "assistant" &&
      (last.stopReason === "error" || last.stopReason === "aborted")
    ) {
      const reason =
        last.errorMessage ??
        `assistant turn ended with stopReason=${last.stopReason}`;
      send({ type: "stream_error", reason });
      onStreamError();
    }
    return;
  }
  if (lowType === "settled") {
    return;
  }
}

/**
 * Build the retry prompt for the auto-recovery loop after a
 * transient provider error / abort.
 *
 * Bare "please retry" caused endless blind-retry loops when the
 * failing tool was itself the reason for the abort (e.g. a bridge
 * disconnected while a `bridge_*_exec` call was in flight, so the
 * tool_call never returned a tool_result, provider timed out, we
 * blindly told the agent to "retry what you were doing", the agent
 * re-fired the same tool call, and the whole cycle repeated).
 *
 * When we can identify the tool(s) that were being called, name
 * them explicitly and steer the agent toward an environment probe /
 * user-facing failure report instead of re-issuing the exact same
 * call.
 *
 * DATA SOURCES (in preference order):
 *
 *   1. `outstandingToolCalls`: a Map handler.ts maintains from
 *      pi's `tool_execution_start` / `tool_execution_end` events.
 *      Reliable ONLY when execution never got to _end. In practice
 *      pi emits both events as a pair even on aborts, so this map
 *      is almost always empty by the time we get here.
 *
 *   2. `lastAssistantMessageContent`: the full JSON body of the
 *      just-persisted failing assistant message. It contains the
 *      `toolCall` blocks the model was trying to invoke, so we
 *      can name them even when the harness already flushed its
 *      execution-end events. This is the source that actually
 *      catches the bridge-disconnect / mid-call abort scenario
 *      Yu reported.
 *
 * Exported so it can be unit-tested; not intended for external
 * callers.
 */
/**
 * Count recent auto-recovery inbox notes for this session (last 60s).
 * Used to cap the retry loop and prevent infinite recovery cycles.
 */
function countRecentRecoveryNotes(
  ctx: TenantContext,
  sessionId: string,
): number {
  const cutoff = Date.now() - 60_000;
  try {
    const rows = ctx.db
      .prepare(
        `SELECT payload FROM session_inbox
         WHERE target_session_id = ? AND created_at > ?`,
      )
      .all(sessionId, cutoff) as Array<{ payload: string }>;
    return rows.filter((r) => {
      try {
        const m = JSON.parse(r.payload);
        return typeof m.text === "string" && m.text.includes("[auto-recovery");
      } catch { return false; }
    }).length;
  } catch { return 0; }
}

export function buildAutoRecoveryPrompt(
  outstandingToolCalls: ReadonlyMap<string, { name: string }>,
  lastAssistantMessageContent?: string,
): string {
  // Prefer the outstanding map when it has anything at all.
  const outstanding = [...outstandingToolCalls.values()];
  let uniqueNames: string[] = [];
  if (outstanding.length > 0) {
    uniqueNames = [...new Set(outstanding.map((tc) => tc.name))];
  } else if (lastAssistantMessageContent) {
    // Fallback: mine the assistant JSON for toolCall block names.
    uniqueNames = extractToolCallNames(lastAssistantMessageContent);
  }

  if (uniqueNames.length === 0) {
    return (
      "The previous attempt failed with a transient error before any " +
      "tool call could complete. Retry what you were doing — if it " +
      "fails a second time, describe the failure to the user rather " +
      "than looping."
    );
  }

  const namesInline =
    uniqueNames.length === 1
      ? `\`${uniqueNames[0]}\``
      : uniqueNames.map((n) => `\`${n}\``).join(", ");
  return (
    `The previous turn ended with a transient error / abort while the ` +
    `following tool call(s) were being invoked: ${namesInline}. This ` +
    `usually means the tool's backend became unreachable mid-call — ` +
    `e.g. a bridge disconnected, an SSH session dropped, a remote ` +
    `process crashed, or the network stalled. Do NOT blindly re-issue ` +
    `the same call as your first move; that just re-triggers the same ` +
    `failure and leaves more orphaned tool_call entries in the history. ` +
    `Instead: (1) probe environment state with a small, safe call first ` +
    `(e.g. a trivial command, a directory listing, or a health check ` +
    `on the same bridge/tool); (2) if the probe succeeds, resume with ` +
    `corrected arguments; (3) if the probe fails or the tool is ` +
    `fundamentally unavailable, stop retrying and tell the user what ` +
    `failed so they can fix the environment.`
  );
}

/**
 * Extract unique `toolCall` block names from a persisted assistant
 * message JSON. Best-effort — returns [] on any parse failure so
 * the caller can fall back to the generic retry prompt.
 *
 * Exported for tests only.
 */
export function extractToolCallNames(assistantMessageJson: string): string[] {
  try {
    const parsed = JSON.parse(assistantMessageJson) as {
      content?: Array<{ type?: string; name?: string }>;
    };
    if (!Array.isArray(parsed?.content)) return [];
    const names: string[] = [];
    for (const block of parsed.content) {
      if (block && block.type === "toolCall" && typeof block.name === "string") {
        names.push(block.name);
      }
    }
    return [...new Set(names)];
  } catch {
    return [];
  }
}

/** Read one persisted message row by its exact id. pi 0.85 message_end
 *  events carry `entryId` on the wire; using it avoids the race where
 *  readBackLatestMessage(role) picks up an unrelated older row (or a
 *  concurrent siblings turn's row). */
function readBackMessageById(
  ctx: TenantContext,
  sessionId: string,
  id: string,
): ChatMessage | null {
  const row = ctx.db
    .prepare<
      [string, string],
      {
        id: string;
        session_id: string;
        role: ChatMessage["role"];
        content: string;
        created_at: number;
        turn_number?: number | null;
      }
    >(
      `SELECT id, session_id, role, content, created_at, turn_number
       FROM messages
       WHERE session_id = ? AND id = ? AND entry_type IN ('message', 'fork_tail')
       LIMIT 1`,
    )
    .get(sessionId, id);
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
    turnNumber: row.turn_number ?? null,
  };
}

/** Read the most recently persisted message of a given role from
 *  `messages`. Used by the WS bridge to pick up the row the harness
 *  just wrote (so we can `toWire` it for the client). */
function readBackLatestMessage(
  ctx: TenantContext,
  sessionId: string,
  role: "user" | "assistant" | "tool",
): ChatMessage | null {
  const row = ctx.db
    .prepare<
      [string, string],
      {
        id: string;
        session_id: string;
        role: ChatMessage["role"];
        content: string;
        created_at: number;
        turn_number?: number | null;
      }
    >(
      `SELECT id, session_id, role, content, created_at, turn_number
       FROM messages
       WHERE session_id = ? AND role = ? AND entry_type IN ('message', 'fork_tail')
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(sessionId, role);
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
    turnNumber: row.turn_number ?? null,
  };
}

/**
 * Retry helper. A failed / interrupted turn leaves the user's prompt
 * as the transcript tail (the assistant reply never completed, or is
 * a partial). To resume WITHOUT duplicating the user message, we:
 *   1. find the trailing turn (from the leaf back to — but not
 *      including — the last COMPLETED assistant reply),
 *   2. confirm it contains a user message (else nothing to resume),
 *   3. delete those trailing entries and re-point the session leaf at
 *      the prior completed entry,
 *   4. return the user message text so the caller re-runs it via a
 *      single fresh `prompt()`.
 * Net effect: history keeps exactly one user message for the turn.
 *
 * Returns null when there's nothing resumable (e.g. the last turn
 * actually completed, or the session is empty) — the caller then ends
 * the stream cleanly instead of erroring.
 */
export function takeResumableUserPrompt(
  ctx: TenantContext,
  sessionId: string,
): string | null {
  // Pull the message chain newest-first. entry_type='message' skips
  // compaction/system tree entries; we only reason about turns.
  const rows = ctx.db
    .prepare<
      [string],
      {
        id: string;
        role: ChatMessage["role"];
        content: string;
      }
    >(
      `SELECT id, role, content
         FROM messages
        WHERE session_id = ? AND entry_type IN ('message', 'fork_tail')
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(sessionId);
  if (rows.length === 0) return null;

  // Walk newest-first, collecting the trailing turn's entries until we
  // reach a SUCCESSFULLY-COMPLETED assistant reply (= the previous
  // turn's end). An assistant row whose persisted message carries
  // stopReason "error"/"aborted" is a failed partial (e.g. the
  // provider "terminated" the stream mid-sentence) — it belongs to the
  // trailing failed turn and must be dropped, NOT treated as a
  // completion boundary. Missing that was why a terminated turn never
  // resumed: takeResumableUserPrompt saw the partial text, called it
  // "done", and refused to retry.
  const toDelete: string[] = [];
  let userText: string | null = null;
  let newLeafId: string | null = null;
  for (const row of rows) {
    if (
      row.role === "assistant" &&
      row.content.trim().length > 0 &&
      !assistantRowFailed(row.content)
    ) {
      // Boundary: previous turn's completed reply. Stop; this becomes
      // the new leaf.
      newLeafId = row.id;
      break;
    }
    // Part of the trailing (failed) turn — includes failed/partial
    // assistant rows and tool rows.
    toDelete.push(row.id);
    if (row.role === "user" && userText === null) {
      // The user prompt we'll resume (first user seen scanning back).
      // CRITICAL: user rows are stored as a full AgentMessage JSON
      // ({"role":"user","content":[{"type":"text","text":"…"}]}).
      // We must extract the PLAIN TEXT here — re-running prompt() with
      // the raw JSON string would re-serialize it into another
      // AgentMessage, nesting the JSON one layer deeper on every
      // retry (the "repeated JSON messages" bug). Legacy rows may be
      // plain text; extractUserText handles both.
      userText = extractUserText(row.content);
    }
  }
  if (userText === null) return null; // nothing to resume

  // Drop the dangling turn and re-point the leaf at the prior entry.
  const tx = ctx.db.transaction(() => {
    const del = ctx.db.prepare<[string], unknown>(
      `DELETE FROM messages WHERE id = ?`,
    );
    for (const id of toDelete) del.run(id);
    ctx.db
      .prepare<[string | null, string], unknown>(
        `UPDATE sessions SET leaf_id = ? WHERE id = ?`,
      )
      .run(newLeafId, sessionId);
  });
  tx();
  return userText;
}

/** Extract the plain user text from a persisted user row. Rows are
 *  stored as a full AgentMessage JSON
 *  ({"role":"user","content":[{"type":"text","text":"…"}], …}); we
 *  concat the text blocks. Legacy rows may already be plain text —
 *  return them as-is. This MUST be used before re-running prompt() on
 *  a resumed turn, else the raw JSON gets re-wrapped into a new
 *  AgentMessage and nests one layer deeper each retry. */
/** Extract decision hint text from <!--decision-hint:...--> comment in message text. */
function extractDecisionHintFromText(text: string): string | null {
  const re = /<!--decision-hint:([\s\S]*?)-->/;
  const match = re.exec(text);
  return match ? match[1] : null;
}

/**
 * Strip internal persisted decision-model HTML comments
 * (`<!--decision-hint:...-->`, `<!--decision-route:{...}-->`,
 * `<!--decision-tools:{...}-->`) so they never leak to the LLM.
 */
export function stripDecisionComments(text: string): string {
  if (!text.includes("<!--decision-")) return text;
  return text
    .replace(/<!--decision-hint:[\s\S]*?-->/g, "")
    .replace(/<!--decision-route:\{[\s\S]*?\}-->/g, "")
    .replace(/<!--decision-tools:\{[\s\S]*?\}-->/g, "");
}

/**
 * Pure, non-mutating pass over provider messages before an LLM call:
 *   1. Strips persisted `<!--decision-*-->` metadata comments from EVERY
 *      user message (both historical turns and the latest turn, regardless
 *      of whether a `decision-hint` was present).
 *   2. Prepends transient per-turn context (`turnTimeContext`, `wikiHint`,
 *      and any extracted `decision-hint`) onto the latest user message's
 *      content rather than splicing a second consecutive `role: "user"`
 *      message - keeping strict user/assistant alternation intact and
 *      allowing the system prompt to remain byte-stable for KV caching.
 */
export function transformUserMessagesForProvider(
  messages: readonly Message[],
  opts: {
    turnTimeContext?: string;
    wikiHint?: string;
  } = {},
): Message[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return [...messages];

  return messages.map((msg, idx) => {
    if (msg.role !== "user") return msg;
    const isLatest = idx === lastUserIdx;
    const content = msg.content;

    if (typeof content === "string") {
      const hint = isLatest ? extractDecisionHintFromText(content) : null;
      const cleaned = stripDecisionComments(content);
      if (!isLatest) {
        return cleaned === content ? msg : { ...msg, content: cleaned };
      }
      const prefixes = [
        opts.turnTimeContext,
        opts.wikiHint,
        hint,
      ].filter((s): s is string => Boolean(s && s.trim()));
      const nextContent =
        prefixes.length > 0
          ? cleaned
            ? `${prefixes.join("\n\n")}\n\n${cleaned}`
            : prefixes.join("\n\n")
          : cleaned;
      return nextContent === content ? msg : { ...msg, content: nextContent };
    }

    if (Array.isArray(content)) {
      let extractedHint: string | null = null;
      let anyChanged = false;
      const cleanedParts = content.map((part) => {
        if (
          part &&
          typeof part === "object" &&
          part.type === "text" &&
          typeof part.text === "string"
        ) {
          if (isLatest && !extractedHint) {
            extractedHint = extractDecisionHintFromText(part.text);
          }
          const cleaned = stripDecisionComments(part.text);
          if (cleaned !== part.text) {
            anyChanged = true;
            return { ...part, text: cleaned };
          }
        }
        return part;
      });

      if (!isLatest) {
        return anyChanged ? { ...msg, content: cleanedParts } : msg;
      }

      const prefixes = [
        opts.turnTimeContext,
        opts.wikiHint,
        extractedHint,
      ].filter((s): s is string => Boolean(s && s.trim()));

      if (prefixes.length === 0) {
        return anyChanged ? { ...msg, content: cleanedParts } : msg;
      }

      const prefixBlock = prefixes.join("\n\n");
      const firstTextIdx = cleanedParts.findIndex(
        (part) =>
          part &&
          typeof part === "object" &&
          part.type === "text" &&
          typeof part.text === "string",
      );
      let nextParts: typeof cleanedParts;
      if (firstTextIdx >= 0) {
        const target = cleanedParts[firstTextIdx] as { type: "text"; text: string };
        nextParts = [...cleanedParts];
        nextParts[firstTextIdx] = {
          ...target,
          text: target.text
            ? `${prefixBlock}\n\n${target.text}`
            : prefixBlock,
        };
      } else {
        nextParts = [
          { type: "text", text: prefixBlock } as (typeof cleanedParts)[number],
          ...cleanedParts,
        ];
      }
      return { ...msg, content: nextParts };
    }

    return msg;
  });
}

function extractUserText(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return content; // legacy plain-text row
  }
  try {
    const parsed = JSON.parse(content) as {
      role?: string;
      content?: Array<{ type?: string; text?: string }> | string;
    };
    if (typeof parsed.content === "string") return parsed.content;
    if (Array.isArray(parsed.content)) {
      const text = parsed.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("");
      // If there were only non-text blocks (e.g. images), fall back to
      // empty string rather than the raw JSON.
      return text;
    }
    return content;
  } catch {
    return content; // not JSON after all — treat as plain text
  }
}

/** True iff a persisted assistant row's JSON carries a failure
 *  stopReason ("error" / "aborted"). Such a row is a partial/aborted
 *  reply, not a completed turn. Non-JSON or missing stopReason → not
 *  failed (treat as a normal completed reply). */
function assistantRowFailed(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { stopReason?: string };
    return parsed.stopReason === "error" || parsed.stopReason === "aborted";
  } catch {
    return false;
  }
}

/** Build a `ToWireOpts` bound to the current tenant config. The
 *  resolver lets `toWire` stamp `meta.contextWindow` on every
 *  assistant row without each caller having to do the lookup. */
function makeWireOpts(ctx: TenantContext): ToWireOpts {
  return {
    contextWindowFor: (modelId: string) => {
      const info = findModel(ctx.config, modelId);
      return info?.contextWindow;
    },
  };
}

/** Sentinel thrown to bail out of the turn after the pre-prompt
 *  over-window guard has already sent an actionable error. The
 *  prompt catch treats it as a no-op (no stream_error, no recovery
 *  spawn) so we don't double-report or kick off recovery for a turn
 *  we deliberately declined to run. */
class HandledTurnAbort extends Error {
  constructor() {
    super("turn aborted: handled pre-prompt");
    this.name = "HandledTurnAbort";
  }
}

/**
 * Legacy fork+summarise fallback for the case pi 0.80's
 * `harness.compact()` can't help: the branch is over the window but
 * `prepareCompaction` finds no cut point (tail is already a
 * compaction entry). Unlike harness.compact(), `compactSession`
 * summarises the DB message log and forks a NEW active session
 * seeded with the summary — so it always frees space regardless of
 * cut-point rules.
 *
 * Returns true if it forked a fresh, smaller session (caller should
 * retry the turn against it), false if it couldn't (too little to
 * summarise) so the caller surfaces the over-window error instead.
 *
 * On a fresh fork we emit `history_compacted` + a history refresh so
 * the UI swaps to the new session before the retry runs.
 */
async function runOverWindowForkFallback(args: {
  ctx: TenantContext;
  userId: string;
  session: ChatSession;
  modelInfo: ResolvedModelInfo;
  signal: AbortSignal;
  send: (msg: ServerMsg) => void;
}): Promise<boolean> {
  const { ctx, userId, session, modelInfo, signal, send } = args;
  const { messages, rows } = loadAgentHistoryForSession(ctx, session.id, {
    api: modelInfo.api,
    provider: modelInfo.providerId,
    model: modelInfo.modelId,
  });
  if (messages.length === 0) return false;
  try {
    const result = await compactSession({
      ctx,
      userId,
      oldSession: session,
      pi: messages,
      rows,
      modelInfo,
      signal,
    });
    send({
      type: "history_compacted",
      reason: "auto",
      oldSessionId: result.oldSessionId,
      newSessionId: result.newSession.id,
      summarisedCount: result.summarisedCount,
      keptCount: result.keptCount,
      durationMs: result.durationMs,
    });
    const page = listMessagesForUserPage(ctx, userId);
    send({
      type: "history",
      activeSessionId: result.newSession.id,
      messages: page.messages.map((m) => toWire(m, makeWireOpts(ctx))),
      hasMore: page.hasMore,
    });

    return true;
  } catch (err) {
    // CompactSkippedError (nothing to summarise) or any other failure:
    // report nothing here; the caller's over-window guard will send a
    // single clear error.
    if (!(err instanceof CompactSkippedError)) {
      log.warn(
        `[handler] over-window fork fallback failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return false;
  }
}

async function maybeAutoCompact(args: {
  ctx: TenantContext;
  session: ChatSession;
  piSession: PiSession;
  harness: AgentHarness;
  lane: AgentLane;
  context: PiHarnessContext;
  modelInfo: ResolvedModelInfo;
  send: (msg: ServerMsg) => void;
  onSuccessRefresh: () => void;
  compactionSettings?: CompactionSettings;
}): Promise<void> {
  const { ctx, session, piSession, harness, lane, context, modelInfo, send, onSuccessRefresh, compactionSettings } = args;
  const decision = await tryAutoCompact({
    piSession,
    harness,
    lane,
    context,
    contextWindow: modelInfo.contextWindow,
    settings: compactionSettings,
  });
  if (decision.error) {
    // Auto-compact failure is non-fatal: the turn already completed.
    // Log it but don't send stream_error (that would set isStreaming=false
    // and trigger auto-retry, which is wrong for a post-turn compaction).
    log.warn(`auto-compact failed: ${decision.error} (non-fatal)`);
    return;
  }
  if (!decision.compacted) return;

  // Fork session (same as v0.86.2): old session → status='compacted',
  // new session gets summary + kept tail. ensureActiveSession returns
  // the new one on restart, so no full-history reload.
  if (decision.summary) {
    try {
      const result = forkWithSummary({
        ctx,
        userId: session.userId,
        oldSession: session,
        summary: decision.summary,
        keptCount: decision.keptCount ?? 0,
        summarisedCount: decision.summarisedCount ?? 0,
      });
      log.info(`compact fork: old=${session.id} new=${result.newSession.id} (${decision.summarisedCount} summarised, ${decision.keptCount} kept)`);

      send({
        type: "history_compacted",
        reason: "auto",
        oldSessionId: session.id,
        newSessionId: result.newSession.id,
        summarisedCount: decision.summarisedCount ?? 0,
        keptCount: decision.keptCount ?? 0,
        durationMs: 0,
        tokensBefore: decision.tokensBefore,
      });
      onSuccessRefresh();
    } catch (err) {
      log.warn(`compact fork failed:`, err);
    }
  } else {
    log.warn(`auto-compact succeeded but no summary available — no fork`);
    send({
      type: "history_compacted",
      reason: "auto",
      oldSessionId: session.id,
      newSessionId: session.id,
      summarisedCount: decision.summarisedCount ?? 0,
      keptCount: decision.keptCount ?? 0,
      durationMs: 0,
      tokensBefore: decision.tokensBefore,
    });
    onSuccessRefresh();
  }
}

async function runManualCompact(args: {
  ctx: TenantContext;
  userId: string;
  send: (msg: ServerMsg) => void;
  modelId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, userId, send, modelId, signal } = args;
  const session = ensureActiveSession(ctx, userId);
  // Model resolution: explicit modelId > models.compaction.model > default
  const compactionModelId = ctx.config.models?.compaction?.model;
  const modelInfo =
    (modelId ? findModel(ctx.config, modelId) : undefined) ??
    (compactionModelId ? findModel(ctx.config, compactionModelId) : undefined) ??
    getDefaultModel(ctx.config);
  if (!modelInfo) {
    send({ type: "stream_error", reason: "no models configured" });
    return;
  }
  log.info(`/compact using model: ${modelInfo.providerId}/${modelInfo.modelId}`);

  // Use tianshu's own compactSession which calls the LLM to generate
  // a summary, then forks a new session with the summary divider +
  // kept tail. This bypasses pi's lane.compact() whose harness-adapter
  // shim only mutates in-memory state without persisting to the DB.
  log.info(`/compact loading history for session=${session.id}`);
  const { messages, rows } = loadAgentHistoryForSession(ctx, session.id, {
    api: modelInfo.api,
    provider: modelInfo.providerId,
    model: modelInfo.modelId,
  });
  log.info(`/compact loaded ${messages.length} messages, ${rows.length} rows for session=${session.id}`);
  if (messages.length === 0) {
    send({ type: "stream_error", reason: "nothing to compact (no messages yet)" });
    return;
  }

  try {
    const result = await compactSession({
      ctx,
      userId,
      oldSession: session,
      pi: messages,
      rows,
      modelInfo,
      signal,
    });

    send({
      type: "history_compacted",
      reason: "manual",
      oldSessionId: result.oldSessionId,
      newSessionId: result.newSession.id,
      summarisedCount: result.summarisedCount,
      keptCount: result.keptCount,
      durationMs: result.durationMs,
    });
    // Refresh so the UI shows the summary divider + remaining messages.
    const page = listMessagesForUserPage(ctx, userId);
    send({
      type: "history",
      activeSessionId: result.newSession.id,
      messages: page.messages.map((m) => toWire(m, makeWireOpts(ctx))),
      hasMore: page.hasMore,
    });
  } catch (err) {
    if (err instanceof CompactSkippedError || isNothingToCompact(err)) {
      send({
        type: "stream_error",
        reason: "nothing to compact (nothing new since last compaction)",
      });
      return;
    }
    send({
      type: "stream_error",
      reason: `compact failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// /recompact: re-summarise the parent compacted session
// ---------------------------------------------------------------------------
async function runRecompact(args: {
  ctx: TenantContext;
  userId: string;
  send: (msg: ServerMsg) => void;
  modelId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, userId, send, modelId, signal } = args;

  const session = ensureActiveSession(ctx, userId);

  const compactionModelId = ctx.config.models?.compaction?.model;
  const modelInfo =
    (modelId ? findModel(ctx.config, modelId) : undefined) ??
    (compactionModelId ? findModel(ctx.config, compactionModelId) : undefined) ??
    getDefaultModel(ctx.config);
  if (!modelInfo) {
    send({ type: "stream_error", reason: "no models configured" });
    return;
  }

  log.info(`/recompact using model: ${modelInfo.providerId}/${modelInfo.modelId}`);

  try {
    const result = await recompactParentSession({
      ctx,
      userId,
      currentSession: session,
      modelInfo,
      loadHistory: (sessionId) => loadAgentHistoryForSession(ctx, sessionId, {
        api: modelInfo.api,
        provider: modelInfo.providerId,
        model: modelInfo.modelId,
      }),
      signal,
    });

    log.info(
      `/recompact done: parent=${result.parentSessionId}, ` +
      `summary=${result.summary.length} chars, ${result.durationMs}ms`,
    );

    // Signal completion — reuse history_compacted so the client
    // resets isCompacting and shows the notice banner.
    send({
      type: "history_compacted",
      reason: "manual",
      oldSessionId: result.parentSessionId,
      newSessionId: session.id,
      summarisedCount: 0,
      keptCount: 0,
      durationMs: result.durationMs,
    });
    // Push refreshed history so the UI picks up the new summary text.
    const page = listMessagesForUserPage(ctx, userId);
    send({
      type: "history",
      activeSessionId: session.id,
      messages: page.messages.map((m) => toWire(m, makeWireOpts(ctx))),
      hasMore: page.hasMore,
    });
  } catch (err) {
    if (err instanceof RecompactError) {
      send({ type: "stream_error", reason: err.message });
      return;
    }
    send({
      type: "stream_error",
      reason: `recompact failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Session chain: walk parent_id links to build the compact history
// ---------------------------------------------------------------------------
function getSessionChain(
  ctx: TenantContext,
  userId: string,
): {
  id: string;
  status: string;
  createdAt: number;
  endedAt: number | null;
  summaryPreview: string | null;
  summaryFull: string | null;
  messageCount: number;
}[] {
  const active = ensureActiveSession(ctx, userId);
  const chain: {
    id: string;
    status: string;
    createdAt: number;
    endedAt: number | null;
    summaryPreview: string | null;
    summaryFull: string | null;
    messageCount: number;
  }[] = [];

  let currentId: string | null = active.parentId;
  // Walk up to 50 parents to avoid infinite loops on corrupt data
  let safety = 50;
  while (currentId && safety-- > 0) {
    const row = ctx.db
      .prepare<
        [string],
        {
          id: string;
          status: string;
          parent_id: string | null;
          compacted_summary: string | null;
          created_at: number;
          ended_at: number | null;
        }
      >(
        `SELECT id, status, parent_id, compacted_summary, created_at, ended_at
         FROM sessions WHERE id = ?`,
      )
      .get(currentId);
    if (!row) break;

    const msgStats = ctx.db
      .prepare<[string], { cnt: number; first_at: number | null; last_at: number | null }>(
        `SELECT COUNT(*) as cnt, MIN(created_at) as first_at, MAX(created_at) as last_at
         FROM messages
         WHERE session_id = ? AND (entry_type IS NULL OR entry_type = 'message')`,
      )
      .get(row.id);

    const summary = row.compacted_summary;
    chain.push({
      id: row.id,
      status: row.status,
      createdAt: msgStats?.first_at ?? row.created_at,
      endedAt: msgStats?.last_at ?? row.ended_at,
      summaryPreview: summary ? summary.slice(0, 500) : null,
      summaryFull: summary,
      messageCount: msgStats?.cnt ?? 0,
    });
    currentId = row.parent_id;
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Recompact a specific session in the chain
// ---------------------------------------------------------------------------
async function runRecompactTarget(args: {
  ctx: TenantContext;
  userId: string;
  targetSessionId: string;
  send: (msg: ServerMsg) => void;
  modelId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const { ctx, userId, targetSessionId, send, modelId, signal } = args;

  const compactionModelId = ctx.config.models?.compaction?.model;
  const modelInfo =
    (modelId ? findModel(ctx.config, modelId) : undefined) ??
    (compactionModelId ? findModel(ctx.config, compactionModelId) : undefined) ??
    getDefaultModel(ctx.config);
  if (!modelInfo) {
    send({ type: "stream_error", reason: "no models configured" });
    return;
  }

  log.info(`recompact target=${targetSessionId} model=${modelInfo.providerId}/${modelInfo.modelId}`);

  const activeSession = ensureActiveSession(ctx, userId);

  // Verify the target session exists and is compacted
  const target = ctx.db
    .prepare<[string], { id: string; status: string }>(
      `SELECT id, status FROM sessions WHERE id = ?`,
    )
    .get(targetSessionId);

  if (!target) {
    send({ type: "stream_error", reason: `session ${targetSessionId} not found` });
    return;
  }
  if (target.status !== "compacted") {
    send({ type: "stream_error", reason: `session is '${target.status}', not 'compacted'` });
    return;
  }

  // Find the direct child — that's where the summary of `target` lives
  const child = ctx.db
    .prepare<[string], { id: string; status: string }>(
      `SELECT id, status FROM sessions WHERE parent_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(targetSessionId);

  if (!child) {
    send({ type: "stream_error", reason: "target session has no child to update" });
    return;
  }

  // Load messages from target session using the proper deserializer
  const { messages: piMessages } = loadAgentHistoryForSession(ctx, targetSessionId, {
    api: modelInfo.api,
    provider: modelInfo.providerId,
    model: modelInfo.modelId,
  });

  if (piMessages.length === 0) {
    send({ type: "stream_error", reason: "target session has no messages to re-summarise" });
    return;
  }

  try {
    const { summary, durationMs } = await summarise(
      piMessages,
      modelInfo,
      signal,
      ctx.config.models?.resilience,
    );

    // Update the target's compacted_summary
    ctx.db
      .prepare<[string, string], unknown>(
        `UPDATE sessions SET compacted_summary = ? WHERE id = ?`,
      )
      .run(summary, targetSessionId);

    // Update the summary message in the direct child session
    const now = Date.now();
    const newContent = `[Conversation summary \u2014 generated at ${new Date(now).toISOString()}]\n\n${summary}`;

    const existingSummary = ctx.db
      .prepare<[string], { id: string }>(
        `SELECT id FROM messages
         WHERE session_id = ? AND role = 'assistant'
           AND content LIKE '[Conversation summary%'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(child.id);

    if (existingSummary) {
      ctx.db
        .prepare<[string, string], unknown>(
          `UPDATE messages SET content = ? WHERE id = ?`,
        )
        .run(newContent, existingSummary.id);
    }

    log.info(
      `recompact done: target=${targetSessionId} child=${child.id} ` +
      `summary=${summary.length} chars, ${durationMs}ms`,
    );

    // Signal completion — reset isCompacting on the client
    send({
      type: "history_compacted",
      reason: "manual",
      oldSessionId: targetSessionId,
      newSessionId: child.id,
      summarisedCount: piMessages.length,
      keptCount: 0,
      durationMs,
    });

    // Only refresh history if the child IS the active session
    // (otherwise the active session's messages didn't change)
    if (child.id === activeSession.id) {
      const page = listMessagesForUserPage(ctx, userId);
      send({
        type: "history",
        activeSessionId: activeSession.id,
        messages: page.messages.map((m) => toWire(m, makeWireOpts(ctx))),
        hasMore: page.hasMore,
      });
    }

    // Refresh the chain so the picker shows the updated summary
    const chain = getSessionChain(ctx, userId);
    send({ type: "session_chain", sessions: chain });
  } catch (err) {
    send({
      type: "stream_error",
      reason: `recompact failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/**
 * Load skills shipped with the host repo (under `<repoRoot>/skills/`).
 * These are surfaced to every tenant alongside plugin-contributed
 * skills. Any with `when:` predicates are filtered later by
 * `filterSkillsForTenant`.
 *
 * Result is cached per process — host skills are read-only at
 * runtime, no need to re-stat per request.
 */
let hostSkillsCache: LoadedSkill[] | null = null;
export function loadHostSkills(): LoadedSkill[] {
  if (hostSkillsCache) return hostSkillsCache;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/chat/handler.js → ../../../skills, source/chat/handler.ts
  // → ../../../skills. Either way, three levels up gets us to the
  // server package root, which contains a `skills/` dir at build
  // time. We override via TIANSHU_HOST_SKILLS_DIR for tests.
  const fromEnv = process.env.TIANSHU_HOST_SKILLS_DIR;
  const skillsDir = fromEnv
    ? path.resolve(fromEnv)
    : path.resolve(here, "..", "..", "skills");
  if (!fs.existsSync(skillsDir)) {
    hostSkillsCache = [];
    return hostSkillsCache;
  }
  // Treat host skills as if they came from a synthetic `tianshu`
  // plugin so log lines and plugin-id-derived names stay readable.
  const contributions = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".md"))
    .map((d) => ({ id: d.name.replace(/\.md$/, ""), path: d.name }));
  const result = loadSkillsForPlugin({
    pluginId: "tianshu",
    pluginDir: skillsDir,
    contributions,
  });
  for (const f of result.failures) {
    // eslint-disable-next-line no-console
    log.warn(
      `[host-skills] ${f.source.contributionId} (${f.filePath}): ${f.reason}`,
    );
  }
  hostSkillsCache = result.skills;
  return hostSkillsCache;
}

// re-exported here so server/index.ts only imports from one barrel.
export type { ChatMessage };

/**
 * Collect all toolDisplay entries from active plugins for a tenant.
 * Returns a flat array ready to ship over the WS `connected` event.
 */
function collectToolDisplay(
  pluginRegistry: import("../core/plugins/registry.js").PluginRegistry | undefined,
  tenantId: string,
): import("./ws-protocol.js").WireToolDisplay[] {
  if (!pluginRegistry) return [];
  const out: import("./ws-protocol.js").WireToolDisplay[] = [];
  for (const entry of pluginRegistry.listForTenant(tenantId)) {
    if (entry.state !== "active") continue;
    const displays = entry.manifest.contributes?.toolDisplay;
    if (!displays || displays.length === 0) continue;
    for (const d of displays) {
      out.push({
        tool: d.tool,
        ...(d.input ? { input: d.input } : {}),
        ...(d.output ? { output: d.output } : {}),
      });
    }
  }
  return out;
}

function emptyHostCapabilities(): import("../core/plugins/registry.js").HostCapabilityHandle {
  return {
    get: () => undefined,
    has: () => false,
  };
}

function makeLogger(
  tenantId: string,
  userId: string,
  _send: (msg: ServerMsg) => void,
): import("@tianshu-ai/plugin-sdk").PluginLogger {
  // Tools log to the server console for now; future PR can route
  // structured tool logs to the chat UI as separate events.
  const prefix = `[tenant:${tenantId}][user:${userId}][tool]`;
  return {
    info: (msg, meta) => log.info(`${prefix} ${msg}`, meta ?? ""),
    warn: (msg, meta) => log.warn(`${prefix} ${msg}`, meta ?? ""),
    error: (msg, meta) => log.error(`${prefix} ${msg}`, meta ?? ""),
  };
}

// ─── Context sanitizer ────────────────────────────────────────────────
//
// Filters out orphaned toolResult messages whose toolCallId doesn't
// match any tool_use in a prior assistant message. This can happen
// after compaction summarises the assistant message containing the
// tool_use but leaves the toolResult. Without this filter, Anthropic
// (and others) reject the request with a 400.

function filterOrphanedToolResults(
  entries: readonly Entry[],
): readonly Entry[] {
  // Collect all toolCall ids from assistant messages.
  const toolUseIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const msg = (entry as { message: { role: string; content?: unknown[] } }).message;
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as { type?: string; id?: string; toolCallId?: string };
      if (p.type === "toolCall" || p.type === "tool_use") {
        if (p.id) toolUseIds.add(p.id);
        if (p.toolCallId) toolUseIds.add(p.toolCallId);
      }
    }
  }

  // Filter out toolResult entries whose toolCallId isn't in the set.
  let removed = 0;
  const result = entries.filter((entry) => {
    if (entry.type !== "message") return true;
    const msg = (entry as { message: { role: string; toolCallId?: string; content?: unknown[] } }).message;
    if (msg.role !== "toolResult") return true;
    // toolCallId is directly on the message for pi-ai's ToolResultMessage
    if (msg.toolCallId) {
      if (!toolUseIds.has(msg.toolCallId)) {
        removed++;
        return false;
      }
      return true;
    }
    return true;
  });
  if (removed > 0) {
    log.info(`[chat] filterOrphanedToolResults: removed ${removed} orphaned tool_result(s), kept ${result.length}/${entries.length} entries, toolUseIds=${toolUseIds.size}`);
  }
  return result;
}

/**
 * Purge orphaned toolResult rows from the DB. An orphaned toolResult
 * is one whose toolCallId doesn't match any toolCall id in any
 * assistant message in the same session. This can happen after abort
 * truncates an assistant message mid-stream.
 *
 * Returns the number of rows deleted.
 */
function purgeOrphanedToolResults(ctx: TenantContext, sessionId: string): number {
  // Collect all toolCall ids from assistant messages in this session.
  const rows = ctx.db
    .prepare<[string], { id: string; role: string; content: string }>(
      `SELECT id, role, content FROM messages WHERE session_id = ? ORDER BY created_at ASC`,
    )
    .all(sessionId);

  const toolUseIds = new Set<string>();
  const orphanRowIds: string[] = [];

  for (const row of rows) {
    if (row.role === "assistant") {
      try {
        const parsed = JSON.parse(row.content);
        const content = parsed.content ?? parsed;
        if (Array.isArray(content)) {
          for (const part of content) {
            // pi stores as "toolCall", Anthropic wire format as "tool_use"
            if ((part.type === "toolCall" || part.type === "tool_use") && (part.id || part.toolCallId)) {
              toolUseIds.add(part.id ?? part.toolCallId);
            }
          }
        }
      } catch { /* malformed content, skip */ }
    }
  }

  for (const row of rows) {
    // DB stores role as 'tool', content JSON has role: 'toolResult'
    if (row.role !== "tool") continue;
    try {
      const parsed = JSON.parse(row.content);
      // pi stores as "toolCallId", Anthropic wire as "tool_use_id"
      const tcId = parsed.toolCallId ?? parsed.tool_use_id ?? "";
      // Empty or non-matching toolCallId → orphan. Empty ids come
      // from stub rows or truncated streams and always mismatch.
      if (!tcId || !toolUseIds.has(tcId)) {
        orphanRowIds.push(row.id);
      }
    } catch { /* skip */ }
  }

  if (orphanRowIds.length === 0) return 0;

  // Delete orphans and fix parent_id chain.
  const del = ctx.db.prepare(`DELETE FROM messages WHERE id = ?`);
  const fixParent = ctx.db.prepare(
    `UPDATE messages SET parent_id = ? WHERE parent_id = ?`,
  );
  const getParent = ctx.db.prepare<[string], { parent_id: string | null }>(
    `SELECT parent_id FROM messages WHERE id = ?`,
  );

  const tx = ctx.db.transaction(() => {
    for (const id of orphanRowIds) {
      const row = getParent.get(id);
      const parentId = row?.parent_id ?? null;
      // Repoint any children of this orphan to its parent.
      fixParent.run(parentId, id);
      del.run(id);
    }
  });
  tx();

  log.info(
    `[handler] purgeOrphanedToolResults: deleted ${orphanRowIds.length} orphan(s) from session ${sessionId}`,
  );
  return orphanRowIds.length;
}


