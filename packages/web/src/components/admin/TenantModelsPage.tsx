// Tenant model configuration — a Tenant-section admin page.
//
// The platform Models page (Settings → Models) owns the server-wide
// provider catalog. This page owns the per-tenant override, and lives
// in the Tenant section so a tenant admin can manage their own models
// without super-admin rights:
//
//   GET/PUT /api/admin/tenants/:id/models  (tenant admin for :id, or super-admin)
//
// Two modes, and the distinction is the point:
//
//   inherit — the tenant sets no `models` block. Platform edits flow
//             through automatically. Default, and what most tenants
//             should use.
//   custom  — the tenant owns its catalog outright. Platform edits no
//             longer reach it, so switching back is explicit and
//             destructive (the tenant's block is deleted).
//
// Custom mode exposes the same ProviderCard editor as the platform
// page (shared module, not a copy): a tenant may point at its own
// gateway with its own key, which is the whole reason to go custom.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  RefreshCw,
  Save,
  Server,
} from "lucide-react";
import {
  Field,
  ProviderList,
  newProviderRow,
  nextProviderKey,
  toEditable,
  toWireProviders,
  validateProviders,
  type EditableProvider,
  type ProviderRow,
} from "./ProviderEditor";
import { useT } from "../../hooks/useT";
import { useChatStore } from "../../stores/chat-store";

interface TenantModelsResponse {
  tenantId: string;
  inherited: boolean;
  /** Merged view: platform providers plus this tenant's additions and
   *  overrides. Used for the model dropdowns and for showing what a
   *  provider currently resolves to. */
  providers: Record<string, ProviderRow>;
  /** Ids the platform owns. A tenant may DISABLE these, never delete. */
  platformProviderIds?: string[];
  /** This tenant's own entries only — what actually lives in its
   *  config.json. The editor starts from this, not the merged view,
   *  so untouched platform providers are never copied in. */
  tenantOverrides?: Record<string, ProviderRow>;
  defaultModelId: string | null;
  imageGenModelId: string | null;
  decisionModelId: string | null;
  compactionModelId: string | null;
  outputLanguage: "auto" | "en" | "zh" | "de" | "ja" | "ko";
  serverDefaults?: {
    defaultModelId: string | null;
    imageGenModelId: string | null;
    decisionModelId: string | null;
  };
}

/** Flatten the catalog into `<provider>/<model>` options, keeping the
 *  provider id visible so two providers with the same model id stay
 *  distinguishable. */
function modelOptions(
  providers: Record<string, ProviderRow>,
  filter?: (p: ProviderRow, mode: string) => boolean,
): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  for (const [pid, p] of Object.entries(providers)) {
    for (const m of p.models ?? []) {
      const mode = m.mode ?? "";
      if (filter && !filter(p, mode)) continue;
      out.push({
        value: `${pid}/${m.id}`,
        label: `${m.name || m.id} — ${pid}`,
      });
    }
  }
  return out;
}

