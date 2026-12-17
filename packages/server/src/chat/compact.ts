// Conversation compaction.
//
// Two paths share the same LLM-summarisation core:
//
//   1. Auto-compact: kicked off before each turn when the projected
//      input tokens exceed `contextWindow * COMPACT_THRESHOLD` of the
//      active model.
//   2. Manual `/compact` slash command from the user.
//
// In both cases we:
//   1. Pick a tail of recent turns to keep verbatim.
//   2. Hand everything older to the active LLM with the SUMMARY_PROMPT
//      and let it produce one structured note.
//   3. Mark the OLD session `status='compacted'`, stash the summary on
//      `compacted_summary`.
//   4. Fork a new session under the same user, `parent_id` pointing
//      at the old one (per ADR-0001 §5: the chain is queryable, no
//      messages get deleted).
//   5. Seed the new session with a [history summary] user message and
//      an "understood" assistant ack, then re-add the kept tail.
//
// The old session's messages stay on disk untouched. The chat hot
// path uses `ensureActiveSession` which only returns the newly-forked
// active session, so future LLM calls see only the shorter history.

// pi 0.80: the global complete*/stream* dispatch moved behind the
// `/compat` entrypoint (the bare package now exposes the
// createModels()/createProvider() runtime). Types stay on the bare
// package — they are identical and re-exported by compat anyway.
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type {
  AssistantMessage,
  Context,
  Message,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";

import type { TenantContext } from "../core/index.js";
import {
  buildModel,
  resolveApiKey,
  type ResolvedModelInfo,
} from "../core/index.js";
import type { ModelResilienceConfig } from "../core/config.js";
import { resolveResilience, retryCompletion } from "../core/model-retry.js";
import { createLogger } from "../setup/logger.js";
import { appendMessage } from "./messages.js";

const log = createLogger("compact");
import type { ChatMessage, ChatSession } from "./messages.js";

/** Trigger threshold: compact when estimated input ≥ this fraction
 *  of the active model's context window. Per Yu's call (2026-06-05). */
export const COMPACT_THRESHOLD = 0.5;

/** Minimum number of messages to keep verbatim at the tail. */
const KEEP_TAIL_MIN = 2;

/** Minimum messages required before we allow compaction. Prevents
 *  re-compacting a freshly forked session where the only content is
 *  a summary + a few tail messages — compacting that would lose
 *  significant detail from the previous summary for little gain. */
const MIN_MESSAGES_TO_COMPACT = 10;

const SUMMARY_PROMPT = `You are compacting a conversation into a structured summary that a future assistant will read as its only context for continuing the conversation.

Output ONE markdown document using the exact sections below. No preface, no commentary, no closing remark. Match the conversation's language. Never invent facts.

## Latest user request context
<What the user most recently asked or was working on. 1-3 sentences.>

## Decisions
- <Decision made and the reasoning, one per line>
- <Use exact identifiers: file paths, commit hashes, model names, URLs, version numbers>

## Open TODOs
- [ ] <Incomplete task with enough context to resume>
- [x] <Recently completed task worth noting>

## Constraints/Rules
- <Established rule, convention, or constraint that must be followed going forward>
- <Include technical constraints like "CSS variable X is transparent", "never do Y">

## Pending user asks
- <Things the user asked for that haven't been delivered yet>

## Exact identifiers
- <Key identifiers the assistant needs: session IDs, commit hashes, file paths, server addresses, version numbers>
- <Format: **label**: \`value\`>

## Recall anchors
<For each major topic discussed, provide a recall link so the assistant can fetch original messages:>
- **<topic>** (turns A-B): \`recall_range(A, B)\` — <what's there>
- **<topic>** (turns C-D): \`recall_range(C, D)\` — <what's there>

Rules:
- Every section is REQUIRED. Use "(none)" if a section is empty.
- Focus on durable facts that affect future work, not conversational fluff.
- Prefer verbatim identifiers over paraphrasing.
- The assistant has \`recall_range(startTurn, endTurn)\` to fetch original messages for any topic.
- Do NOT continue the conversation or address the user. Only produce the summary.`;

// ── Map-reduce chunking for oversized histories ─────────────────
//
// When `toSummarise` is too large for a single summarisation call,
// split it into chunks at message boundaries, summarise each chunk
// independently (map), then fold the partial summaries into one
// final summary (reduce). Chunks never split a message; chunk
// boundaries prefer user-message starts so each chunk is a coherent
// conversational unit.

/** Prompt for summarising ONE chunk of a map-reduce pass. Lighter
 *  than SUMMARY_PROMPT: no recall anchors (those are added in the
 *  reduce pass over the merged summaries). */
const CHUNK_SUMMARY_PROMPT = `You are summarising ONE excerpt of a longer conversation. Other excerpts will be summarised separately and merged afterwards.

Output ONE markdown document with these sections. No preface, no commentary. Match the conversation's language. Never invent facts.

## Excerpt summary
<What happened in this excerpt, 2-6 sentences.>

## Decisions
- <Decision made and the reasoning, one per line. Use exact identifiers: file paths, commit hashes, model names, URLs, version numbers.>

## Open TODOs
- [ ] <Incomplete task with enough context to resume>
- [x] <Recently completed task worth noting>

## Constraints/Rules
- <Established rule, convention, or constraint mentioned in this excerpt.>

## Key identifiers
- <Exact identifiers worth preserving: session IDs, commit hashes, file paths, version numbers.>

Rules:
- Every section is REQUIRED. Use "(none)" if empty.
- Do NOT continue the conversation. Only summarise this excerpt.
- If this excerpt references something decided EARLIER that is not shown here, note it as "references earlier context: <topic>".

## Excerpt position
This is excerpt <N> of <TOTAL>. Do not assume knowledge of other excerpts.`;

export interface CompactPlan {
  toSummarise: Message[];
  keep: Message[];
  /** Original ChatMessage rows for the kept tail (so we re-persist
   *  the exact JSON when forking; round-tripping through pi-ai
   *  shapes loses metadata like sibling `attachments`). */
  keepRows: ChatMessage[];
}

/** Decide how many tail turns to keep verbatim and split the message
 *  log accordingly. */
export function planCompact(
  pi: Message[],
  rows: ChatMessage[],
): CompactPlan {
  if (pi.length !== rows.length) {
    const n = Math.min(pi.length, rows.length);
    pi = pi.slice(0, n);
    rows = rows.slice(0, n);
  }
  if (pi.length <= KEEP_TAIL_MIN || pi.length < MIN_MESSAGES_TO_COMPACT) {
    return { toSummarise: [], keep: pi, keepRows: rows };
  }
  // Find the last user message; keep from there to the end. Falls
  // back to KEEP_TAIL_MIN tail when no user message is in range.
  // Ensure at least 1 message is available to summarise — if the
  // only user message is at position 0, fall back to keeping just
  // the last KEEP_TAIL_MIN messages so there is something to compact.
  let lastUser = -1;
  for (let i = pi.length - 1; i >= 0; i--) {
    if (pi[i]!.role === "user") {
      lastUser = i;
      break;
    }
  }
  let fromIdx =
    lastUser >= 0
      ? Math.min(lastUser, pi.length - KEEP_TAIL_MIN)
      : pi.length - KEEP_TAIL_MIN;
  // Guard: if fromIdx is 0 (e.g. only user message at the start),
  // fall back to keeping just the minimum tail so we have content
  // to summarise. This happens after a fork where the summary
  // placeholder sorts before the tail.
  if (fromIdx <= 0 && pi.length > KEEP_TAIL_MIN) {
    fromIdx = pi.length - KEEP_TAIL_MIN;
  }
  return {
    toSummarise: pi.slice(0, fromIdx),
    keep: pi.slice(fromIdx),
    keepRows: rows.slice(fromIdx),
  };
}

export interface CompactResult {
  summary: string;
  newSession: ChatSession;
  oldSessionId: string;
  summarisedCount: number;
  keptCount: number;
  durationMs: number;
}

export class CompactSkippedError extends Error {
  readonly code = "COMPACT_SKIPPED" as const;
  constructor(reason: string) {
    super(reason);
    this.name = "CompactSkippedError";
  }
}

/** Run a summarisation LLM call. Returns the plain text summary. */
export async function summarise(
  toSummarise: Message[],
  modelInfo: ResolvedModelInfo,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
): Promise<{ summary: string; durationMs: number }> {
  const contextWindow = modelInfo.contextWindow ?? 128_000;
  const outputReserve = 4000; // tokens reserved for the summary output
  const maxTranscriptChars = transcriptBudgetChars(
    contextWindow,
    SUMMARY_PROMPT.length,
    outputReserve,
  );

  // Decide single-pass vs map-reduce on the UNCAPPED transcript size.
  // Using buildTranscript()'s defaulted (80K-capped) output here would
  // mask oversized histories and silently drop content, so estimate
  // first and only build the (budget-bounded) transcript when small.
  const uncappedChars = estimateTranscriptChars(toSummarise);
  if (uncappedChars === 0) {
    return { summary: "(empty conversation)", durationMs: 0 };
  }

  if (uncappedChars > maxTranscriptChars) {
    log.info(
      `routing: map-reduce (uncapped=${uncappedChars} > budget=${maxTranscriptChars})`,
    );
    // Oversized history → map-reduce instead of blind truncation.
    return summariseMapReduce(
      toSummarise,
      modelInfo,
      signal,
      resilienceCfg,
    );
  }

  log.info(
    `routing: single-pass (uncapped=${uncappedChars} <= budget=${maxTranscriptChars})`,
  );
  // Fits in one call. Build the transcript bounded by THIS model's
  // budget (not the global 80K default) so large-context models don't
  // lose content to an artificial cap.
  const transcript = buildTranscript(toSummarise, maxTranscriptChars);
  if (!transcript.trim()) {
    return { summary: "(empty conversation)", durationMs: 0 };
  }
  return summariseSingleShot(transcript, modelInfo, signal, resilienceCfg);
}

/** Single-pass summarisation: one LLM call over the full transcript.
 *  Caller must have verified the transcript fits the context window. */
async function summariseSingleShot(
  transcript: string,
  modelInfo: ResolvedModelInfo,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
): Promise<{ summary: string; durationMs: number }> {
  const model = buildModel(modelInfo);
  const apiKey = resolveApiKey(modelInfo);
  const resilience = resolveResilience(resilienceCfg);
  const ctx: Context = {
    systemPrompt: SUMMARY_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Please compact this conversation:\n\n${transcript}`,
          } as TextContent,
        ],
        timestamp: Date.now(),
      } as UserMessage,
    ],
  };
  const t0 = Date.now();
  const result = (await retryCompletion(
    (key) =>
      completeSimple(model, ctx, {
        signal,
        apiKey: key,
        // Retry policy lives in retryCompletion (auth re-resolve +
        // rate-limit aware); disable the SDK's own client retries so
        // the two layers don't compound backoff.
        maxRetries: 0,
      }) as Promise<AssistantMessage>,
    apiKey,
    {
      resilience,
      reResolveApiKey: () => resolveApiKey(modelInfo),
      label: `${modelInfo.providerId}/${modelInfo.modelId} (compact)`,
    },
  )) as AssistantMessage;
  const durationMs = Date.now() - t0;
  const text = result.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  if (!text) throw new Error("compaction summariser returned empty content");
  return { summary: text, durationMs };
}

// ── Map-reduce implementation ────────────────────────────────────

/** Split messages into chunks whose transcript stays under
 *  `maxChars`. Boundaries fall on message edges; we prefer breaking
 *  at user-message starts so each chunk is a coherent unit. A single
 *  message larger than `maxChars` gets its own chunk (and will be
 *  truncated inside buildTranscript's own clamps). */
export function chunkMessages(
  messages: Message[],
  maxChars: number,
): Message[][] {
  if (messages.length === 0) return [];
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
  };

  for (const m of messages) {
    // Approximate per-message transcript cost: one line per message
    // plus rough body size. We use the same clamps buildTranscript
    // applies (3000-char tool results, 400-char tool args) so the
    // estimate matches reality closely enough.
    let msgChars = 12; // "### ROLE\n\n" overhead
    if (m.role === "user") {
      const text =
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content
                .map((c) =>
                  c.type === "text" ? (c as { text?: string }).text ?? "" : "",
                )
                .join("\n")
            : "";
      msgChars += text.length;
    } else if (m.role === "assistant") {
      const a = m as AssistantMessage;
      for (const c of a.content) {
        if (c.type === "text") msgChars += c.text.length;
        else if (c.type === "toolCall") {
          msgChars +=
            20 + JSON.stringify((c as ToolCall).arguments ?? {}).length;
        }
      }
    } else if (m.role === "toolResult") {
      const tr = m as ToolResultMessage;
      const text = tr.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      msgChars += Math.min(text.length, 3000) + 40;
    }

    // Prefer breaking BEFORE a user message when the current chunk
    // is already substantial — keeps conversational turns intact.
    const isUserBreak = m.role === "user" && current.length > 0;
    if (currentChars + msgChars > maxChars && current.length > 0) {
      flush();
    }
    // If a single message alone exceeds the budget, still emit it as
    // its own chunk rather than dropping it.
    if (isUserBreak && currentChars > maxChars * 0.5) {
      flush();
    }
    current.push(m);
    currentChars += msgChars;
  }
  flush();
  return chunks;
}

/** Summarise one chunk with the lighter chunk prompt. */
async function summariseChunk(
  chunk: Message[],
  index: number,
  total: number,
  modelInfo: ResolvedModelInfo,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
): Promise<string> {
  const contextWindow = modelInfo.contextWindow ?? 128_000;
  const chunkBudget = transcriptBudgetChars(
    contextWindow,
    CHUNK_SUMMARY_PROMPT.length,
    2000,
  );
  // Bound the chunk transcript by this chunk's budget so a large-context
  // model isn't artificially capped at the global 80K default.
  const transcript = buildTranscript(chunk, chunkBudget);
  if (!transcript.trim()) return "";

  const model = buildModel(modelInfo);
  const apiKey = resolveApiKey(modelInfo);
  const resilience = resolveResilience(resilienceCfg);
  const ctx: Context = {
    systemPrompt: CHUNK_SUMMARY_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Excerpt ${index + 1} of ${total}. Summarise it:\n\n${transcript}`,
          } as TextContent,
        ],
        timestamp: Date.now(),
      } as UserMessage,
    ],
  };
  const result = (await retryCompletion(
    (key) =>
      completeSimple(model, ctx, {
        signal,
        apiKey: key,
        maxRetries: 0,
      }) as Promise<AssistantMessage>,
    apiKey,
    {
      resilience,
      reResolveApiKey: () => resolveApiKey(modelInfo),
      label: `${modelInfo.providerId}/${modelInfo.modelId} (compact-chunk ${index + 1}/${total})`,
    },
  )) as AssistantMessage;
  const text = result.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  return text || "(empty chunk)";
}

