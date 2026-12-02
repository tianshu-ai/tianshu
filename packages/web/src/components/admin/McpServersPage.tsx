// Cross-source MCP servers admin page (host-shipped, not a plugin
// contribution). Renders two groups:
//
//   - Plugin-contributed servers — read-only, owned by whichever
//     plugin declared `contributes.toolsets[]`. We tell the user
//     "edit by enabling/disabling the plugin" rather than letting
//     them mutate plugin-owned config from here.
//
//   - User-configured servers — full CRUD: add, edit, delete,
//     enable/disable, manual refresh. Persisted in the tenant
//     config under `mcp.servers[]`.
//
// Backend: GET /api/mcp/servers → list with `source` field.
//          POST/PATCH/DELETE /api/mcp/servers[/:id] → CRUD on the
//          user side. POST /api/mcp/servers/:id/refresh → re-probe.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useUiPrimitives } from "@tianshu-ai/plugin-sdk/client";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  XCircle,
} from "lucide-react";
import { useT } from "../../hooks/useT";
import { useChatStore } from "../../stores/chat-store";

/** Runtime origin of an entry. `platform` and `tenant` are both
 *  host-configured; they differ only in which config file owns them,
 *  which is what the admin pages split on. */
type McpSource = "plugin" | "platform" | "tenant" | "user";

interface ServerEntry {
  source: McpSource;
  sourceId: string;
  id: string;
  displayName: string;
  enabled: boolean;
  providerName: string;
  toolCount: number;
  snapshot: McpToolsetSnapshot | null;
  userEntry?: UserEntryShape;
}

interface UserEntryShape {
  id: string;
  displayName?: string;
  url: string;
  prefix?: string;
  upstreamHost?: string;
  enabled: boolean;
  /** Sent on every upstream request. Secret values come back masked. */
  headers?: Record<string, string>;
  /** Set on the tenant page for entries that come from the platform
   *  layer: read-only except for the enable/disable toggle. */
  inherited?: boolean;
}

interface McpToolsetSnapshot {
  name: string;
  prefix: string;
  endpoint: string | undefined;
  tools: { toolName: string; upstream: { name: string; description?: string } }[];
  lastRefreshAt: number | undefined;
  lastError: string | undefined;
}

interface ApiResponse {
  /** Merged runtime view the agent sees. */
  servers: ServerEntry[];
  /** `~/.tianshu/config.json` → mcp.servers[]. */
  platformServers?: UserEntryShape[];
  /** This tenant's own overrides, `<tenant>/config.json` → mcp.servers[]. */
  overrides?: UserEntryShape[];
  /** Platform ids this tenant switched off via `mcp.disabled[]`. */
  disabled?: string[];
}

/**
 * One MCP admin page, two scopes.
 *
 * `platform` edits `~/.tianshu/config.json` → mcp.servers[]: the set every
 * tenant inherits. `tenant` edits `<tenant>/config.json` → mcp.servers[]:
 * this tenant's overrides, matched by id. They are separate pages on
 * purpose — a single page listing both layers left the operator guessing
 * which one a Save would touch (same split as platform vs tenant models).
 *
 * Plugin-contributed servers stay visible on the platform page: they are
 * process-wide, not per-tenant, and read-only from here either way.
 */
