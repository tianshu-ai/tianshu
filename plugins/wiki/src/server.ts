// Wiki plugin server entry.
//
// The LLM Wiki distils the rolling conversation into an Obsidian-style
// knowledge vault under users/<userId>/wiki/. Two layers:
//
//   1. sources/ — evidence. One page per compacted conversation
//      segment, filed automatically by the host's compaction path via
//      the `wiki.ingest` capability this plugin provides (best-effort,
//      fire-and-forget). Each source is the LLM-distilled compaction
//      summary, verbatim.
//   2. entities/ concepts/ topics/ — synthesis. Written by the agent
//      itself: it reads the raw sources (wiki_list_sources / wiki_read)
//      and files structured, wikilinked pages via wiki_write_page. The
//      synthesis intelligence is the agent's; the tools are just I/O +
//      raw material (plugins can't run their own LLM completions).
//
// Read + browse in the WikiPanel side panel (served over the plugin's
// REST routes). Path-safe + per-user isolated by construction
// (everything lives under the caller's userHomeDir).

import { journalReviewDue, readRollingConfig, writeRollingConfig, resetRollingConfig, type WikiRollingConfig } from "./journal-review.js";
import type {
  PluginContext,
  PluginServerExports,
  PluginServerModule,
  PluginRouteHandler,
  AgentTool,
  AgentToolContext,
  ToolResult,
  WikiIngestCapability,
  WikiIngestInput,
  WikiIngestResult,
  AgentLoopRunner,
  SessionInboxCapability,
  TenantDbHandle,
} from "@tianshu-ai/plugin-sdk";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { Request, Response } from "express";
import {
  SECTIONS,
  JOURNAL_LEVELS,
  listPages,
  extractLinks,
  readPage,
  searchPages,
  resolvePage,
  renderPage,
  writePage,
  safeSlug,
  readCursor,
  setCursor,
  readOntologyCursor,
  writeOntologyCursor,
  isoWeek,
  isValidPeriod,
  isoWeekRange,
  periodLabel,
  normalizeJournalTitle,
  resetVault,
  deletePage,
  buildGraph,
  pageSnippet,
  wikiRoot,
  type JournalLevel,
} from "./vault.js";
import { ingestSource } from "./ingest.js";
import {
  readLedger,
  writeLedger,
  applyObservation,
  applyTags,
  tallyFromJournals,
  eligibleTags,
  readMaterializeProgress,
  markMaterialized,
  reprocessReason,
  renderLedger,
  eligibleKinds,
  MIN_INSTANCES,
  type OntologyLedger,
} from "./ontology-ledger.js";
import { migrateJournalTitles } from "./migrate-titles.js";
import {
  embed,
  embeddingEnabled,
  indexPage,
  reindexAll,
  reindexMissing,
  semanticSearch,
  WikiIndex,
  type EmbeddingConfig,
} from "./embedding.js";
import {
  loadOntologyTtl,
  writeOntologyTtl,
  parseOntology,
  buildOntologyGraph,
  proposalsDir,
  parseFrontmatter,
  parseRelations,
  listProposals,
  describeProposals,
  writeProposal,
  classIdSet,
  readInstanceProposal,
  writeInstanceProposal,
  listInstanceProposals,
  applyTypeToPage,
  type OntologyGraph,
  type ParsedOntology,
  type InstanceVerdict,
  type InstanceProposal,
} from "./ontology.js";
import {
  listSessionMessages,
  messageToText,
  parseResultFiles,
  listMessagesAfter,
  messageTimeSpan,
  messageDayCounts,
  tasksInRange,
  localDay,
  WIKI_WORKER_ROLE,
} from "./sessions.js";

// The instruction the wiki-worker runs. Kept here so the recording
// strategy is easy to tweak. The worker walks the session timeline
// incrementally and distils each into pages across three dimensions.
const RECORD_WIKI_STEPS = [
  "You are updating the user's LLM Wiki from their conversation timeline. Work one DAY at a time, chronologically:",
  "1. Call wiki_next_day to fetch the next unrecorded day's raw transcript (timestamped messages, merged across all sessions) + that day's tasks + progress. If a day has high message volume, wiki_next_day yields it in consecutive chunks to fit context limits without dropping any dialogue. If wiki_next_day reports reconciliationRequired=true (Day-Close Reconciliation Gate), the previous day is still in DRAFT status. Before recording the new day, read that day's draft journal with wiki_read, consolidate it into an active executive record using wiki_journal_write with mode=overwrite, and call wiki_next_day again.",
  "2. Read the NEW chunk, then record it in TWO PASSES - outline first, synthesized prose second. Follow the daily index rules below. Always persist daily chunks using mode=append FIRST. Daily entries in mode=append automatically receive status: draft and a (Draft) title suffix. Do not review the whole day on ordinary turns.",
  "   Only when wiki_journal_write returns reviewRequired=true, or when wiki_next_day triggers Day-Close Reconciliation Gate on day transitions, read the FULL saved daily journal with wiki_read and review against the same index rules. Consolidate and finalize using mode=overwrite (which transitions status to active and cleans the (Draft) suffix). Retain decisions, constraints, unresolved items and source turn references. Never overwrite a full day with just the latest chunk.",
  "   GRANULARITY & CONVERGENCE PRINCIPLE - a daily journal is an executive engineering log, NOT a commit replay or transcript dump.",
  "   • OUTLINE BUDGET: Aim for 5-10 overarching engineering threads per day (hard cap: 12 bullets even on busy days with 100+ turns).",
  "   • THREAD TEST (AGGREGATION RULE): Group ALL attempts, debug loops, retries, minor config tweaks, and incremental commits of the same objective into ONE single thread. A 40-turn debugging session that ended in one PR is 1 bullet, not 10. Combine minor unrelated one-off questions into a single 'Miscellaneous' bullet.",
  "   • NO CODE / NO LOGS: Never copy multi-line code blocks, raw stack traces, JSON dumps, or curl outputs into the journal. Describe what happened and what broke in clear natural language. Deep details and raw traces are always retrievable via the turn pointer.",
  "   • VOLUME BUDGET: The entire daily entry should stay comfortably within 1,500-3,500 words (5KB-10KB). High signal-to-noise ratio is essential.",
  "   PASS A - OUTLINE. List the day's 5-10 distinct threads as bullet points. Each bullet MUST end with its turn range:",
  "       - <high-level outcome, initiative, or architectural change> (turns 12-45)",
  "       - <high-level outcome, initiative, or architectural change> (turns 46-70)",
  "     Rules for the outline:",
  "       · Lead with OUTCOMES and architectural decisions, not procedural steps.",
  "       · Merge all intermediate trial-and-error steps of the same objective into that objective's bullet.",
  "   PASS B - WRITE (S-O-D Model). Turn each outline bullet into a concise section (3-5 sentences, ~100-250 words each) using the Scope-Obstacle-Outcome pattern:",
  "       1. Scope / Target: What was the goal or technical feature?",
  "       2. Crux / Decision: What was the primary hurdle, root cause, or design choice? (Explain the why/what, no raw logs).",
  "       3. Outcome / Artifact: What was verified, landed, or merged (PR #, commit, test green)?",
  "     Always keep the turn pointer in prose: '…(turns 12-45 → recall_range(12, 45))'. Deep details are delegated to recall_range.",
  "   • TIME (wiki_journal_write): write the daily entry - level=daily, period=<that YYYY-MM-DD> - from the outline. Record what was VERIFIED, not only what was attempted. Preserve explicit decisions, user constraints, unfinished objectives, next actions and source turn pointers. When appending, preserve earlier unresolved items until explicitly resolved. Link to other journal entries with [[journal/...]] where a thread continues.",
  "   • TAGGING — this is the part the schema depends on. While writing the day, notice the subjects that RECUR: the same tool, system, project, person, problem, or idea showing up again and again. Give each one a tag.",
  "       - Lowercase kebab-case, in English: `a2a`, `bridge`, `context-compaction`.",
  "       - Reuse the EXACT label from earlier entries. If unsure how it was written before, search the wiki first (wiki_search) rather than inventing a variant — a synonym splits the count and the ontology pass reads the count.",
  "       - Tag subjects, not events: `bridge` yes, `fixed-a-bug` no. But a VERIFIED capability is a subject too — `a2a-file-transfer` names something that works, not a task that finished. The test is permanence: a bug fix is over, a working capability stays true.",
  "       - A name mentioned once is not a tag. Three mentions on one day is still one day.",
  "       - A tag does not need a page, and must not be chosen from the current ontology classes. Tags describe what the conversation is about; classes describe what kind of thing exists. Keeping them independent is what lets the ontology learn something it did not already know.",
  "   • DO NOT create thematic pages (wiki_write_page) in this pass. The vault holds summaries and tags only until the schema has been settled; entity pages are written afterwards, against a schema worth filing them under.",
  "   • TURN INDEX: each transcript line is prefixed with [turn N]. Every outline bullet carries its turn range, and every paragraph in the written entry keeps it: '(turns X-Y → recall_range(X, Y))'. A claim without a turn range cannot be checked, and a day whose bullets have no ranges is a day you did not actually read. This is the primary index into the session history.",
  "3. Call wiki_day_done({ throughMs }) with the throughMs from wiki_next_day to advance the cursor past that chunk or day.",
  "4. ROLL-UPS ARE MANDATORY, not optional. Immediately after wiki_day_done for a day (ONLY when the whole day is complete, never between chunks of the same day), check whether that day CLOSES a period:",
  "     • the day is the Sunday of its ISO week → write weekly (YYYY-Www)",
  "     • the day is the last day of its month     → write monthly (YYYY-MM)",
  "     • the day is Dec 31                        → write yearly (YYYY)",
  "   Write the roll-up BEFORE fetching the next day. A roll-up summarises its children and links down to them; do not repeat their detail. Skipping this step because 'the period is not finished yet' is the failure mode to avoid — the check is whether THIS day finishes the period, not whether the whole run does.",
  "   If wiki_next_day reports a new week/month/year has already begun and that earlier period has no roll-up, write it retrospectively before continuing.",
  "5. Keep going until wiki_next_day reports done:true. Do NOT stop early — process every available day in this run. The cursor persists, so if the run is interrupted it resumes next time, but always aim for full completion.",
  "6. FINAL STEP — CLEAN UP before you report. Call wiki_lint, then act on what it returns:",
  "     • empty / placeholder pages → delete them with wiki_delete_page. A page whose body is a few characters, or whose slug is test/tmp/todo/delete-me, is debris from an earlier run; delete it rather than repairing it.",
  "     • untyped pages → read the page, decide the class it belongs to, and rewrite it with `type` set. If a page genuinely fits no class, leave it be and let the ontology pass see it.",
  "     • dangling links → remove the link, or fix it to point at an existing page. Do not leave a link to a page that does not exist.",
  "     • duplicate titles → merge the two pages into the fuller one and delete the redundant copy.",
  "     • orphans → leave them alone. A page nothing links to is legitimate; linking it artificially would be worse.",
  "   Re-run wiki_lint once after cleaning until error-severity issues are zero. Only then report.",
  "Reuse wiki_search / wiki_list_pages / wiki_read first so you extend existing pages instead of duplicating them.",
  "KNOWLEDGE LINKING: before writing any page, search the wiki (wiki_search) for related existing pages and prior journal entries. In the new page, link every related page with [[pages/slug]] wikilinks, and record the typed edges in `relations` so they are queryable rather than only readable. Also UPDATE the related page to add a back-link (a 'Related' or 'See also' section). The goal is that searching any node surfaces its full context: what was discussed (turn ranges + recall_range), what it relates to (typed relations + wikilinks), and when it happened (journal links).",
];

/**
 * One source of truth for the "which language should the generated wiki
 * pages be in?" instruction.
 *
 * Every worker prompt that produces user-visible prose — day records,
 * audits, knowledge-base indexing — prefixes this line, so a tenant that
 * sets Output language gets that language everywhere instead of only in
 * whichever path happened to implement it.
 *
 * `auto` (and anything unrecognised) falls back to "follow the source
 * material", which is the only sensible default: the wiki mirrors what
 * the user actually wrote.
 */
function wikiLangLine(lang: string | undefined): string {
  switch (lang) {
    case "en":
      return "Write ALL wiki pages in English, regardless of the language of the source material.";
    case "zh":
      return "\u7528\u4e2d\u6587\u5199\u6240\u6709 wiki \u9875\u9762\uff0c\u65e0\u8bba\u6e90\u6750\u6599\u662f\u4ec0\u4e48\u8bed\u8a00\u3002(Write all wiki pages in Chinese regardless of the source language.)";
    case "de":
      return "Schreibe ALLE Wiki-Seiten auf Deutsch, unabhängig von der Sprache des Ausgangsmaterials.";
    case "ja":
      return "素材の言語に関係なく、すべての wiki ページを日本語で書いてください。";
    case "ko":
      return "원본 자료의 언어와 관계없이 모든 wiki 페이지를 한국어로 작성하세요.";
    default:
      return "Write each wiki page in the dominant language of the source material it summarises.";
  }
}


/** Build the record prompt, prefixing the configured output language
 *  so wiki pages are written in it (not just the session's language). */
interface RollupGap {
  period: string;
  reason: "missing" | "stale";
}
interface RollupGaps {
  weeks: RollupGap[];
  months: RollupGap[];
  years: RollupGap[];
  openPeriods: { year: string; month: string; week: string };
}

function recordWikiPrompt(lang: string | undefined, gaps?: RollupGaps): string {
  const lines = [wikiLangLine(lang), "", ...RECORD_WIKI_STEPS];
  // Gaps found by scanning disk, not by the worker's own memory of the run:
  // an interrupted or earlier run leaves periods with children but no
  // roll-up, and a roll-up written before its children changed silently
  // freezes. Both cases are reported with the reason so the worker knows
  // whether it is creating or rewriting.
  const fmt = (list: RollupGap[]): string =>
    list.map((g) => `${g.period} (${g.reason})`).join(", ");
  const any = gaps && (gaps.weeks.length || gaps.months.length || gaps.years.length);

  if (any) {
    lines.push("", "BACKFILL BEFORE NEW WORK — roll-ups to write or refresh:");
    if (gaps!.years.length) lines.push(`- yearly: ${fmt(gaps!.years)}`);
    if (gaps!.months.length) lines.push(`- monthly: ${fmt(gaps!.months)}`);
    if (gaps!.weeks.length) lines.push(`- weekly: ${fmt(gaps!.weeks)}`);
    lines.push(
      "Write each one with wiki_journal_write from its children, then continue",
      "with the normal day-by-day pass.",
    );
  }

  if (gaps) {
    // An unfinished period must not be summarised as if it were closed:
    // a yearly entry written mid-December reads as final and then goes
    // stale for weeks.
    lines.push(
      "",
      `PERIODS STILL OPEN: year ${gaps.openPeriods.year}, month ${gaps.openPeriods.month}, week ${gaps.openPeriods.week}.`,
      "You may write or refresh a roll-up for an open period, but mark it as in",
      "progress (status: active, periodLabel like \"2026 (in progress)\") and do",
      "not describe it as finished, complete, or final. Only a closed period gets",
      "a final summary.",
    );
  }
  return lines.join("\n");
}

// Wiki tools the worker is allowed to use (nothing else — it's a
// focused background job, not a general agent).
// The record pass writes summaries and tags, nothing else. Entity pages are
// deliberately absent: a page typed against an unsettled schema is a guess
// frozen into the vault, and those guesses are what the ontology pass then
// has to work around.
const WIKI_WORKER_TOOLS = [
  "wiki_next_day",
  "wiki_day_done",
  "wiki_list_sources",
  "wiki_list_pages",
  "wiki_read",
  "wiki_search",
  "wiki_journal_write",

  "task_complete",];

/**
 * Tools the ontology refine worker may use.
 *
 * Read everything, propose changes — but it cannot rewrite the schema
 * itself. A schema edit changes what every future page means, so the
 * proposal lands in proposals/ for a human to accept.
 */
/**
 * Tools for the schema-evaluation pass.
 *
 * This pass exists to answer one question before any content is written:
 * "does the current ontology cover what the sources actually contain?"
 * It therefore reads the timeline and the knowledge directory but cannot
 * touch the vault — the second pass writes pages once the schema is settled.
 */
const SCHEMA_PASS_TOOLS = [
  "wiki_list_pages",
  "wiki_read",
  "wiki_search",
  "wiki_next_day",
  "ontology_read",
  "ontology_propose",
];

/**
 * Tools the instance-inference worker may use.
 *
 * It reads pages and records verdicts; it cannot write to the vault. The
 * separation matters here more than for schema refinement — a wrong type
 * written across 400 files is far harder to undo than a wrong proposal.
 */
const ONTOLOGY_INFER_TOOLS = [
  "wiki_list_pages",
  "wiki_read",
  "ontology_read",
  "ontology_infer",
];

const ONTOLOGY_MIGRATE_TOOLS = [
  "wiki_list_pages",
  "wiki_read",
  "ontology_read",
  "wiki_write_page",

  "task_complete",];

const ONTOLOGY_WORKER_TOOLS = [
  "wiki_list_pages",
  "wiki_read",
  "wiki_search",
  "ontology_read",
  "ontology_propose",
  // The timeline is the primary evidence. Synthesis pages are a derived
  // and lossy view — a vault with no pages yet still has months of
  // conversation, and the schema pass has to be able to read it.
  "wiki_next_day",
  "wiki_day_done",
  "wiki_kb_read_file",
  "wiki_kb_mark_done",

  "task_complete",];


const KB_WORKER_TOOLS = [
  "wiki_kb_read_file",
  "wiki_kb_save_knowledge",
  "wiki_kb_mark_done",
  "wiki_list_pages",
  "wiki_search",
  "wiki_read",
];

// Per-user run lock: only one wiki-worker in flight at a time so two
// clicks (or two channels) don't double-process the same sessions.
const running = new Set<string>();
// Which run keys belong to a schema pass. wiki_day_done advances the wiki
// cursor, not the ontology one, so without this the shared tool cannot
// tell the two runs apart when deciding whether to log.
const ontologyRunKeys = new Set<string>();

/**
 * Abort controllers for every in-flight wiki background job, keyed the
 * same way as `running`:
 *
 *   `<tenant>:<user>`          record (conversation → wiki pages)
 *   `<tenant>:<user>:audit`    audit
 *   `<tenant>:<user>:kb`       knowledge-base scan
 *
 * The UI's Stop button aborts whichever is running. Aborting propagates
 * into the worker run through the runner's `signal` (which the agent
 * loop wires to its inner abort controller), and the KB loop also checks
 * between files so the remaining queue is dropped rather than drained.
 */
const wikiRunAborts = new Map<string, AbortController>();

/** Per-user ontology-refine progress log (last N lines). */
const ontologyLogs = new Map<string, string[]>();
const ONTOLOGY_LOG_MAX = 40;
function pushOntologyLog(key: string, line: string): void {
  let arr = ontologyLogs.get(key);
  if (!arr) { arr = []; ontologyLogs.set(key, arr); }
  arr.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (arr.length > ONTOLOGY_LOG_MAX) arr.splice(0, arr.length - ONTOLOGY_LOG_MAX);
}

function runKey(tenantId: string, userId: string): string {
  return `${tenantId}:${userId}`;
}

// Write / flow tools are ONLY offered to the wiki background worker
// (the session spawned with workerRole='wiki'), not to the main agent.
// The main agent should only see the read/query tools day-to-day; the
// ability to WRITE the wiki exists solely during a record run. Gated
// per-turn via AgentTool.available so a stray config can't expose them.
/**
 * Whether a write tool should be exposed to the calling worker.
 *
 * The wiki has several worker roles — record ("wiki"), ontology
 * ("wiki-ontology"), materialise and migrate — and they share one set of
 * tools. Requiring the exact role name "wiki" silently hid
 * wiki_write_page from the two roles that exist to write pages, so
 * materialise ran, reasoned correctly, and then reported it had no write
 * tool at all.
 *
 * Match the family, not the exact string. Roles are namespaced with
 * "wiki-", so this stays narrow.
 */
function isWikiWorker(ctx: AgentToolContext): boolean {
  const scope = ctx.agentScope;
  const kind = scope?.kind === "worker" ? (scope.workerKind ?? "") : "";
  const ok =
    scope?.kind === "worker" &&
    (kind === WIKI_WORKER_ROLE || kind.startsWith("wiki-"));
  // The gate that decides whether six wiki tools exist at all. Logging it on
  // stderr because a false here is indistinguishable, from the worker's side,
  // from the plugin not being loaded.
  if (!ok) {
    console.error(
      `[wiki-boot] isWikiWorker=false scope=${JSON.stringify(scope ?? null)}`,
    );
  }
  return ok;
}

// ─── agent tools ────────────────────────────────────────────────

function buildListSourcesTool(): AgentTool {
  return {
    schema: {
      name: "wiki_list_sources",
      description:
        "List the raw source pages in the user's wiki (one per compacted conversation segment). Use this to see what history has accrued before synthesising pages.",
      parameters: Type.Object({}),
    },
    execute: (_raw, ctx: AgentToolContext): ToolResult => {
      const pages = listPages(ctx.userHomeDir).filter((p) => p.section === "sources");
      if (pages.length === 0) {
        return { ok: true, text: "No wiki sources yet. They accrue as the conversation is compacted." };
      }
      const lines = pages
        .sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""))
        .map((p) => `- ${p.path} — ${p.title}`);
      return { ok: true, text: `Wiki sources (${pages.length}):\n${lines.join("\n")}` };
    },
  };
}

