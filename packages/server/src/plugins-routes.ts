// HTTP surface for the plugin runtime: GET /plugins + PATCH /plugins/:id.
//
// Factored out of `index.ts` so integration tests can mount the
// router on a fresh Express app with a controllable home dir +
// resolver — no socket, no shutdown plumbing.
//
// Mounted by the host at `/api`, so the actual paths are
// `/api/plugins` and `/api/plugins/:id`.

import express, { Router } from "express";
import {
  GlobalOps,
  listEmbeddingModels,
  loadGlobalConfig,
  loadTenantConfig,
  type McpServerEntry,
  McpManager,
  TenantConfigForbiddenFieldError,
  writeGlobalConfig,
  writeTenantConfig,
  type TenantContext,
} from "./core/index.js";
import { SETUP_TENANT_ID } from "./core/dev-mode.js";
import type {
  PluginConfigSchema,
  PluginConfigField,
} from "@tianshu-ai/plugin-sdk";
import {
  applyPluginSecretPatch,
  collectRoutesForTenant,
  loadPluginSecrets,
  PluginRegistry,
  redactSecretsInConfig,
} from "./core/plugins/index.js";
import {
  deleteMcpHeaders,
  isSensitiveHeader,
  readMcpHeaders,
  splitHeaders,
  writeMcpHeaders,
} from "./core/mcp-secrets.js";
import { CatalogClient } from "./catalog.js";
import { requireAdmin, requireSuperAdmin, isAdminRequest } from "./boot/routes-auth.js";

import { createLogger } from "./setup/logger.js";

const log = createLogger("plugins-routes");


const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;

/** Compiled form of a manifest-declared plugin route path. */
interface PluginPathPattern {
  /** RegExp anchored end-to-end against the request subPath. */
  re: RegExp;
  /** Capture-group order corresponds to occurrence in the
   *  declared path. */
  paramNames: string[];
}

/** Compiles `"/agents/:id/reset"` once and caches it. Plugin
 *  manifests are bounded so the cache stays small. */
const pluginPathCache = new Map<string, PluginPathPattern>();

function compilePluginPath(declared: string): PluginPathPattern {
  const cached = pluginPathCache.get(declared);
  if (cached) return cached;
  const paramNames: string[] = [];
  // Escape regex specials, then turn `:name` segments into capture
  // groups. We restrict the capture to a single URL segment
  // (`[A-Za-z0-9._~-]+`) so nested routes still work — a `/a/:id`
  // pattern shouldn't swallow `/a/b/c`.
  const escaped = declared
    .replace(/[.+*?^${}()|[\]\\]/g, (c) => `\\${c}`)
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => {
      paramNames.push(name);
      return "([A-Za-z0-9._~-]+)";
    });
  const re = new RegExp(`^${escaped}$`);
  const compiled = { re, paramNames };
  pluginPathCache.set(declared, compiled);
  return compiled;
}

/** Match `subPath` against a declared route path. Returns the
 *  param map (possibly empty) on success, or null on miss. */
function matchPluginPath(
  declared: string,
  subPath: string,
): Record<string, string> | null {
  const { re, paramNames } = compilePluginPath(declared);
  const m = re.exec(subPath);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < paramNames.length; i++) {
    const v = m[i + 1];
    if (v !== undefined) {
      out[paramNames[i]!] = decodeURIComponent(v);
    }
  }
  return out;
}

export interface PluginsRouterOpts {
  registry: PluginRegistry;
  ops: GlobalOps;
  /**
   * Optional catalog client. When provided, mounts GET
   * /plugins/catalog (and POST /plugins/catalog/refresh) so the
   * Plugin Manager UI can list installable plugins. Tests skip this
   * by leaving it undefined.
   */
  catalog?: CatalogClient;
  /**
   * Host-owned MCP manager. Optional so tests skipping MCP routes
   * still mount this router cleanly. When omitted the
   * `/mcp/servers` POST/PATCH/DELETE routes return 503.
   */
  mcpManager?: McpManager;
  /**
   * Optional callback invoked when a plugin's enabled/disabled
   * state changes via PATCH /plugins/:id. The host wires this to
   * (a) broadcast a `plugins_changed` WS event so chat shells
   *     redraw + the agent gets told its tool surface moved, and
   * (b) append a synthetic system message into the user's active
   *     chat session so the LLM stops hallucinating tools that
   *     just got disabled.
   * Missing in tests — they don't run a chat surface.
   */
  onPluginsChanged?: (
    tenantId: string,
    userId: string,
    delta: import("./chat/ws-protocol.js").PluginsChangedDelta,
    direction: "enabled" | "disabled",
  ) => void;
  /**
   * ADR-0004 §16: optional hook called by `POST /api/plugins/refresh`
   * before invalidating the registry cache. The host wires this up
   * to {@link buildReloadingBuiltinResolver}'s `reload()` so a
   * freshly-dropped plugin directory is picked up by the resolver
   * the same way the registry already picks up the manifest.
   *
   * Optional so existing tests / non-reloading wirings still work.
   */
  reloadResolver?: () => Promise<void>;
}

/**
 * Builds an Express router exposing `/plugins` (GET) and
 * `/plugins/:id` (PATCH). Mount it where you want it, e.g.
 *   app.use("/api", buildPluginsRouter({ registry, ops }));
 */