/** Map-reduce summarisation: chunk → per-chunk summary → merge.
 *  Falls back to a single-pass truncation if there is only one
 *  chunk (no point in the overhead). */
export async function summariseMapReduce(
  toSummarise: Message[],
  modelInfo: ResolvedModelInfo,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
): Promise<{ summary: string; durationMs: number }> {
  const t0 = Date.now();
  // Per-chunk budget = what a single summarisation call can ingest
  // (system prompt + output reserve subtracted). Each chunk is sized
  // to fit under this so no chunk needs further truncation.
  const chunkBudget = transcriptBudgetChars(
    modelInfo.contextWindow ?? 128_000,
    CHUNK_SUMMARY_PROMPT.length,
    2000,
  );

  // Decide single-pass vs multi-chunk on the UNCAPPED size (consistent
  // with summarise()'s routing decision).
  const uncappedChars = estimateTranscriptChars(toSummarise);
  if (uncappedChars <= chunkBudget) {
    // Fits in one pass — delegate to the single-shot path. Safe from
    // re-entry: summarise() only routes here when uncapped > its
    // (larger) budget, and chunkBudget ≤ that budget, so a transcript
    // ≤ chunkBudget never re-enters map-reduce.
    const transcript = buildTranscript(
      toSummarise,
      transcriptBudgetChars(
        modelInfo.contextWindow ?? 128_000,
        SUMMARY_PROMPT.length,
        4000,
      ),
    );
    const r = await summariseSingleShot(
      transcript,
      modelInfo,
      signal,
      resilienceCfg,
    );
    return r;
  }

  const chunks = chunkMessages(toSummarise, chunkBudget);
  log.info(
    `map-reduce: ${chunks.length} chunk(s), budget=${chunkBudget}, uncapped=${uncappedChars}`,
  );
  if (chunks.length <= 1) {
    const transcript = buildTranscript(toSummarise, chunkBudget);
    const r = await summariseSingleShot(
      transcript,
      modelInfo,
      signal,
      resilienceCfg,
    );
    return r;
  }

  // MAP: summarise each chunk. Sequential to avoid hammering the
  // provider with parallel summarisation calls; chunks are usually
  // few (2-6) so latency is acceptable.
  const partials: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    log.info(`map-reduce: chunk ${i + 1}/${chunks.length} starting`);
    const s = await summariseChunk(
      chunks[i]!,
      i,
      chunks.length,
      modelInfo,
      signal,
      resilienceCfg,
    );
    if (s.trim()) {
      partials.push(s);
      log.info(`map-reduce: chunk ${i + 1}/${chunks.length} done (${s.length} chars)`);
    } else {
      log.info(`map-reduce: chunk ${i + 1}/${chunks.length} empty, skipped`);
    }
  }
  if (partials.length === 0) {
    return { summary: "(empty conversation)", durationMs: Date.now() - t0 };
  }

  // REDUCE: tree-reduce the partial summaries. If they all fit in
  // one merge, produce the final structured summary directly. If
  // not, group them into budget-fitting batches, reduce each batch
  // recursively, and reduce the results again — repeat until the
  // top level fits. This guarantees no partial is dropped just
  // because there were too many of them.
  log.info(`map-reduce: reducing ${partials.length} partial summaries`);
  const summary = await reduceTree(partials, modelInfo, signal, resilienceCfg);
  log.info(`map-reduce: complete, summary=${summary.length} chars`);
  return { summary, durationMs: Date.now() - t0 };
}

