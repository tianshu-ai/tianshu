// ProjectHub plugin — side panel.
// Browse projects → issues. Design mirrors workboard ListView.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FolderKanban, ChevronDown, Loader2,
  CheckCircle2, AlertTriangle, ArrowLeft,
  ExternalLink, User, Clock, Key, RefreshCw,
  List, CalendarDays, ChevronLeft, ChevronRight, Calendar,
} from "lucide-react";
import type { PanelProps, PluginClientExports } from "@tianshu-ai/plugin-sdk/client";
import { subscribeToWsEvent, useUiPrimitives } from "@tianshu-ai/plugin-sdk/client";
import { t, getDateLocale, useLocaleRefresh } from "./i18n.js";

const API = "/api/p/projecthub";

interface Project {
  id: string | number;
  identifier: string;
  name: string;
  description: string;
}

interface Issue {
  id: string | number;
  webUrl: string;
  project: { id: string | number; name: string };
  tracker?: string;
  status: string;
  priority?: string;
  subject: string;
  assignee?: string;
  updatedAt?: string;
  dueDate?: string;
  startDate?: string;
  doneRatio?: number;
}

// ── Assignee avatar: circle with surname ──
/**
 * Generate a deterministic HSL color from name, adapted per theme.
 * Same name → same hue; saturation/lightness shift per theme for readability.
 * Skips ugly hue zones (muddy yellows 35-60, harsh yellow-green 60-100).
 */
const GOOD_HUES: [number, number][] = [
  [0, 15],     // red
  [325, 360],  // rose/magenta
  [190, 230],  // blue / sky
  [250, 290],  // purple / violet
  [145, 175],  // teal / green
  [15, 35],    // warm orange
  [290, 325],  // pink
  [100, 145],  // green
  [230, 250],  // indigo
];

function detectTheme(): "dark" | "light" | "classical" {
  try {
    const v = document.documentElement.getAttribute("data-theme");
    if (v === "dark" || v === "light" || v === "classical") return v;
    const stored = window.localStorage.getItem("tianshu.theme");
    if (stored === "dark" || stored === "light" || stored === "classical") return stored;
  } catch { /* */ }
  return "light";
}

function avatarColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  // Deterministic hue from curated bands
  const bandIdx = Math.abs(hash) % GOOD_HUES.length;
  const band = GOOD_HUES[bandIdx];
  const bandRange = band[1] - band[0];
  const h = band[0] + (Math.abs(hash >> 8) % Math.max(bandRange, 1));
  // Theme-adaptive saturation & lightness
  const theme = detectTheme();
  let s: number, l: number;
  if (theme === "dark") {
    // Dark bg: brighter, moderately saturated
    s = 50 + (Math.abs(hash >> 16) % 15);  // 50-65%
    l = 55 + (Math.abs(hash >> 24) % 12);  // 55-67%
  } else if (theme === "classical") {
    // Warm parchment bg: warmer tones, slightly muted
    s = 45 + (Math.abs(hash >> 16) % 20);  // 45-65%
    l = 40 + (Math.abs(hash >> 24) % 12);  // 40-52%
  } else {
    // Light bg: vivid, medium lightness
    s = 55 + (Math.abs(hash >> 16) % 20);  // 55-75%
    l = 38 + (Math.abs(hash >> 24) % 14);  // 38-52%
  }
  return `hsl(${h}, ${s}%, ${l}%)`;
}

/** Extract surname (first char for CJK, first word for western) */
function surname(name: string): string {
  if (!name) return "?";
  const ch = name.charAt(0);
  // CJK: first char is surname
  if (/[\u2E80-\u9FFF\uF900-\uFAFF]/.test(ch)) return ch;
  // Western: first letter
  return ch.toUpperCase();
}

function AssigneeAvatar({ name, size = 18 }: { name: string; size?: number }) {
  const bg = avatarColor(name);
  const letter = surname(name);
  return (
    <span
      className="inline-flex items-center justify-center rounded-full text-white font-semibold shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.55, background: bg, lineHeight: 1 }}
      title={name}
    >
      {letter}
    </span>
  );
}

// ── Status icon (mirrors workboard) ──
function IssueStatusIcon({ status }: { status: string }) {
  const l = status.toLowerCase();
  if (l === "closed" || l === "resolved" || l === "rejected")
    return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />;
  if (l === "in progress" || l === "in_progress" || l === "进行中")
    return (
      <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
        <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
      </span>
    );
  if (l === "feedback" || l === "反馈")
    return <AlertTriangle className="w-3.5 h-3.5 text-purple-400 shrink-0" />;
  // new / open / default
  return (
    <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
      <span className="w-2 h-2 rounded-full border border-fg-faint" />
    </span>
  );
}

// ── Priority → left border color ──
function priorityBorder(p?: string): string {
  if (!p) return "pl-3";
  const l = p.toLowerCase();
  if (l === "urgent" || l === "immediate" || l === "紧急") return "border-l-2 border-l-danger pl-2.5";
  if (l === "high" || l === "高") return "border-l-2 border-l-warning pl-2.5";
  if (l === "low" || l === "低") return "border-l-2 border-l-accent pl-2.5";
  return "pl-3";
}

// ── Status chip color (theme-aware via CSS variables) ──
function statusChip(s: string): string {
  const l = s.toLowerCase();
  if (l === "closed" || l === "resolved" || l === "已解决" || l === "已关闭" || l === "rejected")
    return "bg-success/20 text-success";
  if (l === "in progress" || l === "in_progress" || l === "进行中")
    return "bg-warning/20 text-warning";
  if (l === "feedback" || l === "反馈")
    return "bg-accent/20 text-accent";
  if (l === "new" || l === "新建" || l === "open")
    return "bg-link/15 text-link";
  return "bg-bg-raised text-fg-muted";
}

function isDone(s: string): boolean {
  const l = s.toLowerCase();
  return l === "closed" || l === "resolved" || l === "已解决" || l === "已关闭" || l === "rejected";
}

// ── Date format helper ──
function formatShortDate(dateStr: string): string {
  const loc = getDateLocale();
  const [yy, mm, dd] = dateStr.split(/[-T]/).map(Number);
  const d = new Date(yy, (mm || 1) - 1, dd || 1);
  return d.toLocaleDateString(loc, { month: "short", day: "numeric" });
}