function buildListPagesTool(): AgentTool {
  return {
    schema: {
      name: "wiki_list_pages",
      description:
        "List all wiki pages across sections (sources / journal / knowledge / pages) with their titles.",
      parameters: Type.Object({
        section: Type.Optional(
          Type.String({ description: "Limit to one section: sources | journal | knowledge | pages." }),
        ),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { section?: string };
      let pages = listPages(ctx.userHomeDir);
      if (p.section) pages = pages.filter((x) => x.section === p.section);
      if (pages.length === 0) return { ok: true, text: "No wiki pages found." };
      const byS: Record<string, string[]> = {};
      for (const pg of pages) (byS[pg.section] ??= []).push(`  - ${pg.path} — ${pg.title}`);
      const out = Object.entries(byS)
        .map(([s, ls]) => `${s} (${ls.length}):\n${ls.join("\n")}`)
        .join("\n\n");
      return { ok: true, text: out };
    },
  };
}

function buildReadTool(): AgentTool {
  return {
    schema: {
      name: "wiki_read",
      description:
        "Read one wiki page's full markdown by its path, e.g. \"sources/2026-07-18-ab12cd34\" or \"entities/tianshu-project\".",
      parameters: Type.Object({
        path: Type.String({ description: "Page path: <section>/<slug> (no .md)." }),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { path?: string };
      const parts = String(p.path ?? "").split("/");
      if (parts.length < 2) {
        return { ok: false, text: `Invalid path "${p.path}". Use <section>/<slug> (journal: journal/<level>/<period>).` };
      }
      // Last segment is the slug; everything before is the section
      // (so journal/daily/2026-07-18 splits into section=journal/daily,
      // slug=2026-07-18).
      const slug = parts[parts.length - 1]!;
      const section = parts.slice(0, -1).join("/");
      const md = readPage(ctx.userHomeDir, section, slug);
      if (md === null) return { ok: false, text: `Page not found: ${p.path}` };
      return { ok: true, text: md.slice(0, 16000) };
    },
  };
}

function buildSearchTool(db: TenantDbHandle, cfg?: EmbeddingConfig): AgentTool {
  // The right way to phrase a query differs by backend, so the tool
  // description tells the agent which one is active and how to query it.
  const semantic = embeddingEnabled(cfg);
  const DEFAULT_LIMIT = 8;
  const DEFAULT_MIN_SCORE = 0.05;
  const description = semantic
    ? "Search the user's wiki (recall prior work, decisions, people, facts). Active mode: SEMANTIC (embedding/RAG). Phrase the query as a natural-language description of the MEANING you're after (e.g. \"how the graph visualisation library was chosen\"); exact keywords are NOT required. If results miss, rephrase the concept rather than swapping single words. `mode` defaults to auto (semantic here); pass mode:\"keyword\" to force literal matching."
    : "Search the user's wiki (recall prior work, decisions, people, facts). Active mode: KEYWORD (literal full-text — NO embedding model is configured, so semantic/RAG search is unavailable). Query with the SPECIFIC terms / names / identifiers you expect on the page (e.g. \"react-force-graph\", \"board_act\"); this is literal substring matching. Do NOT expect meaning-based retrieval. (Passing mode:\"semantic\" will error until an embedding model is configured in the plugin settings.)";
  return {
    schema: {
      name: "wiki_search",
      description,
      parameters: Type.Object({
        query: Type.String({
          description: semantic
            ? "Natural-language description of the meaning you're looking for (semantic), or specific terms (keyword)."
            : "Specific keywords / names / identifiers expected on the page (literal keyword match).",
        }),
        mode: Type.Optional(
          Type.String({
            description:
              "auto (default: semantic if configured, else keyword) | semantic (RAG; errors if no embedding model) | keyword (literal full-text).",
          }),
        ),
        limit: Type.Optional(Type.Number({ description: `Max results (default ${DEFAULT_LIMIT}).` })),
        minScore: Type.Optional(
          Type.Number({
            description: `Semantic-only: min fused relevance [0..1] to include a hit (default ${DEFAULT_MIN_SCORE}; 1 = ranked top by both vector + keyword). Lower to widen, raise to tighten.`,
          }),
        ),
      }),
    },
    execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
      const p = raw as { query?: string; mode?: string; limit?: number; minScore?: number };
      const q = String(p.query ?? "").trim();
      if (!q) return { ok: false, text: "query is required" };
      const mode = p.mode === "semantic" || p.mode === "keyword" ? p.mode : "auto";
      const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(p.limit, 50) : DEFAULT_LIMIT;
      const minScore = typeof p.minScore === "number" ? p.minScore : DEFAULT_MIN_SCORE;
      const home = ctx.userHomeDir;
      const titleOf = () => new Map(listPages(home).map((pg) => [pg.path, pg.title]));

      // Explicit semantic requested but no embedding model — error (A).
      if (mode === "semantic" && !semantic) {
        return {
          ok: false,
          text:
            "Semantic search is unavailable: no embedding model is configured for the wiki. " +
            "Either configure one in the plugin settings (Settings → Plugins → Wiki → Semantic search), " +
            "or call wiki_search again with mode:\"keyword\" using specific terms/identifiers.",
        };
      }

      // ── semantic path (mode=semantic, or auto with embedding on) ──
      if (mode === "semantic" || (mode === "auto" && semantic)) {
        const out = await semanticSearch(
          new WikiIndex(db, ctx.userId),
          cfg,
          q,
          limit,
          minScore,
        );
        if (out.status === "ok" && out.hits.length > 0) {
          const titles = titleOf();
          const lines = out.hits.map(
            (h) =>
              `- ${h.path} — ${titles.get(h.path) ?? h.path} (score ${h.score.toFixed(2)})\n    ${pageSnippet(home, h.path)}`,
          );
          return {
            ok: true,
            text:
              `[semantic/RAG — ranked by meaning; min score ${minScore}] "${q}" (${lines.length}):\n` +
              `${lines.join("\n")}\n` +
              `Miss? Rephrase the concept, or lower minScore, or try mode:"keyword" with exact terms.`,
          };
        }
        // mode=semantic: report honestly, do NOT silently fall back.
        if (mode === "semantic") {
          const why =
            out.status === "empty"
              ? "the semantic index is empty (nothing recorded into the wiki yet, or the embedding model changed)."
              : out.status === "error"
                ? `the embedding call failed: ${(out as { reason: string }).reason}.`
                : `no page scored ≥ ${minScore}.`;
          return {
            ok: true,
            text: `[semantic/RAG] "${q}": no results — ${why} Try lowering minScore, rephrasing, or mode:"keyword".`,
          };
        }
        // auto: semantic yielded nothing → fall through to keyword below.
      }

      // ── keyword path ──
      const hits = searchPages(home, q, limit);
      const fellBack = mode === "auto" && semantic;
      const header = fellBack
        ? `[keyword — semantic found nothing, fell back to literal] "${q}"`
        : `[keyword — literal substring match] "${q}"`;
      if (hits.length === 0) {
        return {
          ok: true,
          text: `${header}: no hits. Try synonyms / the exact term used at the time, or wiki_list_pages to browse.`,
        };
      }
      const lines = hits.map((h) => `- ${h.path} — ${h.title}\n    …${h.snippet}…`);
      return { ok: true, text: `${header} (${hits.length}):\n${lines.join("\n")}` };
    },
  };
}

function buildWritePageTool(db: TenantDbHandle, cfg?: EmbeddingConfig): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_write_page",
      description:
        "Create or overwrite a wiki entity page. Every page lives under pages/ — the ontology class in `type` decides what it is, not the directory. " +
        "Use this after reading the journals to record something concrete: a project, a person, a technology, a decision.",
      parameters: Type.Object({
        slug: Type.String({
          description:
            "Stable kebab-case id, ASCII where possible, e.g. \"tianshu-platform\". " +
            "Non-ASCII is transliterated; it must be unique per subject.",
        }),
        title: Type.String({ description: "Human title." }),
        body: Type.String({ description: "Markdown body (headings, bullets, [[wikilinks]])." }),
        links: Type.Optional(
          Type.Array(Type.String(), {
            description: "Related page paths to record as links, e.g. [\"entities/board-plugin\"].",
          }),
        ),
        type: Type.Optional(
          Type.String({
            description:
              "Ontology class id from ontology_read(), e.g. \"Project\". Required for audit conformance; omitted means the page has no declared type.",
          }),
        ),
        relations: Type.Optional(
          Type.Array(
            Type.Object({
              relation: Type.String({ description: "Object-property id declared in the ontology." }),
              targets: Type.Array(Type.String(), { description: "Page paths, e.g. entities/openclaw." }),
            }),
            { description: "Typed edges. Only properties declared by the ontology." },
          ),
        ),
      }),
    },
    execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
      const p = raw as {
        section?: string;
        slug?: string;
        title?: string;
        body?: string;
        links?: string[];
        type?: string;
        relations?: Array<{ relation: string; targets: string[] }>;
      };
      // All synthesis pages live in one directory; the ontology decides what
      // each one is. The old entities/concepts/topics split forced every new
      // class to pick a home in code, and cross-cutting pages fit none.
      const section = "pages";
      // Slug as given, then normalised: a model naming a subject "SAP 标准"
      // or "C++ / Rust" produces something that clears safeSlug but has
      // drifted from any id the user would type. Normalising here keeps the
      // file name stable across runs of the same subject.
      const slug = safeSlug(String(p.slug ?? "")).toLowerCase();
      const file = resolvePage(ctx.userHomeDir, section, slug);
      if (!file) {
        // A rejected write and a skipped subject look identical in the
        // materialise log. Record the reason where the panel can see it.
        const rk = runKey(ctx.tenantId, ctx.userId);
        pushOntologyLog(rk + ":materialize", `write rejected: bad slug "${p.slug}"`);
        return { ok: false, text: `Unsafe section/slug: ${section}/${slug} (from "${p.slug}")` };
      }
      const title = String(p.title ?? slug).trim();
      const body = String(p.body ?? "").trim();
      if (!body) return { ok: false, text: "body is required" };
      const links = Array.isArray(p.links) ? p.links.filter((l) => typeof l === "string") : undefined;

      // Ontology fields must survive a rewrite. renderPage() rebuilds the
      // frontmatter from the keys it is given, so anything not listed here
      // is silently dropped — which is exactly what wiped the types the
      // inference pass had just written across 40+ pages.
      const parsed = parseOntology(loadOntologyTtl(ctx.userHomeDir));
      const declared = classIdSet(parsed);
      // A class with children exists to group them. Typing a page with it
      // loses the distinction the hierarchy was created to express, and
      // no query for the leaves will find the page.
      const childrenOf = new Map<string, string[]>();
      for (const c of parsed.classes.values()) {
        for (const sup of c.subClassOf ?? []) {
          childrenOf.set(sup, [...(childrenOf.get(sup) ?? []), c.id]);
        }
      }
      let declaredType: string | undefined;
      if (p.type) {
        if (!declared.has(p.type)) {
          const rk = runKey(ctx.tenantId, ctx.userId);
          pushOntologyLog(rk + ":materialize", `write rejected: unknown type "${p.type}"`);
          return {
            ok: false,
            text: `Unknown type "${p.type}". Declared classes: ${[...declared].sort().join(", ")}`,
          };
        }
        const kids = childrenOf.get(p.type) ?? [];
        if (kids.length > 0) {
          const rk = runKey(ctx.tenantId, ctx.userId);
          pushOntologyLog(rk + ":materialize", `write rejected: abstract type "${p.type}"`);
          return {
            ok: false,
            text:
              `"${p.type}" is abstract — it groups ${kids.sort().join(", ")}. ` +
              `Use one of those concrete classes so the page stays findable by its specific kind.`,
          };
        }
        declaredType = p.type;
      } else {
        // No type supplied: keep whatever the page already had rather than
        // erasing a correct classification the writer simply forgot.
        const existing = readPage(ctx.userHomeDir, section, slug);
        const prev = existing ? parseFrontmatter(existing).type : undefined;
        if (typeof prev === "string" && prev && declared.has(prev)) declaredType = prev;
      }

      const propNames = new Set(parsed.properties.keys());
      // Class ancestry, so a domain declared on a parent class accepts its
      // subclasses. Without this, `produces :: Organization → Artifact`
      // would reject a Person-produced artifact even though Person IS an
      // Actor and the schema says nothing against it.
      const ancestorsOf = (id: string): Set<string> => {
        const seen = new Set<string>();
        const walk = (cur: string): void => {
          for (const sup of parsed.classes.get(cur)?.subClassOf ?? []) {
            if (seen.has(sup)) continue;
            seen.add(sup);
            walk(sup);
          }
        };
        walk(id);
        seen.add(id);
        return seen;
      };
      const fitsClass = (actual: string, allowed: string[]): boolean => {
        if (allowed.length === 0) return true; // unconstrained
        const chain = ancestorsOf(actual);
        return allowed.some((a) => chain.has(a));
      };
      // Target types are read from the target files, because a relation's
      // range is a claim about what the target page IS, not about its path.
      const typeOfPage = (path: string): string | undefined => {
        const [sec, ...rest] = path.split("/");
        const slg = rest.join("/").replace(/\.md$/, "");
        if (!sec || !slg) return undefined;
        const f = resolvePage(ctx.userHomeDir, sec, slg);
        if (!f) return undefined;
        try {
          const prev = parseFrontmatter(fs.readFileSync(f, "utf8")).type;
          return typeof prev === "string" && prev ? prev : undefined;
        } catch {
          return undefined;
        }
      };

      const relationLines: string[] = [];
      const rangeProblems: string[] = [];
      for (const r of p.relations ?? []) {
        const prop = parsed.properties.get(r.relation);
        if (!prop) {
          return {
            ok: false,
            text: `Unknown relation "${r.relation}". Declared: ${[...propNames].sort().join(", ")}`,
          };
        }
        const targets = (r.targets ?? []).filter((t) => typeof t === "string" && t.trim());
        if (targets.length === 0) continue;

        // Domain: the subject must be the declared class (or a subclass).
        if (declaredType && prop.domain?.length && !fitsClass(declaredType, prop.domain)) {
          rangeProblems.push(
            `${r.relation}: this page is ${declaredType}, but the relation's domain is ${prop.domain.join("|")}`,
          );
        }
        // Range: each target's existing type must fall in the declared range.
        // A target with no type yet cannot be judged, so it is allowed —
        // rejecting it would make page creation order matter.
        if (prop.range?.length) {
          for (const t of targets) {
            const tt = typeOfPage(t);
            if (tt && !fitsClass(tt, prop.range)) {
              rangeProblems.push(
                `${r.relation} → ${t}: target is ${tt}, but the relation's range is ${prop.range.join("|")}`,
              );
            }
          }
        }
        relationLines.push(`  ${r.relation}: [${targets.join(", ")}]`);
      }
      if (rangeProblems.length) {
        return {
          ok: false,
          text:
            "Relation type mismatch — fix the classes or drop the relation:\n  " +
            rangeProblems.join("\n  ") +
            "\n(Relations not written; nothing was saved.)",
        };
      }

      const content = renderPage(
        {
          pageType: "page",
          title,
          updatedAt: new Date().toISOString(),
          status: "active",
          ...(declaredType ? { type: declaredType } : {}),
          ...(links ? { links } : {}),
        },
        `${body}\n`,
      );
      try {
        writePage(file, content);
      } catch (err) {
        const rkErr = runKey(ctx.tenantId, ctx.userId);
        pushOntologyLog(
          rkErr + ":materialize",
          `write FAILED ${section}/${slug}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { ok: false, text: `write failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      // Say exactly where the file landed. "Created pages/bridge" in a
      // summary is the worker's claim; this line is the filesystem's.
      {
        const rk = runKey(ctx.tenantId, ctx.userId);
        // Relative to the wiki root: an absolute path names the host's
        // home directory, which the panel has no reason to display.
        const rel = path.relative(wikiRoot(ctx.userHomeDir), file);
        pushOntologyLog(rk + ":materialize", `wrote ${rel}`);
        ctx.log.info(`[wiki/write] ${section}/${slug} → ${file}`);
      }
      // Embed for semantic search (best-effort; no-op without a model).
      // Surface a failure in the result so a misconfigured embedding
      // endpoint is VISIBLE (the page is still written either way).
      if (embeddingEnabled(cfg)) {
        const emb = await indexPage(
          new WikiIndex(db, ctx.userId),
          cfg,
          `${section}/${slug}`,
          `${title}\n\n${body}`,
        );
        if (!emb.ok) {
          ctx.log.warn(
            `[wiki/embed] write_page ${section}/${slug} FAILED: ${emb.reason}`,
          );
          return {
            ok: true,
            text: `wrote ${section}/${slug} — ⚠️ semantic index NOT updated (embedding failed: ${emb.reason}). The page is saved but won't be semantically searchable until the embedding model is reachable.`,
          };
        }
        ctx.log.info(`[wiki/embed] write_page ${section}/${slug} → indexed`);
      } else {
        ctx.log.warn(
          `[wiki/embed] write_page ${section}/${slug} SKIPPED — no embedding config in this context`,
        );
      }
      // Record the instance in the ontology ledger.
      //
      // Every page the index writes is already a judgement about what kind
      // of thing exists and how it relates to others. That judgement used
      // to be thrown away the moment the page was saved, which is why the
      // schema pass later had to re-read months of transcript to reach the
      // same conclusions — badly, and in fragments. Counting it here makes
      // the evidence accumulate for free.
      if (declaredType) {
        try {
          const ledger = readLedger(ctx.userHomeDir);
          const next = applyObservation(ledger, {
            throughMs: ledger.throughMs,
            kinds: [{ kind: declaredType, instances: [title] }],
            relations: (p.relations ?? []).flatMap((r) =>
              (r.targets ?? []).map((t) => ({
                relation: r.relation,
                from: declaredType!,
                to: t.split("/").pop() ?? t,
              })),
            ),
          });
          writeLedger(ctx.userHomeDir, next);
        } catch {
          /* the page is already written; a ledger miss must not fail it */
        }
      }
      return { ok: true, text: `wrote ${section}/${slug}` };
    },
  };
}

/**
 * Lint the vault. Read-only: it reports problems and the record worker
 * decides what to fix at the end of its run.
 */
/**
 * Findings for one vault, as plain data.
 *
 * One implementation serves both callers — the `wiki_lint` tool the record
 * worker uses mid-run, and the `lint` HTTP route the panel uses — so a page
 * reported as clean in one place cannot be reported as broken in the other.
 * The two used to be separate copies of the same rules; they drifted.
 */
interface PageFinding {
  kind: "empty" | "placeholder" | "untyped" | "dangling-link" | "duplicate-title" | "orphan";
  path: string;
  title: string;
  detail: string;
  severity: "error" | "warn";
}

function lintVault(home: string): { pages: number; findings: PageFinding[] } {
  const pages = listPages(home);
  const known = new Set(pages.map((p) => p.path));
  const referenced = new Set<string>();
  const byTitle = new Map<string, string[]>();
  const findings: PageFinding[] = [];

  for (const p of pages) {
    const file = resolvePage(home, p.section, p.slug);
    let raw = "";
    if (file) {
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch { /* unreadable */ }
    }
    // Body only: frontmatter never counts as content.
    const fmEnd = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
    const body = (fmEnd >= 0 ? raw.slice(raw.indexOf("\n", fmEnd + 1) + 1) : raw)
      .replace(/\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, "$1")
      .trim();

    if (body.length < 20) {
      findings.push({
        kind: "empty",
        path: p.path,
        title: p.title,
        detail: `body is ${body.length} char(s); delete it`,
        severity: "error",
      });
    }
    if (
      /^(placeholder|dummy|test|tmp|todo|delete-me|xxx?|temp)$/i.test(p.slug) ||
      /废弃|占位|delete.?me|本页可忽略/i.test(body)
    ) {
      findings.push({
        kind: "placeholder",
        path: p.path,
        title: p.title,
        detail: "looks like a throwaway; delete it",
        severity: "error",
      });
    }
    const type = (raw.match(/^type:\s*([A-Za-z][\w-]*)\s*$/m) ?? [])[1];
    if (!type) {
      findings.push({
        kind: "untyped",
        path: p.path,
        title: p.title,
        detail: "assign an ontology class in `type`",
        severity: "warn",
      });
    }
    const key = p.title.trim().toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), p.path]);

    for (const target of extractLinks(raw)) {
      referenced.add(target);
      if (!known.has(target)) {
        findings.push({
          kind: "dangling-link",
          path: p.path,
          title: p.title,
          detail: `links to ${target}, which does not exist`,
          severity: "warn",
        });
      }
    }
  }

  for (const [title, paths] of byTitle) {
    if (paths.length > 1) {
      findings.push({
        kind: "duplicate-title",
        path: paths.join(", "),
        title,
        detail: `${paths.length} pages share this title; merge them`,
        severity: "warn",
      });
    }
  }

  // Orphans are informational: a page nothing links to is legitimate, and
  // inventing a link to satisfy this would make the graph worse.
  for (const p of pages) {
    if (!referenced.has(p.path)) {
      findings.push({
        kind: "orphan",
        path: p.path,
        title: p.title,
        detail: "no other page links here",
        severity: "warn",
      });
    }
  }

  return { pages: pages.length, findings };
}

/** One line per finding, in the shape the record worker reads. */
function formatFindings(f: PageFinding[]): string[] {
  return f.map((x) => {
    switch (x.kind) {
      case "empty":
        return `EMPTY ${x.path} — ${x.detail}`;
      case "placeholder":
        return `PLACEHOLDER ${x.path} — ${x.detail}`;
      case "untyped":
        return `UNTYPED ${x.path} — ${x.detail}`;
      case "dangling-link":
        return `DANGLING ${x.path} — ${x.detail}`;
      case "duplicate-title":
        return `DUPLICATE "${x.title}" — ${x.path}; ${x.detail}`;
      case "orphan":
        return `ORPHANS — informational, do not force links: ${x.path}`;
    }
  });
}

function buildLintTool(): AgentTool {
  return {
    schema: {
      name: "wiki_lint",
      description:
        "Report pages that need attention: empty bodies, placeholder/test pages, " +
        "pages with no ontology type, links to non-existent pages, duplicate titles, " +
        "and orphans. Does not modify anything. Call this before finishing an update " +
        "and act on the result.",
      parameters: Type.Object({}),
    },
    execute: (_raw, ctx: AgentToolContext): ToolResult => {
      const { pages, findings } = lintVault(ctx.userHomeDir);
      if (findings.length === 0) {
        return { ok: true, text: `wiki_lint: ${pages} pages, no problems found.` };
      }
      const errors = findings.filter((f) => f.severity === "error").length;
      const warns = findings.length - errors;
      return {
        ok: true,
        text:
          `wiki_lint: ${pages} pages, ${findings.length} finding(s) — ${errors} error, ${warns} warn:\n` +
          formatFindings(findings).join("\n"),
      };
    },
  };
}

function buildDeletePageTool(
  db: TenantDbHandle,
  cfg: EmbeddingConfig | undefined,
): AgentTool {
  return {
    schema: {
      name: "wiki_delete_page",
      description:
        "Delete a page under pages/ that is empty, a throwaway placeholder, duplicated, " +
        "or superseded. Only pages/ is deletable: sources/, knowledge/ and journal/ are " +
        "primary records and must never be removed here.",
      parameters: Type.Object({
        section: Type.String({
          description: "Always \"pages\" — the only deletable section.",
        }),
        slug: Type.String({ description: "Slug of the page to delete." }),
        reason: Type.Optional(
          Type.String({ description: "Short reason for deletion (logged, not stored)." }),
        ),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { section?: string; slug?: string; reason?: string };
      const section = String(p.section ?? "pages");
      if (section !== "pages") {
        return {
          ok: false,
          text: `Cannot delete from "${section}". Only section "pages" is deletable; sources/, knowledge/ and journal/ are primary records.`,
        };
      }
      const slug = String(p.slug ?? "");
      if (!slug) return { ok: false, text: "slug is required" };
      const removed = deletePage(ctx.userHomeDir, section, slug);
      if (!removed) {
        return { ok: false, text: `Page ${section}/${slug} not found (already deleted?).` };
      }
      // Remove from semantic index too.
      try {
        new WikiIndex(db, ctx.userId).removePage(`${section}/${slug}`);
      } catch { /* best-effort */ }
      const reason = p.reason ? ` Reason: ${p.reason}` : "";
      log.info(`deleted ${section}/${slug}.${reason}`);
      return { ok: true, text: `Deleted ${section}/${slug}.${reason}` };
    },
  };
}

// ─── time-driven ingest tools (one DAY at a time) ──────────────
//
// The wiki walks the user's whole message timeline chronologically,
// one LOCAL-TIMEZONE DAY at a time, across all sessions merged into a
// single stream. Progress is a timestamp cursor (last recorded
// message's created_at): wiki_next_day returns the next day's messages
// (+ that day's tasks) after the cursor; wiki_day_done advances the
// cursor past that day. Session boundaries are irrelevant — a day is a
// day, which is exactly what the daily journal wants.

// Per-day transcript char cap so a very busy day still fits the tool
// result (we never split a day — the agent gets the whole day).
const DAY_MAX_CHARS = 40000;

// Host local timezone — the "current timezone" days are bucketed by.
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

function buildNextDayTool(ctx: PluginContext): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_next_day",
      description:
        "Fetch the next unrecorded DAY (or chunk of a high-volume day) of the user's conversation timeline (chronological, merged across all sessions), after the progress cursor. Returns that chunk's raw transcript (timestamped messages) + tasks created in that time window + progress. Distil it into wiki pages: a daily journal for that date (wiki_journal_write level=daily period=<that date>, use mode=append when extending a day across chunks) plus any project/topic/concept pages (wiki_write_page), all [[wikilinked]]. Then call wiki_day_done to advance the cursor. Returns done:true when the timeline is fully recorded.",
      parameters: Type.Object({}),
    },
    execute: (_raw, tctx: AgentToolContext): ToolResult => {
      const userId = tctx.userId;
      const home = tctx.userHomeDir;
      const cursor = readCursor(home).cursorMs;
      const span = messageTimeSpan(ctx.db, userId);
      if (span.max === 0) {
        return { ok: true, text: "No conversation messages to record yet.", data: { done: true } };
      }
      let cursorMs = cursor;
      while (true) {
        // Pull a chunk of messages after the cursor, then keep only the
        // FIRST local-day present - that's "the next day" to record.
        const batch = listMessagesAfter(ctx.db, userId, cursorMs, 2000);
        if (batch.length === 0) {
          return {
            ok: true,
            text: `All caught up - every message up to ${new Date(cursorMs).toISOString()} is recorded.`,
            data: { done: true, cursorMs },
          };
        }
        const firstDay = localDay(batch[0]!.created_at, LOCAL_TZ);
        if (cursorMs > 0) {
          const prevDay = localDay(cursorMs, LOCAL_TZ);
          if (prevDay !== firstDay) {
            const prevJournal = readPage(home, "journal/daily", prevDay);
            if (prevJournal && /^status:\s*["']?draft["']?/m.test(prevJournal)) {
              return {
                ok: true,
                text: [
                  `Day-Close Reconciliation Gate: The daily journal for ${prevDay} is still in DRAFT status (status: draft).`,
                  `Before opening and recording new messages for ${firstDay}, you must reconcile and finalize ${prevDay}:`,
                  `1. Read the full draft journal with wiki_read(path: "journal/daily/${prevDay}").`,
                  `2. Consolidate and clean up the outline and S-O-D records (eliminate duplicate outlines, unify engineering records, preserve source turn references).`,
                  `3. Overwrite the page using wiki_journal_write with level="daily", period="${prevDay}", mode="overwrite". This marks status as "active" and removes the (Draft) flag.`,
                  `4. After finalizing ${prevDay}, call wiki_next_day again to proceed with ${firstDay}.`,
                ].join("\n"),
                data: {
                  reconciliationRequired: true,
                  pendingDay: prevDay,
                  nextDay: firstDay,
                },
              };
            }
          }
        }
        const dayMsgs = batch.filter((m) => localDay(m.created_at, LOCAL_TZ) === firstDay);
        // If the 2000-row batch was ALL the same day and there may be
        // more of that day beyond it, pull the rest of that day too so we
        // have the full set of remaining messages for this day.
        if (dayMsgs.length === batch.length && batch.length === 2000) {
          let more = listMessagesAfter(ctx.db, userId, batch[batch.length - 1]!.created_at, 4000);
          more = more.filter((m) => localDay(m.created_at, LOCAL_TZ) === firstDay);
          dayMsgs.push(...more);
        }
        const fullDayEndMs = dayMsgs[dayMsgs.length - 1]!.created_at;

        const timeOf = (ms: number) =>
          new Intl.DateTimeFormat("en-CA", {
            timeZone: LOCAL_TZ, hour: "2-digit", minute: "2-digit", hour12: false,
          }).format(new Date(ms));

        // Check if an earlier chunk for this day was already processed.
        let isAppendChunk = false;
        try {
          const markerPath = path.join(wikiRoot(home), ".wiki", "current-day.json");
          if (fs.existsSync(markerPath)) {
            const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { day?: string; isDayComplete?: boolean };
            if (marker.day === firstDay && marker.isDayComplete === false) {
              isAppendChunk = true;
            }
          }
        } catch {}

        // Paginate day messages into chunks so each result stays comfortably within
        // DAY_MAX_CHARS. High-volume days are yielded sequentially without dropping text.
        const chunkMsgs: typeof dayMsgs = [];
        const transcriptLines: string[] = [];
        let currentChars = 0;
        let lastConsumedIdx = -1;

        for (let i = 0; i < dayMsgs.length; i++) {
          const m = dayMsgs[i]!;
          const text = messageToText(m.role, m.content, m.turn_number);
          if (!text) {
            lastConsumedIdx = i;
            continue;
          }
          const line = `[${timeOf(m.created_at)}] ${text}`;
          const addedLen = line.length + (transcriptLines.length > 0 ? 2 : 0);
          if (currentChars + addedLen > DAY_MAX_CHARS && chunkMsgs.length > 0) {
            break;
          }
          chunkMsgs.push(m);
          transcriptLines.push(line);
          currentChars += addedLen;
          lastConsumedIdx = i;
        }

        // If no renderable messages exist in the rest of this day (e.g. trailing aborted/empty turns),
        // advance the cursor past fullDayEndMs and continue to the next day.
        if (chunkMsgs.length === 0) {
          setCursor(home, fullDayEndMs);
          cursorMs = fullDayEndMs;
          continue;
        }

        const chunkStartMs = chunkMsgs[0]!.created_at;
        const isDayComplete = lastConsumedIdx === dayMsgs.length - 1;
        const chunkEndMs = isDayComplete ? fullDayEndMs : chunkMsgs[chunkMsgs.length - 1]!.created_at;
        const remainingInDay = isDayComplete ? 0 : dayMsgs.length - 1 - lastConsumedIdx;
        const transcript = transcriptLines.join("\n\n");

        // Record which chunk is in flight. wiki_day_done advances to THIS chunk's end,
        // so the next iteration either continues this day or moves to the next day.
        try {
          const marker = path.join(wikiRoot(home), ".wiki", "current-day.json");
          fs.mkdirSync(path.dirname(marker), { recursive: true });
          fs.writeFileSync(
            marker,
            JSON.stringify({
              day: firstDay,
              startMs: chunkStartMs,
              endMs: chunkEndMs,
              fullDayEndMs,
              isDayComplete,
              remainingInDay,
            }),
            "utf8",
          );
        } catch { /* marker is advisory; day_done still validates */ }

        // Tasks created within this chunk's time window.
        const tasks = tasksInRange(ctx.db, userId, chunkStartMs, chunkEndMs);
        let tasksSection = "";
        if (tasks.length > 0) {
          const blocks = tasks.map((t) => {
            const files = parseResultFiles(t.result_files);
            const lines = [
              `### Task: ${t.title} [${t.status}]`,
              t.description ? `- brief: ${t.description}` : "",
              t.result_summary ? `- result: ${t.result_summary}` : "",
              files.length ? `- files: ${files.join(", ")}` : "",
            ].filter(Boolean);
            if (t.session_id) {
              const wmsgs = listSessionMessages(ctx.db, t.session_id);
              if (wmsgs.length > 0) {
                const wt = wmsgs.map((m) => messageToText(m.role, m.content, m.turn_number)).filter(Boolean).join("\n");
                lines.push(`- worker transcript:\n${wt.slice(0, 6000)}`);
              }
            }
            return lines.join("\n");
          });
          tasksSection = `\n## Tasks created on ${firstDay} (${tasks.length})\n${blocks.join("\n\n")}`;
        }

        // Rough progress: cursor position within the message time span.
        const denom = span.max - span.min || 1;
        const progress = Math.max(0, Math.min(1, (chunkEndMs - span.min) / denom));

        const statusDesc = isDayComplete
          ? (isAppendChunk
              ? `Day ${firstDay} (${LOCAL_TZ}) - final chunk (${chunkMsgs.length} messages, day complete).`
              : `Day ${firstDay} (${LOCAL_TZ}) - ${chunkMsgs.length} messages (day complete).`)
          : `Day ${firstDay} (${LOCAL_TZ}) - chunk (${chunkMsgs.length} messages, ${remainingInDay} remaining for this day).`;

        const instruction = isDayComplete
          ? `Record this day: write journal/daily/${firstDay} (wiki_journal_write level=daily period=${firstDay}${isAppendChunk ? " mode=append" : ""}) + any topic/entity/concept pages, [[wikilinked]]. Follow the 5-10 bullets budget and S-O-D 3-sentence model (no raw logs, no code blocks). Then call wiki_day_done({ throughMs: ${chunkEndMs} }).`
          : `Record this chunk: write journal/daily/${firstDay} (wiki_journal_write level=daily period=${firstDay} mode=append) + any topic/entity/concept pages. Follow the 5-10 bullets budget and S-O-D 3-sentence model. Do NOT write weekly/monthly roll-ups yet (${remainingInDay} messages remain for ${firstDay}). Then call wiki_day_done({ throughMs: ${chunkEndMs} }).`;

        const parts = [
          statusDesc,
          `Timeline progress ~${Math.round(progress * 100)}%.`,
          `\n## Transcript for ${firstDay} - each line prefixed with [HH:MM]\n${transcript || "(empty)"}`,
          tasksSection,
          `\n---\n${instruction}`,
        ].filter(Boolean);

        return {
          ok: true,
          text: parts.join("\n"),
          data: {
            done: false,
            day: firstDay,
            throughMs: chunkEndMs,
            messageCount: chunkMsgs.length,
            remainingInDay,
            isDayComplete,
            progress,
          },
        };
      }
    },
  };
}