export default function TenantModelsPage() {
  const t = useT();

  // Always the tenant the viewer is currently signed into. There is no
  // picker: this page edits "my tenant", which keeps the scope obvious
  // and means a tenant admin never needs to reason about other ids.
  const tenantId = useChatStore((s) => s.me?.tenantId ?? "");

  const [data, setData] = useState<TenantModelsResponse | null>(null);
  const [inherited, setInherited] = useState(true);
  const [editable, setEditable] = useState<EditableProvider[]>([]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [defaultModelId, setDefaultModelId] = useState("");
  const [imageGenModelId, setImageGenModelId] = useState("");
  const [decisionModelId, setDecisionModelId] = useState("");
  const [compactionModelId, setCompactionModelId] = useState("");
  const [outputLanguage, setOutputLanguage] = useState<
    "auto" | "en" | "zh" | "de" | "ja" | "ko"
  >("auto");

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── model config ───────────────────────────────────────────────
  const apply = useCallback((j: TenantModelsResponse) => {
    setData(j);
    setInherited(j.inherited);
    // Start the editor from the tenant's OWN entries. Seeding it with
    // the merged view would copy every inherited platform provider into
    // this tenant's config on the first save, freezing them at today's
    // values and breaking future platform updates.
    setEditable(
      Object.entries(j.tenantOverrides ?? {}).map(([id, p]) =>
        toEditable(id, p),
      ),
    );
    setDefaultModelId(j.defaultModelId ?? "");
    setImageGenModelId(j.imageGenModelId ?? "");
    setDecisionModelId(j.decisionModelId ?? "");
    setCompactionModelId(j.compactionModelId ?? "");
    setOutputLanguage(j.outputLanguage ?? "auto");
    setDirty(false);
  }, []);

  const load = useCallback(async () => {
    if (!tenantId) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const r = await fetch(
        `/api/admin/tenants/${encodeURIComponent(tenantId)}/models`,
        { credentials: "include" },
      );
      if (!r.ok) {
        const body = (await r.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message || `HTTP ${r.status}`);
      }
      apply((await r.json()) as TenantModelsResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [tenantId, apply]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);

  const serverDefaults = data?.serverDefaults;
  const platformProviderIds = data?.platformProviderIds ?? [];
  const disabledIds = new Set(
    editable.filter((p) => p.disabled).map((p) => p.id),
  );
  // Cards for providers this tenant actually owns. A row that exists
  // only to say "disabled" is rendered in the inherited list above, not
  // as a full editor card.
  // Only the tenant's own providers get an editable card. Rows that
  // exist purely to say "disabled" AND any residual platform id (from a
  // config written by an earlier revision) are excluded — a platform
  // provider is never editable here.
  const ownProviders = editable.filter(
    (p) => !p.disabled && !platformProviderIds.includes(p.id),
  );

  const touch = () => {
    setDirty(true);
    setNotice(null);
  };

  const mutate = useCallback(
    (fn: (draft: EditableProvider[]) => EditableProvider[]) => {
      setEditable((cur) => fn(cur));
      touch();
    },
    [],
  );

  const save = useCallback(async () => {
    if (!tenantId) return;
    if (!inherited) {
      const invalid = validateProviders(editable, t);
      if (invalid) {
        setError(invalid.message);
        return;
      }
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = {
        inherited,
        outputLanguage,
      };
      if (!inherited) {
        // One wire map covering both kinds of tenant entry: full
        // definitions for owned providers, and bare `{disabled: true}`
        // markers for platform providers switched off here.
        body.providers = {
          ...toWireProviders(ownProviders),
          ...Object.fromEntries(
            [...disabledIds].map((id) => [id, { disabled: true }]),
          ),
        };
        body.defaultModelId = defaultModelId.trim();
        body.imageGenModelId = imageGenModelId.trim();
        body.decisionModelId = decisionModelId.trim();
        body.compactionModelId = compactionModelId.trim();
      }
      const r = await fetch(
        `/api/admin/tenants/${encodeURIComponent(tenantId)}/models`,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!r.ok) {
        const j = (await r.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        throw new Error(j.message || j.error || `HTTP ${r.status}`);
      }
      apply((await r.json()) as TenantModelsResponse);
      setNotice(
        inherited
          ? "已恢复继承平台配置。"
          : "已保存：该租户使用自己的模型配置。",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [
    tenantId,
    inherited,
    editable,
    ownProviders,
    disabledIds,
    defaultModelId,
    imageGenModelId,
    decisionModelId,
    compactionModelId,
    outputLanguage,
    apply,
    t,
  ]);

  const providers = data?.providers ?? {};
  const allOptions = useMemo(() => modelOptions(providers), [providers]);
  const imageOptions = useMemo(
    () => modelOptions(providers, (_p, mode) => mode === "image-gen"),
    [providers],
  );
  const decisionOptions = useMemo(
    () =>
      modelOptions(
        providers,
        (p, mode) => mode === "decision" || p.api === "systemone",
      ),
    [providers],
  );

  return (
    <div className="mx-auto max-w-4xl p-6">
      {/* Header */}
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-fg-default">
            <span className="text-link">⬡</span>
            {t("tenantModels.title")}
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-fg-faint">
            {t("tenantModels.subtitle")}
          </p>
          {data && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
              <span className="rounded-full border border-fg-fainter/30 bg-bg-raised px-2 py-0.5 font-medium text-fg-muted">
                {t("tenantModels.scope.tenant")}
              </span>
              <span
                className={
                  "rounded-full border px-2 py-0.5 font-medium " +
                  (inherited
                    ? "border-fg-fainter/30 bg-bg-raised text-fg-muted"
                    : "border-amber-700/50 bg-amber-950/30 text-amber-200")
                }
              >
                {inherited
                  ? t("tenantModels.mode.inheritBadge")
                  : t("tenantModels.mode.customBadge")}
              </span>
              <span className="text-fg-fainter">
                {t("tenantModels.hint.platform")}
              </span>
            </div>
          )}
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading || saving || !tenantId}
            className="flex items-center gap-1.5 rounded-md border border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default disabled:opacity-50"
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
            {t("common.reload")}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || loading || !dirty || !tenantId}
            className="flex items-center gap-1.5 rounded-md bg-link px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            <Save size={13} />
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-rose-700/50 bg-rose-950/40 px-3 py-2 text-sm text-danger">
          <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
      {notice && (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-emerald-700/40 bg-emerald-950/30 px-3 py-2 text-sm text-emerald-200">
          <CheckCircle2 size={15} className="flex-shrink-0" />
          {notice}
        </div>
      )}

      {/* Mode switch */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("tenantModels.source")}
        </label>
        <div className="flex flex-col gap-2">
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              checked={inherited}
              onChange={() => {
                setInherited(true);
                touch();
              }}
              className="mt-0.5"
            />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm text-fg-default">
                <Server size={13} className="text-fg-fainter" />
                {t("tenantModels.mode.inherit")}
              </span>
              <span className="block text-xs text-fg-fainter">
                {t("tenantModels.mode.inheritHelp")}
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              checked={!inherited}
              onChange={() => {
                setInherited(false);
                touch();
              }}
              className="mt-0.5"
            />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm text-fg-default">
                <Copy size={13} className="text-fg-fainter" />
                {t("tenantModels.mode.custom")}
              </span>
              <span className="block text-xs text-fg-fainter">
                {t("tenantModels.mode.customHelp")}
              </span>
            </span>
          </label>
        </div>

        {!inherited && (
          <div className="mt-3 flex items-start gap-2 rounded border border-amber-700/40 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
            <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
            <span>{t("tenantModels.mode.customWarning")}</span>
          </div>
        )}
      </div>

      {loading && !data && (
        <div className="rounded-md border border-dashed border-border-subtle px-4 py-10 text-center text-sm text-fg-faint">
          {t("common.loading")}
        </div>
      )}

      {data && (
        <>
          {/* Model selections */}
          <div className={inherited ? "pointer-events-none opacity-50" : ""}>
            <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t("models.defaultModel")}
              </label>
              <select
                value={defaultModelId}
                onChange={(e) => {
                  setDefaultModelId(e.target.value);
                  touch();
                }}
                disabled={inherited}
                className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none disabled:cursor-not-allowed"
              >
                <option value="">
                  {inherited && serverDefaults?.defaultModelId
                    ? t("tenantModels.inheritFrom", {
                        value: serverDefaults.defaultModelId,
                      })
                    : t("models.none")}
                </option>
                {allOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
                {defaultModelId &&
                  !allOptions.some((o) => o.value === defaultModelId) && (
                    <option value={defaultModelId}>
                      {t("models.notInCatalog", { id: defaultModelId })}
                    </option>
                  )}
              </select>
            </div>

            <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t("models.compactionModel")}
              </label>
              <select
                value={compactionModelId}
                onChange={(e) => {
                  setCompactionModelId(e.target.value);
                  touch();
                }}
                disabled={inherited}
                className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none disabled:cursor-not-allowed"
              >
                <option value="">{t("models.compactionModel.useDefault")}</option>
                {allOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
                {compactionModelId &&
                  !allOptions.some((o) => o.value === compactionModelId) && (
                    <option value={compactionModelId}>
                      {t("models.notInCatalog", { id: compactionModelId })}
                    </option>
                  )}
              </select>
            </div>

            <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t("tenantModels.imageGen")}
              </label>
              <select
                value={imageGenModelId}
                onChange={(e) => {
                  setImageGenModelId(e.target.value);
                  touch();
                }}
                disabled={inherited}
                className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none disabled:cursor-not-allowed"
              >
                <option value="">{t("tenantModels.imageGenOff")}</option>
                {imageOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
              <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t("tenantModels.decision")}
              </label>
              <select
                value={decisionModelId}
                onChange={(e) => {
                  setDecisionModelId(e.target.value);
                  touch();
                }}
                disabled={inherited}
                className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none disabled:cursor-not-allowed"
              >
                <option value="">
                  {inherited && serverDefaults?.decisionModelId
                    ? t("tenantModels.inheritFrom", {
                        value: serverDefaults.decisionModelId,
                      })
                    : t("tenantModels.decisionLocal")}
                </option>
                {decisionOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Provider catalog — custom mode only. Same editor as the
              platform page, so apiKey masking and per-mode model fields
              behave identically on both surfaces. */}
          {!inherited && (
            <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
              <div className="mb-3">
                <div className="text-xs font-semibold uppercase tracking-wide text-fg-muted">
                  {t("tenantModels.catalog")}
                </div>
                <p className="mt-1 text-xs text-fg-fainter">
                  {t("tenantModels.catalogHelp")}
                </p>
              </div>
              {/* Inherited platform providers. A tenant cannot delete
                  these — only switch them off for itself — so they are
                  listed separately from the tenant's own catalog. */}
              {platformProviderIds.length > 0 && (
                <div className="mb-4">
                  <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
                    {t("tenantModels.inheritedProviders")}
                  </div>
                  <div className="space-y-1.5">
                    {platformProviderIds.map((pid) => {
                      // Read-only: a platform provider is used as-is or
                      // switched off. There is deliberately no editor
                      // here — only the disable toggle.
                      const disabled = disabledIds.has(pid);
                      const models =
                        data?.providers?.[pid]?.models?.length ?? 0;
                      return (
                        <div
                          key={pid}
                          className={
                            "flex items-center gap-2 rounded border px-3 py-1.5 text-xs " +
                            (disabled
                              ? "border-border-subtle bg-bg-base/40 text-fg-fainter"
                              : "border-border-subtle bg-bg-base text-fg-muted")
                          }
                        >
                          <span className="font-mono">{pid}</span>
                          <span className="text-fg-fainter">
                            {disabled
                              ? t("tenantModels.providerDisabled")
                              : t("models.modelCount", { n: models })}
                          </span>
                          <div className="flex-1" />
                          <button
                            type="button"
                            onClick={() => {
                              mutate((draft) => {
                                const rest = draft.filter((p) => p.id !== pid);
                                if (disabled) return rest;
                                // The disable marker is the only entry a
                                // tenant may write for a platform id.
                                const row = toEditable(pid, {
                                  disabled: true,
                                } as ProviderRow);
                                return [...rest, row];
                              });
                            }}
                            className="rounded border border-border-default px-2 py-0.5 text-fg-muted hover:bg-bg-hover hover:text-fg-default"
                          >
                            {disabled
                              ? t("tenantModels.enableProvider")
                              : t("tenantModels.disableProvider")}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* The tenant's own catalog: additions and replacements. */}
              <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
                {t("tenantModels.ownProviders")}
              </div>
              <ProviderList
                providers={ownProviders}
                collapsed={collapsed}
                hidePlatformIds={platformProviderIds}
                onToggleCollapse={(key) =>
                  setCollapsed((c) => ({ ...c, [key]: !c[key] }))
                }
                onChange={(key, patch) =>
                  mutate((draft) =>
                    draft.map((x) => (x._key === key ? { ...x, ...patch } : x)),
                  )
                }
                onDelete={(key) =>
                  mutate((draft) => draft.filter((x) => x._key !== key))
                }
                onAdd={() => mutate((draft) => [...draft, newProviderRow()])}
              />
            </div>
          )}
        </>
      )}

      {/* Language is independent of the catalog choice */}
      {data && (
        <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
            {t("models.outputLanguage")}
          </label>
          <select
            value={outputLanguage}
            onChange={(e) => {
              setOutputLanguage(
                e.target.value as "auto" | "en" | "zh" | "de" | "ja" | "ko",
              );
              touch();
            }}
            className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
          >
            <option value="auto">{t("models.lang.auto")}</option>
            <option value="en">English</option>
            <option value="zh">中文</option>
            <option value="de">Deutsch</option>
            <option value="ja">日本語</option>
            <option value="ko">한국어</option>
          </select>
          <p className="mt-1 text-xs text-fg-fainter">
            {t("tenantModels.langHelp")}
          </p>
        </div>
      )}
    </div>
  );
}

export { nextProviderKey };