/** Max recursion depth for tree reduction. With ~5 summaries per
 *  batch this covers ~5^6 ≈ 15k inputs; far beyond any realistic
 *  chunk count. Guards against pathological inputs / bugs. */
const MAX_REDUCE_DEPTH = 6;

/** Summaries per batch during tree reduction. Keeps each merge call
 *  well under the context window while leaving room for the model's
 *  own output. */
const REDUCE_BATCH_SIZE = 5;

/** One merge LLM call over a block of text. `final` selects the
 *  structured SUMMARY_PROMPT (with recall anchors); intermediate
 *  levels use a lighter consolidation prompt. */
async function mergeOnce(
  text: string,
  modelInfo: ResolvedModelInfo,
  systemPrompt: string,
  userPrefix: string,
  label: string,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
): Promise<string> {
  const model = buildModel(modelInfo);
  const apiKey = resolveApiKey(modelInfo);
  const resilience = resolveResilience(resilienceCfg);
  const ctx: Context = {
    systemPrompt,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${userPrefix}\n\n${text}`,
          } as TextContent,
        ],
        timestamp: Date.now(),
      } as UserMessage,
    ],
  };
  const result = (await retryCompletion(
    (key) =>
      completeSimple(model, ctx, {
        signal,
        apiKey: key,
        maxRetries: 0,
      }) as Promise<AssistantMessage>,
    resolveApiKey(modelInfo),
    {
      resilience,
      reResolveApiKey: () => resolveApiKey(modelInfo),
      label,
    },
  )) as AssistantMessage;
  const out = result.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  if (!out) throw new Error(`compaction merge returned empty content (${label})`);
  return out;
}

/** Recursively reduce partial summaries into one final summary.
 *  - If the joined partials fit the merge budget → single final
 *    SUMMARY_PROMPT call (standard sections + recall anchors).
 *  - Otherwise → split into batches of ≤ REDUCE_BATCH_SIZE, reduce
 *    each batch recursively, then reduce the batch results.
 *  - Depth cap prevents runaway recursion; at the cap we truncate
 *    (last resort, logged by the caller's error path). */
async function reduceTree(
  partials: string[],
  modelInfo: ResolvedModelInfo,
  signal?: AbortSignal,
  resilienceCfg?: ModelResilienceConfig,
  depth = 0,
): Promise<string> {
  const contextWindow = modelInfo.contextWindow ?? 128_000;
  const CHARS_PER_TOKEN = 4;
  const systemTokens = Math.ceil(SUMMARY_PROMPT.length / CHARS_PER_TOKEN);
  const outputReserve = 4000;
  const mergeBudget =
    (contextWindow - systemTokens - outputReserve) * CHARS_PER_TOKEN;

  const joined = partials.join("\n\n---\n\n");
  if (joined.length <= mergeBudget || depth >= MAX_REDUCE_DEPTH) {
    // Terminal case: one structured summary. At the depth cap we
    // still truncate rather than loop forever, but this should be
    // unreachable for realistic chunk counts.
    let input = joined;
    if (input.length > mergeBudget) {
      input =
        input.slice(0, mergeBudget) +
        `\n\n### [partial summaries truncated to fit context window]`;
    }
    return mergeOnce(
      input,
      modelInfo,
      SUMMARY_PROMPT,
      "Please merge these partial summaries of one long conversation into a single structured summary:",
      `${modelInfo.providerId}/${modelInfo.modelId} (compact-reduce)`,
      signal,
      resilienceCfg,
    );
  }

  // Batch the partials, reduce each batch, then reduce the results.
  const results: string[] = [];
  for (let i = 0; i < partials.length; i += REDUCE_BATCH_SIZE) {
    const batch = partials.slice(i, i + REDUCE_BATCH_SIZE);
    if (batch.length === 1) {
      // Single item: pass through without a wasted LLM call.
      results.push(batch[0]!);
      continue;
    }
    const reduced = await reduceTree(
      batch,
      modelInfo,
      signal,
      resilienceCfg,
      depth + 1,
    );
    results.push(reduced);
  }

  // Recurse on the batch results (they're smaller now; usually one
  // level of batching is enough).
  return reduceTree(results, modelInfo, signal, resilienceCfg, depth + 1);
}