export function buildPluginsRouter(opts: PluginsRouterOpts): Router {
  const { registry, ops, catalog } = opts;
  const r = Router();

  // Plugin-contributed API routes are dispatched per-request so that
  // (a) we don't have to mount-once at boot (tenants are lazy) and
  // (b) enabling/disabling a plugin takes effect on the next request
  // without re-mounting Express. Manifest contracts:
  //   - declared path "/foo"            → /api/p/<plugin-id>/foo
  //   - declared path "/foo/:id"        → /api/p/<plugin-id>/foo/<anything>
  //                                       and `:id` is exposed in
  //                                       req.params.id at handler
  //                                       time.
  // Path params accept `[A-Za-z0-9._~-]+` (one URL segment, no
  // slashes) which matches Express's default behaviour closely
  // enough for our handful of CRUD-style routes.
  r.use("/p/:pluginId", async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    const pluginId = req.params.pluginId;
    if (!PLUGIN_ID_RE.test(pluginId)) {
      res.status(404).json({ error: "plugin_not_found" });
      return;
    }
    try {
      await registry.ensureForTenant(req.ctx.tenant);
      const routes = collectRoutesForTenant(registry, req.ctx.tenant.tenantId);
      const subPath = req.path.length === 0 || req.path === "/" ? "/" : req.path;
      let match: (typeof routes)[number] | null = null;
      let matchedParams: Record<string, string> | null = null;
      for (const rt of routes) {
        if (rt.pluginId !== pluginId || rt.method !== req.method) continue;
        const params = matchPluginPath(rt.path, subPath);
        if (params) {
          match = rt;
          matchedParams = params;
          break;
        }
      }
      if (!match) {
        res.status(404).json({ error: "plugin_route_not_found", pluginId, path: subPath });
        return;
      }
      // Access control: a route the plugin marked access:"admin" (config
      // that affects the whole tenant — e.g. create/modify a worker) is
      // tenant-admin / super-admin only. Members can hit the default
      // "member" routes (normal usage + reads) but not admin ones.
      if (match.access === "admin" && !isAdminRequest(req)) {
        res.status(403).json({ error: "admin_only", pluginId, path: subPath });
        return;
      }
      // Scope restriction: scoped tokens can only access matching routes.
      // Scope format: "pluginId.pathPrefix" e.g. "messenger./a2a"
      const tokenScope = req.ctx?.tokenScope;
      if (tokenScope && tokenScope.length > 0) {
        const routeKey = `${pluginId}.${subPath}`;
        const allowed = tokenScope.some((s) => {
          // Exact match or prefix match (scope "messenger./a2a" allows "messenger./a2a/receive")
          if (routeKey === s) return true;
          if (s.endsWith("/*")) {
            const prefix = s.slice(0, -1); // "messenger./a2a/" 
            return routeKey.startsWith(prefix) || routeKey === prefix.slice(0, -1);
          }
          return routeKey.startsWith(s + "/") || routeKey === s;
        });
        if (!allowed) {
          res.status(403).json({ error: "scope_denied", pluginId, path: subPath, scope: tokenScope });
          return;
        }
      }
      // Express has already populated `req.params.pluginId` for the
      // outer mount; fold the inner route's params on top so the
      // handler sees them.
      if (matchedParams) {
        Object.assign(req.params, matchedParams);
      }
      await match.handler(req, res);
    } catch (err) {
      next(err);
    }
  });

  // Catalog endpoints. Mounted before /plugins/:id so the static
  // segment wins over the param route in Express's router order.
  if (catalog) {
    r.get("/plugins/catalog", async (_req, res, next) => {
      try {
        const snap = await catalog.get();
        res.json(snap);
      } catch (err) {
        next(err);
      }
    });
    r.post("/plugins/catalog/refresh", requireSuperAdmin, async (_req, res, next) => {
      try {
        catalog.invalidate();
        const snap = await catalog.get({ force: true });
        res.json(snap);
      } catch (err) {
        next(err);
      }
    });
  }

  r.get("/plugins", async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    try {
      const list = await listPluginsForTenant(registry, req.ctx.tenant);
      res.json({ plugins: list });
    } catch (err) {
      next(err);
    }
  });

  // ─── MCP servers view (host-owned) ──────────────────────────
  //
  // GET   /api/mcp/servers       — list every MCP server visible to the
  //                                tenant. Each entry has `source:
  //                                "plugin" | "user"` so the admin UI
  //                                can group + decide what's editable.
  // POST  /api/mcp/servers       — add a user-owned server. Body:
  //                                { id, url, displayName?, prefix?,
  //                                  upstreamHost?, enabled? }.
  // PATCH /api/mcp/servers/:id   — update a user-owned server.
  //                                Plugin-owned ids reject 403.
  // DELETE /api/mcp/servers/:id  — remove a user-owned server.
  //
  // Plugin-owned toolsets are read-only here — the admin UI tells
  // the user to enable/disable the owning plugin instead.
  r.get("/mcp/servers", async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    try {
      await registry.ensureForTenant(req.ctx.tenant);
      const tenantId = req.ctx.tenant.tenantId;
      // Opportunistic refresh of stale entries: the toolset list
      // we get back may be empty / errored because the upstream
      // (e.g. sandbox MCP server) wasn't reachable at activate
      // time. Re-probe in parallel, capped by a short deadline so
      // the page render isn't blocked indefinitely. Anything that
      // fails again surfaces with `lastError`.
      const refreshed = await registry.refreshStaleToolsets(tenantId, 4000);
      void refreshed;
      // Two halves with different scopes, returned side by side so the
      // admin UI never has to infer which layer an entry came from:
      // `platform` lives in ~/.tianshu/config.json (all tenants),
      // `overrides` in this tenant's config.json. The merged effect on
      // the agent is the tenant list layered over the platform one,
      // matching id winning — see resolveMcpServers().
      const tenantCfg = loadTenantConfig(tenantId, ops.homeDir);
      res.json({
        servers: registry.toolsetsForTenant(tenantId),
        // Credential headers are stored encrypted (see core/mcp-secrets.ts)
        // and are never echoed: the browser gets the mask sentinel, which
        // the PUT handlers translate back to "keep the stored value".
        platformServers: maskEntryHeaders(
          loadGlobalConfig(ops.homeDir).mcp?.servers ?? [],
          ops.homeDir,
          PLATFORM_SECRETS_SCOPE,
        ),
        overrides: maskEntryHeaders(
          tenantCfg.mcp?.servers ?? [],
          ops.homeDir,
          tenantId,
        ),
        disabled: tenantCfg.mcp?.disabled ?? [],
      });
    } catch (err) {
      next(err);
    }
  });

  // ─── Platform-scope MCP servers ─────────────────────────────
  // Writes `~/.tianshu/config.json` → mcp.servers[]. Shared by every
  // tenant; a tenant entry with the same id shadows it.
  r.put(
    "/admin/mcp/servers",
    requireSuperAdmin,
    express.json(),
    async (req, res, next) => {
      if (!req.ctx) {
        res.status(500).json({ error: "no_ctx" });
        return;
      }
      try {
        const raw = (req.body as { servers?: unknown } | undefined)?.servers;
        if (!Array.isArray(raw)) {
          res.status(400).json({ error: "bad_body", message: "servers must be an array" });
          return;
        }
        const servers: McpServerEntry[] = [];
        const secrets = new Map<string, Record<string, string>>();
        const seen = new Set<string>();
        const priorPlatform = new Map(
          (loadGlobalConfig(ops.homeDir).mcp?.servers ?? []).map((e) => [e.id, e]),
        );
        for (const item of raw) {
          const parsed = parseUserEntry(item, { existingId: undefined });
          if ("error" in parsed) {
            res.status(400).json(parsed);
            return;
          }
          if (seen.has(parsed.value.id)) {
            res.status(400).json({ error: "duplicate_id", id: parsed.value.id });
            return;
          }
          seen.add(parsed.value.id);
          servers.push(parsed.value);
          // A masked value means "unchanged" — reuse the stored plaintext
          // from the encrypted file rather than writing the sentinel.
          secrets.set(parsed.value.id, resolveMaskedHeaders(
            parsed.secretHeaders,
            ops.homeDir,
            UNASSIGNED_TENANT,
            priorPlatform.get(parsed.value.id),
          ));
        }
        const cfg = loadGlobalConfig(ops.homeDir);
        writeGlobalConfig({ ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } }, ops.homeDir);
        for (const [id, map] of secrets) {
          // Platform entries are shared, so their credentials live under
          // the reserved tenant bucket and are mirrored into every tenant
          // that inherits the entry. Writing them per-tenant at resolve
          // time would duplicate secrets and go stale on rotation.
          writeMcpHeaders(ops.homeDir, PLATFORM_SECRETS_SCOPE, id, map);
        }
        // Every tenant that inherits this id must rebuild its toolsets.
        for (const tenantId of registry.tenantsWithCache()) {
          opts.mcpManager?.reload(tenantId);
        }
        res.json({ servers });
      } catch (err) {
        next(err);
      }
    },
  );

  // Flip one tenant-owned entry. Same reasoning as the platform PATCH
  // above: the toggle must not rewrite the list.
  r.patch(
    "/admin/tenants/:tenantId/mcp/servers/:id",
    requireAdmin,
    express.json(),
    async (req, res, next) => {
      if (!req.ctx) {
        res.status(500).json({ error: "no_ctx" });
        return;
      }
      const tenantId = String(req.params.tenantId);
      if (tenantId !== req.ctx.tenant.tenantId) {
        res.status(403).json({ error: "cross_tenant" });
        return;
      }
      try {
        const id = String(req.params.id);
        const body = req.body as { enabled?: unknown };
        if (typeof body.enabled !== "boolean") {
          res.status(400).json({ error: "bad_body", message: "enabled must be a boolean" });
          return;
        }
        const cfg = loadTenantConfig(tenantId, ops.homeDir);
        const servers = [...(cfg.mcp?.servers ?? [])];
        const idx = servers.findIndex((e) => e.id === id);
        if (idx === -1) {
          res.status(404).json({ error: "server_not_found", id });
          return;
        }
        servers[idx] = { ...servers[idx]!, enabled: body.enabled };
        // Turning a tenant entry back on must also drop it from
        // disabled[] if an older toggle left it there.
        const disabled = (cfg.mcp?.disabled ?? []).filter((d) => d !== id);
        writeTenantConfig(
          tenantId,
          { ...cfg, mcp: { ...(cfg.mcp ?? {}), servers, disabled } },
          ops.homeDir,
        );
        opts.mcpManager?.reload(tenantId);
        res.json({ servers });
      } catch (err) {
        next(err);
      }
    },
  );

  // Switch a platform-provided server on/off from the tenant scope.
  //
  // Records the id in `<tenant>/config.json` → mcp.disabled[] instead of
  // copying the entry. The tenant never owns the url or credentials of a
  // platform server, so a platform edit still reaches every tenant that
  // did not override it.
  r.post(
    "/admin/tenants/:tenantId/mcp/disabled",
    requireAdmin,
    express.json(),
    async (req, res, next) => {
      if (!req.ctx) {
        res.status(500).json({ error: "no_ctx" });
        return;
      }
      const tenantId = String(req.params.tenantId);
      if (tenantId !== req.ctx.tenant.tenantId) {
        res.status(403).json({ error: "cross_tenant" });
        return;
      }
      try {
        const body = req.body as { id?: unknown; enabled?: unknown };
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) {
          res.status(400).json({ error: "bad_body", message: "id is required" });
          return;
        }
        if (typeof body.enabled !== "boolean") {
          res.status(400).json({ error: "bad_body", message: "enabled must be a boolean" });
          return;
        }
        // Only a platform entry can be toggled this way; a tenant-owned
        // one is edited in place through the normal PUT.
        const platformIds = new Set(
          (loadGlobalConfig(ops.homeDir).mcp?.servers ?? []).map((e) => e.id),
        );
        if (!platformIds.has(id)) {
          res.status(404).json({ error: "not_inherited", id });
          return;
        }
        const cfg = loadTenantConfig(tenantId, ops.homeDir);
        const current = new Set(cfg.mcp?.disabled ?? []);
        if (body.enabled) current.delete(id);
        else current.add(id);
        writeTenantConfig(
          tenantId,
          { ...cfg, mcp: { ...(cfg.mcp ?? {}), disabled: [...current].sort() } },
          ops.homeDir,
        );
        opts.mcpManager?.reload(tenantId);
        const servers = loadTenantConfig(tenantId, ops.homeDir).mcp?.servers ?? [];
        res.json({ disabled: [...current].sort(), servers });
      } catch (err) {
        next(err);
      }
    },
  );

  // Flip one platform entry.
  //
  // A dedicated route rather than reusing PUT: the toggle changes a
  // single boolean, and PUT replaces the whole list — a stale `servers`
  // array in the browser would silently revert unrelated entries that
  // someone else (or another tab) had just changed.
  r.patch(
    "/admin/mcp/servers/:id",
    requireSuperAdmin,
    express.json(),
    async (req, res, next) => {
      if (!req.ctx) {
        res.status(500).json({ error: "no_ctx" });
        return;
      }
      try {
        const id = String(req.params.id);
        const body = req.body as { enabled?: unknown };
        if (typeof body.enabled !== "boolean") {
          res.status(400).json({ error: "bad_body", message: "enabled must be a boolean" });
          return;
        }
        const cfg = loadGlobalConfig(ops.homeDir);
        const servers = [...(cfg.mcp?.servers ?? [])];
        const idx = servers.findIndex((e) => e.id === id);
        if (idx === -1) {
          res.status(404).json({ error: "server_not_found", id });
          return;
        }
        servers[idx] = { ...servers[idx]!, enabled: body.enabled };
        writeGlobalConfig({ ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } }, ops.homeDir);
        for (const tenantId of registry.tenantsWithCache()) {
          opts.mcpManager?.reload(tenantId);
        }
        res.json({ servers });
      } catch (err) {
        next(err);
      }
    },
  );

  // ─── Tenant-scope MCP overrides ─────────────────────────────
  // Writes `<tenant>/config.json` → mcp.servers[]. Only entries that
  // DIFFER from the platform layer are stored, so a later platform edit
  // still reaches tenants that never overrode that id.
  r.put(
    "/admin/tenants/:tenantId/mcp",
    requireAdmin,
    express.json(),
    async (req, res, next) => {
      if (!req.ctx) {
        res.status(500).json({ error: "no_ctx" });
        return;
      }
      const tenantId = String(req.params.tenantId);
      if (tenantId !== req.ctx.tenant.tenantId) {
        res.status(403).json({ error: "cross_tenant" });
        return;
      }
      try {
        const raw = (req.body as { servers?: unknown } | undefined)?.servers;
        if (!Array.isArray(raw)) {
          res.status(400).json({ error: "bad_body", message: "servers must be an array" });
          return;
        }
        const servers: McpServerEntry[] = [];
        const secrets = new Map<string, Record<string, string>>();
        const seen = new Set<string>();
        const priorTenant = new Map(
          (loadTenantConfig(tenantId, ops.homeDir).mcp?.servers ?? []).map((e) => [e.id, e]),
        );
        for (const item of raw) {
          const parsed = parseUserEntry(item, { existingId: undefined });
          if ("error" in parsed) {
            res.status(400).json(parsed);
            return;
          }
          if (seen.has(parsed.value.id)) {
            res.status(400).json({ error: "duplicate_id", id: parsed.value.id });
            return;
          }
          seen.add(parsed.value.id);
          servers.push(parsed.value);
          secrets.set(parsed.value.id, resolveMaskedHeaders(
            parsed.secretHeaders,
            ops.homeDir,
            tenantId,
            priorTenant.get(parsed.value.id),
          ));
        }
        // Entries dropped from the list take their credentials with them.
        for (const oldId of priorTenant.keys()) {
          if (!servers.some((e) => e.id === oldId)) {
            deleteMcpHeaders(ops.homeDir, tenantId, oldId);
          }
        }
        const cfg = loadTenantConfig(tenantId, ops.homeDir);
        writeTenantConfig(tenantId, { ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } }, ops.homeDir);
        for (const [id, map] of secrets) {
          writeMcpHeaders(ops.homeDir, tenantId, id, map);
        }
        opts.mcpManager?.reload(tenantId);
        res.json({ servers });
      } catch (err) {
        next(err);
      }
    },
  );

  r.post("/mcp/servers", requireSuperAdmin, express.json(), async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    if (!opts.mcpManager) {
      res.status(503).json({ error: "mcp_manager_unavailable" });
      return;
    }
    try {
      const entry = parseUserEntry(req.body, { existingId: undefined });
      if ("error" in entry) {
        res.status(400).json(entry);
        return;
      }
      const tenantId = req.ctx.tenant.tenantId;
      const cfg = loadTenantConfig(tenantId, ops.homeDir);
      const servers = [...(cfg.mcp?.servers ?? [])];
      if (servers.some((s) => s.id === entry.value.id)) {
        res.status(409).json({ error: "id_in_use", id: entry.value.id });
        return;
      }
      servers.push(entry.value);
      writeTenantConfig(
        tenantId,
        { ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } },
        ops.homeDir,
      );
      opts.mcpManager.reload(tenantId);
      const tsets = registry.toolsetsForTenant(tenantId);
      res.json({ servers: tsets });
    } catch (err) {
      if (err instanceof TenantConfigForbiddenFieldError) {
        res.status(400).json({ error: "forbidden_field", message: err.message });
        return;
      }
      next(err);
    }
  });

  r.patch("/mcp/servers/:id", requireSuperAdmin, express.json(), async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    if (!opts.mcpManager) {
      res.status(503).json({ error: "mcp_manager_unavailable" });
      return;
    }
    try {
      const id = String(req.params.id);
      const tenantId = req.ctx.tenant.tenantId;
      const cfg = loadTenantConfig(tenantId, ops.homeDir);
      const servers = [...(cfg.mcp?.servers ?? [])];
      const idx = servers.findIndex((s) => s.id === id);
      if (idx === -1) {
        res.status(404).json({ error: "server_not_found", id });
        return;
      }
      const merged = parseUserEntry(
        { ...servers[idx], ...(req.body as Record<string, unknown>), id },
        { existingId: id },
      );
      if ("error" in merged) {
        res.status(400).json(merged);
        return;
      }
      servers[idx] = merged.value;
      writeTenantConfig(
        tenantId,
        { ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } },
        ops.homeDir,
      );
      opts.mcpManager.reload(tenantId);
      const tsets = registry.toolsetsForTenant(tenantId);
      res.json({ servers: tsets });
    } catch (err) {
      next(err);
    }
  });

  r.delete("/mcp/servers/:id", requireSuperAdmin, async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    if (!opts.mcpManager) {
      res.status(503).json({ error: "mcp_manager_unavailable" });
      return;
    }
    try {
      const id = String(req.params.id);
      const tenantId = req.ctx.tenant.tenantId;
      const cfg = loadTenantConfig(tenantId, ops.homeDir);
      const servers = (cfg.mcp?.servers ?? []).filter((s) => s.id !== id);
      writeTenantConfig(
        tenantId,
        { ...cfg, mcp: { ...(cfg.mcp ?? {}), servers } },
        ops.homeDir,
      );
      opts.mcpManager.reload(tenantId);
      const tsets = registry.toolsetsForTenant(tenantId);
      res.json({ servers: tsets });
    } catch (err) {
      next(err);
    }
  });

  // Force a refresh on one toolset for this tenant. Works for
  // both user-configured and plugin-contributed servers — the
  // admin UI doesn't know (or care) which is which, only that a
  // "Refresh" click should re-probe the upstream.
  // Re-probe one server and rebuild its tool list.
  //
  // Looked up in McpManager directly rather than in the merged
  // `toolsetsForTenant()` view: that view only contains entries that
  // produced a live toolset, so a server that is disabled, or that has
  // never completed a successful probe, 404'd here — exactly the ones
  // an operator wants to refresh. Plugin-contributed toolsets have no
  // stored config to rebuild from; for those the handler falls through
  // to the registry lookup below.
  r.post("/mcp/servers/:id/refresh", async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    try {
      await registry.ensureForTenant(req.ctx.tenant);
      const id = String(req.params.id);
      const tenantId = req.ctx.tenant.tenantId;

      const snap = opts.mcpManager
        ?.snapshotsForTenant(tenantId)
        .find((s) => s.id === id);
      if (snap?.provider) {
        // reload() rebuilds the toolset from config; the initial
        // refresh() it fires is fire-and-forget, so wait on our own.
        opts.mcpManager?.reload(tenantId);
        const rebuilt = opts.mcpManager
          ?.snapshotsForTenant(tenantId)
          .find((s) => s.id === id)?.provider;
        const refreshFn = (rebuilt as { refresh?: () => Promise<void> } | null)
          ?.refresh;
        if (typeof refreshFn === "function") await refreshFn.call(rebuilt);
      } else {
        const target = registry
          .toolsetsForTenant(tenantId)
          .find((t) => t.id === id);
        if (!target) {
          res.status(404).json({ error: "server_not_found", id });
          return;
        }
        const provider = registry.toolsetProviderFor(target, tenantId);
        const refreshFn = (provider as { refresh?: () => Promise<void> } | null)
          ?.refresh;
        if (typeof refreshFn === "function") await refreshFn.call(provider);
      }
      res.json({ servers: registry.toolsetsForTenant(tenantId) });
    } catch (err) {
      next(err);
    }
  });

  // ─── User-level MCP servers ─────────────────────────────────────
  // Per-user MCP server registrations stored in the DB (not tenant
  // config). Any authenticated user can manage their own servers.
  // Tools from user-level servers are injected only into that user's
  // agent sessions.

  r.get("/mcp/user/servers", express.json(), async (req, res, next) => {
    if (!req.ctx) { res.status(500).json({ error: "no_ctx" }); return; }
    try {
      const { McpManager: Mgr } = await import("./core/mcp-manager.js");
      const servers = Mgr.listUserServers(
        req.ctx.tenant.db,
        req.ctx.tenant.tenantId,
        req.ctx.userId,
      );
      res.json({ servers });
    } catch (err) { next(err); }
  });

  r.post("/mcp/user/servers", express.json(), async (req, res, next) => {
    if (!req.ctx) { res.status(500).json({ error: "no_ctx" }); return; }
    if (!opts.mcpManager) { res.status(503).json({ error: "mcp_manager_unavailable" }); return; }
    try {
      const entry = parseUserEntry(req.body, { existingId: undefined });
      if ("error" in entry) { res.status(400).json(entry); return; }
      const { McpManager: Mgr } = await import("./core/mcp-manager.js");
      const tenantId = req.ctx.tenant.tenantId;
      const userId = req.ctx.userId;
      Mgr.upsertUserServer(req.ctx.tenant.db, tenantId, userId, entry.value);
      opts.mcpManager.invalidateUser(tenantId, userId);
      const servers = Mgr.listUserServers(req.ctx.tenant.db, tenantId, userId);
      res.json({ servers });
    } catch (err) { next(err); }
  });

  r.patch("/mcp/user/servers/:id", express.json(), async (req, res, next) => {
    if (!req.ctx) { res.status(500).json({ error: "no_ctx" }); return; }
    if (!opts.mcpManager) { res.status(503).json({ error: "mcp_manager_unavailable" }); return; }
    try {
      const id = String(req.params.id);
      const { McpManager: Mgr } = await import("./core/mcp-manager.js");
      const tenantId = req.ctx.tenant.tenantId;
      const userId = req.ctx.userId;
      const existing = Mgr.listUserServers(req.ctx.tenant.db, tenantId, userId)
        .find((s) => s.id === id);
      if (!existing) { res.status(404).json({ error: "server_not_found", id }); return; }
      const merged = parseUserEntry(
        { ...existing.config, ...(req.body as Record<string, unknown>), id },
        { existingId: id },
      );
      if ("error" in merged) { res.status(400).json(merged); return; }
      Mgr.upsertUserServer(req.ctx.tenant.db, tenantId, userId, merged.value);
      opts.mcpManager.invalidateUser(tenantId, userId);
      const servers = Mgr.listUserServers(req.ctx.tenant.db, tenantId, userId);
      res.json({ servers });
    } catch (err) { next(err); }
  });

  r.delete("/mcp/user/servers/:id", async (req, res, next) => {
    if (!req.ctx) { res.status(500).json({ error: "no_ctx" }); return; }
    if (!opts.mcpManager) { res.status(503).json({ error: "mcp_manager_unavailable" }); return; }
    try {
      const id = String(req.params.id);
      const { McpManager: Mgr } = await import("./core/mcp-manager.js");
      const tenantId = req.ctx.tenant.tenantId;
      const userId = req.ctx.userId;
      const deleted = Mgr.deleteUserServer(req.ctx.tenant.db, tenantId, userId, id);
      if (!deleted) { res.status(404).json({ error: "server_not_found", id }); return; }
      opts.mcpManager.invalidateUser(tenantId, userId);
      const servers = Mgr.listUserServers(req.ctx.tenant.db, tenantId, userId);
      res.json({ servers });
    } catch (err) { next(err); }
  });

  // ADR-0004 §16: explicit re-discovery. Useful after a manual
  // catalog install, a `git pull` that adds a new builtin in dev, or
  // any time the on-disk plugin set changed without a config edit.
  // PATCH /plugins/:id already invalidates the registry; this route
  // is for the no-config-change case.
  r.post("/plugins/refresh", requireSuperAdmin, async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }
    try {
      // Re-scan the builtins directory before invalidating the
      // tenant registry, so a freshly-dropped plugin is reachable
      // by `server.entry` lookups when the next ensureForTenant()
      // re-activates everything.
      if (opts.reloadResolver) {
        await opts.reloadResolver();
      }
      // Await deactivate() so refreshing the plugin list while a
      // sandbox VM is running tears it down before the next
      // ensureForTenant brings up a fresh one.
      await registry.invalidate(req.ctx.tenant.tenantId);
      const fresh = ops.open(req.ctx.tenant.tenantId);
      const list = await listPluginsForTenant(registry, fresh);
      res.json({ plugins: list });
    } catch (err) {
      next(err);
    }
  });

  r.patch("/plugins/:id", requireAdmin, express.json(), async (req, res, next) => {
    if (!req.ctx) {
      res.status(500).json({ error: "no_ctx" });
      return;
    }

    const pluginId = String(req.params.id);
    if (!PLUGIN_ID_RE.test(pluginId)) {
      res.status(400).json({ error: "bad_plugin_id" });
      return;
    }

    const body = req.body as
      | { enabled?: unknown; config?: unknown }
      | undefined;
    if (!body) {
      res.status(400).json({ error: "empty_body" });
      return;
    }
    const hasEnabled = typeof body.enabled === "boolean";
    const hasConfig =
      body.config !== undefined &&
      body.config !== null &&
      typeof body.config === "object" &&
      !Array.isArray(body.config);
    if (!hasEnabled && !hasConfig) {
      res.status(400).json({
        error: "missing_enabled_or_config",
        message:
          "PATCH body must include `enabled: boolean` and/or `config: object`",
      });
      return;
    }

    try {
      const tenantId = req.ctx.tenant.tenantId;

      // Refuse to enable plugins we can't see at all (not on disk in
      // builtin or tenant). Disable is allowed even for unknown ids —
      // it's harmless and lets users prune stale entries from config.
      await registry.ensureForTenant(req.ctx.tenant);
      const knownEntry = registry
        .listForTenant(tenantId)
        .find((e) => e.manifest.id === pluginId);
      if (hasEnabled && body.enabled === true && !knownEntry) {
        res.status(404).json({ error: "plugin_not_found", pluginId });
        return;
      }
      if (hasConfig && !knownEntry) {
        res.status(404).json({ error: "plugin_not_found", pluginId });
        return;
      }

      // Capture the previous state BEFORE we mutate so we can
      // diff for the plugins_changed notification below.
      const wasEnabled = knownEntry?.state === "active";
      const willEnabled = hasEnabled
        ? (body.enabled as boolean)
        : wasEnabled;

      // Split the incoming config into (a) cleartext fields, kept
      // in tenant config.json, and (b) secret fields, sliced out
      // and persisted under <tenant>/secrets/plugin-<id>.json.
      // The split is driven by the manifest's configSchema: a
      // field with kind="secret" goes to secrets/, everything
      // else stays in config.json. Without a schema (no fields
      // declared) the body lands wholesale in config.json —
      // legacy plugins keep working unchanged.
      let plainConfig: Record<string, unknown> | undefined;
      let secretPatch:
        | Parameters<typeof applyPluginSecretPatch>[2]
        | undefined;
      if (hasConfig) {
        const fields = knownEntry?.manifest.configSchema?.fields ?? [];
        const secretKeys = new Set(
          fields.filter((f) => f.kind === "secret").map((f) => f.key),
        );
        if (secretKeys.size === 0) {
          plainConfig = body.config as Record<string, unknown>;
        } else {
          const split = splitSecrets(
            body.config as Record<string, unknown>,
            secretKeys,
          );
          plainConfig = split.plain;
          secretPatch = split.secrets;
        }
      }

      // Mutate the persisted tenant config.
      const cfg = loadTenantConfig(tenantId, ops.homeDir);
      const plugins = { ...(cfg.plugins ?? {}) };
      const existing = plugins[pluginId] ?? {};
      const next: { enabled?: boolean; config?: Record<string, unknown> } = {
        ...existing,
      };
      if (hasEnabled) next.enabled = body.enabled as boolean;
      if (plainConfig !== undefined) {
        next.config = plainConfig;
      }
      plugins[pluginId] = next;

      // Mutual exclusion. Two plugins conflict when either:
      //  (a) their `provides[]` overlap on an exclusive capability
      //      (e.g. sandbox.shell — only one provider allowed), or
      //  (b) they share the same `exclusiveGroup` (e.g. the shell
      //      backends microsandbox / openshell / reverse-mcp all use
      //      exclusiveGroup:"shell"; Local Bridge serves shell via
      //      reverse-MCP, not a sandbox.shell capability, so (a)
      //      alone wouldn't catch it).
      // When enabling a plugin, auto-disable any OTHER currently
      // enabled plugin it conflicts with — radio-button behaviour.
      const autoDisabled: string[] = [];
      if (hasEnabled && willEnabled && knownEntry) {
        const mineCaps = new Set(knownEntry.manifest.provides ?? []);
        const myGroup = knownEntry.manifest.exclusiveGroup;
        if (mineCaps.size > 0 || myGroup) {
          for (const other of registry.listForTenant(tenantId)) {
            if (other.manifest.id === pluginId) continue;
            const capOverlap = (other.manifest.provides ?? []).some((c) =>
              mineCaps.has(c),
            );
            const groupOverlap =
              !!myGroup && other.manifest.exclusiveGroup === myGroup;
            if (!capOverlap && !groupOverlap) continue;
            // Only disable ones that are (or would be) enabled.
            const otherCfg = plugins[other.manifest.id] ?? {};
            const otherEnabled =
              typeof otherCfg.enabled === "boolean"
                ? otherCfg.enabled
                : other.state === "active";
            if (!otherEnabled) continue;
            plugins[other.manifest.id] = { ...otherCfg, enabled: false };
            autoDisabled.push(other.manifest.id);
          }
        }
      }

      writeTenantConfig(tenantId, { ...cfg, plugins }, ops.homeDir);

      // And then persist the secret patch (if any) to the secrets/
      // file. Done AFTER config.json so a config write that
      // succeeded but a secrets write that failed leaves the
      // tenant in a recoverable state — the form just retries.
      if (secretPatch && Object.keys(secretPatch).length > 0) {
        const tenantForSecrets = ops.open(tenantId);
        applyPluginSecretPatch(
          tenantForSecrets.secretsDir,
          pluginId,
          secretPatch,
        );
      }

      // Invalidate cached registry so the next discovery + activation
      // sees the new config. TenantContext is rebuilt on every call
      // to ops.open() so config is always re-read from disk.
      await registry.invalidate(tenantId);

      const fresh = ops.open(tenantId);
      const list = await listPluginsForTenant(registry, fresh);

      // Notify the chat surface so (a) the WS gets a
      // `plugins_changed` event and (b) the active session gets
      // told the agent's tool list moved. We compute the delta from
      // the manifest — contributes.tools/toolsets is the source of
      // truth for what tools come and go with this plugin.
      if (
        opts.onPluginsChanged &&
        knownEntry &&
        hasEnabled &&
        wasEnabled !== willEnabled
      ) {
        const delta: import("./chat/ws-protocol.js").PluginsChangedDelta = {
          pluginId,
          displayName: knownEntry.manifest.displayName ?? pluginId,
          tools:
            knownEntry.manifest.contributes?.tools?.map((t) => t.id) ?? [],
          toolsets:
            knownEntry.manifest.contributes?.toolsets?.map((t) => t.id) ?? [],
        };
        try {
          opts.onPluginsChanged(
            tenantId,
            req.ctx.userId,
            delta,
            willEnabled ? "enabled" : "disabled",
          );
        } catch (err) {
          // Notifications are non-fatal — the PATCH itself succeeded.
          log.warn(
            `[plugins-routes] onPluginsChanged threw: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }

      // Also notify for any plugin we auto-disabled via mutual
      // exclusion, so the agent's tool list + panels drop its
      // contributions too.
      if (opts.onPluginsChanged && autoDisabled.length > 0) {
        for (const otherId of autoDisabled) {
          const oe = registry
            .listForTenant(tenantId)
            .find((e) => e.manifest.id === otherId);
          if (!oe) continue;
          const delta: import("./chat/ws-protocol.js").PluginsChangedDelta = {
            pluginId: otherId,
            displayName: oe.manifest.displayName ?? otherId,
            tools: oe.manifest.contributes?.tools?.map((t) => t.id) ?? [],
            toolsets:
              oe.manifest.contributes?.toolsets?.map((t) => t.id) ?? [],
          };
          try {
            opts.onPluginsChanged(tenantId, req.ctx.userId, delta, "disabled");
          } catch (err) {
            log.warn(
              `[plugins-routes] onPluginsChanged (auto-disable) threw: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
      }
      res.json({ plugins: list });
    } catch (err) {
      if (err instanceof TenantConfigForbiddenFieldError) {
        res.status(400).json({ error: "forbidden_field", message: err.message });
        return;
      }
      next(err);
    }
  });

  return r;
}

/**
 * Walk a posted plugin config object and split out the secret
 * fields. Secret keys are dotted paths (matching the form's flat
 * value map shape); we drop them from the cleartext object and
 * collect them into a SecretPatch the caller hands to
 * applyPluginSecretPatch.
 *
 * Two value shapes the form may submit per secret field:
 *   - string  — user typed a new value; persist it.
 *   - { __secret: true, set: <bool> }  — the redacted shape
 *     (form was rendered against an existing config and the user
 *     didn't touch the field). Treated as a no-op so saving the
 *     form without re-typing the key keeps the existing secret
 *     intact.
 *   - { __secret: true, clear: true }  — explicit clear; deletes
 *     the secret from secrets/. (The form's "clear" button sends
 *     this.)
 */
export function splitSecrets(
  body: Record<string, unknown>,
  secretKeys: Set<string>,
): {
  plain: Record<string, unknown>;
  secrets: Parameters<typeof applyPluginSecretPatch>[2];
} {
  const plain: Record<string, unknown> = {};
  const secrets: Parameters<typeof applyPluginSecretPatch>[2] = {};
  // We only walk top-level keys for now — dotted secret keys
  // ("foo.bar") are nested by the form before being sent, so the
  // POST body contains nested objects. We recurse to find them.
  const visit = (
    obj: Record<string, unknown>,
    prefix: string,
    plainTarget: Record<string, unknown>,
  ) => {
    for (const [k, v] of Object.entries(obj)) {
      const dotted = prefix ? `${prefix}.${k}` : k;
      if (secretKeys.has(dotted)) {
        if (typeof v === "string") {
          secrets[dotted] = v;
        } else if (
          v &&
          typeof v === "object" &&
          (v as { __secret?: unknown }).__secret === true
        ) {
          if ((v as { clear?: unknown }).clear === true) {
            secrets[dotted] = { __secret: true, clear: true };
          }
          // else: redacted shape — no-op (leave existing secret).
        }
        // Don't write the secret to plain.
        continue;
      }
      if (v && typeof v === "object" && !Array.isArray(v)) {
        plainTarget[k] = {};
        visit(
          v as Record<string, unknown>,
          dotted,
          plainTarget[k] as Record<string, unknown>,
        );
      } else {
        plainTarget[k] = v;
      }
    }
  };
  visit(body, "", plain);
  return { plain, secrets };
}

export async function listPluginsForTenant(
  registry: PluginRegistry,
  tenant: TenantContext,
) {
  await registry.ensureForTenant(tenant);
  // Calling collectRoutesForTenant here is intentional: it both
  // surfaces the route shape AND lazily marks any plugin whose
  // manifest claims a missing route handler as failed.
  collectRoutesForTenant(registry, tenant.tenantId);

  const tenantConfigPlugins =
    (tenant.config.plugins ?? {}) as Record<
      string,
      { config?: Record<string, unknown> }
    >;

  return registry.listForTenant(tenant.tenantId)
    // Hide maintenanceOnly plugins from normal tenants — they only
    // exist for the maintenance surface (System Doctor, etc.).
    .filter((e) => !(e.manifest.maintenanceOnly && tenant.tenantId !== SETUP_TENANT_ID))
    .map((e) => {
    const rawConfig = tenantConfigPlugins[e.manifest.id]?.config ?? {};
    // Redact any `secret`-kind fields before exposing the config
    // to the browser. The plugin admin form only needs to know
    // whether each secret is set; the cleartext stays on disk
    // under `<tenant>/secrets/plugin-<id>.json`.
    const fields = e.manifest.configSchema?.fields ?? [];
    const hasSecrets = fields.some((f) => f.kind === "secret");
    let safeConfig: Record<string, unknown> = rawConfig;
    if (hasSecrets) {
      const secrets = loadPluginSecrets(
        tenant.secretsDir,
        e.manifest.id,
      );
      safeConfig = redactSecretsInConfig(rawConfig, fields, secrets);
    }
    return {
    id: e.manifest.id,
    version: e.manifest.version,
    displayName: e.manifest.displayName,
    description: e.manifest.description ?? null,
    category: e.manifest.category ?? null,
    exclusiveGroup: e.manifest.exclusiveGroup ?? null,
    source: e.source,
    state: e.state,
    failedReason: e.failedReason ?? null,
    contributes: e.manifest.contributes ?? {},
    clientEntry: e.manifest.client?.entry ?? null,
    /** Declarative form schema; UI uses this to render the config
     *  panel. Null when the plugin doesn't expose user-editable
     *  config. `select` fields with a dynamic `optionsSource` (e.g.
     *  `embedding-models`) are populated here from live config so the
     *  browser just renders a plain dropdown. */
    configSchema: enrichConfigSchema(e.manifest.configSchema ?? null, tenant),
    /** Current persisted config object — same shape the plugin sees
     *  via PluginContext.pluginConfig, except `secret`-kind values
     *  are replaced with `{ __secret: true, set: <bool> }` so the
     *  browser never sees cleartext. */
    config: safeConfig,
    capabilities: {
      provided: e.capabilityInfo.provided,
      requires: e.capabilityInfo.requires,
      missing: e.capabilityInfo.missing,
    },
    };
  });
}

/** Populate `select` fields that declare a dynamic `optionsSource`
 *  with live options before the schema reaches the browser. Currently
 *  the only source is `embedding-models` (Settings → Models). Keeps the
 *  plugin manifest static — the plugin just stores the chosen model id. */
function enrichConfigSchema(
  schema: PluginConfigSchema | null,
  tenant: TenantContext,
): PluginConfigSchema | null {
  if (!schema?.fields?.length) return schema;
  const needsEmbedding = schema.fields.some(
    (f) => f.kind === "select" && f.optionsSource === "embedding-models",
  );
  if (!needsEmbedding) return schema;

  const embeddingOptions = listEmbeddingModels(tenant.config).map((m) => ({
    label: m.name === m.model ? m.id : `${m.name} (${m.id})`,
    value: m.id,
  }));

  const fields: PluginConfigField[] = schema.fields.map((f) => {
    if (f.kind === "select" && f.optionsSource === "embedding-models") {
      return {
        ...f,
        // Prepend a "keyword search only" empty choice so the user can
        // explicitly opt out; then the configured embedding models.
        options: [
          { label: "— None (keyword search) —", value: "" },
          ...embeddingOptions,
        ],
      };
    }
    return f;
  });
  return { ...schema, fields };
}

// Validation for the body of POST/PATCH /mcp/servers. Returns either
// `{ value: <entry> }` or `{ error: <code>, message: ... }` so the
// caller can hand the latter straight to `res.json`.
/**
 * Replace credential header values with the mask sentinel on the way out.
 *
 * The browser only needs to know that a header exists so the form can
 * show "(stored)" — sending the plaintext back would defeat the point of
 * encrypting it on disk. A header present in the encrypted store but
 * absent from config.json is added to the map, because the UI edits one
 * flat list.
 */
function maskEntryHeaders(
  servers: McpServerEntry[],
  home: string,
  scope: string,
): McpServerEntry[] {
  return servers.map((e) => {
    const stored = readMcpHeaders(home, scope, e.id);
    const headers: Record<string, string> = { ...(e.headers ?? {}) };
    for (const k of Object.keys(stored)) headers[k] = MCP_HEADER_VALUE_MASK;
    return Object.keys(headers).length > 0 ? { ...e, headers } : e;
  });
}

/**
 * Reserved bucket for platform-scoped MCP credentials.
 *
 * Platform entries belong to every tenant, so their secrets cannot live
 * under any one of them. They get a pseudo-tenant directory instead, and
 * the resolver falls back to it when a tenant has no value of its own.
 */
const PLATFORM_SECRETS_SCOPE = "_platform";

/** Placeholder tenant used when the caller does not have one (platform writes). */
const UNASSIGNED_TENANT = "_platform";

/**
 * Turn a parsed secret-header map into the values to store.
 *
 * A value equal to MCP_HEADER_VALUE_MASK means the operator left the
 * field untouched in a form that only ever received a mask. In that case
 * the caller is expected to have supplied the previous stored value; if
 * it did not, the header is dropped rather than saved as "***".
 */
function resolveMaskedHeaders(
  incoming: Record<string, string>,
  home: string,
  tenantId: string,
  prior: McpServerEntry | undefined,
): Record<string, string> {
  const stored = prior ? readMcpHeaders(home, tenantId, prior.id) : {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === MCP_HEADER_VALUE_MASK) {
      const prev = Object.entries(stored).find(([sk]) => sk.toLowerCase() === k.toLowerCase());
      if (prev) out[prev[0]] = prev[1];
      continue;
    }
    out[k] = v;
  }
  return out;
}

