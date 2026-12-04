// Auth routes.
//
// Two groups:
//   1. PUBLIC (mounted BEFORE the tenant wall) — you can't require login
//      to log in. `/api/auth/config`, `/api/auth/:id/start`,
//      `/api/auth/:id/callback`, `/api/auth/logout`.
//   2. ADMIN (mounted AFTER the wall) — `/api/admin/auth` GET/PATCH,
//      guarded by requireAdmin.
//
// Everything is dark unless `auth.enabled=true`. When disabled the
// public routes short-circuit with 404 so we don't advertise a login
// surface that does nothing.

import type { Express, Request, Response, NextFunction } from "express";
import {
  loadGlobalConfig,
  writeGlobalConfig,
  expandEnvPlaceholders,
  type AuthConfig,
  type OAuthProviderConfig,
} from "../core/config.js";
import {
  resolveEndpoints,
  newPkceState,
  buildAuthorizeUrl,
  exchangeCode,
  fetchIdentity,
} from "../core/auth/oauth.js";
import {
  mintSession,
  buildSessionCookie,
  buildClearCookie,
  verifySession,
  readSessionCookie,
} from "../core/auth/session.js";
import {
  deriveUserId,
  tenantsForUser,
  isSuperAdmin,
  resolveTenantRole,
} from "../core/auth/identity.js";
import { getUserStore, type TenantRole } from "../core/auth/user-store.js";
import { expandEnvPlaceholders as expandEnv, isTenantDisabled } from "../core/config.js";
import { SETUP_TENANT_ID } from "../core/dev-mode.js";

import { createLogger } from "../setup/logger.js";

const log = createLogger("routes-auth");


/** Short-lived cookie carrying PKCE state between /start and /callback. */
const PKCE_COOKIE = "tianshu_oauth_pkce";

interface RoutesAuthDeps {
  /** How the browser reaches this server (for redirect_uri). */
  publicUrl: () => string;
  /** All existing tenant ids (super-admins may enter any of them). */
  listTenants: () => string[];
  /** Create a new tenant (dirs + db + workspace seed). Throws on
   *  invalid/duplicate id. Super-admin only. */
  createTenant?: (tenantId: string) => void;
  /** Called after config mutation so the running server re-arms the
   *  resolver chain without a restart where possible. */
  onAuthConfigChanged?: () => void;
}

function currentAuth(): AuthConfig {
  return loadGlobalConfig().auth ?? {};
}

function isSecureUrl(u: string): boolean {
  return u.startsWith("https://");
}

/** Public provider view (no secrets). */
function publicProviders(cfg: AuthConfig): Array<{ id: string; displayName: string }> {
  return (cfg.providers ?? []).map((p) => ({
    id: p.id,
    displayName: p.displayName ?? p.id,
  }));
}

function findProvider(cfg: AuthConfig, id: string): OAuthProviderConfig | undefined {
  return (cfg.providers ?? []).find((p) => p.id === id);
}

function readPkceCookie(req: Request): { id: string; state: string; codeVerifier: string } | null {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== PKCE_COOKIE) continue;
    try {
      return JSON.parse(decodeURIComponent(part.slice(eq + 1).trim()));
    } catch {
      return null;
    }
  }
  return null;
}