/**
 * End-to-end compact: summarise → mark old → fork new → seed new.
 */
export async function compactSession(args: {
  ctx: TenantContext;
  userId: string;
  oldSession: ChatSession;
  pi: Message[];
  rows: ChatMessage[];
  modelInfo: ResolvedModelInfo;
  signal?: AbortSignal;
}): Promise<CompactResult> {
  const { ctx, userId, oldSession, pi, rows, modelInfo, signal } = args;
  const plan = planCompact(pi, rows);
  if (plan.toSummarise.length === 0) {
    throw new CompactSkippedError(
      "nothing to summarise (≤ KEEP_TAIL_MIN messages)",
    );
  }

  const { summary, durationMs } = await summarise(
    plan.toSummarise,
    modelInfo,
    signal,
    ctx.config.models?.resilience,
  );

  // Mark the old session compacted + stash the summary for audit.
  ctx.db
    .prepare<[string, number, string], unknown>(
      `UPDATE sessions
         SET status='compacted', compacted_summary=?, ended_at=?
       WHERE id=?`,
    )
    .run(summary, Date.now(), oldSession.id);

  // Fork a new active session under the same user, parent pointing
  // at the old one.
  const newSession = forkSession(ctx, userId, oldSession);

  // Seed: summary then tail, both with fresh timestamps so they
  // appear on the first page of the new session (not buried months
  // ago at the original tail timestamps). Ordering: summary first,
  // then tail messages 1ms apart.
  const now = Date.now();
  const summaryId = `msg_${randomUUID()}`;
  ctx.db
    .prepare<[string, string, string, string, number], unknown>(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      summaryId,
      newSession.id,
      "assistant",
      `[Conversation summary \u2014 generated at ${new Date(now).toISOString()}]\n\n${summary}`,
      now,
    );

  // Re-persist the kept tail rows into the new session so the agent
  // has recent context. Mark them entry_type='fork_tail' so queries
  // that walk the full timeline (wiki indexer, listMessagesForUserPage)
  // can skip the duplicates — the originals remain in the compacted
  // session with entry_type='message'.
  let tailTs = now + 1;
  for (const r of plan.keepRows) {
    const id = `msg_${randomUUID()}`;
    ctx.db
      .prepare<
        [string, string, string, string, number],
        unknown
      >(
        `INSERT INTO messages (id, session_id, role, content, created_at, entry_type)
         VALUES (?, ?, ?, ?, ?, 'fork_tail')`,
      )
      .run(id, newSession.id, r.role, r.content, tailTs++);
  }

  return {
    summary,
    newSession,
    oldSessionId: oldSession.id,
    summarisedCount: plan.toSummarise.length,
    keptCount: plan.keep.length,
    durationMs,
  };
}

