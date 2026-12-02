// Data Sources plugin — side panel.
// Query editor + results table for Neo4j/MySQL data sources.

import { useCallback, useEffect, useMemo, useState, useRef, lazy, Suspense } from "react";
import {
  Database, Play, Clock, Table2, Loader2, ArrowUp, ArrowDown, Filter, X, Plus, Trash2,
  Settings2, ArrowLeft, ChevronDown, ChevronRight, Zap, CheckCircle2, XCircle,
} from "lucide-react";
import type { PanelProps, PluginClientExports } from "@tianshu-ai/plugin-sdk/client";
import { subscribeToWsEvent, usePluginT } from "@tianshu-ai/plugin-sdk/client";

const API_BASE = "/api/p/datasource";

interface Source {
  name: string;
  type: string;
  description: string;
  /** "tenant" = shared with everyone in the tenant, "user" = this
   *  account only. Surfaced in the picker so a shared connection is not
   *  mistaken for one of your own. */
  scope?: "tenant" | "user";
}

interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  durationMs?: number;
  error?: string;
}

function DataSourcePanel(_props: PanelProps) {
  const t = usePluginT("datasource");
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [query, setQuery] = useState("");
  // REST-specific state
  const [restMethod, setRestMethod] = useState<string>("GET");
  const [restPath, setRestPath] = useState("");
  const [restBody, setRestBody] = useState("");
  const [restHeaders, setRestHeaders] = useState<Array<{ key: string; value: string }>>([]);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<Array<{ source: string; query: string; at: number }>>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [schema, setSchema] = useState<string | null>(null);
  const [showSchema, setShowSchema] = useState(false);
  // "query" is the normal editor; "connections" swaps the whole body for
  // the user's own MCP-style connection manager. Same panel, no modal:
  // the panel is ~320px wide, so a dialog would be more chrome than content.
  const [view, setView] = useState<"query" | "connections">("query");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Listen for agent-pushed queries via ds_panel_fill WS event
  useEffect(() => {
    return subscribeToWsEvent<{
      type: string;
      event?: string;
      payload?: { source?: string; query?: string; body?: string; headers?: Record<string, string>; autoRun?: boolean };
    }>("plugin_event", (raw) => {
      if (raw.event !== "datasource:ds_panel_fill") return;
      const ev = raw.payload ?? {};
      if (ev.source) setSelected(ev.source);
      if (ev.query) {
        // Parse "METHOD /path" format for REST sources
        const METHODS = new Set(["GET","POST","PUT","PATCH","DELETE","HEAD","OPTIONS"]);
        const trimmed = ev.query.trim();
        const spaceIdx = trimmed.indexOf(" ");
        if (spaceIdx > 0 && METHODS.has(trimmed.slice(0, spaceIdx).toUpperCase())) {
          setRestMethod(trimmed.slice(0, spaceIdx).toUpperCase());
          setRestPath(trimmed.slice(spaceIdx + 1).trim());
        } else {
          setRestPath(trimmed);
        }
        setQuery(ev.query);
      }
      if (ev.body) setRestBody(ev.body);
      if (ev.headers) {
        const entries = Object.entries(ev.headers).map(([key, value]) => ({ key, value }));
        if (entries.length > 0) setRestHeaders(entries);
      }
      // Auto-run: directly fire the query
      if (ev.autoRun && ev.source && ev.query) {
        const src = ev.source;
        const q = ev.query;
        setRunning(true);
        setResult(null);
        const start = Date.now();
        fetch(`${API_BASE}/query`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: src, query: q }),
        })
          .then((r) => r.json())
          .then((d: { error?: string; columns?: string[]; rows?: Record<string, unknown>[]; rowCount?: number }) => {
            const durationMs = Date.now() - start;
            if (d.error) {
              setResult({ columns: [], rows: [], rowCount: 0, error: d.error, durationMs });
            } else {
              setResult({ columns: d.columns ?? [], rows: d.rows ?? [], rowCount: d.rowCount ?? 0, durationMs });
            }
          })
          .catch((err) => setResult({ columns: [], rows: [], rowCount: 0, error: String(err), durationMs: Date.now() - start }))
          .finally(() => setRunning(false));
      }
    });
  }, []);

  const reloadSources = useCallback(() => {
    fetch(`${API_BASE}/connections`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { connections?: Source[] } | null) => {
        const list = d?.connections ?? [];
        setSources(list);
        setSelected((prev) =>
          prev && list.some((s) => s.name === prev) ? prev : (list[0]?.name ?? ""),
        );
      })
      .catch(() => {});
  }, []);

  // Load sources
  useEffect(() => {
    fetch(`${API_BASE}/connections`, { credentials: "include" })
      .then((r) => r.ok ? r.json() : null)
      .then((d: { connections?: Source[] } | null) => {
        const list = d?.connections ?? [];
        setSources(list);
        if (list.length > 0 && !selected) setSelected(list[0]!.name);
      })
      .catch(() => {});
  }, []);

  // Load schema when source changes
  useEffect(() => {
    if (!selected) return;
    setSchema(null);
    fetch(`${API_BASE}/schema/${encodeURIComponent(selected)}`, { credentials: "include" })
      .then((r) => r.ok ? r.json() : null)
      .then((d: { text?: string } | null) => setSchema(d?.text ?? null))
      .catch(() => {});
  }, [selected]);

  const selectedSource = sources.find((s) => s.name === selected);
  const isRest = selectedSource?.type === "rest";

  const runQuery = useCallback(async () => {
    if (!selected || running) return;
    // Build query string and params based on source type
    let queryStr = "";
    let params: Record<string, unknown> | undefined;
    let extraHeaders: Record<string, string> | undefined;
    if (isRest) {
      if (!restPath.trim()) return;
      queryStr = `${restMethod} ${restPath.trim()}`;
      if ((restMethod === "POST" || restMethod === "PUT" || restMethod === "PATCH") && restBody.trim()) {
        try { params = JSON.parse(restBody.trim()); } catch { params = { _raw: restBody.trim() }; }
      }
      if (restHeaders.length > 0) {
        extraHeaders = {};
        for (const h of restHeaders) {
          if (h.key.trim()) extraHeaders[h.key.trim()] = h.value;
        }
      }
    } else {
      if (!query.trim()) return;
      queryStr = query.trim();
    }
    setRunning(true);
    setResult(null);
    const start = Date.now();
    try {
      const body: Record<string, unknown> = { source: selected, query: queryStr };
      if (params) body.params = params;
      if (extraHeaders) body.extraHeaders = extraHeaders;
      const res = await fetch(`${API_BASE}/query`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { error?: string; columns?: string[]; rows?: Record<string, unknown>[]; rowCount?: number };
      const durationMs = Date.now() - start;
      if (data.error) {
        setResult({ columns: [], rows: [], rowCount: 0, error: data.error, durationMs });
      } else {
        setResult({ columns: data.columns ?? [], rows: data.rows ?? [], rowCount: data.rowCount ?? 0, durationMs });
      }
      setHistory((prev) => [{ source: selected, query: queryStr, at: Date.now() }, ...prev.slice(0, 19)]);
    } catch (err) {
      setResult({ columns: [], rows: [], rowCount: 0, error: String(err), durationMs: Date.now() - start });
    } finally {
      setRunning(false);
    }
  }, [selected, query, running, isRest, restMethod, restPath, restBody, restHeaders]);

  const placeholder = selectedSource?.type === "neo4j"
    ? t("panel.placeholderNeo4j")
    : selectedSource?.type === "rest"
    ? t("panel.placeholderRest")
    : t("panel.placeholderSql");

  return (
    <div className="flex h-full flex-col text-sm">
      {/* Header: source selector */}
      <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
        <Database size={14} className="text-fg-faint" />
        <select
          className="flex-1 rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default"
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
        >
          {sources.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name} ({s.type}){s.scope === "user" ? " · " + t("panel.scopeUser") : s.scope === "tenant" ? " · " + t("panel.scopeTenant") : ""}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setShowSchema((v) => !v)}
          className={`rounded px-2 py-1 text-xs ${showSchema ? "bg-brand-600 text-white" : "text-fg-muted hover:bg-bg-raised"}`}
          title={t("panel.schemaTitle")}
        >
          <Table2 size={12} />
        </button>
        <button
          type="button"
          onClick={() => setShowHistory((v) => !v)}
          className={`rounded px-2 py-1 text-xs ${showHistory ? "bg-brand-600 text-white" : "text-fg-muted hover:bg-bg-raised"}`}
          title={t("panel.historyTitle")}
        >
          <Clock size={12} />
        </button>
        <button
          type="button"
          onClick={() => setView((v) => (v === "query" ? "connections" : "query"))}
          className={`rounded px-2 py-1 text-xs ${view === "connections" ? "bg-brand-600 text-white" : "text-fg-muted hover:bg-bg-raised"}`}
          title={t("panel.manageConnections")}
        >
          <Settings2 size={12} />
        </button>
      </div>

      {view === "connections" ? (
        <MyConnections
          onBack={() => setView("query")}
          onChanged={reloadSources}
        />
      ) : (
        <>

      {/* Schema panel */}
      {showSchema && schema && (
        <div className="max-h-[200px] overflow-auto border-b border-border-subtle bg-bg-raised/30 px-3 py-2 text-xs text-fg-muted whitespace-pre-wrap">
          {schema}
        </div>
      )}

      {/* History panel */}
      {showHistory && history.length > 0 && (
        <div className="max-h-[150px] overflow-auto border-b border-border-subtle bg-bg-raised/30">
          {history.map((h, i) => (
            <button
              key={i}
              type="button"
              className="w-full truncate px-3 py-1 text-left text-xs text-fg-muted hover:bg-bg-hover"
              onClick={() => { setQuery(h.query); setSelected(h.source); setShowHistory(false); }}
            >
              <span className="text-fg-faint">[{h.source}]</span> {h.query}
            </button>
          ))}
        </div>
      )}

      {/* Query editor */}
      <div className="flex flex-col border-b border-border-subtle">
        {isRest ? (
          <RestQueryEditor
            method={restMethod}
            onMethodChange={setRestMethod}
            path={restPath}
            onPathChange={setRestPath}
            body={restBody}
            onBodyChange={setRestBody}
            headers={restHeaders}
            onHeadersChange={setRestHeaders}
            onRun={runQuery}
            running={running}
            baseUrl={(selectedSource as any)?.uri || ""}
          />
        ) : (
          <>
            <textarea
              ref={textareaRef}
              className="min-h-[80px] resize-y bg-transparent px-3 py-2 font-mono text-xs text-fg-default placeholder:text-fg-fainter focus:outline-none"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  runQuery();
                }
              }}
            />
            <div className="flex items-center justify-between px-3 py-1.5">
              <span className="text-xs text-fg-fainter">{t("panel.hintRun")}</span>
              <button
                type="button"
                onClick={runQuery}
                disabled={running || !query.trim()}
                className="inline-flex items-center gap-1 rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-40"
              >
                {running ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                {t("panel.run")}
              </button>
            </div>
          </>
        )}
      </div>

      {/* Results */}
      {result && !result.error && result.rows.length > 0 ? (
        <ResultTable result={result} />
      ) : (
        <div className="flex-1 overflow-auto">
          {result?.error && (
            <div className="px-3 py-2 text-xs text-danger">{result.error}</div>
          )}
          {result && !result.error && result.rows.length === 0 && (
            <div className="px-3 py-2 text-fg-faint">{t("panel.noResults")}</div>
          )}
        </div>
      )}

      {/* Status bar */}
      {result && (
        <div className="flex items-center justify-between border-t border-border-subtle px-3 py-1 text-xs text-fg-faint">
          <span>{t("panel.rowCount", { n: result.rowCount })}</span>
          {result.durationMs !== undefined && <span>{result.durationMs}ms</span>}
        </div>
      )}
        </>
      )}
    </div>
  );
}

