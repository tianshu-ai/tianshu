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
  readPage,
  searchPages,
  resolvePage,
  renderPage,
  writePage,
  safeSlug,
  readCursor,
  setCursor,
  isValidPeriod,
  isoWeekRange,
  resetVault,
  deletePage,
  buildGraph,
  pageSnippet,
  type JournalLevel,
} from "./vault.js";
import { ingestSource } from "./ingest.js";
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
  "1. Call wiki_next_day to fetch the next unrecorded day's raw transcript (timestamped messages, merged across all sessions) + that day's tasks + progress.",
  "2. Read it, then record across BOTH layers for that day:",
  "   • TIME (wiki_journal_write): write the daily entry — level=daily, period=<that YYYY-MM-DD> — noting what was done that day, cross-linking the topics/entities/concepts it touched with [[section/slug]].",
  "   • THEMATIC (wiki_write_page): project → section=entities; reusable tech/knowledge points → section=concepts; a cross-day thread/undertaking (e.g. 'build the board plugin') → section=topics. A topic usually spans several days — add this day to the topic page's timeline and link both ways.",
  "   • TURN INDEX: each transcript line is prefixed with [turn N]. When writing ANY wiki page (journal or thematic), group related messages by topic and note the turn range: '(turns X-Y → recall_range(X, Y))'. This lets a future reader pull back the exact original conversation with recall_range. Always include the turn range — it is the primary index into the session history.",
  "3. Call wiki_day_done({ throughMs }) with the throughMs from wiki_next_day to advance the cursor past that day.",
  "4. Repeat. When you've recorded all days of an ISO week / month / year, roll them up with wiki_journal_write: weekly (YYYY-Www) from its dailies, monthly (YYYY-MM) from its weeks, yearly (YYYY) from its months. Roll-ups summarise and link down — don't repeat detail.",
  "5. Keep going until wiki_next_day reports done:true. Do NOT stop early — process every available day in this run. The cursor persists, so if the run is interrupted it resumes next time, but always aim for full completion. When done, give a one-paragraph summary of what you recorded.",
  "Reuse wiki_search / wiki_list_pages / wiki_read first so you extend existing pages instead of duplicating them.",
  "KNOWLEDGE LINKING: before writing any page, search the wiki (wiki_search) for related existing pages — entities, concepts, topics, and prior journal entries. In the new page, link every related page with [[section/slug]] wikilinks. Also UPDATE the related page to add a back-link to the new page (a 'Related' or 'See also' section). This builds a bidirectional knowledge graph: conversation history ↔ entities ↔ concepts ↔ topics ↔ journal entries. The goal is that searching any node in the wiki surfaces its full context: what was discussed (turn ranges + recall_range), what it relates to (wikilinks), and when it happened (journal links).",
];

