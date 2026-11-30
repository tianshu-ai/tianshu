// Models / provider catalog admin page (host-shipped, not a plugin
// contribution). Displays and maintains the provider catalog that
// lives in the GLOBAL config (~/.tianshu/config.json → models.providers)
// — the same shape you'd hand-edit in that file.
//
// Behaviour:
//   - GET  /api/admin/models/providers  → load (apiKeys masked).
//   - PUT  /api/admin/models/providers  → save the whole catalog.
//   - Config is re-read from disk per request, so an external edit to
//     config.json shows up on the next load (hit "Reload"), and a save
//     here is picked up by the next model resolution — no restart.
//
// Secrets: the real apiKey never reaches the browser. The server sends
// a mask sentinel for providers that have a key; leaving the field on
// the sentinel keeps the stored key, typing a new value replaces it,
// clearing it removes it.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  KeyRound,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";
import { useT } from "../../hooks/useT";

import {
  API_OPTIONS,
  API_KEY_MASK,
  Field,
  ProviderList,
  newProviderRow,
  nextProviderKey,
  toEditable,
  toWireProviders,
  validateProviders,
  type EditableProvider,
  type ModelRow,
  type ProviderRow,
} from "./ProviderEditor";

interface ApiResponse {
  providers: Record<string, ProviderRow>;
  defaultModelId: string | null;
  defaultModel: string | null;
  imageGenModelId: string | null;
  decisionModelId: string | null;
  compactionModelId: string | null;
  outputLanguage: "auto" | "en" | "zh" | "de" | "ja" | "ko";
}