function forkSession(
  ctx: TenantContext,
  userId: string,
  parent: ChatSession,
): ChatSession {
  const id = `session_${randomUUID()}`;
  const now = Date.now();
  // Inherit last_model_id from the parent so auto-recovery and
  // idle-runner turns use the same model the user had selected.
  const parentModelId = (ctx.db
    .prepare<[string], { last_model_id: string | null }>(
      `SELECT last_model_id FROM sessions WHERE id = ?`,
    )
    .get(parent.id))?.last_model_id ?? null;
  ctx.db
    .prepare<
      [string, string, string, string, string, number, string | null],
      unknown
    >(
      `INSERT INTO sessions (id, user_id, parent_id, status, kind, created_at, last_model_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, userId, parent.id, "active", "user", now, parentModelId);
  return {
    id,
    userId,
    parentId: parent.id,
    status: "active",
    kind: "user",
    title: null,
    createdAt: now,
  };
}

/**
 * Fork a session using a pre-computed summary (no LLM call).
 * Used by the pi-agent-core compact path which already generated
 * the summary in-memory — we only need the DB-side fork + persist.
 *
 * The kept tail is re-persisted from the current session's most
 * recent `keptCount` message rows so the fork has verbatim copies.
 */
export function forkWithSummary(args: {
  ctx: TenantContext;
  userId: string;
  oldSession: ChatSession;
  summary: string;
  keptCount: number;
  summarisedCount: number;
}): CompactResult {
  const { ctx, userId, oldSession, summary, keptCount, summarisedCount } = args;

  // Mark the old session compacted + stash the summary for audit.
  ctx.db
    .prepare<[string, number, string], unknown>(
      `UPDATE sessions
         SET status='compacted', compacted_summary=?, ended_at=?
       WHERE id=?`,
    )
    .run(summary, Date.now(), oldSession.id);

  // Fork a new active session.
  const newSession = forkSession(ctx, userId, oldSession);

  // Re-persist the kept tail from the old session's most recent rows
  // so the agent has recent context in the new session.
  //
  // IMPORTANT: copy by turn boundary, not by raw message count.
  // A single turn can span many messages (user → assistant w/ tool_call
  // → tool_result ×N → assistant).  Cutting in the middle leaves orphan
  // tool_result rows whose tool_call was summarised away — the LLM
  // then returns 400 "tool_call_id … is not found".
  //
  // Strategy: fetch more rows than keptCount, then trim from the front
  // to the nearest user-message turn boundary.
  const forkNow = Date.now();
  let tailTs = forkNow + 1;
  if (keptCount > 0) {
    // Fetch extra rows to have room to snap to a turn boundary.
    // A heavy tool turn can be 20+ messages, so 3× gives headroom.
    const fetchLimit = keptCount * 3;
    const tailRows = ctx.db
      .prepare<[string, number], { role: string; content: string; created_at: number }>(
        `SELECT role, content, created_at FROM messages
         WHERE session_id = ? AND entry_type IN ('message', 'fork_tail')
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(oldSession.id, fetchLimit);
    tailRows.reverse();

    // Find the turn boundary closest to keptCount from the end.
    const idealStart = Math.max(0, tailRows.length - keptCount);
    let turnStart = idealStart;
    while (turnStart < tailRows.length && tailRows[turnStart]!.role !== 'user') {
      turnStart++;
    }
    if (turnStart >= tailRows.length) {
      turnStart = idealStart;
      while (turnStart > 0 && tailRows[turnStart]!.role !== 'user') {
        turnStart--;
      }
    }
    const trimmed = tailRows.slice(turnStart);

    for (const r of trimmed) {
      const id = `msg_${randomUUID()}`;
      ctx.db
        .prepare<[string, string, string, string, number], unknown>(
          `INSERT INTO messages (id, session_id, role, content, created_at, entry_type)
           VALUES (?, ?, ?, ?, ?, 'fork_tail')`,
        )
        .run(id, newSession.id, r.role, r.content, tailTs++);
    }
  }

  // Seed: summary BEFORE tail (created_at = forkNow, tail starts at forkNow+1).
  const summaryId = `msg_${randomUUID()}`;
  ctx.db
    .prepare<[string, string, string, string, number], unknown>(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      summaryId,
      newSession.id,
      "assistant",
      `[Conversation summary \u2014 generated at ${new Date(forkNow).toISOString()}]\n\n${summary}`,
      forkNow,
    );

  return {
    summary,
    newSession,
    oldSessionId: oldSession.id,
    summarisedCount,
    keptCount,
    durationMs: 0,
  };
}

