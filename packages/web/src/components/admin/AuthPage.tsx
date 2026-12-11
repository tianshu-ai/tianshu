// Auth admin page (Settings → Admin). Host-shipped core page.
//
// What it does:
//   - Master switch: turn user-authentication on/off (writes
//     config.json → auth.enabled; the server re-arms the resolver
//     chain on the next request).
//   - Session secret: shows whether one is set; lets you set/replace it
//     (write-only; the value never comes back to the browser).
//   - Tenant strategy: single vs. email.
//   - Admin allow-list: READ-ONLY here — per project decision, admins
//     live in the config file (`auth.admins`). We show them + a note.
//   - OAuth providers: fully config-driven, generic OAuth2/OIDC. Add /
//     edit / remove providers by endpoint or OIDC issuer. Secrets are
//     write-only (mask sentinel, same pattern as the Models page).
//
// GET  /api/admin/auth   → load (secrets redacted to *Set booleans)
// PATCH /api/admin/auth  → save

import { useCallback, useEffect, useState } from "react";
import {
  ShieldCheck,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  UserPlus,
  ShieldPlus,
  UserCog,
  Users,
  X,
  MessageSquare,
  ArrowLeft,
  Search,
} from "lucide-react";
import ChatTranscript from "../ChatTranscript";
import { Modal } from "../ui/Modal";
import {
  api,
  type AdminAuthConfig,
  type AdminAuthProvider,
  type AdminLocalUser,
} from "../../lib/api";
import { useT } from "../../hooks/useT";
import { useChatStore } from "../../stores/chat-store";

const SECRET_MASK = "__stored__";

interface ProviderDraft {
  id: string;
  displayName: string;
  clientId: string;
  clientSecret: string; // mask sentinel on load
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  scopes: string; // space/comma separated in the UI
  claimsSubject: string;
  claimsEmail: string;
  claimsName: string;
}

function toDraft(p: AdminAuthProvider): ProviderDraft {
  return {
    id: p.id,
    displayName: p.displayName ?? "",
    clientId: p.clientId ?? "",
    clientSecret: p.clientSecretSet ? SECRET_MASK : "",
    issuer: p.issuer ?? "",
    authorizeUrl: p.authorizeUrl ?? "",
    tokenUrl: p.tokenUrl ?? "",
    userInfoUrl: p.userInfoUrl ?? "",
    scopes: (p.scopes ?? []).join(" "),
    claimsSubject: p.claims?.subject ?? "",
    claimsEmail: p.claims?.email ?? "",
    claimsName: p.claims?.name ?? "",
  };
}

function draftToWire(d: ProviderDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: d.id.trim(),
    clientId: d.clientId.trim(),
  };
  if (d.displayName.trim()) out.displayName = d.displayName.trim();
  // Secret: keep stored (mask) → omit; empty → omit; new value → send.
  if (d.clientSecret && d.clientSecret !== SECRET_MASK) out.clientSecret = d.clientSecret;
  else if (d.clientSecret === SECRET_MASK) out.clientSecret = SECRET_MASK; // server keeps existing
  if (d.issuer.trim()) out.issuer = d.issuer.trim();
  if (d.authorizeUrl.trim()) out.authorizeUrl = d.authorizeUrl.trim();
  if (d.tokenUrl.trim()) out.tokenUrl = d.tokenUrl.trim();
  if (d.userInfoUrl.trim()) out.userInfoUrl = d.userInfoUrl.trim();
  const scopes = d.scopes.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (scopes.length) out.scopes = scopes;
  const claims: Record<string, string> = {};
  if (d.claimsSubject.trim()) claims.subject = d.claimsSubject.trim();
  if (d.claimsEmail.trim()) claims.email = d.claimsEmail.trim();
  if (d.claimsName.trim()) claims.name = d.claimsName.trim();
  if (Object.keys(claims).length) out.claims = claims;
  return out;
}

