// Wiki plugin — side panel.
//
// Browse the user's LLM Wiki: a searchable list of pages grouped by
// section (sources / entities / concepts / topics) with a Markdown
// reader for the selected page. Data comes from the plugin routes
// GET /api/p/wiki/{list,read,search}. Refreshes on workspace changes.

import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react";
import { Notebook, Search, RefreshCw, FileText, Trash2, List, Share2, Boxes, ChevronLeft, ChevronDown, ChevronRight, Sparkles, Clock, Calendar, Lightbulb, Loader2, Square, Plus, User, CheckCircle2, AlertTriangle, Sliders, Zap, Check } from "lucide-react";

// react-force-graph-2d pulls in the whole d3-force / canvas stack, so
// load it lazily — it only ships in a separate chunk fetched when the
// user actually opens the graph view.
const ForceGraph2D = lazy(() => import("react-force-graph-2d"));
// React Flow for the ontology schema graph: nodes are real DOM, so card
// text can never overlap the way canvas-drawn boxes did, and dagre gives
// a deterministic layered layout instead of a physics simulation that
// keeps drifting.
const SchemaFlow = lazy(() => import("./SchemaFlow"));
// Level/hierarchy view for the ontology's subClassOf forest. Same lazy
// treatment: it pulls d3-hierarchy in and only matters on that tab.
const Tree = lazy(
  () => import("react-d3-tree") as unknown as Promise<{ default: React.ComponentType<any> }>,
);
import type {
  PanelProps,
  PluginClientExports,
  ComposerActionProps,
} from "@tianshu-ai/plugin-sdk/client";
import { useUiPrimitives, subscribeToWsEvent, useChatNav, usePluginT, useDateLocale, useTheme } from "@tianshu-ai/plugin-sdk/client";

const API_BASE = "/api/p/wiki";

/** Maps a wiki section id to its short translation key. Rendered
 *  labels resolve through `t(SECTION_LABEL_KEY[section])`; the
 *  English SECTION_LABEL below stays as a fallback for unknown ids. */
const SECTION_LABEL_KEY: Record<string, string> = {
  knowledge: "section.knowledge",
  sources: "section.sources",
  pages: "section.pages",
  "journal/daily": "section.daily",
  "journal/weekly": "section.weekly",
  "journal/monthly": "section.monthly",
  "journal/yearly": "section.yearly",
};

interface WikiPage {
  section: string;
  slug: string;
  title: string;
  updatedAt?: string;
  status?: string;
  path: string;
  /** Ontology class, used to split the `pages` section into kinds. */
  type?: string;
}