// ─── transcript helpers ───────────────────────────────────────────

const MAX_TOOL_RESULT_CHARS = 3000;

/** Default maximum chars for the full transcript sent to the summariser.
 *  ~80K chars ≈ ~20K tokens, well within most models' context.
 *  If exceeded, middle sections (tool-call-heavy) are collapsed.
 *
 *  Callers that know the model's real context window should pass an
 *  explicit `maxChars` (see `transcriptBudgetChars`) so large-context
 *  models aren't artificially capped at 80K — that cap silently drops
 *  content on huge sessions. */
const MAX_TRANSCRIPT_CHARS = 80_000;

/** Compute how many transcript chars a single summarisation call can
 *  ingest for `contextWindow`, leaving room for the system prompt and
 *  output reserve. Used both to decide single-pass vs map-reduce and
 *  as the per-chunk cap. Mirrors the budget maths in summarise(). */
export function transcriptBudgetChars(
  contextWindow: number,
  promptChars: number,
  outputReserveTokens: number,
): number {
  const CHARS_PER_TOKEN = 4;
  const systemTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  const maxTokens = contextWindow - systemTokens - outputReserveTokens;
  return Math.max(1000, maxTokens * CHARS_PER_TOKEN);
}

/** Estimate the uncapped transcript char count for `messages` WITHOUT
 *  building/collapsing it. Cheap enough for a pre-flight size check.
 *  Uses the same per-message clamps as buildRawTranscriptLines so the
 *  estimate matches what buildTranscript would produce. */