function buildResetTool(): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_reset",
      description:
        "Wipe the ENTIRE wiki vault (all pages + the ingest progress cursor) so it can be rebuilt from scratch. Destructive and irreversible — only use when the user explicitly asks to clear/reset the wiki. Requires confirm:true.",
      parameters: Type.Object({
        confirm: Type.Boolean({ description: "Must be true to actually wipe the vault." }),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { confirm?: boolean };
      if (p.confirm !== true) {
        return { ok: false, text: "wiki_reset needs confirm:true — this wipes the whole wiki." };
      }
      const r = resetVault(ctx.userHomeDir);
      if (!r.ok) return { ok: false, text: `reset failed: ${r.reason}` };
      return { ok: true, text: `Wiki reset: removed ${r.removedPages} page(s) and cleared the progress cursor. Next update rebuilds from scratch.` };
    },
  };
}

function buildDayDoneTool(pctx?: PluginContext): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_day_done",
      description:
        "Advance the wiki progress cursor past a day or chunk you've finished recording. Pass throughMs from the wiki_next_day result. After this, wiki_next_day returns the next chunk or day.",
      parameters: Type.Object({
        throughMs: Type.Number({ description: "The throughMs value from wiki_next_day." }),
      }),
    },
    execute: (raw, tctx: AgentToolContext): ToolResult => {
      const p = raw as { throughMs?: number };
      let ms = typeof p.throughMs === "number" ? p.throughMs : 0;
      let day: string | null = null;
      let isDayComplete = true;
      let journalWrittenThroughMs = 0;
      try {
        const markerPath = path.join(wikiRoot(tctx.userHomeDir), ".wiki", "current-day.json");
        const marker = JSON.parse(fs.readFileSync(markerPath, "utf8")) as {
          day?: string;
          endMs?: number;
          isDayComplete?: boolean;
          journalWrittenThroughMs?: number;
        };
        if (typeof marker.endMs === "number" && marker.endMs > 0) {
          if (ms && Math.abs(ms - marker.endMs) > 1000) {
            console.error(
              `[wiki/day-done] throughMs=${new Date(ms).toISOString()} ignored; ` +
                `advancing to the chunk boundary ${new Date(marker.endMs).toISOString()} (${marker.day})`,
            );
          }
          ms = marker.endMs;
          day = marker.day ?? null;
          isDayComplete = marker.isDayComplete ?? true;
          journalWrittenThroughMs = marker.journalWrittenThroughMs ?? 0;
        }
      } catch {
        /* no marker: fall back to the argument, validated below */
      }
      if (!ms) return { ok: false, text: "throughMs is required (use the value from wiki_next_day)." };
      const journal = day ? readPage(tctx.userHomeDir, "journal/daily", day) : null;
      if (journalWrittenThroughMs !== ms || !journal || !/recall_range\(\s*\d+\s*,\s*\d+\s*\)/.test(journal)) {
        return { ok: false, text: "Persist the current daily journal with source turn references before advancing the cursor." };
      }
      setCursor(tctx.userHomeDir, ms);
      try {
        pctx?.broadcast("plugin_event", {
          event: "wiki:day_done",
          throughMs: ms,
          day,
        });
      } catch {
        /* best-effort */
      }
      if (ontologyRunKeys.has(runKey(tctx.tenantId, tctx.userId) + ":ontology")) {
        pushOntologyLog(
          runKey(tctx.tenantId, tctx.userId) + ":ontology",
          `day_done: ${new Date(ms).toISOString()} (wiki cursor; ontology cursor unchanged)`,
        );
      }
      const note = isDayComplete ? "day complete" : "chunk recorded; more chunks follow for this day";
      return { ok: true, text: `Cursor advanced to ${new Date(ms).toISOString()} (${note}). Call wiki_next_day for the next chunk or day.` };
    },
  };
}

// ─── journal tool (time dimension: daily → weekly → monthly → yearly) ─
//
// A/幂等: each level is written/rewritten in place. daily is filled as
// the agent processes a day's sessions; weekly/monthly/yearly are
// recomputed by reading their child level after a batch. Journals link
// to the topics/entities/concepts they touch, and topics link back to
// the days they span — the time layer and the thematic layer cross-
// reference each other.



/**
 * One-shot maintenance tool: bring existing journal titles in line with
 * the "period first" rule that new writes follow.
 *
 * Separate from `wiki_journal_write` because the two have different
 * blast radii. A write touches one page the caller just authored; this
 * walks every journal page the user has and rewrites its frontmatter.
 * Keeping them apart means the repair path is explicit and reversible
 * (dryRun first, then apply).
 */