// Must match what the server actually returns (vault.ts SECTIONS). It
// listed topics/entities/concepts, which no longer exist as directories —
// so the browse list grouped pages under keys this array never named and
// dropped them from the render. `pages/` was missing entirely.
const SECTION_ORDER = [
  "knowledge",
  "sources",
  "pages",
  "journal/daily",
  "journal/weekly",
  "journal/monthly",
  "journal/yearly",
];
const SECTION_LABEL: Record<string, string> = {
  knowledge: "Knowledge",
  sources: "Sources",
  pages: "Pages",
  "journal/daily": "Daily",
  "journal/weekly": "Weekly",
  "journal/monthly": "Monthly",
  "journal/yearly": "Yearly",
};
/** Sections with many entries show this many initially; click "Show more" to expand. */
const SECTION_PREVIEW_COUNT = 5;
/** Format a Date in the local timezone as YYYY-MM-DD. */
function toLocalYMD(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
/** Journal sections that grow unbounded — default collapsed when > PREVIEW. */
const JOURNAL_SECTIONS = new Set(["journal/daily", "journal/weekly", "journal/monthly", "journal/yearly"]);

const SECTION_EMOJI: Record<string, string> = {
  knowledge: "📖",
  "journal/daily": "📅",
  "journal/weekly": "📆",
  "journal/monthly": "🗓️",
  "journal/yearly": "🗓️",
  topics: "📰",
  entities: "👤",
  concepts: "💡",
  sources: "📚",
};

/** Format an ISO date string as a short relative/absolute label. */
/**
 * Title as shown in the list.
 *
 * Journal pages are identified by the day they record. Older pages were
 * titled from whatever the worker supplied, so some read "TAM 连线留白"
 * with no date while the file itself is `2026-11-14.md`. Rather than
 * migrate every page, derive the display title from the slug when the
 * stored title does not already lead with its period — the filename is
 * the source of truth and is always present.
 */
function displayTitle(p: { section: string; slug: string; title: string }): string {
  if (!p.section.startsWith("journal/")) return p.title;
  const m = /^(\d{4}-\d{2}-\d{2})$/.exec(p.slug);
  if (!m) return p.title;
  const period = m[1]!;
  const title = (p.title ?? "").trim();
  if (!title) return period;
  return title.startsWith(period) || title.includes(period) ? title : `${period} · ${title}`;
}

function formatRelativeDate(iso: string, locale?: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 7) return `${diffD}d ago`;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function WikiPanel(_props: PanelProps) {
  const { MarkdownBlock, Modal } = useUiPrimitives();
  const t = usePluginT("wiki");
  const dateLoc = useDateLocale();
  const [tab, setTab] = useState<"browse" | "indexing" | "ontology" | "rolling">("browse");
  const prevTabRef = useRef<"browse" | "indexing" | "ontology" | "rolling">("browse");
  const [sourceFilter, setSourceFilter] = useState<"all" | "kb" | "session">("all");
  const [pages, setPages] = useState<WikiPage[]>([]);
  // Distinguishes a manual refresh (spinner in the button) from the
  // background refetch that fires on every wiki WS event — the latter
  // must stay invisible or the list flickers during indexing.
  const [refreshing, setRefreshing] = useState(false);
  // Date range for session view
  type RangePreset = "7d" | "1m" | "3m" | "all" | "custom";
  const [rangePreset, setRangePreset] = useState<RangePreset>("1m");
  const [customFrom, setCustomFrom] = useState<string>("");
  const [customTo, setCustomTo] = useState<string>("");

  // Compute effective date range [from, to] as YYYY-MM-DD strings
  const dateRange = useMemo(() => {
    const now = new Date();
    const to = toLocalYMD(now);
    if (rangePreset === "custom" && customFrom) {
      return { from: customFrom, to: customTo || to };
    }
    if (rangePreset === "all") return { from: "2000-01-01", to };
    const daysMap: Record<string, number> = { "7d": 7, "1m": 30, "3m": 90 };
    const days = daysMap[rangePreset] ?? 30;
    const from = new Date(now.getTime() - days * 86400000);
    return { from: toLocalYMD(from), to };
  }, [rangePreset, customFrom, customTo]);
  const [selected, setSelected] = useState<string | null>(null);
  const [markdown, setMarkdown] = useState<string>("");
  const [pageTitle, setPageTitle] = useState<string>("");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [view, setView] = useState<"list" | "graph">("list");
  const [reindexing, setReindexing] = useState(false);
  const [reindexMsg, setReindexMsg] = useState<string | null>(null);
  // Section collapse/expand state; journal sections default collapsed
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  // Per-section "show more" limit (starts at SECTION_PREVIEW_COUNT)
  const [sectionLimits, setSectionLimits] = useState<Record<string, number>>({});
  // Semantic search
  const [searchMode, setSearchMode] = useState<"filter" | "semantic">("filter");
  const [searchResults, setSearchResults] = useState<Array<{ path: string; title: string; score?: number }> | null>(null);
  const [searching, setSearching] = useState(false);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Declared before rebuildIndex so the closure can reference it
  const fetchListRef = useRef<() => void>(() => {});

  const rebuildIndex = useCallback(() => {
    setReindexing(true);
    setReindexMsg(null);
    fetch(`${API_BASE}/reindex`, { method: "POST", credentials: "include" })
      .then(async (r) => {
        const body = (await r.json().catch(() => ({}))) as {
          ok?: boolean;
          indexed?: number;
          total?: number;
          note?: string;
          error?: string;
        };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        setReindexMsg(
          body.note
            ? body.note
            : t("reindex.done", { indexed: body.indexed ?? 0, total: body.total ?? 0 }),
        );
      })
      .catch((e: unknown) =>
        setReindexMsg(
          t("reindex.failed", { error: e instanceof Error ? e.message : String(e) }),
        ),
      )
      .finally(() => {
        setReindexing(false);
        setTimeout(() => setReindexMsg(null), 6000);
        // Refresh the page list so newly indexed docs appear immediately
        fetchListRef.current();
      });
  }, [t]);

  const runSemanticSearch = useCallback((q: string) => {
    if (!q.trim()) { setSearchResults(null); return; }
    setSearching(true);
    fetch(`${API_BASE}/semantic-search?q=${encodeURIComponent(q)}&limit=10`, { credentials: "include" })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then((res: { hits: Array<{ path: string; title: string; score?: number }>; mode?: string }) => {
        setSearchResults(res.hits ?? []);
      })
      .catch(() => setSearchResults([]))
      .finally(() => setSearching(false));
  }, []);

  const fetchList = useCallback((opts?: { manual?: boolean }) => {
    if (opts?.manual) setRefreshing(true);
    fetch(`${API_BASE}/list`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((res: { pages: WikiPage[] }) => setPages(res.pages ?? []))
      .catch(() => setPages([]))
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
  }, []);
  fetchListRef.current = fetchList;

  useEffect(() => {
    fetchList();
    return subscribeToWsEvent<{ type: string; event?: string }>("plugin_event", (ev) => {
      if (ev.event && /wiki|workspace/i.test(ev.event)) fetchList();
    });
  }, [fetchList]);

  const openPage = useCallback((p: string) => {
    prevTabRef.current = tab;
    setTab("browse");
    setView("list");
    setSelected(p);
    // Last segment is the slug; everything before is the section, so a
    // journal path "journal/daily/2026-07-18" resolves to
    // section="journal/daily", slug="2026-07-18" (not section="journal").
    const parts = p.split("/");
    const slug = parts[parts.length - 1] ?? "";
    const section = parts.slice(0, -1).join("/");
    fetch(
      `${API_BASE}/read?section=${encodeURIComponent(section)}&slug=${encodeURIComponent(slug)}`,
      { credentials: "include" },
    )
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((res: { markdown: string }) => {
        const raw = res.markdown ?? "";
        setPageTitle(frontmatterTitle(raw));
        setMarkdown(stripFrontmatter(raw));
      })
      .catch(() => setMarkdown(t("page.loadFailed")));
  }, [tab, t]);

  /** Extract a comparable YYYY-MM-DD date string from a page (slug or updatedAt). */
  const pageDate = useCallback((p: WikiPage): string | null => {
    // Daily: "2026-08-29" → exact
    const dm = p.slug.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dm) return dm[1]!;
    // Weekly: "2026-W35" → approximate to Monday of that ISO week
    const wm = p.slug.match(/^(\d{4})-W(\d+)/);
    if (wm) {
      const jan4 = new Date(Number(wm[1]), 0, 4);
      const d = new Date(jan4.getTime() + (Number(wm[2]) - 1) * 7 * 86400000);
      return toLocalYMD(d);
    }
    // Monthly: "2026-08" → first of month
    const mm = p.slug.match(/^(\d{4}-\d{2})$/);
    if (mm) return `${mm[1]}-01`;
    // Yearly: "2026" → Jan 1
    const ym = p.slug.match(/^(\d{4})$/);
    if (ym) return `${ym[1]}-01-01`;
    // Non-journal pages have no content date. Returning updatedAt here
    // made the list show a date next to concept/entity/topic pages that
    // reads like "this is what the page is about" when it only means
    // "this file was rewritten then" — and every audit rewrites them, so
    // the value kept shifting. Callers render the date only when the
    // page actually has one.
    return null;
  }, []);

  const grouped = useMemo(() => {
    const q = searchMode === "filter" ? filter.trim().toLowerCase() : "";
    let shown = q
      ? pages.filter(
          (p) =>
            p.title.toLowerCase().includes(q) ||
            displayTitle(p).toLowerCase().includes(q) ||
            p.path.toLowerCase().includes(q),
        )
      : pages;
    // Apply source filter
    if (sourceFilter === "kb") {
      shown = shown.filter((p) => p.section === "knowledge");
    } else if (sourceFilter === "session") {
      shown = shown.filter((p) => {
        if (p.section === "knowledge") return false;
        const d = pageDate(p);
        if (!d) return true; // can't determine date, show anyway
        return d >= dateRange.from && d <= dateRange.to;
      });
    }
    const by: Record<string, WikiPage[]> = {};
    for (const p of shown) (by[p.section] ??= []).push(p);
    for (const k of Object.keys(by)) by[k]!.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    return by;
  }, [pages, filter, sourceFilter, searchMode, dateRange, pageDate]);

  /**
   * The `pages` section split by ontology class.
   *
   * Section alone stopped being useful once every synthesis page moved
   * into pages/: forty-nine entries in one flat list, ordered by date,
   * with no way to see that sixteen of them are technologies and five are
   * projects. Grouping by class restores the axis a reader actually
   * navigates by, and the counts answer "what is in here" at a glance.
   */
  const pagesByType = useMemo(() => {
    const list = grouped["pages"] ?? [];
    const by = new Map<string, WikiPage[]>();
    for (const p of list) {
      const key = p.type ?? "";
      by.set(key, [...(by.get(key) ?? []), p]);
    }
    // Largest group first; untyped last, because "no class yet" is a
    // to-do rather than a category someone navigates to.
    return [...by.entries()].sort((a, b) => {
      if (a[0] === "") return 1;
      if (b[0] === "") return -1;
      return b[1].length - a[1].length || a[0].localeCompare(b[0]);
    });
  }, [grouped]);

  // Recently updated pages (top 5, across all sections)
  const recentPages = useMemo(() => {
    if (filter.trim() || searchMode === "semantic") return []; // hide when searching
    return [...pages]
      .filter((p) => p.updatedAt)
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
      .slice(0, 5);
  }, [pages, filter, searchMode]);

  return (
    <div className="flex h-full flex-col overflow-hidden text-fg-default">
      {/* Tab bar */}
      <div className="flex flex-shrink-0 border-b border-border-subtle">
        <button
          onClick={() => setTab("browse")}
          className={"flex-1 px-3 py-1.5 text-xs font-medium transition-colors " + (tab === "browse" ? "text-brand-400 border-b-2 border-brand-400" : "text-fg-muted hover:text-fg-default")}
        >
          {t("tab.browse")}
        </button>
        <button
          onClick={() => setTab("indexing")}
          className={"flex-1 px-3 py-1.5 text-xs font-medium transition-colors " + (tab === "indexing" ? "text-brand-400 border-b-2 border-brand-400" : "text-fg-muted hover:text-fg-default")}
        >
          {t("tab.indexing") || "Indexing"}
        </button>
        <button
          onClick={() => setTab("ontology")}
          className={"flex-1 px-3 py-1.5 text-xs font-medium transition-colors " + (tab === "ontology" ? "text-brand-400 border-b-2 border-brand-400" : "text-fg-muted hover:text-fg-default")}
        >
          {t("tab.ontology") || "Ontology"}
        </button>
        <button
          onClick={() => setTab("rolling")}
          className={"flex-1 px-3 py-1.5 text-xs font-medium transition-colors " + (tab === "rolling" ? "text-brand-400 border-b-2 border-brand-400" : "text-fg-muted hover:text-fg-default")}
        >
          {t("tab.rolling") || "自动记忆"}
        </button>
      </div>

      {tab === "ontology" ? (
        <div className="flex-1 overflow-y-auto">
          <OntologyTab />
        </div>
      ) : tab === "indexing" ? (
        <div className="flex-1 overflow-y-auto">
          <IndexingTab onIndexed={fetchList} />
        </div>
      ) : tab === "rolling" ? (
        <div className="flex-1 overflow-y-auto">
          <RollingMemoryTab onConsolidated={fetchList} onOpenPage={openPage} />
        </div>
      ) : (<>
      {/* Search bar — full width, clean */}
      <div className="flex flex-shrink-0 items-center gap-2 border-b border-border-subtle px-3 py-1.5">
        <div className="relative flex-1">
          {searchMode === "semantic" ? (
            <Sparkles size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-brand-400" />
          ) : (
            <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint" />
          )}
          <input
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              if (searchMode === "semantic") {
                // Debounce semantic search
                if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
                const q = e.target.value;
                if (!q.trim()) { setSearchResults(null); return; }
                searchTimerRef.current = setTimeout(() => runSemanticSearch(q), 400);
              } else {
                setSearchResults(null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && searchMode === "semantic" && filter.trim()) {
                if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
                runSemanticSearch(filter);
              }
            }}
            placeholder={searchMode === "semantic" ? (t("panel.semanticPlaceholder") || "Semantic search…") : t("panel.filterPlaceholder")}
            className="w-full rounded-md bg-bg-raised pl-7 pr-2 py-1.5 text-xs text-fg-muted placeholder:text-fg-fainter focus:outline-none focus:ring-1 focus:ring-brand-400/40"
          />
        </div>
        <button
          onClick={() => {
            const next = searchMode === "filter" ? "semantic" : "filter";
            setSearchMode(next);
            setSearchResults(null);
            if (next === "semantic" && filter.trim()) runSemanticSearch(filter);
          }}
          title={searchMode === "semantic" ? (t("panel.switchToFilter") || "Switch to filter") : (t("panel.switchToSemantic") || "Switch to semantic search")}
          className={
            "rounded-md p-1.5 transition-colors " +
            (searchMode === "semantic"
              ? "text-brand-400 bg-brand-500/10"
              : "text-fg-faint hover:text-fg-default hover:bg-bg-hover")
          }
        >
          <Sparkles size={14} />
        </button>
        <button
          onClick={() => setView(view === "graph" ? "list" : "graph")}
          title={view === "graph" ? t("panel.listView") : t("panel.graphView")}
          className={
            "rounded-md p-1.5 transition-colors " +
            (view === "graph"
              ? "text-brand-400 bg-brand-500/10"
              : "text-fg-faint hover:text-fg-default hover:bg-bg-hover")
          }
        >
          {view === "graph" ? <List size={14} /> : <Share2 size={14} />}
        </button>

      </div>
      {/* Source filter + stats */}
      <div className="flex flex-shrink-0 items-center gap-1 border-b border-border-subtle px-3 py-1">
        {(["all", "kb", "session"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setSourceFilter(f)}
            className={"rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors " + (sourceFilter === f ? "bg-brand-500/15 text-brand-400" : "text-fg-muted hover:bg-bg-hover")}
          >
            {f === "all" ? t("filter.all") : f === "kb" ? t("filter.kb") : t("filter.session")}
          </button>
        ))}
        <span className="ml-auto text-xs text-fg-fainter">
          {pages.length} {pages.length === 1 ? "page" : "pages"}
        </span>
        <button
          onClick={() => fetchList({ manual: true })}
          disabled={refreshing}
          title={t("panel.refreshTitle")}
          className="ml-1 rounded p-1 text-fg-fainter transition-colors hover:bg-bg-hover hover:text-fg-default disabled:opacity-50"
        >
          <RefreshCw size={11} className={refreshing ? "animate-spin" : ""} />
        </button>
        <button
          onClick={() => setConfirmReset(true)}
          title={t("panel.resetTitle")}
          className="ml-1 rounded p-1 text-fg-fainter hover:text-danger hover:bg-bg-hover transition-colors"
        >
          <Trash2 size={11} />
        </button>
      </div>
      {/* Date range selector (session view only) */}
      {sourceFilter === "session" && (
        <div className="flex flex-shrink-0 flex-col gap-1.5 border-b border-border-subtle px-3 py-2">
          {/* Preset buttons */}
          <div className="flex items-center gap-1">
            <Calendar size={12} className="shrink-0 text-fg-fainter" />
            {(["7d", "1m", "3m", "all"] as const).map((p) => (
              <button
                key={p}
                onClick={() => setRangePreset(p)}
                className={"rounded-full px-2 py-0.5 text-xs font-medium transition-colors " +
                  (rangePreset === p
                    ? "bg-brand-500/15 text-brand-400"
                    : "text-fg-muted hover:bg-bg-hover")}
              >
                {t(`filter.period.${p}`)}
              </button>
            ))}
            <button
              onClick={() => {
                setRangePreset("custom");
                if (!customFrom) {
                  const d = new Date();
                  d.setDate(d.getDate() - 30);
                  setCustomFrom(toLocalYMD(d));
                  setCustomTo(toLocalYMD(new Date()));
                }
              }}
              className={"rounded-full px-2 py-0.5 text-xs font-medium transition-colors " +
                (rangePreset === "custom"
                  ? "bg-brand-500/15 text-brand-400"
                  : "text-fg-muted hover:bg-bg-hover")}
            >
              {t("filter.period.custom") || "Custom"}
            </button>
          </div>
          {/* Custom date inputs */}
          {rangePreset === "custom" && (
            <div className="flex items-center gap-1.5">
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="flex-1 rounded-md bg-bg-raised px-2 py-1 text-xs text-fg-muted focus:outline-none focus:ring-1 focus:ring-brand-400/40"
              />
              <span className="text-xs text-fg-fainter">–</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="flex-1 rounded-md bg-bg-raised px-2 py-1 text-xs text-fg-muted focus:outline-none focus:ring-1 focus:ring-brand-400/40"
              />
            </div>
          )}
          {/* Range summary */}
          <div className="text-xs text-fg-fainter">
            {rangePreset === "all" ? t("filter.period.all") : `${dateRange.from} – ${dateRange.to}`}
          </div>
        </div>
      )}
      {reindexMsg && (
        <div className="flex-shrink-0 border-b border-border-subtle bg-bg-raised px-3 py-1 text-xs text-fg-muted">
          {reindexMsg}
        </div>
      )}

      <Modal
        isOpen={confirmReset}
        onClose={() => !resetting && setConfirmReset(false)}
        title={t("reset.title")}
        size="sm"
        allowMaximize={false}
      >
        <div className="px-4 py-3 text-[13px] text-fg-muted">
          <p>
            {t("reset.body1a")}<strong>{t("reset.body1b")}</strong>{t("reset.body1c")}
          </p>
          <p className="mt-2">
            {t("reset.body2a")}
            <strong className="text-danger">{t("reset.body2b")}</strong>
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              onClick={() => setConfirmReset(false)}
              disabled={resetting}
              className="rounded-md px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover transition-colors"
            >
              {t("reset.cancel")}
            </button>
            <button
              onClick={() => {
                setResetting(true);
                fetch(`${API_BASE}/reset`, { method: "POST", credentials: "include" })
                  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
                  .then(() => {
                    setSelected(null);
                    setMarkdown("");
                    setPageTitle("");
                    setConfirmReset(false);
                    fetchList();
                  })
                  .catch(() =>
                    setMarkdown(t("reset.failed")),
                  )
                  .finally(() => setResetting(false));
              }}
              disabled={resetting}
              className="rounded-md bg-danger/90 px-3 py-1.5 text-xs font-medium text-white hover:bg-danger transition-colors disabled:opacity-60"
            >
              {resetting ? t("reset.resetting") : t("reset.wipeRebuild")}
            </button>
          </div>
        </div>
      </Modal>

      {view === "graph" ? (
        <WikiGraphView
          onOpen={openPage}
          selected={selected}
          reloadKey={pages.length}
        />
      ) : selected ? (
        /* ─── Reader (full-width, with back nav) ─── */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Back bar */}
          <div className="flex flex-shrink-0 items-center gap-2 border-b border-border-subtle px-2 py-1.5">
            <button
              onClick={() => {
                setSelected(null);
                setMarkdown("");
                setPageTitle("");
                if (prevTabRef.current && prevTabRef.current !== "browse") {
                  setTab(prevTabRef.current);
                }
              }}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default transition-colors"
            >
              <ChevronLeft size={14} />
              <span>{prevTabRef.current === "rolling" ? (t("rolling.backToRolling") || "返回自动记忆") : (t("reader.backToList") || "Back")}</span>
            </button>
            {pageTitle && (
              <span className="truncate text-xs font-medium text-fg-default">{pageTitle}</span>
            )}
          </div>
          {/* Content */}
          <div
            className="min-h-0 flex-1 overflow-y-auto px-4 py-3"
            onClick={(e) => {
              const a = (e.target as HTMLElement).closest("a");
              const href = a?.getAttribute("href") ?? "";
              if (href.startsWith("#wiki:")) {
                e.preventDefault();
                openPage(href.slice("#wiki:".length));
              }
            }}
          >
            <div className="prose prose-sm prose-invert max-w-none text-[13px] [&_a]:text-link [&_a]:no-underline hover:[&_a]:underline">
              {pageTitle && <h1 className="mb-3 text-lg font-semibold text-fg-default">{pageTitle}</h1>}
              <MarkdownBlock>{renderWikilinks(markdown)}</MarkdownBlock>
            </div>
          </div>
        </div>
      ) : (
        /* ─── Page list (full-width) ─── */
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {/* Semantic search results */}
          {searchMode === "semantic" && searchResults !== null && (
            <div className="mb-2">
              <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-fg-muted">
                <Sparkles size={12} className="text-brand-400" />
                <span>{searching ? "Searching…" : `${searchResults.length} result${searchResults.length !== 1 ? "s" : ""}`}</span>
              </div>
              {searchResults.map((h) => (
                <button
                  key={h.path}
                  onClick={() => openPage(h.path)}
                  className="group flex w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-bg-hover"
                >
                  <FileText size={14} className="shrink-0 text-fg-fainter group-hover:text-fg-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] leading-snug text-fg-muted group-hover:text-fg-default">
                      {h.title}
                    </div>
                    {h.score != null && (
                      <div className="text-xs text-fg-fainter">
                        relevance {Math.round(h.score * 100)}%
                      </div>
                    )}
                  </div>
                  <ChevronLeft size={12} className="shrink-0 rotate-180 text-fg-fainter opacity-0 group-hover:opacity-100 transition-opacity" />
                </button>
              ))}
              {searchResults.length === 0 && !searching && (
                <div className="px-3 py-4 text-center text-xs text-fg-fainter">{t("panel.noSearchResults")}</div>
              )}
            </div>
          )}
          {/* Recently updated (only when not searching) */}
          {recentPages.length > 0 && searchResults === null && sourceFilter === "all" && (
            <div className="mb-1">
              <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-fg-muted">
                <Clock size={12} />
                <span>{t("panel.recentlyUpdated")}</span>
              </div>
              {recentPages.map((p) => (
                <button
                  key={`recent-${p.path}`}
                  onClick={() => openPage(p.path)}
                  className="group flex w-full items-center gap-3 rounded-md px-3 py-1.5 text-left transition-colors hover:bg-bg-hover"
                >
                  <FileText size={14} className="shrink-0 text-fg-fainter group-hover:text-fg-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs leading-snug text-fg-muted group-hover:text-fg-default">{displayTitle(p)}</div>
                    <div className="text-xs text-fg-fainter">{p.updatedAt ? formatRelativeDate(p.updatedAt, dateLoc) : ""}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
          {/* Section groups (hide when showing semantic results) */}
          {(searchResults === null || searchMode === "filter") && SECTION_ORDER.filter((s) => (grouped[s]?.length ?? 0) > 0).map((s) => {
            const items = grouped[s]!;
            const isCollapsed = collapsedSections[s] ?? false;
            const limit = sectionLimits[s] ?? SECTION_PREVIEW_COUNT;
            const visibleItems = isCollapsed ? [] : items.slice(0, limit);
            const hiddenCount = isCollapsed ? items.length : Math.max(0, items.length - limit);
            // When the section is split by class, each group pages
            // independently; one shared limit truncated all of them to five
            // and the "show more" row never appeared because the overall
            // count had not exceeded the section limit yet.
            const isTyped = s === "pages" && pagesByType.length > 0;
            const typeLimit = (t: string): number =>
              sectionLimits[`${s}/${t}`] ?? SECTION_PREVIEW_COUNT;
            const typedHidden = isTyped
              ? pagesByType.reduce(
                  (n, [type, group]) =>
                    n + (isCollapsed ? 0 : Math.max(0, group.length - typeLimit(type))),
                  0,
                )
              : 0;
            const anyHidden = isTyped ? typedHidden > 0 : hiddenCount > 0;
            return (
            <div key={s} className="mb-1">
              <button
                onClick={() => setCollapsedSections((prev) => ({ ...prev, [s]: !isCollapsed }))}
                className="flex w-full items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-fg-muted hover:text-fg-default transition-colors"
              >
                <ChevronDown size={12} className={"shrink-0 transition-transform " + (isCollapsed ? "-rotate-90" : "")} />
                <span>{SECTION_EMOJI[s] ?? "\ud83d\udcc4"}</span>
                <span>
                  {SECTION_LABEL_KEY[s] ? t(SECTION_LABEL_KEY[s]) : SECTION_LABEL[s] ?? s}
                </span>
                <span className="ml-auto rounded-full bg-bg-raised px-1.5 py-0.5 text-xs font-normal text-fg-fainter">
                  {items.length}
                </span>
              </button>
              {(isTyped
                ? pagesByType.flatMap(([type, group]) => {
                    const shown = isCollapsed ? [] : group.slice(0, typeLimit(type));
                    const rest = isCollapsed ? 0 : Math.max(0, group.length - shown.length);
                    const rows = shown.map((p) => ({ p, groupHeader: type, rest: 0 }));
                    // The per-group counter lives on the last row of the
                    // group: one "show N more" at the bottom of the whole
                    // section is invisible when every group truncates at
                    // five, because the reader never scrolls past 49 rows.
                    if (rest > 0 && rows.length > 0) rows[rows.length - 1]!.rest = rest;
                    return rows;
                  })
                : visibleItems.map((p) => ({ p, groupHeader: null as string | null, rest: 0 }))
              ).map(({ p, groupHeader, rest }, idx, arr) => {
                // A header is emitted once, before the first page of each class.
                const prevHeader = idx > 0 ? arr[idx - 1]!.groupHeader : undefined;
                const showHeader = groupHeader !== null && groupHeader !== prevHeader;
                return (
                <div key={p.path}>
                  {showHeader && (
                    <div className="flex items-center gap-1.5 px-3 pt-2 pb-0.5 text-[11px] font-medium uppercase tracking-wide text-fg-fainter">
                      <span className="inline-block h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: p.type ? classColor(p.type) : "#6b7280" }} />
                      {p.type || t("section.untyped")}
                      <span className="ml-1 normal-case text-fg-fainter/70">
                        {pagesByType.find(([k]) => k === (p.type ?? ""))?.[1].length ?? 0}
                      </span>
                    </div>
                  )}
                <button
                  onClick={() => openPage(p.path)}
                  className="group flex w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-bg-hover"
                >
                  <FileText size={14} className="shrink-0 text-fg-fainter group-hover:text-fg-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 truncate text-[13px] leading-snug text-fg-muted group-hover:text-fg-default">
                      <span className="truncate">{displayTitle(p)}</span>
                      {p.status === "draft" && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
                          {t("rolling.draftTag") || "Draft"}
                        </span>
                      )}
                    </div>
                    {p.updatedAt && (
                      <div className="text-xs text-fg-fainter">
                        {formatRelativeDate(p.updatedAt, dateLoc)}
                      </div>
                    )}
                  </div>
                  <ChevronLeft size={12} className="shrink-0 rotate-180 text-fg-fainter opacity-0 group-hover:opacity-100 transition-opacity" />
                </button>
                {rest > 0 && groupHeader !== null && (
                  <button
                    onClick={() =>
                      setSectionLimits((prev) => ({
                        ...prev,
                        [`${s}/${groupHeader}`]: typeLimit(groupHeader) + 20,
                      }))
                    }
                    className="mb-1 ml-8 flex w-[calc(100%-2rem)] items-center justify-center gap-1 rounded-md px-3 py-1 text-[11px] text-fg-fainter hover:bg-bg-hover hover:text-fg-muted transition-colors"
                  >
                    <ChevronDown size={11} />
                    {t("list.showMore", { n: rest })}
                  </button>
                )}
                </div>
                );
              })}
              {!isCollapsed && anyHidden && (
                <button
                  onClick={() =>
                    setSectionLimits((prev) => {
                      const next = { ...prev };
                      if (isTyped) {
                        // Raise only the groups that still have hidden rows,
                        // so expanding one does not inflate the others.
                        for (const [type, group] of pagesByType) {
                          const cur = next[`${s}/${type}`] ?? SECTION_PREVIEW_COUNT;
                          if (group.length > cur) next[`${s}/${type}`] = cur + 20;
                        }
                      } else {
                        next[s] = limit + 20;
                      }
                      return next;
                    })
                  }
                  className="flex w-full items-center justify-center gap-1 rounded-md px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default transition-colors"
                >
                  {t("list.showMore", {
                    n: isTyped ? typedHidden : hiddenCount,
                  })}
                </button>
              )}
            </div>
            );
          })}
          {!loading && pages.length === 0 && (
            <div className="px-3 py-8 text-center text-xs text-fg-fainter">
              {t("list.empty")}
            </div>
          )}
        </div>
      )}

      </>)}
    </div>
  );
}

/** Rewrite [[section/slug]] and [[section/slug|label]] into markdown
 *  links with a #wiki: scheme the reader intercepts for in-panel
 *  navigation. Leaves normal markdown untouched. */
function renderWikilinks(md: string): string {
  return md.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_all, target: string, label?: string) => {
    const path = target.trim().replace(/^\//, "").replace(/\.md$/, "");
    const text = (label ?? path.split("/").pop() ?? path).trim();
    return `[${text}](#wiki:${path})`;
  });
}

/** Pull the `title:` out of leading YAML frontmatter (for the reader
 *  header, since we render the body without it). */
function frontmatterTitle(md: string): string {
  if (!md.startsWith("---")) return "";
  const end = md.indexOf("\n---", 3);
  if (end < 0) return "";
  const fm = md.slice(3, end);
  const m = fm.match(/^title:\s*(.+)$/m);
  return m ? m[1]!.trim().replace(/^"|"$/g, "") : "";
}

/** Drop leading YAML frontmatter for display (keep it in storage). */
function stripFrontmatter(md: string): string {
  if (md.startsWith("---")) {
    const end = md.indexOf("\n---", 3);
    if (end >= 0) {
      const after = md.indexOf("\n", end + 1);
      return after >= 0 ? md.slice(after + 1) : "";
    }
  }
  return md;
}

// ─── Knowledge Base tab ───────────────────────────────────────────

interface KbStatus {
  folders: { path: string; label?: string; fileCount: number }[];
  totalFiles: number;
  indexedFiles: number;
  pendingFiles: number;
  lastScanAt: number | null;
}

interface EmbeddingStatus {
  enabled: boolean;
  model: string | null;
  indexed: number;
  totalPages: number;
}

interface CoverageStatus {
  total: number;
  indexed: number;
  missing: string[];
  embeddingEnabled: boolean;
  model: string | null;
  vecAvailable: boolean;
}

interface OntologyClass {
  id: string;
  label?: string;
  comment?: string;
  subClassOf?: string[];
}
interface OntologyProperty {
  id: string;
  kind: "object" | "data";
  label?: string;
  domain?: string[];
  range?: string[];
  characteristics?: string[];
}
interface OntologyGraphPayload {
  schema: { version?: string; classes: OntologyClass[]; properties: OntologyProperty[] };
  nodes: Array<{ path: string; section: string; slug: string; title: string; type?: string; typed: boolean }>;
  edges: Array<{ from: string; relation: string; to: string; known: boolean }>;
  stats: {
    pages: number; typed: number; untyped: number; relations: number;
    unknownRelations: string[]; unknownTypes: string[];
  };
}
interface OntologyPayload {
  ttl: string;
  graph: OntologyGraphPayload;
  proposals: Array<{
    name: string;
    createdAt: number;
    size: number;
    version?: string;
    classes?: number;
    properties?: number;
    applied?: boolean;
  }>;
}
interface InstanceVerdictView {
  path: string;
  type: string | null;
  relations?: Array<{ relation: string; targets: string[] }>;
  note?: string;
}
interface InstanceProposalView {
  createdAt: number;
  schemaVersion?: string;
  verdicts: InstanceVerdictView[];
  unclassified: Array<{ path: string; reason: string }>;
}
interface InstanceStatusPayload {
  running: boolean;
  log: string[];
  classifiedSoFar: number;
  proposals: Array<{
    name: string;
    createdAt: number;
    size: number;
    version?: string;
    classes?: number;
    properties?: number;
    applied?: boolean;
  }>;
}
interface OntologyStatusPayload {
  running: boolean;
  log: string[];
  proposals: Array<{
    name: string;
    createdAt: number;
    size: number;
    version?: string;
    classes?: number;
    properties?: number;
    applied?: boolean;
  }>;
}



// ─── Knowledge Base tab ───────────────────────────────────────────

function Loader2Spinner() {
  return <Loader2 size={14} className="animate-spin text-fg-faint" />;
}

/**
 * Ontology tab.
 *
 * Two views of the same schema: the class/property browser answers "what
 * shape does my memory have", the coverage numbers answer "how much of it
 * is actually filled in". Refinement runs as a background worker and
 * produces a proposal file — applying it is a separate, explicit click.
 */
function OntologyTab() {
  const t = usePluginT("wiki");
  const { resolved: themeResolved } = useTheme();
  const [data, setData] = useState<OntologyPayload | null>(null);
  const [status, setStatus] = useState<OntologyStatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [previewView, setPreviewView] = useState<"tree" | "graph">("tree");
  const [infer, setInfer] = useState<InstanceStatusPayload | null>(null);
  const [inferPreview, setInferPreview] = useState<
    { name: string; proposal: InstanceProposalView } | null
  >(null);
  const [inferring, setInferring] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [migrate, setMigrate] = useState<{
    running: boolean;
    mode?: "refile" | "materialize" | "entities";
    log: string[];
    journalDays?: number;
    tags?: number;
    subjects?: number;
    threshold?: number;
    months?: number;
    monthsPending?: number;
    monthPeriods?: string[];
  } | null>(null);
  /** Pages left inconsistent by the schema just applied. Cleared on re-file
   *  or when the user dismisses the prompt; not a persisted state. */
  const [pendingRefile, setPendingRefile] = useState<{
    count: number;
    samples: string[];
  } | null>(null);
  const [preview, setPreview] = useState<{
    name: string;
    ttl: string;
    diff: { addedClasses: string[]; addedProperties: string[]; removedClasses: string[] };
    version?: string;
    classes: number;
    properties: number;
    schema?: { classes: OntologyClass[]; properties: OntologyProperty[] };
  } | null>(null);

  const load = useCallback(() => {
    setErr(null);
    Promise.all([
      fetch(`${API_BASE}/ontology`, { credentials: "include" }).then((r) => r.json()),
      fetch(`${API_BASE}/ontology-status`, { credentials: "include" }).then((r) => r.json()),
      fetch(`${API_BASE}/ontology-infer-status`, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${API_BASE}/ontology-migrate-status`, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ])
      .then(([o, st, inf, mig]: [
        OntologyPayload,
        OntologyStatusPayload,
        InstanceStatusPayload | null,
        { running: boolean; log: string[] } | null,
      ]) => {
        setData(o);
        setStatus(st);
        setInfer(inf);
        setMigrate(mig);
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Poll while the worker runs so the log and proposal list stay live.
  useEffect(() => {
    if (!status?.running && !infer?.running && !migrate?.running) return;
    const id = setInterval(load, 2500);
    return () => clearInterval(id);
  }, [status?.running, infer?.running, migrate?.running, load]);

  const refine = () => {
    setBusy(true);
    setErr(null);
    fetch(`${API_BASE}/ontology-refine`, { method: "POST", credentials: "include" })
      .then((r) => r.json())
      .then((body: { started?: boolean; reason?: string }) => {
        if (!body.started) setErr(body.reason || t("ontology.cannotStart"));
        load();
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  const startMigrate = (mode: "refile" | "materialize" | "entities" = "refile") => {
    setMigrating(true);
    setErr(null);
    fetch(`${API_BASE}/ontology-migrate`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    })
      .then((r) => r.json())
      .then((body: {
        started?: boolean;
        reason?: string;
        pages?: number;
        stale?: number;
        subjects?: number;
      }) => {
        if (!body.started) setErr(body.reason || t("ontology.cannotStart"));
        load();
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setMigrating(false));
  };

  const startInfer = () => {
    setInferring(true);
    setErr(null);
    fetch(`${API_BASE}/ontology-infer`, { method: "POST", credentials: "include" })
      .then((r) => r.json())
      .then((body: { started?: boolean; reason?: string; pages?: number }) => {
        if (!body.started) setErr(body.reason || t("ontology.cannotStart"));
        load();
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setInferring(false));
  };

  const openInferProposal = (name: string) => {
    fetch(`${API_BASE}/ontology-infer-get?name=${encodeURIComponent(name)}`, {
      credentials: "include",
    })
      .then((r) => r.json())
      .then((proposal: InstanceProposalView) => setInferPreview({ name, proposal }))
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  };

  const applyInferProposal = (name: string) => {
    if (!window.confirm(t("ontology.inferConfirmApply", { name }))) return;
    setBusy(true);
    fetch(`${API_BASE}/ontology-infer-apply`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.message || body.error || `HTTP ${r.status}`);
        setInferPreview(null);
        load();
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  const saveSchema = () => {
    setBusy(true);
    setErr(null);
    fetch(`${API_BASE}/ontology-save`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: draft }),
    })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.message || body.error || `HTTP ${r.status}`);
        setEditing(false);
        load();
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  const applyProposal = (name: string) => {
    if (!window.confirm(t("ontology.confirmApply", { name }))) return;
    setBusy(true);
    fetch(`${API_BASE}/ontology-apply`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    })
      .then(async (r) => {
        const body = (await r.json()) as {
          message?: string;
          error?: string;
          needsRefile?: number;
          staleSamples?: string[];
        };
        if (!r.ok) throw new Error(body.message || body.error || `HTTP ${r.status}`);
        load();
        // Applying a schema leaves pages typed under the old shape
        // untouched. Say how many, and offer the next step rather than
        // letting the mismatch surface later as "the graph looks wrong".
        if (body.needsRefile && body.needsRefile > 0) {
          setPendingRefile({
            count: body.needsRefile,
            samples: body.staleSamples ?? [],
          });
        } else {
          setPendingRefile(null);
        }
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  if (loading || !data) return <Loader2Spinner />;

  const { graph } = data;
  const { stats, schema } = graph;
  const rooted = schema.classes.filter((c) => (c.subClassOf ?? []).length === 0);
  const childrenOf = (id: string) => schema.classes.filter((c) => (c.subClassOf ?? []).includes(id));

  return (
    <div className="space-y-3 p-3">
      {err && (
        <div className="rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-[11px] text-danger">
          {err}
        </div>
      )}

      {/* Header: stats + actions */}
      <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-3">
        <div className="mb-2 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg-default">{t("ontology.title")}</div>
            <div className="mt-0.5 text-[11px] text-fg-faint">
              {t("ontology.version", { v: schema.version ?? "?" })}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setDraft(data.ttl);
                setEditing((v) => !v);
              }}
              className="rounded border border-border-default px-2 py-1 text-[11px] text-fg-muted hover:bg-bg-hover hover:text-fg-default"
            >
              {editing ? t("common.cancel") : t("ontology.edit")}
            </button>
            <button
              type="button"
              onClick={refine}
              disabled={busy || status?.running}
              className="inline-flex items-center gap-1 rounded bg-brand-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-brand-500 disabled:opacity-50"
            >
              <RefreshCw size={10} className={status?.running ? "animate-spin" : undefined} />
              {status?.running ? t("ontology.refining") : t("ontology.refine")}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
          <div className="flex justify-between">
            <span className="text-fg-faint">{t("ontology.classes")}</span>
            <span className="text-fg-default">{schema.classes.length}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-fg-faint">{t("ontology.properties")}</span>
            <span className="text-fg-default">{schema.properties.length}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-fg-faint">{t("ontology.typed")}</span>
            <span className="text-fg-default">{stats.typed} / {stats.pages}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-fg-faint">{t("ontology.relations")}</span>
            <span className="text-fg-default">{stats.relations}</span>
          </div>
        </div>

        {(stats.untyped > 0 || stats.unknownRelations.length > 0 || stats.unknownTypes.length > 0) && (
          <div className="mt-2 space-y-0.5 border-t border-border-subtle pt-2 text-[11px] text-amber-500/90">
            {stats.untyped > 0 && <div>{t("ontology.untyped", { n: stats.untyped })}</div>}
            {stats.unknownTypes.length > 0 && (
              <div>{t("ontology.unknownTypes", { list: stats.unknownTypes.join(", ") })}</div>
            )}
            {stats.unknownRelations.length > 0 && (
              <div>{t("ontology.unknownRelations", { list: stats.unknownRelations.join(", ") })}</div>
            )}
          </div>
        )}
      </div>

      {/* Instance inference: the schema names the classes, this fills them
          in. Runs a worker that reads every untyped page and records a
          verdict, then writes to frontmatter only after a human applies it. */}
      {/* Re-file: after a schema change, pages typed under the old shape
          are stale. This reads pages only (never the transcript) and
          rewrites `type` where the schema no longer fits. */}

      {/* Build: the one page-producing pass. Reads the monthly summaries,
          extracts the entities they name, and writes pages against the
          current schema — merging with what already exists and carrying the
          entities it decided forward to the next month. */}
      <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-3">
        <div className="mb-2 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg-default">{t("ontology.buildTitle")}</div>
            <div className="mt-0.5 text-[11px] text-fg-faint">{t("ontology.buildHelp")}</div>
          </div>
          <button
            type="button"
            onClick={() => startMigrate("entities")}
            disabled={migrating || migrate?.running || busy || status?.running}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-brand-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-brand-500 disabled:opacity-50"
          >
            <Boxes
              size={10}
              className={migrate?.running && migrate.mode === "entities" ? "animate-pulse" : undefined}
            />
            {migrate?.running && migrate.mode === "entities"
              ? t("ontology.building")
              : t("ontology.build")}
          </button>
        </div>

        {!migrate?.running && migrate && (
          <div className="text-[11px] text-fg-fainter">
            {t("ontology.buildStats", {
              months: migrate.months ?? 0,
              pending: migrate.monthsPending ?? 0,
            })}
            {(migrate.monthPeriods?.length ?? 0) > 0 && (
              <div className="mt-1 truncate font-mono text-[10px] text-fg-faint">
                {migrate.monthPeriods!.join(" · ")}
              </div>
            )}
          </div>
        )}

        {migrate?.running && migrate.mode === "entities" && (
          <div className="text-[11px] text-amber-500">{t("ontology.buildRunning")}</div>
        )}

        {migrate?.mode === "entities" && (migrate?.log.length ?? 0) > 0 && (
          <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto rounded-md bg-bg-default/60 p-2 font-mono text-[10px] leading-relaxed text-fg-muted">
            {migrate!.log.map((line, i) => (
              <div key={i} className="truncate">{line}</div>
            ))}
          </div>
        )}
      </div>

      {/* inference proposal preview */}
      {inferPreview && (
        <div className="rounded-lg border border-brand-600/40 bg-bg-elevated/60 p-2">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="min-w-0 truncate font-mono text-[11px] text-brand-200">
              {inferPreview.name}
            </span>
            <button
              type="button"
              onClick={() => setInferPreview(null)}
              className="shrink-0 rounded px-1 text-[11px] text-fg-faint hover:text-fg-default"
            >
              ✕
            </button>
          </div>
          <div className="mb-1.5 text-[11px] text-fg-faint">
            {t("ontology.inferSummary", {
              typed: inferPreview.proposal.verdicts.filter((v) => v.type).length,
              skipped: inferPreview.proposal.verdicts.filter((v) => !v.type).length,
            })}
          </div>
          <div className="max-h-56 space-y-0.5 overflow-y-auto">
            {inferPreview.proposal.verdicts.map((v) => (
              <div key={v.path} className="flex items-baseline gap-1.5 text-[10px]">
                <span className="min-w-0 flex-1 truncate font-mono text-fg-muted">{v.path}</span>
                {v.type ? (
                  <span className="shrink-0 rounded bg-bg-raised px-1 text-brand-300">{v.type}</span>
                ) : (
                  <span className="shrink-0 text-fg-fainter">{t("ontology.inferUnclassified")}</span>
                )}
                {v.relations && v.relations.length > 0 && (
                  <span className="shrink-0 text-fg-fainter">
                    {v.relations.length}
                    {t("ontology.inferRelSuffix")}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              onClick={() => applyInferProposal(inferPreview.name)}
              disabled={busy}
              className="rounded bg-brand-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-brand-500 disabled:opacity-50"
            >
              {t("ontology.inferApply")}
            </button>
          </div>
        </div>
      )}

      {/* ttl editor */}
      {editing && (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            rows={16}
            className="w-full resize-y rounded border border-border-default bg-bg-base px-2 py-1.5 font-mono text-[11px] text-fg-default outline-none focus:border-brand-500"
          />
          <div className="mt-1.5 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded px-2 py-1 text-[11px] text-fg-faint hover:text-fg-default"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              onClick={saveSchema}
              disabled={busy}
              className="rounded bg-brand-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-brand-500 disabled:opacity-50"
            >
              {t("common.save")}
            </button>
          </div>
        </div>
      )}

      {/* instance graph */}
      {stats.relations > 0 && (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-2">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[11px] font-medium text-fg-muted">{t("ontology.graph")}</span>
            <span className="text-[10px] text-fg-fainter">
              {t("ontology.graphStats", { n: stats.relations, p: stats.pages })}
            </span>
          </div>
          <OntologyGraphView graph={graph} />
        </div>
      )}

      {/* class tree */}
      <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-2">
        <div className="mb-1.5 text-[11px] font-medium text-fg-muted">{t("ontology.schema")}</div>
        <div className="space-y-0.5">
          {rooted.map((c) => {
            const kids = childrenOf(c.id);
            const open = expanded === c.id;
            return (
              <div key={c.id}>
                <button
                  type="button"
                  onClick={() => setExpanded(open ? null : c.id)}
                  className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] hover:bg-bg-hover"
                >
                  {kids.length > 0 ? (
                    open ? <ChevronDown size={10} /> : <ChevronRight size={10} />
                  ) : (
                    <span className="w-[10px]" />
                  )}
                  <span className="font-mono text-fg-default">{c.id}</span>
                  {c.label && <span className="text-fg-faint">{c.label}</span>}
                </button>
                {open &&
                  kids.map((k) => (
                    <div
                      key={k.id}
                      className="ml-4 flex items-center gap-1 px-1 py-0.5 text-[11px]"
                    >
                      <span className="w-[10px]" />
                      <span className="font-mono text-fg-default">{k.id}</span>
                      {k.label && <span className="text-fg-faint">{k.label}</span>}
                    </div>
                  ))}
              </div>
            );
          })}
        </div>
      </div>

      {/* properties */}
      <div className="rounded-lg border border-border-subtle bg-bg-elevated/60 p-2">
        <div className="mb-1.5 text-[11px] font-medium text-fg-muted">{t("ontology.properties")}</div>
        <div className="space-y-0.5">
          {schema.properties
            .filter((p) => p.kind === "object")
            .map((p) => (
              <div key={p.id} className="flex items-baseline gap-1 px-1 py-0.5 text-[11px]">
                <span className="font-mono text-fg-default">{p.id}</span>
                <span className="text-fg-fainter">:</span>
                <span className="text-fg-faint">
                  {(p.domain ?? ["?"]).join("|")} → {(p.range ?? ["?"]).join("|")}
                </span>
                {p.characteristics?.map((c) => (
                  <span key={c} className="rounded bg-bg-raised px-1 text-[10px] text-fg-fainter">
                    {c}
                  </span>
                ))}
              </div>
            ))}
        </div>
      </div>

      {/* proposals */}
      {(status?.proposals.length ?? 0) > 0 && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-2">
          <div className="mb-1.5 text-[11px] font-medium text-warning">
            {t("ontology.proposals")}
          </div>
          <div className="space-y-1">
            {status!.proposals.map((p) => (
              <div key={p.name} className="flex items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    fetch(
                      `${API_BASE}/ontology-proposal?name=${encodeURIComponent(p.name)}`,
                      { credentials: "include" },
                    )
                      .then((r) => r.json())
                      .then((body) => setPreview(body))
                      .catch((e: unknown) =>
                        setErr(e instanceof Error ? e.message : String(e)),
                      );
                  }}
                  className="min-w-0 flex-1 truncate text-left font-mono text-warning hover:underline"
                  title={t("ontology.viewProposal")}
                >
                  {p.name}
                </button>
                {/* State comes from the server, which compares the proposal
                    text with the live file: restoring an older ttl by hand
                    flips these badges without any bookkeeping. */}
                {p.applied ? (
                  <span className="shrink-0 rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success">
                    {t("ontology.applied")}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => applyProposal(p.name)}
                    disabled={busy}
                    className="shrink-0 rounded border border-warning/50 px-1.5 py-0.5 text-warning hover:bg-warning/15 disabled:opacity-50"
                  >
                    {t("ontology.apply")}
                  </button>
                )}
                {typeof p.version === "string" && (
                  <span className="shrink-0 text-[10px] text-fg-fainter">v{p.version}</span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBusy(true);
                    fetch(`${API_BASE}/ontology-proposal-delete`, {
                      method: "POST",
                      credentials: "include",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ name: p.name }),
                    })
                      .then((r) => r.json())
                      .then(() => load())
                      .catch((e: unknown) =>
                        setErr(e instanceof Error ? e.message : String(e)),
                      )
                      .finally(() => setBusy(false));
                  }}
                  disabled={busy}
                  className="shrink-0 rounded px-1 py-0.5 text-fg-fainter hover:text-danger disabled:opacity-50"
                  title={t("common.delete")}
                >
                  <Trash2 size={10} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* proposal preview */}
      {preview && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-2">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="min-w-0 truncate font-mono text-[11px] text-warning">
              {preview.name}
            </span>
            <button
              type="button"
              onClick={() => setPreview(null)}
              className="shrink-0 rounded px-1 text-[11px] text-warning/70 hover:text-warning"
            >
              ✕
            </button>
          </div>

          <div className="mb-2 space-y-0.5 text-[11px]">
            <div className="text-fg-faint">
              {t("ontology.previewStats", {
                v: preview.version ?? "?",
                c: preview.classes,
                p: preview.properties,
              })}
            </div>
            {preview.diff.addedClasses.length > 0 && (
              <div className="text-emerald-400">
                + {preview.diff.addedClasses.join(", ")}
              </div>
            )}
            {preview.diff.addedProperties.length > 0 && (
              <div className="text-emerald-400/90">
                + {preview.diff.addedProperties.join(", ")}
              </div>
            )}
            {preview.diff.removedClasses.length > 0 && (
              <div className="text-rose-400">
                − {preview.diff.removedClasses.join(", ")}
              </div>
            )}
          </div>

          {/* Two views, because the schema is two structures.
              subClassOf is a tree; domain→range is a graph whose edges
              cross branches, so a tree alone would silently drop them. */}
          {preview.schema && (
            <div className="mb-2">
              <div className="mb-1.5 flex gap-1">
                {(["tree", "graph"] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setPreviewView(v)}
                    className={
                      "rounded px-2 py-0.5 text-[10px] " +
                      (previewView === v
                        ? "bg-brand-600 text-white"
                        : "border border-border-default text-fg-muted hover:bg-bg-hover")
                    }
                  >
                    {t(v === "tree" ? "ontology.viewTree" : "ontology.viewGraph")}
                  </button>
                ))}
              </div>

              {previewView === "tree" ? (
                <OntologySchemaTree
                  classes={preview.schema.classes}
                  properties={preview.schema.properties}
                  addedClasses={preview.diff.addedClasses}
                  addedProperties={preview.diff.addedProperties}
                />
              ) : (
                <Suspense fallback={<div className="h-[320px]" />}>
                  <SchemaFlow
                    classes={preview.schema.classes}
                    properties={preview.schema.properties}
                    addedClasses={preview.diff.addedClasses}
                    addedProperties={preview.diff.addedProperties}
                    theme={themeResolved}
                  />
                </Suspense>
              )}
            </div>
          )}

          <details className="mb-1">
            <summary className="cursor-pointer text-[10px] text-fg-faint hover:text-fg-muted">
              {t("ontology.showRaw")}
            </summary>
            <textarea
              readOnly
              value={preview.ttl}
              rows={14}
              spellCheck={false}
              className="mt-1 w-full resize-y rounded border border-border-default bg-bg-base px-2 py-1.5 font-mono text-[10px] leading-relaxed text-fg-muted outline-none"
            />
          </details>

          <div className="mt-1.5 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setDraft(preview.ttl);
                setEditing(true);
                setPreview(null);
              }}
              className="rounded border border-border-default px-2 py-1 text-[11px] text-fg-muted hover:bg-bg-hover hover:text-fg-default"
            >
              {t("ontology.editCopy")}
            </button>
            <button
              type="button"
              onClick={() => applyProposal(preview.name)}
              disabled={busy}
              className="rounded bg-amber-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {t("ontology.apply")}
            </button>
          </div>
        </div>
      )}

      {/* refine log */}
      {(status?.log.length ?? 0) > 0 && (
        <div className="rounded-lg border border-border-subtle bg-bg-surface/60 p-2">
          <div className="mb-1 text-[11px] font-medium text-fg-muted">{t("ontology.log")}</div>
          <div className="max-h-40 overflow-y-auto font-mono text-[10px] leading-relaxed text-fg-faint">
            {status!.log.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── ontology graph view ─────────────────────────────────────────
//
// Instance graph: pages as nodes, frontmatter relations as edges. Shares
// the react-force-graph setup with the wiki graph view but colours by
// ontology type rather than by section, since the point here is seeing
// the shape the schema gives the memory.

// Colours are derived from the ontology, not hardcoded: a fixed table went
// stale the moment the schema grew past ten classes, leaving eleven of them
// rendered as "untyped" grey. Hashing the class id into a stable hue keeps
// every declared class distinguishable without anyone maintaining a map.
const UNTYPED_COLOR = "#6b7280";

function hashHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

function classColor(classId: string): string {
  const hue = hashHue(classId);
  // Fixed saturation/lightness keeps every class at the same visual weight;
  // only the hue varies, so nothing looks more important than anything else.
  return `hsl(${hue} 62% 62%)`;
}

function typeColor(
  type: string | undefined,
  known?: Set<string>,
): string {
  if (!type) return UNTYPED_COLOR;
  if (known && !known.has(type)) return UNTYPED_COLOR;
  return classColor(type);
}

// ─── theme-aware graph palette ───────────────────────────────────
//
// The canvas-drawn graphs (schema force graph, instance graph) paint raw
// colours, so they cannot rely on the CSS variables the DOM uses. Each
// entry below mirrors what the DOM palette looks like on that theme, so
// a graph on a light panel stays as legible as one on a dark panel.

interface GraphPalette {
  /** Card fill: [normal, isNew]. */
  cardFill: [string, string];
  /** Card border: [normal, isNew, picked]. */
  cardBorder: [string, string, string];
  /** Label text: [normal, isNew]. */
  label: [string, string];
  /** Secondary (id) text under the label. */
  subLabel: string;
  /** Edge stroke: [normal, isNew, pickedHighlight]. */
  edge: [string, string, string];
  /** Edge stroke when nothing is picked (instance graph). */
  edgeIdle: string;
  /** Edge stroke for unknown/broken relations (instance graph). */
  edgeBroken: string;
}

const GRAPHS_DARK: GraphPalette = {
  cardFill: ["rgba(59,130,246,0.14)", "rgba(16,185,129,0.16)"],
  cardBorder: ["rgba(100,116,139,0.7)", "rgba(52,211,153,0.85)", "rgba(96,165,250,0.95)"],
  label: ["#e2e8f0", "#a7f3d0"],
  subLabel: "rgba(148,163,184,0.8)",
  edge: ["rgba(148,163,184,0.45)", "rgba(52,211,153,0.7)", "rgba(96,165,250,0.95)"],
  edgeIdle: "rgba(148,163,184,0.35)",
  edgeBroken: "rgba(251,113,133,0.5)",
};

const GRAPHS_LIGHT: GraphPalette = {
  cardFill: ["rgba(59,130,246,0.10)", "rgba(16,185,129,0.12)"],
  cardBorder: ["rgba(100,116,139,0.55)", "rgba(5,150,105,0.75)", "rgba(37,99,235,0.9)"],
  label: ["#1e293b", "#047857"],
  subLabel: "rgba(71,85,105,0.85)",
  edge: ["rgba(71,85,105,0.5)", "rgba(5,150,105,0.7)", "rgba(37,99,235,0.9)"],
  edgeIdle: "rgba(71,85,105,0.4)",
  edgeBroken: "rgba(225,29,72,0.55)",
};

function graphPalette(themeResolved: string | undefined): GraphPalette {
  return themeResolved === "dark" ? GRAPHS_DARK : GRAPHS_LIGHT;
}

// ─── schema views (tree = subClassOf, graph = domain→range) ─────
//
// A single schema needs both: inheritance is strictly hierarchical, but
// properties connect classes across branches. Rendering only a tree
// drops every cross-branch relation; rendering only a graph makes the
// hierarchy unreadable.

/** Shape handed to react-d3-tree; attributes carry the bits the custom
 *  node renderer draws (id, tooltip text, new-flag). */
interface RawNodeShape {
  name: string;
  attributes?: { id: string; comment?: string; isNew: boolean; synthetic?: boolean };
  children?: RawNodeShape[];
}

/** Subset of react-d3-tree's render props that the node renderer reads. */
interface RawNodeRenderProps {
  nodeDatum: { name: string; attributes?: Record<string, unknown> };
}

interface SchemaViewProps {
  classes: OntologyClass[];
  properties: OntologyProperty[];
  addedClasses: string[];
  addedProperties: string[];
}

function OntologySchemaTree({ classes, properties, addedClasses, addedProperties }: SchemaViewProps) {
  const t = usePluginT("wiki");
  // The panel sits over a textured background, so "readable" depends on the
  // theme: light text with a dark halo on dark themes, dark text with a
  // light halo on light/classical ones. Link strokes get the same treatment.
  const { resolved: themeResolved } = useTheme();
  const onLight = themeResolved !== "dark";
  const lineColor = onLight ? "rgba(51,65,85,0.55)" : "rgba(148,163,184,0.55)";
  const labelColor = onLight ? "#0f172a" : "#ffffff";
  const idColor = onLight ? "#334155" : "#cbd5e1";
  const haloColor = onLight ? "rgba(255,255,255,0.9)" : "rgba(2,6,23,0.85)";
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [pickedId, setPickedId] = useState<string | null>(null);
  // Viewport is controlled here rather than inside the tree: react-d3-tree
  // exposes no zoom API on its ref, so the buttons drive props instead.
  // Branch counts drive the minimum width we must fit: four roots with
  // their children span roughly 21 x nodeSize.x. Dividing by a fixed 1300
  // left the outer roots outside the viewport.
  const treeWidth = Math.max(1, (classes.length + 4) * 168);
  const fitZoom = Math.max(0.12, Math.min(1, size.w > 0 ? size.w / treeWidth : 0.5));
  const [zoom, setZoom] = useState<number | null>(null);
  const effectiveZoom = zoom ?? fitZoom;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const { treeData, byId, branchSizes } = useMemo(() => {
    const byId = new Map(classes.map((c) => [c.id, c]));
    const kidsOf = (id: string) => classes.filter((c) => (c.subClassOf ?? []).includes(id));
    // Undeclared parents cannot host children — promote those to roots so
    // nothing vanishes from the view.
    const roots = classes.filter((c) => (c.subClassOf ?? []).every((p) => !byId.has(p)));
    const toNode = (c: OntologyClass): RawNodeShape => ({
      name: c.label && c.label !== c.id ? c.label : c.id,
      attributes: { id: c.id, comment: c.comment, isNew: addedClasses.includes(c.id) },
      children: kidsOf(c.id).map(toNode),
    });
    // react-d3-tree only descends into `data[0]` — passing the forest as
    // an array silently dropped every root after the first. Wrap the roots
    // under a synthetic node so the whole schema is reachable, and hide that
    // wrapper's own label in the node renderer.
    const treeData: RawNodeShape = {
      name: "",
      attributes: { id: "__root__", isNew: false, synthetic: true },
      children: roots.map(toNode),
    };
    // Branch sizes for the overview strip: how many classes sit under each
    // root, so the strip conveys proportion rather than just presence.
    const descCount = (id: string): number =>
      kidsOf(id).reduce((n, k) => n + 1 + descCount(k.id), 0);
    const branchSizes = roots.map((r) => ({ id: r.id, count: 1 + descCount(r.id) }));
    return { treeData, byId, branchSizes };
  }, [classes, addedClasses]);

  if ((treeData.children ?? []).length === 0) {
    return <div className="py-6 text-center text-[11px] text-fg-fainter">{t("ontology.graphEmpty")}</div>;
  }

  const picked = pickedId ? byId.get(pickedId) ?? null : null;
  const rels = picked
    ? properties.filter((pr) => pr.kind === "object" && (pr.domain ?? []).includes(picked.id))
    : [];

  return (
    <div className="space-y-1.5">
      <div
        ref={wrapRef}
        className="h-[420px] overflow-hidden rounded border border-border-subtle bg-bg-base/40"
      >
        {/* Link styling lives here because the tree component only accepts
            a class name per link. Two rules, one per theme. */}
        <style>{`
          /* !important because the tree's own rd3t-link rule (and the
             host stylesheet) set stroke with higher specificity; without
             it the computed colour stayed black on a near-black panel. */
          .ont-link { stroke-width: 2px !important; fill: none !important; }
          /* Bronze, not white: the panel is a dark ink-wash surface, and a
             pure-white line reads as a wireframe instead of part of the
             drawing. This sits at the same warmth as the panel's accent. */
          .ont-link-dark {
            stroke: #c9a96e !important;
            stroke-width: 1.8px !important;
            filter: drop-shadow(0 0 2px rgba(2,6,23,0.9));
          }
          .ont-link-light {
            stroke: #8a6d3b !important;
            stroke-width: 1.8px !important;
          }
        `}</style>
        {size.w > 0 && (
          <Suspense fallback={null}>
            {/* Same component as the Relations tab, in tree mode: one card
                design, one palette, one set of zoom controls. The d3-tree
                implementation could not match that chrome. */}
            <SchemaFlow
              classes={classes}
              properties={properties}
              addedClasses={addedClasses}
              addedProperties={addedProperties}
              mode="tree"
              theme={themeResolved}
              selected={pickedId}
              onSelect={setPickedId}
            />
          </Suspense>
        )}
      </div>

      {picked ? (
        <div className="rounded border border-border-subtle bg-bg-elevated/40 p-2">
          <div className="flex items-baseline gap-1.5">
            <span className="text-[11px] font-semibold text-fg-default">
              {picked.label || picked.id}
            </span>
            <span className="font-mono text-[10px] text-fg-fainter">{picked.id}</span>
          </div>
          {picked.comment && (
            <div className="mt-0.5 text-[10px] leading-snug text-fg-faint">{picked.comment}</div>
          )}
          {rels.length === 0 ? (
            <div className="mt-1 text-[10px] text-fg-fainter">{t("ontology.noRelations")}</div>
          ) : (
            <div className="mt-1 space-y-0.5">
              {rels.map((pr) => (
                <div key={pr.id} className="flex items-baseline gap-1 text-[10px]">
                  <span
                    className={
                      addedProperties.includes(pr.id) ? "text-success" : "text-fg-muted"
                    }
                  >
                    {pr.label || pr.id}
                  </span>
                  <span className="text-fg-fainter">→</span>
                  <span className="text-fg-faint">
                    {(pr.range ?? ["?"])
                      .map((r) => byId.get(r)?.label || r)
                      .join(" / ")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="text-center text-[10px] text-fg-fainter">{t("ontology.treeHint")}</div>
      )}
    </div>
  );
}

/**
 * Schema browser in the Ontodia idiom: each class is a card in a graph,
 * and selecting one opens a detail panel listing everything it connects
 * to. The graph shows the whole shape at once; the panel answers "this
 * specific class, what can it relate to" without making the reader trace
 * lines by eye.
 */
function OntologySchemaGraph({ classes, properties, addedClasses, addedProperties }: SchemaViewProps) {
  const t = usePluginT("wiki");
  const { resolved: themeResolved } = useTheme();
  const pal = graphPalette(themeResolved);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fgRef = useRef<any>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [picked, setPicked] = useState<string | null>(null);

  const fittedRef = useRef(false);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize({ w, h });
      // The panel is often mounted at zero width and then laid out; the
      // first fit happens against that bogus size, so re-fit whenever the
      // canvas actually changes shape.
      if (w > 0 && h > 0) {
        setTimeout(() => {
          try { fgRef.current?.zoomToFit?.(300, 80); } catch { /* ignore */ }
        }, 120);
      }
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // Force tuning happens once per data change, before the first tick —
  // not on every stop.
  useEffect(() => {
    fittedRef.current = false;
    const fg = fgRef.current;
    if (!fg) return;
    try {
      fg.d3Force("charge")?.strength(-900);
      fg.d3Force("link")?.distance(150);
    } catch { /* ref not ready */ }
  }, [classes, properties]);

  const byId = useMemo(() => new Map(classes.map((c) => [c.id, c])), [classes]);

  // Outgoing and incoming edges for the selected class, for the detail panel.
  const focus = useMemo(() => {
    if (!picked) return null;
    const out: Array<{ label: string; to: string; isNew: boolean; chars?: string[] }> = [];
    const inc: Array<{ label: string; from: string; isNew: boolean }> = [];
    for (const pr of properties) {
      if (pr.kind !== "object") continue;
      const isNew = addedProperties.includes(pr.id);
      const label = pr.label || pr.id;
      if ((pr.domain ?? []).includes(picked)) {
        for (const r of pr.range ?? []) {
          out.push({ label, to: r, isNew, ...(pr.characteristics ? { chars: pr.characteristics } : {}) });
        }
      }
      if ((pr.range ?? []).includes(picked)) {
        for (const d of pr.domain ?? []) {
          inc.push({ label, from: d, isNew });
        }
      }
    }
    return { out, inc };
  }, [picked, properties, addedProperties]);

  const data = useMemo(() => {
    const nodes = classes.map((c) => ({
      id: c.id,
      label: c.label && c.label !== c.id ? c.label : c.id,
      rawId: c.id,
      isNew: addedClasses.includes(c.id),
      deg: 0,
    }));
    const known = new Set(nodes.map((n) => n.id));
    const links: Array<{ source: string; target: string; label: string; isNew: boolean }> = [];
    for (const pr of properties) {
      if (pr.kind !== "object") continue;
      for (const d of pr.domain ?? []) {
        if (!known.has(d)) continue;
        for (const r of pr.range ?? []) {
          if (!known.has(r)) continue;
          links.push({
            source: d,
            target: r,
            label: pr.label || pr.id,
            isNew: addedProperties.includes(pr.id),
          });
        }
      }
    }
    const deg: Record<string, number> = {};
    for (const l of links) {
      deg[l.source] = (deg[l.source] ?? 0) + 1;
      deg[l.target] = (deg[l.target] ?? 0) + 1;
    }
    for (const n of nodes) n.deg = deg[n.id] ?? 0;
    return { nodes, links };
  }, [classes, properties, addedClasses, addedProperties]);

  // Card geometry. react-force-graph places nodes by centre point, so the
  // hit area and the drawn rect have to agree or clicks land off-card.
  const CARD_W = 96;
  const CARD_H = 30;
  const cardSize = (n: FGNodeAny) => (n.deg > 3 ? 1.08 : 1);
  const halfW = (n: FGNodeAny) => (CARD_W * cardSize(n)) / 2;
  const halfH = (n: FGNodeAny) => (CARD_H * cardSize(n)) / 2;

  if (data.nodes.length === 0) {
    return (
      <div className="py-6 text-center text-[11px] text-fg-fainter">{t("ontology.graphEmpty")}</div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div
        ref={wrapRef}
        className="relative h-[300px] overflow-hidden rounded border border-border-subtle bg-bg-base/40"
      >
        {size.w > 0 && (
          <Suspense fallback={null}>
            <ForceGraph2D
              ref={fgRef}
              width={size.w}
              height={size.h}
              graphData={data}
              backgroundColor="rgba(0,0,0,0)"
              nodeRelSize={3}
              // Cards are drawn manually; the library only needs a hit area.
              nodeVal={() => 1}
              nodePointerAreaPaint={(n: FGNodeAny, color: string, ctx: CanvasRenderingContext2D) => {
                ctx.fillStyle = color;
                ctx.fillRect(
                  (n.x ?? 0) - halfW(n),
                  (n.y ?? 0) - halfH(n),
                  halfW(n) * 2,
                  halfH(n) * 2,
                );
              }}
              nodeCanvasObject={(n: FGNodeAny, ctx: CanvasRenderingContext2D, scale: number) => {
                const x = n.x ?? 0, y = n.y ?? 0;
                const w = halfW(n) * 2, h = halfH(n) * 2;
                const left = x - w / 2, top = y - h / 2;
                const isPicked = picked === n.id;
                const dim = picked && !isPicked && !(focus &&
                  [...focus.out.map((o) => o.to), ...focus.inc.map((i) => i.from)].includes(n.id));

                // Rounded rect, drawn at screen-constant size.
                const r = Math.min(6, h / 2) / 1;
                ctx.beginPath();
                ctx.moveTo(left + r, top);
                ctx.lineTo(left + w - r, top);
                ctx.quadraticCurveTo(left + w, top, left + w, top + r);
                ctx.lineTo(left + w, top + h - r);
                ctx.quadraticCurveTo(left + w, top + h, left + w - r, top + h);
                ctx.lineTo(left + r, top + h);
                ctx.quadraticCurveTo(left, top + h, left, top + h - r);
                ctx.lineTo(left, top + r);
                ctx.quadraticCurveTo(left, top, left + r, top);
                ctx.closePath();

                ctx.globalAlpha = dim ? 0.35 : 1;
                ctx.fillStyle = n.isNew ? pal.cardFill[1] : pal.cardFill[0];
                ctx.fill();
                ctx.lineWidth = (isPicked ? 1.6 : 1) / scale;
                ctx.strokeStyle = n.isNew
                  ? pal.cardBorder[1]
                  : isPicked
                    ? pal.cardBorder[2]
                    : pal.cardBorder[0];
                ctx.stroke();

                // Label: Chinese name on top, id underneath in smaller mono.
                ctx.textAlign = "center";
                ctx.font = `600 ${10 / scale}px ui-sans-serif, system-ui, sans-serif`;
                ctx.fillStyle = n.isNew ? pal.label[1] : pal.label[0];
                ctx.fillText(n.label.slice(0, 9), x, y - 1 / scale);
                ctx.font = `${7.5 / scale}px ui-monospace, monospace`;
                ctx.fillStyle = pal.subLabel;
                ctx.fillText(n.rawId.slice(0, 13), x, y + 9 / scale);
                ctx.globalAlpha = 1;
              }}
              linkColor={(l: FGNodeAny) =>
                picked
                  ? l.source?.id === picked || l.target?.id === picked
                    ? pal.edge[2]
                    : "rgba(148,163,184,0.12)"
                  : l.isNew
                    ? pal.edge[1]
                    : pal.edge[0]
              }
              linkWidth={(l: FGNodeAny) =>
                picked && (l.source?.id === picked || l.target?.id === picked) ? 2 : 1.2
              }
              linkDirectionalArrowLength={5}
              linkDirectionalArrowRelPos={0.88}
              linkCurvature={(l: FGNodeAny) =>
                // Curve sibling edges apart so parallel relations between
                // the same two classes stay readable.
                l.source?.id === l.target?.id ? 0.3 : 0.12
              }
              cooldownTicks={160}
              d3VelocityDecay={0.35}
              d3AlphaDecay={0.03}
              // Settle once and stay settled. Configuring forces here and
              // reheating was self-defeating: every stop re-armed the
              // simulation, so the graph drifted forever.
              // Give the simulation a beat past cooldown before fitting:
              // zooming on the exact stop frame captures half-settled
              // coordinates and leaves the graph shoved into a corner.
              onEngineStop={() => {
                setTimeout(() => {
                  try { fgRef.current?.zoomToFit?.(500, 90); } catch { /* ignore */ }
                }, 250);
              }}
              onNodeClick={(n: FGNodeAny) => setPicked((prev) => (prev === n.id ? null : n.id))}
              onBackgroundClick={() => setPicked(null)}
              linkLabel={(l: FGNodeAny) => l.label}
            />
          </Suspense>
        )}
      </div>

      {/* Detail panel — the Ontodia half of the idiom. */}
      {picked && focus ? (
        <div className="rounded border border-brand-600/40 bg-bg-elevated/60 p-2">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="truncate text-[11px] font-semibold text-fg-default">
                {byId.get(picked)?.label || picked}
              </span>
              <span className="font-mono text-[10px] text-fg-fainter">{picked}</span>
            </div>
            <button
              type="button"
              onClick={() => setPicked(null)}
              className="shrink-0 text-[10px] text-fg-fainter hover:text-fg-default"
            >
              ✕
            </button>
          </div>
          {byId.get(picked)?.comment && (
            <div className="mb-1.5 text-[10px] leading-snug text-fg-faint">
              {byId.get(picked)!.comment}
            </div>
          )}
          {focus.out.length === 0 && focus.inc.length === 0 ? (
            <div className="text-[10px] text-fg-fainter">{t("ontology.noRelations")}</div>
          ) : (
            <div className="space-y-0.5">
              {focus.out.map((o, i) => (
                <div key={`out-${i}`} className="flex items-baseline gap-1 text-[10px]">
                  <span className="w-3 text-fg-fainter">→</span>
                  <span className={o.isNew ? "text-success" : "text-fg-muted"}>{o.label}</span>
                  <button
                    type="button"
                    onClick={() => setPicked(o.to)}
                    className="text-fg-faint hover:text-brand-400 hover:underline"
                  >
                    {byId.get(o.to)?.label || o.to}
                  </button>
                  {o.chars?.map((c) => (
                    <span key={c} className="rounded bg-bg-raised px-1 text-[9px] text-fg-fainter">
                      {t(`ontology.char.${c}`)}
                    </span>
                  ))}
                </div>
              ))}
              {focus.inc.map((o, i) => (
                <div key={`inc-${i}`} className="flex items-baseline gap-1 text-[10px]">
                  <span className="w-3 text-fg-fainter">←</span>
                  <button
                    type="button"
                    onClick={() => setPicked(o.from)}
                    className="text-fg-faint hover:text-brand-400 hover:underline"
                  >
                    {byId.get(o.from)?.label || o.from}
                  </button>
                  <span className={o.isNew ? "text-success" : "text-fg-muted"}>{o.label}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="text-center text-[10px] text-fg-fainter">{t("ontology.treeHint")}</div>
      )}
    </div>
  );
}

function OntologyGraphView({ graph }: { graph: OntologyGraphPayload }) {
  const t = usePluginT("wiki");
  const { resolved: themeResolved } = useTheme();
  const pal = graphPalette(themeResolved);
  // Only classes the schema actually declares get a hue; anything else is
  // genuinely untyped (or was typed against an older schema) and stays grey.
  const knownClasses = useMemo(
    () => new Set(graph.schema.classes.map((c) => c.id)),
    [graph.schema.classes],
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fgRef = useRef<any>(null);
  const fittedRef = useRef(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<string | null>(null);
  // Empty set means "no filter": every class is shown. Persisting the
  // selection would surprise — the panel is opened to look at everything.
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(new Set());

  const data = useMemo(() => {
    const deg: Record<string, number> = {};
    for (const e of graph.edges) {
      deg[e.from] = (deg[e.from] ?? 0) + 1;
      deg[e.to] = (deg[e.to] ?? 0) + 1;
    }
    const known = new Set(graph.nodes.map((n) => n.path));
    return {
      nodes: graph.nodes.map((n) => ({
        id: n.path,
        path: n.path,
        title: n.title,
        type: n.type,
        deg: deg[n.path] ?? 0,
      })),
      // Edges pointing at pages that were deleted would otherwise render
      // as floating nodes with no label.
      links: graph.edges
        .filter((e) => known.has(e.from) && known.has(e.to))
        .map((e) => ({ source: e.from, target: e.to, relation: e.relation, known: e.known })),
    };
  }, [graph]);

  // Filtering drops nodes and any edge touching them: a node hidden by the
  // filter must not leave a dangling edge behind, or the layout would drift
  // toward invisible points.
  const visible = useMemo(() => {
    if (hiddenTypes.size === 0) return data;
    const keep = (t: string | undefined): boolean => !hiddenTypes.has(t ?? "");
    const nodes = data.nodes.filter((n) => keep(n.type));
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      links: data.links.filter(
        (l: { source: string; target: string }) => ids.has(l.source) && ids.has(l.target),
      ),
    };
  }, [data, hiddenTypes]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || data.nodes.length === 0) return;
    try {
      fg.d3Force("charge")?.strength(-180);
      fg.d3Force("link")?.distance(60);
      fg.d3ReheatSimulation?.();
    } catch { /* ref not ready */ }
    const timer = setTimeout(() => {
      if (fittedRef.current) return;
      fittedRef.current = true;
      try { fgRef.current?.zoomToFit?.(400, 50); } catch { /* ignore */ }
    }, 700);
    return () => clearTimeout(timer);
  }, [data]);

  if (data.nodes.length === 0) {
    return (
      <div className="flex h-40 flex-col items-center justify-center text-fg-fainter">
        <Share2 size={24} className="mb-1.5 opacity-30" />
        <span className="text-[11px]">{t("ontology.graphEmpty")}</span>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div ref={wrapRef} className="relative h-[320px] overflow-hidden rounded border border-border-subtle bg-bg-base/40">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-[11px] text-fg-fainter">
              {t("graph.loading")}
            </div>
          }
        >
          <ForceGraph2D
            ref={fgRef}
            width={size.w || undefined}
            height={size.h || undefined}
            graphData={visible}
            backgroundColor="rgba(0,0,0,0)"
            nodeRelSize={3}
            nodeVal={() => 1}
            nodeColor={(n: FGNodeAny) => typeColor(n.type, knownClasses)}
            nodeLabel={(n: FGNodeAny) => `${n.title}${n.type ? ` · ${n.type}` : ""}`}
            linkColor={(l: FGNodeAny) => (l.known ? pal.edgeIdle : pal.edgeBroken)}
            linkWidth={1}
            linkLabel={(l: FGNodeAny) => l.relation}
            linkDirectionalArrowLength={3}
            linkDirectionalArrowRelPos={0.92}
            cooldownTicks={120}
            d3VelocityDecay={0.3}
            onNodeHover={(n: FGNodeAny) => setHover(n ? n.path : null)}
            onEngineStop={() => {
              if (fittedRef.current) return;
              fittedRef.current = true;
              try { fgRef.current?.zoomToFit?.(400, 50); } catch { /* ignore */ }
            }}
            nodeCanvasObject={(n: FGNodeAny, ctx: CanvasRenderingContext2D, scale: number) => {
              const x = n.x ?? 0, y = n.y ?? 0;
              // Screen-constant radius so zoomToFit doesn't balloon small graphs.
              const r = (2.5 + Math.min(n.deg, 12) * 0.35) / scale;
              ctx.fillStyle = typeColor(n.type, knownClasses);
              ctx.beginPath();
              ctx.arc(x, y, r, 0, 2 * Math.PI);
              ctx.fill();
              // Outline untyped nodes: they are the ones the schema does not
              // describe yet, which is the whole point of this view.
              if (!n.type) {
                ctx.strokeStyle = "rgba(251,191,36,0.9)";
                ctx.lineWidth = 1 / scale;
                ctx.stroke();
              }
              if (hover === n.path || scale > 1.2) {
                ctx.font = `${10 / scale}px ui-sans-serif, system-ui, sans-serif`;
                ctx.fillStyle = "rgba(203,213,225,0.95)";
                ctx.textAlign = "center";
                ctx.fillText(n.title.slice(0, 18), x, y + r + 9 / scale);
              }
            }}
          />
        </Suspense>
      </div>

      {/* legend — each chip toggles its class, so the graph can be
          narrowed to one kind without a separate filter panel. */}
      <div className="flex flex-wrap gap-x-2 gap-y-1 text-[10px] text-fg-faint">
        {[...new Set(graph.nodes.map((n) => n.type).filter(Boolean))].map((type) => {
          const off = hiddenTypes.has(type as string);
          return (
            <button
              key={type}
              type="button"
              onClick={() => {
                setHiddenTypes((prev) => {
                  const next = new Set(prev);
                  if (next.has(type as string)) next.delete(type as string);
                  else next.add(type as string);
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-bg-hover ${
                off ? "opacity-35" : ""
              }`}
              title={off ? `Show ${type}` : `Hide ${type}`}
            >
              <span
                className="inline-block h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: typeColor(type, knownClasses) }}
              />
              <span className={off ? "line-through" : ""}>{type}</span>
            </button>
          );
        })}
        {hiddenTypes.size > 0 && (
          <button
            type="button"
            onClick={() => setHiddenTypes(new Set())}
            className="rounded px-1 py-0.5 text-fg-fainter hover:bg-bg-hover hover:text-fg-muted"
          >
            {t("graph.showAll")}
          </button>
        )}
        {graph.stats.untyped > 0 && (
          <span className="inline-flex items-center gap-1">
            <span
              className="inline-block h-1.5 w-1.5 rounded-full ring-1 ring-amber-400"
              style={{ backgroundColor: UNTYPED_COLOR }}
            />
            {t("ontology.untypedLegend", { n: graph.stats.untyped })}
          </span>
        )}
      </div>
    </div>
  );
}