export function estimateTranscriptChars(messages: Message[]): number {
  let total = 0;
  for (const m of messages) {
    if (m.role === "user") {
      total += 12 + userMessageToText(m as UserMessage).length;
    } else if (m.role === "assistant") {
      const a = m as AssistantMessage;
      total += 12;
      for (const c of a.content) {
        if (c.type === "text") total += c.text.length;
        else if (c.type === "toolCall") {
          const tc = c as ToolCall;
          total += 20 + JSON.stringify(tc.arguments ?? {}).slice(0, 400).length;
        }
      }
    } else if (m.role === "toolResult") {
      const tr = m as ToolResultMessage;
      const text = tr.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      total += 20 + Math.min(text.length, MAX_TOOL_RESULT_CHARS);
    }
    total += 2; // separator
  }
  return total;
}

/** Build a plain-text transcript from pi-ai messages. Drops base64
 *  image bytes (replaced with a marker) and clamps long tool-result
 *  bodies so the summariser doesn't burn its own context on them.
 *
 *  `maxChars` bounds the output: when the raw transcript exceeds it,
 *  the middle is collapsed (user/assistant text preserved, tool-call
 *  blocks replaced with counts). Defaults to MAX_TRANSCRIPT_CHARS; pass
 *  an explicit budget (see transcriptBudgetChars) for large-context
 *  models so content isn't dropped prematurely. */
export function buildTranscript(
  messages: Message[],
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): string {
  const lines = buildRawTranscriptLines(messages);
  const raw = lines.join("\n\n");
  if (raw.length <= maxChars) return raw;

  // Transcript too long — collapse middle tool-call blocks.
  // Strategy: keep first 1/3 and last 1/3 of lines verbatim,
  // replace middle with a summary of what was skipped.
  const headCount = Math.max(1, Math.floor(lines.length / 3));
  const tailCount = Math.max(1, Math.floor(lines.length / 3));
  const midStart = headCount;
  const midEnd = lines.length - tailCount;

  if (midStart >= midEnd) return raw.slice(0, maxChars);

  const middleLines = lines.slice(midStart, midEnd);
  const toolCallCount = middleLines.filter(l => l.startsWith("### TOOL_RESULT") || l.includes("[tool:")).length;
  const userMsgCount = middleLines.filter(l => l.startsWith("### USER")).length;
  const assistantMsgCount = middleLines.filter(l => l.startsWith("### ASSISTANT")).length;

  // Extract user messages from the middle (these carry intent, don't lose them)
  const middleUserLines = middleLines.filter(l => l.startsWith("### USER"));
  const middleUserSummary = middleUserLines.length > 0
    ? "\n\nUser messages in skipped section:\n" + middleUserLines.map(l => "- " + l.replace("### USER\n", "").slice(0, 200)).join("\n")
    : "";

  const placeholder = `### [... ${midEnd - midStart} transcript blocks collapsed: ${toolCallCount} tool calls/results, ${userMsgCount} user messages, ${assistantMsgCount} assistant messages ...]${middleUserSummary}`;

  const collapsed = [
    ...lines.slice(0, midStart),
    placeholder,
    ...lines.slice(midEnd),
  ].join("\n\n");

  // If still over limit, hard-truncate with a marker
  if (collapsed.length > maxChars) {
    return collapsed.slice(0, maxChars) +
      `\n\n### [transcript truncated at ${maxChars} chars]`;
  }
  return collapsed;
}