function parseUserEntry(
  raw: unknown,
  ctx: { existingId: string | undefined },
): { value: McpServerEntry; secretHeaders: Record<string, string> } | { error: string; message: string } {
  if (!raw || typeof raw !== "object") {
    return { error: "bad_body", message: "expected JSON object" };
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!id) return { error: "bad_id", message: "id is required" };
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) {
    return {
      error: "bad_id",
      message: "id must be 1-31 chars: lowercase letters, digits, dashes",
    };
  }
  if (ctx.existingId !== undefined && id !== ctx.existingId) {
    return {
      error: "id_immutable",
      message: "id cannot be changed via PATCH",
    };
  }
  const url = typeof r.url === "string" ? r.url.trim() : "";
  if (!url) return { error: "bad_url", message: "url is required" };
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { error: "bad_url", message: "url must be http(s)" };
    }
  } catch {
    return { error: "bad_url", message: "url is not a valid URL" };
  }
  const entry: McpServerEntry = { id, url };
  if (typeof r.displayName === "string" && r.displayName.length) {
    entry.displayName = r.displayName.slice(0, 80);
  }
  if (typeof r.prefix === "string") {
    entry.prefix = r.prefix.slice(0, 32);
  }
  if (typeof r.upstreamHost === "string" && r.upstreamHost.length) {
    entry.upstreamHost = r.upstreamHost.slice(0, 200);
  }
  if (typeof r.enabled === "boolean") entry.enabled = r.enabled;
  const headers = parseMcpHeaders(r.headers);
  if ("error" in headers) return headers;
  if (headers.value) {
    // Credential headers never reach config.json. Split them out here so
    // every caller (platform PUT, tenant PUT, dish routes) gets the same
    // treatment; the secret half is written to the encrypted store by
    // the route that knows the tenant.
    const { plain, secret } = splitHeaders(headers.value);
    if (Object.keys(plain).length > 0) entry.headers = plain;
    return { value: entry, secretHeaders: secret };
  }
  return { value: entry, secretHeaders: {} };
}