// ─── Rolling Memory Control & Status Tab ──────────────────────────

interface RollingStatusData {
  config: {
    enabled: boolean;
    recentTurnsToKeep: number;
    journalReviewBytes: number;
    journalReviewCooldownMs: number;
    isUserCustom?: boolean;
  };
  today: {
    date: string;
    exists: boolean;
    title: string;
    status: string;
    sizeBytes: number;
    reviewBytes: number;
    reviewRequired: boolean;
  };
  pendingDrafts: Array<{
    date: string;
    title: string;
    sizeBytes: number;
    status: string;
  }>;
  running: boolean;
}

function RollingMemoryTab({
  onConsolidated,
  onOpenPage,
}: {
  onConsolidated?: () => void;
  onOpenPage?: (path: string) => void;
}) {
  const t = usePluginT("wiki");
  const [data, setData] = useState<RollingStatusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [msg, setMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Form states
  const [enabled, setEnabled] = useState(true);
  const [recentTurns, setRecentTurns] = useState(5);
  const [reviewBytes, setReviewBytes] = useState(16384);
  const [cooldownMin, setCooldownMin] = useState(60);
  const [savedFeedback, setSavedFeedback] = useState(false);

  const savingRef = useRef(false);
  const savedTimerRef = useRef<NodeJS.Timeout | null>(null);

  const fetchStatus = useCallback(() => {
    fetch(`${API_BASE}/rolling-status`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((res: RollingStatusData | null) => {
        if (res) {
          setData(res);
          if (!savingRef.current) {
            setEnabled(res.config.enabled);
            setRecentTurns(res.config.recentTurnsToKeep);
            setReviewBytes(res.config.journalReviewBytes);
            setCooldownMin(Math.round(res.config.journalReviewCooldownMs / 60000));
          }
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  useEffect(() => {
    fetchStatus();
    const id = setInterval(fetchStatus, data?.running ? 2000 : 6000);
    return () => clearInterval(id);
  }, [fetchStatus, data?.running]);

  const handleResetConfig = async () => {
    setResetting(true);
    setMsg(null);
    try {
      const res = await fetch(`${API_BASE}/rolling-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ reset: true }),
      });
      if (res.ok) {
        setMsg({ type: "success", text: t("rolling.resetSuccess") || "已恢复推荐默认配置" });
        fetchStatus();
      } else {
        setMsg({ type: "error", text: t("rolling.saveFailed") || "恢复默认失败" });
      }
    } catch (e) {
      setMsg({ type: "error", text: String(e) });
    } finally {
      setResetting(false);
    }
  };

  const handleUpdateConfig = async (patch: {
    enabled?: boolean;
    recentTurnsToKeep?: number;
    journalReviewBytes?: number;
    journalReviewCooldownMs?: number;
  }) => {
    // 1. Optimistic updates
    if (patch.enabled !== undefined) setEnabled(patch.enabled);
    if (patch.recentTurnsToKeep !== undefined) setRecentTurns(patch.recentTurnsToKeep);
    if (patch.journalReviewBytes !== undefined) setReviewBytes(patch.journalReviewBytes);
    if (patch.journalReviewCooldownMs !== undefined) setCooldownMin(Math.round(patch.journalReviewCooldownMs / 60000));

    if (data) {
      const nextReviewBytes = patch.journalReviewBytes ?? data.config.journalReviewBytes;
      setData({
        ...data,
        config: {
          ...data.config,
          ...patch,
          isUserCustom: true,
        },
        today: data.today ? {
          ...data.today,
          reviewBytes: nextReviewBytes,
          reviewRequired: data.today.sizeBytes >= nextReviewBytes,
        } : data.today,
      });
    }

    savingRef.current = true;
    setSaving(true);
    setMsg(null);

    try {
      const res = await fetch(`${API_BASE}/rolling-config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const json = await res.json();
        if (json.config && data) {
          setData((prev) => {
            if (!prev) return prev;
            const updatedReviewBytes = json.config.journalReviewBytes;
            return {
              ...prev,
              config: json.config,
              today: prev.today ? {
                ...prev.today,
                reviewBytes: updatedReviewBytes,
                reviewRequired: prev.today.sizeBytes >= updatedReviewBytes,
              } : prev.today,
            };
          });
        }
        setSavedFeedback(true);
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => {
          setSavedFeedback(false);
        }, 2000);
      } else {
        setMsg({ type: "error", text: t("rolling.saveFailed") || "保存配置失败" });
        fetchStatus();
      }
    } catch (e) {
      setMsg({ type: "error", text: String(e) });
      fetchStatus();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleConsolidate = async (period?: string, allDrafts?: boolean) => {
    setConsolidating(true);
    setMsg(null);
    try {
      const res = await fetch(`${API_BASE}/consolidate-journal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ period, allDrafts }),
      });
      if (res.ok) {
        const json = await res.json();
        setMsg({ type: "success", text: json.message || t("rolling.consolidateSuccess") || "日记已成功整理并定稿归档" });
        fetchStatus();
        onConsolidated?.();
      } else {
        setMsg({ type: "error", text: t("rolling.consolidateFailed") || "整理定稿操作失败" });
      }
    } catch (e) {
      setMsg({ type: "error", text: String(e) });
    } finally {
      setConsolidating(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="flex h-48 items-center justify-center text-xs text-fg-muted">
        <Loader2 size={16} className="animate-spin text-brand-400 mr-2" />
        <span>{t("rolling.loading") || "加载记忆配置与状态..."}</span>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex flex-col items-center justify-center h-48 gap-2 text-xs text-fg-muted p-4">
        <AlertTriangle size={20} className="text-amber-400" />
        <span>{t("rolling.loadFailed") || "加载状态失败，请重试"}</span>
        <button
          onClick={fetchStatus}
          className="mt-2 rounded-lg border border-border-subtle bg-bg-raised hover:bg-bg-hover text-fg-default px-3 py-1.5 text-xs transition-all flex items-center gap-1.5"
        >
          <RefreshCw size={12} />
          <span>{t("panel.refreshTitle") || "重试"}</span>
        </button>
      </div>
    );
  }

  const today = data.today;
  const sizeKb = today ? (today.sizeBytes / 1024).toFixed(1) : "0";
  const limitKb = today ? (today.reviewBytes / 1024).toFixed(1) : "16";
  const ratio = today && today.reviewBytes > 0 ? Math.min(100, Math.round((today.sizeBytes / today.reviewBytes) * 100)) : 0;

  return (
    <div className="space-y-4 p-4 text-xs text-fg-default">
      {/* ── Header Overview ── */}
      <div className="flex items-center gap-3 rounded-xl bg-bg-raised/70 border border-border-subtle p-3.5">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10 text-brand-400">
          <Zap size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-fg-default">{t("rolling.title") || "自动记忆与对话整理"}</span>
            <span className={"rounded-full px-2 py-0.5 text-[10px] font-medium " + (data.config.enabled ? "bg-emerald-500/15 text-emerald-400" : "bg-neutral-500/15 text-neutral-400")}>
              {data.config.enabled ? (t("rolling.enabled") || "已启用") : (t("rolling.disabled") || "已停用")}
            </span>

          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-fg-muted">
            {t("rolling.desc") || "自动将历史长对话浓缩为每日工作日记，长对话不卡顿、关键历史记忆不丢失。"}
          </p>
        </div>
      </div>

      {msg && (
        <div className={"flex items-center gap-2 rounded-lg px-3 py-2 text-xs " + (msg.type === "success" ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20" : "bg-rose-500/10 text-rose-400 border border-rose-500/20")}>
          {msg.type === "success" ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
          <span>{msg.text}</span>
        </div>
      )}

      {/* ── Card 1: Today Journal Status ── */}
      <div className="rounded-xl bg-bg-raised/50 border border-border-subtle p-3.5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Calendar size={14} className="text-brand-400" />
            <span className="font-semibold text-fg-default">{t("rolling.todayStatus") || "今日日记状态"}</span>
            <span className="text-fg-fainter font-mono text-[11px]">({today?.date})</span>
          </div>
          {today?.exists ? (
            <span className={"rounded-full px-2 py-0.5 text-[10px] font-medium " + (today.status === "draft" ? "bg-amber-500/15 text-amber-400" : "bg-emerald-500/15 text-emerald-400")}>
              {today.status === "draft" ? (t("rolling.draftBadge") || "记录中 (草稿)") : (t("rolling.activeBadge") || "已定稿归档")}
            </span>
          ) : (
            <span className="text-fg-fainter text-[11px]">{t("rolling.noJournal") || "今日暂无日记"}</span>
          )}
        </div>

        {today?.exists && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] text-fg-muted">
              <span>{t("rolling.currentSize") || "当前大小"}: <strong className="text-fg-default font-mono">{sizeKb} KB</strong> / {t("rolling.threshold") || "精炼上限"}: {limitKb} KiB</span>
              <span className="font-mono text-fg-fainter">{ratio}%</span>
            </div>
            {/* Progress Bar */}
            <div className="h-1.5 w-full rounded-full bg-bg-hover overflow-hidden">
              <div
                className={"h-full transition-all duration-300 " + (ratio >= 100 ? "bg-amber-500" : "bg-brand-500")}
                style={{ width: `${Math.min(100, ratio)}%` }}
              />
            </div>
            {ratio >= 100 && today.status === "draft" && (
              <div className="rounded-md bg-amber-500/10 border border-amber-500/20 px-2.5 py-1.5 text-[11px] text-amber-400 flex items-center gap-1.5">
                <AlertTriangle size={12} className="shrink-0" />
                <span>{t("rolling.needReviewPrompt", { limitKb }) || "日记篇幅已达到建议上限，系统下次记录时将自动合并重复内容并精简。"}</span>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          {today?.exists && (
            <>
              {today.status === "draft" && (
                <button
                  onClick={() => handleConsolidate(today.date)}
                  disabled={consolidating}
                  className="rounded-lg border border-brand-500/30 bg-brand-500/10 hover:bg-brand-500/20 text-brand-400 px-3 py-1.5 text-xs font-medium transition-all disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Zap size={12} className={consolidating ? "animate-spin" : ""} />
                  <span>{consolidating ? (t("rolling.consolidating") || "正在整理精炼...") : (t("rolling.consolidateNow") || "立即精炼定稿")}</span>
                </button>
              )}
              <button
                onClick={() => onOpenPage?.(`journal/daily/${today.date}`)}
                className="rounded-lg border border-border-subtle hover:bg-bg-hover text-fg-muted hover:text-fg-default px-3 py-1.5 text-xs transition-all"
              >
                {t("rolling.viewToday") || "查看今日日记"}
              </button>
            </>
          )}
          <button
            onClick={fetchStatus}
            className="ml-auto rounded-lg border border-border-subtle hover:bg-bg-hover text-fg-fainter hover:text-fg-default p-1.5 transition-all"
            title={t("panel.refreshTitle") || "刷新状态"}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* ── Card 2: Pending Drafts Watchdog ── */}
      <div className="rounded-xl bg-bg-raised/50 border border-border-subtle p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock size={14} className="text-amber-400" />
            <span className="font-semibold text-fg-default">{t("rolling.watchdog") || "往期日记归档状态"}</span>
          </div>
          {data?.pendingDrafts && data.pendingDrafts.length > 0 && (
            <button
              onClick={() => handleConsolidate(undefined, true)}
              disabled={consolidating}
              className="rounded-md border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 px-2 py-0.5 text-[11px] font-medium transition-all"
            >
              {t("rolling.reconcileAll") || "一键全部定稿"}
            </button>
          )}
        </div>

        {data?.pendingDrafts && data.pendingDrafts.length > 0 ? (
          <div className="space-y-1.5">
            <p className="text-[11px] text-fg-muted">
              {t("rolling.pendingCountDesc", { count: data.pendingDrafts.length }) || "发现往期草稿日记，建议及时定稿以保持记忆整洁。"}
            </p>
            <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
              {data.pendingDrafts.map((d) => (
                <div key={d.date} className="flex items-center justify-between rounded-lg bg-bg-default px-2.5 py-1.5 border border-border-subtle">
                  <button
                    type="button"
                    onClick={() => onOpenPage?.(`journal/daily/${d.date}`)}
                    className="truncate min-w-0 pr-2 text-left hover:underline cursor-pointer group"
                    title={t("rolling.viewDraft") || "查看草稿"}
                  >
                    <span className="font-mono text-[11px] text-fg-default group-hover:text-brand-400">{d.date}</span>
                    <span className="ml-2 text-[10px] text-fg-fainter">({(d.sizeBytes / 1024).toFixed(1)} KB)</span>
                  </button>
                  <button
                    onClick={() => handleConsolidate(d.date)}
                    disabled={consolidating}
                    className="shrink-0 rounded px-2 py-0.5 text-[10px] font-medium bg-brand-500/10 text-brand-400 hover:bg-brand-500/20 transition-all"
                  >
                    {t("rolling.finalize") || "定稿"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-emerald-400 text-[11px] py-1">
            <CheckCircle2 size={13} />
            <span>{t("rolling.allSettled") || "所有往期日记均已整理定稿，历史记忆运转正常"}</span>
          </div>
        )}
      </div>

      {/* ── Card 3: Configuration Settings ── */}
      <div className="rounded-xl bg-bg-raised/50 border border-border-subtle p-3.5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-fg-default">
            <Sliders size={14} className="text-brand-400" />
            <span>{t("rolling.configTitle") || "记忆与整理参数配置"}</span>
          </div>
          <div className="flex items-center gap-1.5">
            {saving ? (
              <span className="flex items-center gap-1 text-[10px] text-brand-400 font-normal">
                <Loader2 size={10} className="animate-spin" />
                <span>{t("rolling.saving") || "保存中..."}</span>
              </span>
            ) : savedFeedback ? (
              <span className="flex items-center gap-1 text-[10px] text-emerald-400 font-normal">
                <Check size={10} />
                <span>{t("rolling.autoSaved") || "已即时生效"}</span>
              </span>
            ) : null}
            <span className={"rounded-full px-2 py-0.5 text-[10px] font-medium " + (data.config.isUserCustom ? "bg-amber-500/15 text-amber-400 border border-amber-500/30" : "bg-neutral-500/15 text-fg-muted")}>
              {data.config.isUserCustom ? (t("rolling.userCustom") || "个人设置") : (t("rolling.systemDefault") || "系统推荐")}
            </span>
            {data.config.isUserCustom && (
              <button
                type="button"
                onClick={handleResetConfig}
                disabled={resetting || saving}
                className="rounded px-1.5 py-0.5 text-[10px] text-fg-muted hover:text-fg-default hover:bg-bg-hover transition-all border border-border-subtle flex items-center gap-1"
                title={t("rolling.resetDefault") || "恢复系统默认"}
              >
                {resetting && <Loader2 size={10} className="animate-spin" />}
                <span>{t("rolling.resetDefault") || "恢复默认"}</span>
              </button>
            )}
          </div>
        </div>
        <div className="text-[11px] text-fg-fainter leading-relaxed">
          {t("rolling.scopeHint") || "当前使用推荐默认设置。更改任意选项将自动保存并立即对您的会话生效。"}
        </div>

        <div className="space-y-3 pt-1">
          {/* Enabled toggle */}
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-fg-default text-[12px]">{t("rolling.enableTitle") || "启用自动记忆（工作日记）"}</div>
              <div className="text-[11px] text-fg-fainter">{t("rolling.enableDesc")}</div>
            </div>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => handleUpdateConfig({ enabled: e.target.checked })}
              className="h-4 w-4 rounded border-border-subtle text-brand-500 focus:ring-brand-500/20 cursor-pointer"
            />
          </div>

          {/* Recent Turns */}
          <div className="flex items-center justify-between pt-1">
            <div>
              <div className="font-medium text-fg-default text-[12px]">{t("rolling.recentTurns") || "保留最近对话原文"}</div>
              <div className="text-[11px] text-fg-fainter">{t("rolling.recentTurnsDesc")}</div>
            </div>
            <select
              value={recentTurns}
              onChange={(e) => handleUpdateConfig({ recentTurnsToKeep: Number(e.target.value) })}
              className="rounded-lg border border-border-subtle bg-bg-default px-2.5 py-1 text-xs text-fg-default focus:border-brand-500 focus:outline-none"
            >
              <option value={3}>{t("rolling.turnOption3") || "3 轮 (轻量省流量)"}</option>
              <option value={5}>{t("rolling.turnOption5") || "5 轮 (标准推荐，平衡流畅与连贯)"}</option>
              <option value={8}>{t("rolling.turnOption8") || "8 轮 (更多上下文)"}</option>
              <option value={10}>{t("rolling.turnOption10") || "10 轮 (完整全景)"}</option>
            </select>
          </div>

          {/* Review Threshold Bytes */}
          <div className="flex items-center justify-between pt-1">
            <div>
              <div className="font-medium text-fg-default text-[12px]">{t("rolling.reviewThreshold") || "单日日记大小上限"}</div>
              <div className="text-[11px] text-fg-fainter">{t("rolling.reviewThresholdDesc")}</div>
            </div>
            <div className="flex items-center gap-1">
              {[12288, 16384, 20480].map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => handleUpdateConfig({ journalReviewBytes: b })}
                  className={"rounded px-2 py-0.5 text-[11px] font-medium border transition-all " + (reviewBytes === b ? "border-brand-500 bg-brand-500/15 text-brand-400" : "border-border-subtle text-fg-muted hover:bg-bg-hover")}
                >
                  {b / 1024}K
                </button>
              ))}
            </div>
          </div>

          {/* Cooldown */}
          <div className="flex items-center justify-between pt-1">
            <div>
              <div className="font-medium text-fg-default text-[12px]">{t("rolling.cooldown") || "自动精炼最小间隔"}</div>
              <div className="text-[11px] text-fg-fainter">{t("rolling.cooldownDesc")}</div>
            </div>
            <select
              value={cooldownMin}
              onChange={(e) => handleUpdateConfig({ journalReviewCooldownMs: Number(e.target.value) * 60000 })}
              className="rounded-lg border border-border-subtle bg-bg-default px-2.5 py-1 text-xs text-fg-default focus:border-brand-500 focus:outline-none"
            >
              <option value={30}>{t("rolling.min30") || "30 分钟"}</option>
              <option value={60}>{t("rolling.min60") || "60 分钟 (推荐)"}</option>
              <option value={120}>{t("rolling.min120") || "120 分钟"}</option>
            </select>
          </div>
        </div>
      </div>
    </div>
  );
}

function IndexingTab({ onIndexed }: { onIndexed?: () => void }) {
  const t = usePluginT("wiki");
  const dateLoc = useDateLocale();
  const { Modal } = useUiPrimitives();
  const [kbStatus, setKbStatus] = useState<KbStatus | null>(null);
  const [sessionStatus, setSessionStatus] = useState<{ running: boolean; progress: number; indexedDays: number; totalDays: number; pendingDays: number } | null>(null);
  const [embStatus, setEmbStatus] = useState<EmbeddingStatus | null>(null);
  const [coverage, setCoverage] = useState<CoverageStatus | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [filling, setFilling] = useState(false);
  const [reindexMsg, setReindexMsg] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [abortMsg, setAbortMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const nav = useChatNav();

  const fetchStatus = useCallback(() => {
    Promise.all([
      fetch(`${API_BASE}/kb/status`, { credentials: "include" }).then((r) => r.json()).catch(() => null),
      fetch(`${API_BASE}/status`, { credentials: "include" }).then((r) => r.json()).catch(() => null),
      fetch(`${API_BASE}/embedding-status`, { credentials: "include" }).then((r) => r.json()).catch(() => null),
      fetch(`${API_BASE}/coverage`, { credentials: "include" }).then((r) => r.json()).catch(() => null),
    ]).then(([kb, wiki, emb, cov]: [KbStatus | null, { running?: boolean; progress?: number; indexedDays?: number; totalDays?: number; pendingDays?: number } | null, EmbeddingStatus | null, CoverageStatus | null]) => {
      setKbStatus(kb);
      setSessionStatus(wiki ? { running: !!wiki.running, progress: wiki.progress ?? 0, indexedDays: wiki.indexedDays ?? 0, totalDays: wiki.totalDays ?? 0, pendingDays: wiki.pendingDays ?? 0 } : null);
      setEmbStatus(emb);
      setCoverage(cov);
      const isRunning = !!wiki?.running || false;
      setRunning(isRunning);
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    fetchStatus();
    const id = setInterval(fetchStatus, running ? 2000 : 8000);
    return () => clearInterval(id);
  }, [fetchStatus, running]);


  /** Cancel whatever wiki background job is running for this user —
   *  record, audit or knowledge-base scan. The server aborts all three
   *  and reports which ones were live, so the UI can tell "stopping"
   *  from "there was nothing to stop" instead of going quiet. */
  const abortRun = async () => {
    setStopping(true);
    setAbortMsg(null);
    try {
      const r = await fetch(`${API_BASE}/kb/scan/abort`, {
        method: "POST",
        credentials: "include",
      });
      if (!r.ok) {
        setAbortMsg(t("indexing.stopFailed"));
        return;
      }
      const body = (await r.json()) as { ok?: boolean; aborted?: string[] };
      if (!body.ok) {
        // Nothing was registered as running: the status poll was showing
        // a job that had already finished. Say so rather than leave the
        // button looking inert.
        setAbortMsg(t("indexing.nothingToStop"));
        fetchStatus();
        return;
      }
      setAbortMsg(t("indexing.aborting"));
      // The worker honours the signal asynchronously; give the status
      // poll a moment to observe the cleared flag.
      setTimeout(() => {
        fetchStatus();
        setAbortMsg(null);
      }, 800);
    } catch {
      setAbortMsg(t("indexing.stopFailed"));
    } finally {
      setStopping(false);
    }
  };

  const triggerUpdate = () => {
    setRunning(true);
    // Fire session record + KB scan only; embedding reindex is manual via its own button
    Promise.all([
      fetch(`${API_BASE}/record`, {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: nav.viewingSessionId ?? null }),
      }).catch(() => null),
      fetch(`${API_BASE}/kb/scan`, { method: "POST", credentials: "include" }).catch(() => null),
    ]).then(() => {
      setTimeout(() => {
        fetchStatus();
        onIndexed?.();
      }, 1500);
    });
  };

  const isIdle = !running && !sessionStatus?.running;
  const hasPendingKb = (kbStatus?.pendingFiles ?? 0) > 0;
  const hasWork = hasPendingKb || isIdle; // always allow session record

  // Compute overall progress percentage for the header ring
  const sessionPct = sessionStatus ? Math.round(sessionStatus.progress * 100) : 0;
  const embPct = embStatus?.enabled && embStatus.totalPages > 0
    ? Math.round((embStatus.indexed / embStatus.totalPages) * 100) : 0;

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-4 text-xs">
      {/* ── Header: overall status + update button ── */}
      <div className="flex items-center gap-3 mb-5">
        {/* Circular progress ring */}
        <div className="relative shrink-0 w-11 h-11">
          <svg viewBox="0 0 36 36" className="w-full h-full -rotate-90">
            <circle cx="18" cy="18" r="15" fill="none" strokeWidth="3" className="stroke-bg-raised" />
            <circle cx="18" cy="18" r="15" fill="none" strokeWidth="3"
              className={running ? "stroke-brand-400" : "stroke-green-500"}
              strokeDasharray={`${sessionPct * 0.94} 94`}
              strokeLinecap="round"
            />
          </svg>
          <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-fg-default">
            {sessionPct}%
          </span>
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-semibold text-fg-default">{t("indexing.status")}</div>
          <div className="text-xs text-fg-muted mt-0.5">
            {running ? t("indexing.statusUpdating") : sessionStatus?.totalDays
              ? t("indexing.statusSummary", { indexed: sessionStatus.indexedDays, total: sessionStatus.totalDays })
              : t("indexing.noSessions")}
          </div>
        </div>
        <button
          onClick={triggerUpdate}
          disabled={running || !isIdle}
          className={
            "shrink-0 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all border " +
            (running
              ? "border-brand-500/30 bg-brand-500/5 text-brand-400 cursor-wait"
              : "border-border-subtle text-fg-muted hover:text-fg-default hover:bg-bg-hover")
          }
        >
          {running ? (
            <span className="flex items-center gap-1.5">
              <RefreshCw size={13} className="animate-spin" />
              {stopping ? t("indexing.stopping") : t("indexing.updatingBtn")}
            </span>
          ) : (
            <span className="flex items-center gap-1.5">
              <RefreshCw size={13} />
              {t("indexing.updateWiki")}
            </span>
          )}
        </button>

        {/* Cancel sits beside the status button rather than replacing
            it: the scan covers both session records and the knowledge
            base, and the user may want to stop without losing sight of
            the progress readout. */}
        {running && (
          <button
            onClick={() => void abortRun()}
            disabled={stopping}
            className="shrink-0 rounded-lg border border-rose-700/50 px-3 py-1.5 text-xs font-medium text-rose-300 transition-all hover:bg-rose-950/40 disabled:opacity-50"
          >
            <span className="flex items-center gap-1.5">
              <Square size={11} />
              {stopping ? t("indexing.stopping") : t("indexing.stop")}
            </span>
          </button>
        )}
      </div>

      {/* ── Cards ── */}
      <div className="space-y-3">

        {/* ① Session records */}
        <div className="rounded-xl bg-bg-raised/50 p-3.5 space-y-2.5">
          <div className="flex items-center gap-2">
            <div className="flex items-center justify-center w-7 h-7 rounded-lg bg-brand-500/10">
              <Notebook size={14} className="text-brand-400" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-fg-default">{t("indexing.sessions")}</div>
            </div>
            <span className={"text-xs px-2 py-0.5 rounded-full font-medium " +
              (sessionStatus?.running
                ? "bg-brand-500/10 text-brand-400"
                : sessionStatus && sessionStatus.pendingDays > 0
                  ? "bg-amber-500/10 text-amber-500"
                  : "bg-green-500/10 text-green-500")}>
              {sessionStatus?.running ? t("indexing.recording") : sessionStatus && sessionStatus.pendingDays > 0 ? t("indexing.pendingDays", { n: sessionStatus.pendingDays }) : t("indexing.done")}
            </span>
          </div>
          {sessionStatus && sessionStatus.totalDays > 0 && (<>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-green-500 font-medium">{sessionStatus.indexedDays}</span>
              <span className="text-fg-fainter">/</span>
              <span className="text-fg-muted">{t("indexing.days", { n: sessionStatus.totalDays })}</span>
            </div>
            <div className="h-1.5 rounded-full bg-bg-default overflow-hidden">
              <div
                className={"h-full rounded-full transition-all duration-700 " + (sessionStatus.running ? "bg-brand-400" : "bg-green-500")}
                style={{ width: `${sessionPct}%` }}
              />
            </div>
          </>)}
          {sessionStatus && sessionStatus.totalDays === 0 && (
            <div className="text-xs text-fg-muted">{t("indexing.sessionsDesc")}</div>
          )}
        </div>

        {/* ② Knowledge base */}
        <div className="rounded-xl bg-bg-raised/50 p-3.5 space-y-2.5">
          <div className="flex items-center gap-2">
            <div className="flex items-center justify-center w-7 h-7 rounded-lg bg-brand-500/10">
              <FileText size={14} className="text-brand-400" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-fg-default">{t("indexing.kb")}</div>
            </div>
            <span className={"text-xs px-2 py-0.5 rounded-full font-medium " +
              (running && hasPendingKb
                ? "bg-brand-500/10 text-brand-400"
                : (kbStatus?.pendingFiles ?? 0) > 0
                  ? "bg-amber-500/10 text-amber-500"
                  : "bg-green-500/10 text-green-500")}>
              {running && hasPendingKb ? t("indexing.scanningKb") : (kbStatus?.pendingFiles ?? 0) > 0 ? t("indexing.pendingKbFiles", { n: kbStatus!.pendingFiles }) : t("indexing.done")}
            </span>
          </div>
          {loading ? (
            <div className="text-xs text-fg-fainter">{t("indexing.loading")}</div>
          ) : kbStatus && kbStatus.totalFiles > 0 ? (<>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-green-500 font-medium">{kbStatus.indexedFiles}</span>
              <span className="text-fg-fainter">/</span>
              <span className="text-fg-muted">{t("indexing.kbFiles", { n: kbStatus.totalFiles })}</span>
            </div>
            <div className="h-1.5 rounded-full bg-bg-default overflow-hidden">
              <div
                className="h-full bg-green-500 rounded-full transition-all duration-700"
                style={{ width: `${kbStatus.totalFiles > 0 ? Math.round((kbStatus.indexedFiles / kbStatus.totalFiles) * 100) : 0}%` }}
              />
            </div>
            {kbStatus.lastScanAt && (
              <div className="text-xs text-fg-fainter">{t("indexing.lastScan", { time: new Date(kbStatus.lastScanAt).toLocaleString(dateLoc) })}</div>
            )}
          </>) : (
            <div className="text-xs text-fg-muted">{t("indexing.kbPlaceholder")}</div>
          )}
        </div>

        {/* ④ Semantic search / Embedding */}
        <div className="rounded-xl bg-bg-raised/50 p-3.5 space-y-2.5">
          <div className="flex items-center gap-2">
            <div className={"flex items-center justify-center w-7 h-7 rounded-lg " +
              (embStatus?.enabled ? "bg-brand-500/10" : "bg-bg-default")}>
              <Sparkles size={14} className={embStatus?.enabled ? "text-brand-400" : "text-fg-fainter"} />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-medium text-fg-default">{t("indexing.semanticSearch")}</div>
            </div>
            {/* Reindex action — inline in header */}
            <button
              onClick={() => {
                if (!embStatus?.enabled) return;
                setReindexing(true);
                setReindexMsg(null);
                fetch(`${API_BASE}/reindex`, { method: "POST", credentials: "include" })
                  .then((r) => r.json())
                  .then((body: { indexed?: number; total?: number; error?: string }) => {
                    setReindexMsg(body.error
                      ? `❌ ${body.error}`
                      : t("indexing.reindexDone", { indexed: body.indexed ?? 0, total: body.total ?? 0 }));
                    fetchStatus();
                    onIndexed?.();
                  })
                  .catch((e: unknown) => setReindexMsg(`❌ ${e instanceof Error ? e.message : String(e)}`))
                  .finally(() => setReindexing(false));
              }}
              disabled={reindexing || !embStatus?.enabled}
              className={
                "inline-flex items-center gap-1 text-xs transition-colors " +
                (!embStatus?.enabled
                  ? "text-fg-fainter cursor-not-allowed"
                  : reindexing
                    ? "text-brand-400 cursor-wait"
                    : "text-fg-muted hover:text-fg-default cursor-pointer")
              }
            >
              <RefreshCw size={10} className={reindexing ? "animate-spin" : ""} />
              {reindexing ? t("indexing.reindexing") : t("indexing.rebuild")}
            </button>
            <span className={"text-xs px-2 py-0.5 rounded-full font-medium " +
              (embStatus?.enabled ? "bg-green-500/10 text-green-500" : "bg-bg-default text-fg-fainter")}>
              {embStatus?.enabled ? t("indexing.enabled") : t("indexing.notConfigured")}
            </span>
          </div>
          {embStatus?.enabled ? (<>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-green-500 font-medium">{coverage?.indexed ?? embStatus.indexed}</span>
              <span className="text-fg-fainter">/</span>
              <span className="text-fg-muted">{t("indexing.pages", { n: coverage?.total ?? embStatus.totalPages })}</span>
              {(coverage?.missing?.length ?? 0) > 0 && (
                <span className="text-amber-500 ml-1">{t("indexing.pendingPages", { n: coverage!.missing!.length })}</span>
              )}
              {(coverage?.missing?.length ?? 0) > 0 && (
                <button
                  onClick={() => {
                    setFilling(true);
                    setReindexMsg(null);
                    fetch(`${API_BASE}/fill-gaps`, { method: "POST", credentials: "include" })
                      .then((r) => r.json())
                      .then((body: { indexed?: number; skipped?: number; pending?: number; error?: string }) => {
                        setReindexMsg(body.error
                          ? `❌ ${body.error}`
                          : t("indexing.fillDone", { indexed: body.indexed ?? 0 }));
                        fetchStatus();
                        onIndexed?.();
                      })
                      .catch((e: unknown) => setReindexMsg(`❌ ${e instanceof Error ? e.message : String(e)}`))
                      .finally(() => setFilling(false));
                  }}
                  disabled={filling || reindexing}
                  className={
                    "ml-auto inline-flex items-center gap-1 text-xs transition-colors " +
                    (filling ? "text-brand-400 cursor-wait" : "text-fg-muted hover:text-fg-default")
                  }
                >
                  <Plus size={10} className={filling ? "animate-spin" : ""} />
                  {filling ? t("indexing.filling") : t("indexing.fillGaps", { n: coverage!.missing!.length })}
                </button>
              )}
            </div>
            {(coverage?.total ?? embStatus.totalPages) > 0 && (
              <div className="h-1.5 rounded-full bg-bg-default overflow-hidden">
                <div className="h-full bg-green-500 rounded-full transition-all duration-700" style={{ width: `${embPct}%` }} />
              </div>
            )}
            <div className="text-xs text-fg-fainter">{embStatus.model}</div>
          </>) : (
            <div className="text-xs text-fg-muted">
              {t("indexing.embNotConfigured")}
            </div>
          )}
          {reindexMsg && <div className="text-xs text-fg-muted">{reindexMsg}</div>}
        </div>
      </div>
    </div>
  );
}


// ─── graph view (react-force-graph-2d, lazy-loaded) ─────────────

interface GraphNode { path: string; section: string; title: string; type?: string }
interface GraphEdge { from: string; to: string }

// Colours follow the ontology type, matching every other view. The section
// table this replaced keyed on entities/concepts/topics, which no longer
// exist as directories, so most nodes had been falling back to grey.
const JOURNAL_COLOR = "#64748b";
const SOURCE_COLOR = "#94a3b8";

function nodeColor(node: { section: string; type?: string }): string {
  if (node.type) return classColor(node.type);
  if (node.section.startsWith("journal/")) return JOURNAL_COLOR;
  if (node.section === "sources") return SOURCE_COLOR;
  return UNTYPED_COLOR;
}

type FGNode = GraphNode & { id: string; deg: number };
type FGLink = { source: string; target: string };
// The lib types nodes loosely (NodeObject); accessor params come in as
// that shape, so we take `any` and cast to FGNode inside.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type FGNodeAny = any;

function WikiGraphView({
  onOpen,
  selected,
  reloadKey,
}: {
  onOpen: (path: string) => void;
  selected: string | null;
  reloadKey: number;
}) {
  const t = usePluginT("wiki");
  const [data, setData] = useState<{ nodes: FGNode[]; links: FGLink[] }>({ nodes: [], links: [] });
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fgRef = useRef<any>(null);
  const fittedRef = useRef(false);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  // Clicked node awaiting confirmation (don't navigate on a stray click;
  // show a small card with an Open button first).
  const [picked, setPicked] = useState<{
    path: string;
    title: string;
    section: string;
    type?: string;
    sx: number;
    sy: number;
  } | null>(null);
  // Class filter for this view. Empty = show everything.
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(new Set());

  // Filtering removes nodes AND every edge touching them, so the layout
  // never settles around points that are not drawn.
  const visible = useMemo(() => {
    if (hiddenTypes.size === 0) return data;
    const keyOf = (n: FGNode): string => n.type ?? (n.section.startsWith("journal/") ? "journal" : n.section);
    const nodes = data.nodes.filter((n) => !hiddenTypes.has(keyOf(n)));
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      links: data.links.filter(
        (l: { source: string | FGNode; target: string | FGNode }) => {
          const src = typeof l.source === "string" ? l.source : l.source.id;
          const dst = typeof l.target === "string" ? l.target : l.target.id;
          return ids.has(src) && ids.has(dst);
        },
      ),
    };
  }, [data, hiddenTypes]);

  // Adjacency: focus id -> set of neighbour ids (incl. itself). Used to
  // highlight a picked node + its neighbours + their links, dimming the
  // rest.
  const adjacency = useMemo(() => {
    const m = new Map<string, Set<string>>();
    const add = (a: string, b: string) => {
      (m.get(a) ?? m.set(a, new Set([a])).get(a)!).add(b);
    };
    for (const l of data.links) {
      add(l.source, l.target);
      add(l.target, l.source);
    }
    return m;
  }, [data.links]);
  const focusSet = picked ? adjacency.get(picked.path) ?? new Set([picked.path]) : null;
  // Normalise a link endpoint (object after sim, or raw id before).
  const endId = (e: unknown): string =>
    typeof e === "string" ? e : ((e as { id?: string })?.id ?? "");

  // Loosen the layout: stronger repulsion + longer links so nodes
  // spread out (default clumps them, which is what made the graph a
  // ball of overlapping circles).
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg || data.nodes.length === 0) return;
    try {
      fg.d3Force("charge")?.strength(-220);
      fg.d3Force("link")?.distance(70);
      fg.d3ReheatSimulation?.();
    } catch { /* ref API not ready */ }
    // Fallback fit in case onEngineStop already fired / never fires.
    const t = setTimeout(() => {
      if (fittedRef.current) return;
      fittedRef.current = true;
      try { fgRef.current?.zoomToFit?.(400, 60); } catch { /* ref not ready */ }
    }, 700);
    return () => clearTimeout(t);
  }, [data]);

  useEffect(() => {
    setPicked(null);
    fittedRef.current = false; // re-fit after a reload
    fetch(`${API_BASE}/graph`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((g: { nodes: GraphNode[]; edges: GraphEdge[] }) => {
        const deg: Record<string, number> = {};
        for (const e of g.edges ?? []) {
          deg[e.from] = (deg[e.from] ?? 0) + 1;
          deg[e.to] = (deg[e.to] ?? 0) + 1;
        }
        setData({
          nodes: (g.nodes ?? []).map((n) => ({ ...n, id: n.path, deg: deg[n.path] ?? 0 })),
          links: (g.edges ?? []).map((e) => ({ source: e.from, target: e.to })),
        });
      })
      .catch(() => setData({ nodes: [], links: [] }));
  }, [reloadKey]);

  // Track container size so the canvas fills the panel.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden">
      {data.nodes.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center text-fg-fainter">
          <Share2 size={28} className="mb-2 opacity-30" />
          <span className="text-xs">{t("graph.empty")}</span>
        </div>
      ) : (
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-xs text-fg-fainter">
              {t("graph.loading")}
            </div>
          }
        >
          <ForceGraph2D
            ref={fgRef}
            width={size.w || undefined}
            height={size.h || undefined}
            graphData={visible}
            backgroundColor="rgba(0,0,0,0)"
            nodeRelSize={NODE_R}
            // Keep areas modest: radius grows slowly with degree so a
            // hub doesn't balloon over everything (nodeVal is AREA).
            nodeVal={() => 1}
            linkColor={(l: FGNodeAny) => {
              if (!focusSet) return "rgba(148,163,184,0.22)";
              const a = endId((l as { source: unknown }).source);
              const b = endId((l as { target: unknown }).target);
              const on = focusSet.has(a) && focusSet.has(b) && (a === picked!.path || b === picked!.path);
              return on ? "rgba(96,165,250,0.9)" : "rgba(148,163,184,0.06)";
            }}
            linkWidth={(l: FGNodeAny) => {
              if (!focusSet) return 1;
              const a = endId((l as { source: unknown }).source);
              const b = endId((l as { target: unknown }).target);
              return focusSet.has(a) && focusSet.has(b) && (a === picked!.path || b === picked!.path) ? 2 : 1;
            }}
            linkDirectionalParticles={0}
            cooldownTicks={140}
            d3VelocityDecay={0.3}
            onNodeClick={(n: FGNodeAny) => {
              const nn = n as FGNode & { x?: number; y?: number };
              // Convert graph coords → screen (container-relative) so the
              // popover sits next to the clicked node.
              let sx = size.w / 2, sy = size.h / 2;
              try {
                const p = fgRef.current?.graph2ScreenCoords?.(nn.x ?? 0, nn.y ?? 0);
                if (p) { sx = p.x; sy = p.y; }
              } catch { /* fall back to centre */ }
              setPicked({
                path: nn.path,
                title: nn.title,
                section: nn.section,
                ...(nn.type ? { type: nn.type } : {}),
                sx,
                sy,
              });
            }}
            onBackgroundClick={() => setPicked(null)}
            onEngineStop={() => {
              // Fit the whole graph into view once the layout settles, so
              // the initial zoom isn't blown up (few/spread nodes made
              // the first render look like giant circles).
              if (!fittedRef.current) {
                fittedRef.current = true;
                try { fgRef.current?.zoomToFit?.(400, 60); } catch { /* ref not ready */ }
              }
            }}
            nodePointerAreaPaint={(n: FGNodeAny, color: string, ctx: CanvasRenderingContext2D) => {
              const nn = n as FGNode & { x?: number; y?: number };
              ctx.fillStyle = color;
              ctx.beginPath();
              ctx.arc(nn.x ?? 0, nn.y ?? 0, nodeRadius(nn.deg), 0, 2 * Math.PI);
              ctx.fill();
            }}
            nodeCanvasObject={(n: FGNodeAny, ctx: CanvasRenderingContext2D, scale: number) => {
              const nn = n as FGNode & { x?: number; y?: number };
              const x = nn.x ?? 0, y = nn.y ?? 0;
              // Screen-constant radius: divide the target screen size by
              // the zoom so nodes stay ~the same pixel size regardless of
              // how far zoomToFit zoomed in (few nodes = high zoom, which
              // otherwise made the circles huge).
              const r = nodeRadius(nn.deg) / scale;
              const isPicked = nn.id === picked?.path;
              const isSel = nn.id === selected || isPicked;
              const inFocus = !focusSet || focusSet.has(nn.id);
              // node circle — dim nodes outside the focused neighbourhood.
              ctx.beginPath();
              ctx.arc(x, y, r, 0, 2 * Math.PI);
              ctx.fillStyle = nodeColor(nn);
              ctx.globalAlpha = inFocus ? (isPicked ? 1 : 0.92) : 0.12;
              ctx.fill();
              ctx.globalAlpha = 1;
              if (isSel) {
                ctx.strokeStyle = "#fff";
                ctx.lineWidth = 2 / scale;
                ctx.stroke();
              }
              // label BELOW the node, centered — shown when zoomed in, the
              // graph is small, or the node is in the focused set.
              if (inFocus && (scale > 1.1 || data.nodes.length <= 25 || (focusSet && focusSet.has(nn.id)))) {
                const label = nn.title.length > 22 ? nn.title.slice(0, 22) + "…" : nn.title;
                const fs = Math.max(9 / scale, 2.5);
                ctx.font = `${fs}px sans-serif`;
                ctx.textAlign = "center";
                ctx.textBaseline = "top";
                ctx.fillStyle = isSel ? "rgba(226,232,240,0.95)" : "rgba(148,163,184,0.85)";
                ctx.fillText(label, x, y + r + 1.5 / scale);
              }
            }}
          />
        </Suspense>
      )}
      {/* click-to-open popover */}
      {picked && (
        <div
          className="absolute z-10 w-56 -translate-x-1/2 rounded-lg border border-border-default bg-bg-overlay p-2.5 shadow-lg"
          style={{
            left: Math.max(90, Math.min(size.w - 90, picked.sx)),
            top: Math.max(8, Math.min(size.h - 90, picked.sy + 10)),
          }}
        >
          <div className="mb-0.5 flex items-center gap-1.5">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: nodeColor(picked) }}
            />
            <span className="truncate text-xs uppercase tracking-wide text-fg-fainter">
              {/* The type is what the reader came for; the section is an
                  implementation detail (everything lives in pages/ now). */}
              {picked.type
                ? picked.type
                : SECTION_LABEL_KEY[picked.section]
                  ? t(SECTION_LABEL_KEY[picked.section])
                  : SECTION_LABEL[picked.section] ?? picked.section}
            </span>
          </div>
          <div className="mb-2 line-clamp-2 text-[13px] font-medium text-fg-default">{picked.title}</div>
          {picked.type && (
            <div className="mb-2 font-mono text-[10px] text-fg-fainter">{picked.path}</div>
          )}
          <div className="flex justify-end gap-2">
            <button
              onClick={() => setPicked(null)}
              className="rounded px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover transition-colors"
            >
              {t("graph.cancel")}
            </button>
            <button
              onClick={() => {
                const p = picked.path;
                setPicked(null);
                onOpen(p);
              }}
              className="rounded bg-accent px-2.5 py-1 text-xs font-medium text-fg-on-accent hover:bg-accent-hover transition-colors"
            >
              {t("graph.open")}
            </button>
          </div>
        </div>
      )}

      {/* legend — each chip toggles its class, so the whole graph can be
          narrowed to one kind without a separate filter panel. */}
      {data.nodes.length > 0 && (
        <div className="absolute bottom-2 left-2 flex flex-wrap gap-x-2 gap-y-1 rounded-md bg-bg-base/70 px-2 py-1 text-xs text-fg-muted backdrop-blur-sm">
          {buildLegend(data.nodes).map((l) => {
            const off = hiddenTypes.has(l.key);
            return (
              <button
                key={l.key}
                type="button"
                onClick={() => {
                  setHiddenTypes((prev) => {
                    const next = new Set(prev);
                    if (next.has(l.key)) next.delete(l.key);
                    else next.add(l.key);
                    return next;
                  });
                }}
                className={`flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-bg-hover ${
                  off ? "opacity-35" : ""
                }`}
                title={off ? `Show ${l.label}` : `Hide ${l.label}`}
              >
                <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: l.color }} />
                <span className={off ? "line-through" : ""}>{l.label}</span>
              </button>
            );
          })}
          {hiddenTypes.size > 0 && (
            <button
              type="button"
              onClick={() => setHiddenTypes(new Set())}
              className="rounded px-1 py-0.5 text-fg-fainter hover:bg-bg-hover hover:text-fg-muted"
            >
              {t("graph.showAll")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Node radius (canvas units) grows gently with link degree, capped so
// hubs stay readable and labels have room.
const NODE_R = 5;
function nodeRadius(deg: number): number {
  return NODE_R + Math.min(6, Math.sqrt(deg) * 2);
}

// The legend now lists the classes actually present in the graph, built from
// the data rather than a fixed section list that no longer exists.
function buildLegend(nodes: Array<{ section: string; type?: string }>): Array<{
  key: string;
  label: string;
  color: string;
}> {
  const out: Array<{ key: string; label: string; color: string }> = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    const key = n.type ?? (n.section.startsWith("journal/") ? "journal" : n.section);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: n.type ?? (key === "journal" ? "Journal" : key === "sources" ? "Sources" : key),
      color: nodeColor(n),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

// ─── composer button: record wiki ───────────────────────────────

function WikiRecordButton(_props: ComposerActionProps) {
  const t = usePluginT("wiki");
  const nav = useChatNav();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0); // 0..1

  // Poll status; faster cadence while running so the ring moves.
  useEffect(() => {
    let alive = true;
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      fetch(`${API_BASE}/status`, { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { running?: boolean; progress?: number } | null) => {
          if (!alive || !j) return;
          setBusy(!!j.running);
          if (typeof j.progress === "number") setProgress(j.progress);
          id = setTimeout(tick, j.running ? 1500 : 5000);
        })
        .catch(() => {
          if (alive) id = setTimeout(tick, 5000);
        });
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, []);

  const onClick = () => {
    if (busy) return;
    setBusy(true);
    setProgress(0);
    // Spawn the background wiki-worker (its own session; won't pollute
    // this conversation). It notifies this session when done.
    fetch(`${API_BASE}/record`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: nav.viewingSessionId ?? null }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { started?: boolean }) => {
        if (!j.started) setBusy(false);
      })
      .catch(() => setBusy(false));
  };

  // iOS-app-install-style ring: a track circle + a progress arc that
  // sweeps clockwise as done/total climbs, wrapping the Notebook icon.
  const R = 10, C = 2 * Math.PI * R;
  const pct = Math.max(0, Math.min(1, progress));

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={busy ? t("record.running", { pct: Math.round(pct * 100) }) : t("record.record")}
      className={
        "relative flex h-7 w-7 items-center justify-center rounded transition-colors " +
        (busy ? "cursor-default text-brand-400" : "text-fg-faint hover:text-fg-default hover:bg-bg-hover")
      }
    >
      {busy && (
        <svg className="absolute inset-0 -rotate-90" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r={R} fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity="0.2" />
          <circle
            cx="12" cy="12" r={R} fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={C}
            strokeDashoffset={C * (1 - pct)}
            style={{ transition: "stroke-dashoffset 0.5s ease" }}
          />
        </svg>
      )}
      <Notebook size={busy ? 12 : 16} />
    </button>
  );
}

const exports: PluginClientExports = {
  components: {
    WikiPanel: WikiPanel as PluginClientExports["components"][string],
    WikiRecordButton: WikiRecordButton as PluginClientExports["components"][string],
  },
};

export default exports;