// Local editable shape: providers as an ordered array (so we can add /
// remove / keep insertion order in the UI) with a stable client key.
export default function ModelsPage() {
  const t = useT();
  const [providers, setProviders] = useState<EditableProvider[] | null>(null);
  const [defaultModelId, setDefaultModelId] = useState<string>("");
  const [imageGenModelId, setImageGenModelId] = useState<string>("");
  const [decisionModelId, setDecisionModelId] = useState<string>("");
  const [compactionModelId, setCompactionModelId] = useState<string>("");
  const [outputLanguage, setOutputLanguage] = useState<"auto" | "en" | "zh" | "de" | "ja" | "ko">("auto");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const r = await fetch("/api/admin/models/providers", {
        credentials: "include",
      });
      if (!r.ok) {
        const text = await r.text().catch(() => "");
        throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
      }
      const j = (await r.json()) as ApiResponse;
      const list: EditableProvider[] = Object.entries(j.providers ?? {}).map(
        ([id, p]) => toEditable(id, p),
      );
      setProviders(list);
      setDefaultModelId(j.defaultModelId ?? "");
      setImageGenModelId(j.imageGenModelId ?? "");
      setDecisionModelId(j.decisionModelId ?? "");
      setCompactionModelId(j.compactionModelId ?? "");
      setOutputLanguage(j.outputLanguage ?? "auto");
      setDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback(
    (fn: (draft: EditableProvider[]) => EditableProvider[]) => {
      setProviders((cur) => (cur ? fn(cur) : cur));
      setDirty(true);
      setNotice(null);
    },
    [],
  );

  const save = useCallback(async () => {
    if (!providers) return;
    const invalid = validateProviders(providers, t);
    if (invalid) {
      setError(invalid.message);
      return;
    }
    const body = toWireProviders(providers);

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const r = await fetch("/api/admin/models/providers", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: body,
          defaultModelId: defaultModelId.trim(),
          imageGenModelId: imageGenModelId.trim(),
          decisionModelId: decisionModelId.trim() || null,
          compactionModelId: compactionModelId.trim() || null,
          outputLanguage,
        }),
      });
      if (!r.ok) {
        const j = (await r.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        throw new Error(j.message || j.error || `HTTP ${r.status}`);
      }
      const j = (await r.json()) as ApiResponse;
      const list: EditableProvider[] = Object.entries(j.providers ?? {}).map(
        ([id, p]) => toEditable(id, p),
      );
      setProviders(list);
      setDefaultModelId(j.defaultModelId ?? "");
      setImageGenModelId(j.imageGenModelId ?? "");
      setDecisionModelId(j.decisionModelId ?? "");
      setCompactionModelId(j.compactionModelId ?? "");
      setOutputLanguage(j.outputLanguage ?? "auto");
      setDirty(false);
      setNotice(t("models.savedTo"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [providers, defaultModelId, imageGenModelId, decisionModelId, compactionModelId, outputLanguage]);

  const totalModels = useMemo(
    () => (providers ?? []).reduce((n, p) => n + (p.models?.length ?? 0), 0),
    [providers],
  );

  // Options for the default-model picker, derived from the live
  // (possibly-unsaved) provider list so a just-added model is
  // selectable immediately. value is "<providerId>/<modelId>".
  const modelOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [];
    for (const p of providers ?? []) {
      const pid = p.id.trim();
      if (!pid) continue;
      for (const m of p.models ?? []) {
        const mid = (m.id ?? "").trim();
        if (!mid) continue;
        const value = `${pid}/${mid}`;
        opts.push({ value, label: m.name ? `${m.name} — ${value}` : value });
      }
    }
    return opts;
  }, [providers]);

  const imageGenModelOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [];
    for (const p of providers ?? []) {
      const pid = p.id.trim();
      if (!pid) continue;
      for (const m of p.models ?? []) {
        const mid = (m.id ?? "").trim();
        if (!mid) continue;
        if (m.mode !== "image-gen") continue;
        const value = `${pid}/${mid}`;
        opts.push({ value, label: m.name ? `${m.name} — ${value}` : value });
      }
    }
    return opts;
  }, [providers]);

  const decisionModelOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [];
    for (const p of providers ?? []) {
      const pid = p.id.trim();
      if (!pid) continue;
      if (p.api !== "systemone") continue;
      for (const m of p.models ?? []) {
        const mid = (m.id ?? "").trim();
        if (!mid) continue;
        const value = `${pid}/${mid}`;
        opts.push({ value, label: m.name ? `${m.name} — ${value}` : value });
      }
    }
    return opts;
  }, [providers]);

  return (
    <div className="mx-auto max-w-5xl p-6">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-fg-default">
            <Boxes size={18} className="text-link" />
            {t("models.title")}
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-fg-faint">
            {t("models.subtitle.prefix")}{" "}
            <code className="text-fg-muted">~/.tianshu/config.json</code>{" "}
            (<code className="text-fg-muted">models.providers</code>).{" "}
            {t("models.subtitle.suffix")}{" "}
            {providers && (
              <span className="text-fg-muted">
                {t("models.counts", { providers: providers.length, models: totalModels })}
              </span>
            )}
          </p>
          {/* Scope marker. Without it this page and the per-tenant panel
              under Settings → Tenants both just say "models", and the
              operator has no way to tell which one wins for a given
              tenant. Short, always visible, names both the scope and
              where the other half lives. */}
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="rounded-full border border-link/40 bg-link/10 px-2 py-0.5 font-medium text-link">
              {t("models.scope.platform")}
            </span>
            <span className="text-fg-fainter">
              {t("models.scope.platformHint")}
            </span>
          </div>
        </div>
        <div className="flex flex-shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading || saving}
            className="flex items-center gap-1.5 rounded-md border border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default disabled:opacity-50"
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
            {t("common.reload")}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || loading || !dirty}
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

      {/* Default model */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("models.defaultModel")}
        </label>
        <select
          value={defaultModelId}
          onChange={(e) => {
            setDefaultModelId(e.target.value);
            setDirty(true);
            setNotice(null);
          }}
          className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
        >
          <option value="">{t("models.none")}</option>
          {modelOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          {/* Preserve a stored value that isn't in the current model
              list (e.g. set externally, or its provider/model was just
              removed) so selecting it back is possible and it isn't
              silently dropped. */}
          {defaultModelId &&
            !modelOptions.some((o) => o.value === defaultModelId) && (
              <option value={defaultModelId}>{t("models.notInCatalog", { id: defaultModelId })}</option>
            )}
        </select>
        <p className="mt-1 text-xs text-fg-fainter">
          {t("models.defaultModel.hint")}
        </p>
      </div>

      {/* Compaction model */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("models.compactionModel")}
        </label>
        <select
          value={compactionModelId}
          onChange={(e) => {
            setCompactionModelId(e.target.value);
            setDirty(true);
            setNotice(null);
          }}
          className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
        >
          <option value="">{t("models.compactionModel.useDefault")}</option>
          {modelOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          {compactionModelId &&
            !modelOptions.some((o) => o.value === compactionModelId) && (
              <option value={compactionModelId}>{t("models.notInCatalog", { id: compactionModelId })}</option>
            )}
        </select>
        <p className="mt-1 text-xs text-fg-fainter">
          {t("models.compactionModel.hint")}
        </p>
      </div>

      {/* Image generation model */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          Image generation model
        </label>
        <select
          value={imageGenModelId}
          onChange={(e) => {
            setImageGenModelId(e.target.value);
            setDirty(true);
            setNotice(null);
          }}
          className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
        >
          <option value="">
            {imageGenModelOptions.length === 0
              ? "— None (no image-gen models configured) —"
              : "— None (disable image generation) —"}
          </option>
          {imageGenModelOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          {imageGenModelId &&
            !imageGenModelOptions.some((o) => o.value === imageGenModelId) && (
              <option value={imageGenModelId}>{imageGenModelId} (not an image-gen model)</option>
            )}
        </select>
        <p className="mt-1 text-xs text-fg-fainter">
          Used by the built-in <code>generate_image</code> tool. Only models with mode <code>image-gen</code> are shown. Leave empty to hide the tool from agents entirely.
        </p>
      </div>

      {/* Decision model */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          Decision model
        </label>
        <select
          value={decisionModelId}
          onChange={(e) => {
            setDecisionModelId(e.target.value);
            setDirty(true);
            setNotice(null);
          }}
          className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
        >
          <option value="">
            {decisionModelOptions.length === 0
              ? "— None (no SystemOne models configured) —"
              : "— None (use local sidecar fallback) —"}
          </option>
          {decisionModelOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          {decisionModelId &&
            !decisionModelOptions.some((o) => o.value === decisionModelId) && (
              <option value={decisionModelId}>{decisionModelId} (not a SystemOne model)</option>
            )}
        </select>
        <p className="mt-1 text-xs text-fg-fainter">
          Used by the decision routing engine for tool filtering, worker routing, and history depth. Only providers with API type <code>systemone</code> are shown. Leave empty to use the local sidecar at <code>127.0.0.1:8710</code>.
        </p>
      </div>

      {/* Default output language */}
      <div className="mb-5 rounded-md border border-border-subtle bg-bg-elevated/30 p-4">
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("models.outputLanguage")}
        </label>
        <select
          value={outputLanguage}
          onChange={(e) => {
            setOutputLanguage(e.target.value as "auto" | "en" | "zh" | "de" | "ja" | "ko");
            setDirty(true);
            setNotice(null);
          }}
          className="w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
        >
          <option value="auto">{t("models.lang.auto")}</option>
          <option value="en">English</option>
          <option value="zh">中文 (Chinese)</option>
          <option value="de">Deutsch (German)</option>
          <option value="ja">日本語 (Japanese)</option>
          <option value="ko">한국어 (Korean)</option>
        </select>
        <p className="mt-1 text-xs text-fg-fainter">
          {t("models.outputLanguage.hint")}
        </p>
      </div>

      {loading && !providers && (
        <div className="rounded-md border border-dashed border-border-subtle px-4 py-10 text-center text-sm text-fg-faint">
          {t("models.loadingProviders")}
        </div>
      )}

      <ProviderList
        providers={providers ?? []}
        collapsed={collapsed}
        onToggleCollapse={(key) =>
          setCollapsed((c) => ({ ...c, [key]: !c[key] }))
        }
        onChange={(key, patch) =>
          mutate((draft) =>
            draft.map((x) => (x._key === key ? { ...x, ...patch } : x)),
          )
        }
        onDelete={(key) => mutate((draft) => draft.filter((x) => x._key !== key))}
        onAdd={() => mutate((draft) => [...draft, newProviderRow()])}
      />
    </div>
  );
}