// ─── REST Query Editor ──────────────────────────────────────

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
const METHOD_COLORS: Record<string, string> = {
  GET: "text-green-400",
  POST: "text-yellow-400",
  PUT: "text-blue-400",
  PATCH: "text-orange-400",
  DELETE: "text-red-400",
  HEAD: "text-purple-400",
  OPTIONS: "text-fg-muted",
};

// ─── My Connections (user-scoped manager inside the panel) ───
//
// Deliberately a compact inline view rather than a modal: the panel is
// narrow, connections are few, and the fields are driven by whatever the
// server reports for each driver — so adding a new driver needs no change
// here.
function MyConnections({
  onBack,
  onChanged,
}: {
  onBack: () => void;
  onChanged: () => void;
}) {
  const t = usePluginT("datasource");
  const [types, setTypes] = useState<DriverType[]>([]);
  const [conns, setConns] = useState<Record<string, ConnectionEntry>>({});
  const [openName, setOpenName] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<Record<string, { ok: boolean; msg: string }>>({});

  const load = useCallback(() => {
    fetch(`${API_BASE}/types`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { types?: DriverType[] } | null) => {
        const list = d?.types ?? [];
        setTypes(list);
        setNewType((prev) => prev || (list[0]?.id ?? ""));
      })
      .catch(() => {});
    fetch(`${API_BASE}/user-connections`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { connections?: Record<string, ConnectionEntry> } | null) => {
        setConns(d?.connections ?? {});
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = useCallback(
    async (next: Record<string, ConnectionEntry>) => {
      setBusy(true);
      setError(null);
      try {
        const r = await fetch(`${API_BASE}/user-connections`, {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ connections: next }),
        });
        const d = await r.json();
        if (!d.ok) throw new Error(d.error || "Save failed");
        setConns(next);
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  const remove = useCallback(
    async (name: string) => {
      setBusy(true);
      setError(null);
      try {
        const r = await fetch(
          `${API_BASE}/user-connections/${encodeURIComponent(name)}`,
          { method: "DELETE", credentials: "include" },
        );
        const d = await r.json();
        if (!d.ok) throw new Error(d.error || "Delete failed");
        setConns((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  const runTest = useCallback(async (name: string) => {
    setTest((prev) => ({ ...prev, [name]: { ok: false, msg: "…" } }));
    try {
      const r = await fetch(`${API_BASE}/test/${encodeURIComponent(name)}`, {
        method: "POST",
        credentials: "include",
      });
      const d = await r.json();
      setTest((prev) => ({
        ...prev,
        [name]: { ok: !!d.ok, msg: d.ok ? t("ds.connected") : d.error || t("ds.failed") },
      }));
    } catch (err) {
      setTest((prev) => ({
        ...prev,
        [name]: { ok: false, msg: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, [t]);

  const add = useCallback(() => {
    const name = newName.trim().replace(/[^a-zA-Z0-9_-]/g, "-");
    if (!name || conns[name]) {
      setError(name ? `"${name}" already exists` : "name is required");
      return;
    }
    setError(null);
    setConns((prev) => ({ ...prev, [name]: { type: newType, description: "" } }));
    setNewName("");
    setAdding(false);
    setOpenName(name);
  }, [newName, newType, conns]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          className="rounded p-1 text-fg-muted hover:bg-bg-raised"
          title={t("panel.backToQuery")}
        >
          <ArrowLeft size={13} />
        </button>
        <span className="flex-1 text-xs font-medium text-fg-default">
          {t("panel.myConnections")}
        </span>
        <button
          type="button"
          onClick={() => setAdding(true)}
          disabled={adding}
          className="inline-flex items-center gap-1 rounded border border-border-default px-2 py-1 text-xs text-fg-muted hover:bg-bg-raised disabled:opacity-50"
        >
          <Plus size={11} /> {t("ds.add")}
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-auto px-3 py-2">
        {adding && (
          <div className="space-y-1.5 rounded-md border border-dashed border-border-default p-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t("ds.connectionName")}
              autoFocus
              autoComplete="off"
              className="w-full rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default outline-none focus:border-brand-500"
            />
            <div className="flex items-center gap-1.5">
              <select
                value={newType}
                onChange={(e) => setNewType(e.target.value)}
                className="flex-1 rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default"
              >
                {types.map((dt) => (
                  <option key={dt.id} value={dt.id}>{dt.name}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={add}
                className="rounded bg-brand-600 px-2 py-1 text-xs font-medium text-white hover:bg-brand-500"
              >
                {t("ds.add")}
              </button>
              <button
                type="button"
                onClick={() => { setAdding(false); setNewName(""); }}
                className="rounded px-2 py-1 text-xs text-fg-faint hover:text-fg-default"
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}

        {Object.keys(conns).length === 0 && !adding && (
          <p className="px-1 py-3 text-xs text-fg-faint">{t("ds.noConnections")}</p>
        )}

        {Object.entries(conns).map(([name, conn]) => {
          const driver = types.find((dt) => dt.id === conn.type);
          const expanded = openName === name;
          const res = test[name];
          return (
            <div key={name} className="rounded-md border border-border-subtle">
              <div className="flex items-center gap-1.5 px-2 py-1.5">
                <button
                  type="button"
                  onClick={() => setOpenName(expanded ? null : name)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <span className="truncate text-xs font-medium text-fg-default">{name}</span>
                  <span className="rounded bg-bg-raised px-1 py-0.5 text-[10px] text-fg-faint">
                    {conn.type}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => runTest(name)}
                  title={t("ds.testConnection")}
                  className="rounded p-1 text-fg-faint hover:bg-bg-raised hover:text-fg-default"
                >
                  <Zap size={11} />
                </button>
                <button
                  type="button"
                  onClick={() => remove(name)}
                  disabled={busy}
                  title={t("common.delete")}
                  className="rounded p-1 text-fg-faint hover:bg-rose-950/40 hover:text-danger disabled:opacity-50"
                >
                  <Trash2 size={11} />
                </button>
              </div>

              {res && (
                <div className={`flex items-center gap-1 px-2 pb-1 text-[11px] ${res.ok ? "text-success" : "text-danger"}`}>
                  {res.ok ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                  <span className="truncate">{res.msg}</span>
                </div>
              )}

              {expanded && (
                <div className="space-y-1.5 border-t border-border-subtle px-2 py-2">
                  <input
                    value={String(conn.description ?? "")}
                    onChange={(e) =>
                      setConns((prev) => ({
                        ...prev,
                        [name]: { ...prev[name]!, description: e.target.value },
                      }))
                    }
                    placeholder={t("ds.description")}
                    className="w-full rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default outline-none focus:border-brand-500"
                  />
                  {driver?.fields.map((f) => {
                    if (f.showWhen) {
                      const visible = Object.entries(f.showWhen).every(
                        ([k, v]) => String((conn as Record<string, unknown>)[k] ?? "") === v,
                      );
                      if (!visible) return null;
                    }
                    return (
                      <input
                        key={f.key}
                        type={f.secret ? "password" : "text"}
                        value={String((conn as Record<string, unknown>)[f.key] ?? "")}
                        onChange={(e) =>
                          setConns((prev) => ({
                            ...prev,
                            [name]: { ...prev[name]!, [f.key]: e.target.value },
                          }))
                        }
                        placeholder={`${t(f.label)}${f.placeholder ? ` — ${f.placeholder}` : ""}`}
                        autoComplete="off"
                        data-1p-ignore
                        className="w-full rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default outline-none focus:border-brand-500"
                      />
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => save(conns)}
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded bg-brand-600 px-2 py-1 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-50"
                  >
                    {busy && <Loader2 size={11} className="animate-spin" />}
                    {t("common.save")}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && (
        <div className="border-t border-border-subtle px-3 py-1.5 text-[11px] text-danger">
          {error}
        </div>
      )}
    </div>
  );
}

// ─── Driver field types (mirrors /types payload) ─────────────

interface DriverField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  required?: boolean;
  fieldType?: "text" | "select";
  options?: Array<{ value: string; label: string }>;
  showWhen?: Record<string, string>;
}

interface DriverType {
  id: string;
  name: string;
  fields: DriverField[];
}

interface ConnectionEntry {
  type: string;
  description?: string;
  [key: string]: unknown;
}

function RestQueryEditor({
  method, onMethodChange, path, onPathChange,
  body, onBodyChange, headers, onHeadersChange,
  onRun, running, baseUrl,
}: {
  method: string;
  onMethodChange: (m: string) => void;
  path: string;
  onPathChange: (p: string) => void;
  body: string;
  onBodyChange: (b: string) => void;
  headers: Array<{ key: string; value: string }>;
  onHeadersChange: (h: Array<{ key: string; value: string }>) => void;
  onRun: () => void;
  running: boolean;
  baseUrl: string;
}) {
  const t = usePluginT("datasource");
  const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
  const [activeTab, setActiveTab] = useState<"body" | "headers">("body");

  return (
    <div className="flex flex-col gap-0">
      {/* Method + Path row */}
      <div className="flex items-center gap-1.5 px-3 py-2">
        <select
          value={method}
          onChange={(e) => onMethodChange(e.target.value)}
          className={`rounded border border-border-default bg-bg-elevated px-2 py-1.5 text-xs font-bold ${METHOD_COLORS[method] ?? "text-fg-default"}`}
          style={{ minWidth: 80 }}
        >
          {HTTP_METHODS.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <input
          type="text"
          className="flex-1 rounded border border-border-default bg-bg-elevated px-2 py-1.5 font-mono text-xs text-fg-default placeholder:text-fg-fainter focus:outline-none focus:border-accent"
          value={path}
          onChange={(e) => onPathChange(e.target.value)}
          placeholder="/endpoint?param=value"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              onRun();
            }
          }}
        />
        <button
          type="button"
          onClick={onRun}
          disabled={running || !path.trim()}
          className="inline-flex items-center gap-1 rounded bg-brand-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-40"
        >
          {running ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
          Send
        </button>
      </div>

      {/* Tabs: Body / Headers */}
      <div className="flex items-center gap-0 border-b border-border-subtle px-3">
        {hasBody && (
          <button
            type="button"
            onClick={() => setActiveTab("body")}
            className={`px-3 py-1 text-xs font-medium border-b-2 transition-colors ${
              activeTab === "body" ? "border-accent text-accent" : "border-transparent text-fg-muted hover:text-fg-default"
            }`}
          >
            Body
          </button>
        )}
        <button
          type="button"
          onClick={() => setActiveTab("headers")}
          className={`px-3 py-1 text-xs font-medium border-b-2 transition-colors ${
            activeTab === "headers" ? "border-accent text-accent" : "border-transparent text-fg-muted hover:text-fg-default"
          }`}
        >
          Headers{headers.length > 0 ? ` (${headers.length})` : ""}
        </button>
        <span className="ml-auto text-[10px] text-fg-fainter">{t("panel.hintRun")}</span>
      </div>

      {/* Body editor */}
      {hasBody && activeTab === "body" && (
        <textarea
          className="min-h-[80px] resize-y bg-transparent px-3 py-2 font-mono text-xs text-fg-default placeholder:text-fg-fainter focus:outline-none"
          value={body}
          onChange={(e) => onBodyChange(e.target.value)}
          placeholder='{"key": "value"}'
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              onRun();
            }
          }}
        />
      )}

      {/* Headers editor */}
      {activeTab === "headers" && (
        <div className="px-3 py-2 space-y-1">
          {headers.map((h, i) => (
            <div key={i} className="flex items-center gap-1">
              <input
                className="flex-1 rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default placeholder:text-fg-fainter"
                placeholder="Header name"
                value={h.key}
                onChange={(e) => {
                  const next = [...headers];
                  next[i] = { ...next[i]!, key: e.target.value };
                  onHeadersChange(next);
                }}
              />
              <input
                className="flex-1 rounded border border-border-default bg-bg-elevated px-2 py-1 text-xs text-fg-default placeholder:text-fg-fainter"
                placeholder="Value"
                value={h.value}
                onChange={(e) => {
                  const next = [...headers];
                  next[i] = { ...next[i]!, value: e.target.value };
                  onHeadersChange(next);
                }}
              />
              <button
                type="button"
                onClick={() => onHeadersChange(headers.filter((_, j) => j !== i))}
                className="rounded p-1 text-fg-fainter hover:text-danger"
              >
                <Trash2 size={10} />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => onHeadersChange([...headers, { key: "", value: "" }])}
            className="inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg-default"
          >
            <Plus size={10} /> Add header
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Enhanced Result Table ───────────────────────────────────

type SortDir = "asc" | "desc" | null;

function ResultTable({ result }: { result: QueryResult }) {
  const t = usePluginT("datasource");
  const { columns, rows } = result;
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>(null);
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [filterOpen, setFilterOpen] = useState<string | null>(null);
  const dragRef = useRef<{ col: string; startX: number; startW: number } | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  // Default column width
  const getW = (col: string) => colWidths[col] ?? 150;

  // Drag resize
  const onMouseDown = useCallback((col: string, e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { col, startX: e.clientX, startW: getW(col) };
    const onMove = (me: MouseEvent) => {
      if (!dragRef.current) return;
      const diff = me.clientX - dragRef.current.startX;
      const newW = Math.max(50, dragRef.current.startW + diff);
      setColWidths((prev) => ({ ...prev, [dragRef.current!.col]: newW }));
    };
    const onUp = () => {
      dragRef.current = null;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [colWidths]);

  // Sort toggle
  const toggleSort = useCallback((col: string) => {
    if (sortCol === col) {
      setSortDir((d) => d === "asc" ? "desc" : d === "desc" ? null : "asc");
      if (sortDir === "desc") setSortCol(null);
    } else {
      setSortCol(col);
      setSortDir("asc");
    }
  }, [sortCol, sortDir]);

  // Filter + sort rows
  const processedRows = useMemo(() => {
    let filtered = rows;
    // Apply filters
    for (const [col, val] of Object.entries(filters)) {
      if (!val) continue;
      const lower = val.toLowerCase();
      filtered = filtered.filter((r) => formatCell(r[col]).toLowerCase().includes(lower));
    }
    // Apply sort
    if (sortCol && sortDir) {
      const dir = sortDir === "asc" ? 1 : -1;
      filtered = [...filtered].sort((a, b) => {
        const av = a[sortCol];
        const bv = b[sortCol];
        if (av === bv) return 0;
        if (av === null || av === undefined) return dir;
        if (bv === null || bv === undefined) return -dir;
        if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
        return String(av).localeCompare(String(bv)) * dir;
      });
    }
    return filtered;
  }, [rows, filters, sortCol, sortDir]);

  const activeFilters = Object.values(filters).filter(Boolean).length;

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Filter count bar */}
      {activeFilters > 0 && (
        <div className="flex items-center gap-2 border-b border-border-subtle bg-bg-raised/30 px-3 py-1 text-xs text-fg-muted">
          <Filter size={10} />
          <span>{t("panel.filterActive", { active: activeFilters, filtered: processedRows.length, total: rows.length })}</span>
          <button
            type="button"
            onClick={() => setFilters({})}
            className="ml-auto text-fg-faint hover:text-fg-default"
          >
            <X size={10} /> {t("panel.clear")}
          </button>
        </div>
      )}

      <div ref={tableRef} className="flex-1 overflow-auto">
        <table className="text-xs" style={{ minWidth: "100%", borderCollapse: "collapse" }}>
          <thead className="sticky top-0 z-10">
            <tr className="border-b border-border-subtle bg-bg-raised">
              {columns.map((col) => (
                <th
                  key={col}
                  className="relative select-none border-r border-border-subtle/30 px-2 py-1.5 text-left font-medium text-fg-muted"
                  style={{ width: getW(col), minWidth: 50, maxWidth: getW(col) }}
                >
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="flex-1 truncate text-left hover:text-fg-default"
                      onClick={() => toggleSort(col)}
                    >
                      {col}
                    </button>
                    {sortCol === col && sortDir === "asc" && <ArrowUp size={10} className="text-brand-500" />}
                    {sortCol === col && sortDir === "desc" && <ArrowDown size={10} className="text-brand-500" />}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setFilterOpen(filterOpen === col ? null : col); }}
                      className={`rounded p-0.5 ${filters[col] ? "text-brand-500" : "text-fg-fainter hover:text-fg-muted"}`}
                    >
                      <Filter size={9} />
                    </button>
                  </div>
                  {/* Filter input dropdown */}
                  {filterOpen === col && (
                    <div className="absolute left-0 top-full z-20 min-w-[160px] rounded border border-border-default bg-bg-surface p-1 shadow-lg">
                      <input
                        className="w-full rounded border border-border-default bg-bg-default px-2 py-1 text-xs text-fg-default outline-none placeholder:text-fg-fainter"
                        placeholder={t("panel.filterPlaceholder", { col })}
                        value={filters[col] ?? ""}
                        onChange={(e) => setFilters((p) => ({ ...p, [col]: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === "Enter" || e.key === "Escape") setFilterOpen(null); }}
                        autoFocus
                      />
                      {filters[col] && (
                        <button
                          type="button"
                          className="mt-1 w-full rounded px-2 py-0.5 text-xs text-fg-muted hover:bg-bg-hover"
                          onClick={() => { setFilters((p) => { const n = { ...p }; delete n[col]; return n; }); setFilterOpen(null); }}
                        >
                          {t("panel.clearFilter")}
                        </button>
                      )}
                    </div>
                  )}
                  {/* Resize handle */}
                  <div
                    className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-brand-500/30"
                    onMouseDown={(e) => onMouseDown(col, e)}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {processedRows.map((row, i) => (
              <tr key={i} className="border-b border-border-subtle/30 hover:bg-bg-hover/30">
                {columns.map((col) => (
                  <td
                    key={col}
                    className="truncate border-r border-border-subtle/15 px-2 py-1 text-fg-default"
                    style={{ maxWidth: getW(col) }}
                    title={formatCell(row[col])}
                  >
                    {formatCell(row[col])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const exports: PluginClientExports = {
  components: {
    DataSourcePanel,
  },
};

export default exports;