/** Shared page shell: title bar + Reload/Save + error/saved banners. */
function PageShell({
  title,
  onReload,
  onSave,
  saving,
  error,
  saved,
  wide,
  children,
}: {
  title: string;
  onReload?: () => void;
  onSave?: () => void;
  saving?: boolean;
  error?: string | null;
  saved?: boolean;
  /** Widen past the form-friendly column. The conversation viewer needs the
      pane; settings tables do not. */
  wide?: boolean;
  children: React.ReactNode;
}) {
  const t = useT();
  return (
    <div
      className={
        wide
          ? "flex h-[calc(100dvh-2rem)] w-full max-w-none flex-col p-4"
          : "mx-auto max-w-3xl p-6"
      }
    >
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldCheck size={20} className="text-brand-400" />
          <h1 className="text-lg font-semibold text-fg-default">{title}</h1>
        </div>
        {(onReload || onSave) && (
          <div className="flex items-center gap-2">
            {onReload && (
              <button
                type="button"
                onClick={onReload}
                className="flex items-center gap-1.5 rounded-lg border border-border-default px-3 py-1.5 text-sm text-fg-muted hover:text-fg-default"
              >
                <RefreshCw size={14} /> {t("common.reload")}
              </button>
            )}
            {onSave && (
              <button
                type="button"
                onClick={onSave}
                disabled={saving}
                className="flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500 disabled:opacity-60"
              >
                <Save size={14} /> {saving ? t("common.saving") : t("common.save")}
              </button>
            )}
          </div>
        )}
      </div>
      {error && (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-sm text-danger">
          <AlertTriangle size={14} /> {error}
        </div>
      )}
      {saved && (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-emerald-700/40 bg-emerald-950/30 px-3 py-2 text-sm text-emerald-300">
          <CheckCircle2 size={14} /> {t("auth.savedRearm")}
        </div>
      )}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

// ── Tab 1: Settings — master switch, session secret, registration,
//    super-admins (read-only). PATCHes only its own fields. ──
export function AuthSettingsPage() {
  const t = useT();
  const [cfg, setCfg] = useState<AdminAuthConfig | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [allowRegistration, setAllowRegistration] = useState(false);
  const [sessionSecret, setSessionSecret] = useState("");
  const [sessionSecretSet, setSessionSecretSet] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const c = await api.adminAuth();
      setCfg(c);
      setEnabled(c.enabled);
      setAllowRegistration(c.allowRegistration);
      setSessionSecretSet(c.sessionSecretSet);
      setSessionSecret(c.sessionSecretSet ? SECRET_MASK : "");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const patch: Record<string, unknown> = { enabled, allowRegistration };
      if (sessionSecret && sessionSecret !== SECRET_MASK) patch.sessionSecret = sessionSecret;
      await api.patchAdminAuth(patch);
      setSaved(true);
      await load();
      window.setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [enabled, allowRegistration, sessionSecret, load]);

  if (loading) return <div className="p-6 text-sm text-fg-faint">{t("common.loading")}</div>;

  return (
    <PageShell
      title={t("auth.settings.title")}
      onReload={() => void load()}
      onSave={() => void save()}
      saving={saving}
      error={error}
      saved={saved}
    >
      {/* Master switch */}
      <section className="mb-6 rounded-xl border border-border-subtle bg-bg-elevated p-4">
        <label className="flex items-center justify-between">
          <span>
            <span className="block text-sm font-medium text-fg-default">{t("auth.requireSignIn")}</span>
            <span className="block text-xs text-fg-faint">
              {t("auth.requireSignInHelp")}
            </span>
          </span>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-5 w-5 accent-brand-500"
          />
        </label>

        {enabled && (
          <div className="mt-4 grid gap-3 border-t border-border-subtle pt-4 sm:grid-cols-2">
            <label className="text-sm">
              <span className="mb-1 block text-xs text-fg-faint">{t("auth.sessionSecret")}</span>
              <input
                type="password"
                value={sessionSecret}
                onChange={(e) => setSessionSecret(e.target.value)}
                placeholder={sessionSecretSet ? t("auth.sessionSecretPlaceholderStored") : t("auth.sessionSecretPlaceholder")}
                className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-fg-default"
              />
            </label>
            <label className="flex items-center gap-2 self-end text-sm">
              <input
                type="checkbox"
                checked={allowRegistration}
                onChange={(e) => setAllowRegistration(e.target.checked)}
                className="h-4 w-4 accent-brand-500"
              />
              <span className="text-fg-default">{t("auth.allowRegistration")}</span>
            </label>
            <p className="text-xs text-fg-faint sm:col-span-2">
              {t("auth.tenantExplainer")}
            </p>
          </div>
        )}
      </section>

      {/* Super-admins (read-only, config-declared) */}
      <section className="rounded-xl border border-border-subtle bg-bg-elevated p-4">
        <div className="mb-2 text-sm font-medium text-fg-default">{t("auth.superAdmins")}</div>
        <p className="mb-2 text-xs text-fg-faint">
          {t("auth.superAdminsHelp1")}
          <code className="rounded bg-bg-raised px-1">auth.admins</code>
          {t("auth.superAdminsHelp2")}
          <code className="rounded bg-bg-raised px-1">auth.superAdmins</code>
          {t("auth.superAdminsHelp3")}
          <code className="rounded bg-bg-raised px-1">~/.tianshu/config.json</code>.
        </p>
        {cfg && cfg.admins.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {cfg.admins.map((a) => (
              <li key={a} className="rounded-full border border-border-default bg-bg-raised px-2.5 py-0.5 text-xs text-fg-muted">
                {a}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-xs text-fg-fainter">{t("auth.noSuperAdmins")}</span>
        )}
      </section>
    </PageShell>
  );
}

// ── Tab 2: Providers — OAuth/OIDC. PATCHes only providers. ──
export function AuthProvidersPage() {
  const t = useT();
  const [providers, setProviders] = useState<ProviderDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const c = await api.adminAuth();
      setProviders(c.providers.map(toDraft));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await api.patchAdminAuth({ providers: providers.map(draftToWire) });
      setSaved(true);
      await load();
      window.setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [providers, load]);

  const addProvider = () =>
    setProviders((prev) => [
      ...prev,
      {
        id: "", displayName: "", clientId: "", clientSecret: "", issuer: "",
        authorizeUrl: "", tokenUrl: "", userInfoUrl: "",
        scopes: "openid email profile", claimsSubject: "", claimsEmail: "", claimsName: "",
      },
    ]);
  const patchProvider = (i: number, patch: Partial<ProviderDraft>) =>
    setProviders((prev) => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  const removeProvider = (i: number) =>
    setProviders((prev) => prev.filter((_, idx) => idx !== i));

  if (loading) return <div className="p-6 text-sm text-fg-faint">{t("common.loading")}</div>;

  return (
    <PageShell
      title={t("auth.providers.title")}
      onReload={() => void load()}
      onSave={() => void save()}
      saving={saving}
      error={error}
      saved={saved}
    >
      <section className="rounded-xl border border-border-subtle bg-bg-elevated p-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <div className="text-sm font-medium text-fg-default">{t("auth.providers.sectionTitle")}</div>
            <div className="text-xs text-fg-faint">
              {t("auth.providers.sectionHelp")}
            </div>
          </div>
          <button
            type="button"
            onClick={addProvider}
            className="flex items-center gap-1.5 rounded-lg border border-border-default px-3 py-1.5 text-sm text-fg-muted hover:text-fg-default"
          >
            <Plus size={14} /> {t("common.add")}
          </button>
        </div>

        {providers.length === 0 && (
          <div className="rounded-md border border-border-subtle bg-bg-raised/40 px-3 py-3 text-center text-sm text-fg-faint">
            {t("auth.providers.empty")}
          </div>
        )}

        <div className="flex flex-col gap-3">
          {providers.map((p, i) => (
            <div key={i} className="rounded-lg border border-border-subtle bg-bg-base p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-mono text-fg-muted">{p.id || t("auth.providers.newProvider")}</span>
                <button
                  type="button"
                  onClick={() => removeProvider(i)}
                  className="text-fg-fainter hover:text-danger"
                  title={t("common.remove")}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label={t("auth.provider.id")} value={p.id} onChange={(v) => patchProvider(i, { id: v })} placeholder="my-sso" />
                <Field label={t("auth.provider.displayName")} value={p.displayName} onChange={(v) => patchProvider(i, { displayName: v })} placeholder="Company SSO" />
                <Field label={t("auth.provider.clientId")} value={p.clientId} onChange={(v) => patchProvider(i, { clientId: v })} placeholder="${OIDC_CLIENT_ID}" />
                <Field label={t("auth.provider.clientSecret")} type="password" value={p.clientSecret} onChange={(v) => patchProvider(i, { clientSecret: v })} placeholder="${OIDC_CLIENT_SECRET}" />
                <Field label={t("auth.provider.issuer")} value={p.issuer} onChange={(v) => patchProvider(i, { issuer: v })} placeholder="https://sso.example.com/realms/main" />
                <Field label={t("auth.provider.scopes")} value={p.scopes} onChange={(v) => patchProvider(i, { scopes: v })} placeholder="openid email profile" />
                <Field label={t("auth.provider.authorizeUrl")} value={p.authorizeUrl} onChange={(v) => patchProvider(i, { authorizeUrl: v })} placeholder="https://github.com/login/oauth/authorize" />
                <Field label={t("auth.provider.tokenUrl")} value={p.tokenUrl} onChange={(v) => patchProvider(i, { tokenUrl: v })} placeholder="https://github.com/login/oauth/access_token" />
                <Field label={t("auth.provider.userInfoUrl")} value={p.userInfoUrl} onChange={(v) => patchProvider(i, { userInfoUrl: v })} placeholder="https://api.github.com/user" />
                <Field label={t("auth.provider.claimSubject")} value={p.claimsSubject} onChange={(v) => patchProvider(i, { claimsSubject: v })} placeholder="sub" />
                <Field label={t("auth.provider.claimEmail")} value={p.claimsEmail} onChange={(v) => patchProvider(i, { claimsEmail: v })} placeholder="email" />
                <Field label={t("auth.provider.claimName")} value={p.claimsName} onChange={(v) => patchProvider(i, { claimsName: v })} placeholder="name" />
              </div>
            </div>
          ))}
        </div>
      </section>
    </PageShell>
  );
}

// ── Tab 3: Users — local accounts + per-tenant roles. ──
export function AuthUsersPage() {
  return <LocalUsersSection />;
}

// ── Platform users — super-admin only. ──
//
// Distinct from the tenant-scoped page below: this one lists every
// account on the install and manages its membership set. Deleting here
// removes the account everywhere; the tenant page can only take someone
// out of the tenant you are currently in.
export function AuthPlatformUsersPage() {
  const t = useT();
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .adminAuth()
      .then((c) => {
        if (!cancelled) setAllowed(c.viewerIsSuperAdmin);
      })
      .catch(() => {
        if (!cancelled) setAllowed(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (allowed === null) return <div className="p-6 text-sm text-fg-faint">{t("common.loading")}</div>;
  return (
    // wide: this page hosts the conversation viewer, which needs the pane.
    <PageShell title={t("auth.platformUsers.title")} wide>
      {allowed ? (
        <PlatformUsersSection />
      ) : (
        <div className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-3 text-sm text-amber-200">
          {t("auth.platformUsers.restricted")}
        </div>
      )}
    </PageShell>
  );
}

function PlatformUsersSection() {
  const t = useT();
  const [users, setUsers] = useState<import("../../lib/api").AdminPlatformUser[]>([]);
  const [tenants, setTenants] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [assignFor, setAssignFor] = useState<import("../../lib/api").AdminPlatformUser | null>(null);
  /** Read-only conversation viewer: which user, in which tenant. */
  const [viewing, setViewing] = useState<{
    userId: string;
    tenantId: string;
    sessionId: string;
  } | null>(null);
  const [transcriptSearch, setTranscriptSearch] = useState(false);

  const openSession = async (userId: string, tenantId: string) => {
    setErr(null);
    try {
      const res = await fetch(
        `/api/admin/usage/user/${encodeURIComponent(userId)}/session?tenantId=${encodeURIComponent(tenantId)}`,
        { credentials: "include" },
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setErr(
          d.error === "no active session for user"
            ? t("usage.noSession")
            : d.error || `HTTP ${res.status}`,
        );
        return;
      }
      const d = (await res.json()) as { sessionId: string };
      setViewing({ userId, tenantId, sessionId: d.sessionId });
      setTranscriptSearch(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await api.adminPlatformUsers();
      setUsers(r.users);
      setTenants(r.tenants);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const removeUser = async (u: import("../../lib/api").AdminPlatformUser) => {
    if (!window.confirm(t("auth.platformUsers.confirmDelete", { name: u.username }))) return;
    setBusy(true);
    setErr(null);
    try {
      await api.adminPlatformDeleteUser(u.id);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // The conversation viewer replaces the list rather than opening a modal: an
  // admin reads a whole transcript, and a dialog that size fights the markdown,
  // the tool chips and the image lightbox.
  if (viewing) {
    // Layout mirrors ChatArea: a full-height flex column whose header is a
    // fixed bar and whose message area is a relative flex-1 wrapper with a
    // scrolling child. `<main className="flex h-full min-w-0 flex-1 flex-col">`
    // is the reference — the height comes from that chain, not from a calc().
    // The page owns the viewport; only the transcript scrolls. AdminShell's
    // <main> is overflow-y-auto, so anything taller than the pane scrolls the
    // whole page — header included — and the transcript gets a second
    // scrollbar. Pinning this page to the viewport and forbidding its own
    // overflow leaves exactly one scroll container.
    return (
      <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border-default/40 px-4">
          <button
            type="button"
            onClick={() => {
              setViewing(null);
              setTranscriptSearch(false);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-default px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
          >
            <ArrowLeft size={12} /> {t("usage.backToMessages")}
          </button>
          <span className="shrink-0 text-sm font-medium text-fg-default">{t("usage.sessionTitle")}</span>
          <span className="truncate font-mono text-xs text-fg-faint">{viewing.userId}</span>
          <span className="shrink-0 rounded bg-bg-raised px-1.5 py-0.5 text-xs text-fg-faint">
            {viewing.tenantId}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <span className="rounded bg-amber-950/40 px-2 py-0.5 text-[11px] text-amber-300">
              {t("usage.readOnly")}
            </span>
            <button
              type="button"
              onClick={() => setTranscriptSearch((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                transcriptSearch
                  ? "border-accent/40 bg-accent/15 text-accent"
                  : "border-border-default text-fg-muted hover:bg-bg-hover hover:text-fg-default"
              }`}
              title={t("usage.searchInConversation")}
            >
              <Search size={12} />
              {t("chat.searchHistory")}
            </button>
          </div>
        </header>
        <div className="relative flex-1 min-h-0">
          <ChatTranscript
            sessionId={viewing.sessionId}
            source="admin"
            tenantId={viewing.tenantId}
            workspaceUser={viewing.userId}
            searchOpen={transcriptSearch}
            onSearchOpenChange={setTranscriptSearch}
          />
        </div>
      </main>
    );
  }

  return (
    <section className="mb-6">
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <div className="text-sm font-medium text-fg-default">{t("auth.platformUsers.sectionTitle")}</div>
          <div className="mt-0.5 text-xs text-fg-faint">
            {t("auth.platformUsers.sectionHelp")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3 text-xs text-fg-faint">
          <span>{t("auth.platformUsers.summary", { users: users.length, tenants: tenants.length })}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1 rounded-md border border-border-default px-2 py-1 text-fg-muted hover:bg-bg-hover hover:text-fg-default"
          >
            <RefreshCw size={11} /> {t("common.reload")}
          </button>
        </div>
      </div>

      {err && (
        <div className="mb-3 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-sm text-danger">
          {err}
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border-subtle bg-bg-elevated">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-border-subtle bg-bg-raised/40 text-xs uppercase tracking-wide text-fg-faint">
              <th className="px-4 py-2 font-medium">{t("auth.platformUsers.colUser")}</th>
              <th className="px-4 py-2 font-medium">{t("auth.platformUsers.colType")}</th>
              <th className="px-4 py-2 font-medium">{t("auth.platformUsers.colTenants")}</th>
              <th className="px-4 py-2 text-right font-medium">{t("auth.platformUsers.colActions")}</th>
            </tr>
          </thead>
          <tbody>
            {users.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-fg-fainter">
                  {t("auth.platformUsers.empty")}
                </td>
              </tr>
            ) : (
              users.map((u, idx) => (
                <tr
                  key={u.id}
                  className={
                    "border-b border-border-subtle last:border-b-0 hover:bg-bg-hover/40 " +
                    (idx % 2 === 1 ? "bg-bg-surface/40" : "")
                  }
                >
                  <td className="px-4 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <UserCog size={14} className="shrink-0 text-fg-fainter" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-fg-default">{u.username}</div>
                        {u.email && (
                          <div className="truncate text-xs text-fg-faint">{u.email}</div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-2.5">
                    {u.superAdmin ? (
                      <span className="inline-flex items-center gap-1 rounded bg-link/15 px-1.5 py-0.5 text-xs text-link">
                        <ShieldCheck size={11} />
                        {t("auth.platformUsers.superAdmin")}
                      </span>
                    ) : (
                      <span className="rounded bg-bg-raised px-1.5 py-0.5 text-xs text-fg-faint">
                        {t("auth.platformUsers.account")}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    {u.superAdmin && u.tenants.length === 0 ? (
                      /* A super admin reaches every tenant by identity, so
                       * an empty tenant_roles row is the normal state, not
                       * an account that cannot sign in. */
                      <span className="text-xs text-fg-fainter">
                        {t("auth.platformUsers.allAccess")}
                      </span>
                    ) : u.tenants.length === 0 ? (
                      <span className="text-xs text-fg-fainter">{t("auth.platformUsers.noTenants")}</span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1">
                        {u.tenants.map((m) => (
                          <span
                            key={m.tenantId}
                            className="group inline-flex items-center gap-1 rounded border border-border-subtle bg-bg-base px-1.5 py-0.5 text-xs text-fg-muted"
                          >
                            <span className="text-fg-default">{m.tenantId}</span>
                            <span className="text-fg-fainter">
                              {m.role === "admin" ? t("user.role.admin") : t("user.role.member")}
                            </span>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await api.adminPlatformSetMembership(u.id, m.tenantId, false);
                                  await load();
                                } catch (e) {
                                  setErr(e instanceof Error ? e.message : String(e));
                                } finally {
                                  setBusy(false);
                                }
                              }}
                              className="ml-0.5 rounded text-fg-fainter opacity-0 transition-opacity hover:text-danger group-hover:opacity-100 disabled:opacity-50"
                              title={t("auth.platformUsers.removeFromTenant")}
                            >
                              <X size={10} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center justify-end gap-1">
                      {/* Conversation lives per tenant, so this opens the
                          first tenant's session and the label names it.
                          Kept in the actions column, away from the chip's ×. */}
                      {!u.superAdmin && u.tenants.length > 0 && (
                        <div className="mr-1 flex items-center gap-0.5 rounded-md border border-border-default">
                          {u.tenants.map((m) => (
                            <button
                              key={m.tenantId}
                              type="button"
                              onClick={() => void openSession(u.id, m.tenantId)}
                              className="inline-flex items-center gap-1 px-1.5 py-1 text-[11px] text-fg-muted transition-colors hover:bg-bg-hover hover:text-fg-default"
                              title={`${t("usage.viewSession")} · ${m.tenantId}`}
                            >
                              <MessageSquare size={10} />
                              <span className="max-w-[7rem] truncate">{m.tenantId}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {/* A super admin reaches every tenant by identity
                          (tenantsForUser short-circuits), so assigning one
                          to a tenant would write a row that changes
                          nothing. Show the reason instead of a dead
                          control. */}
                      {u.superAdmin ? (
                        <span className="px-1.5 text-xs text-fg-fainter">
                          {t("auth.platformUsers.allAccess")}
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => setAssignFor(u)}
                            className="inline-flex items-center gap-1 rounded-md border border-border-default px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
                          >
                            <Plus size={11} /> {t("auth.platformUsers.assign")}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void removeUser(u)}
                            className="rounded-md p-1.5 text-fg-faint hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                            title={t("auth.platformUsers.delete")}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {assignFor && (
        <AssignTenantModal
          user={assignFor}
          tenants={tenants}
          onClose={() => setAssignFor(null)}
          onDone={() => {
            setAssignFor(null);
            void load();
          }}
        />
      )}
    </section>
  );
}

function AssignTenantModal({
  user,
  tenants,
  onClose,
  onDone,
}: {
  user: import("../../lib/api").AdminPlatformUser;
  tenants: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [role, setRole] = useState<"admin" | "member">("member");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const already = new Set(user.tenants.map((m) => m.tenantId));
  const available = tenants.filter((id) => !already.has(id));

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const submit = async () => {
    if (picked.size === 0) return;
    setBusy(true);
    setErr(null);
    const failed: string[] = [];
    for (const tenantId of picked) {
      try {
        await api.adminPlatformSetMembership(user.id, tenantId, true, role);
      } catch (e) {
        failed.push(`${tenantId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setBusy(false);
    if (failed.length > 0) {
      setErr(failed.join(" · "));
      return;
    }
    onDone();
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t("auth.platformUsers.assignTitle", { name: user.username })}
      size="sm"
      allowMaximize={false}
    >
      <div className="flex flex-col gap-3 p-1">
        {err && (
          <div className="rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-1.5 text-xs text-danger">
            {err}
          </div>
        )}
        {available.length === 0 ? (
          <p className="text-xs text-fg-faint">{t("auth.platformUsers.allTenants")}</p>
        ) : (
          <div className="max-h-[40vh] overflow-y-auto rounded-md border border-border-subtle">
            {available.map((id) => (
              <label
                key={id}
                className="flex cursor-pointer items-center gap-2 border-b border-border-subtle px-3 py-2 last:border-b-0 hover:bg-bg-hover"
              >
                <input
                  type="checkbox"
                  checked={picked.has(id)}
                  onChange={() => toggle(id)}
                  className="rounded border-border-default bg-bg-base"
                />
                <span className="text-sm text-fg-default">{id}</span>
              </label>
            ))}
          </div>
        )}
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          {t("auth.users.roleLabel")}
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as "admin" | "member")}
            className="rounded-md border border-border-default bg-bg-base px-2 py-1 text-xs text-fg-default"
          >
            <option value="member">{t("user.role.member")}</option>
            <option value="admin">{t("user.role.admin")}</option>
          </select>
        </label>
        <div className="mt-1 flex justify-end gap-2">
          <ModalBtn kind="ghost" onClick={onClose}>{t("common.cancel")}</ModalBtn>
          <ModalBtn kind="primary" disabled={picked.size === 0 || busy} onClick={() => void submit()}>
            {busy ? t("common.saving") : t("auth.users.addExistingConfirm", { n: picked.size })}
          </ModalBtn>
        </div>
      </div>
    </Modal>
  );
}

// ── Tab 4: Tenants — super-admin only. ──
export function AuthTenantsPage() {
  const t = useT();
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .adminAuth()
      .then((c) => {
        if (!cancelled) setAllowed(c.viewerIsSuperAdmin);
      })
      .catch(() => {
        if (!cancelled) setAllowed(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (allowed === null) return <div className="p-6 text-sm text-fg-faint">{t("common.loading")}</div>;
  return (
    <PageShell title={t("auth.tenants.title")}>
      {allowed ? (
        <TenantsSection />
      ) : (
        <div className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-3 text-sm text-amber-200">
          {t("auth.tenants.restricted")}
        </div>
      )}
    </PageShell>
  );
}

function TenantsSection() {
  const t = useT();
  const [tenants, setTenants] = useState<import("../../lib/api").AdminTenant[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newId, setNewId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const r = await api.adminTenants();
      setTenants(r.detail);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.adminCreateTenant(newId.trim());
      setNewId("");
      setCreating(false);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const toggle = async (id: string, disabled: boolean) => {
    setErr(null);
    try {
      await api.adminSetTenantDisabled(id, disabled);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="mb-6 rounded-xl border border-border-subtle bg-bg-elevated p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <div className="text-sm font-medium text-fg-default">{t("auth.tenants.sectionTitle")}</div>
          <div className="text-xs text-fg-faint">
            {t("auth.tenants.sectionHelp")}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="flex shrink-0 items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-brand-500"
        >
          <Plus size={15} /> {t("auth.tenants.create")}
        </button>
      </div>

      {err && (
        <div className="mb-2 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-1.5 text-xs text-danger">
          {err}
        </div>
      )}

      {tenants.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border-subtle px-3 py-6 text-center text-sm text-fg-fainter">
          {t("auth.tenants.empty")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {tenants.map((tn) => (
            <div
              key={tn.id}
              className="rounded-lg border border-border-subtle bg-bg-base p-3"
            >
              <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="font-mono text-sm text-fg-default">{tn.id}</span>
                {tn.disabled && (
                  <span className="rounded-full border border-amber-700/40 bg-amber-950/30 px-2 py-0.5 text-xs text-amber-200">
                    {t("auth.tenants.disabledBadge")}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void toggle(tn.id, !tn.disabled)}
                  className={
                    "rounded-md border px-2.5 py-1 text-xs " +
                    (tn.disabled
                      ? "border-border-default text-fg-muted hover:bg-bg-raised hover:text-fg-default"
                      : "border-border-default text-fg-muted hover:border-amber-700/60 hover:text-amber-200")
                  }
                >
                  {tn.disabled ? t("common.enable") : t("common.disable")}
                </button>
              </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {creating && (
        <Modal isOpen onClose={() => setCreating(false)} title={t("auth.tenants.createTitle")} size="sm" allowMaximize={false}>
          <div className="flex flex-col gap-3 p-1">
            <p className="text-xs text-fg-faint">
              {t("auth.tenants.createHelp")}
            </p>
            <Field label={t("auth.tenants.idLabel")} value={newId} onChange={setNewId} placeholder="acme" />
            <div className="mt-1 flex justify-end gap-2">
              <ModalBtn kind="ghost" onClick={() => setCreating(false)}>{t("common.cancel")}</ModalBtn>
              <ModalBtn kind="primary" disabled={newId.trim().length < 2 || busy} onClick={() => void create()}>
                {busy ? t("common.creating") : t("common.create")}
              </ModalBtn>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

function LocalUsersSection() {
  const t = useT();
  const me = useChatStore((s) => s.me);
  const [users, setUsers] = useState<AdminLocalUser[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [pwUser, setPwUser] = useState<AdminLocalUser | null>(null);
  // Personal-account provisioning lives on the platform Users page; this
  // page only manages membership in the tenant you are signed into.

  const load = useCallback(async () => {
    setErr(null);
    try {
      const u = await api.adminUsers();
      setUsers(u.users);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const del = async (u: AdminLocalUser) => {
    if (!window.confirm(t("auth.users.confirmDelete", { name: u.username }))) return;
    await api.adminDeleteUser(u.id);
    await load();
  };

  const toggleRole = async (u: AdminLocalUser) => {
    const newRole = u.role === "admin" ? "member" : "admin";
    await api.adminSetRole(u.id, newRole);
    await load();
  };


  return (
    <div className="mx-auto max-w-5xl p-6">
      {/* Header — matches ModelsPage / AsrModelsPage */}
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-fg-default">
            <UserCog size={18} className="text-link" />
            {t("auth.users.title")}
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-fg-faint">
            {t("auth.users.sectionHelp")}{" "}
            <span className="text-fg-muted">{users.length} {t("auth.users.count")}</span>
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="flex items-center gap-1.5 rounded-md bg-link px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            <UserPlus size={13} /> {t("auth.users.add")}
          </button>
        </div>
      </div>

      {err && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-sm text-danger">
          {err}
        </div>
      )}

      {users.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-subtle px-4 py-6 text-center text-sm text-fg-fainter">
          {t("auth.users.empty")}
        </div>
      ) : (
        <div className="space-y-2">
          {users.map((u) => (
            <div key={u.id} className="flex items-center gap-4 rounded-md border border-border-subtle bg-bg-surface px-4 py-3">
              {/* Left: user info + role badge */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-fg-default">{u.username}</span>
                  {u.email && <span className="text-xs text-fg-faint">{u.email}</span>}
                  {u.superAdmin ? (
                    <span className="text-xs rounded bg-link/20 px-1.5 py-0.5 text-link">
                      {t("auth.users.superAdminBadge")}
                    </span>
                  ) : (
                    <span className={`text-xs rounded px-1.5 py-0.5 ${
                      u.role === "admin"
                        ? "bg-link/20 text-link"
                        : "bg-bg-raised text-fg-faint"
                    }`}>
                      {u.role === "admin" ? t("user.role.admin") : t("user.role.member")}
                    </span>
                  )}
                </div>
              </div>
              {/* Right: actions */}
              <div className="flex items-center gap-1.5 shrink-0">
                {/* Toggle role — disabled for self and super-admins */}
                {!u.superAdmin && u.id !== me?.userId && (
                  <button
                    type="button"
                    onClick={() => void toggleRole(u)}
                    className="rounded-md px-2.5 py-1 text-xs text-fg-muted hover:text-fg-default hover:bg-bg-hover border border-border-default transition-colors"
                  >
                    {u.role === "admin" ? t("auth.users.demote") : t("auth.users.promote")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPwUser(u)}
                  className="rounded-md p-1.5 text-fg-faint hover:text-fg-default hover:bg-bg-hover transition-colors"
                  title={t("auth.users.password")}
                >
                  <KeyRound size={14} />
                </button>
                {u.id !== me?.userId && (
                  <button
                    type="button"
                    onClick={() => void del(u)}
                    className="rounded-md p-1.5 text-fg-faint hover:text-danger hover:bg-danger/10 transition-colors"
                    title={t("common.delete")}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create-user modal */}
      {creating && (
        <CreateUserModal
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            void load();
          }}
        />
      )}
      {/* Reset-password modal */}
      {pwUser && (
        <SetPasswordModal
          user={pwUser}
          onClose={() => setPwUser(null)}
          onDone={() => setPwUser(null)}
        />
      )}

    </div>
  );
}

function CreateUserModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const t = useT();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = username.trim().length >= 2 && password.length >= 6;

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.adminCreateUser(username.trim(), password, email.trim() || undefined);
      onCreated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={t("auth.users.addTitle")} size="sm" allowMaximize={false}>
      <div className="flex flex-col gap-3 p-1">
        {err && <div className="rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-1.5 text-xs text-danger">{err}</div>}
        <Field label={t("auth.users.usernameLabel")} value={username} onChange={setUsername} placeholder="alice" />
        <Field label={t("auth.users.passwordLabel")} type="password" value={password} onChange={setPassword} placeholder="••••••" />
        <Field label={t("auth.users.emailLabel")} value={email} onChange={setEmail} placeholder="a@b.com" />
        <div className="mt-1 flex justify-end gap-2">
          <ModalBtn kind="ghost" onClick={onClose}>{t("common.cancel")}</ModalBtn>
          <ModalBtn kind="primary" disabled={!valid || busy} onClick={() => void submit()}>
            {busy ? t("common.creating") : t("common.create")}
          </ModalBtn>
        </div>
      </div>
    </Modal>
  );
}

function SetPasswordModal({
  user,
  onClose,
  onDone,
}: {
  user: AdminLocalUser;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.adminSetPassword(user.id, password);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={t("auth.users.setPasswordTitle", { name: user.username })} size="sm" allowMaximize={false}>
      <div className="flex flex-col gap-3 p-1">
        {err && <div className="rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-1.5 text-xs text-danger">{err}</div>}
        <Field label={t("auth.users.newPasswordLabel")} type="password" value={password} onChange={setPassword} placeholder="••••••" />
        <div className="mt-1 flex justify-end gap-2">
          <ModalBtn kind="ghost" onClick={onClose}>{t("common.cancel")}</ModalBtn>
          <ModalBtn kind="primary" disabled={password.length < 6 || busy} onClick={() => void submit()}>
            {busy ? t("common.saving") : t("auth.users.setPassword")}
          </ModalBtn>
        </div>
      </div>
    </Modal>
  );
}

function AssignRoleModal({
  user,
  onClose,
  onDone,
}: {
  user: AdminLocalUser;
  tenants?: string[]; // kept for compat, ignored
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [role, setRole] = useState<"admin" | "member">(user.role);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.adminSetRole(user.id, role);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={t("auth.users.rolesTitle", { name: user.username })} size="sm" allowMaximize={false}>
      <div className="flex flex-col gap-3 p-1">
        {err && <div className="rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-1.5 text-xs text-danger">{err}</div>}
        <label className="text-sm">
          <span className="mb-1 block text-xs text-fg-faint">{t("auth.users.roleInTenantLabel")}</span>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as "admin" | "member")}
            className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-[13px] text-fg-default"
          >
            <option value="member">{t("user.role.member")}</option>
            <option value="admin">{t("user.role.admin")}</option>
          </select>
        </label>
        <div className="mt-1 flex justify-end gap-2">
          <ModalBtn kind="ghost" onClick={onClose}>{t("common.close")}</ModalBtn>
          <ModalBtn kind="primary" disabled={busy} onClick={() => void submit()}>
            {busy ? t("common.saving") : t("auth.users.setRole")}
          </ModalBtn>
        </div>
      </div>
    </Modal>
  );
}

function ModalBtn({
  kind,
  disabled,
  onClick,
  children,
}: {
  kind: "primary" | "ghost";
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const base = "rounded-lg px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  const cls =
    kind === "primary"
      ? `${base} bg-brand-600 text-white hover:bg-brand-500`
      : `${base} border border-border-default text-fg-muted hover:text-fg-default`;
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cls}>
      {children}
    </button>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <label className="text-sm">
      <span className="mb-1 block text-xs text-fg-faint">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-[13px] text-fg-default"
      />
    </label>
  );
}