// ─── audit prompt ───────────────────────────────────────────────
// Three-phase wiki audit: (1) read all primary pages to build a
// global fact index, (2) compare against existing synthesis pages,
// (3) rewrite / delete / create synthesis pages with full links.
const AUDIT_WIKI_STEPS = [
  "You are auditing the user's LLM Wiki for completeness and cross-linking. Work in THREE phases:",
  "",
  "## Phase 1 — Read & index primary pages",
  "Primary (immutable source-of-truth) sections: sources/, journal/, knowledge/.",
  "1. Call wiki_list_pages to get every page.",
  "2. Read ALL primary pages (wiki_read). For each, extract:",
  "   • entities mentioned (projects, people, systems, repos)",
  "   • concepts mentioned (techniques, patterns, design decisions)",
  "   • topic threads (a multi-day undertaking, e.g. 'structured compaction')",
  "   • turn ranges if present (turns X-Y)",
  "   • source marker (session id, date, KB filename)",
  "   Build an in-memory fact index: { entity/concept/topic → [list of primary pages that mention it] }.",
  "",
  "## Phase 2 — Compare synthesis pages against the index",
  "Synthesis (rebuildable) sections: entities/, concepts/, topics/.",
  "For each existing synthesis page, judge:",
  "   ✅ KEEP — still accurate and complete; only add missing wikilinks.",
  "   ♻️ REWRITE — outdated, incomplete, or poorly linked; rewrite from primary sources.",
  "   ❌ DELETE — duplicate, wrong granularity, or superseded; remove with wiki_delete_page.",
  "For each fact-index entry with NO synthesis page: mark as 🆕 CREATE.",
  "",
  "## Phase 3 — Execute",
  "Work through the plan:",
  "   • REWRITE: wiki_write_page with full content re-synthesised from primary pages. Include ALL cross-links and a Sources section at the bottom listing every primary page it drew from.",
  "   • DELETE: wiki_delete_page to remove obsolete pages.",
  "   • CREATE: wiki_write_page for new synthesis pages.",
  "   • KEEP: wiki_write_page to update only the links/Related section.",
  "   • For EVERY primary page that mentions a synthesis entity/concept/topic: update it to add a back-link in a Related section (if not already present).",
  "",
  "## Rules",
  "- Primary pages: add links only, NEVER change their main content.",
  "- Synthesis pages: full rewrite is fine — they are derived products.",
  "- Every synthesis page MUST have a 'Sources' section listing its primary-page origins with [[wikilinks]].",
  "- Every synthesis page MUST have a 'Related' section linking other relevant synthesis pages.",
  "- If a primary page has turn ranges, carry them into the synthesis page: '(turns X-Y → recall_range(X, Y))'.",
  "- Prefer merging small related entities/concepts into one page over many tiny pages.",
  "- When done, give a summary: pages read / kept / rewritten / deleted / created.",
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

function auditWikiPrompt(lang: string | undefined): string {
  return [wikiLangLine(lang), ...AUDIT_WIKI_STEPS].filter(Boolean).join("\n");
}

/** Build the record prompt, prefixing the configured output language
 *  so wiki pages are written in it (not just the session's language). */
function recordWikiPrompt(lang: string | undefined): string {
  return [wikiLangLine(lang), "", ...RECORD_WIKI_STEPS].join("\n");
}

// Wiki tools the worker is allowed to use (nothing else — it's a
// focused background job, not a general agent).
const WIKI_WORKER_TOOLS = [
  "wiki_next_day",
  "wiki_day_done",
  "wiki_list_sources",
  "wiki_list_pages",
  "wiki_read",
  "wiki_search",
  "wiki_write_page",
  "wiki_journal_write",
];

const AUDIT_WORKER_TOOLS = [
  "wiki_list_pages",
  "wiki_read",
  "wiki_search",
  "wiki_write_page",
  "wiki_journal_write",
  "wiki_delete_page",
];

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

/** Per-user audit progress log (last N lines). Cleared when audit starts. */
const auditLogs = new Map<string, string[]>();
const AUDIT_LOG_MAX = 30;
function pushAuditLog(key: string, line: string): void {
  let arr = auditLogs.get(key);
  if (!arr) { arr = []; auditLogs.set(key, arr); }
  arr.push(line);
  if (arr.length > AUDIT_LOG_MAX) arr.splice(0, arr.length - AUDIT_LOG_MAX);
}

function runKey(tenantId: string, userId: string): string {
  return `${tenantId}:${userId}`;
}

// Write / flow tools are ONLY offered to the wiki background worker
// (the session spawned with workerRole='wiki'), not to the main agent.
// The main agent should only see the read/query tools day-to-day; the
// ability to WRITE the wiki exists solely during a record run. Gated
// per-turn via AgentTool.available so a stray config can't expose them.
function isWikiWorker(ctx: AgentToolContext): boolean {
  const scope = ctx.agentScope;
  return scope?.kind === "worker" && scope.workerKind === WIKI_WORKER_ROLE;
}

// ─── agent tools ────────────────────────────────────────────────

function buildListSourcesTool(): AgentTool {
  return {
    schema: {
      name: "wiki_list_sources",
      description:
        "List the raw source pages in the user's wiki (one per compacted conversation segment). Use this to see what history has accrued before synthesising entities/concepts/topics.",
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
        "List all wiki pages across sections (sources / entities / concepts / topics) with their titles.",
      parameters: Type.Object({
        section: Type.Optional(
          Type.String({ description: "Limit to one section: sources | entities | concepts | topics." }),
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
      // Audit progress: log reads periodically (not every single page).
      const rk = runKey(ctx.tenantId, ctx.userId);
      if (running.has(rk + ":audit")) {
        pushAuditLog(rk, `📖 read ${p.path}`);
      }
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
        "Create or overwrite a synthesised wiki page (entity / concept / topic). Use this after reading sources to distil cross-segment knowledge into a stable, wikilinked page. Link related pages with Obsidian wikilinks like [[entities/tianshu-project]]. Do NOT write to the sources section — those are filed automatically.",
      parameters: Type.Object({
        section: Type.String({
          description: "One of: entities | concepts | topics. (sources is written automatically; not allowed here.)",
        }),
        slug: Type.String({ description: "Stable slug (kebab-case), e.g. \"tianshu-project\"." }),
        title: Type.String({ description: "Human title." }),
        body: Type.String({ description: "Markdown body (headings, bullets, [[wikilinks]])." }),
        links: Type.Optional(
          Type.Array(Type.String(), {
            description: "Related page paths to record as links, e.g. [\"entities/board-plugin\"].",
          }),
        ),
      }),
    },
    execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
      const p = raw as { section?: string; slug?: string; title?: string; body?: string; links?: string[] };
      const section = String(p.section ?? "");
      if (section === "sources") {
        return { ok: false, text: "Cannot write to sources — those are filed automatically from compaction. Use entities / concepts / topics." };
      }
      if (!["entities", "concepts", "topics"].includes(section)) {
        return { ok: false, text: `Invalid section "${section}". Use entities | concepts | topics.` };
      }
      const slug = safeSlug(String(p.slug ?? ""));
      const file = resolvePage(ctx.userHomeDir, section, slug);
      if (!file) return { ok: false, text: `Unsafe section/slug: ${section}/${p.slug}` };
      const title = String(p.title ?? slug).trim();
      const body = String(p.body ?? "").trim();
      if (!body) return { ok: false, text: "body is required" };
      const links = Array.isArray(p.links) ? p.links.filter((l) => typeof l === "string") : undefined;
      const content = renderPage(
        {
          pageType: section === "entities" ? "entity" : section === "concepts" ? "concept" : "topic",
          title,
          updatedAt: new Date().toISOString(),
          status: "active",
          links,
        },
        `${body}\n`,
      );
      try {
        writePage(file, content);
      } catch (err) {
        return { ok: false, text: `write failed: ${err instanceof Error ? err.message : String(err)}` };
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
      // Audit progress log (best-effort; no-op when not auditing).
      const rk = runKey(ctx.tenantId, ctx.userId);
      if (running.has(rk + ":audit")) {
        pushAuditLog(rk, `✏️ wrote ${section}/${slug} — ${title}`);
      }
      return { ok: true, text: `wrote ${section}/${slug}` };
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
        "Delete a synthesis page (entities / concepts / topics) that is obsolete, " +
        "duplicated, or superseded. Cannot delete primary pages (sources, journal, knowledge). " +
        "Use this during wiki audit to clean up outdated synthesis pages before rewriting.",
      parameters: Type.Object({
        section: Type.String({
          description: "One of: entities | concepts | topics.",
        }),
        slug: Type.String({ description: "Slug of the page to delete." }),
        reason: Type.Optional(
          Type.String({ description: "Short reason for deletion (logged, not stored)." }),
        ),
      }),
    },
    execute: (raw, ctx: AgentToolContext): ToolResult => {
      const p = raw as { section?: string; slug?: string; reason?: string };
      const section = String(p.section ?? "");
      if (!["entities", "concepts", "topics"].includes(section)) {
        return {
          ok: false,
          text: `Cannot delete from "${section}". Only synthesis sections (entities / concepts / topics) can be deleted during audit.`,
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
      const rk = runKey(ctx.tenantId, ctx.userId);
      if (running.has(rk + ":audit")) {
        pushAuditLog(rk, `🗑️ deleted ${section}/${slug}${reason}`);
      }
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
        "Fetch the next unrecorded DAY of the user's conversation timeline (chronological, merged across all sessions), after the progress cursor. Returns that day's full raw transcript (timestamped messages) + the tasks created that day + progress. Distil it into wiki pages: a daily journal for that date (wiki_journal_write level=daily period=<that date>) plus any project/topic/concept pages (wiki_write_page), all [[wikilinked]]. Then call wiki_day_done to advance the cursor past that day. Returns done:true when the timeline is fully recorded.",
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
      // Pull a chunk of messages after the cursor, then keep only the
      // FIRST local-day present — that's "the next day" to record.
      const batch = listMessagesAfter(ctx.db, userId, cursor, 2000);
      if (batch.length === 0) {
        return {
          ok: true,
          text: `All caught up — every message up to ${new Date(cursor).toISOString()} is recorded.`,
          data: { done: true, cursorMs: cursor },
        };
      }
      const firstDay = localDay(batch[0]!.created_at, LOCAL_TZ);
      const dayMsgs = batch.filter((m) => localDay(m.created_at, LOCAL_TZ) === firstDay);
      // If the 2000-row batch was ALL the same day and there may be
      // more of that day beyond it, pull the rest of that day too so we
      // never split a day across runs.
      if (dayMsgs.length === batch.length && batch.length === 2000) {
        let more = listMessagesAfter(ctx.db, userId, batch[batch.length - 1]!.created_at, 4000);
        more = more.filter((m) => localDay(m.created_at, LOCAL_TZ) === firstDay);
        dayMsgs.push(...more);
      }
      const dayStartMs = dayMsgs[0]!.created_at;
      const dayEndMs = dayMsgs[dayMsgs.length - 1]!.created_at;

      const timeOf = (ms: number) =>
        new Intl.DateTimeFormat("en-CA", {
          timeZone: LOCAL_TZ, hour: "2-digit", minute: "2-digit", hour12: false,
        }).format(new Date(ms));
      let transcript = dayMsgs
        .map((m) => `[${timeOf(m.created_at)}] ${messageToText(m.role, m.content, m.turn_number)}`)
        .join("\n\n");
      let truncatedNote = "";
      if (transcript.length > DAY_MAX_CHARS) {
        transcript = transcript.slice(0, DAY_MAX_CHARS) + "\n\n…[day transcript truncated]";
        truncatedNote = " (transcript truncated — very busy day)";
      }

      // Tasks created within this day.
      const tasks = tasksInRange(ctx.db, userId, dayStartMs, dayEndMs);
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
              const wt = wmsgs.map((m) => messageToText(m.role, m.content, m.turn_number)).join("\n");
              lines.push(`- worker transcript:\n${wt.slice(0, 6000)}`);
            }
          }
          return lines.join("\n");
        });
        tasksSection = `\n## Tasks created on ${firstDay} (${tasks.length})\n${blocks.join("\n\n")}`;
      }

      // Rough progress: cursor position within the message time span.
      const denom = span.max - span.min || 1;
      const progress = Math.max(0, Math.min(1, (dayEndMs - span.min) / denom));

      const parts = [
        `Day ${firstDay} (${LOCAL_TZ}) — ${dayMsgs.length} messages${truncatedNote}`,
        `Timeline progress ~${Math.round(progress * 100)}%.`,
        `\n## Transcript for ${firstDay} — each line prefixed with [HH:MM]\n${transcript || "(empty)"}`,
        tasksSection,
        `\n---\nRecord this day: write journal/daily/${firstDay} (wiki_journal_write level=daily period=${firstDay}) + any topic/entity/concept pages, [[wikilinked]]. Then call wiki_day_done({ throughMs: ${dayEndMs} }).`,
      ].filter(Boolean);

      return {
        ok: true,
        text: parts.join("\n"),
        data: { done: false, day: firstDay, throughMs: dayEndMs, messageCount: dayMsgs.length, progress },
      };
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

function buildDayDoneTool(): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_day_done",
      description:
        "Advance the wiki progress cursor past a day you've finished recording. Pass throughMs from the wiki_next_day result. After this, wiki_next_day returns the following day.",
      parameters: Type.Object({
        throughMs: Type.Number({ description: "The throughMs value from wiki_next_day (last message time of the day just recorded)." }),
      }),
    },
    execute: (raw, tctx: AgentToolContext): ToolResult => {
      const p = raw as { throughMs?: number };
      const ms = typeof p.throughMs === "number" ? p.throughMs : 0;
      if (!ms) return { ok: false, text: "throughMs is required (use the value from wiki_next_day)." };
      setCursor(tctx.userHomeDir, ms);
      return { ok: true, text: `Cursor advanced to ${new Date(ms).toISOString()}. Call wiki_next_day for the next day.` };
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

function periodLabel(level: JournalLevel, period: string): string {
  if (level === "weekly") {
    const r = isoWeekRange(period);
    if (r) return `${period} (${r.start} ~ ${r.end})`;
  }
  return period;
}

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

function buildJournalWriteTool(db: TenantDbHandle, cfg?: EmbeddingConfig): AgentTool {
  return {
    available: isWikiWorker,
    schema: {
      name: "wiki_journal_write",
      description:
        "Create or overwrite a time-journal entry. Levels: daily (period YYYY-MM-DD), weekly (YYYY-Www, ISO week), monthly (YYYY-MM), yearly (YYYY). Fill `daily` as you process each day's sessions — note what was done that day and cross-link the topics/projects/concepts it touched with [[wikilinks]] (a day can span several topics; a topic can span several days). Recompute `weekly` by reading that week's dailies, `monthly` from its weeks, `yearly` from its months (roll-ups summarise, don't repeat detail; link down to the child entries). Writing is idempotent — safe to rewrite.",
      parameters: Type.Object({
        level: Type.String({ description: "daily | weekly | monthly | yearly" }),
        period: Type.String({
          description: "Period key: daily=YYYY-MM-DD, weekly=YYYY-Www, monthly=YYYY-MM, yearly=YYYY.",
        }),
        title: Type.Optional(Type.String({ description: "Optional title; defaults to a labelled period." })),
        body: Type.String({ description: "Markdown body. Use [[wikilinks]] to topics/entities/concepts and child journal entries." }),
        links: Type.Optional(
          Type.Array(Type.String(), { description: "Related page paths, e.g. [\"topics/board-plugin\"]." }),
        ),
      }),
    },
    execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
      const p = raw as { level?: string; period?: string; title?: string; body?: string; links?: string[] };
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
      const title = ownTitle
        ? ownTitle.startsWith(label)
          ? ownTitle
          : `${label} · ${ownTitle}`
        : `${level[0]!.toUpperCase()}${level.slice(1)} · ${label}`;
      const links = Array.isArray(p.links) ? p.links.filter((l) => typeof l === "string") : undefined;
      const content = renderPage(
        {
          pageType: "journal",
          level,
          period,
          periodLabel: label,
          title,
          updatedAt: new Date().toISOString(),
          status: "active",
          links,
        },
        `${body}\n`,
      );
      try {
        writePage(file, content);
      } catch (err) {
        return { ok: false, text: `write failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (embeddingEnabled(cfg)) {
        const emb = await indexPage(
          new WikiIndex(db, ctx.userId),
          cfg,
          `${section}/${period}`,
          `${title}\n\n${body}`,
        );
        if (!emb.ok) {
          ctx.log.warn(
            `[wiki/embed] journal_write ${section}/${period} FAILED: ${emb.reason}`,
          );
          return {
            ok: true,
            text: `wrote ${section}/${period} — ⚠️ semantic index NOT updated (embedding failed: ${emb.reason}). The page is saved but won't be semantically searchable until the embedding model is reachable.`,
          };
        }
        ctx.log.info(`[wiki/embed] journal_write ${section}/${period} → indexed`);
      } else {
        ctx.log.warn(
          `[wiki/embed] journal_write ${section}/${period} SKIPPED — no embedding config in this context`,
        );
      }
      return { ok: true, text: `wrote ${section}/${period}` };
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
  type KbFileEntry,
} from "./knowledge-base.js";

const log = {
  info: (msg: string, ...a: unknown[]) => console.log('[wiki/server]', msg, ...a),
  warn: (msg: string, ...a: unknown[]) => console.warn('[wiki/server]', msg, ...a),
  error: (msg: string, ...a: unknown[]) => console.error('[wiki/server]', msg, ...a),
  debug: (msg: string, ...a: unknown[]) => { if (process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace') console.log('[wiki/server] [debug]', msg, ...a); },
};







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
      };

      const wikiPath = writeKnowledgePage(toolCtx.userHomeDir, {
        title: p.title,
        content: p.content,
        sourcePath: p.sourcePath,
        sourceRelPath: p.sourceRelPath,
        chunkIndex: p.chunkIndex,
        totalChunks: p.totalChunks,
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
    const isAuditing = running.has(rk + ":audit");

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
      auditing: isAuditing,
      auditLog: isAuditing ? (auditLogs.get(rk) ?? []) : [],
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
  const record: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId);
    if (running.has(key) || running.has(key + ":audit")) {
      return void res.json({ started: false, reason: "a wiki update is already running" });
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) {
      return void res.status(503).json({ error: "host.agentLoop unavailable" });
    }
    const parentSessionId =
      typeof (req.body as { sessionId?: unknown })?.sessionId === "string"
        ? (req.body as { sessionId: string }).sessionId
        : null;

    running.add(key);
    const ac = new AbortController();
    wikiRunAborts.set(key, ac);
    void (async () => {
      let summary = "";
      let status: string = "error";
      try {
        const result = await runner.run({
          userId,
          initialUserMessage: recordWikiPrompt(
            (ctx.tenantConfig as { outputLanguage?: string })?.outputLanguage,
          ),
          workerRole: WIKI_WORKER_ROLE,
          workerSlug: WIKI_WORKER_ROLE,
          sessionTitle: "Wiki update",
          toolsAllow: WIKI_WORKER_TOOLS,
          parentSessionId,
          timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 120 * 60_000 },
          signal: ac.signal,
        });
        summary = result.summary;
        status = result.status;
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

    res.json({ started: true });
  };

  // Three-phase audit: read all primary pages, compare synthesis pages,
  // rewrite/delete/create synthesis with full cross-links. Uses the same
  // run lock as record so they don't race.
  const audit: PluginRouteHandler = (req: Request, res: Response) => {
    const userId = userIdFromReq(req);
    if (!userId) return void res.status(401).json({ error: "no user context" });
    const key = runKey(ctx.tenantId, userId);
    const auditKey = key + ":audit";
    if (running.has(key) || running.has(auditKey)) {
      return void res.json({ started: false, reason: "a wiki update is already running" });
    }
    const runner = ctx.capabilities.get<AgentLoopRunner>("host.agentLoop");
    if (!runner) {
      return void res.status(503).json({ error: "host.agentLoop unavailable" });
    }
    const parentSessionId =
      typeof (req.body as { sessionId?: unknown })?.sessionId === "string"
        ? (req.body as { sessionId: string }).sessionId
        : null;

    auditLogs.delete(key); // clear previous audit log
    pushAuditLog(key, "🔍 Audit started — Phase 1: reading primary pages…");
    running.add(auditKey);
    const ac = new AbortController();
    wikiRunAborts.set(auditKey, ac);
    void (async () => {
      let summary = "";
      let status: string = "error";
      try {
        const result = await runner.run({
          userId,
          initialUserMessage: auditWikiPrompt(
            (ctx.tenantConfig as { outputLanguage?: string })?.outputLanguage,
          ),
          workerRole: WIKI_WORKER_ROLE,
          workerSlug: WIKI_WORKER_ROLE,
          sessionTitle: "Wiki audit",
          toolsAllow: AUDIT_WORKER_TOOLS,
          parentSessionId,
          timeouts: { firstResponseMs: 0, idleMs: 0, maxRunMs: 180 * 60_000 },
          signal: ac.signal,
        });
        summary = result.summary;
        status = result.status;
      } catch (err) {
        summary = err instanceof Error ? err.message : String(err);
        status = "error";
      } finally {
        running.delete(auditKey);
        wikiRunAborts.delete(auditKey);
      }
      if (parentSessionId) {
        try {
          const inbox = ctx.capabilities.get<SessionInboxCapability>("host.sessionInbox");
          await inbox?.enqueue(parentSessionId, {
            kind: "system_note",
            text:
              status === "done"
                ? `🔍 Wiki audit complete. ${summary}`
                : `🔍 Wiki audit finished (${status}). ${summary}`,
          });
        } catch {
          /* inbox is best-effort */
        }
      }
    })();

    res.json({ started: true });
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
    for (const suffix of ["", ":audit", ":kb"]) {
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

  return { list, read, search, "semantic-search": semanticSearchRoute, status, record, audit, reset, graph, reindex, "embedding-status": embeddingStatus, coverage, "fill-gaps": fillGaps, kbStatus, kbScan, kbScanAbort };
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
    return {
      tools: {
        WikiNextDayTool: buildNextDayTool(ctx),
        WikiDayDoneTool: buildDayDoneTool(),
        WikiListSourcesTool: buildListSourcesTool(),
        WikiListPagesTool: buildListPagesTool(),
        WikiReadTool: buildReadTool(),
        WikiSearchTool: buildSearchTool(ctx.db, cfg),
        WikiWritePageTool: buildWritePageTool(ctx.db, cfg),
        WikiDeletePageTool: buildDeletePageTool(ctx.db, cfg),
        WikiJournalWriteTool: buildJournalWriteTool(ctx.db, cfg),
        WikiMigrateJournalTitlesTool: buildMigrateJournalTitlesTool(),
        WikiResetTool: buildResetTool(),
        WikiKbStatusTool: buildKbStatusTool(),
        WikiKbScanTool: buildKbScanTool(ctx),
        WikiKbReadFileTool: buildKbReadFileTool(),
        WikiKbSaveKnowledgeTool: buildKbSaveKnowledgeTool(ctx.db, cfg),
        WikiKbMarkDoneTool: buildKbMarkDoneTool(),
      },
      routes: buildRoutes(ctx, cfg),
      capabilityProviders: { "wiki.ingest": buildIngestCapability(ctx) },
    };
  },
  async deactivate() {
    /* nothing to tear down */
  },
};

export const activate = plugin.activate.bind(plugin);
export const deactivate = plugin.deactivate?.bind(plugin);
export default plugin;