/**
 * Validate the optional `headers` map on an MCP entry.
 *
 * Keys and values are handed to fetch verbatim, so both are length
 * capped and CR/LF is rejected — a newline in a value is header
 * injection. At most 20 headers, values up to 4 KB, which covers bearer
 * tokens comfortably while keeping one entry from turning into a blob.
 */
export const MCP_HEADER_VALUE_MASK = "***";

function parseMcpHeaders(
  raw: unknown,
): { value?: Record<string, string> } | { error: string; message: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "bad_headers", message: "headers must be an object" };
  }
  const pairs = Object.entries(raw as Record<string, unknown>);
  if (pairs.length > 20) {
    return { error: "bad_headers", message: "at most 20 headers" };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) {
    if (typeof v !== "string") {
      return { error: "bad_headers", message: `header "${k}" must be a string` };
    }
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(k)) {
      return { error: "bad_headers", message: `header name "${k}" is not a token` };
    }
    if (v.length > 4096) {
      return { error: "bad_headers", message: `header "${k}" exceeds 4096 chars` };
    }
    if (/[\r\n]/.test(v)) {
      return { error: "bad_headers", message: `header "${k}" contains CR/LF` };
    }
    // A masked value coming back from the UI means "unchanged"; the
    // caller re-merges from the stored entry before this point, so
    // dropping it here would silently erase the secret. Keep whatever
    // the merge already supplied.
    out[k] = v;
  }
  return { value: out };
}