function buildMigrateJournalTitlesTool(): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_migrate_journal_titles",
      description:
        "Repair existing journal page titles so they start with their period (e.g. \"2026-08-24 · 项目重构\"). Older pages were titled from whatever the worker supplied, so some carry no date and are hard to find in a date-sorted list. Only the frontmatter `title:` line is touched — the body is preserved byte-for-byte. Idempotent: pages already starting with their period are skipped. Run with dryRun:true first to see the diff.",
      parameters: Type.Object({
        dryRun: Type.Optional(
          Type.Boolean({ description: "Report what would change without writing. Default false." }),
        ),
        level: Type.Optional(
          Type.String({ description: "Restrict to one level: daily | weekly | monthly | yearly | all (default all)." }),
        ),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { dryRun?: boolean; level?: string };
      const level = String(p.level ?? "all");
      const allowed = ["all", ...JOURNAL_LEVELS];
      if (!allowed.includes(level)) {
        return {
          ok: false,
          text: `Invalid level "${level}". Use all | daily | weekly | monthly | yearly.`,
        };
      }
      const dryRun = p.dryRun === true;

      try {
        const r = migrateJournalTitles(ctx.userHomeDir, {
          dryRun,
          level: level as JournalLevel | "all",
        });

        const lines = [
          `${dryRun ? "Dry run — nothing written." : "Migration complete."}`,
          `scanned ${r.scanned} journal page(s): ${r.changed} ${dryRun ? "would change" : "changed"}, ${r.skipped} skipped.`,
        ];
        const changed = r.changes.filter((c) => !c.skippedReason);
        if (changed.length > 0) {
          lines.push("", dryRun ? "Would rename:" : "Renamed:");
          for (const c of changed.slice(0, 40)) {
            lines.push(`  ${c.path}\n    ${c.from}\n    → ${c.to}`);
          }
          if (changed.length > 40) {
            lines.push(`  …and ${changed.length - 40} more.`);
          }
        }
        const problems = r.changes.filter((c) => c.skippedReason);
        if (problems.length > 0) {
          lines.push("", "Skipped:");
          for (const c of problems.slice(0, 20)) {
            lines.push(`  ${c.path} — ${c.skippedReason}`);
          }
        }
        if (dryRun && r.changed > 0) {
          lines.push("", "Re-run with dryRun:false to apply.");
        }
        return { ok: true, text: lines.join("\n"), data: r };
      } catch (err) {
        return {
          ok: false,
          text: `migration failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}

function buildJournalWriteTool(db: TenantDbHandle, cfg?: EmbeddingConfig, pctx?: PluginContext): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_journal_write",
      description:
        "Create or overwrite a time-journal entry. Levels: daily (period YYYY-MM-DD), weekly (YYYY-Www, ISO week), monthly (YYYY-MM), yearly (YYYY). Fill `daily` as you process each day's sessions — note what was done that day and cross-link the topics/projects/concepts it touched with [[wikilinks]] (a day can span several topics; a topic can span several days). Recompute `weekly` by reading that week's dailies, `monthly` from its weeks, `yearly` from its months (roll-ups summarise, don't repeat detail; link down to the child entries). Writing is idempotent — safe to rewrite.",
      parameters: Type.Object({
        mode: Type.Optional(Type.String({ description: "append | overwrite. Daily defaults to append; use overwrite only after reading and reviewing the complete day. Roll-ups default to overwrite." })),
        level: Type.String({ description: "daily | weekly | monthly | yearly" }),
        period: Type.String({
          description: "Period key: daily=YYYY-MM-DD, weekly=YYYY-Www, monthly=YYYY-MM, yearly=YYYY.",
        }),
        title: Type.Optional(Type.String({ description: "Optional title; defaults to a labelled period." })),
        body: Type.String({ description: "Markdown body. Use [[wikilinks]] to topics/entities/concepts and child journal entries." }),
        links: Type.Optional(
          Type.Array(Type.String(), { description: "Related page paths, e.g. [\"topics/board-plugin\"]." }),
        ),
        tags: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "Short, stable labels for the things this entry is about — the recurring " +
              "subjects, not one-off details. Lowercase kebab-case, in English: " +
              "\"a2a\", \"bridge\", \"context-compaction\". Reuse the exact same label every " +
              "time the same thing appears; the ontology pass counts how many entries carry " +
              "each tag, so a synonym splits the count. A tag does not need a page.",
          }),
        ),
      }),
    },
    execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
      const p = raw as {
        level?: string;
        period?: string;
        title?: string;
        body?: string;
        links?: string[];
        tags?: string[];
        mode?: string;
      };
      const level = String(p.level ?? "") as JournalLevel;
      if (!JOURNAL_LEVELS.includes(level)) {
        return { ok: false, text: `Invalid level "${p.level}". Use daily | weekly | monthly | yearly.` };
      }
      const period = String(p.period ?? "").trim();
      if (!isValidPeriod(level, period)) {
        return {
          ok: false,
          text: `Invalid ${level} period "${period}". Expected ${level === "daily" ? "YYYY-MM-DD" : level === "weekly" ? "YYYY-Www" : level === "monthly" ? "YYYY-MM" : "YYYY"}.`,
        };
      }
      const section = `journal/${level}`;
      const file = resolvePage(ctx.userHomeDir, section, period);
      if (!file) return { ok: false, text: `Unsafe journal path: ${section}/${period}` };
      const body = String(p.body ?? "").trim();
      if (!body) return { ok: false, text: "body is required" };
      const label = periodLabel(level, period);
      // Date first, always. The journal's identity is the day it records,
      // and a title that only sometimes carries it makes the list
      // unscannable: "项目重构讨论" gives no hint which day it covers
      // until you open it. When the agent supplies a description, keep
      // it — but behind the period, not instead of it.
      const ownTitle = String(p.title ?? "").trim();
      const title = normalizeJournalTitle(level, period, ownTitle);
      const links = Array.isArray(p.links) ? p.links.filter((l) => typeof l === "string") : undefined;

      // Tags are normalised here, not by the model: a label written as
      // "A2A" on Monday and "a2a" on Tuesday must count as one thing, or
      // the tally that decides whether a class is worth creating is
      // measuring spelling rather than frequency.
      const normalizeTag = (raw: string): string =>
        raw
          .trim()
          .toLowerCase()
          .replace(/[\s_]+/g, "-")
          .replace(/[^a-z0-9-]/g, "")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "");
      const tags = Array.isArray(p.tags)
        ? [...new Set(p.tags.map((t) => (typeof t === "string" ? normalizeTag(t) : "")).filter(Boolean))]
        : undefined;

      const mode = String(p.mode ?? (level === "daily" ? "append" : "overwrite")).trim().toLowerCase();
      if (mode !== "append" && mode !== "overwrite") return { ok: false, text: "mode must be append or overwrite" };
      let finalBody = body;
      let finalLinks = links;
      let finalTags = tags;

      if (mode === "append" && fs.existsSync(file)) {
        try {
          const existingRaw = fs.readFileSync(file, "utf8");
          const fmEnd = existingRaw.startsWith("---") ? existingRaw.indexOf("\n---", 3) : -1;
          let existingBody = existingRaw;
          if (fmEnd >= 0) {
            const fm = existingRaw.slice(0, fmEnd);
            existingBody = existingRaw.slice(fmEnd + 4).replace(/^\n+/, "");
            const tm = fm.match(/\ntags:\n((?:\s*-\s*.+\n?)+)/);
            if (tm) {
              const prevTags = tm[1]!.split("\n")
                .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^"|"$/g, ""))
                .filter(Boolean);
              finalTags = [...new Set([...(prevTags || []), ...(tags || [])])];
            }
            const lm = fm.match(/\nlinks:\n((?:\s*-\s*.+\n?)+)/);
            if (lm) {
              const prevLinks = lm[1]!.split("\n")
                .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^"|"$/g, ""))
                .filter(Boolean);
              finalLinks = [...new Set([...(prevLinks || []), ...(links || [])])];
            }
          }
          finalBody = `${existingBody.trim()}\n\n---\n\n${body}`;
        } catch (err) {
          return { ok: false, text: `Cannot append: failed to read existing journal; old journal and cursor retained: ${err}` };
        }
      }

      const isDraft = mode === "append";
      const status = isDraft ? "draft" : "active";
      const cleanTitle = title.replace(/\s*\(Draft\)$/i, "");
      const finalTitle = isDraft ? `${cleanTitle} (Draft)` : cleanTitle;

      const content = renderPage(
        {
          pageType: "journal",
          level,
          period,
          periodLabel: label,
          title: finalTitle,
          updatedAt: new Date().toISOString(),
          status,
          links: finalLinks,
          tags: finalTags,
        },
        `${finalBody}\n`,
      );
      try {
        writePage(file, content);
      } catch (err) {
        return { ok: false, text: `write failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      try {
        pctx?.broadcast("plugin_event", {
          event: "wiki:journal_written",
          section,
          period,
        });
      } catch {
        /* best-effort */
      }
      if (level === "daily" && mode === "overwrite") {
        try {
          const reviewDir = path.join(wikiRoot(ctx.userHomeDir), ".wiki");
          const reviewFile = path.join(reviewDir, `journal-review-${period}.json`);
          if (fs.existsSync(reviewFile)) {
            fs.unlinkSync(reviewFile);
          }
        } catch { /* ignore */ }
      }
      // Cheap size-based review scheduling, persisted across worker/server lifetimes.
      let reviewHint = "";
      if (level === "daily" && mode === "append") {
        try {
          const reviewDir = path.join(wikiRoot(ctx.userHomeDir), ".wiki");
          const reviewFile = path.join(reviewDir, `journal-review-${period}.json`);
          let lastRequestedAt = 0;
          if (fs.existsSync(reviewFile)) {
            lastRequestedAt = Number(JSON.parse(fs.readFileSync(reviewFile, "utf8")).lastRequestedAt) || 0;
          }
          const now = Date.now();
          const bytes = Buffer.byteLength(finalBody, "utf8");
          const rollingCfg = readRollingConfig(
            wikiRoot(ctx.userHomeDir),
            (pctx?.tenantConfig as Record<string, unknown> | undefined)?.models as { rollingWikiHistory?: Partial<WikiRollingConfig> } | undefined,
            pctx?.pluginConfig as Partial<WikiRollingConfig> | undefined,
          );
          const thresholdBytes = rollingCfg.journalReviewBytes;
          const cooldownMs = rollingCfg.journalReviewCooldownMs;
          if (journalReviewDue(bytes, lastRequestedAt, now, thresholdBytes, cooldownMs)) {
            fs.mkdirSync(reviewDir, { recursive: true });
            fs.writeFileSync(reviewFile, JSON.stringify({ lastRequestedAt: now }), "utf8");
            reviewHint = `; reviewRequired=true (${bytes} UTF-8 bytes). Read the FULL saved journal and review against daily index rules; overwrite only if necessary. Preserve decisions, constraints, unresolved items and source pointers.`;
          }
        } catch (err) {
          ctx.log.warn(`[wiki/journal] review scheduling deferred: ${err}`);
        }
      }
      // Certify only a successfully persisted write for the in-flight chunk.
      if (level === "daily") {
        try {
          const markerPath = path.join(wikiRoot(ctx.userHomeDir), ".wiki", "current-day.json");
          const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
          if (marker.day === period && Number.isFinite(marker.endMs)) {
            fs.writeFileSync(markerPath, JSON.stringify({ ...marker, journalWrittenThroughMs: marker.endMs }), "utf8");
          }
        } catch { /* No certification means day_done retains the old cursor. */ }
      }
      // Only daily entries see raw days, so only they feed the tally.
      // Weekly/monthly/yearly carry the same tags upward for reading, but
      // counting them again would multiply every day by three.
      if (level === "daily" && tags && tags.length > 0) {
        try {
          const before = readLedger(ctx.userHomeDir);
          const next = applyTags(before, period, tags);
          writeLedger(ctx.userHomeDir, next);
          ctx.log.info(
            `[wiki/tags] ${period}: ${tags.length} tag(s) recorded, ${Object.keys(next.tags).length} total`,
          );
        } catch (err) {
          // Silent here is what made "tags exist in the file, ledger does
          // not exist" impossible to diagnose: the entry is written either
          // way, but the failure must be visible.
          ctx.log.warn(
            `[wiki/tags] ${period}: tally failed — ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (embeddingEnabled(cfg)) {
        const emb = await indexPage(
          new WikiIndex(db, ctx.userId),
          cfg,
          `${section}/${period}`,
          `${title}\n\n${finalBody}`,
        );
        if (!emb.ok) {
          ctx.log.warn(
            `[wiki/embed] journal_write ${section}/${period} FAILED: ${emb.reason}`,
          );
          return {
            ok: true,
            text: `wrote ${section}/${period} — ⚠️ semantic index NOT updated (embedding failed: ${emb.reason}). The page is saved but won't be semantically searchable until the embedding model is reachable.${reviewHint}`,
          };
        }
        ctx.log.info(`[wiki/embed] journal_write ${section}/${period} → indexed`);
      } else {
        ctx.log.warn(
          `[wiki/embed] journal_write ${section}/${period} SKIPPED — no embedding config in this context`,
        );
      }
      return { ok: true, text: `wrote ${section}/${period}${reviewHint}` };
    },
  };
}

// ─── knowledge base tools ───────────────────────────────────────

import {
  loadKbConfig,
  ensureKbFolder,
  scanAndDiff,
  getKbStatus,
  loadIndex,
  saveIndex,
  fileFingerprint,
  readTextChunks,
  writeKnowledgePage,
  categorizeFile,
  cleanupStale,
  cleanupBeforeReindex,
  KB_WORKER_ROLE,
  buildKbScanPrompt,
  listKnowledgeBaseFiles,
  type KbFileEntry,
} from "./knowledge-base.js";

const log = {
  info: (msg: string, ...a: unknown[]) => console.log('[wiki/server]', msg, ...a),
  warn: (msg: string, ...a: unknown[]) => console.warn('[wiki/server]', msg, ...a),
  error: (msg: string, ...a: unknown[]) => console.error('[wiki/server]', msg, ...a),
  debug: (msg: string, ...a: unknown[]) => { if (process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace') console.log('[wiki/server] [debug]', msg, ...a); },
};







/**
 * Prompt for the ontology refine worker.
 *
 * Two jobs, in this order: propose schema changes the pages need, then
 * write the proposal as a complete ttl. It never touches the live schema
 * — applying is a deliberate click in the UI.
 */
/**
 * What the schema pass should look at this run.
 *
 * The wiki index and the ontology share their sources but not their
 * progress: this message tells the worker which knowledge files are new
 * since its own cursor, so a second run reviews what was added instead of
 * re-reading the whole base.
 */
function ontologyScopeMessage(
  pages: Array<{ path: string }>,
  pendingKb: Array<{ relPath: string }>,
  cursor: { timelineMs: number; knowledgeFiles: string[] },
  opts?: { timeline?: string; chunkIndex?: number; chunkCount?: number; days?: number },
): string {
  const lines = [
    "Evaluate whether the current ontology covers what these sources contain.",
    "Do not write wiki pages — this pass only proposes schema changes.",
    "",
    `Wiki pages already written: ${pages.length}`,
    cursor.timelineMs > 0
      ? `Timeline considered so far: up to ${new Date(cursor.timelineMs).toISOString()}`
      : "Timeline considered so far: nothing",
    "",
  ];

  // The conversation slice is delivered as input, not fetched by a tool.
  // Delegating "go read the history" to the model is what produced three
  // runs that finished 110 days in two minutes without reading any of it.
  if (opts?.timeline) {
    lines.push(
      `## Conversation transcript — chunk ${(opts.chunkIndex ?? 0) + 1}/${opts.chunkCount ?? 1}, ${opts.days ?? 0} day(s)`,
      "",
      opts.timeline,
      "",
    );
  }
  if (pendingKb.length > 0) {
    lines.push(`New knowledge-base files since the last pass (${pendingKb.length}):`);
    for (const f of pendingKb.slice(0, 40)) lines.push(`- ${f.relPath}`);
    if (pendingKb.length > 40) lines.push(`… and ${pendingKb.length - 40} more`);
  } else {
    lines.push("No new knowledge-base files since the last pass.");
  }
  lines.push(
    "",
    "Read what is necessary, then call ontology_propose with the complete revised ttl.",
  );
  return lines.join("\n");
}

function ontologyRefinePrompt(cfg: EmbeddingConfig | undefined): string {
  const lang = cfg ? "" : "";
  return [
    "You are refining a personal memory ontology — the schema that shapes how this user's wiki is stored.",
    "",
    "## Steps — work in this order, do not reorder them",
    "",
    "1. Call `ontology_read` once to get the current schema (Turtle).",
    "2. WALK THE TIMELINE FIRST. Call `wiki_next_day` to fetch the next unrecorded day of the user's conversation, read it, then call `wiki_day_done({ throughMs })` to advance the ontology cursor. Repeat until `wiki_next_day` reports done:true.",
    "   Do NOT stop early. Do NOT skip this because the knowledge base looks sufficient. A schema evaluated without reading the conversation is not an evaluation — it is a guess about a vault you have not looked at.",
    "   While reading, note: the kinds of thing that keep coming up, the verbs that describe how they relate, and anything that appears exactly once (which is never a class).",
    "3. Only after the timeline is exhausted: read the new knowledge-base files with `wiki_kb_read_file`, then `wiki_kb_mark_done`.",
    "4. Then `wiki_list_pages` and `wiki_read` a sample — what was already synthesised, and which pages sit under a class that does not describe them.",
    "5. Determine what the schema is missing:",
    "   - entity kinds that keep appearing but have no class",
    "   - relationships described in prose that no property captures",
    "   - classes in the schema that nothing uses",
    "6. Produce a COMPLETE replacement ttl: current schema + your additions. Keep every existing class and property unless it is clearly dead. Preserve `@prefix` lines and `owl:versionInfo` (bump the patch number).",
    "7. Call `ontology_propose` with the full ttl text and a short rationale.",
    "",
    "If the evidence does not justify any change, say so and do not call `ontology_propose`. A stable schema is a result, not a failure.",
    "",
    "## Rules",
    "",
    "SCALE",
    "- Add, don't rewrite. A schema change reinterprets every existing page.",
    "- Keep it small: this batch should add roughly 3-8 classes and 2-6 properties. An ontology with 200 classes is worse than one with 15 the agent actually uses.",
    "",
    "SCALE — hard limits, not guidance.",
    "- The schema MUST stay at 20 classes or fewer. At the limit, adding one requires merging or removing another in the same proposal, and the rationale must name what was merged.",
    "- Most additions are not classes. Before proposing any class, walk this ladder and stop at the first rung that works:",
    "    1. Could it be a VALUE of an existing property?      → add the value, not a class.",
    "    2. Could it be an INSTANCE of an existing class?    → the page already expresses it.",
    "    3. Could it be a SECTION inside an existing page?   → write a heading, not a class.",
    "    4. Only then: is it a SIBLING class of existing ones?",
    "  Adding a class is the last resort, not the first idea.",
    "- A class earns its place only with at least THREE instances. Count them across pages, journal entries, AND the conversations you just read — an instance that only ever appears in the transcript still counts. A vault with zero pages and 114 days of history is full of instances, not empty.",
    "- Never add a class for something mentioned once. One conversation is an anecdote; a class is a structure.",
    "- A class that would admit most of the vault is not a class. \"Topic\"-shaped classes — anything a page can be *about* — always do, because every page has a subject. Subject matter belongs in the body, never in `type`.",
    "- When two proposed classes differ only by wording, they are one class. Keep the one already in the schema.",
    "  Observed failure: the schema grew from 12 to 26 classes over a few passes, then to 15 overlapping ones, and one vault ended with 68 pages typed Topic and 66 typed Project — most of them artifacts and technologies that belonged elsewhere. Complexity was mistaken for coverage.",
    "- Every class needs `rdfs:label` and a one-line `rdfs:comment`.",
    "- Every property needs `rdfs:domain` and `rdfs:range`.",
    "- Do not invent relationships you did not see in the pages.",
    "",
    "DEFINITIONS — a class is only usable if a writer can decide where a page belongs without guessing.",
    "- Every class `rdfs:comment` MUST answer three things in one or two sentences:",
    "    1. What goes here (the shape of the thing, not the topic of the page).",
    "    2. What does NOT go here, named against its nearest neighbour.",
    "    3. The test a writer applies: which question settles it.",
    "  Example of a good comment: `A file, repository, board, script or report — something that can be opened or run. NOT a project: a project is the effort, an artifact is what came out of it. Test: can you point at a file? → Artifact.`",
    "  Example of a bad comment: `A thematic subject or cross-cutting architectural area.` — every page has a theme, so this admits everything and decides nothing.",
    "",
    "DISJOINTNESS — classes at the same level must not overlap.",
    "- Before adding a class, name its nearest neighbour and write the sentence that separates them. If that sentence contains \"usually\" or \"mostly\", the boundary is not real: merge them or move one down a level.",
    "- Classes that answer different questions must not sit side by side. \"What is it?\" (Project / Artifact / Technology) and \"What is it about?\" (Topic) are two axes, not two siblings. A page has one kind; its subject matter is carried by the page body, not by its class.",
    "  Observed failure: a schema added Topic next to Project, so 68 pages were filed as Topic including road-show decks (Artifacts), design-skill write-ups (Concepts) and audit-API research (Technologies). No rule could have sorted them, because Topic was a second axis pretending to be a class.",
    "- When a proposed class would swallow most existing pages, it is not a class. Reject it and say which existing classes already cover those pages.",
    "",
    "DECISION ORDER — publish this order in the rationale so a writer can follow it:",
    "  1. Is it a file, repo, board, script, dataset or report? → Artifact",
    "  2. Is it enabled/disabled as an extension?              → Plugin",
    "  3. Is it an ongoing effort with a goal?                 → Project",
    "  4. Is it software, a protocol, platform or framework?   → Technology",
    "  5. Is it a settled choice to follow?                    → Decision",
    "  6. Is it a first-time success or verified capability?   → Event",
    "  7. Is it a person / a company or team?                  → Person / Organization",
    "  8. Is it still unfinished?                              → OpenItem",
    "  9. None of the above → leave it untyped and say so; do not invent a home.",
    "",
    "STRUCTURE — a class without a position is a defect, not a feature.",
    "- Every new class MUST declare `rdfs:subClassOf` pointing at an existing class. A new class that is genuinely a second root is rare; justify it in the rationale or attach it.",
    "  Observed failure: a proposal added Service, Model, Topic and Requirement as top-level classes next to Artifact and Concept, which broke the existing tree and left the Hierarchy view with nothing to draw.",
    "- Before adding a class, run this test — all three must hold:",
    "    1. No existing class covers the instances (check the subclass list, not just the name).",
    "    2. The new class is a SIBLING of existing ones, not their parent or synonym.",
    "    3. At least three existing pages are instances of it. A class for one page is a page, not a class.",
    "- Prefer making the new class a subclass of the closest existing one over placing it at the root. Service is an Artifact; Model is a Technology; Requirement and Topic are Concepts.",
    "- Never add a class whose definition overlaps an existing one. If two names describe the same instances, keep the existing one and say so in the rationale.",
    "",
    "DOMAIN AND RANGE — narrow beats broad.",
    "- Declare only the combinations you actually observed. Do not pre-cover every plausible class: a range listing nine classes accepts almost anything and therefore checks nothing.",
    "  Observed failure: mentions was given a nine-class range covering half the ontology, so the write-time validator would never reject a wrong edge.",
    "- Write the plain form `rdfs:range :A, :B`. Use an `owl:unionOf` blank node only when the class list is long enough that the plain form is unreadable — both parse the same, but the plain form survives more tooling.",
    "- If a property would need a range of more than four classes, the property is probably two properties. Split it.",
    "",
    "PRESERVE",
    "- Keep every existing `rdfs:subClassOf`. Removing one flattens the tree for every page already typed under it.",
    "- Keep every existing property that any page uses. A property nothing uses may be dropped, and the rationale should say which.",
    "- Preserve `@prefix` lines and bump `owl:versionInfo` by one patch.",
    "",
    "Reply in English for the rationale; the ttl comments stay in English.",
  ].join("\n");
}

/**
 * Report the ontological type (and optionally relations) of one wiki page.
 *
 * The inference worker reads pages itself, then records one verdict per
 * page here. Nothing is written to the vault: verdicts accumulate in a
 * proposal file so a wrong call can be spotted before it rewrites 400
 * pages' frontmatter.
 */
function buildOntologyInferTool(): AgentTool {
  return {
    schema: {
      name: "ontology_infer",
      description:
        "Record the ontology classification for one wiki page. Call once per page after reading it. Writes to a proposal, never to the page itself.",
      parameters: Type.Object({
        path: Type.String({ description: 'Page path, e.g. "entities/tianshu-project".' }),
        type: Type.Optional(
          Type.String({ description: "Class id from ontology_read(). Omit when nothing fits." }),
        ),
        relations: Type.Optional(
          Type.Array(
            Type.Object({
              relation: Type.String({ description: "Property id from the schema." }),
              targets: Type.Array(Type.String(), { description: "Page paths this page points at." }),
            }),
            { description: "Object-property edges. Only use properties declared in the schema." },
          ),
        ),
        note: Type.Optional(Type.String({ description: "Why this call is uncertain, if it is." })),
      }),
    },
    execute: (raw, toolCtx: AgentToolContext): ToolResult => {
      const p = raw as {
        path?: string;
        type?: string;
        relations?: Array<{ relation: string; targets: string[] }>;
        note?: string;
      };
      const pagePath = String(p.path ?? "").trim();
      if (!pagePath) return { ok: false, text: "path is required" };

      const parsed = parseOntology(loadOntologyTtl(toolCtx.userHomeDir));
      const classes = classIdSet(parsed);
      const verdict: InstanceVerdict = {
        path: pagePath,
        type: null,
        ...(p.note ? { note: p.note } : {}),
      };
      if (p.type) {
        if (!classes.has(p.type)) {
          // A wrong type silently drops the page from every typed query,
          // so reject it and let the model pick a declared one.
          return {
            ok: false,
            text: `Unknown type "${p.type}". Declared classes: ${[...classes].sort().join(", ")}`,
          };
        }
        verdict.type = p.type;
      }
      if (Array.isArray(p.relations) && p.relations.length > 0) {
        const known = new Set(parsed.properties.keys());
        const bad = p.relations.map((r) => r.relation).filter((r) => !known.has(r));
        if (bad.length > 0) {
          return {
            ok: false,
            text: `Unknown relation(s): ${bad.join(", ")}. Declared: ${[...known].sort().join(", ")}`,
          };
        }
        verdict.relations = p.relations
          .filter((r) => Array.isArray(r.targets) && r.targets.length > 0)
          .map((r) => ({ relation: r.relation, targets: r.targets.slice(0, 20) }));
      }

      // Accumulate on disk so a long run survives a crash mid-way.
      const home = toolCtx.userHomeDir;
      const existing = readInstanceProposal(home, "instances-running.json") ?? {
        createdAt: Date.now(),
        verdicts: [],
        unclassified: [],
      };
      existing.verdicts = existing.verdicts.filter((v) => v.path !== pagePath);
      existing.verdicts.push(verdict);
      fs.mkdirSync(proposalsDir(home), { recursive: true });
      fs.writeFileSync(
        path.join(proposalsDir(home), "instances-running.json"),
        JSON.stringify(existing, null, 2),
        "utf8",
      );
      return {
        ok: true,
        text: `Recorded ${pagePath} → ${verdict.type ?? "(unclassified)"}${
          verdict.relations ? `, ${verdict.relations.length} relation(s)` : ""
        }`,
        data: { recorded: existing.verdicts.length },
      };
    },
  };
}

/** Read the user's current ontology schema (Turtle). Seeds from the
 *  plugin template on first call so the worker always has something. */
function buildOntologyReadTool(): AgentTool {
  return {
    schema: {
      name: "ontology_read",
      description:
        "Read the personal memory ontology: the classes you may use as a page `type`, and the " +
        "relations you may use between pages. Returns a usable table (class names with their " +
        "definition and parent, plus relations with domain → range), not raw Turtle.",
      parameters: Type.Object({}),
    },
    execute: (_raw, toolCtx: AgentToolContext): ToolResult => {
      const ttl = loadOntologyTtl(toolCtx.userHomeDir);
      const parsed = parseOntology(ttl);
      return {
        ok: true,
        text: renderOntologyForAgent(parsed),
        data: {
          classes: [...parsed.classes.keys()].sort(),
          properties: [...parsed.properties.keys()].sort(),
          version: parsed.version,
        },
      };
    },
  };
}

/**
 * Render the ontology as instructions rather than as a document.
 *
 * The old version returned the raw ttl, which is precise but not usable:
 * most classes had no comment, so the model had to guess what `Decision`
 * meant and defaulted to the safest class it recognised. This prints the
 * class tree with each definition attached, then the relation matrix, so a
 * writer can pick by meaning instead of by name familiarity.
 */
function renderOntologyForAgent(parsed: ParsedOntology): string {
  const childrenOf = new Map<string, string[]>();
  const roots: string[] = [];
  for (const [id, cls] of parsed.classes) {
    const parents = cls.subClassOf ?? [];
    if (parents.length === 0) roots.push(id);
    for (const sup of parents) {
      childrenOf.set(sup, [...(childrenOf.get(sup) ?? []), id]);
    }
  }
  const sortIds = (ids: string[]) => [...ids].sort((a, b) => a.localeCompare(b));
  const def = (id: string): string => {
    const cls = parsed.classes.get(id);
    const text = cls?.comment?.trim() || cls?.label?.trim() || "";
    return text;
  };

  const lines: string[] = [];
  lines.push(
    `ONTOLOGY v${parsed.version ?? "?"} — ${parsed.classes.size} classes, ${parsed.properties.size} relations.`,
    "Use exactly these class ids as a page `type`. Subclasses inherit their parent's meaning; " +
      "abstract classes (those with children) must not be used directly.",
    "",
    "CLASSES:",
  );

  const emit = (id: string, depth: number): void => {
    const kids = childrenOf.get(id) ?? [];
    const isAbstract = kids.length > 0;
    const pad = "  ".repeat(depth + 1);
    const mark = isAbstract ? " (abstract)" : "";
    const text = def(id);
    lines.push(`${pad}${id}${mark}${text ? ` — ${text}` : ""}`);
    for (const kid of sortIds(kids)) emit(kid, depth + 1);
  };
  for (const root of sortIds(roots)) emit(root, 0);

  // Relation matrix. Domain/range are what make a relation checkable, so
  // they are printed as written and never inferred.
  const objProps = [...parsed.properties.entries()]
    .filter(([, p]) => p.kind === "object")
    .sort((a, b) => a[0].localeCompare(b[0]));
  const dataProps = [...parsed.properties.entries()]
    .filter(([, p]) => p.kind === "data")
    .sort((a, b) => a[0].localeCompare(b[0]));

  if (objProps.length) {
    lines.push("", "RELATIONS (page → page). Domain is the subject's class, range the target's:");
    for (const [id, prop] of objProps) {
      const dom = prop.domain?.length ? prop.domain.join("|") : "any";
      const rng = prop.range?.length ? prop.range.join("|") : "any";
      const label = prop.label && prop.label !== id ? ` (${prop.label})` : "";
      lines.push(`  ${id}${label} :: ${dom} → ${rng}`);
    }
  }
  if (dataProps.length) {
    lines.push("", "ATTRIBUTES (page → literal), used in frontmatter, not in `relations`:");
    lines.push("  " + dataProps.map(([id]) => id).join(", "));
  }

  lines.push(
    "",
    "WHEN WRITING A PAGE:",
    "1. Pick the class whose definition matches what the page is about. If two fit, pick the more specific subclass.",
    "2. Set `type` to that id exactly. Never invent a class id.",
    "3. Put relations in `relations: { <relation-id>: [<page path>, ...] }` using only the ids above,",
    "   and only when the subject and target classes fall inside that relation's domain → range.",
    "4. If nothing in the ontology fits what you have to record, say so in your summary instead of",
    "   forcing a false class — the schema is meant to evolve, but by proposal, not by drift.",
  );
  return lines.join("\n");
}

/**
 * Save a proposed schema./**
 * Save a proposed schema. Writes to ontology/proposals/, never to the
 * live ontology.ttl: applying a schema changes what every existing page
 * means, so it stays a deliberate human action.
 */
function buildOntologyProposeTool(): AgentTool {
  return {
    schema: {
      name: "ontology_propose",
      description:
        "Save a proposed replacement ontology (full Turtle text) for the user to review. Does not change the live schema. Include every existing class/property you want to keep.",
      parameters: Type.Object({
        ttl: Type.String({ description: "Complete Turtle document: existing schema plus additions." }),
        rationale: Type.String({ description: "One or two sentences: what you added and why." }),
      }),
    },
    execute: (raw, toolCtx: AgentToolContext): ToolResult => {
      const p = raw as { ttl?: string; rationale?: string };
      const ttl = (p.ttl ?? "").trim();
      if (!ttl) return { ok: false, text: "ttl is required" };

      const current = parseOntology(loadOntologyTtl(toolCtx.userHomeDir));
      let next: ReturnType<typeof parseOntology>;
      try {
        next = parseOntology(ttl);
      } catch (err) {
        return {
          ok: false,
          text: `ttl does not parse: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (next.classes.size === 0) {
        return { ok: false, text: "proposal has no classes — the schema would be destroyed" };
      }
      // A proposal that drops most of the existing schema is almost
      // always a rewrite that lost its footing, not a deliberate purge.
      const lost = [...current.classes.keys()].filter((c) => !next.classes.has(c));
      if (current.classes.size > 0 && lost.length > current.classes.size / 2) {
        return {
          ok: false,
          text: `proposal drops ${lost.length}/${current.classes.size} existing classes (${lost.join(", ")}). Additions only; rebuild the full text if this is intentional.`,
        };
      }

      // Structural checks. A proposal that parses is not a proposal that
      // is usable: a flat set of classes draws no hierarchy, and a range
      // wide enough to accept everything validates nothing. Rejecting here
      // with a concrete reason is the only way the worker learns the rule —
      // the prompt alone produced exactly these two defects.
      const problems: string[] = [];
      const addedClasses = [...next.classes.keys()].filter((c) => !current.classes.has(c));
      const addedProps = [...next.properties.keys()].filter((k) => !current.properties.has(k));

      for (const id of addedClasses) {
        const cls = next.classes.get(id)!;
        if ((cls.subClassOf ?? []).length === 0) {
          const known = [...current.classes.keys()].sort().join(", ");
          problems.push(
            `class "${id}" is a new root. Attach it with rdfs:subClassOf to the closest existing class (or justify in the rationale if it really is a second root). Existing: ${known}`,
          );
        }
      }

      for (const [id, prop] of next.properties) {
        if (prop.kind !== "object") continue;
        // Only checks properties this proposal touches: an old wide range
        // is not something to fail a new proposal over.
        if (!addedClasses.length && !addedProps.includes(id)) continue;
        if ((prop.domain ?? []).length === 0) {
          problems.push(`relation "${id}" has no rdfs:domain`);
        }
        if ((prop.range ?? []).length === 0) {
          problems.push(`relation "${id}" has no rdfs:range`);
        }
        if ((prop.range ?? []).length > 4) {
          problems.push(
            `relation "${id}" has a ${(prop.range ?? []).length}-class range (${(prop.range ?? []).join(", ")}). A range that broad accepts almost any edge; declare only the combinations the pages actually show, or split the property.`,
          );
        }
      }

      if (problems.length) {
        {
          const rk = runKey(toolCtx.tenantId, toolCtx.userId);
          pushOntologyLog(
            rk + ":ontology",
            `propose: REJECTED (${problems.length} issue(s)) — ${problems[0]?.slice(0, 160)}`,
          );
        }
        return {
          ok: false,
          text:
            "Proposal rejected — fix these and call ontology_propose again:\n  " +
            problems.join("\n  ") +
            "\n(Nothing was saved.)",
        };
      }

      const name = writeProposal(toolCtx.userHomeDir, ttl);
      const added = addedClasses;
      {
        // A rejected proposal and a never-attempted one look identical from
        // the run log ("summary says Proposed, no file on disk"). Record the
        // outcome at the tool boundary so the panel can tell them apart.
        const rk = runKey(toolCtx.tenantId, toolCtx.userId);
        pushOntologyLog(rk + ":ontology", `propose: saved ${name} (+${added.length} classes)`);
      }
      return {
        ok: true,
        text: [
          `Proposal saved: ${name}`,
          `Classes: ${current.classes.size} → ${next.classes.size}${added.length ? ` (+${added.join(", +")})` : ""}`,
          `Properties: ${current.properties.size} → ${next.properties.size}${addedProps.length ? ` (+${addedProps.join(", +")})` : ""}`,
          p.rationale ? `\nRationale: ${p.rationale}` : "",
        ].filter(Boolean).join("\n"),
        data: { name, addedClasses: added, addedProperties: addedProps },
      };
    },
  };
}

/**
 * System prompt for the instance-inference worker.
 *
 * Two rules shape it: never invent a class (the tool rejects undeclared
 * ids anyway) and never force a fit — an unclassified page is honest and
 * reviewable, a wrongly classified one is silent corruption.
 */
/**
 * Prompt for the re-filing worker.
 *
 * The point is not to make every page match the schema, it is to make the
 * schema's own distinctions apply. So the decision order is printed as the
 * procedure, and "does this already fit?" is the first question — a
 * migration that rewrites fifty correct pages teaches nothing and risks
 * losing detail the writer put there.
 */
/** Tools for creating pages from journal evidence.
 *
 *  wiki_write_page is here and wiki_read is not: the worker's evidence is
 *  the journal (via wiki_search), and its only output is a page. Reading
 *  arbitrary pages invites it to rewrite things this pass does not own. */
const ONTOLOGY_MATERIALIZE_TOOLS = [
  "wiki_search",
  "wiki_list_pages",
  "wiki_read",
  "ontology_read",
  "wiki_write_page",

  "task_complete",];

/**
 * Tools for the entity pass.
 *
 * Distinct from materialise: that one creates one page per recurring theme,
 * which by construction produces no actors and no decisions — a tag names an
 * area, not a thing. This pass reads the journal prose, counts how often each
 * candidate appears, and creates a page only for those above the threshold.
 *
 * wiki_read is here so a candidate can be confirmed against the entry it came
 * from; wiki_search finds the other days the same name shows up in.
 */
const ONTOLOGY_ENTITY_TOOLS = [
  "wiki_search",
  "wiki_list_pages",
  "wiki_read",
  "ontology_read",
  "wiki_write_page",
  // Narrowing down: a monthly summary names the entity, the weekly and daily
  // entries say what it did, and the original conversation settles anything
  // still ambiguous. recall_range is the last step, used only when the
  // summaries disagree or the detail matters.
  "recall_range",
  "task_complete",
];

/** Prompt for the entity-extraction pass. */
function ontologyEntityPrompt(parsed: ReturnType<typeof parseOntology>): string {
  const children = new Set<string>();
  for (const c of parsed.classes.values()) for (const sup of c.subClassOf ?? []) children.add(sup);

  const classes = [...parsed.classes.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => {
      const marks = [
        c.subClassOf?.length ? `subClassOf ${c.subClassOf.join(", ")}` : "root",
        children.has(c.id) ? "ABSTRACT — not usable as a type" : "leaf",
      ];
      return `- ${c.id} (${marks.join("; ")})${c.comment ? ` — ${c.comment}` : ""}`;
    })
    .join("\n");

  return [
    "You are filling the vault with concrete entities, working from the daily journals.",
    "",
    "The vault already has one page per recurring theme. What it lacks is the cast:",
    "the people, the organisations, the decisions that were settled, the things that",
    "first worked. A theme page says 'bridge'; an entity page says who built it, what",
    "it replaced, and what it made possible.",
    "",
    "## Classes",
    classes,
    "",
    "## You are given",
    "A list of candidates already counted across the journals, each with the number of",
    "days it appeared and the days themselves. Counting was done in code — do not",
    "recount, and do not add new candidates of your own.",
    "",
    "## The pages ARE the output",
    "This pass is judged by one thing: whether pages exist on disk when it",
    "finishes. A summary that describes the entities you created is worth",
    "nothing if the pages were never written — and that has already happened",
    "twice. Do not write a report instead of calling the tool.",
    "",
    "Work through the entities ONE AT A TIME, in this exact loop:",
    "  1. Pick the next entity.",
    "  2. Read what you need to know what it is (next section).",
    "  3. Call `wiki_write_page`. Wait for the result.",
    "  4. If the tool returned an error, fix the input and call it again.",
    "  5. Only then move to the next entity.",
    "Never batch: do not read five entities and then write one summary about",
    "them. Each entity is one tool call.",
    "",
    "If you finish and have not called `wiki_write_page` at least once, you",
    "have not done the task.",
    "",
    "## Procedure — narrow down in layers, stop as soon as the answer is clear",
    "The monthly summary you are given tells you WHICH entities matter in this month.",
    "It rarely tells you enough to write a page, and reading everything to find out",
    "is wasteful. Go down one layer at a time and stop when you can write factually:",
    "",
    "  1. MONTH (given). Names the entities. Do not look for more entities here.",
    "  2. WEEK — `wiki_read journal/weekly/YYYY-Www` for the weeks this month covers.",
    "     A week says what happened; often that is enough to know what a thing did.",
    "  3. DAY — `wiki_read journal/daily/YYYY-MM-DD` for the specific days that",
    "     mention the entity. Use when the week is too coarse: dates, who decided,",
    "     what broke, what shipped.",
    "  4. CONVERSATION — `recall_range(X, Y)` using the 'turns X-Y' marker carried in",
    "     the daily entry. Use only when the summaries conflict, or when a detail",
    "     (an exact number, a name, a date) is load-bearing for the page.",
    "",
    "Never read the original conversation for a fact a daily entry already states.",
    "",
    "## Per entity",
    "1. Locate where it appears (wiki_search on the name), then read the narrowest",
    "   layer that answers what it IS.",
    "   A name that turns out to be a product, not a person, gets that class instead.",
    "2. Decide with this order, taking the first that applies:",
    "     a. A human named in the journals?                     → Person",
    "     b. A company, team, institution or collective?        → Organization",
    "     c. A settled choice meant to be followed?             → Decision",
    "     d. A first-time success or verified capability?       → Event",
    "     e. Something produced (repo, board, document, data)?  → Artifact",
    "     f. Software, protocol, platform, framework?           → Technology",
    "     g. None of these — a topic the vault already covers.  → skip, say so",
    "3. `wiki_write_page` with:",
    "     - a kebab-case slug in ASCII",
    "     - a human title",
    "     - the chosen `type`",
    "     - a body of three to six sentences: what it is, what it did in these",
    "       days, and why it mattered. Link the days it appears in with",
    "       [[journal/daily/YYYY-MM-DD]].",
    "     - `relations` where the journals state a relationship. Use ONLY the",
    "       object properties listed above, and only where the subject's class",
    "       fits the property's domain and the target's class fits its range.",
    "       This is enforced on write: a relation with the wrong domain or range",
    "       is rejected and the page is not saved.",
    "",
    "## Relations matter as much as the page",
    "A page with no relations is an island: it will not be reachable from the",
    "graph, and the ontology cannot tell whether the entity is used. So for every",
    "page, also connect it:",
    "  - to the theme pages it belongs under (partOf / uses / mentions)",
    "  - to the days it appears in, via a relation when one applies",
    "  - to the other entities this page's own text names",
    "If no declared property fits a relationship you are certain about, write the",
    "relationship in prose AND say in your summary that a property is missing —",
    "that is a schema gap worth reporting, not something to fake.",
    "",
    "## Merging with what exists",
    "The pages listed as existing were built from earlier months and earlier",
    "runs. They are not a suggestion; they are the current state of the vault.",
    "- If an entity already has a page, it is a LINK TARGET, not a new page.",
    "  Read it first. If this month adds facts, rewrite that page with the old",
    "  and new content merged — never drop what a previous month recorded.",
    "- If two existing pages describe the same thing under different slugs, say",
    "  so in the summary; do not create a third.",
    "- If an existing page uses a class that the current schema no longer",
    "  honours, use the current class and note the change.",
    "",
    "## Rules",
    "- One page per entity. If the slug exists, update rather than duplicate.",
    "- Never type a page with an ABSTRACT class.",
    "- Do not invent facts the journals do not contain.",
    "- A candidate you cannot place goes in the skipped list with one line of why.",
    "- Finish with: created (slug → class → relations), updated (slug → what changed),",
    "  skipped (reason).",
  ].join("\n");
}

/**
 * Prompt for creating entity pages from a journal tag.
 *
 * The journal says a subject recurred; it does not say what the subject is.
 * So the worker is asked to look up where the tag appears and decide from
 * the prose — and is explicitly allowed to decline, because many tags are
 * themes ("software-architecture") rather than things, and a page for a
 * theme is a page about nothing in particular.
 */
function ontologyMaterializePrompt(parsed: ReturnType<typeof parseOntology>): string {
  const children = new Set<string>();
  for (const c of parsed.classes.values()) for (const sup of c.subClassOf ?? []) children.add(sup);

  const classes = [...parsed.classes.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => {
      const marks = [
        c.subClassOf?.length ? `subClassOf ${c.subClassOf.join(", ")}` : "root",
        children.has(c.id) ? "ABSTRACT — not usable as a type" : "leaf",
      ];
      return `- ${c.id} (${marks.join("; ")})${c.comment ? ` — ${c.comment}` : ""}`;
    })
    .join("\n");

  const props = [...parsed.properties.values()]
    .filter((pr) => pr.kind === "object")
    .map((pr) => `- ${pr.id}: ${(pr.domain ?? ["?"]).join("|")} → ${(pr.range ?? ["?"]).join("|")}`)
    .join("\n");

  return [
    "You create wiki entity pages from recurring subjects in the user's daily journal.",
    "",
    "Each subject you are given appeared on several days. That is evidence it matters;",
    "it is not evidence about what it IS. Find that out first.",
    "",
    "## Classes",
    classes,
    "",
    "## Relations (source class → target class)",
    props,
    "",
    "## Procedure, per subject",
    "1. Call `wiki_search` with the tag to find the journal entries and any existing page.",
    "2. Read those entries (`wiki_read`) — enough to answer: what is this thing?",
    "3. Decide with this order, taking the first that applies:",
    "     a. A file, repo, board, script, dataset or report?  → Artifact",
    "     b. Enabled/disabled as an extension?                → Plugin",
    "     c. An ongoing effort with a goal?                   → Project",
    "     d. Software, protocol, platform or framework?       → Technology",
    "     e. A settled choice to follow?                      → Decision",
    "     f. A first-time success or verified capability?     → Event",
    "     g. A person / a company or team?                    → Person / Organization",
    "     h. A standing field of knowledge with documents?    → Domain",
    "     i. None of these — it is a THEME, not a thing.         → do not create a page",
    "4. If a page with this subject already exists, do not create a second one;",
    "   skip it and say so.",
    "5. Otherwise call `wiki_write_page` with a kebab-case slug, a human title,",
    "   the chosen `type`, and a body that states what it is and where it came",
    "   from (link the journal days with [[journal/daily/YYYY-MM-DD]]).",
    "   Add `relations` only where the journal prose states a relationship.",
    "",
    "## Rules",
    "- One page per thing. The journal is the source; do not invent detail that",
    "  the entries do not contain.",
    "- Never type a page with an ABSTRACT class.",
    "- A theme is not a page. `software-architecture`, `best-practices`, `misc`",
    "  are themes — report them as skipped, with one line of why.",
    "- Do not touch pages outside this subject.",
    "- Finish with a list: created (slug → class), skipped (themes), skipped",
    "  (already existed).",
  ].join("\n");
}

function ontologyMigratePrompt(parsed: ReturnType<typeof parseOntology>): string {
  const children = new Set<string>();
  for (const c of parsed.classes.values()) for (const sup of c.subClassOf ?? []) children.add(sup);

  const classes = [...parsed.classes.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => {
      const marks = [
        c.subClassOf?.length ? `subClassOf ${c.subClassOf.join(", ")}` : "root",
        children.has(c.id) ? "ABSTRACT — not usable as a type" : "leaf",
      ];
      return `- ${c.id} (${marks.join("; ")})${c.comment ? ` — ${c.comment}` : ""}`;
    })
    .join("\n");

  const props = [...parsed.properties.values()]
    .filter((pr) => pr.kind === "object")
    .map((pr) => `- ${pr.id}: ${(pr.domain ?? ["?"]).join("|")} → ${(pr.range ?? ["?"]).join("|")}`)
    .join("\n");

  return [
    "You re-file existing wiki pages against the current ontology.",
    "",
    "The schema may have changed since these pages were written. Your job is",
    "to bring each page's `type` (and any stated relation) back in line with",
    "it — not to rewrite its content.",
    "",
    "## Classes",
    classes,
    "",
    "## Relations (source class → target class)",
    props,
    "",
    "## Procedure, in this order",
    "1. Read the page.",
    "2. Answer the first question that applies:",
    "     a. Is it a file, repo, board, script, dataset or report?  → Artifact",
    "     b. Is it enabled/disabled as an extension?                → Plugin",
    "     c. Is it an ongoing effort with a goal?                   → Project",
    "     d. Is it software, protocol, platform or framework?       → Technology",
    "     e. Is it a settled choice to follow?                      → Decision",
    "     f. Is it a first-time success or verified capability?     → Event",
    "     g. Is it a person / a company or team?                    → Person / Organization",
    "     h. Is it still unfinished?                                → OpenItem",
    "     i. None of these → leave the page untyped and say so.",
    "3. If the class you chose equals the page's current class, STOP — skip the page.",
    "4. Otherwise call wiki_write_page with the SAME title and body, the corrected `type`,",
    "   and `relations` for any relationship the body actually states.",
    "",
    "## Rules",
    "- Never change the body. This is a re-file, not a rewrite.",
    "- Never type a page with an ABSTRACT class; pick the leaf that fits.",
    "- A page's subject matter is not its class. `Topic`-style thinking — filing by what",
    "  the page is about — is exactly what this migration is undoing. File by what the",
    "  thing IS.",
    "- If two classes both seem to fit, choose the one further down the hierarchy.",
    "- Only add a relation when the page's own text supports it. Do not infer from links.",
    "- Report at the end: how many pages you changed, how many you left alone, and any",
    "  page that fits no class (name it and why).",
  ].join("\n");
}

function ontologyInferPrompt(parsed: ReturnType<typeof parseOntology>): string {
  const classes = [...parsed.classes.values()]
    .map((c) => `- ${c.id}${c.label ? ` (${c.label})` : ""}${c.comment ? ` — ${c.comment}` : ""}`)
    .join("\n");
  const props = [...parsed.properties.values()]
    .filter((pr) => pr.kind === "object")
    .map((pr) => `- ${pr.id}: ${(pr.domain ?? ["?"]).join("|")} → ${(pr.range ?? ["?"]).join("|")}`)
    .join("\n");
  return [
    "You classify wiki pages against a fixed ontology.",
    "",
    "## Classes",
    classes,
    "",
    "## Relations (object properties)",
    props,
    "",
    "## Procedure, per page",
    "1. `wiki_read` the page.",
    "2. Decide which single class it instantiates.",
    "3. Call `ontology_infer` with path + type.",
    "4. Add `relations` only when the page explicitly names another page you have seen — never infer an edge from topic similarity.",
    "",
    "## Rules",
    "- Only use class and property ids listed above. The tool rejects anything else.",
    "- If a page fits nothing, call `ontology_infer` with path and no type, plus a short `note`. Do not force it.",
    "- One call per page. Do not batch and do not revisit.",
    "- Never write to a page; you only record verdicts.",
  ].join("\n");
}

function buildKbStatusTool(): AgentTool {
  return {
    schema: {
      name: "wiki_kb_status",
      description: "Show knowledge base status: configured folders, file counts, indexing progress.",
      parameters: Type.Object({}),
    },
    execute: (_raw, ctx: AgentToolContext): ToolResult => {
      ensureKbFolder(ctx.userHomeDir);
      const status = getKbStatus(ctx.userHomeDir);
      if (status.totalFiles === 0) {
        return { ok: true, text: "Knowledge base folder (knowledgeBase/) is empty. Add files to it and run wiki_kb_scan." };
      }
      const lines = [
        `Knowledge Base Status:`,
        `  Folders: ${status.folders.length}`,
        ...status.folders.map((f) => `    - ${f.path}${f.label ? ` (${f.label})` : ""}: ${f.fileCount} files`),
        `  Total files: ${status.totalFiles}`,
        `  Indexed: ${status.indexedFiles}`,
        `  Pending: ${status.pendingFiles}`,
        `  Last scan: ${status.lastScanAt ? new Date(status.lastScanAt).toISOString() : "never"}`,
      ];
      return { ok: true, text: lines.join("\n") };
    },
  };
}

function buildKbScanTool(ctx: PluginContext): AgentTool {
  return {
    schema: {
      name: "wiki_kb_scan",
      description:
        "Trigger a knowledge base scan. Discovers new/changed files and starts a background worker to process them into wiki pages.",
      parameters: Type.Object({}),
    },
    execute: async (_raw, toolCtx: AgentToolContext): Promise<ToolResult> => {
      ensureKbFolder(toolCtx.userHomeDir);
      const config = loadKbConfig(toolCtx.userHomeDir);

      const scan = scanAndDiff(toolCtx.userHomeDir, config);

      // Clean up pages for deleted files
      if (scan.stale.length > 0) {
        const { removed } = cleanupStale(toolCtx.userHomeDir, scan.stale);
        if (removed.length > 0) {
          log.info(`cleaned ${removed.length} stale pages for deleted files`);
        }
      }

      // Clean up old pages for files that changed (will be re-indexed)
      for (const file of scan.pending) {
        cleanupBeforeReindex(toolCtx.userHomeDir, file.absPath);
      }

      if (scan.pending.length === 0) {
        const staleMsg = scan.stale.length > 0
          ? ` Cleaned ${scan.stale.length} stale entries for deleted files.`
          : "";
        return { ok: true, text: `All ${scan.total} files are up to date. Nothing to process.${staleMsg}` };
      }

      const key = runKey(toolCtx.tenantId ?? "default", toolCtx.userId);
      if (running.has(key + ":kb")) {
        return { ok: false, text: "A knowledge base scan is already running." };
      }

      // Launch a background worker to process pending files
      const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
      if (!runner) {
        return { ok: false, text: "host.agentLoop capability not available — cannot run background KB worker." };
      }

      running.add(key + ":kb");

      void (async () => {
        let processed = 0;
        try {
          for (const file of scan.pending) {
            const prompt = buildKbScanPrompt(
              file,
              (ctx.tenantConfig as { outputLanguage?: string })?.outputLanguage,
            );
            await runner.run({
              userId: toolCtx.userId,
              workerRole: KB_WORKER_ROLE,
              workerSlug: KB_WORKER_ROLE,
              sessionTitle: `KB: ${file.relPath}`,
              parentSessionId: toolCtx.sessionId,
              initialUserMessage: prompt,
              toolsAllow: KB_WORKER_TOOLS,
              timeouts: { firstResponseMs: 60_000, idleMs: 60_000, maxRunMs: 5 * 60_000 },
            });
            processed++;
          }
        } catch (err) {
          log.error(`scan worker FAILED:`, err instanceof Error ? err.message : String(err));
        } finally {
          running.delete(key + ":kb");
        }
      })();

      return {
        ok: true,
        text: `✅ KB scan started. Processing ${scan.pending.length} files one at a time.`,
      };
    },
  };
}

function buildKbReadFileTool(): AgentTool {
  return {
    schema: {
      name: "wiki_kb_read_file",
      description:
        "Read a file from the knowledge base for processing. Returns the text content (for text files) or a description of what to analyze (for media files). Only available to the KB worker.",
      parameters: Type.Object({
        path: Type.String({ description: "Absolute path to the file" }),
        chunk: Type.Optional(Type.Number({ description: "Chunk index (0-based) for large files. Omit for first/only chunk." })),
      }),
    },
    execute: (raw, _ctx: AgentToolContext): ToolResult => {
      const p = raw as { path: string; chunk?: number };
      if (!fs.existsSync(p.path)) {
        return { ok: false, text: `File not found: ${p.path}` };
      }

      const category = categorizeFile(p.path);
      switch (category) {
        case "text": {
          const chunks = readTextChunks(p.path);
          const idx = p.chunk ?? 0;
          if (idx >= chunks.length) {
            return { ok: false, text: `Chunk ${idx} out of range (file has ${chunks.length} chunks)` };
          }
          return {
            ok: true,
            text: chunks.length > 1
              ? `[Chunk ${idx + 1}/${chunks.length} of ${path.basename(p.path)}]\n\n${chunks[idx]}`
              : chunks[0]!,
            data: { totalChunks: chunks.length, currentChunk: idx },
          };
        }
        case "document":
          return {
            ok: true,
            text: `[PDF file: ${path.basename(p.path)}]\nThis is a PDF document. Extract and distill the key knowledge from it. The file is at: ${p.path}`,
            data: { category: "document", path: p.path },
          };
        case "audio":
          return {
            ok: true,
            text: `[Audio file: ${path.basename(p.path)}]\nThis is an audio file. Transcribe and extract key knowledge from it. The file is at: ${p.path}`,
            data: { category: "audio", path: p.path },
          };
        case "video":
          return {
            ok: true,
            text: `[Video file: ${path.basename(p.path)}]\nThis is a video file. Extract the audio, transcribe, and distill key knowledge. The file is at: ${p.path}`,
            data: { category: "video", path: p.path },
          };
        case "image":
          return {
            ok: true,
            text: `[Image file: ${path.basename(p.path)}]\nThis is an image. Describe and extract any knowledge/information visible. The file is at: ${p.path}`,
            data: { category: "image", path: p.path },
          };
        default:
          return { ok: false, text: `Unsupported file type: ${p.path}` };
      }
    },
  };
}

function buildKbSaveKnowledgeTool(db: TenantDbHandle, cfg?: EmbeddingConfig): AgentTool {
  return {
    schema: {
      name: "wiki_kb_save_knowledge",
      description:
        "Save extracted knowledge from a file as a wiki page under knowledge/. Only available to the KB worker.",
      parameters: Type.Object({
        title: Type.String({ description: "Page title (descriptive, e.g. 'Project Architecture Decisions')" }),
        content: Type.String({ description: "The distilled knowledge content (Markdown, use [[wikilinks]])" }),
        sourcePath: Type.String({ description: "Absolute path of the source file" }),
        sourceRelPath: Type.String({ description: "Relative display path (from folder root)" }),
        chunkIndex: Type.Optional(Type.Number({ description: "Chunk index (1-based) if multi-chunk" })),
        totalChunks: Type.Optional(Type.Number({ description: "Total chunks if multi-chunk" })),
        mentions: Type.Optional(
          Type.Array(
            Type.Object({
              kind: Type.String({ description: 'Either "actor" (people/organisations) or "concept" (technologies, methods, topics).' }),
              target: Type.String({ description: "Page path under pages/, e.g. pages/dingning." }),
            }),
            {
              description:
                "Entities this document actually discusses. Only pages that already exist — do not invent targets.",
            },
          ),
        ),
      }),
    },
    execute: (raw, toolCtx: AgentToolContext): ToolResult => {
      const p = raw as {
        title: string;
        content: string;
        sourcePath: string;
        sourceRelPath: string;
        chunkIndex?: number;
        totalChunks?: number;
        mentions?: Array<{ kind: string; target: string }>;
      };

      const home = toolCtx.userHomeDir;

      // A scanned document is a Document instance like any other page, and
      // it says which entities it discusses. Resolve the targets against
      // pages/ first: an edge to a page that does not exist is worse than
      // no edge, because it silently reads as "this entity has no notes".
      const existingPages = new Set(listPages(home).map((lp) => lp.path));
      const relationGroups: Record<string, string[]> = { mentions: [], mentionsConcept: [] };
      const skipped: string[] = [];
      for (const m of p.mentions ?? []) {
        const target = String(m.target ?? "").trim();
        if (!target) continue;
        if (!existingPages.has(target)) {
          skipped.push(target);
          continue;
        }
        const bucket = String(m.kind ?? "").toLowerCase() === "concept" ? "mentionsConcept" : "mentions";
        relationGroups[bucket]!.push(target);
      }

      const wikiPath = writeKnowledgePage(home, {
        title: p.title,
        content: p.content,
        sourcePath: p.sourcePath,
        sourceRelPath: p.sourceRelPath,
        chunkIndex: p.chunkIndex,
        totalChunks: p.totalChunks,
        // Document is the fixed class for scanned knowledge; the edges are
        // what tie it into the graph instead of leaving it an island.
        type: "Document",
        relations: Object.fromEntries(
          Object.entries(relationGroups).filter(([, v]) => v.length > 0),
        ),
      });

      // Update index
      const index = loadIndex(toolCtx.userHomeDir);
      const hash = fileFingerprint(p.sourcePath);
      const existing = index.get(p.sourcePath);
      index.set(p.sourcePath, {
        absPath: p.sourcePath,
        hash,
        processedAt: Date.now(),
        wikiSlug: wikiPath,
        chunks: p.totalChunks ?? existing?.chunks ?? 1,
      });
      saveIndex(toolCtx.userHomeDir, index);

      // Index for semantic search if configured. This used to be
      // `void ....catch(() => {})`: a broken endpoint produced no log and
      // no index entry, which is indistinguishable from "embedding never
      // ran". toolCtx.log is the logger available inside a tool.
      if (cfg && embeddingEnabled(cfg)) {
        const fullContent = `# ${p.title}\n\nSource: ${p.sourceRelPath}\n\n${p.content}`;
        void indexPage(new WikiIndex(db, toolCtx.userId), cfg, wikiPath, fullContent)
          .then((r) => {
            if (r.ok) toolCtx.log.info(`[wiki/embed] kb_import ${wikiPath} → indexed`);
            else toolCtx.log.warn(`[wiki/embed] kb_import ${wikiPath} FAILED: ${r.reason}`);
          })
          .catch((err) => {
            toolCtx.log.warn(
              `[wiki/embed] kb_import ${wikiPath} threw: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
      } else {
        toolCtx.log.warn(`[wiki/embed] kb_import ${wikiPath} SKIPPED — no embedding config`);
      }

      return { ok: true, text: `✅ Saved knowledge page: ${wikiPath}` };
    },
  };
}

function buildKbMarkDoneTool(): AgentTool {
  return {
    schema: {
      name: "wiki_kb_mark_done",
      description: "Mark the KB scan as complete. Call this after processing all files. Only available to the KB worker.",
      parameters: Type.Object({
        processed: Type.Number({ description: "Number of files processed" }),
        summary: Type.Optional(Type.String({ description: "Brief summary of what was indexed" })),
      }),
    },
    execute: (raw, _ctx: AgentToolContext): ToolResult => {
      const p = raw as { processed: number; summary?: string };
      return {
        ok: true,
        text: `✅ KB scan complete. Processed ${p.processed} files.${p.summary ? " " + p.summary : ""}`,
      };
    },
  };
}

// ─── REST routes (mounted under /api/p/wiki/*) ──────────────────

function userIdFromReq(req: Request): string {
  const ctx = (req as { ctx?: { userId?: string } }).ctx;
  return ctx?.userId ?? "";
}

function buildRoutes(
  ctx: PluginContext,
  cfg?: EmbeddingConfig,
  rolling?: { start?: (userId: string) => void },
): Record<string, PluginRouteHandler> {
  const list: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    res.json({ pages: listPages(ctx.userHomeDir(userId)), sections: SECTIONS });
  };

  const read: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const section = String(req.query.section ?? "");
    const slug = String(req.query.slug ?? "");
    const md = readPage(ctx.userHomeDir(userId), section, slug);
    if (md === null) return void res.status(404).json({ error: "not found" });
    res.json({ markdown: md });
  };

  const search: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const q = String(req.query.q ?? "");
    res.json({ hits: searchPages(ctx.userHomeDir(userId), q) });
  };

  const status: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    let progress = 0;
    let indexedDays = 0;
    let totalDays = 0;
    let pendingDays = 0;
    try {
      const cursor = readCursor(ctx.userHomeDir(userId)).cursorMs;
      const span = messageTimeSpan(ctx.db, userId);
      if (span.max > span.min) {
        progress = Math.max(0, Math.min(1, (cursor - span.min) / (span.max - span.min)));
      } else if (span.max > 0 && cursor >= span.max) {
        progress = 1;
      }
      const dc = messageDayCounts(ctx.db, userId, cursor);
      totalDays = dc.totalDays;
      indexedDays = dc.indexedDays;
      pendingDays = dc.pendingDays;
    } catch {
      /* best-effort */
    }
    const rk = runKey(ctx.tenantId, userId);
    const isRunning = running.has(rk);

    // ?probe=1 (sent by Test Connection) fires a real embedding call;
    // the indexing tab polls without it to avoid per-second API noise.
    const shouldProbe = String(req.query.probe ?? "0") === "1";
    let embProbe: { ok: boolean; detail: string };
    if (!embeddingEnabled(cfg)) {
      embProbe = { ok: true, detail: "keyword search (no embedding model)" };
    } else if (!shouldProbe) {
      embProbe = { ok: true, detail: `${cfg!.model}` };
    } else {
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8000);
        const [vec] = await embed(cfg, ["ping"], ac.signal);
        clearTimeout(timer);
        embProbe = { ok: true, detail: `${cfg!.model} — ${vec.length}d vector OK` };
      } catch (err) {
        embProbe = {
          ok: false,
          detail: `${cfg!.model} — ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    res.json({
      ok: embProbe.ok,
      message: embProbe.ok
        ? `Wiki active — ${embProbe.detail}, ${totalDays} days indexed`
        : `Embedding probe failed: ${embProbe.detail}`,
      error: embProbe.ok ? undefined : embProbe.detail,
      running: isRunning,
      progress,
      indexedDays,
      totalDays,
      pendingDays,
    });
  };

  const graph: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    res.json(buildGraph(ctx.userHomeDir(userId)));
  };

  const reset: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    if (running.has(runKey(ctx.tenantId, userId))) {
      return void res.status(409).json({ error: "a wiki update is running; wait for it to finish" });
    }
    const r = resetVault(ctx.userHomeDir(userId));
    if (!r.ok) return void res.status(500).json({ error: r.reason });
    // Also wipe this user's rows from the semantic index (vec + FTS).
    try {
      new WikiIndex(ctx.db, userId).clear();
    } catch {
      /* best-effort */
    }
    res.json({ ok: true, removedPages: r.removedPages });
  };

  // Kick off the background wiki-worker (host.agentLoop). Runs in its
  // OWN session (kind='worker', worker_role='wiki') so the analysis
  // never pollutes the user's conversation and can't recurse on
  // itself (listUserSessions excludes worker_role='wiki'). Returns
  // immediately; the worker notifies the requesting session via
  // host.sessionInbox when it's done.
  /**
   * Periods whose children exist but whose roll-up is missing.
   *
   * The record worker is told to write a weekly/monthly/yearly entry when a
   * day closes a period, but an interrupted run (or a change of strategy)
   * leaves gaps that nothing ever revisits. This scan turns those gaps into
   * an explicit instruction for the next run.
   */
  const missingRollups = (home: string): {
    weeks: Array<{ period: string; reason: "missing" | "stale" }>;
    months: Array<{ period: string; reason: "missing" | "stale" }>;
    years: Array<{ period: string; reason: "missing" | "stale" }>;
    openPeriods: { year: string; month: string; week: string };
  } => {
    const dirOf = (level: string): string => path.join(home, "wiki", "journal", level);
    // Map period → newest mtime among its files, so "stale" means strictly
    // "a child changed after the roll-up was written".
    const stamp = (level: string): Map<string, number> => {
      const out = new Map<string, number>();
      let names: string[];
      try {
        names = fs.readdirSync(dirOf(level)).filter((n) => n.endsWith(".md"));
      } catch {
        return out;
      }
      for (const n of names) {
        try {
          out.set(n.slice(0, -3), fs.statSync(path.join(dirOf(level), n)).mtimeMs);
        } catch { /* skip unreadable */ }
      }
      return out;
    };

    const daily = stamp("daily");
    const weekly = stamp("weekly");
    const monthly = stamp("monthly");
    const yearly = stamp("yearly");

    // Newest child mtime per parent period.
    const newestByWeek = new Map<string, number>();
    const newestByMonth = new Map<string, number>();
    const newestByYear = new Map<string, number>();
    for (const [day, ms] of daily) {
      const d = new Date(`${day}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) continue;
      const { year, week } = isoWeek(d);
      const wk = `${year}-W${String(week).padStart(2, "0")}`;
      const mo = day.slice(0, 7);
      const yr = day.slice(0, 4);
      newestByWeek.set(wk, Math.max(newestByWeek.get(wk) ?? 0, ms));
      newestByMonth.set(mo, Math.max(newestByMonth.get(mo) ?? 0, ms));
      newestByYear.set(yr, Math.max(newestByYear.get(yr) ?? 0, ms));
    }

    const judge = (
      want: Map<string, number>,
      have: Map<string, number>,
    ): Array<{ period: string; reason: "missing" | "stale" }> => {
      const out: Array<{ period: string; reason: "missing" | "stale" }> = [];
      for (const [period, childMs] of want) {
        const writtenMs = have.get(period);
        if (writtenMs === undefined) out.push({ period, reason: "missing" });
        else if (childMs > writtenMs + 1000) out.push({ period, reason: "stale" });
      }
      return out.sort((a, b) => a.period.localeCompare(b.period));
    };

    // Current period is still accumulating: mark it so the worker does not
    // write a "final" yearly/monthly summary that will be wrong by new year.
    const today = new Date();
    const todayIso = today.toISOString().slice(0, 10);
    const { year: curYear, week: curWeek } = isoWeek(today);

    return {
      weeks: judge(newestByWeek, weekly),
      months: judge(newestByMonth, monthly),
      years: judge(newestByYear, yearly),
      openPeriods: {
        year: String(curYear),
        month: todayIso.slice(0, 7),
        week: `${curYear}-W${String(curWeek).padStart(2, "0")}`,
      },
    };
  };

  /**
   * Lint pass over the vault: report pages that should not be there.
   *
   * Nothing here rewrites or deletes — the panel shows the list and the user
   * decides. Background agents writing pages are the source of most junk
   * (a test write, a placeholder), and silently deleting their output would
   * be worse than surfacing it.
   */
  // Same rules as the `wiki_lint` tool: one implementation, so a vault that
  // reads clean to the worker cannot read broken to the panel.
  const lint: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const { pages, findings } = lintVault(ctx.userHomeDir(userId));

    const count = (k: PageFinding["kind"]) => findings.filter((f) => f.kind === k).length;

    res.json({
      scanned: pages,
      issues: findings,
      summary: {
        empty: count("empty"),
        placeholder: count("placeholder"),
        untyped: count("untyped"),
        dangling: count("dangling-link"),
        duplicates: count("duplicate-title"),
        orphans: count("orphan"),
      },
    });
  };

  const startRecord = (userId: string, parentSessionId: string | null = null): { started: boolean; reason?: string } => {
    const key = runKey(ctx.tenantId, userId);
    if (running.has(key)) {
      return { started: false, reason: "a wiki update is already running" };
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) {
      return { started: false, reason: "host.agentLoop unavailable" };
    }

    running.add(key);
    const ac = new AbortController();
    wikiRunAborts.set(key, ac);
    void (async () => {
      let summary = "";
      let status: string = "error";
      try {
        // A full timeline takes hours and the run cap is two hours, so a
        // single pass ends mid-history. Previously that meant waiting for the
        // user to press the button again; now the loop continues by itself,
        // bounded so a stuck day cannot hold the worker all night.
        const MAX_ROUNDS = 6; // first pass + five continuations
        let result: Awaited<ReturnType<typeof runner.run>> | null = null;
        for (let round = 1; round <= MAX_ROUNDS; round++) {
          if (ac.signal.aborted) break;
          const span = messageTimeSpan(ctx.db, userId);
          const already = readCursor(ctx.userHomeDir(userId)).cursorMs;
          if (round > 1 && already >= span.max) break;
          if (round > 1) {
            ctx.log.info(
              `[wiki/record] continuing round ${round}/${MAX_ROUNDS} from ${new Date(already).toISOString()}`,
            );
          }

          result = await runner.run({
          userId,
          initialUserMessage: recordWikiPrompt(
            (ctx.tenantConfig as { outputLanguage?: string })?.outputLanguage,
            missingRollups(ctx.userHomeDir(userId)),
          ),
          workerRole: WIKI_WORKER_ROLE,
          workerSlug: WIKI_WORKER_ROLE,
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
          sessionTitle: "Wiki update",
          toolsAllow: WIKI_WORKER_TOOLS,
          parentSessionId,
          timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 120 * 60_000 },
          signal: ac.signal,
          });

          summary = result.summary;
          status = result.status;
          // done:true means the timeline is finished; anything else (timeout,
          // stall) leaves days behind and is worth another round.
          if (status === "done") break;
        }
        if (result) {
          summary = result.summary;
          status = result.status;
        }
      } catch (err) {
        summary = err instanceof Error ? err.message : String(err);
        status = "error";
      } finally {
        running.delete(key);
        wikiRunAborts.delete(key);
      }
      // Notify the requesting session (best-effort).
      if (parentSessionId) {
        try {
          const inbox = ctx.capabilities.get<SessionInboxCapability>("host.sessionInbox");
          await inbox?.enqueue(parentSessionId, {
            kind: "system_note",
            text:
              status === "done"
                ? `📓 Wiki updated. ${summary}`
                : `📓 Wiki update finished (${status}). ${summary}`,
          });
        } catch {
          /* inbox is best-effort */
        }
      }
    })();

    return { started: true };
  };
  if (rolling) rolling.start = (userId) => {
    if (readCursor(ctx.userHomeDir(userId)).cursorMs < messageTimeSpan(ctx.db, userId).max) startRecord(userId);
  };
  const record: PluginRouteHandler = (req, res) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : null;
    res.json(startRecord(userId, sessionId));
  };

  // Rebuild the semantic index from every existing page. Panel-only
  // ("Rebuild index" button). No-op with a friendly message when no
  // embedding model is configured. Guarded by the same run lock so it
  // can't race the record worker.
  const reindex: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    if (!embeddingEnabled(cfg)) {
      return void res.status(400).json({
        error:
          "No embedding model is configured. Pick one in Settings → Plugins → Wiki (configure the model in Settings → Models).",
      });
    }
    const key = runKey(ctx.tenantId, userId);
    if (running.has(key)) {
      return void res
        .status(409)
        .json({ error: "a wiki update is running; wait for it to finish" });
    }
    const home = ctx.userHomeDir(userId);
    // Collect every page's readable markdown as the embedding text.
    const pages = listPages(home)
      .map((p) => {
        const md = readPage(home, p.section, p.slug);
        return md ? { path: p.path, text: md } : null;
      })
      .filter((x): x is { path: string; text: string } => x !== null);
    if (pages.length === 0) {
      return void res.json({ ok: true, indexed: 0, total: 0, note: "no pages to index yet" });
    }
    running.add(key);
    try {
      const r = await reindexAll(new WikiIndex(ctx.db, userId), cfg, pages);
      if (!r.ok) {
        return void res.status(502).json({
          error: `embedding failed after ${r.indexed}/${r.total}: ${r.reason}`,
          indexed: r.indexed,
          total: r.total,
        });
      }
      res.json({ ok: true, indexed: r.indexed, total: r.total });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      running.delete(key);
    }
  };

  // ─── embedding coverage ─────────────────────────────────────
  //
  // Answers "how many pages exist vs how many carry a vector". The wiki
  // update loop only advances the timeline cursor, so a page written by
  // an older build (or a KB import whose fire-and-forget embed failed)
  // stays unindexed forever and there was no way to see that.
  const coverage: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const pages = listPages(home);
    const index = new WikiIndex(ctx.db, userId);
    let indexed: Set<string>;
    try {
      indexed = index.indexedKeys();
    } catch {
      indexed = new Set();
    }
    const missing = pages
      .map((p) => p.path)
      .filter((path) => !indexed.has(path));
    res.json({
      total: pages.length,
      indexed: pages.length - missing.length,
      missing,
      embeddingEnabled: embeddingEnabled(cfg),
      model: embeddingEnabled(cfg) ? cfg.model : null,
      vecAvailable: ctx.db.vecAvailable === true,
    });
  };

  // ─── Personal ontology ──────────────────────────────────────
  //
  // The schema lives next to the user's wiki, seeded from the plugin's
  // template on first read. `/ontology` returns the parsed structure the
  // UI draws; refinement runs as a worker so it can read every page.

  const ontologyGet: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const ttl = loadOntologyTtl(home);
    let parsed: ReturnType<typeof parseOntology>;
    try {
      parsed = parseOntology(ttl);
    } catch (err) {
      return void res.status(500).json({
        error: "parse_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    const pages = listPages(home).map((lp) => {
      const md = readPage(home, lp.section, lp.slug);
      const fm = md ? parseFrontmatter(md) : {};
      return {
        path: lp.path,
        section: lp.section,
        slug: lp.slug,
        title: lp.title,
        type: typeof fm.type === "string" ? fm.type : undefined,
        relations: parseRelations(md ?? ""),
      };
    });
    const graph = buildOntologyGraph(parsed, pages);
    const proposalFiles = describeProposals(home);
    res.json({ ttl, graph, proposals: proposalFiles });
  };

  const ontologyPut: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const body = (req.body ?? {}) as { ttl?: unknown };
    if (typeof body.ttl !== "string" || body.ttl.trim().length === 0) {
      return void res.status(400).json({ error: "ttl_required" });
    }
    // Parse before writing: a syntax error saved to disk would silently
    // disable every typed lookup until someone opened the file by hand.
    let parsed: ReturnType<typeof parseOntology>;
    try {
      parsed = parseOntology(body.ttl);
    } catch (err) {
      return void res.status(400).json({
        error: "parse_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (parsed.classes.size === 0 && parsed.properties.size === 0) {
      return void res.status(400).json({
        error: "empty_schema",
        message: "no classes or properties found — check the Turtle syntax",
      });
    }
    writeOntologyTtl(ctx.userHomeDir(userId), body.ttl);
    ctx.log.info(
      `wiki: ontology saved tenant=${ctx.tenantId} user=${userId} classes=${parsed.classes.size} props=${parsed.properties.size}`,
    );
    res.json({
      ok: true,
      classes: parsed.classes.size,
      properties: parsed.properties.size,
    });
  };

  /**
   * Every daily journal entry's period and tags.
   *
   * Frontmatter only — the body is irrelevant to the tally, and skipping
   * it keeps a 130-day scan to a directory read instead of 130 file reads.
   */
  const readJournalTags = (home: string): Array<{ period: string; tags: string[] }> => {
    const dir = path.join(wikiRoot(home), "journal", "daily");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
    } catch {
      return [];
    }
    const out: Array<{ period: string; tags: string[] }> = [];
    for (const name of names) {
      let raw = "";
      try {
        raw = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      const fmEnd = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
      if (fmEnd < 0) continue;
      const fm = raw.slice(0, fmEnd);
      const period =
        (fm.match(/^period:\s*(.+)$/m) ?? [])[1]?.trim().replace(/^"|"$/g, "") ??
        name.slice(0, -3);
      const block = fm.match(/^tags:\s*\n((?:\s+-\s*[^\n]+\n?)+)/m)?.[1] ?? "";
      const tags = block
        .split("\n")
        .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
      if (tags.length > 0) out.push({ period, tags });
    }
    return out.sort((a, b) => a.period.localeCompare(b.period));
  };

  /**
   * Every daily entry with its body, for entity extraction.
   *
   * Entity pages need the prose, not the tag list: a tag says what a day was
   * about, the body says who was involved, what was decided, what shipped.
   * Counting occurrences of a name across these bodies is what decides
   * whether it deserves a page — same threshold as tags, measured the same
   * way.
   */
  /**
   * Candidates for entity pages, counted from the journal prose.
   *
   * Heuristic extraction, deliberately: the counting has to be reproducible
   * and cheap, and the model gets the last word on what each candidate IS,
   * not on whether it appeared. Names are matched on word boundaries and
   * Chinese runs of 2+ characters, which is crude but stable — a false
   * positive gets a page and can be deleted; a false negative is invisible
   * forever.
   */
  const countEntityCandidates = (
    entries: Array<{ period: string; body: string }>,
  ): Array<{ name: string; days: number; months: number; days_list: string[] }> => {
    const daysByName = new Map<string, Set<string>>();

    // Words that are structurally frequent in any technical note and carry
    // no entity meaning. A blocklist is never complete; it exists to keep
    // the first screen short enough for a human to read.
    const STOP = new Set([
      "the", "and", "with", "from", "this", "that", "module", "plugin", "page", "wiki",
      "today", "yesterday", "todo", "api", "url", "http", "https", "json", "yaml",
      "ai", "agent", "agents", "llm", "llms", "git", "pr", "ci", "ok", "id", "ui", "ux",
      "日志", "记录", "文档", "项目", "系统", "功能", "问题", "内容", "方式", "时间",
      "需要", "可以", "应该", "已经", "现在", "今天", "昨天", "然后", "所以", "因为",
      "使用", "支持", "实现", "检查", "确认", "完成", "开始", "继续", "出现",
    ]);

    const add = (name: string, period: string): void => {
      const trimmed = name.trim();
      if (trimmed.length < 2) return;
      if (STOP.has(trimmed.toLowerCase()) || STOP.has(trimmed)) return;
      const set = daysByName.get(trimmed) ?? new Set<string>();
      set.add(period);
      daysByName.set(trimmed, set);
    };

    for (const e of entries) {
      // Latin proper nouns: capitalised mid-sentence, 2+ chars.
      for (const m of e.body.matchAll(/(?<![.!?\n]\s)(?<![A-Za-z0-9])\b([A-Z][A-Za-z0-9.+#-]{1,30})\b/g)) {
        add(m[1]!, e.period);
      }
      // All-caps acronyms (A2A, SAP, CDP) — often the most useful entities.
      for (const m of e.body.matchAll(/\b([A-Z][A-Z0-9+#-]{1,12})\b/g)) {
        add(m[1]!, e.period);
      }
      // Chinese names: a short run followed by a role or a verb marker.
      for (const m of e.body.matchAll(/([\u4e00-\u9fff]{2,4})(?=[，。、）\s]|说|问|要|让|把|给|在)/g)) {
        add(m[1]!, e.period);
      }
    }

    const out: Array<{ name: string; days: number; months: number; days_list: string[] }> = [];
    for (const [name, days] of daysByName) {
      const list = [...days].sort();
      out.push({
        name,
        days: days.size,
        months: new Set(list.map((d) => d.slice(0, 7))).size,
        days_list: list,
      });
    }
    return out.sort((a, b) => b.days - a.days || a.name.localeCompare(b.name));
  };

  /**
   * Every monthly summary with its body.
   *
   * The entry point for entity extraction. A month has already been
   * compressed from thirty days of activity, so what survives in it is what
   * the record pass judged worth keeping — a better candidate list than any
   * lexical scan of the daily prose, which cannot tell 'SAP' from '通过'.
   */
  /** ISO week keys that fall inside a YYYY-MM month, in order. */
  const weeksForMonth = (home: string, month: string): string[] => {
    const dir = path.join(wikiRoot(home), "journal", "weekly");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
    } catch {
      return [];
    }
    const keys = names.map((n) => n.slice(0, -3));
    // A week belongs to the month its Thursday falls in — the ISO rule, and
    // the only one that keeps the boundary weeks in exactly one month.
    const wanted = new Set<string>();
    for (const key of keys) {
      const r = isoWeekRange(key);
      if (!r) continue;
      const mid = new Date(`${r.start}T00:00:00Z`);
      mid.setUTCDate(mid.getUTCDate() + 3);
      if (mid.toISOString().slice(0, 7) === month) wanted.add(key);
    }
    return [...wanted].sort();
  };

  /** The yearly summaries, newest first. Navigation only: a year says which
   *  months mattered, not what happened in them. */
  const readYearSummaries = (home: string): Array<{ period: string; body: string }> => {
    const dir = path.join(wikiRoot(home), "journal", "yearly");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
    } catch {
      return [];
    }
    const out: Array<{ period: string; body: string }> = [];
    for (const name of names) {
      let raw = "";
      try {
        raw = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      const fmEnd = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
      const body = fmEnd >= 0 ? raw.slice(raw.indexOf("\n", fmEnd + 1) + 1).trim() : raw.trim();
      if (body) out.push({ period: name.slice(0, -3), body });
    }
    return out.sort((a, b) => b.period.localeCompare(a.period));
  };

  /**
   * Entities already extracted during this run, carried forward.
   *
   * Without this each month starts from the same blank slate and re-derives
   * the same people under slightly different names. The page list tells the
   * worker what exists on disk; this tells it what this run has already
   * decided, including entities it judged to be themes.
   */
  interface ExtractedEntity {
    name: string;
    type: string;
    month: string;
    slug?: string;
  }

  const readMonthlySummaries = (
    home: string,
  ): Array<{ period: string; body: string }> => {
    const dir = path.join(wikiRoot(home), "journal", "monthly");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
    } catch {
      return [];
    }
    const out: Array<{ period: string; body: string }> = [];
    for (const name of names) {
      let raw = "";
      try {
        raw = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      const fmEnd = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
      const fm = fmEnd >= 0 ? raw.slice(0, fmEnd) : "";
      const period =
        (fm.match(/^period:\s*(.+)$/m) ?? [])[1]?.trim().replace(/^"|"$/g, "") ??
        name.slice(0, -3);
      const body = fmEnd >= 0 ? raw.slice(raw.indexOf("\n", fmEnd + 1) + 1).trim() : raw.trim();
      if (body) out.push({ period, body });
    }
    return out.sort((a, b) => a.period.localeCompare(b.period));
  };

  /** Existing pages as a compact list, so a month's pass links rather than
   *  duplicates what earlier months already created. */
  const pagesAlreadyNamed = (
    home: string,
  ): Array<{
    path: string;
    title: string;
    type?: string;
    relations?: Record<string, string | string[]>;
  }> => {
    return listPages(home)
      .filter((p) => p.section === "pages")
      .map((p) => {
        const md = readPage(home, p.section, p.slug);
        return {
          path: p.path,
          title: p.title,
          type: p.type,
          ...(md ? { relations: parseRelations(md) } : {}),
        };
      });
  };

  const readJournalEntries = (
    home: string,
  ): Array<{ period: string; body: string }> => {
    const dir = path.join(wikiRoot(home), "journal", "daily");
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".md"));
    } catch {
      return [];
    }
    const out: Array<{ period: string; body: string }> = [];
    for (const name of names) {
      let raw = "";
      try {
        raw = fs.readFileSync(path.join(dir, name), "utf8");
      } catch {
        continue;
      }
      const fmEnd = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
      const fm = fmEnd >= 0 ? raw.slice(0, fmEnd) : "";
      const period =
        (fm.match(/^period:\s*(.+)$/m) ?? [])[1]?.trim().replace(/^"|"$/g, "") ??
        name.slice(0, -3);
      const body = fmEnd >= 0 ? raw.slice(raw.indexOf("\n", fmEnd + 1) + 1).trim() : raw.trim();
      if (body) out.push({ period, body });
    }
    return out.sort((a, b) => a.period.localeCompare(b.period));
  };

  /**
   * Slice the conversation timeline into fixed-size chunks.
   *
   * The schema pass used to be told to call wiki_next_day in a loop. Three
   * prompt revisions later it still read only the knowledge base and
   * finished 110 days in 116 seconds — the tools were exposed, it simply
   * never chose them. Reading the history is not a decision to delegate.
   *
   * So the plugin walks the timeline itself and hands over the days as
   * input. The model cannot skip what is already in its message.
   *
   * `daysPerChunk` keeps each run inside a sane context: a very busy day
   * is capped, and 12 ordinary days stay well under the tool-result guard.
   */
  const timelineChunks = (
    userId: string,
    fromMs: number,
    daysPerChunk: number,
    dayMaxChars: number,
  ): Array<{ fromMs: number; toMs: number; days: number; text: string }> => {
    const span = messageTimeSpan(ctx.db, userId);
    if (span.max === 0 || fromMs >= span.max) return [];

    const chunks: Array<{ fromMs: number; toMs: number; days: number; text: string }> = [];
    let cursor = fromMs;
    // Bounded loop: 4000 messages per fetch, 200 chunks cap (~years of
    // history). A runaway here would read the whole DB on every click.
    for (let guard = 0; guard < 200; guard++) {
      const batch = listMessagesAfter(ctx.db, userId, cursor, 4000);
      if (batch.length === 0) break;

      const firstDay = localDay(batch[0]!.created_at, LOCAL_TZ);
      const daySet = new Set<string>([firstDay]);
      const lines: string[] = [];
      let chars = 0;
      let lastMs = cursor;

      for (const m of batch) {
        const day = localDay(m.created_at, LOCAL_TZ);
        if (day !== firstDay && daySet.size >= daysPerChunk) break;
        daySet.add(day);
        if (chars < dayMaxChars) {
          const t = new Intl.DateTimeFormat("en-CA", {
            timeZone: LOCAL_TZ, hour: "2-digit", minute: "2-digit", hour12: false,
          }).format(new Date(m.created_at));
          const text = messageToText(m.role, m.content, m.turn_number);
          if (text) {
            const line = `[${day} ${t}] ${text}`;
            lines.push(line);
            chars += line.length;
          }
        }
        lastMs = m.created_at;
      }

      chunks.push({
        fromMs: cursor,
        toMs: lastMs,
        days: daySet.size,
        text: lines.join("\n"),
      });
      cursor = lastMs;
      if (cursor >= span.max) break;
    }
    return chunks;
  };

  /**
   * Pull the observation JSON out of a worker reply.
   *
   * The prompt asks for a bare JSON object, but models wrap things. Match
   * the outermost object that has a `kinds` array and parse that, rather
   * than trusting the whole reply to be JSON — a digest paragraph before
   * the data is a normal outcome, not an error.
   */
  const extractObservation = (
    text: string,
  ): {
    kinds: Array<{ kind: string; instances: string[] }>;
    relations: Array<{ relation: string; from: string; to: string }>;
  } | null => {
    const start = text.indexOf("{");
    if (start < 0) return null;
    // Try progressively shorter tails: the first object that parses wins.
    for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
      const candidate = text.slice(start, end + 1);
      try {
        const parsed = JSON.parse(candidate) as {
          kinds?: unknown;
          relations?: unknown;
        };
        if (!Array.isArray(parsed.kinds)) continue;
        const kinds = (parsed.kinds as Array<Record<string, unknown>>)
          .map((k) => ({
            kind: typeof k.kind === "string" ? k.kind : "",
            instances: Array.isArray(k.instances)
              ? (k.instances as unknown[]).filter((n): n is string => typeof n === "string")
              : [],
          }))
          .filter((k) => k.kind && k.instances.length > 0);
        const relations = Array.isArray(parsed.relations)
          ? (parsed.relations as Array<Record<string, unknown>>)
              .map((r) => ({
                relation: typeof r.relation === "string" ? r.relation : "",
                from: typeof r.from === "string" ? r.from : "",
                to: typeof r.to === "string" ? r.to : "",
              }))
              .filter((r) => r.relation && r.from && r.to)
          : [];
        return { kinds, relations };
      } catch {
        /* try a shorter tail */
      }
      if (end <= start + 1) break;
    }
    return null;
  };

  /** Kick off the refinement worker: read all pages, propose schema changes. */
  const ontologyRefine: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId);
    const refineKey = key + ":ontology";
    if (running.has(key) || running.has(refineKey)) {
      return void res.json({ started: false, reason: "a wiki job is already running" });
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) {
      return void res.status(503).json({ error: "host.agentLoop unavailable" });
    }
    const home = ctx.userHomeDir(userId);
    const pages = listPages(home);
    const kbFiles = listKnowledgeBaseFiles(home);
    if (pages.length === 0 && kbFiles.length === 0) {
      return void res.json({ started: false, reason: "nothing to analyse yet" });
    }

    // The schema pass has its own cursor: it walks the same sources as the
    // wiki index but records progress separately, so asking "has the
    // ontology seen this?" never disturbs "has the wiki recorded this?".
    const cursor = readOntologyCursor(home);
    const pendingKb = kbFiles.filter((f) => !cursor.knowledgeFiles.includes(f.relPath));
    // How much conversation exists at all. Zero here means the timeline is
    // genuinely empty, not that the worker failed to look.
    const span = messageTimeSpan(ctx.db, userId);

    running.add(refineKey);
    ontologyRunKeys.add(refineKey);
    const ac = new AbortController();
    wikiRunAborts.set(refineKey, ac);
    pushOntologyLog(
      refineKey,
      `🔍 evaluating schema over ${pages.length} page(s), ${pendingKb.length}/${kbFiles.length} new file(s)`,
    );

    void (async () => {
      // Timestamp of this pass, so "did it create a proposal?" can be
      // answered without guessing from file mtimes alone.
      const runStartedAt = Date.now();
      try {
        // Instrumentation: record what the run was configured with. The
        // allow-list is filtered downstream (tool groups, decision model),
        // so "I passed the name" is not the same as "it was exposed" — and
        // a summary that only mentions the knowledge base is exactly what
        // a missing timeline tool would produce.
        pushOntologyLog(refineKey, `allow-list: ${ONTOLOGY_WORKER_TOOLS.join(", ")}`);
        pushOntologyLog(
          refineKey,
          `sources for this run: pages=${pages.length}, newKb=${pendingKb.length}, timelineFrom=${cursor.timelineMs ? new Date(cursor.timelineMs).toISOString() : "start"}`,
        );
        // Read what the index produced, not the raw conversation again.
        //
        // The daily journal is the index's own judgement about what a day
        // was about, and its tags are the only claim this system makes
        // about what keeps coming up. Re-reading the transcript would be
        // slower and would reach different conclusions from the ones the
        // vault already contains.
        const journalDays = readJournalTags(home);
        const tagLedger = tallyFromJournals(journalDays);
        writeLedger(home, tagLedger);
        const structural = eligibleTags(tagLedger);
        pushOntologyLog(
          refineKey,
          journalDays.length === 0
            ? "journals: none found — run 更新 Wiki first"
            : `journals: ${journalDays.length} day(s), ${Object.keys(tagLedger.tags).length} tag(s), ${structural.length} at or above ${MIN_INSTANCES} days`,
        );

        // One run. The evidence is already counted; there is nothing to
        // walk and nothing to accumulate between passes.
        const scope = ontologyScopeMessage(pages, pendingKb, cursor, {
          timeline: undefined,
          chunkIndex: 0,
          chunkCount: 1,
          days: journalDays.length,
        });
        const ledgerBlock = `\n\n## LEDGER — counted from the daily journals\n${renderLedger(tagLedger)}\n`;

        const result = await runner.run({
          userId,
          workerRole: "wiki-ontology",
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
          systemPrompt: ontologyRefinePrompt(cfg),
          initialUserMessage:
            scope +
            ledgerBlock +
            "\n\nDecide from the LEDGER. The tags are what the conversation kept returning to; " +
            "the counts are how many days each appeared. A tag at or above the threshold is a " +
            "candidate for a class — but still ask whether it is really an instance of an " +
            "existing class. Call ontology_propose only when the evidence warrants a change; " +
            "if nothing does, say so and do not propose.",
          toolsAllow: ONTOLOGY_WORKER_TOOLS,
          timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 20 * 60_000 },
          signal: ac.signal,
          onSessionStart: (sid: string) => {
            pushOntologyLog(refineKey, `session=${sid}`);
          },
        });

        // Report what the worker actually did. Without this the log can
        // show "done" after a run that never opened a source, and there is
        // no way to tell that apart from a genuine "schema needs no change".
        const summary = (result?.summary ?? "").trim();
        if (summary) {
          pushOntologyLog(refineKey, `summary: ${summary.slice(0, 600)}`);
        } else {
          pushOntologyLog(refineKey, "summary: (empty — the worker reported nothing)");
        }

        // Advance only when the run both completed and read something. A
        // pass that opened no sources has seen nothing; marking the cursor
        // anyway retires those days forever, which is how a vault with 114
        // days of history advanced in seconds having read none of it.
        //
        // Evidence of reading, not mere existence of data:
        //   - the timeline advanced (that only happens via wiki_day_done)
        //   - the worker named pages or KB files in its summary
        //   - a proposal was produced
        const beganAt = cursor.timelineMs;
        const after = readOntologyCursor(home).timelineMs;
        const readTimeline = after > beganAt;
        let proposalMade = false;
        try {
          const newest = listProposals(home)[0];
          proposalMade = !!newest && newest.createdAt > runStartedAt;
        } catch { /* ignore */ }

        // Reading is only provable two ways: the timeline cursor moved
        // (wiki_day_done was called) or a proposal was written. A summary
        // that merely mentions words is not evidence.
        const evidence = readTimeline || proposalMade;

        if (result?.status === "done" && evidence) {
          const maxMs = readTimeline ? after : span.max;
          writeOntologyCursor(home, {
            ...(maxMs > 0 ? { timelineMs: maxMs } : {}),
            knowledgeFiles: kbFiles.map((f) => f.relPath),
          });
          pushOntologyLog(
            refineKey,
            `cursor advanced to ${new Date(maxMs || Date.now()).toISOString()}` +
              ` (timeline read: ${readTimeline ? "yes" : "no"}, proposal: ${proposalMade ? "yes" : "no"})`,
          );
        } else if (result?.status === "done") {
          pushOntologyLog(
            refineKey,
            "⚠️ no evidence the worker read anything (no day advanced, no proposal, empty summary) — cursor left unchanged",
          );
        }
        pushOntologyLog(
          refineKey,
          `✅ refine finished (${result?.status ?? "unknown"}) timeline=${readTimeline ? "read" : "unread"} proposal=${proposalMade ? "yes" : "no"}`,
        );
      } catch (err) {
        pushOntologyLog(
          refineKey,
          `❌ refine failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        running.delete(refineKey);
        ontologyRunKeys.delete(refineKey);
        wikiRunAborts.delete(refineKey);
        setTimeout(() => ontologyLogs.delete(refineKey), 5 * 60_000);
      }
    })();

    res.json({ started: true, pages: pages.length, newKnowledgeFiles: pendingKb.length });
  };

  const ontologyStatus: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId) + ":ontology";
    res.json({
      running: running.has(key),
      log: ontologyLogs.get(key) ?? [],
      proposals: describeProposals(ctx.userHomeDir(userId)),
    });
  };

  /** Accept a proposal verbatim as the new schema. */
  /**
   * Re-file every page against the CURRENT schema.
   *
   * Applying a proposal changes what the classes mean — a page typed
   * Topic yesterday may be an Artifact today, and a class may have been
   * split or removed. Nothing rewrites those pages on its own, so the
   * vault drifts away from its own schema until someone opens the
   * ontology page and asks for this.
   *
   * Reads pages only; never the transcript. That is what makes it cheap
   * enough to run after every schema change.
   */
  const ontologyMigrate: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId);
    const migrateKey = key + ":migrate";
    if (running.has(key) || running.has(migrateKey)) {
      return void res.json({ started: false, reason: "a wiki job is already running" });
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) return void res.status(503).json({ error: "host.agentLoop unavailable" });

    const home = ctx.userHomeDir(userId);
    const parsed = parseOntology(loadOntologyTtl(home));
    if (parsed.classes.size === 0) {
      return void res.json({ started: false, reason: "ontology has no classes" });
    }

    // Two jobs share this route because they share the worker and its
    // rules, and differ only in what they read:
    //   refile      — existing pages, correction of `type`
    //   materialize — journal tags, creation of pages that never existed
    // Keeping them as one endpoint avoids a second copy of the schema
    // prompt drifting from this one.
    const rawMode = (req.body as { mode?: unknown })?.mode;
    const mode: "refile" | "materialize" | "entities" =
      rawMode === "materialize" ? "materialize" : rawMode === "entities" ? "entities" : "refile";

    if (mode === "entities") {
      // The worker reads the monthly summaries and names the entities it
      // finds. An earlier version counted capitalised tokens in the daily
      // prose and produced 397 candidates — '日志', '通过', 'AI' ranked
      // alongside actual people. Regex cannot tell a proper noun from a
      // technical term; reading can.
      //
      // Months, not days: a monthly summary is already a compression of the
      // month, so it lists what mattered and omits what did not. That is the
      // judgement we want as the input, and it is the same judgement the
      // ontology pass already trusts.
      const months = readMonthlySummaries(home);
      if (months.length === 0) {
        return void res.json({
          started: false,
          reason: "no monthly summaries yet — run 更新 Wiki first",
        });
      }

      const entityKey = key + ":entities";
      if (running.has(entityKey)) {
        return void res.json({ started: false, reason: "entity extraction already running" });
      }
      // Reprocess when the summary was rewritten, or when the month never
      // ran. A month whose summary is merely behind the daily entries is NOT
      // run: the worker would be handed a picture of the month missing its
      // last days and would write pages from it. Those are reported so the
      // index can refresh them first.
      const progress = readMaterializeProgress(home);
      const monthlyDir = path.join(wikiRoot(home), "journal", "monthly");
      const dailyDir = path.join(wikiRoot(home), "journal", "daily");
      let dailyNames: string[] = [];
      try {
        dailyNames = fs.readdirSync(dailyDir).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3));
      } catch {
        dailyNames = [];
      }
      const summaryUpdatedAt = (period: string): string | undefined => {
        const f = path.join(monthlyDir, `${period}.md`);
        try {
          const md = fs.readFileSync(f, "utf8");
          const m = md.match(/^updatedAt:\s*"?([^"\n]+)"?\s*$/m);
          return m ? m[1]!.trim() : undefined;
        } catch {
          return undefined;
        }
      };
      const latestDayIn = (period: string): string | undefined => {
        let latest: string | undefined;
        for (const d of dailyNames) {
          if (d.startsWith(period) && (!latest || d > latest)) latest = d;
        }
        return latest;
      };

      const reasons = new Map<string, string>();
      const picks = months.filter((m) => {
        const why = reprocessReason(
          progress,
          `month:${m.period}`,
          summaryUpdatedAt(m.period),
          latestDayIn(m.period),
        );
        if (why) reasons.set(m.period, why);
        return why === "new" || why === "summary-updated";
      });
      const behind = [...reasons.entries()]
        .filter(([, why]) => why === "summary-behind")
        .map(([per]) => per);

      if (picks.length === 0) {
        return void res.json({
          started: false,
          reason: behind.length
            ? `monthly summar${behind.length === 1 ? "y" : "ies"} behind the daily entries: ${behind.join(", ")} — run 更新 Wiki to refresh them first`
            : `all ${months.length} month(s) are up to date`,
        });
      }

      running.add(entityKey);
      const eac = new AbortController();
      wikiRunAborts.set(entityKey, eac);
      pushOntologyLog(
        entityKey,
        `👥 extracting entities from ${picks.length} monthly summar${picks.length === 1 ? "y" : "ies"}`,
      );

      void (async () => {
        try {
          // Navigation, not extraction: the year says which months mattered,
          // so each month knows where it sits in the story.
          const years = readYearSummaries(home);
          const yearContext = years.length
            ? `## The year(s) this month belongs to\n${years
                .slice(0, 2)
                .map((y) => y.body)
                .join("\n\n")}\n\nUse this for context only — do not extract entities from it.\n`
            : "";

          // Entities extracted in earlier months of THIS run. Each month is a
          // separate worker call, so without carrying this forward every month
          // re-derives the same people under different slugs.
          const extracted: ExtractedEntity[] = [];

          for (const month of picks) {
            if (eac.signal.aborted) break;
            pushOntologyLog(entityKey, `month ${month.period}`);

            // What has already been created, so this month's pass links to
            // existing pages instead of writing a second page for the same
            // person under a slightly different slug. Without it every month
            // starts from zero knowledge of the months before it.
            const existing = pagesAlreadyNamed(home);
            // Diagnostic: record what the host believes it is handing over.
            // The worker twice reported "wiki plugin not mounted" with an
            // empty Available list while the plugin page said active; the
            // allow-list below is what the plugin asked for, and comparing it
            // with the worker's own report localises the gap.
            pushOntologyLog(
              entityKey,
              `dispatch ${month.period}: tools=${ONTOLOGY_ENTITY_TOOLS.join(",")} workerRole=wiki-entity toolScope=explicit`,
            );
            const r = await runner.run({
              userId,
              workerRole: "wiki-entity",
              workerSlug: "wiki-entity",
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
              systemPrompt: ontologyEntityPrompt(parsed),
              initialUserMessage: [
                yearContext,
                `Read the summary for ${month.period} and record the entities in it.`,
                "",
                "## Monthly summary",
                month.body,
                "",
                extracted.length
                  ? `## Already extracted in this run (earlier months) — link to these, do not re-create\n${extracted
                      .map((e) => `- ${e.name} → ${e.type}${e.slug ? ` (${e.slug})` : ""}  [${e.month}]`)
                      .join("\n")}`
                  : "",
                "",
                weeksForMonth(home, month.period).length
                  ? `## Weekly entries for ${month.period} (read these before going to days)\n${weeksForMonth(
                      home,
                      month.period,
                    )
                      .map((w) => `- journal/weekly/${w}`)
                      .join("\n")}`
                  : "",
                "",
                existing.length
                  ? `## Pages that already exist — link targets, not new pages\n${existing
                      .slice(0, 150)
                      .map((p) => {
                        const rels = p.relations
                          ? Object.entries(p.relations)
                              .map(([k, v]) => `${k}:${Array.isArray(v) ? v.join("|") : v}`)
                              .join(", ")
                          : "";
                        return `- ${p.path} — ${p.title} (${p.type ?? "untyped"})${rels ? ` · ${rels}` : ""}`;
                      })
                      .join("\n")}\n\nThese already carry types and relations. Merge into them; do not shadow them with near-duplicate slugs.`
                  : "## No pages exist yet.",
              ].join("\n"),
              toolsAllow: ONTOLOGY_ENTITY_TOOLS,
              timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 30 * 60_000 },
              signal: eac.signal,
            });
            const text = (r.summary ?? "").replace(/\s+/g, " ").trim();
            pushOntologyLog(
              entityKey,
              `${month.period} → ${r.status}: ${text.slice(0, 400) || "(no summary)"}`,
            );
            // Record what this month produced so the next month can link to
            // it. Pages on disk cover what was written; this covers what was
            // decided, including entities judged to be themes or judged
            // already-present under another slug.
            if (r.status === "done") {
              for (const line of text.split(/\n|;|、/)) {
                const m = line.match(/([A-Za-z0-9_\-\u4e00-\u9fff]{2,40})\s*(?:→|->|：|:)\s*([A-Z][A-Za-z]+)/);
                if (m) {
                  extracted.push({ name: m[1]!.trim(), type: m[2]!, month: month.period });
                }
              }
              {
                const mfile = resolvePage(home, "journal/monthly", month.period);
                markMaterialized(
                  home,
                  [`month:${month.period}`],
                  mfile ? fs.statSync(mfile).mtimeMs : undefined,
                );
              }
              pushOntologyLog(
                entityKey,
                `${month.period}: ${extracted.length} entity/entities known so far`,
              );
            }
          }
          pushOntologyLog(entityKey, `✅ done — ${picks.length} month(s) processed`);
        } catch (err) {
          pushOntologyLog(
            entityKey,
            `❌ entity pass failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          running.delete(entityKey);
          wikiRunAborts.delete(entityKey);
          setTimeout(() => ontologyLogs.delete(entityKey), 5 * 60_000);
        }
      })();

      return void res.json({
        started: true,
        mode,
        months: picks.length,
      });
    }

    if (mode === "materialize") {
      const journalDays = readJournalTags(home);
      if (journalDays.length === 0) {
        return void res.json({
          started: false,
          reason: "no journals yet — run 更新 Wiki first, it is what writes the tags",
        });
      }
      const ledger = tallyFromJournals(journalDays);
      const materializeKey = key + ":materialize";
      if (running.has(materializeKey)) {
        return void res.json({ started: false, reason: "materialisation already running" });
      }
      // Resume rather than restart: a run interrupted after two batches
      // would otherwise re-examine every subject it already judged, and
      // subjects ruled out as themes would be re-litigated each time.
      const progress = readMaterializeProgress(home);
      const doneSet = new Set(Object.keys(progress.done));
      const all = eligibleTags(ledger);
      const picks = all.filter((t) => !doneSet.has(t.tag));
      if (all.length === 0) {
        return void res.json({
          started: false,
          reason: `no tag recurred on ${MIN_INSTANCES} or more days yet`,
        });
      }
      if (picks.length === 0) {
        return void res.json({
          started: false,
          reason: `all ${all.length} subject(s) already processed — nothing left to create`,
        });
      }

      running.add(materializeKey);
      const mac = new AbortController();
      wikiRunAborts.set(materializeKey, mac);
      pushOntologyLog(
        materializeKey,
        `🏗 materialising ${picks.length} subject(s) from ${journalDays.length} day(s) of journal` +
          (doneSet.size > 0 ? ` (${doneSet.size} already done)` : ""),
      );

      void (async () => {
        try {
          for (let i = 0; i < picks.length; i += 4) {
            if (mac.signal.aborted) break;
            const batch = picks.slice(i, i + 4);
            pushOntologyLog(
              materializeKey,
              `batch ${Math.floor(i / 4) + 1}: ${batch.map((b) => b.tag).join(", ")}`,
            );
            await runner.run({
              userId,
              workerRole: "wiki-materialize",
              workerSlug: "wiki-materialize",
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
              systemPrompt: ontologyMaterializePrompt(parsed),
              initialUserMessage: [
                "Create entity pages for these subjects, using the daily journals as evidence.",
                "For each tag: search the journal for where it appears, read enough to know",
                "what it actually is, then create one page under pages/ with the right class.",
                "",
                ...batch.map(
                  (b) => `- ${b.tag} (appeared on ${b.days} day(s), ${b.weeks} week(s))`,
                ),
                "",
                "If a tag is only a theme rather than a thing (e.g. software-architecture),",
                "do NOT create a page — say so and move on.",
              ].join("\n"),
              toolsAllow: ONTOLOGY_MATERIALIZE_TOOLS,
              timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 30 * 60_000 },
              signal: mac.signal,
            }).then((r) => {
              // A batch that resolved with nothing to show and a batch that
              // wrote pages are indistinguishable in the panel unless the
              // outcome is recorded. The worker's own list of created /
              // skipped subjects is the only account of what it decided.
              const text = (r.summary ?? "").replace(/\s+/g, " ").trim();
              pushOntologyLog(
                materializeKey,
                `batch ${Math.floor(i / 4) + 1} → ${r.status}: ${text.slice(0, 400) || "(no summary)"}`,
              );
              // Only on completion: a stalled batch has not decided
              // anything, and marking it done would skip those subjects
              // forever.
              if (r.status === "done") {
                markMaterialized(home, batch.map((b) => b.tag));
              }
            }).catch((err: unknown) => {
              pushOntologyLog(
                materializeKey,
                `batch ${Math.floor(i / 4) + 1} → FAILED: ${err instanceof Error ? err.message : String(err)}`,
              );
              throw err;
            });
          }
          pushOntologyLog(materializeKey, `✅ done — ${picks.length} subject(s) processed`);
        } catch (err) {
          pushOntologyLog(
            materializeKey,
            `❌ materialise failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          running.delete(materializeKey);
          wikiRunAborts.delete(materializeKey);
          setTimeout(() => ontologyLogs.delete(materializeKey), 5 * 60_000);
        }
      })();

      return void res.json({
        started: true,
        mode,
        subjects: picks.length,
        days: journalDays.length,
      });
    }

    const pages = listPages(home).filter((p) => p.section === "pages");
    if (pages.length === 0) {
      return void res.json({
        started: false,
        reason: "no pages yet — use 生成页面 first, or run 更新 Wiki",
      });
    }

    // Only pages whose class is absent from the schema or abstract need a
    // guaranteed rewrite; everything else is re-checked by the worker,
    // which may leave it alone. Reporting both numbers keeps the run
    // honest about how much is actually changing.
    const children = new Set<string>();
    for (const c of parsed.classes.values()) for (const sup of c.subClassOf ?? []) children.add(sup);
    const stale = pages.filter((p) => {
      const md = readPage(home, p.section, p.slug);
      if (!md) return false;
      const t = parseFrontmatter(md).type;
      return typeof t !== "string" || !t || !parsed.classes.has(t) || children.has(t);
    });

    running.add(migrateKey);
    const ac = new AbortController();
    wikiRunAborts.set(migrateKey, ac);
    pushOntologyLog(migrateKey, `🧭 re-filing ${pages.length} page(s); ${stale.length} need a new class`);

    void (async () => {
      try {
        const BATCH = 20;
        for (let i = 0; i < pages.length; i += BATCH) {
          if (ac.signal.aborted) break;
          const batch = pages.slice(i, i + BATCH);
          pushOntologyLog(
            migrateKey,
            `batch ${Math.floor(i / BATCH) + 1}: ${batch.length} page(s)`,
          );
          await runner.run({
            userId,
            workerRole: "wiki-migrate",
            workerSlug: "wiki-migrate",
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
            systemPrompt: ontologyMigratePrompt(parsed),
            initialUserMessage: [
              "Re-file these pages against the current ontology.",
              "For each: read it, decide its class with the decision order, then call wiki_write_page",
              "with the SAME title and body plus the corrected `type` (and relations where the body states one).",
              "If the existing class is already right, skip it — do not rewrite for the sake of it.",
              "",
              ...batch.map((p) => p.path),
            ].join("\n"),
            toolsAllow: ONTOLOGY_MIGRATE_TOOLS,
            timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 30 * 60_000 },
            signal: ac.signal,
          });
        }
        pushOntologyLog(migrateKey, `✅ done — ${pages.length} page(s) reviewed`);
      } catch (err) {
        pushOntologyLog(
          migrateKey,
          `❌ migration failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        running.delete(migrateKey);
        wikiRunAborts.delete(migrateKey);
        setTimeout(() => ontologyLogs.delete(migrateKey), 5 * 60_000);
      }
    })();

    res.json({ started: true, pages: pages.length, stale: stale.length });
  };

  /** Live state of the current migration run. */
  const ontologyMigrateStatus: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const base = runKey(ctx.tenantId, userId);
    const refileKey = base + ":migrate";
    const matKey = base + ":materialize";
    const using = running.has(matKey) ? matKey : refileKey;

    // Surface what materialising would actually act on, before the user
    // presses the button. "Nothing happened" and "nothing qualified" look
    // identical from the outside; the counts make the difference visible.
    const journalDays = readJournalTags(ctx.userHomeDir(userId));
    const tags = Object.keys(tallyFromJournals(journalDays).tags).length;
    const subjects = eligibleTags(tallyFromJournals(journalDays)).length;

    const entityKey = base + ":entities";
    // Entity extraction works month by month now; the panel counts months,
    // not name candidates. Reporting 378 candidates while the pass walks
    // four months described a mechanism that no longer exists.
    const monthList = readMonthlySummaries(ctx.userHomeDir(userId));
    const monthProgress = readMaterializeProgress(ctx.userHomeDir(userId));
    const monthsDone = new Set(
      Object.keys(monthProgress.done).filter((d) => d.startsWith("month:")),
    );

    const liveKey = running.has(entityKey) ? entityKey : using;
    res.json({
      running: running.has(refileKey) || running.has(matKey) || running.has(entityKey),
      mode: running.has(entityKey)
        ? "entities"
        : running.has(matKey)
          ? "materialize"
          : "refile",
      log: ontologyLogs.get(liveKey) ?? [],
      journalDays: journalDays.length,
      tags,
      subjects,
      threshold: MIN_INSTANCES,
      months: monthList.length,
      monthsPending: monthList.filter((m) => !monthsDone.has(`month:${m.period}`)).length,
      monthPeriods: monthList.map((m) => m.period),
    });
  };

  const ontologyApplyProposal: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const name = (req.body as { name?: unknown })?.name;
    if (typeof name !== "string" || !/^[\w.:-]+\.ttl$/.test(name)) {
      return void res.status(400).json({ error: "bad_proposal_name" });
    }
    const home = ctx.userHomeDir(userId);
    const file = path.join(proposalsDir(home), name);
    if (!fs.existsSync(file)) {
      return void res.status(404).json({ error: "proposal_not_found", name });
    }
    const ttl = fs.readFileSync(file, "utf8");
    const parsed = parseOntology(ttl);
    if (parsed.classes.size === 0 && parsed.properties.size === 0) {
      return void res.status(400).json({ error: "empty_schema" });
    }
    writeOntologyTtl(home, ttl);
    ctx.log.info(`wiki: ontology proposal applied user=${userId} file=${name}`);

    // Applying a schema is only half the job: pages typed under the old
    // shape keep their old `type` until something rewrites them, and
    // nothing else would. Report how many are now inconsistent so the
    // panel can offer the re-file step instead of leaving it to be
    // discovered later as "why does the graph look wrong".
    const children = new Set<string>();
    for (const c of parsed.classes.values()) {
      for (const sup of c.subClassOf ?? []) children.add(sup);
    }
    let needsRefile = 0;
    const staleSamples: string[] = [];
    for (const p of listPages(home)) {
      if (p.section !== "pages") continue;
      const md = readPage(home, p.section, p.slug);
      if (!md) continue;
      const t = parseFrontmatter(md).type;
      const bad =
        typeof t !== "string" || !t || !parsed.classes.has(t) || children.has(t);
      if (bad) {
        needsRefile++;
        if (staleSamples.length < 8) {
          staleSamples.push(typeof t === "string" && t ? `${p.path} (${t})` : p.path);
        }
      }
    }

    res.json({
      ok: true,
      classes: parsed.classes.size,
      properties: parsed.properties.size,
      needsRefile,
      staleSamples,
    });
  };

  /** Return one proposal's ttl text so the UI can show a diff-able body. */
  const ontologyProposalGet: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const name = String((req.query as { name?: unknown }).name ?? "");
    if (!/^[\w.:-]+\.ttl$/.test(name)) {
      return void res.status(400).json({ error: "bad_proposal_name" });
    }
    const home = ctx.userHomeDir(userId);
    const file = path.join(proposalsDir(home), name);
    if (!fs.existsSync(file)) {
      return void res.status(404).json({ error: "proposal_not_found", name });
    }
    const ttl = fs.readFileSync(file, "utf8");
    const current = parseOntology(loadOntologyTtl(home));
    const next = parseOntology(ttl);
    const addedClasses = [...next.classes.keys()].filter((c) => !current.classes.has(c));
    const addedProps = [...next.properties.keys()].filter((k) => !current.properties.has(k));
    const removedClasses = [...current.classes.keys()].filter((c) => !next.classes.has(c));
    res.json({
      name,
      ttl,
      diff: { addedClasses, addedProperties: addedProps, removedClasses },
      version: next.version,
      classes: next.classes.size,
      properties: next.properties.size,
      // Structured view so the browser can render a tree instead of raw
      // Turtle text — the ttl stays available for the edit-a-copy path.
      schema: {
        classes: [...next.classes.values()].sort((a, b) => a.id.localeCompare(b.id)),
        properties: [...next.properties.values()].sort((a, b) => a.id.localeCompare(b.id)),
      },
    });
  };

  /** Delete a proposal without applying it. */
  const ontologyProposalDelete: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const name = (req.body as { name?: unknown })?.name;
    if (typeof name !== "string" || !/^[\w.:-]+\.ttl$/.test(name)) {
      return void res.status(400).json({ error: "bad_proposal_name" });
    }
    const file = path.join(proposalsDir(ctx.userHomeDir(userId)), name);
    if (!fs.existsSync(file)) {
      return void res.status(404).json({ error: "proposal_not_found", name });
    }
    fs.rmSync(file, { force: true });
    res.json({ ok: true });
  };

  // ─── Instance inference ─────────────────────────────────────
  //
  // The schema says which classes exist; inference fills them in. The
  // worker reads every page, decides a type and (optionally) relations,
  // and records verdicts through `ontology_infer`. Nothing touches the
  // vault until `/ontology/infer-apply`, so a bad batch is visible before
  // it rewrites hundreds of files.

  const ontologyInfer: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId);
    const inferKey = key + ":infer";
    if (running.has(key) || running.has(inferKey)) {
      return void res.json({ started: false, reason: "a wiki job is already running" });
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) return void res.status(503).json({ error: "host.agentLoop unavailable" });

    const home = ctx.userHomeDir(userId);
    const ttl = loadOntologyTtl(home);
    const parsed = parseOntology(ttl);
    if (parsed.classes.size === 0) {
      return void res.json({ started: false, reason: "ontology has no classes yet" });
    }
    // Only pages without a type: re-classifying the whole vault on every
    // run would be wasteful and would fight hand corrections.
    const targets = listPages(home).filter((lp) => {
      const md = readPage(home, lp.section, lp.slug);
      if (!md) return false;
      const fm = parseFrontmatter(md);
      return typeof fm.type !== "string" || fm.type === "";
    });
    if (targets.length === 0) {
      return void res.json({ started: false, reason: "every page already has a type" });
    }

    // Fresh run state: any half-finished file from a previous attempt would
    // otherwise be merged into this one.
    fs.mkdirSync(proposalsDir(home), { recursive: true });
    const runningFile = path.join(proposalsDir(home), "instances-running.json");
    fs.writeFileSync(
      runningFile,
      JSON.stringify({ createdAt: Date.now(), schemaVersion: parsed.version, verdicts: [], unclassified: [] }, null, 2),
      "utf8",
    );

    running.add(inferKey);
    const ac = new AbortController();
    wikiRunAborts.set(inferKey, ac);
    pushOntologyLog(inferKey, `🏷 inferring types for ${targets.length} page(s)`);

    void (async () => {
      try {
        const BATCH = 25;
        for (let i = 0; i < targets.length; i += BATCH) {
          if (ac.signal.aborted) break;
          const batch = targets.slice(i, i + BATCH);
          const list = batch.map((p) => p.path).join("\n");
          pushOntologyLog(inferKey, `batch ${Math.floor(i / BATCH) + 1}: ${batch.length} page(s)`);
          await runner.run({
            userId,
            workerRole: "wiki-infer",
// Fixed job: toolsAllow is the whole truth.
toolScope: "explicit",
            systemPrompt: ontologyInferPrompt(parsed),
            initialUserMessage: [
              "Classify these wiki pages against the ontology.",
              "For each: read it, then call ontology_infer once.",
              "Skip any page you cannot place — do not guess.",
              "",
              list,
            ].join("\n"),
            toolsAllow: ONTOLOGY_INFER_TOOLS,
            timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 15 * 60_000 },
            signal: ac.signal,
          });
        }
        // Close the running file: stamp it and move it to a dated name so
        // the apply route has a stable target and a new run starts clean.
        const final = readInstanceProposal(home, "instances-running.json");
        if (final) {
          const name = writeInstanceProposal(home, final);
          fs.rmSync(runningFile, { force: true });
          pushOntologyLog(
            inferKey,
            `✅ done: ${final.verdicts.length} classified, ${final.unclassified.length} skipped → ${name}`,
          );
        } else {
          pushOntologyLog(inferKey, "⚠️ no verdicts recorded");
        }
      } catch (err) {
        pushOntologyLog(
          inferKey,
          `❌ inference failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        running.delete(inferKey);
        wikiRunAborts.delete(inferKey);
        setTimeout(() => ontologyLogs.delete(inferKey), 5 * 60_000);
      }
    })();

    res.json({ started: true, pages: targets.length });
  };

  /** Live state of the current inference run. */
  const ontologyInferStatus: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const key = runKey(ctx.tenantId, userId) + ":infer";
    const partial = readInstanceProposal(home, "instances-running.json");
    res.json({
      running: running.has(key),
      log: ontologyLogs.get(key) ?? [],
      classifiedSoFar: partial?.verdicts.length ?? 0,
      proposals: listInstanceProposals(home),
    });
  };

  /** Read one instance proposal (verdicts, not yet applied). */
  const ontologyInferGet: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const name = String((req.query as { name?: unknown }).name ?? "");
    const proposal = readInstanceProposal(ctx.userHomeDir(userId), name);
    if (!proposal) return void res.status(404).json({ error: "proposal_not_found", name });
    res.json(proposal);
  };

  /** Apply an instance proposal: write type/relations into page frontmatter. */
  const ontologyInferApply: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const name = (req.body as { name?: unknown })?.name;
    if (typeof name !== "string") {
      return void res.status(400).json({ error: "bad_proposal_name" });
    }
    const home = ctx.userHomeDir(userId);
    const proposal = readInstanceProposal(home, name);
    if (!proposal) return void res.status(404).json({ error: "proposal_not_found", name });

    let written = 0;
    const failed: Array<{ path: string; reason: string }> = [];
    for (const v of proposal.verdicts) {
      if (!v.type) continue;
      const [section, slug] = v.path.split("/");
      if (!section || !slug) {
        failed.push({ path: v.path, reason: "malformed path" });
        continue;
      }
      const md = readPage(home, section, slug);
      if (md === null) {
        failed.push({ path: v.path, reason: "page not found" });
        continue;
      }
      const file = resolvePage(home, section, slug);
      if (!file) {
        failed.push({ path: v.path, reason: "unsafe path" });
        continue;
      }
      const { next, changed } = applyTypeToPage(md, v);
      if (changed.length === 0) continue;
      try {
        writePage(file, next);
        written++;
      } catch (err) {
        failed.push({ path: v.path, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    ctx.log.info(
      `wiki: instance proposal applied user=${userId} file=${name} written=${written} failed=${failed.length}`,
    );
    res.json({ ok: true, written, failed });
  };

  // Embed only the pages with no index entry. Unlike /reindex this never
  // clears anything, so a failure part-way through keeps the work that
  // already landed.
  const fillGaps: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    if (!embeddingEnabled(cfg)) {
      return void res.status(400).json({ error: "no embedding model configured" });
    }
    const key = runKey(ctx.tenantId, userId);
    if (running.has(key)) {
      return void res.status(409).json({ error: "a wiki update is running; wait for it to finish" });
    }
    if (running.has(key + ":fill")) {
      return void res.status(409).json({ error: "a gap fill is already running" });
    }
    const home = ctx.userHomeDir(userId);
    const pages = listPages(home)
      .map((p) => {
        const md = readPage(home, p.section, p.slug);
        return md ? { path: p.path, text: md } : null;
      })
      .filter((x): x is { path: string; text: string } => x !== null);

    running.add(key + ":fill");
    const ac = new AbortController();
    wikiRunAborts.set(key + ":fill", ac);
    try {
      const index = new WikiIndex(ctx.db, userId);
      const before = index.indexedKeys();
      const todo = pages.filter((p) => !before.has(p.path));
      ctx.log.info(
        `[wiki/fill] start: ${todo.length} of ${pages.length} page(s) unindexed`,
      );
      const r = await reindexMissing(index, cfg, pages, { signal: ac.signal });
      if (!r.ok) {
        ctx.log.warn(`[wiki/fill] failed after ${r.indexed}/${r.pending}: ${r.reason}`);
        return void res.status(502).json({
          error: `embedding failed after ${r.indexed} of ${r.pending}: ${r.reason}`,
          ...r,
        });
      }
      ctx.log.info(`[wiki/fill] done: indexed ${r.indexed}, already had ${r.skipped}`);
      res.json(r);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      running.delete(key + ":fill");
      wikiRunAborts.delete(key + ":fill");
    }
  };

  const kbStatus: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) { res.status(401).json({ error: "no_user" }); return; }
    const userHome = ctx.userHomeDir(userId);
    ensureKbFolder(userHome);
    res.json(getKbStatus(userHome));
  };

  /**
   * Best-effort document shape from the filename.
   *
   * Heuristic on purpose: asking a model to classify every file would
   * double the scan cost to answer a question the name usually settles.
   * Wrong guesses cost a tally entry, not a schema.
   */
  const inferDocType = (relPath: string): string => {
    const n = relPath.toLowerCase();
    if (/arch|设计|结构|component|diagram/.test(n)) return "architecture";
    if (/spec|规范|requirement|协议/.test(n)) return "spec";
    if (/guide|指南|手册|howto|tutorial|部署/.test(n)) return "guide";
    if (/research|调研|survey|report|报告/.test(n)) return "research";
    return "reference";
  };

  /** Capitalised tokens and known acronyms from a filename, as weak
   *  evidence of what the document is about. */
  const fileEntities = (relPath: string): string[] => {
    const base = relPath.split("/").pop() ?? relPath;
    const stem = base.replace(/\.[a-z0-9]+$/i, "");
    const out = new Set<string>();
    for (const token of stem.split(/[\s_\-.]+/)) {
      if (token.length < 2) continue;
      if (/^[A-Z][A-Za-z0-9]{1,}$/.test(token) || /^[A-Z]{2,}$/.test(token)) {
        out.add(token);
      }
    }
    return [...out].slice(0, 8);
  };

  const kbScan: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) { res.status(401).json({ error: "no_user" }); return; }
    const userHome = ctx.userHomeDir(userId);
    ensureKbFolder(userHome);
    const config = loadKbConfig(userHome);
    const scan = scanAndDiff(userHome, config);

    if (scan.stale.length > 0) {
      cleanupStale(userHome, scan.stale);
    }
    for (const file of scan.pending) {
      cleanupBeforeReindex(userHome, file.absPath);
    }

    if (scan.pending.length === 0) {
      res.json({ ok: true, message: `All ${scan.total} files are up to date.` });
      return;
    }

    const key = runKey(ctx.tenantId ?? "default", userId);
    if (running.has(key + ":kb")) {
      res.json({ ok: false, message: "A scan is already running." });
      return;
    }

    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) {
      res.json({ ok: false, message: "Agent loop not available." });
      return;
    }

    running.add(key + ":kb");
    const ac = new AbortController();
    wikiRunAborts.set(key + ":kb", ac);
    log.info(`starting scan: ${scan.pending.length} files, userId=${userId}`);

    void (async () => {
      let processed = 0;
      let failed = 0;
      let cancelled = false;
      try {
        for (const file of scan.pending) {
          // Checked between files: a cancel during file N must stop the
          // queue rather than let the remaining N+1.. run.
          if (ac.signal.aborted) {
            cancelled = true;
            log.info(`scan cancelled before ${file.relPath}`);
            break;
          }
          try {
            log.info(`processing: ${file.relPath} (${file.category})`);
            const prompt = buildKbScanPrompt(
              file,
              (ctx.tenantConfig as { outputLanguage?: string })?.outputLanguage,
            );
            const result = await runner.run({
              userId,
              workerRole: KB_WORKER_ROLE,
              workerSlug: KB_WORKER_ROLE,
              sessionTitle: `KB: ${file.relPath}`,
              initialUserMessage: prompt,
              toolsAllow: KB_WORKER_TOOLS,
              timeouts: { firstResponseMs: 60_000, idleMs: 60_000, maxRunMs: 5 * 60_000 },
              signal: ac.signal,
            });
            // Record domain evidence while we already know the file. The
            // schema pass must not re-read the knowledge base to ask "which
            // fields does this user's reading pile up in" — that question
            // is answerable here, once per file, for free.
            try {
              const ledger = readLedger(userHome);
              const domain = (file.category || "general").trim() || "general";
              const prev = ledger.domains[domain] ?? {
                domain,
                files: 0,
                docTypes: {},
                entities: [],
              };
              const docType = inferDocType(file.relPath);
              ledger.domains[domain] = {
                domain,
                files: prev.files + 1,
                docTypes: {
                  ...prev.docTypes,
                  [docType]: (prev.docTypes[docType] ?? 0) + 1,
                },
                entities: [...new Set([...prev.entities, ...fileEntities(file.relPath)])].slice(0, 40),
              };
              ledger.updatedAt = new Date().toISOString();
              writeLedger(userHome, ledger);
            } catch {
              /* evidence is nice to have; a scan must not fail over it */
            }
            if (result.status === "done") {
              processed++;
              log.info(`done: ${file.relPath}`);
            } else {
              // stalled is OK - it means the agent finished but didn't call task_complete
              processed++;
              log.info(`${result.status}: ${file.relPath}`);
            }
          } catch (err) {
            failed++;
            log.error(`error processing ${file.relPath}:`, err instanceof Error ? err.message : err);
          }
        }
        log.info(`scan complete: ${processed} processed, ${failed} failed out of ${scan.pending.length}`);
      } finally {
        running.delete(key + ":kb");
        wikiRunAborts.delete(key + ":kb");
        // Notify connected clients so the browse panel refreshes
        ctx.broadcast("plugin_event", {
          event: "wiki:kb_scan_done",
          processed,
          failed,
          cancelled,
        });
      }
    })();

    res.json({ ok: true, message: `Scan started: ${scan.pending.length} files to process (one at a time).` });
  };

  /**
   * POST /kb/scan/abort — cancel whatever wiki background job is running
   * for this user.
   *
   * The Stop button is not per-surface: when a user says stop, they mean
   * "stop indexing", and which of the three jobs happens to be in flight
   * (record / audit / kb scan) is an implementation detail. Aborting all
   * of them is also safe — each key holds at most one run.
   */
  const kbScanAbort: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) {
      res.status(401).json({ error: "no_user" });
      return;
    }
    const base = runKey(ctx.tenantId ?? "default", userId);
    const aborted: string[] = [];
    for (const suffix of ["", ":kb", ":ontology", ":migrate", ":materialize"]) {
      const key = base + suffix;
      const ac = wikiRunAborts.get(key);
      if (!ac) continue;
      ac.abort();
      aborted.push(suffix || "record");
    }
    if (aborted.length === 0) {
      res.json({ ok: false, message: "Nothing is running." });
      return;
    }
    log.info(`abort requested (${aborted.join(", ")}), userId=${userId}`);
    res.json({ ok: true, aborted });
  };

  // Semantic search endpoint for the browse panel
  const semanticSearchRoute: PluginRouteHandler = async (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const q = String(req.query.q ?? "");
    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 10));
    if (!q) return void res.json({ hits: [] });
    try {
      const index = new WikiIndex(ctx.db, userId);
      const result = await semanticSearch(index, cfg, q, limit, 0.15);
      if (result.status === "disabled") {
        // Fallback to keyword search
        return void res.json({ hits: searchPages(ctx.userHomeDir(userId), q, limit), mode: "keyword" });
      }
      if (result.status === "error" || result.status === "empty") {
        return void res.json({ hits: searchPages(ctx.userHomeDir(userId), q, limit), mode: "keyword" });
      }
      const home = ctx.userHomeDir(userId);
      const hits = result.hits!.map((h) => {
        // h.path is like "topics/ai-news-board" or "journal/daily/2026-08-29"
        const parts = h.path.split("/");
        const slug = parts[parts.length - 1] ?? "";
        const section = parts.slice(0, -1).join("/");
        // Try to get title from frontmatter
        let title = slug;
        try {
          const md = readPage(home, section, slug);
          if (md) {
            const m = md.match(/^---[\s\S]*?^title:\s*(.+)$/m);
            if (m) title = m[1]!.trim().replace(/^"|"$/g, "");
          }
        } catch { /* ok */ }
        return { path: h.path, section, slug, title, score: h.score };
      });
      res.json({ hits, mode: "semantic" });
    } catch {
      res.json({ hits: searchPages(ctx.userHomeDir(userId), q, limit), mode: "keyword" });
    }
  };

  // Embedding status for the indexing tab
  const embeddingStatus: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const enabled = embeddingEnabled(cfg);
    const indexed = enabled ? new WikiIndex(ctx.db, userId).count() : 0;
    const totalPages = listPages(ctx.userHomeDir(userId)).length;
    res.json({
      enabled,
      model: enabled ? cfg!.model : null,
      indexed,
      totalPages,
    });
  };


  // Rolling context & journal convergence status
  const rollingStatusRoute: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const cfg = readRollingConfig(home, (ctx.tenantConfig as Record<string, unknown> | undefined)?.models as { rollingWikiHistory?: Partial<WikiRollingConfig> } | undefined, ctx.pluginConfig as Partial<WikiRollingConfig> | undefined);
    const today = localDay(Date.now(), LOCAL_TZ);

    const dailyDir = path.join(wikiRoot(home), "journal", "daily");
    let todayInfo = {
      date: today,
      exists: false,
      title: "",
      status: "active",
      sizeBytes: 0,
      reviewBytes: cfg.journalReviewBytes,
      reviewRequired: false,
    };

    const pendingDrafts: Array<{ date: string; title: string; sizeBytes: number; status: string }> = [];

    if (fs.existsSync(dailyDir)) {
      const files = fs.readdirSync(dailyDir).filter((f) => f.endsWith(".md")).sort();
      for (const f of files) {
        const period = f.slice(0, -3);
        const fPath = path.join(dailyDir, f);
        const stat = fs.statSync(fPath);
        const content = fs.readFileSync(fPath, "utf-8");
        const isDraft = /^status:\s*["']?draft["']?/m.test(content);
        const titleMatch = content.match(/^title:\s*["']([^"']+)["']/m);
        const title = titleMatch ? titleMatch[1] : `Daily · ${period}`;

        if (period === today) {
          todayInfo = {
            date: today,
            exists: true,
            title,
            status: isDraft ? "draft" : "active",
            sizeBytes: stat.size,
            reviewBytes: cfg.journalReviewBytes,
            reviewRequired: stat.size >= cfg.journalReviewBytes,
          };
        }
        if (isDraft) {
          pendingDrafts.push({
            date: period,
            title,
            sizeBytes: stat.size,
            status: "draft",
          });
        }
      }
    }

    const key = runKey(ctx.tenantId, userId);
    res.json({
      config: cfg,
      today: todayInfo,
      pendingDrafts,
      running: running.has(key),
    });
  };

  const rollingConfigRoute: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const body = (req.body as (Partial<WikiRollingConfig> & { reset?: boolean }) | undefined) ?? {};
    if (body.reset) {
      resetRollingConfig(home);
      const restored = readRollingConfig(home, (ctx.tenantConfig as Record<string, unknown> | undefined)?.models as { rollingWikiHistory?: Partial<WikiRollingConfig> } | undefined, ctx.pluginConfig as Partial<WikiRollingConfig> | undefined);
      ctx.broadcast("status", { type: "rolling-config-updated", config: restored });
      return void res.json({ ok: true, config: restored, message: "Reset to system defaults" });
    }
    const updated = writeRollingConfig(home, body);
    ctx.broadcast("status", { type: "rolling-config-updated", config: updated });
    res.json({ ok: true, config: updated });
  };

  const consolidateJournalRoute: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const home = ctx.userHomeDir(userId);
    const body = (req.body as { period?: string; allDrafts?: boolean } | undefined) ?? {};
    const targetPeriod = body.period || localDay(Date.now(), LOCAL_TZ);

    const periodsToProcess: string[] = [];
    if (body.allDrafts) {
      const dailyDir = path.join(wikiRoot(home), "journal", "daily");
      if (fs.existsSync(dailyDir)) {
        for (const f of fs.readdirSync(dailyDir)) {
          if (f.endsWith(".md")) {
            const period = f.slice(0, -3);
            const content = fs.readFileSync(path.join(dailyDir, f), "utf-8");
            if (/^status:\s*["']?draft["']?/m.test(content)) {
              periodsToProcess.push(period);
            }
          }
        }
      }
    } else {
      periodsToProcess.push(targetPeriod);
    }

    if (!periodsToProcess.length) {
      return void res.json({ ok: true, message: "No draft journals to consolidate.", updatedPeriods: [] });
    }

    const updated: string[] = [];
    for (const period of periodsToProcess) {
      const page = readPage(home, "journal/daily", period);
      if (!page) continue;

      let nextContent = page;
      if (/^status:\s*["']?draft["']?/m.test(nextContent)) {
        nextContent = nextContent.replace(/^status:\s*["']?draft["']?/m, "status: active");
      } else if (!/^status:/m.test(nextContent)) {
        nextContent = nextContent.replace(/^---\n/, "---\nstatus: active\n");
      }
      nextContent = nextContent.replace(/^(title:\s*["'][^"']*?)\s*\(Draft\)(["'])/m, "$1$2");

      writePage(path.join(wikiRoot(home), "journal", "daily", `${period}.md`), nextContent);
      const cooldownFile = path.join(wikiRoot(home), ".wiki", `journal-review-${period}.json`);
      if (fs.existsSync(cooldownFile)) {
        try { fs.unlinkSync(cooldownFile); } catch { /* ignore */ }
      }
      updated.push(period);
    }

    ctx.broadcast("status", { type: "journal-consolidated", periods: updated });
    res.json({
      ok: true,
      message: `Consolidated ${updated.length} journal(s) to active status.`,
      updatedPeriods: updated,
    });
  };

  return { list, read, search, "semantic-search": semanticSearchRoute, status, lint, record, reset, graph, reindex, "embedding-status": embeddingStatus, coverage, "fill-gaps": fillGaps, "rolling-status": rollingStatusRoute, "rolling-config": rollingConfigRoute, "consolidate-journal": consolidateJournalRoute, ontology: ontologyGet, "ontology-save": ontologyPut, "ontology-refine": ontologyRefine, "ontology-status": ontologyStatus, "ontology-apply": ontologyApplyProposal,
    "ontology-migrate": ontologyMigrate,
    "ontology-migrate-status": ontologyMigrateStatus,
    "ontology-proposal": ontologyProposalGet,
    "ontology-proposal-delete": ontologyProposalDelete,
    "ontology-infer": ontologyInfer,
    "ontology-infer-status": ontologyInferStatus,
    "ontology-infer-get": ontologyInferGet,
    "ontology-infer-apply": ontologyInferApply, kbStatus, kbScan, kbScanAbort };
}

// ─── wiki.ingest capability (host compaction hook calls this) ────

function buildIngestCapability(ctx: PluginContext): WikiIngestCapability {
  return {
    async ingestSource(input: WikiIngestInput): Promise<WikiIngestResult> {
      try {
        return ingestSource({
          userHome: ctx.userHomeDir(input.userId),
          sessionId: input.sessionId,
          summary: input.summary,
          endedAtMs: input.endedAtMs,
          title: input.title,
        });
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

const plugin: PluginServerModule = {
  activate(ctx: PluginContext): PluginServerExports {
    // Entry marker on stderr: if this never appears, the plugin is not being
    // activated at all (disabled, failed discovery, incompatible manifest).
    // Its absence is the diagnosis — every worker then sees an empty toolset
    // and reports the wiki group as unknown.
    console.error(`[wiki-boot] activate() tenant=${ctx.tenantId}`);
    // The embedding MODEL is configured in Settings → Models; the wiki
    // plugin config only stores which one to use (`embeddingModelId`).
    // The host resolves that id → a full { baseUrl, model, apiKey,
    // dimensions } object (env placeholders expanded) and delivers it
    // here as pluginConfig.embedding. No id / unknown id → undefined →
    // keyword search.
    const embRaw = (ctx.pluginConfig as { embedding?: unknown })?.embedding;
    const cfg =
      embRaw && typeof embRaw === "object" ? (embRaw as EmbeddingConfig) : undefined;
    const vecNote = ctx.db.vecAvailable ? "vec+FTS" : "FTS-only (sqlite-vec not loaded)";
    ctx.log.info(
      `wiki activated (embedding: ${
        embeddingEnabled(cfg) ? `${cfg!.model}, ${vecNote}` : "off, keyword search"
      })`,
    );
    const toolExports = {
        WikiNextDayTool: buildNextDayTool(ctx),
        WikiDayDoneTool: buildDayDoneTool(ctx),
        WikiListSourcesTool: buildListSourcesTool(),
        WikiListPagesTool: buildListPagesTool(),
        WikiReadTool: buildReadTool(),
        WikiSearchTool: buildSearchTool(ctx.db, cfg),
        WikiWritePageTool: buildWritePageTool(ctx.db, cfg),
        WikiDeletePageTool: buildDeletePageTool(ctx.db, cfg),
        WikiLintTool: buildLintTool(),
        WikiJournalWriteTool: buildJournalWriteTool(ctx.db, cfg, ctx),
        WikiMigrateJournalTitlesTool: buildMigrateJournalTitlesTool(),
        WikiResetTool: buildResetTool(),
        WikiKbStatusTool: buildKbStatusTool(),
        WikiKbScanTool: buildKbScanTool(ctx),
        WikiKbReadFileTool: buildKbReadFileTool(),
        WikiKbSaveKnowledgeTool: buildKbSaveKnowledgeTool(ctx.db, cfg),
        WikiKbMarkDoneTool: buildKbMarkDoneTool(),
        OntologyReadTool: buildOntologyReadTool(),
        OntologyProposeTool: buildOntologyProposeTool(),
        OntologyInferTool: buildOntologyInferTool(),
    };
    // A worker that reports an empty Available list while this line shows
    // twenty tools localises the loss to the host, not the plugin.
    // stderr, not ctx.log: this line has to survive whatever log level the
    // host runs at. Its absence was itself the diagnosis — the plugin was
    // never reaching activate(), so no tools were exported and every worker
    // saw an empty toolset.
    console.error(
      `[wiki-boot] tools exported: ${Object.keys(toolExports).length} (${Object.values(toolExports)
        .map((t) => t.schema.name)
        .join(", ")})`,
    );
    const rolling: { start?: (userId: string) => void } = {};
    const routes = buildRoutes(ctx, cfg, rolling);
    const ingest = {
      ...buildIngestCapability(ctx),
      afterTurn(userId: string) { rolling.start?.(userId); },
      getConfig(userId: string) {
        const home = ctx.userHomeDir(userId);
        return readRollingConfig(home, (ctx.tenantConfig as Record<string, unknown> | undefined)?.models as { rollingWikiHistory?: Partial<WikiRollingConfig> } | undefined, ctx.pluginConfig as Partial<WikiRollingConfig> | undefined);
      },
      readMemory(userId: string, sessionId: string) {
        const home = ctx.userHomeDir(userId);
        const throughMs = readCursor(home).cursorMs;
        if (!Number.isFinite(throughMs) || throughMs <= 0) return null;
        const rows = ctx.db.prepare<[string, string, number], { created_at: number }>(
          `SELECT m.created_at FROM messages m JOIN sessions s ON s.id=m.session_id
           WHERE s.user_id=? AND s.id=? AND (m.entry_type IS NULL OR m.entry_type='message') AND m.created_at<=? AND m.role IN ('user','assistant')
           ORDER BY m.created_at`,
        ).all(userId, sessionId, throughMs);
        const days = [...new Set(rows.map(r => localDay(r.created_at, LOCAL_TZ)))];
        if (!days.length) return null;
        const parts: string[] = [];
        for (const day of days) {
          const page = readPage(home, "journal/daily", day);
          if (!page || !/recall_range\(\s*\d+\s*,\s*\d+\s*\)/.test(page)) return null;
          parts.push(`[[journal/daily/${day}]]\n${page}`);
        }
        const text = parts.join("\n\n");
        // Never truncate the replacement memory: fall back to raw history.
        return text.length <= 24000 ? { throughMs, text } : null;
      },
    };
    return {
      tools: toolExports,
      routes,
      capabilityProviders: { "wiki.ingest": ingest },
      // Per-turn map of the vault: classes, hubs, journal span. Reading it
      // costs a directory scan, which is cheaper than the agent probing
      // with searches it would otherwise have to guess at.
      systemPromptRenderers: { "wiki-map": renderWikiMap },
    };
  },
  async deactivate() {
    /* nothing to tear down */
  },
};

/**
 * The wiki map injected into every turn's system prompt.
 *
 * This is the "graph at a glance": classes with their counts, the journal
 * span, the knowledge base size, and the handful of pages that carry the
 * most links. The agent reads this instead of guessing what the vault
 * holds; anything it needs in full is one `wiki_read` away.
 *
 * Budget is deliberate — a per-turn fragment competes with the actual
 * conversation, so this stays a map, never a dump. Everything else is
 * reachable through wiki_search / wiki_read.
 */
/**
 * The wiki graph, rendered as text for the system prompt.
 *
 * Shape matches what the graph view shows: nodes carry their identity
 * (class + title + path), edges carry the stated relation. Nothing is
 * inlined — a one-line summary per page and the edge list carry enough
 * structure for the agent to navigate without turning the prompt into a
 * copy of the vault.
 *
 * Two node sets are emitted: pages/ (synthesis, fully annotated) and
 * journal (time axis, title only — its role is already carried by the
 * date in the path).
 */
/**
 * The wiki graph, rendered as text for the system prompt.
 *
 * Only the synthesis layer is emitted as nodes. The journal hierarchy
 * (daily → ISO week → month → year) is pure arithmetic over a date, so
 * listing its 57 nodes and their parent edges would spend tokens telling
 * the agent something it can compute. It is summarised in one line.
 *
 * Edges are the pages' *stated* relations. Plain `links` cross-references
 * are dropped: "these two pages mention each other" is ambient proximity,
 * not structure, and it was 100% of the edge volume when this was written.
 * If writers start filling `relations`, real edges appear here on their own.
 */
function renderWikiMap(input: { homeDir?: string }): string {
  const homeDir = input.homeDir;
  if (!homeDir) return "";
  const root = wikiRoot(homeDir);
  if (!fs.existsSync(root)) return "";

  let pages: ReturnType<typeof listPages>;
  try {
    pages = listPages(homeDir);
  } catch {
    return "";
  }
  if (pages.length === 0) return "";

  interface Node {
    path: string;
    title: string;
    type?: string;
    summary?: string;
  }
  const nodes = new Map<string, Node>();
  const typedEdges: Array<{ from: string; to: string; rel: string }> = [];
  const inCount = new Map<string, number>();

  const pageList = pages.filter((p) => p.section === "pages");
  for (const p of pageList) {
    const file = resolvePage(homeDir, p.section, p.slug);
    let raw = "";
    if (file) {
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch { /* unreadable */ }
    }
    const type = (raw.match(/^type:\s*([A-Za-z][\w-]*)\s*$/m) ?? [])[1];

    // Identity line: a page name alone tells a reader nothing, so carry one
    // sentence of what the page is about.
    const body = raw.startsWith("---")
      ? raw.slice(raw.indexOf("\n", raw.indexOf("\n---", 3) + 1) + 1)
      : raw;
    const summary =
      (body.match(/^#\s+.+\n+([^\n#>-][^\n]{10,120})/m) ?? [])[1]?.trim() ??
      (raw.match(/^description:\s*"?([^"\n]{10,120})"?\s*$/m) ?? [])[1]?.trim();

    nodes.set(p.path, { path: p.path, title: p.title, type, summary });
    if (!type) { /* counted below */ }

    // Typed relations only. `links:` is deliberately ignored.
    const fm = raw.startsWith("---") ? raw.slice(0, raw.indexOf("\n---", 3)) : "";
    const relBlock = fm.match(/^relations:\s*\n((?:\s+[^\n]*\n?)+)/m)?.[1] ?? "";
    let currentRel = "";
    for (const line of relBlock.split("\n")) {
      const key = line.match(/^\s{2}([A-Za-z][\w-]*):\s*$/);
      if (key) {
        currentRel = key[1]!;
        continue;
      }
      const item = line.match(/^\s+-\s*"?([^"\n]+)"?\s*$/);
      if (item && currentRel) {
        typedEdges.push({ from: p.path, to: item[1]!.trim(), rel: currentRel });
      }
    }
  }

  // Drop edges whose target is not a page, and dedupe.
  const seen = new Set<string>();
  const edges = typedEdges.filter((e) => {
    if (!nodes.has(e.to) || e.to === e.from) return false;
    const key = `${e.from}\u0000${e.to}\u0000${e.rel}`;
    if (seen.has(key)) return false;
    seen.add(key);
    inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1);
    return true;
  });

  // Journal is a time axis, not knowledge: report its span and shape only.
  const dayDir = path.join(root, "journal", "daily");
  const countMd = (dir: string): number => {
    try {
      return fs.readdirSync(dir).filter((n) => n.endsWith(".md")).length;
    } catch {
      return 0;
    }
  };
  let daySpan = "";
  try {
    const days = fs
      .readdirSync(dayDir)
      .filter((n) => n.endsWith(".md"))
      .map((n) => n.slice(0, -3))
      .sort();
    if (days.length) daySpan = `${days[0]} … ${days[days.length - 1]}`;
  } catch { /* no journal yet */ }
  const nWeeks = countMd(path.join(root, "journal", "weekly"));
  const nMonths = countMd(path.join(root, "journal", "monthly"));
  const nYears = countMd(path.join(root, "journal", "yearly"));
  const nDays = countMd(dayDir);

  const short = (path_: string): string => path_.split("/").pop() ?? path_;

  const lines: string[] = [];
  const nodeList = [...nodes.values()];
  const untyped = nodeList.filter((n) => !n.type).length;

  // ── Top level ────────────────────────────────────────────────
  //
  // The map used to be a flat list ordered by degree, which answered "what
  // exists" and not "what is this vault about". Two structures carry that
  // answer: which classes hold the most, and which entities are actually
  // cited by others. Both are read before the detail, so the reader can place
  // every later line in a frame.
  const byType = new Map<string, number>();
  for (const n of nodeList) {
    const k = n.type ?? "untyped";
    byType.set(k, (byType.get(k) ?? 0) + 1);
  }
  const typeRanks = [...byType.entries()].sort((a, b) => b[1] - a[1]);

  lines.push(
    `TOP — ${nodeList.length} entities across ${typeRanks.length} classes, ${edges.length} typed relations`,
  );
  lines.push(
    "  " + typeRanks.map(([t, n]) => `${t} ${n}`).join(" · "),
  );

  // Root objects: the entities other entities point at. These are the ones a
  // question is most likely to be about, and the ones worth opening first.
  const hubs = [...inCount.entries()]
    .filter(([, d]) => d > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);
  if (hubs.length) {
    lines.push("");
    lines.push("ROOTS — the entities the vault points at most (open these first):");
    for (const [path_, d] of hubs) {
      const n = nodes.get(path_);
      if (!n) continue;
      const outs = edges.filter((e) => e.from === path_).slice(0, 3);
      const via = outs.length ? ` → ${outs.map((o) => `${o.rel}:${short(o.to)}`).join(", ")}` : "";
      lines.push(`  ${short(path_)} [${n.type ?? "untyped"}, ←${d}]${via}`);
    }
  }

  // Relation vocabulary: which relations exist and how much traffic each
  // carries. Without this the edge list reads as a wall of links.
  if (edges.length) {
    const byRel = new Map<string, number>();
    for (const e of edges) byRel.set(e.rel, (byRel.get(e.rel) ?? 0) + 1);
    const relRanks = [...byRel.entries()].sort((a, b) => b[1] - a[1]);
    lines.push("");
    lines.push("RELATIONS IN USE — " + relRanks.map(([r, n]) => `${r} ${n}`).join(" · "));
  }

  lines.push("");
  lines.push(`NODES — ${nodeList.length} pages${untyped ? ` (${untyped} untyped)` : ""}`);
  // Hubs first: the pages the rest of the vault points at are the ones a
  // reader sees at the centre of the graph.
  const ordered = [...nodeList].sort(
    (a, b) => (inCount.get(b.path) ?? 0) - (inCount.get(a.path) ?? 0),
  );
  for (const n of ordered) {
    const attrs = [n.type ?? "untyped"];
    const deg = inCount.get(n.path) ?? 0;
    if (deg > 0) attrs.push(`←${deg}`);
    const head = `${short(n.path)} [${attrs.join(", ")}]`;
    lines.push(n.summary ? `  ${head} — ${n.summary}` : `  ${head}`);
  }

  if (edges.length) {
    lines.push("");
    lines.push(`EDGES — ${edges.length} typed relations (src → rel:dst)`);
    const byFrom = new Map<string, Array<{ to: string; rel: string }>>();
    for (const e of edges) {
      byFrom.set(e.from, [...(byFrom.get(e.from) ?? []), { to: e.to, rel: e.rel }]);
    }
    for (const [from, outs] of byFrom) {
      lines.push(`  ${short(from)} → ${outs.map((o) => `${o.rel}:${short(o.to)}`).join(", ")}`);
    }
  } else {
    lines.push("");
    lines.push("EDGES — none typed yet; relations are still only plain cross-references.");
  }

  if (nDays) {
    lines.push("");
    lines.push(
      `JOURNAL — ${nDays} days (${daySpan}); ${nWeeks} weekly, ${nMonths} monthly, ${nYears} yearly roll-ups.`,
    );
    lines.push(
      "  The hierarchy is arithmetic on the date: YYYY-MM-DD → its ISO week (YYYY-Www) → its month (YYYY-MM) → its year (YYYY). " +
        "Compute the period you need rather than looking for a node.",
    );
  }

  lines.push("");
  lines.push(
    "This is the graph as text: nodes carry their class, edges carry stated relations. " +
      "Open a page with wiki_read(path) only when a thread matters; wiki_search(query) finds what this map omits.",
  );
  return lines.join("\n");
}

export const activate = plugin.activate.bind(plugin);
export const deactivate = plugin.deactivate?.bind(plugin);
export default plugin;