// ── Time ago helper ──
function timeAgo(dateStr?: string): string {
  if (!dateStr) return "";
  const sec = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

// ── Status filter options ──
function getStatusOptions() {
  return [
    { value: "open", label: t("filter.open") },
    { value: "closed", label: t("filter.closed") },
    { value: "*", label: t("filter.all") },
  ];
}

// ── Panel ──
// ── User connection setup (inline in panel) ──
function ConnectionSetup({ onConnected }: { onConnected: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);


  const save = async () => {
    if (!apiKey) return;
    setSaving(true); setErr(null);
    try {
      const res = await fetch(`${API}/connection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ apiKey }),
      });
      const data = await res.json();
      if (data.ok) { onConnected(); }
      else { setErr(data.error || "保存失败"); }
    } catch (e: any) { setErr(e.message); }
    setSaving(false);
  };

  return (
    <div className="flex flex-col items-center gap-3 px-4 py-8">
      <FolderKanban size={28} className="text-fg-fainter" />
      <div className="text-sm text-fg-muted font-medium">{t("notConfigured.title")}</div>
      <div className="text-xs text-fg-faint text-center leading-relaxed max-w-[240px]">
        输入你的项目追踪器 API Key 来连接。服务器地址由管理员配置。
      </div>
      <div className="w-full max-w-[260px] space-y-2 mt-1">
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="API Key"
          autoComplete="off"
          data-1p-ignore
          onKeyDown={(e) => e.key === "Enter" && save()}
          className="w-full rounded-lg border border-border-default bg-bg-base px-3 py-1.5 text-xs text-fg-default placeholder:text-fg-faint focus:border-accent focus:outline-none"
        />
        <button
          onClick={save}
          disabled={saving || !apiKey}
          className="w-full rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent/90 disabled:opacity-50"
        >
          {saving ? "连接中..." : "保存并连接"}
        </button>
        {err && <div className="text-xs text-rose-400">{err}</div>}
      </div>
    </div>
  );
}

function ProjectHubPanel(_props: PanelProps) {
  useLocaleRefresh();
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);

  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  /** Issue id to flash after arriving from a notification. */
  const [focusIssueId, setFocusIssueId] = useState<string | null>(null);
  /** Issue opened in the detail drawer (null = closed). */
  const [openIssueId, setOpenIssueId] = useState<string | null>(null);
  /** Open issues across all projects — the count shown in the header. */
  const [openIssueTotal, setOpenIssueTotal] = useState(0);
  /** Per-project open counts, keyed by project identifier. */
  const [openIssueByProject, setOpenIssueByProject] = useState<Record<string, number>>({});
  const [issues, setIssues] = useState<Issue[]>([]);
  const [issuesTotal, setIssuesTotal] = useState(0);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("open");
  const [viewMode, setViewMode] = useState<"list" | "calendar">("list");
  const [filterOpen, setFilterOpen] = useState(false);
  const [calMonth, setCalMonth] = useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });
  const [calSelected, setCalSelected] = useState(() => new Date());
  const [assigneeFilter, setAssigneeFilter] = useState<Set<string>>(new Set());
  const [assigneeOpen, setAssigneeOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const assigneeRef = useRef<HTMLDivElement | null>(null);

  // Close dropdowns on outside click
  useEffect(() => {
    if (!filterOpen && !assigneeOpen) return;
    const handler = (e: MouseEvent) => {
      if (filterOpen && filterRef.current && !filterRef.current.contains(e.target as Node))
        setFilterOpen(false);
      if (assigneeOpen && assigneeRef.current && !assigneeRef.current.contains(e.target as Node))
        setAssigneeOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [filterOpen, assigneeOpen]);

  // Extract unique assignees from issues
  const allAssignees = useMemo(() => {
    const names = new Set<string>();
    issues.forEach((iss) => { if (iss.assignee) names.add(iss.assignee); });
    return Array.from(names).sort();
  }, [issues]);

  // Toggle assignee in filter
  const toggleAssignee = (name: string) => {
    setAssigneeFilter((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  };

  // Filtered issues (by assignee)
  const filteredIssues = useMemo(() => {
    if (assigneeFilter.size === 0) return issues;
    return issues.filter((iss) => iss.assignee && assigneeFilter.has(iss.assignee));
  }, [issues, assigneeFilter]);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API}/projects`, { credentials: "include" });
      const data = await res.json();
      if (data.error) { setError(data.error); return; }
      setProjects(data.projects ?? []);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadProjects(); }, [loadProjects]);

  // Every open issue across every project — the team's remaining work,
  // not just what is assigned to the caller. Deduped by issue id (an
  // issue can surface through more than one project link); closed,
  // resolved and 完成 are excluded.
  const loadOpenTotal = useCallback(async (list: Project[]) => {
    if (list.length === 0) {
      setOpenIssueTotal(0);
      return;
    }
    const ids = new Set<string>();
    const perProject: Record<string, number> = {};
    await Promise.all(
      list.map(async (p) => {
        const key = String(p.identifier || p.id);
        try {
          const res = await fetch(
            `${API}/issues?projectId=${encodeURIComponent(key)}&status=*&limit=200`,
            { credentials: "include" },
          );
          const data = await res.json();
          let n = 0;
          for (const i of (data.issues ?? []) as Array<{ id: string | number; status?: string }>) {
            const st = i.status ?? "";
            if (st === "已关闭" || st === "已解决" || st === "完成" || st === "Closed" || st === "Resolved") {
              continue;
            }
            ids.add(String(i.id));
            n += 1;
          }
          perProject[key] = n;
        } catch {
          /* a failing project must not break the total */
          perProject[key] = 0;
        }
      }),
    );
    setOpenIssueTotal(ids.size);
    setOpenIssueByProject(perProject);
    // Mirror the number onto the top-bar button so it is visible without
    // opening the panel.
    window.dispatchEvent(
      new CustomEvent("tianshu:topbar:badge", {
        detail: { buttonId: "projecthub.toggle", count: ids.size },
      }),
    );
  }, []);

  useEffect(() => {
    if (projects.length > 0) void loadOpenTotal(projects);
  }, [projects, loadOpenTotal]);

  // Someone can assign work to me directly in Redmine, and that produces
  // no projecthub:changed event. Poll the total while the panel is on
  // screen — cheap (one sweep per minute), and stops when it unmounts.
  useEffect(() => {
    if (projects.length === 0) return;
    const id = window.setInterval(() => {
      // Skip when the tab is hidden: no one is looking at the number.
      if (!document.hidden) void loadOpenTotal(projects);
    }, 60_000);
    return () => window.clearInterval(id);
  }, [projects, loadOpenTotal]);

  const loadIssues = useCallback(async (projectId: string, status: string) => {
    setIssuesLoading(true);
    try {
      const params = new URLSearchParams({ projectId, status, limit: "50" });
      const res = await fetch(`${API}/issues?${params}`, { credentials: "include" });
      const data = await res.json();
      if (data.error) { setError(data.error); return; }
      setIssues(data.issues ?? []);
      setIssuesTotal(data.total ?? 0);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setIssuesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedProject) {
      loadIssues(String(selectedProject.identifier || selectedProject.id), statusFilter);
    }
  }, [selectedProject, statusFilter, loadIssues]);

  // Auto-refresh when issues/projects change (WS broadcast from tools)
  useEffect(() => {
    const unsub = subscribeToWsEvent("projecthub:changed", () => {
      if (selectedProject) {
        loadIssues(String(selectedProject.identifier || selectedProject.id), statusFilter);
      } else {
        loadProjects();
      }
      void loadOpenTotal(projects);
    });
    return unsub;
  }, [selectedProject, statusFilter, loadIssues, loadProjects]);

  // Arriving from the notification bell: mark the row and clear the
  // highlight shortly after so the list does not stay stuck on it.
  // Arriving from the bell. refId is "<issueId>@<projectIdentifier>" when
  // the poller knows the project, plain "<issueId>" otherwise. Opening the
  // right project matters: without it you land on the project list and it
  // looks like the click did nothing.
  useEffect(() => {
    const onNav = (ev: Event) => {
      const detail = (ev as CustomEvent<{ refId?: string }>).detail;
      if (!detail?.refId) return;

      const [issuePart, projectIdentifier] = detail.refId.split("@");
      setFocusIssueId(issuePart);
      window.setTimeout(() => setFocusIssueId(null), 4000);

      const target =
        projects.find(
          (p) => p.identifier === projectIdentifier || String(p.id) === projectIdentifier,
        ) ?? (!selectedProject ? projects[0] : null);
      if (target) setSelectedProject(target);
    };
    window.addEventListener("tianshu:navigate-ref", onNav);
    return () => window.removeEventListener("tianshu:navigate-ref", onNav);
  }, [projects, selectedProject]);

  // ── Issue list view ──
  if (selectedProject) {
    const statusOptions = getStatusOptions();
    const currentLabel = statusOptions.find((o) => o.value === statusFilter)?.label ?? statusFilter;
    return (
      <div className="relative flex flex-col h-full text-sm">
        {/* Header */}
        <div className="flex items-center gap-2 px-3 py-2 border-b border-border-subtle">
          <button
            onClick={() => { setSelectedProject(null); setIssues([]); }}
            className="p-1 rounded hover:bg-bg-raised transition-colors"
          >
            <ArrowLeft size={14} className="text-fg-muted" />
          </button>
          <FolderKanban size={14} className="text-accent shrink-0" />
          <span className="font-medium text-fg-default truncate flex-1">{selectedProject.name}</span>
          <div className="flex items-center gap-0.5 rounded-md bg-bg-raised p-0.5">
            <button
              onClick={() => setViewMode("list")}
              className={`p-1 rounded transition-colors ${viewMode === "list" ? "bg-bg-surface text-accent shadow-sm" : "text-fg-faint hover:text-fg-muted"}`}
              title="List"
            >
              <List size={13} />
            </button>
            <button
              onClick={() => setViewMode("calendar")}
              className={`p-1 rounded transition-colors ${viewMode === "calendar" ? "bg-bg-surface text-accent shadow-sm" : "text-fg-faint hover:text-fg-muted"}`}
              title="Calendar"
            >
              <CalendarDays size={13} />
            </button>
          </div>
          <button
            onClick={() => loadIssues(String(selectedProject.identifier || selectedProject.id), statusFilter)}
            className="p-1 rounded hover:bg-bg-raised transition-colors"
            title="Refresh"
          >
            <RefreshCw size={13} className={`text-fg-muted ${issuesLoading ? "animate-spin" : ""}`} />
          </button>
        </div>

        {/* Filter bar (workboard style) */}
        <div className="px-3 py-2 border-b border-border-subtle flex items-center gap-2">
          <div className="relative" ref={filterRef}>
            <button
              type="button"
              onClick={() => setFilterOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-md bg-bg-raised px-2.5 py-1.5 text-xs text-fg-muted hover:text-fg-default transition-colors"
            >
              <span className="font-medium">{currentLabel}</span>
              <span className="text-fg-fainter">{issuesTotal}</span>
              <ChevronDown className={`w-3 h-3 transition-transform ${filterOpen ? "rotate-180" : ""}`} />
            </button>
            {filterOpen && (
              <div className="absolute z-20 mt-1 rounded-lg border border-border-subtle bg-bg-surface shadow-lg py-1 min-w-[140px]">
                {statusOptions.map((opt) => {
                  const active = statusFilter === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => { setStatusFilter(opt.value); setFilterOpen(false); }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:bg-bg-raised transition-colors"
                    >
                      <span className={`w-3.5 h-3.5 flex items-center justify-center rounded border ${
                        active ? "border-accent bg-accent text-white" : "border-fg-faint"
                      }`}>
                        {active && <CheckCircle2 className="w-2.5 h-2.5" />}
                      </span>
                      <span className={active ? "text-fg-default font-medium" : "text-fg-muted"}>
                        {opt.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Assignee multi-select filter */}
          {allAssignees.length > 0 && (
            <div className="relative" ref={assigneeRef}>
              <button
                type="button"
                onClick={() => setAssigneeOpen((v) => !v)}
                className="flex items-center gap-1.5 rounded-md bg-bg-raised px-2.5 py-1.5 text-xs text-fg-muted hover:text-fg-default transition-colors"
              >
                {assigneeFilter.size > 0 ? (
                  <>
                    <span className="flex items-center gap-0.5">
                      {Array.from(assigneeFilter).slice(0, 3).map((name) => (
                        <AssigneeAvatar key={name} name={name} size={16} />
                      ))}
                      {assigneeFilter.size > 3 && <span className="text-fg-fainter text-[10px]">+{assigneeFilter.size - 3}</span>}
                    </span>
                  </>
                ) : (
                  <span className="font-medium"><User size={12} className="inline -mt-px" /> {t("filter.assignee") || "Assignee"}</span>
                )}
                <ChevronDown className={`w-3 h-3 transition-transform ${assigneeOpen ? "rotate-180" : ""}`} />
              </button>
              {assigneeOpen && (
                <div className="absolute z-20 mt-1 rounded-lg border border-border-subtle bg-bg-surface shadow-lg py-1 min-w-[180px] max-h-[240px] overflow-y-auto">
                  {/* Clear all */}
                  {assigneeFilter.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setAssigneeFilter(new Set())}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-xs text-fg-faint hover:bg-bg-raised transition-colors border-b border-border-subtle/40 mb-0.5"
                    >
                      <span className="text-fg-fainter">✕</span>
                      <span>{t("filter.clearAll") || "Clear all"}</span>
                    </button>
                  )}
                  {allAssignees.map((name) => {
                    const active = assigneeFilter.has(name);
                    return (
                      <button
                        key={name}
                        type="button"
                        onClick={() => toggleAssignee(name)}
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:bg-bg-raised transition-colors"
                      >
                        <span className={`w-3.5 h-3.5 flex items-center justify-center rounded border ${
                          active ? "border-accent bg-accent text-white" : "border-fg-faint"
                        }`}>
                          {active && <CheckCircle2 className="w-2.5 h-2.5" />}
                        </span>
                        <AssigneeAvatar name={name} size={18} />
                        <span className={active ? "text-fg-default font-medium" : "text-fg-muted"}>
                          {name}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Issue list or calendar */}
        {viewMode === "calendar" ? (
          <IssueCalendar
            issues={filteredIssues}
            loading={issuesLoading}
            month={calMonth}
            setMonth={setCalMonth}
            selected={calSelected}
            setSelected={setCalSelected}
          />
        ) : (
          <div className="flex-1 overflow-y-auto px-2 py-1">
            {issuesLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 size={16} className="animate-spin text-fg-faint" />
              </div>
            ) : filteredIssues.length === 0 ? (
              <div className="text-xs italic text-fg-faint text-center py-8">
                {t("noIssues")}
              </div>
            ) : (
              filteredIssues.map((issue) => (
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  focused={focusIssueId === String(issue.id)}
                  onOpen={() => setOpenIssueId(String(issue.id))}
                />
              ))
            )}
          </div>
        )}

        {openIssueId && (
          <IssueDetailDrawer
            issueId={openIssueId}
            onClose={() => setOpenIssueId(null)}
          />
        )}
      </div>
    );
  }

  // ── Project list view ──
  return (
    <div className="flex flex-col h-full text-sm">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border-subtle">
        <FolderKanban size={14} className="text-accent" />
        <span className="font-medium text-fg-default">{t("projects")}</span>
        {/* Open work across every project — same rule as the mobile badge
            and the poller: dedupe by issue id, drop closed/resolved. Plain
            faint digits, matching the kanban column headers. */}
        {openIssueTotal > 0 && (
          <span
            className="text-xs text-fg-faint"
            title={`未完成 ${openIssueTotal}`}
          >
            {openIssueTotal}
          </span>
        )}
        <button
          onClick={() => loadProjects()}
          className="p-1 rounded hover:bg-bg-raised transition-colors"
          title="Refresh"
        >
          <RefreshCw size={13} className={`text-fg-muted ${loading ? "animate-spin" : ""}`} />
        </button>
        <button
          onClick={() => setShowSetup(true)}
          className="p-0.5 text-fg-faint hover:text-fg-muted"
          title="连接设置"
        >
          <Key size={13} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-2 py-1">
        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={16} className="animate-spin text-fg-faint" />
          </div>
        ) : showSetup || error?.toLowerCase().includes("not configured") ? (
          /* Setup is reachable on its own. It used to be nested inside the
             error branch, so a working connection could never be edited —
             pressing the key button set the flag and the render never looked
             at it. */
          <ConnectionSetup
            onConnected={() => {
              setShowSetup(false);
              loadProjects();
            }}
          />
        ) : error ? (
          <div className="flex items-center gap-2 px-3 py-4 text-rose-400 text-xs">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        ) : projects.length === 0 ? (
          <div className="text-xs italic text-fg-faint text-center py-8">
            {t("noProjects")}
          </div>
        ) : (
          projects.map((p) => (
            <button
              key={p.id}
              onClick={() => setSelectedProject(p)}
              className="group rounded-lg py-2.5 px-3 mx-1 mb-0.5 w-[calc(100%-0.5rem)] text-left cursor-pointer transition-colors hover:bg-bg-raised flex items-start gap-2"
            >
              <FolderKanban size={14} className="text-fg-faint shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                {/* Count rides next to the name, not flushed right — a
                    number at the far edge is easy to miss when scanning
                    the list. */}
                <div className="flex items-baseline gap-1.5">
                  <span className="text-[13px] font-medium text-fg-default leading-snug truncate">
                    {p.name}
                  </span>
                  {(openIssueByProject[String(p.identifier || p.id)] ?? 0) > 0 && (
                    <span
                      className="shrink-0 text-[11px] tabular-nums text-fg-faint"
                      title={`未完成 ${openIssueByProject[String(p.identifier || p.id)]}`}
                    >
                      {openIssueByProject[String(p.identifier || p.id)]}
                    </span>
                  )}
                </div>
                {p.description && (
                  <div className="text-[11px] text-fg-faint leading-snug mt-0.5 line-clamp-2">
                    {p.description}
                  </div>
                )}
              </div>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

// ── Issue row (mirrors workboard ListRow) ──
function IssueRow({
  issue,
  focused,
  onOpen,
}: {
  issue: Issue;
  focused?: boolean;
  onOpen?: () => void;
}) {
  return (
    <div className="group border-b border-border-subtle/40 last:border-b-0">
      <div
        ref={
          focused
            ? (el) => el?.scrollIntoView({ block: "center", behavior: "smooth" })
            : undefined
        }
        onClick={onOpen}
        role={onOpen ? "button" : undefined}
        className={`rounded-lg py-1.5 pr-3 mx-1 mb-px transition-colors hover:bg-bg-raised ${priorityBorder(issue.priority)} ${
          focused ? "bg-brand-500/15 ring-1 ring-brand-500/40" : ""
        } ${onOpen ? "cursor-pointer" : ""}`}
      >
        {/* Line 1: status icon + title + external link */}
        <div className="flex items-center gap-1.5">
          <IssueStatusIcon status={issue.status} />
          <span className={`flex-1 min-w-0 text-[13px] font-medium leading-snug truncate ${
            isDone(issue.status) ? "text-fg-faint line-through decoration-fg-fainter" : "text-fg-default"
          }`}>
            {issue.subject}
          </span>
          {issue.webUrl && (
            <a
              href={issue.webUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity text-fg-fainter hover:text-fg-muted"
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink size={12} />
            </a>
          )}
        </div>

        {/* Line 2: metadata */}
        <div className="flex items-center gap-1.5 mt-0.5 ml-5 text-[11px] leading-none">
          <span className="font-mono text-fg-fainter">#{String(issue.id)}</span>
          <span className={`px-1.5 py-0.5 rounded font-medium ${statusChip(issue.status)}`}>{issue.status}</span>
          {issue.assignee && (
            <span className="flex items-center gap-0.5 text-fg-faint">
              <User size={10} />
              {issue.assignee}
            </span>
          )}
          {issue.updatedAt && (
            <span className="flex items-center gap-0.5 ml-auto text-fg-fainter">
              <Clock size={10} />
              {timeAgo(issue.updatedAt)}
            </span>
          )}
        </div>
        {/* Line 3: dates & progress */}
        {(issue.startDate || issue.dueDate || (issue.doneRatio != null && issue.doneRatio > 0)) && (
          <div className="flex items-center gap-2 mt-1 ml-5 text-[11px] leading-none">
            {(issue.startDate || issue.dueDate) && (
              <span className="flex items-center gap-0.5 text-fg-faint">
                <Calendar size={10} />
                {issue.startDate && issue.dueDate ? (
                  <>{formatShortDate(issue.startDate)} – {formatShortDate(issue.dueDate)}</>
                ) : issue.dueDate ? (
                  <>{t("date.due")} {formatShortDate(issue.dueDate)}</>
                ) : (
                  <>{t("date.start")} {formatShortDate(issue.startDate!)}</>
                )}
              </span>
            )}
            {issue.doneRatio != null && issue.doneRatio > 0 && (
              <span className="flex items-center gap-1 text-fg-faint">
                <span className="inline-block w-12 h-1.5 rounded-full bg-bg-raised overflow-hidden">
                  <span
                    className="block h-full rounded-full bg-accent"
                    style={{ width: `${issue.doneRatio}%` }}
                  />
                </span>
                <span className="text-fg-fainter">{issue.doneRatio}%</span>
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Calendar helpers ──
function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function sameDayYMD(d: Date, y: number, m: number, day: number) {
  return d.getFullYear() === y && d.getMonth() === m && d.getDate() === day;
}
function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Localized short weekday names (Sun..Sat), regenerated per render via getDateLocale() */
function getDayHeaders(): string[] {
  const loc = getDateLocale();
  return Array.from({ length: 7 }, (_, i) => {
    // Jan 4 2026 is a Sunday
    const d = new Date(2026, 0, 4 + i);
    return d.toLocaleDateString(loc, { weekday: "short" });
  });
}

// ── Color palette for multi-day event bars ──
// Use inline style colors for theme-agnostic rendering (classical/light/dark all work)
const BAR_COLORS = [
  { bg: "rgba(59,130,246,0.25)",  text: "#2563eb", border: "#3b82f6" },  // blue
  { bg: "rgba(16,185,129,0.25)",  text: "#059669", border: "#10b981" },  // emerald
  { bg: "rgba(245,158,11,0.25)",  text: "#d97706", border: "#f59e0b" },  // amber
  { bg: "rgba(139,92,246,0.25)",  text: "#7c3aed", border: "#8b5cf6" },  // purple
  { bg: "rgba(244,63,94,0.25)",   text: "#e11d48", border: "#f43f5e" },  // rose
  { bg: "rgba(6,182,212,0.25)",   text: "#0891b2", border: "#06b6d4" },  // cyan
  { bg: "rgba(249,115,22,0.25)",  text: "#ea580c", border: "#f97316" },  // orange
];

const DONE_COLOR = { bg: "rgba(156,163,175,0.15)", text: "#9ca3af", border: "#9ca3af" };

function issueColor(issue: Issue, idx: number) {
  const l = issue.status.toLowerCase();
  if (l === "closed" || l === "resolved" || l === "已解决" || l === "已关闭" || l === "rejected")
    return DONE_COLOR;
  return BAR_COLORS[idx % BAR_COLORS.length];
}

interface CellDate {
  date: Date;
  day: number;
  inMonth: boolean; // belongs to current month
}

/** Build 6-row × 7-col grid with prev/next month padding (Outlook style) */
function buildMonthGrid(y: number, m: number): CellDate[] {
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const daysInPrev = new Date(y, m, 0).getDate();
  const cells: CellDate[] = [];
  // prev month padding
  for (let i = firstDow - 1; i >= 0; i--) {
    const d = daysInPrev - i;
    cells.push({ date: new Date(y, m - 1, d), day: d, inMonth: false });
  }
  // current month
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ date: new Date(y, m, d), day: d, inMonth: true });
  }
  // next month padding — fill to 6 rows (42 cells) or 5 rows if fits
  const targetRows = cells.length > 35 ? 6 : Math.max(5, Math.ceil(cells.length / 7));
  let nextDay = 1;
  while (cells.length < targetRows * 7) {
    cells.push({ date: new Date(y, m + 1, nextDay), day: nextDay, inMonth: false });
    nextDay++;
  }
  return cells;
}

/** Position data for a multi-day event bar in a single week row */
interface BarSegment {
  issue: Issue;
  colorIdx: number;
  startCol: number; // 0-6 column in this week row
  span: number;     // how many columns it spans
  row: number;      // stacking row (0, 1, 2...)
  continues: boolean; // bar continues from previous week
  continuesAfter: boolean; // bar continues into next week
}

// Parse "YYYY-MM-DD" as local date (not UTC)
function parseLocalDate(s: string): Date {
  const [yy, mm, dd] = s.split(/[-T]/).map(Number);
  return new Date(yy, (mm || 1) - 1, dd || 1);
}

/** Get effective start/end dates for an issue */
function issueRange(iss: Issue): { start: Date; end: Date } | null {
  const s = iss.startDate ? parseLocalDate(iss.startDate) : null;
  const e = iss.dueDate ? parseLocalDate(iss.dueDate) : null;
  if (s && e) return { start: s, end: e };
  if (s) return { start: s, end: s };
  if (e) return { start: e, end: e };
  if (iss.updatedAt) { const d = new Date(iss.updatedAt); return { start: d, end: d }; }
  return null;
}

/** Compute bar segments for one week row */
function computeBarSegments(
  issues: Issue[],
  weekCells: CellDate[],
  maxBars: number,
  colorMap: Map<string | number, number>,
): { bars: BarSegment[]; overflowByCol: number[] } {
  const weekStart = weekCells[0].date;
  const weekEnd = weekCells[6].date;
  const bars: BarSegment[] = [];
  const overflowByCol = new Array(7).fill(0);
  // Track which rows are occupied per column
  const occupied: boolean[][] = []; // [row][col]

  // Sort issues: longer spans first, then by start date
  const candidates = issues
    .map((iss) => ({ iss, range: issueRange(iss) }))
    .filter((c) => {
      if (!c.range) return false;
      return c.range.start <= weekEnd && c.range.end >= weekStart;
    })
    .sort((a, b) => {
      const aLen = a.range!.end.getTime() - a.range!.start.getTime();
      const bLen = b.range!.end.getTime() - b.range!.start.getTime();
      if (bLen !== aLen) return bLen - aLen; // longer first
      return a.range!.start.getTime() - b.range!.start.getTime();
    });

  // Build a dayKey→colIndex lookup from the actual week cells
  const colByKey = new Map<string, number>();
  for (let c = 0; c < 7; c++) colByKey.set(dayKey(weekCells[c].date), c);

  for (const { iss, range } of candidates) {
    if (!range) continue;
    // Find startCol / endCol by matching against actual cell dates
    let startCol = -1;
    let endCol = -1;
    for (let c = 0; c < 7; c++) {
      const cd = weekCells[c].date;
      if (cd >= range.start && cd <= range.end) {
        if (startCol === -1) startCol = c;
        endCol = c;
      }
    }
    if (startCol === -1) continue; // no overlap with this week
    const span = endCol - startCol + 1;

    // Find first available row
    let barRow = -1;
    for (let r = 0; r < maxBars; r++) {
      if (!occupied[r]) occupied[r] = new Array(7).fill(false);
      let fits = true;
      for (let c = startCol; c <= endCol; c++) {
        if (occupied[r][c]) { fits = false; break; }
      }
      if (fits) { barRow = r; break; }
    }

    if (barRow === -1) {
      // overflow
      for (let c = startCol; c <= endCol; c++) overflowByCol[c]++;
      continue;
    }

    // Mark occupied
    for (let c = startCol; c <= endCol; c++) occupied[barRow][c] = true;

    bars.push({
      issue: iss,
      colorIdx: colorMap.get(iss.id) ?? 0,
      startCol,
      span,
      row: barRow,
      continues: range.start < weekStart,
      continuesAfter: range.end > weekEnd,
    });
  }
  return { bars, overflowByCol };
}

// ── Issue Calendar View ──
function IssueCalendar({
  issues, loading, month, setMonth, selected, setSelected,
}: {
  issues: Issue[];
  loading: boolean;
  month: Date;
  setMonth: (d: Date) => void;
  selected: Date;
  setSelected: (d: Date) => void;
}) {
  const [calView, setCalView] = useState<"year" | "month" | "week">("month");
  const [popoverDay, setPopoverDay] = useState<Date | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const y = month.getFullYear();
  const m = month.getMonth();
  const today = new Date();

  // Close popover on outside click
  useEffect(() => {
    if (!popoverDay) return;
    const handler = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node))
        setPopoverDay(null);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [popoverDay]);

  const issuesForDate = useCallback(
    (date: Date): Issue[] => {
      const dy = date.getFullYear(), dm = date.getMonth(), dd = date.getDate();
      return issues.filter((iss) => {
        const range = issueRange(iss);
        if (!range) return false;
        const { start, end } = range;
        const afterStart = dy > start.getFullYear() || (dy === start.getFullYear() && (dm > start.getMonth() || (dm === start.getMonth() && dd >= start.getDate())));
        const beforeEnd = dy < end.getFullYear() || (dy === end.getFullYear() && (dm < end.getMonth() || (dm === end.getMonth() && dd <= end.getDate())));
        return afterStart && beforeEnd;
      });
    },
    [issues],
  );

  const issuesForMonth = useCallback(
    (yr: number, mo: number): number => {
      return issues.filter((iss) => {
        const range = issueRange(iss);
        if (!range) return false;
        const { start, end } = range;
        const moStart = new Date(yr, mo, 1);
        const moEnd = new Date(yr, mo + 1, 0);
        return start <= moEnd && end >= moStart;
      }).length;
    },
    [issues],
  );

  // Stable color assignment per issue
  const colorMap = useMemo(() => {
    const map = new Map<string | number, number>();
    issues.forEach((iss, i) => map.set(iss.id, i));
    return map;
  }, [issues]);

  // ── View switcher tabs ──
  const VIEW_LABELS: Record<string, string> = { month: "月", week: "周" };
  const ViewTabs = () => (
    <div className="flex items-center gap-0.5 rounded-md bg-bg-raised p-0.5 text-[10px]">
      {(["month", "week"] as const).map((v) => (
        <button
          key={v}
          onClick={() => setCalView(v)}
          className={`px-2 py-0.5 rounded transition-colors ${
            calView === v ? "bg-bg-surface text-accent shadow-sm font-medium" : "text-fg-faint hover:text-fg-muted"
          }`}
        >
          {VIEW_LABELS[v]}
        </button>
      ))}
    </div>
  );

  // ── Precompute month grid (must be before any early return to keep hook count stable) ──
  const cells = useMemo(() => buildMonthGrid(y, m), [y, m]);
  const numRows = cells.length / 7;

  // Week rows (just cells grouped by 7)
  const weekRows = useMemo(() => {
    const rows: CellDate[][] = [];
    for (let r = 0; r < numRows; r++) {
      rows.push(cells.slice(r * 7, r * 7 + 7));
    }
    return rows;
  }, [cells, numRows]);

  // Popover issues (kept for hook stability)
  const popoverIssues = useMemo(
    () => popoverDay ? issuesForDate(popoverDay) : [],
    [popoverDay, issuesForDate],
  );

  // Week view: 7 days starting from Sunday of the selected week
  const weekDays = useMemo(() => {
    const dow = selected.getDay(); // 0=Sun
    const sun = new Date(selected.getFullYear(), selected.getMonth(), selected.getDate() - dow);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(sun.getFullYear(), sun.getMonth(), sun.getDate() + i);
      return d;
    });
  }, [selected]);

  // Outlook style: each cell shows a list of events (one per line)
  const MAX_VISIBLE = 5;

  // ── Week View ──
  if (calView === "week") {
    const weekStart = weekDays[0];
    const weekEnd = weekDays[6];
    const weekLabel = weekStart.getMonth() === weekEnd.getMonth()
      ? `${weekStart.toLocaleString(getDateLocale(), { month: "long" })} ${weekStart.getDate()}–${weekEnd.getDate()}, ${weekStart.getFullYear()}`
      : `${weekStart.toLocaleString(getDateLocale(), { month: "short" })} ${weekStart.getDate()} – ${weekEnd.toLocaleString(getDateLocale(), { month: "short" })} ${weekEnd.getDate()}, ${weekEnd.getFullYear()}`;

    const prevWeek = () => {
      const d = new Date(selected);
      d.setDate(d.getDate() - 7);
      setSelected(d);
      setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
    };
    const nextWeek = () => {
      const d = new Date(selected);
      d.setDate(d.getDate() + 7);
      setSelected(d);
      setMonth(new Date(d.getFullYear(), d.getMonth(), 1));
    };

    const selectedDayIssues = issuesForDate(selected);

    return (
      <div className="flex flex-col flex-1 overflow-hidden">
        {/* Header */}
        <div className="px-3 pt-2 pb-1 shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <button onClick={prevWeek} className="p-1 rounded hover:bg-bg-raised text-fg-faint hover:text-fg-default transition-colors"><ChevronLeft size={16} /></button>
              <button onClick={nextWeek} className="p-1 rounded hover:bg-bg-raised text-fg-faint hover:text-fg-default transition-colors"><ChevronRight size={16} /></button>
              <button
                onClick={() => setCalView("year")}
                className="text-[15px] font-semibold text-fg-default hover:text-accent transition-colors ml-1"
              >{weekLabel}</button>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => { const n = new Date(); setSelected(n); setMonth(new Date(n.getFullYear(), n.getMonth(), 1)); }}
                className="text-[11px] px-2.5 py-1 rounded-md border border-border-subtle text-fg-muted hover:text-fg-default hover:bg-bg-raised transition-colors font-medium"
              >
                {t("filter.today") || "Today"}
              </button>
              <ViewTabs />
            </div>
          </div>
        </div>

        {/* 7-day columns with issue preview + day header */}
        <div className="grid grid-cols-7 border-b border-border-subtle/60 shrink-0">
          {weekDays.map((d, i) => (
            <div key={i} className={`text-center py-1 ${
              i > 0 ? "border-l border-border-subtle/30" : ""
            }`}>
              <div className={`text-[11px] font-medium ${
                i === 0 || i === 6 ? "text-fg-fainter" : "text-fg-muted"
              }`}>{getDayHeaders()[i]}</div>
            </div>
          ))}
        </div>

        {/* 7-day preview grid — each column shows compact issue list */}
        <div className="grid grid-cols-7 shrink-0" style={{ minHeight: 120, maxHeight: 200 }}>
          {weekDays.map((d, i) => {
            const isToday_ = sameDay(d, today);
            const isSel = sameDay(d, selected);
            const dayIssues = issuesForDate(d);
            const previewMax = 4;
            const overflow = dayIssues.length - previewMax;
            return (
              <button
                key={i}
                className={`text-left flex flex-col overflow-hidden transition-colors ${
                  i > 0 ? "border-l border-border-subtle/30" : ""
                } ${
                  isSel ? "bg-accent/10" : "hover:bg-bg-raised/40"
                }`}
                onClick={() => setSelected(d)}
              >
                {/* Date number */}
                <div className="flex items-center px-1 pt-0.5 pb-0.5">
                  {isToday_ ? (
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-accent text-fg-on-accent text-[11px] font-semibold">
                      {d.getDate()}
                    </span>
                  ) : isSel ? (
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-accent/20 text-accent text-[11px] font-semibold">
                      {d.getDate()}
                    </span>
                  ) : (
                    <span className="text-[11px] px-0.5 text-fg-default">{d.getDate()}</span>
                  )}
                </div>
                {/* Issue preview rows */}
                <div className="flex flex-col gap-px px-0.5 pb-0.5 overflow-hidden">
                  {dayIssues.slice(0, previewMax).map((iss, issIdx) => {
                    const col = issueColor(iss, colorMap.get(iss.id) ?? issIdx);
                    return (
                      <div
                        key={iss.id}
                        className="flex items-center gap-0.5 rounded px-0.5 overflow-hidden"
                        style={{ background: col.bg, color: col.text, minHeight: 16 }}
                      >
                        <span className="w-[2px] self-stretch rounded-full shrink-0" style={{ background: col.border }} />
                        <span className="text-[9px] leading-tight truncate font-medium flex-1">{iss.subject}</span>
                        {iss.assignee && <AssigneeAvatar name={iss.assignee} size={14} />}
                      </div>
                    );
                  })}
                  {overflow > 0 && (
                    <span className="text-[9px] text-fg-faint px-0.5">+{overflow}</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {/* Divider */}
        <div className="border-t border-border-subtle/50" />

        {/* Selected day detail header */}
        <div className="px-3 py-1.5 shrink-0">
          <span className="text-[13px] font-medium text-fg-default">
            {selected.toLocaleDateString(getDateLocale(), { weekday: "long", month: "long", day: "numeric" })}
          </span>
          {selectedDayIssues.length > 0 && (
            <span className="text-[11px] text-fg-faint ml-2">
              {selectedDayIssues.length} issue{selectedDayIssues.length > 1 ? "s" : ""}
            </span>
          )}
        </div>

        {/* Selected day full issue list */}
        <div className="flex-1 overflow-y-auto px-2 py-1">
          {selectedDayIssues.length === 0 ? (
            <div className="text-xs italic text-fg-faint text-center py-6">
              {t("noIssues")}
            </div>
          ) : (
            selectedDayIssues.map((issue) => <IssueRow key={issue.id} issue={issue} />)
          )}
        </div>
      </div>
    );
  }

  // ── Year View: 12 month mini cards ──
  if (calView === "year") {
    return (
      <div className="flex flex-col flex-1 overflow-hidden">
        <div className="mx-3 mt-2 px-3 pt-2 pb-2 bg-bg-elevated rounded-lg shrink-0">
          <div className="flex justify-center mb-2"><ViewTabs /></div>
          <div className="flex items-center justify-between mb-2">
            <button onClick={() => setMonth(new Date(y - 1, m, 1))} className="p-1 rounded hover:bg-bg-hover text-fg-faint"><ChevronLeft size={14} /></button>
            <span className="text-xs font-medium text-fg-muted">{y}</span>
            <button onClick={() => setMonth(new Date(y + 1, m, 1))} className="p-1 rounded hover:bg-bg-hover text-fg-faint"><ChevronRight size={14} /></button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {Array.from({ length: 12 }, (_, mo) => {
              const isCurrent = today.getFullYear() === y && today.getMonth() === mo;
              const isSel = m === mo;
              const count = issuesForMonth(y, mo);
              return (
                <button
                  key={mo}
                  onClick={() => { setMonth(new Date(y, mo, 1)); setCalView("month"); }}
                  className={`rounded-md px-2 py-2 text-xs text-left transition-colors relative ${
                    isSel ? "bg-accent/15 text-accent font-medium" : isCurrent ? "ring-1 ring-accent/40 text-fg-default" : "text-fg-muted hover:bg-bg-hover"
                  }`}
                >
                  {new Date(y, mo, 1).toLocaleString(getDateLocale(), { month: "short" })}
                  {count > 0 && (
                    <span className="absolute top-1 right-1.5 text-[9px] font-medium text-accent">{count}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  // ── Month View (Outlook style) ──

  return (
    <div className="flex flex-col flex-1 overflow-hidden relative">
      {/* Calendar header — Outlook: Today button left, month nav, view switcher right */}
      <div className="px-3 pt-2 pb-1 shrink-0">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <button onClick={() => setMonth(new Date(y, m - 1, 1))} className="p-1 rounded hover:bg-bg-raised text-fg-faint hover:text-fg-default transition-colors"><ChevronLeft size={16} /></button>
            <button onClick={() => setMonth(new Date(y, m + 1, 1))} className="p-1 rounded hover:bg-bg-raised text-fg-faint hover:text-fg-default transition-colors"><ChevronRight size={16} /></button>
            <button
              onClick={() => setCalView("year")}
              className="text-[15px] font-semibold text-fg-default hover:text-accent transition-colors ml-1"
            >
              {new Date(y, m, 1).toLocaleString(getDateLocale(), { month: "long", year: "numeric" })}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => { const n = new Date(); setMonth(new Date(n.getFullYear(), n.getMonth(), 1)); setSelected(n); }}
              className="text-[11px] px-2.5 py-1 rounded-md border border-border-subtle text-fg-muted hover:text-fg-default hover:bg-bg-raised transition-colors font-medium"
            >
              {t("filter.today") || "Today"}
            </button>
            <ViewTabs />
          </div>
        </div>
      </div>

      {/* Day headers — Outlook: full day name, left-aligned, border bottom */}
      <div className="grid grid-cols-7 border-b border-border-subtle/60 shrink-0">
        {getDayHeaders().map((d, i) => (
          <div key={i} className={`text-[12px] font-semibold py-1.5 pl-2 ${
            i > 0 ? "border-l border-border-subtle/30" : ""
          } ${
            i === 0 || i === 6 ? "text-fg-fainter" : "text-fg-muted"
          }`}>{d}</div>
        ))}
      </div>

      {/* Grid — Outlook: flush edges, thin grid lines, events listed per cell */}
      <div className="flex-1 grid overflow-hidden" style={{ gridTemplateRows: `repeat(${numRows}, 1fr)` }}>
        {weekRows.map((week, rowIdx) => (
          <div key={rowIdx} className="grid grid-cols-7 border-t border-border-subtle/50" style={{ minHeight: 0 }}>
            {week.map((cell, colIdx) => {
              const isSel = sameDay(selected, cell.date);
              const isToday_ = sameDayYMD(today, cell.date.getFullYear(), cell.date.getMonth(), cell.date.getDate());
              const isWeekend = colIdx === 0 || colIdx === 6;
              const dayIssues = issuesForDate(cell.date);
              const visibleIssues = dayIssues.slice(0, MAX_VISIBLE);
              const overflow = dayIssues.length - MAX_VISIBLE;
              return (
                <div
                  key={colIdx}
                  onClick={() => {
                    setSelected(cell.date);
                    if (!cell.inMonth) setMonth(new Date(cell.date.getFullYear(), cell.date.getMonth(), 1));
                  }}
                  className={`relative w-full text-left transition-colors flex flex-col overflow-hidden cursor-pointer ${
                    colIdx > 0 ? "border-l border-border-subtle/30" : ""
                  } ${
                    !cell.inMonth ? "opacity-40" : ""
                  } ${
                    isSel ? "bg-accent/8" : "hover:bg-bg-raised/40"
                  }`}
                  style={{ minHeight: 0 }}
                >
                  {/* Date number — Outlook: top-left */}
                  <div className="flex items-center justify-between px-1.5 pt-1 pb-0.5 shrink-0">
                    <div>
                      {isToday_ ? (
                        <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-accent text-fg-on-accent text-[13px] font-semibold">
                          {cell.day}
                        </span>
                      ) : isSel ? (
                        <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-accent/20 text-accent text-[13px] font-semibold">
                          {cell.day}
                        </span>
                      ) : (
                        <span className={`text-[13px] leading-6 px-0.5 ${
                          isWeekend ? "text-fg-faint" : "text-fg-default"
                        }`}>
                          {cell.day}
                        </span>
                      )}
                    </div>
                  </div>
                  {/* Event list — Outlook style: one row per event, compact */}
                  <div className="flex-1 overflow-hidden flex flex-col gap-px px-0.5">
                    {visibleIssues.map((iss, issIdx) => {
                      const col = issueColor(iss, colorMap.get(iss.id) ?? issIdx);
                      return (
                        <div
                          key={iss.id}
                          className="flex items-center gap-1 rounded px-1 py-px overflow-hidden shrink-0"
                          style={{ background: col.bg, color: col.text, minHeight: 18 }}
                          title={`${iss.subject}${iss.assignee ? ` · ${iss.assignee}` : ""}${iss.status ? ` [${iss.status}]` : ""}`}
                        >
                          <span className="w-[3px] self-stretch rounded-full shrink-0" style={{ background: col.border }} />
                          <span className="text-[11px] leading-tight truncate font-medium flex-1">
                            {iss.subject}
                          </span>
                          {iss.assignee && <AssigneeAvatar name={iss.assignee} size={16} />}
                        </div>
                      );
                    })}
                    {overflow > 0 && (
                      <span className="text-[10px] text-fg-faint px-1 shrink-0 cursor-pointer hover:text-fg-muted">
                        + {overflow} ⌄
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>


    </div>
  );
}

// ── Background badge ──
//
// The top-bar badge must be right even when the panel has never been
// opened, so the count runs here at module load rather than inside the
// panel component. 60s cadence, skipped while the tab is hidden.
let badgeTimer: number | null = null;

async function refreshTopBarBadge(): Promise<void> {
  try {
    const res = await fetch(`${API}/projects`, { credentials: "include" });
    const data = await res.json();
    if (data.error) return;
    const list = (data.projects ?? []) as Project[];
    if (list.length === 0) {
      window.dispatchEvent(
        new CustomEvent("tianshu:topbar:badge", {
          detail: { buttonId: "projecthub.toggle", count: 0 },
        }),
      );
      return;
    }

    const ids = new Set<string>();
    await Promise.all(
      list.map(async (p) => {
        try {
          const r = await fetch(
            `${API}/issues?projectId=${encodeURIComponent(String(p.identifier || p.id))}&status=*&limit=200`,
            { credentials: "include" },
          );
          const d = await r.json();
          for (const i of (d.issues ?? []) as Array<{ id: string | number; status?: string }>) {
            const st = i.status ?? "";
            if (st === "已关闭" || st === "已解决" || st === "完成" || st === "Closed" || st === "Resolved") continue;
            ids.add(String(i.id));
          }
        } catch {
          /* one bad project must not zero the badge */
        }
      }),
    );

    window.dispatchEvent(
      new CustomEvent("tianshu:topbar:badge", {
        detail: { buttonId: "projecthub.toggle", count: ids.size },
      }),
    );
  } catch {
    /* leave the last known value alone */
  }
}

function startBadgeLoop(): void {
  if (badgeTimer !== null) return;
  void refreshTopBarBadge();
  badgeTimer = window.setInterval(() => {
    if (!document.hidden) void refreshTopBarBadge();
  }, 60_000);
}

if (typeof window !== "undefined") {
  // Defer one tick so the plugin registry has mounted its buttons.
  window.setTimeout(startBadgeLoop, 0);
}

// ── Plugin exports ──
const exports: PluginClientExports = {
  components: {
    ProjectHubPanel,
  },
};

export default exports;


// ── Issue detail drawer ──
//
// Layout follows Redmine's issue page: header with id + status + actions,
// an author strip, a two-column attribute table, then a stack of ruled
// sections (描述 / 子任务 / 相关问题) and the journal feed underneath.

/** "2026-12-21T15:52:53Z" → "12-21 23:52" (local, compact). */
function fmtTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "2026-12-21T15:52:53Z" → "2026-12-21" (date only, for date fields). */
function fmtDate(v: string | undefined): string {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v.slice(0, 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function IssueDetailDrawer({
  issueId,
  onClose,
}: {
  issueId: string;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"notes" | "history">("notes");
  // Tracker text is Markdown in practice; render it with the same component
  // the chat bubble uses instead of a whitespace-pre-wrap text wall.
  const { MarkdownBlock } = useUiPrimitives();

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetch(`${API}/issues/${issueId}`, { credentials: "include" })
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d.error) setError(String(d.error));
        else setDetail(d.issue);
      })
      .catch((e) => alive && setError(String(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [issueId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const notes = (detail?.journals ?? []).filter(
    (j: any) => j.notes && j.notes.trim().length > 0,
  );

  return (
    <div className="absolute inset-0 z-20 flex flex-col bg-bg-surface">
      {/* ── Toolbar ── */}
      <div className="flex h-8 items-center gap-1.5 border-b border-border-subtle px-2 text-[11.5px]">
        <button
          onClick={onClose}
          className="rounded p-1 text-fg-muted transition-colors hover:bg-bg-raised hover:text-fg-default"
          title="返回"
        >
          <ChevronLeft size={15} />
        </button>
        <span className="text-fg-muted">工作</span>
        <span className="font-mono text-fg-fainter">#{detail?.id ?? issueId}</span>
        {detail?.status && (
          <span className="rounded-sm bg-bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted">
            {detail.status}
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        {loading && (
          <div className="flex items-center justify-center py-10">
            <Loader2 size={16} className="animate-spin text-fg-faint" />
          </div>
        )}

        {error && (
          <div className="m-3 rounded border border-danger/40 bg-danger/10 px-2 py-1.5 text-[12px] text-danger">
            {error}
          </div>
        )}

        {detail && (
          <>
            {/* ── Author strip ── */}
            <div className="border-b border-border-subtle px-3.5 py-2.5">
              <div className="flex items-baseline gap-2">
                <span className="text-[13px] font-medium leading-snug text-fg-default">
                  {detail.subject}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[10.5px] text-fg-fainter">
                <span className="font-medium text-fg-muted">{detail.author || "—"}</span>
                <span>添加于 {fmtTime(detail.createdAt)}</span>
                <span className="opacity-50">·</span>
                <span>更新于 {fmtTime(detail.updatedAt)}</span>
                {detail.webUrl && (
                  <>
                    <span className="opacity-50">·</span>
                    <a
                      href={detail.webUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 hover:text-fg-muted"
                    >
                      在 Redmine 打开 <ExternalLink size={9} />
                    </a>
                  </>
                )}
              </div>
            </div>

            {/* ── Attributes: two columns, like Redmine ── */}
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 border-b border-border-subtle px-3.5 py-2.5 text-[11.5px]">
              <div className="flex gap-2">
                <span className="w-[62px] shrink-0 text-fg-faint">状态</span>
                <span className="flex items-center gap-1 text-fg-default">
                  <IssueStatusIcon status={detail.status} />
                  {detail.status}
                </span>
              </div>
              <div className="flex gap-2">
                <span className="w-[70px] shrink-0 text-fg-faint">开始日期</span>
                <span className="text-fg-default">{fmtDate(detail.startDate) || "—"}</span>
              </div>

              <div className="flex gap-2">
                <span className="w-[62px] shrink-0 text-fg-faint">优先级</span>
                <span className="text-fg-default">{detail.priority || "—"}</span>
              </div>
              <div className="flex gap-2">
                <span className="w-[70px] shrink-0 text-fg-faint">计划完成</span>
                <span className="text-fg-default">{fmtDate(detail.dueDate) || "—"}</span>
              </div>

              <div className="flex gap-2">
                <span className="w-[62px] shrink-0 text-fg-faint">指派给</span>
                <span className="text-fg-default">{detail.assignee || "—"}</span>
              </div>
              <div className="flex gap-2">
                <span className="w-[70px] shrink-0 text-fg-faint">% 完成</span>
                <span className="text-fg-default">{detail.doneRatio ?? 0}%</span>
              </div>

              <div className="flex gap-2">
                <span className="w-[62px] shrink-0 text-fg-faint">类型</span>
                <span className="text-fg-default">{detail.tracker || "—"}</span>
              </div>
              <div className="flex gap-2">
                <span className="w-[70px] shrink-0 text-fg-faint">项目</span>
                <span className="truncate text-fg-default">{detail.project?.name || "—"}</span>
              </div>
            </div>

            {/* ── 描述 ── */}
            <div className="border-b border-border-subtle px-3.5 py-2">
              <div className="text-[10.5px] font-medium uppercase tracking-wide text-fg-faint">
                描述
              </div>
              <div className="mt-1 text-[12px] leading-[1.7] text-fg-default">
                {detail.description?.trim() ? (
                  <MarkdownBlock noProse>{detail.description}</MarkdownBlock>
                ) : (
                  <span className="italic text-fg-fainter">无</span>
                )}
              </div>
            </div>

            {/* ── 子任务 ── */}
            <div className="border-b border-border-subtle px-3.5 py-2">
              <div className="text-[10.5px] font-medium uppercase tracking-wide text-fg-faint">
                子任务
              </div>
              {(detail.children?.length ?? 0) === 0 ? (
                <div className="mt-1 text-[11.5px] italic text-fg-fainter">无</div>
              ) : (
                <div className="mt-1 flex flex-col gap-0.5">
                  {detail.children.map((c: any) => (
                    <div key={c.id} className="flex items-baseline gap-1.5 text-[12px]">
                      <span className="font-mono text-[10.5px] text-fg-fainter">#{c.id}</span>
                      <span className="truncate text-fg-default">{c.subject}</span>
                      <span className="ml-auto shrink-0 text-[10.5px] text-fg-fainter">
                        {c.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ── Journal tabs ── */}
            <div className="flex items-center gap-1 border-b border-border-subtle px-3.5 py-1.5">
              {[
                { id: "notes", label: "说明" },
                { id: "history", label: "历史记录" },
              ].map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id as "notes" | "history")}
                  className={`rounded-sm px-2 py-0.5 text-[11.5px] transition-colors ${
                    tab === t.id
                      ? "bg-bg-raised text-fg-default"
                      : "text-fg-faint hover:text-fg-muted"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="px-3.5 py-2">
              {tab === "notes" ? (
                notes.length === 0 ? (
                  <div className="py-3 text-center text-[11.5px] italic text-fg-fainter">
                    暂无说明
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {notes.map((j: any) => (
                      <div key={j.id}>
                        <div className="flex items-baseline gap-1.5 text-[10.5px] text-fg-fainter">
                          <span className="font-medium text-fg-muted">{j.user}</span>
                          <span>更新于 {fmtTime(j.createdAt)}</span>
                        </div>
                        <div className="mt-1 rounded-sm bg-bg-raised/40 px-2.5 py-1.5 text-[12px] leading-[1.7] text-fg-default">
                          <MarkdownBlock noProse>{j.notes}</MarkdownBlock>
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <div className="flex flex-col gap-1">
                  {(detail.journals ?? []).map((j: any) => (
                    <div
                      key={j.id}
                      className="flex items-baseline gap-2 border-b border-border-subtle/40 py-1 text-[11.5px] last:border-b-0"
                    >
                      <span className="w-[52px] shrink-0 text-fg-muted">{j.user}</span>
                      <span className="text-fg-default">
                        {j.notes ? "添加说明" : "更新属性"}
                      </span>
                      <span className="ml-auto shrink-0 text-[10.5px] text-fg-fainter">
                        {fmtTime(j.createdAt)}
                      </span>
                    </div>
                  ))}
                  {(detail.journals?.length ?? 0) === 0 && (
                    <div className="py-3 text-center text-[11.5px] italic text-fg-fainter">
                      暂无记录
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