/** Build per-message transcript lines without length limits. */
function buildRawTranscriptLines(messages: Message[]): string[] {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      lines.push(`### USER\n${userMessageToText(m as UserMessage)}`);
    } else if (m.role === "assistant") {
      const a = m as AssistantMessage;
      const parts: string[] = [];
      for (const c of a.content) {
        if (c.type === "text" && c.text) parts.push(c.text);
        else if (c.type === "toolCall") {
          const tc = c as ToolCall;
          const args = JSON.stringify(tc.arguments ?? {}).slice(0, 400);
          parts.push(`[tool:${tc.name} args=${args}]`);
        }
      }
      if (parts.length > 0) lines.push(`### ASSISTANT\n${parts.join("\n")}`);
    } else if (m.role === "toolResult") {
      const tr = m as ToolResultMessage;
      const text = tr.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) {
        const trimmed =
          text.length > MAX_TOOL_RESULT_CHARS
            ? text.slice(0, MAX_TOOL_RESULT_CHARS) +
              `\n...(+${text.length - MAX_TOOL_RESULT_CHARS} chars)`
            : text;
        lines.push(`### TOOL_RESULT (${tr.toolName})\n${trimmed}`);
      }
    }
  }
  return lines;
}

function userMessageToText(u: UserMessage): string {
  if (typeof u.content === "string") return u.content;
  if (!Array.isArray(u.content)) return "";
  const parts: string[] = [];
  for (const c of u.content) {
    const p = c as { type?: string; text?: string; name?: string; path?: string };
    if (p.type === "text" && p.text) parts.push(p.text);
    else if (p.type === "image") {
      parts.push(`[image: ${p.name ?? p.path ?? "(no name)"}]`);
    }
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// /recompact: re-summarise the parent compacted session and replace the
// current session's summary message with the new one.
// ---------------------------------------------------------------------------

export class RecompactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecompactError";
  }
}

/**
 * Re-compact the parent session. Walks back to the compacted parent,
 * loads its original messages, re-runs the summariser, and replaces
 * the summary message in the current active session.
 */
export async function recompactParentSession(args: {
  ctx: TenantContext;
  userId: string;
  currentSession: ChatSession;
  modelInfo: ResolvedModelInfo;
  loadHistory: (sessionId: string) => { messages: Message[]; rows: ChatMessage[] };
  signal?: AbortSignal;
}): Promise<{ summary: string; parentSessionId: string; durationMs: number }> {
  const { ctx, currentSession, modelInfo, loadHistory, signal } = args;

  // Find the compacted parent session
  if (!currentSession.parentId) {
    throw new RecompactError("current session has no parent — nothing to recompact");
  }

  const parent = ctx.db
    .prepare<[string], { id: string; status: string; parent_id: string | null }>(
      `SELECT id, status, parent_id FROM sessions WHERE id = ?`,
    )
    .get(currentSession.parentId);

  if (!parent) {
    throw new RecompactError(`parent session ${currentSession.parentId} not found`);
  }
  if (parent.status !== "compacted") {
    throw new RecompactError(`parent session is '${parent.status}', not 'compacted'`);
  }

  // Reuse the same loader as /compact — properly deserialises
  // tool calls, tool results, images, etc.
  const { messages: piMessages } = loadHistory(parent.id);

  if (piMessages.length === 0) {
    throw new RecompactError("parent session has no messages to re-summarise");
  }

  // Re-run summarisation with the improved transcript builder
  const { summary, durationMs } = await summarise(
    piMessages,
    modelInfo,
    signal,
    ctx.config.models?.resilience,
  );

  // Update the parent's compacted_summary
  ctx.db
    .prepare<[string, string], unknown>(
      `UPDATE sessions SET compacted_summary = ? WHERE id = ?`,
    )
    .run(summary, parent.id);

  // Replace the summary message in the current session
  const now = Date.now();
  const newContent = `[Conversation summary \u2014 generated at ${new Date(now).toISOString()}]\n\n${summary}`;

  // Find the existing summary message (first assistant message that
  // starts with the summary marker)
  const existingSummary = ctx.db
    .prepare<[string], { id: string }>(
      `SELECT id FROM messages
       WHERE session_id = ? AND role = 'assistant'
         AND content LIKE '[Conversation summary%'
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(currentSession.id);

  if (existingSummary) {
    ctx.db
      .prepare<[string, string], unknown>(
        `UPDATE messages SET content = ? WHERE id = ?`,
      )
      .run(newContent, existingSummary.id);
  } else {
    // No summary message found — insert one at the beginning
    appendMessage(ctx, currentSession, {
      role: "assistant",
      content: newContent,
    });
  }

  return { summary, parentSessionId: parent.id, durationMs };
}