export default function McpServersPage({
  scope = "platform",
}: {
  scope?: "platform" | "tenant";
}) {
  const t = useT();
  const tenantId = useChatStore((s) => s.me?.tenantId ?? "");

  const [servers, setServers] = useState<ServerEntry[] | null>(null);
  const [pluginServers, setPluginServers] = useState<ServerEntry[]>([]);
  const [platformIds, setPlatformIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [own, setOwn] = useState<UserEntryShape[]>([]);

  const isTenant = scope === "tenant";
  const ownUrl = isTenant
    ? `/api/admin/tenants/${encodeURIComponent(tenantId)}/mcp`
    : "/api/admin/mcp/servers";

  const fetchServers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch("/api/mcp/servers", { credentials: "include" });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      }
      const j = (await r.json()) as ApiResponse;
      const all = j.servers ?? [];
      const platform = j.platformServers ?? [];
      const overrides = j.overrides ?? [];
      const disabled = new Set(j.disabled ?? []);

      setOwn(
        (isTenant ? overrides : platform).map((e) => ({
          id: e.id,
          displayName: e.displayName,
          url: e.url,
          prefix: e.prefix,
          upstreamHost: e.upstreamHost,
          enabled: e.enabled !== false,
          headers: e.headers,
        })),
      );
      setPlatformIds(new Set(platform.map((e) => e.id)));
      setPluginServers(all.filter((s) => s.source === "plugin"));

      // Render from config, not from the merged runtime view: a server
      // that was just added has no toolset until McpManager rebuilds and
      // its first tools/list completes, so the runtime view lags by a
      // moment — filtering by it made a successful save look like
      // nothing happened.
      //
      // Scope decides WHICH config:
      //   platform page -> only platform entries (it edits that file)
      //   tenant page   -> platform entries PLUS this tenant's own,
      //                    because a tenant inherits everything the
      //                    platform defines and can only switch those
      //                    inherited ones on/off. Showing only the
      //                    overrides left the tenant page looking empty
      //                    whenever the platform supplied the servers.
      const ownList = isTenant
        ? [
            ...platform.map((e) => ({ ...e, inherited: true })),
            ...overrides.map((e) => ({ ...e, inherited: false })),
          ]
        : platform;
      const runtimeById = new Map(all.map((s) => [s.id, s]));
      setServers(
        ownList.map((e) => {
          // A tenant's `disabled[]` beats whatever the platform entry
          // says — that list IS the tenant's decision about inheritance.
          const effectiveEnabled =
            e.inherited === true && disabled.has(e.id)
              ? false
              : e.enabled !== false;
          const runtime = runtimeById.get(e.id);
          return runtime
            ? { ...runtime, userEntry: e, enabled: effectiveEnabled }
            : {
                source: isTenant ? "tenant" : "platform",
                sourceId: "core",
                id: e.id,
                displayName: e.displayName ?? e.id,
                enabled: effectiveEnabled,
                providerName: e.displayName ?? e.id,
                toolCount: 0,
                snapshot: null,
                userEntry: e,
              };
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [isTenant]);

  useEffect(() => {
    void fetchServers();
  }, [fetchServers]);

  const onSaveEntry = useCallback(
    async (entry: UserEntryShape) => {
      setSaving(true);
      setError(null);
      try {
        // `own` is the writable half of the scope: every platform entry
        // on the platform page, only the tenant's own entries on the
        // tenant page. Inherited entries are never copied into the
        // tenant file — a toggle on one of them records an override.
        const next = [...own];
        const idx = next.findIndex((e) => e.id === entry.id);
        if (idx === -1) next.push(entry);
        else next[idx] = entry;
        const r = await fetch(ownUrl, {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ servers: next }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.message ?? `HTTP ${r.status}`);
        }
        await fetchServers();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [own, ownUrl, fetchServers],
  );

  /**
   * Enable/disable exactly one entry.
   *
   * The mechanism depends on who owns it, and every branch writes only
   * this entry:
   *  - inherited platform entry (tenant page) -> POST .../mcp/disabled,
   *    which records the id instead of copying the platform config
   *  - entry owned by this scope -> PATCH .../mcp/servers/:id
   *
   * Deliberately NOT routed through onSaveEntry: that re-sends the whole
   * list, so a stale array in this tab would revert any entry changed
   * elsewhere in the meantime.
   */
  const onSetEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      setSaving(true);
      setError(null);
      try {
        const inherited = isTenant && platformIds.has(id);
        const url = inherited
          ? `/api/admin/tenants/${encodeURIComponent(tenantId)}/mcp/disabled`
          : isTenant
            ? `/api/admin/tenants/${encodeURIComponent(tenantId)}/mcp/servers/${encodeURIComponent(id)}`
            : `/api/admin/mcp/servers/${encodeURIComponent(id)}`;
        const r = await fetch(url, {
          method: inherited ? "POST" : "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, enabled }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.message ?? `HTTP ${r.status}`);
        }
        // Enabling rebuilds the toolset server-side but its first
        // tools/list is async, so the immediate re-read still sees an
        // empty snapshot. Probe it explicitly and wait for the result
        // before refreshing the list — otherwise the card stays at
        // "0 tools" until the page is reloaded.
        if (enabled) {
          await fetch(
            `/api/mcp/servers/${encodeURIComponent(id)}/refresh`,
            { method: "POST", credentials: "include" },
          ).catch(() => undefined);
        }
        await fetchServers();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [isTenant, tenantId, platformIds, fetchServers],
  );

  const onRemoveEntry = useCallback(
    async (id: string) => {
      setSaving(true);
      setError(null);
      try {
        const next = own.filter((e) => e.id !== id);
        const r = await fetch(ownUrl, {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ servers: next }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.message ?? `HTTP ${r.status}`);
        }
        await fetchServers();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [own, ownUrl, fetchServers],
  );

  const [editing, setEditing] = useState<UserEntryShape | "new" | null>(null);

  return (
    <div className="mx-auto max-w-5xl p-6">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-xl font-semibold text-fg-default">
            <Server size={18} className="text-brand-400" />
            {isTenant ? t("mcp.title.tenant") : t("mcp.title")}
          </h1>
          <p className="mt-1 text-sm text-fg-faint">
            {isTenant ? t("mcp.description.tenant") : t("mcp.description")}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <span
              className={`rounded-full border px-2 py-0.5 font-medium ${
                isTenant
                  ? "border-amber-600/40 bg-amber-500/10 text-amber-300"
                  : "border-link/40 bg-link/10 text-link"
              }`}
            >
              {isTenant ? t("mcp.scope.tenant") : t("mcp.scope.platform")}
            </span>
            <span className="text-fg-fainter">
              {isTenant
                ? t("mcp.scope.tenantHint")
                : t("mcp.scope.platformHint")}
            </span>
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={fetchServers}
            disabled={loading}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-raised/50 disabled:opacity-50"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
            {t("common.refresh")}
          </button>
          <button
            type="button"
            onClick={() => setEditing("new")}
            disabled={saving || (isTenant && !tenantId)}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-brand-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-50"
          >
            <Plus size={12} />
            {t("mcp.addServer")}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-xs text-danger">
          <AlertTriangle size={14} className="mt-px flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {servers && (
        <div className="space-y-6">
          <SourceGroup
            source={isTenant ? "tenant" : "platform"}
            items={servers}
            onEdit={(entry) => setEditing(entry)}
            onSave={onSaveEntry}
            onSetEnabled={onSetEnabled}
            onRemove={onRemoveEntry}
            onChanged={fetchServers}
            inheritedIds={isTenant ? platformIds : undefined}
            busy={saving}
          />
          {!isTenant && pluginServers.length > 0 && (
            <SourceGroup
              source="plugin"
              items={pluginServers}
              onEdit={() => {}}
              onSave={async () => {}}
              onSetEnabled={async () => {}}
              onRemove={async () => {}}
              onChanged={fetchServers}
              busy={saving}
            />
          )}
        </div>
      )}

      {editing && (
        <EditDialog
          mode={editing === "new" ? "create" : "edit"}
          initial={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSave={onSaveEntry}
          onError={setError}
        />
      )}
    </div>
  );
}

function SourceGroup({
  source,
  items,
  onEdit,
  onSave,
  onSetEnabled,
  onRemove,
  onChanged,
  inheritedIds,
  busy,
}: {
  source: McpSource;
  items: ServerEntry[];
  onEdit: (entry: UserEntryShape) => void;
  onSave: (entry: UserEntryShape) => Promise<void>;
  onSetEnabled: (id: string, enabled: boolean) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onChanged: () => Promise<void>;
  /** Ids that come from the platform layer while viewing a tenant
   *  scope — shown as inherited rather than as this tenant's own. */
  inheritedIds?: Set<string>;
  busy: boolean;
}) {
  const t = useT();
  const title = t(
    source === "plugin"
      ? "mcp.group.plugin.title"
      : source === "platform"
        ? "mcp.group.platform.title"
        : source === "tenant"
          ? "mcp.group.tenant.title"
          : "mcp.group.user.title",
  );
  const subtitle = t(
    source === "plugin"
      ? "mcp.group.plugin.subtitle"
      : source === "platform"
        ? "mcp.group.platform.subtitle"
        : source === "tenant"
          ? "mcp.group.tenant.subtitle"
          : "mcp.group.user.subtitle",
  );
  return (
    <section>
      <div className="mb-2 flex items-end justify-between">
        <div>
          <h2 className="text-[13px] font-semibold uppercase tracking-wide text-fg-muted">
            {title}
          </h2>
          <p className="text-xs text-fg-faint">{subtitle}</p>
        </div>
      </div>
      {items.length === 0 ? (
        <EmptyGroup source={source} />
      ) : (
        <div className="space-y-3">
          {items.map((s) => (
            <ServerCard
              key={`${s.source}.${s.sourceId}.${s.id}`}
              server={s}
              onEdit={onEdit}
              onSetEnabled={onSetEnabled}
              onRemove={onRemove}
              onChanged={onChanged}
              inherited={inheritedIds?.has(s.id) ?? false}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function EmptyGroup({ source }: { source: McpSource }) {
  const t = useT();
  if (source === "plugin") {
    return (
      <div className="rounded-md border border-dashed border-border-subtle px-4 py-6 text-center text-sm text-fg-faint">
        {t("mcp.empty.plugin")}
      </div>
    );
  }
  return (
    <div className="rounded-md border border-dashed border-border-subtle px-4 py-6 text-center text-sm text-fg-faint">
      {t("mcp.empty.ownBefore")}{" "}
      <span className="text-fg-muted">{t("mcp.addServer")}</span>{" "}
      {t("mcp.empty.ownAfter")}
    </div>
  );
}

function ServerCard({
  server,
  onEdit,
  onSetEnabled,
  onRemove,
  onChanged,
  inherited,
}: {
  server: ServerEntry;
  /** Re-read the list after a mutation so the card reflects server state. */
  onChanged: () => Promise<void>;
  onEdit: (entry: UserEntryShape) => void;
  /** Enable/disable exactly this entry. The parent picks the right
   *  mechanism (disabled[] for inherited, PATCH for owned). */
  onSetEnabled: (id: string, enabled: boolean) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  inherited: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snap = server.snapshot;
  const tools = snap?.tools ?? [];
  const lastErr = snap?.lastError;
  const endpoint = snap?.endpoint;
  // Inlined (not memoised) so it re-renders when the locale
  // changes; the calc is cheap enough not to need memoisation.
  let lastRefreshAgo: string | null = null;
  if (snap?.lastRefreshAt) {
    const seconds = Math.round((Date.now() - snap.lastRefreshAt) / 1000);
    if (seconds < 60) {
      lastRefreshAgo = t("mcp.refreshedSecondsAgo", { n: seconds });
    } else {
      const m = Math.round(seconds / 60);
      if (m < 60) {
        lastRefreshAgo = t("mcp.refreshedMinutesAgo", { n: m });
      } else {
        lastRefreshAgo = t("mcp.refreshedHoursAgo", { n: Math.round(m / 60) });
      }
    }
  }

  const healthy = server.enabled && !lastErr && tools.length > 0;
  // Plugin entries are read-only here; platform/tenant/user entries are
  // all host-owned and edited as a whole list.
  const isEditable = server.userEntry !== undefined;

  // The POST re-probes upstream and rebuilds the toolset, but the
  // snapshot in this component is a prop — without re-reading the list
  // the card kept showing the pre-refresh tools until a full page
  // reload, which made the button look broken.
  const onRefresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(
        `/api/mcp/servers/${encodeURIComponent(server.id)}/refresh`,
        { method: "POST", credentials: "include" },
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [server.id, onChanged]);

  // Toggling is a save, not an edit: it must not open the dialog.
  // `onEdit` only sets the dialog's editing state, so routing the
  // toggle through it made the button look like it did nothing.
  //
  // An INHERITED entry is never written into the tenant file. The
  // platform owns its url and credentials; copying the whole entry to
  // flip one boolean would freeze this tenant on today's platform
  // values forever. Toggling it records the id in the scope's
  // `disabled` list instead.
  const onToggle = useCallback(async () => {
    if (!server.userEntry) return;
    setBusy(true);
    setError(null);
    try {
      // Every path flips exactly one entry: an inherited platform entry
      // goes to the tenant's disabled[], a tenated/platform-owned one
      // to its own PATCH route. Never the whole list — a PUT here would
      // rewrite servers this toggle has nothing to do with.
      await onSetEnabled(server.id, !server.enabled);
      // Config changed and the toolset was reloaded server-side, but this
      // card still holds the pre-toggle props. Re-read so the label,
      // status dot and tool count flip immediately.
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [server.userEntry, server.id, server.enabled, onSetEnabled, onChanged]);

  const onDelete = useCallback(async () => {
    if (!confirm(t("mcp.confirmDelete", { name: server.displayName }))) return;
    setBusy(true);
    try {
      await onRemove(server.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [server.displayName, server.id, onRemove, onChanged, t]);

  return (
    <div className="overflow-hidden rounded-md border border-border-subtle bg-bg-elevated/60">
      <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="-my-1 -ml-1 mr-2 rounded p-1 text-fg-faint hover:bg-bg-raised/60 hover:text-fg-muted"
          aria-label={open ? t("mcp.collapse") : t("mcp.expand")}
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {!server.enabled ? (
              <span
                className="h-2 w-2 rounded-full bg-fg-fainter"
                title={t("mcp.status.disabled")}
              />
            ) : healthy ? (
              <CheckCircle2 size={14} className="text-success" />
            ) : (
              <XCircle size={14} className="text-danger" />
            )}
            <span className="truncate text-[13px] font-medium text-fg-default">
              {server.displayName}
            </span>
            <span
              className={`rounded-sm px-1.5 py-0.5 text-xs ${
                server.source === "plugin"
                  ? "bg-bg-raised text-fg-muted"
                  : inherited
                    ? "bg-bg-raised text-fg-muted"
                    : server.source === "tenant"
                      ? "bg-amber-950 text-amber-300"
                      : "bg-blue-950 text-link"
              }`}
            >
              {server.source === "plugin"
                ? t("mcp.badge.plugin", { id: server.sourceId })
                : inherited
                  ? t("mcp.badge.inherited")
                  : server.source === "tenant"
                    ? t("mcp.badge.tenant")
                    : t("mcp.badge.user")}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-faint">
            <span>
              {t("mcp.meta.id")} <code className="text-fg-muted">{server.id}</code>
            </span>
            {endpoint && (
              <span>
                {t("mcp.meta.endpoint")}{" "}
                <code className="text-fg-muted">{endpoint}</code>
              </span>
            )}
            {snap?.prefix && snap.prefix !== "" && (
              <span>
                {t("mcp.meta.prefix")}{" "}
                <code className="text-fg-muted">{snap.prefix}</code>
              </span>
            )}
            {lastRefreshAgo && <span>{lastRefreshAgo}</span>}
            {!server.enabled && (
              <span className="text-fg-faint">{t("mcp.parenDisabled")}</span>
            )}
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-1.5">
          <span className="rounded-md border border-border-default bg-bg-base px-2 py-1 text-xs text-fg-muted">
            {t("mcp.toolCount", { n: server.toolCount })}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={busy}
            title={t("common.refresh")}
            className="rounded p-1.5 text-fg-muted hover:bg-bg-raised/60 hover:text-fg-default disabled:opacity-50"
          >
            <RefreshCw size={12} className={busy ? "animate-spin" : undefined} />
          </button>
          {isEditable && server.userEntry && (
            <>
              {/* An inherited entry belongs to the platform layer: the
               *  tenant may only switch it on or off, never edit or
               *  delete it — doing so would fork the platform's config
               *  into a copy that stops tracking platform updates. */}
              {!inherited && (
                <button
                  type="button"
                  onClick={() => onEdit(server.userEntry!)}
                  disabled={busy}
                  title={t("common.edit")}
                  className="rounded p-1.5 text-fg-muted hover:bg-bg-raised/60 hover:text-fg-default disabled:opacity-50"
                >
                  <Pencil size={12} />
                </button>
              )}
              <button
                type="button"
                onClick={onToggle}
                disabled={busy}
                className="rounded-md border border-border-default px-2 py-1 text-xs text-fg-muted hover:bg-bg-raised/50 disabled:opacity-50"
              >
                {server.enabled ? t("common.disable") : t("common.enable")}
              </button>
              {!inherited && (
                <button
                  type="button"
                  onClick={onDelete}
                  disabled={busy}
                  title={t("common.delete")}
                  className="rounded p-1.5 text-danger hover:bg-rose-950/40 disabled:opacity-50"
                >
                  <Trash2 size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {lastErr && (
        <div className="border-b border-border-subtle bg-rose-950/30 px-4 py-2 text-xs text-danger">
          <AlertTriangle size={12} className="mr-1 inline-block" />
          {lastErr}
        </div>
      )}

      {open &&
        (tools.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-fg-faint">
            {endpoint
              ? t("mcp.tools.empty.reachable")
              : !server.enabled
                ? t("mcp.tools.empty.disabled")
                : server.source === "plugin"
                  ? t("mcp.tools.empty.pluginNotReady")
                  : t("mcp.tools.empty.unreachable")}
          </div>
        ) : (
          <table className="w-full text-xs">
            <thead className="border-b border-border-subtle text-left text-xs uppercase tracking-wide text-fg-faint">
              <tr>
                <th className="px-4 py-2 font-medium">{t("mcp.table.toolName")}</th>
                <th className="px-4 py-2 font-medium">{t("mcp.table.upstream")}</th>
                <th className="px-4 py-2 font-medium">{t("mcp.table.description")}</th>
              </tr>
            </thead>
            <tbody>
              {tools.map((tool) => (
                <tr
                  key={tool.toolName}
                  className="border-b border-border-subtle last:border-b-0"
                >
                  <td className="px-4 py-2 align-top font-mono text-xs text-fg-default">
                    {tool.toolName}
                  </td>
                  <td className="px-4 py-2 align-top font-mono text-xs text-fg-faint">
                    {tool.upstream.name}
                  </td>
                  <td className="px-4 py-2 align-top text-fg-muted">
                    {tool.upstream.description ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </div>
  );
}

function EditDialog({
  mode,
  initial,
  onClose,
  onSave,
  onError,
}: {
  mode: "create" | "edit";
  initial: UserEntryShape | null;
  onClose: () => void;
  /** The page owns persistence: it re-sends the whole list for the
   *  scope, so the dialog only has to hand back one entry. */
  onSave: (entry: UserEntryShape) => Promise<void>;
  onError: (err: string) => void;
}) {
  const t = useT();
  const [id, setId] = useState(initial?.id ?? "");
  const [displayName, setDisplayName] = useState(initial?.displayName ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [prefix, setPrefix] = useState(initial?.prefix ?? "");
  const [upstreamHost, setUpstreamHost] = useState(initial?.upstreamHost ?? "");
  // One "Name: value" per line. Kept as free text rather than a row
  // editor: most servers need exactly one Authorization header, and a
  // textarea paste of `Authorization: Bearer ...` is the fastest path.
  // Authentication is chosen, not typed.
  //
  // Every hosted MCP server we care about authenticates the same way: an
  // Authorization header carrying a bearer token. Asking the operator to
  // remember "Authorization" and the "Bearer " prefix is asking them to
  // get one detail wrong and then debug a 401. A mode picker plus a token
  // field writes the header for them.
  //
  // A value shown as MCP_HEADER_MASK is a credential the server keeps
  // encrypted on disk; sending the sentinel back means "keep it".
  const initialAuth = initial?.headers?.["Authorization"];
  const [authMode, setAuthMode] = useState<"none" | "bearer" | "apikey">(
    !initialAuth ? "none" : initialAuth === MCP_HEADER_MASK ? "bearer" : "bearer",
  );
  const [authToken, setAuthToken] = useState(
    initialAuth && initialAuth !== MCP_HEADER_MASK
      ? initialAuth.replace(/^Bearer\s+/i, "")
      : initialAuth ?? "",
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) {
      setValidationError(t("mcp.validation.id"));
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = { id, url, enabled };
      if (displayName) body.displayName = displayName;
      if (prefix !== initial?.prefix) body.prefix = prefix; // preserve "" → empty prefix
      if (upstreamHost) body.upstreamHost = upstreamHost;

      if (authMode !== "none" && !authToken.trim()) {
        setValidationError(t("mcp.validation.authToken"));
        setBusy(false);
        return;
      }
      // An empty map is meaningful: it clears previously saved headers.
      // Omitting the field would instead mean "unchanged", so always
      // send it explicitly.
      body.headers =
        authMode === "bearer"
          ? { Authorization: `Bearer ${authToken.trim()}` }
          : {};

      // The page decides the endpoint and sends the whole list for
      // the scope it is editing; the dialog only normalises one entry.
      await onSave(body as unknown as UserEntryShape);
      // Saved successfully — close. Leaving the dialog open read as "the
      // save did not take", because the list behind it had already
      // updated. Failures keep it open so the message stays visible.
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const { Modal } = useUiPrimitives();
  // Title is rendered by Modal; we drop the inline <h2> the inner
  // form used to carry. Body uses a <form> so submitting still
  // works on Enter inside any input.
  const dialogTitle =
    mode === "create"
      ? t("mcp.dialog.addTitle")
      : t("mcp.dialog.editTitle", { name: initial?.displayName ?? id });
  return (
    <Modal isOpen onClose={onClose} size="sm" title={dialogTitle}>
      <form
        onSubmit={onSubmit}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5"
      >

        <Field label={t("mcp.form.id.label")} hint={t("mcp.form.id.hint")}>
          <input
            type="text"
            value={id}
            onChange={(e) => setId(e.target.value)}
            disabled={mode === "edit"}
            placeholder="my-mcp"
            className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500 disabled:opacity-60"
            required
          />
        </Field>

        <Field
          label={t("mcp.form.displayName.label")}
          hint={t("mcp.form.displayName.hint")}
        >
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="My MCP server"
            className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500"
          />
        </Field>

        <Field label={t("mcp.form.url.label")} hint={t("mcp.form.url.hint")}>
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/mcp"
            className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500"
            required
          />
        </Field>

        <Field
          label={t("mcp.form.prefix.label")}
          hint={t("mcp.form.prefix.hint")}
        >
          <input
            type="text"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            placeholder={`${id}_`}
            className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500"
          />
        </Field>

        <Field
          label={t("mcp.form.upstreamHost.label")}
          hint={t("mcp.form.upstreamHost.hint")}
        >
          <input
            type="text"
            value={upstreamHost}
            onChange={(e) => setUpstreamHost(e.target.value)}
            placeholder="localhost:3200"
            className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500"
          />
        </Field>

        <Field label={t("mcp.form.auth.label")} hint={t("mcp.form.auth.hint")}>
          <div className="space-y-2">
            <select
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as "none" | "bearer" | "apikey")}
              className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 text-[13px] text-fg-default outline-none focus:border-brand-500"
            >
              <option value="none">{t("mcp.form.auth.none")}</option>
              <option value="bearer">{t("mcp.form.auth.bearer")}</option>
              <option value="apikey">{t("mcp.form.auth.apikey")}</option>
            </select>
            {authMode !== "none" && (
              <>
                <input
                  type="password"
                  value={authToken}
                  onChange={(e) => setAuthToken(e.target.value)}
                  placeholder={
                    authMode === "bearer"
                      ? t("mcp.form.auth.tokenPlaceholder")
                      : t("mcp.form.auth.keyPlaceholder")
                  }
                  spellCheck={false}
                  autoComplete="off"
                  data-1p-ignore
                  className="w-full rounded-md border border-border-default bg-bg-base px-2 py-1.5 font-mono text-[12px] text-fg-default outline-none focus:border-brand-500"
                />
                <p className="text-xs text-fg-faint">
                  {authMode === "bearer"
                    ? t("mcp.form.auth.bearerHint")
                    : t("mcp.form.auth.apikeyHint")}
                </p>
              </>
            )}
          </div>
        </Field>

        <label className="flex items-center gap-2 text-xs text-fg-muted">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="rounded border-border-default bg-bg-base"
          />
          {t("mcp.enabledCheckbox")}
        </label>

        {validationError && (
          <div className="rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-xs text-danger">
            {validationError}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-raised/50"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="rounded-md bg-brand-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-500 disabled:opacity-50"
          >
            {busy
              ? t("common.saving")
              : mode === "create"
                ? t("mcp.addServer")
                : t("common.save")}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-fg-muted">
        {label}
      </label>
      {children}
      {hint && <p className="mt-1 text-sm text-fg-faint">{hint}</p>}
    </div>
  );
}

/**
 * Parse the header textarea — one `Name: value` per line, blank lines
 * and `#` comments skipped. Returns a user-facing message on the first
 * malformed line so the dialog can show it inline rather than letting
 * the server reject the whole form.
 */
/** Mirrors MCP_HEADER_VALUE_MASK on the server: the placeholder that
 *  stands in for a stored credential value. */
const MCP_HEADER_MASK = "***";

/**
 * Reject rows the server would otherwise bounce with a generic 400, so
 * the message points at the offending row instead of the whole form.
 * Blank rows are ignored (the user may have clicked "Add" and changed
 * their mind); duplicate names are an error because only one value would
 * survive serialization.
 */