function buildPkceCookie(payload: object, secure: boolean): string {
  const v = encodeURIComponent(JSON.stringify(payload));
  const attrs = [`${PKCE_COOKIE}=${v}`, "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=600"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

function clearPkceCookie(secure: boolean): string {
  const attrs = [`${PKCE_COOKIE}=`, "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** Mount the PUBLIC auth routes (before the tenant wall). */
export function mountPublicAuthRoutes(app: Express, deps: RoutesAuthDeps): void {
  // Public auth config — the login page reads this to render buttons.
  // Always available (even when disabled) so the SPA can decide whether
  // to show a login wall at all.
  app.get("/api/auth/config", (_req: Request, res: Response) => {
    const cfg = currentAuth();
    // Local password login is available when auth is on (super-admins
    // and/or admin-created users can always sign in). Register form is
    // gated on allowRegistration.
    res.json({
      enabled: !!cfg.enabled,
      providers: cfg.enabled ? publicProviders(cfg) : [],
      localLogin: !!cfg.enabled,
      allowRegistration: !!cfg.enabled && !!cfg.allowRegistration,
    });
  });

  // Begin login: 302 to the provider authorize URL.
  app.get("/api/auth/:id/start", async (req: Request, res: Response) => {
    const cfg = currentAuth();
    if (!cfg.enabled) {
      res.status(404).json({ error: "auth_disabled" });
      return;
    }
    const providerId = String(req.params.id ?? "");
    const provider = findProvider(cfg, providerId);
    if (!provider) {
      res.status(404).json({ error: "unknown_provider", id: providerId });
      return;
    }
    try {
      const endpoints = await resolveEndpoints(provider);
      const pkce = newPkceState();
      const redirectUri = `${deps.publicUrl().replace(/\/$/, "")}/api/auth/${provider.id}/callback`;
      const authorizeUrl = buildAuthorizeUrl(provider, endpoints, redirectUri, pkce);
      res.setHeader(
        "Set-Cookie",
        buildPkceCookie({ id: provider.id, ...pkce }, isSecureUrl(redirectUri)),
      );
      res.redirect(authorizeUrl);
    } catch (err) {
      res.status(502).json({
        error: "oauth_start_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // OAuth callback: exchange code → identity → mint session cookie.
  app.get("/api/auth/:id/callback", async (req: Request, res: Response) => {
    const cfg = currentAuth();
    if (!cfg.enabled) {
      res.status(404).json({ error: "auth_disabled" });
      return;
    }
    const providerId = String(req.params.id ?? "");
    const provider = findProvider(cfg, providerId);
    if (!provider) {
      res.status(404).json({ error: "unknown_provider", id: providerId });
      return;
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const pkce = readPkceCookie(req);
    const redirectUri = `${deps.publicUrl().replace(/\/$/, "")}/api/auth/${provider.id}/callback`;
    const secure = isSecureUrl(redirectUri);

    if (!code || !pkce || pkce.id !== provider.id || pkce.state !== state) {
      res.setHeader("Set-Cookie", clearPkceCookie(secure));
      res.status(400).json({ error: "invalid_oauth_callback" });
      return;
    }

    try {
      const endpoints = await resolveEndpoints(provider);
      const token = await exchangeCode(provider, endpoints, code, redirectUri, pkce.codeVerifier);
      const identity = await fetchIdentity(provider, endpoints, token);

      const userId = deriveUserId(provider.id, identity.subject);
      const tenants = tenantsForUser(
        cfg,
        getUserStore(),
        { userId, email: identity.email, username: null },
        deps.listTenants,
        isTenantDisabled,
      );
      if (tenants.length === 0) {
        res.setHeader("Set-Cookie", clearPkceCookie(secure));
        res.status(403).json({
          error: "no_tenant_access",
          detail: "this account is not a member of any tenant — an admin must grant access",
        });
        return;
      }
      // 1 → enter it; N → enter the first (the SPA can offer a switcher).
      const tenantId = tenants[0]!;
      const secret = expandEnvPlaceholders(cfg.sessionSecret) ?? "";
      const ttlSec = cfg.sessionTtlSec ?? 60 * 60 * 24 * 7;
      const sessionToken = mintSession(
        {
          sub: userId,
          tenant: tenantId,
          email: identity.email,
          name: identity.name,
          provider: provider.id,
        },
        secret,
        ttlSec,
      );

      res.setHeader("Set-Cookie", [
        clearPkceCookie(secure),
        buildSessionCookie(sessionToken, ttlSec, secure),
      ]);
      // Land back on the SPA root; the SPA re-fetches /api/me.
      res.redirect("/");
    } catch (err) {
      res.setHeader("Set-Cookie", clearPkceCookie(secure));
      res.status(502).json({
        error: "oauth_callback_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Local password login. Verifies against auth.db (or a config
  // super-admin), mints the same stateless session cookie as OAuth.
  app.post("/api/auth/login", (req: Request, res: Response) => {
    const cfg = currentAuth();
    if (!cfg.enabled) {
      res.status(404).json({ error: "auth_disabled" });
      return;
    }
    const body = req.body as { username?: string; password?: string };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    if (!username || !password) {
      res.status(400).json({ error: "missing_credentials" });
      return;
    }

    const store = getUserStore();
    const user = store.authenticate(username, password);
    if (!user) {
      res.status(401).json({ error: "invalid_credentials" });
      return;
    }

    const tenants = tenantsForUser(
      cfg,
      store,
      { userId: user.id, email: user.email, username: user.username },
      deps.listTenants,
      isTenantDisabled,
    );
    if (tenants.length === 0) {
      res.status(403).json({
        error: "no_tenant_access",
        detail: "this account is not a member of any tenant — an admin must grant access",
      });
      return;
    }
    const tenantId = tenants[0]!;
    const secret = expandEnv(cfg.sessionSecret) ?? "";
    const ttlSec = cfg.sessionTtlSec ?? 60 * 60 * 24 * 7;
    const token = mintSession(
      {
        sub: user.id,
        tenant: tenantId,
        email: user.email ?? `${username}@local`,
        name: user.username,
        provider: "local",
      },
      secret,
      ttlSec,
    );
    res.setHeader("Set-Cookie", buildSessionCookie(token, ttlSec, isSecureUrl(deps.publicUrl())));
    // Return the full tenant list so the SPA can offer a switcher when N>1.
    res.json({ ok: true, userId: user.id, tenantId, tenants });
  });

  // Self-registration (only when auth.allowRegistration=true).
  app.post("/api/auth/register", (req: Request, res: Response) => {
    const cfg = currentAuth();
    if (!cfg.enabled) {
      res.status(404).json({ error: "auth_disabled" });
      return;
    }
    if (!cfg.allowRegistration) {
      res.status(403).json({ error: "registration_closed" });
      return;
    }
    const body = req.body as { username?: string; password?: string; email?: string };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    if (username.length < 2 || password.length < 6) {
      res.status(400).json({ error: "weak_credentials", detail: "username ≥2, password ≥6" });
      return;
    }
    const store = getUserStore();
    if (store.getByUsername(username)) {
      res.status(409).json({ error: "username_taken" });
      return;
    }
    const user = store.createUser(username, password, body.email);
    res.json({ ok: true, userId: user.id });
  });

  // Logout: clear the session cookie. Safe to call even when disabled.
  app.post("/api/auth/logout", (_req: Request, res: Response) => {
    res.setHeader("Set-Cookie", buildClearCookie(true));
    res.json({ ok: true });
  });

  // Switch tenant. The session is bound to a single tenant (claims.tenant);
  // a user who belongs to several must re-mint a session bound to the
  // target. Mounted before the tenant wall, so we read + verify the
  // current session cookie directly rather than relying on req.ctx.
  app.post("/api/auth/switch-tenant", (req: Request, res: Response) => {
    const cfg = currentAuth();
    if (!cfg.enabled) {
      // No-auth mode: allow free tenant switching. No session cookie
      // to rewrite — the client will navigate to /tenants/<id>/... and
      // the session resolver picks it up from the URL path.
      const target = (req.body as { tenantId?: string }).tenantId?.trim() ?? "";
      if (!target) {
        res.status(400).json({ error: "missing_tenant_id" });
        return;
      }
      // maintenance tenant: super-admins can switch into it even though
      // it is filtered from the normal switcher list.
      // should be able to switch into it.
      const knownTenants = deps.listTenants();
      const isSetup = target === SETUP_TENANT_ID;
      if (!knownTenants.includes(target) && !isSetup) {
        res.status(404).json({ error: "tenant_not_found", tenantId: target });
        return;
      }
      if (!isSetup && isTenantDisabled(target)) {
        res.status(403).json({ error: "tenant_disabled", tenantId: target });
        return;
      }
      res.json({ ok: true, tenantId: target });
      return;
    }
    const secret = expandEnv(cfg.sessionSecret) ?? "";
    const token = readSessionCookie(req.headers.cookie);
    const claims = token ? verifySession(token, secret) : null;
    if (!claims) {
      res.status(401).json({ error: "not_authenticated" });
      return;
    }
    const target = (req.body as { tenantId?: string }).tenantId?.trim() ?? "";
    if (!target) {
      res.status(400).json({ error: "missing_tenant_id" });
      return;
    }
    // Authorise: the target must be in the user's allowed set (membership
    // or super-admin), and not disabled. Reuse the exact login logic.
    const allowed = tenantsForUser(
      cfg,
      getUserStore(),
      {
        userId: claims.sub,
        email: claims.email,
        username: claims.provider === "local" ? claims.name : undefined,
      },
      deps.listTenants,
      isTenantDisabled,
    );
    // maintenance tenant: not in the normal allowed list;
    // only super-admins may switch into it.
    const isSetupTarget = target === SETUP_TENANT_ID;
    if (isSetupTarget) {
      const isSuper = isSuperAdmin(cfg, {
        email: claims.email,
        username: claims.provider === "local" ? claims.name : undefined,
      });
      if (!isSuper) {
        res.status(403).json({ error: "setup_requires_super_admin", tenantId: target });
        return;
      }
    } else if (!allowed.includes(target)) {
      res.status(403).json({ error: "no_access_to_tenant", tenantId: target });
      return;
    }
    const ttlSec = cfg.sessionTtlSec ?? 60 * 60 * 24 * 7;
    const next = mintSession(
      {
        sub: claims.sub,
        tenant: target,
        email: claims.email,
        name: claims.name,
        provider: claims.provider,
      },
      secret,
      ttlSec,
    );
    res.setHeader("Set-Cookie", buildSessionCookie(next, ttlSec, isSecureUrl(deps.publicUrl())));
    res.json({ ok: true, tenantId: target });
  });
}

/**
 * Boot step: hash + upsert every configured super-admin local account
 * into auth.db (idempotent). Called once at startup when auth.enabled.
 * Passwords support `${VAR}` placeholders.
 */
export function bootstrapSuperAdmins(cfg: AuthConfig): void {
  if (!cfg.enabled || !cfg.superAdmins?.length) return;
  const store = getUserStore();
  for (const sa of cfg.superAdmins) {
    const username = sa.username?.trim();
    const password = expandEnv(sa.password) ?? "";
    if (!username || !password) {
      log.warn(`skipping super-admin with empty username/password: ${username || "(blank)"}`);
      continue;
    }
    store.ensureUser(username, password, sa.email);
  }
}

/**
 * Is this request from an admin (tenant-admin or super-admin) of the
 * CURRENT tenant? In dev mode (auth disabled) everyone is de-facto admin.
 * Shared by requireAdmin and the plugin-route access enforcement.
 */
/** Check if a user belongs to the current tenant (has a role or is super-admin). */
function isUserInTenant(userId: string, tenantId: string): boolean {
  const store = getUserStore();
  const user = store.getById(userId);
  if (!user) return false;
  const cfg = currentAuth();
  if (isSuperAdmin(cfg, { username: user.username, email: user.email })) return true;
  return store.rolesForUser(userId).some((r) => r.tenantId === tenantId);
}

export function isAdminRequest(req: Request): boolean {
  const cfg = currentAuth();
  if (!cfg.enabled) return true; // dev mode
  const ctx = req.ctx;
  if (!ctx) return false;
  const meta = ctx.identityMeta ?? {};
  const role = resolveTenantRole(cfg, getUserStore(), {
    userId: ctx.userId,
    tenantId: ctx.tenant.tenantId,
    email: meta.email,
    username: meta.provider === "local" ? meta.name : undefined,
  });
  return role === "admin";
}

/**
 * requireAdmin guard. Admin = config super-admin (email/username) OR
 * tenant-admin (auth.db role) for the CURRENT tenant. In dev mode (auth
 * disabled) the dev user is de-facto admin so the local UI works.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.ctx) {
    res.status(500).json({ error: "no_ctx" });
    return;
  }
  if (!isAdminRequest(req)) {
    res.status(403).json({ error: "admin_only" });
    return;
  }
  next();
}

/**
 * requireSuperAdmin guard — STRICTER than requireAdmin. Only a config
 * super-admin (auth.admins email / auth.superAdmins username) passes;
 * a mere tenant-admin does NOT. Used for platform-level operations like
 * creating/disabling tenants. In dev mode (auth disabled) the dev user
 * passes so local dev keeps working.
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  const cfg = currentAuth();
  if (!cfg.enabled) {
    next();
    return;
  }
  const ctx = req.ctx;
  if (!ctx) {
    res.status(500).json({ error: "no_ctx" });
    return;
  }
  const meta = ctx.identityMeta ?? {};
  const ok = isSuperAdmin(cfg, {
    email: meta.email,
    username: meta.provider === "local" ? meta.name : undefined,
  });
  if (!ok) {
    res.status(403).json({ error: "super_admin_only" });
    return;
  }
  next();
}

/** Mount the ADMIN auth routes (after the tenant wall). */
export function mountAdminAuthRoutes(app: Express, deps: RoutesAuthDeps): void {
  // Read current auth config (secrets redacted).
  app.get("/api/admin/auth", requireSuperAdmin, (req: Request, res: Response) => {
    const cfg = currentAuth();
    // Is the CURRENT viewer a config super-admin? Drives whether the
    // tenant-management section (super-admin-only) is shown.
    const meta = req.ctx?.identityMeta ?? {};
    const viewerIsSuperAdmin = !cfg.enabled
      ? true // dev mode: de-facto super-admin
      : isSuperAdmin(cfg, {
          email: meta.email,
          username: meta.provider === "local" ? meta.name : undefined,
        });
    res.json({
      enabled: !!cfg.enabled,
      allowRegistration: !!cfg.allowRegistration,
      viewerIsSuperAdmin,
      admins: cfg.admins ?? [],
      sessionSecretSet: !!(expandEnvPlaceholders(cfg.sessionSecret) ?? ""),
      providers: (cfg.providers ?? []).map((p) => ({
        id: p.id,
        displayName: p.displayName ?? p.id,
        issuer: p.issuer ?? null,
        authorizeUrl: p.authorizeUrl ?? null,
        tokenUrl: p.tokenUrl ?? null,
        userInfoUrl: p.userInfoUrl ?? null,
        clientId: p.clientId,
        clientSecretSet: !!(expandEnvPlaceholders(p.clientSecret) ?? ""),
        scopes: p.scopes ?? null,
        claims: p.claims ?? null,
      })),
    });
  });

  // Patch auth config. Accepts a partial: enabled, providers, admins,
  // tenantStrategy, singleTenant, sessionSecret. Writes config.json
  // (mode 0600 via writeGlobalConfig) then re-arms the chain.
  app.patch("/api/admin/auth", requireSuperAdmin, (req: Request, res: Response) => {
    const global = loadGlobalConfig();
    const prev = global.auth ?? {};
    const body = req.body as Partial<AuthConfig>;

    const nextAuth: AuthConfig = {
      ...prev,
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      ...(typeof body.sessionSecret === "string" ? { sessionSecret: body.sessionSecret } : {}),
      ...(Array.isArray(body.admins) ? { admins: body.admins } : {}),
      ...(Array.isArray(body.providers) ? { providers: body.providers } : {}),
      ...(typeof body.allowRegistration === "boolean" ? { allowRegistration: body.allowRegistration } : {}),
      ...(typeof body.sessionTtlSec === "number" ? { sessionTtlSec: body.sessionTtlSec } : {}),
    };

    try {
      writeGlobalConfig({ ...global, auth: nextAuth });
      deps.onAuthConfigChanged?.();
      res.json({ ok: true, enabled: !!nextAuth.enabled });
    } catch (err) {
      res.status(500).json({
        error: "write_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ── Tenant management (super-admin only) ──
  // List existing tenants + their disabled state. requireAdmin (not
  // super) so the role-assignment picker can read it; mutations below
  // are super-admin only.
  app.get("/api/admin/tenants", requireSuperAdmin, (_req: Request, res: Response) => {
    const disabled = new Set(loadGlobalConfig().disabledTenants ?? []);
    const ids = deps.listTenants();
    res.json({
      tenants: ids,
      detail: ids.map((id) => ({ id, disabled: disabled.has(id) })),
    });
  });

  // Create a tenant (= a new agent+workers instance). Super-admin only.
  app.post("/api/admin/tenants", requireSuperAdmin, (req: Request, res: Response) => {
    const id = (req.body as { id?: string }).id?.trim() ?? "";
    if (!id) {
      res.status(400).json({ error: "missing_tenant_id" });
      return;
    }
    if (!deps.createTenant) {
      res.status(501).json({ error: "create_not_supported" });
      return;
    }
    try {
      deps.createTenant(id);
      res.json({ ok: true, id });
    } catch (err) {
      res.status(400).json({
        error: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Enable / disable a tenant (soft off-switch — data untouched).
  // Super-admin only. Writes disabledTenants[] in global config.
  app.patch("/api/admin/tenants/:id", requireSuperAdmin, (req: Request, res: Response) => {
    const id = String(req.params.id);
    const disabled = (req.body as { disabled?: boolean }).disabled;
    if (typeof disabled !== "boolean") {
      res.status(400).json({ error: "missing_disabled_flag" });
      return;
    }
    if (!deps.listTenants().includes(id)) {
      res.status(404).json({ error: "tenant_not_found", id });
      return;
    }
    const global = loadGlobalConfig();
    const set = new Set(global.disabledTenants ?? []);
    if (disabled) set.add(id);
    else set.delete(id);
    try {
      writeGlobalConfig({ ...global, disabledTenants: [...set] });
      res.json({ ok: true, id, disabled });
    } catch (err) {
      res.status(500).json({
        error: "write_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // List local users with their per-tenant roles.
  // Always scoped to the current tenant — no cross-tenant user listing.
  // Super admins switch tenant first to manage another tenant's users.
  app.get("/api/admin/users", requireAdmin, (req: Request, res: Response) => {
    const cfg = currentAuth();
    const store = getUserStore();
    const currentTenant = req.ctx!.tenant.tenantId;

    const meta = req.ctx?.identityMeta ?? {};
    const callerIsSuper = isSuperAdmin(cfg, {
      email: meta.email,
      username: meta.provider === "local" ? meta.name : undefined,
    });

    const users = store.list()
      .filter((u) => {
        const isSuper = isSuperAdmin(cfg, { username: u.username, email: u.email });
        // Super-admins only visible to other super-admins
        if (isSuper && !callerIsSuper) return false;
        // Include if user has a role in this tenant
        const hasRole = store.rolesForUser(u.id).some((r) => r.tenantId === currentTenant);
        return hasRole || isSuper;
      })
      .map((u) => {
        const allRoles = store.rolesForUser(u.id);
        const tenantRole = allRoles.find((r) => r.tenantId === currentTenant);
        return {
          id: u.id,
          username: u.username,
          email: u.email,
          createdAt: u.createdAt,
          role: tenantRole?.role ?? "member",
          superAdmin: isSuperAdmin(cfg, { username: u.username, email: u.email }),
        };
      });
    res.json({ users, tenantId: currentTenant });
  });

  // Users who exist globally but are NOT in the current tenant.
  //
  // Super-admin only: the response reveals usernames and which other
  // tenants a person belongs to, which is cross-tenant information a
  // tenant admin has no business seeing.
  app.get("/api/admin/users/assignable", requireSuperAdmin, (req: Request, res: Response) => {
    const store = getUserStore();
    const currentTenant = req.ctx!.tenant.tenantId;
    const cfg = currentAuth();
    const users = store.list()
      .map((u) => {
        const roles = store.rolesForUser(u.id);
        return {
          id: u.id,
          username: u.username,
          email: u.email,
          createdAt: u.createdAt,
          superAdmin: isSuperAdmin(cfg, { username: u.username, email: u.email }),
          tenants: roles.map((r) => ({ tenantId: r.tenantId, role: r.role })),
        };
      })
      .filter((u) => !u.tenants.some((t) => t.tenantId === currentTenant))
      .sort((a, b) => a.username.localeCompare(b.username));
    res.json({ users, tenantId: currentTenant });
  });

  // Add an EXISTING user to the current tenant.
  //
  // Distinct from POST /api/admin/users, which mints a new account: a
  // username is unique across the whole install, so "let bob into demo
  // too" must extend bob's memberships, not create a second bob.
  app.post("/api/admin/users/:id/tenants", requireSuperAdmin, (req: Request, res: Response) => {
    const userId = String(req.params.id);
    const currentTenant = req.ctx!.tenant.tenantId;
    const role = ((req.body as { role?: string }).role ?? "member") as TenantRole;
    if (role !== "admin" && role !== "member") {
      res.status(400).json({ error: "invalid_role" });
      return;
    }
    const store = getUserStore();
    const user = store.getById(userId);
    if (!user) {
      res.status(404).json({ error: "user_not_found", id: userId });
      return;
    }
    if (store.rolesForUser(userId).some((r) => r.tenantId === currentTenant)) {
      res.status(409).json({ error: "already_member", tenantId: currentTenant });
      return;
    }
    store.setRole(userId, currentTenant, role);
    res.json({ ok: true, id: userId, tenantId: currentTenant, role });
  });

  // Create a local user and assign to the current tenant.
  app.post("/api/admin/users", requireAdmin, (req: Request, res: Response) => {
    const body = req.body as { username?: string; password?: string; email?: string };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    if (username.length < 2 || password.length < 6) {
      res.status(400).json({ error: "weak_credentials", detail: "username ≥2, password ≥6" });
      return;
    }
    const store = getUserStore();
    if (store.getByUsername(username)) {
      res.status(409).json({ error: "username_taken" });
      return;
    }
    const user = store.createUser(username, password, body.email);
    // Auto-assign to the current tenant as member
    const currentTenant = req.ctx!.tenant.tenantId;
    store.setRole(user.id, currentTenant, "member");
    res.json({ ok: true, id: user.id, tenantId: currentTenant });
  });

  // Reset a user's password — only for users in the current tenant.
  app.patch("/api/admin/users/:id/password", requireAdmin, (req: Request, res: Response) => {
    const userId = String(req.params.id);
    const currentTenant = req.ctx!.tenant.tenantId;
    if (!isUserInTenant(userId, currentTenant)) {
      res.status(404).json({ error: "user_not_found" });
      return;
    }
    if (guardSuperAdmin(req, res, userId)) return;
    const password = (req.body as { password?: string }).password ?? "";
    if (password.length < 6) {
      res.status(400).json({ error: "weak_password" });
      return;
    }
    getUserStore().setPassword(userId, password);
    res.json({ ok: true });
  });

  // Remove user from current tenant. Removes the tenant role;
  // the user account itself is kept (they may belong to other tenants).
  /** Block non-super-admins from modifying super-admin accounts. */
  function guardSuperAdmin(req: Request, res: Response, userId: string): boolean {
    const cfg = currentAuth();
    const target = getUserStore().getById(userId);
    if (target && isSuperAdmin(cfg, { username: target.username, email: target.email })) {
      const meta = req.ctx?.identityMeta ?? {};
      if (!isSuperAdmin(cfg, {
        email: meta.email,
        username: meta.provider === "local" ? meta.name : undefined,
      })) {
        res.status(403).json({ error: "cannot_modify_super_admin" });
        return true; // blocked
      }
    }
    return false;
  }

  app.delete("/api/admin/users/:id", requireAdmin, (req: Request, res: Response) => {
    const userId = String(req.params.id);
    const currentTenant = req.ctx!.tenant.tenantId;
    if (!isUserInTenant(userId, currentTenant)) {
      res.status(404).json({ error: "user_not_found" });
      return;
    }
    if (guardSuperAdmin(req, res, userId)) return;
    getUserStore().removeRole(userId, currentTenant);
    res.json({ ok: true, removed: "role", tenantId: currentTenant });
  });

  app.put("/api/admin/users/:id/role", requireAdmin, (req: Request, res: Response) => {
    const userId = String(req.params.id);
    const currentTenant = req.ctx!.tenant.tenantId;
    if (!isUserInTenant(userId, currentTenant)) {
      res.status(404).json({ error: "user_not_found" });
      return;
    }
    if (guardSuperAdmin(req, res, userId)) return;
    const role = (req.body as { role?: string }).role;
    if (role !== "admin" && role !== "member") {
      res.status(400).json({ error: "invalid_role" });
      return;
    }
    getUserStore().setRole(userId, currentTenant, role as TenantRole);
    res.json({ ok: true, tenantId: currentTenant });
  });

  // ─── Platform-level user management (super-admin) ─────────────
  //
  // The routes above are tenant-scoped: they list and mutate a user's
  // membership in the CURRENT tenant. These three operate on the account
  // itself and on its whole membership set, which is a platform concern —
  // a tenant admin must not be able to delete an account that belongs to
  // someone else's tenant.

  /** Every account, with all of its tenant memberships. */
  app.get("/api/admin/platform/users", requireSuperAdmin, (_req: Request, res: Response) => {
    const cfg = currentAuth();
    const store = getUserStore();
    const tenants = deps.listTenants();
    const users = store.list().map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email,
      createdAt: u.createdAt,
      superAdmin: isSuperAdmin(cfg, { username: u.username, email: u.email }),
      tenants: store
        .rolesForUser(u.id)
        .filter((r) => tenants.includes(r.tenantId))
        .map((r) => ({ tenantId: r.tenantId, role: r.role })),
    }));
    res.json({ users, tenants });
  });

  /** Delete an account outright, across every tenant. */
  app.delete("/api/admin/platform/users/:id", requireSuperAdmin, (req: Request, res: Response) => {
    const userId = String(req.params.id);
    const store = getUserStore();
    const user = store.getById(userId);
    if (!user) {
      res.status(404).json({ error: "user_not_found", id: userId });
      return;
    }
    const cfg = currentAuth();
    if (isSuperAdmin(cfg, { username: user.username, email: user.email })) {
      res.status(400).json({ error: "cannot_delete_super_admin" });
      return;
    }
    store.deleteUser(userId);
    res.json({ ok: true, id: userId });
  });

  /** Grant or revoke membership in one tenant. */
  app.put(
    "/api/admin/platform/users/:id/tenants/:tenantId",
    requireSuperAdmin,
    (req: Request, res: Response) => {
      const userId = String(req.params.id);
      const tenantId = String(req.params.tenantId);
      const store = getUserStore();
      if (!store.getById(userId)) {
        res.status(404).json({ error: "user_not_found", id: userId });
        return;
      }
      if (!deps.listTenants().includes(tenantId)) {
        res.status(404).json({ error: "tenant_not_found", tenantId });
        return;
      }
      const enabled = (req.body as { enabled?: boolean }).enabled;
      if (typeof enabled !== "boolean") {
        res.status(400).json({ error: "missing_enabled_flag" });
        return;
      }
      if (enabled) {
        const role = ((req.body as { role?: string }).role ?? "member") as TenantRole;
        if (role !== "admin" && role !== "member") {
          res.status(400).json({ error: "invalid_role" });
          return;
        }
        store.setRole(userId, tenantId, role);
      } else {
        store.removeRole(userId, tenantId);
      }
      res.json({ ok: true, id: userId, tenantId, enabled });
    },
  );
}
