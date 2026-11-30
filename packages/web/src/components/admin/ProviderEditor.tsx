// Provider / model catalog editor — shared by the platform-wide Models
// page and the per-tenant model override panel.
//
// Both surfaces edit the same shape (`{ <providerId>: ProviderEntry }`),
// so they must not have two implementations: the apiKey mask protocol
// and the per-mode model field rules are exactly the kind of logic that
// silently diverges when copied. This module owns that behaviour; the
// pages own loading, saving, and whatever surrounds the editor.
//
// Secrets: the real apiKey never reaches the browser. On load a stored
// key becomes "field left blank + hasApiKey=true"; an untouched blank
// field sends the mask sentinel back (server keeps the stored secret),
// typing replaces it, and clearing sends "" to remove it.

import { ChevronDown, ChevronRight, KeyRound, Plus, Trash2 } from "lucide-react";
import { useT } from "../../hooks/useT";

/** Sentinel the server understands as "keep the stored key". */
export const API_KEY_MASK = "__stored__";

/** `api` values the server's pi-ai registry accepts. */
export const API_OPTIONS = [
  "anthropic-messages",
  "openai-completions",
  "google-generative-ai",
  "systemone",
];

export interface ModelRow {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  supportsImages?: boolean;
  mode?: string;
  /** Output vector size for embedding models (optional). */
  dimensions?: number;
  compat?: Record<string, unknown>;
}

export interface ProviderRow {
  baseUrl?: string;
  api?: string;
  apiKey?: string; // mask sentinel on load
  group?: string;
  models?: ModelRow[];
  hasApiKey?: boolean;
}

/** Provider row plus the client-side state the editor needs. */
export interface EditableProvider extends ProviderRow {
  _key: string; // stable react key
  id: string; // provider id (editable)
  /** Tenant layer only: hides an inherited platform provider for this
   *  tenant without deleting it. A row with this set carries no other
   *  fields — it exists purely as the "switch it off" marker. */
  disabled?: boolean;
  /** True once the user has typed in the apiKey field this session. On
   *  load the field is EMPTY (never the mask sentinel), so an untouched
   *  field with hasApiKey=true means "keep the stored key" and we send
   *  the sentinel back; an edited field sends its literal value (or
   *  empty = clear the key). This is what avoids the sentinel ever
   *  reaching the <input> and getting corrupted on partial edits. */
  _apiKeyEdited?: boolean;
}

let keySeq = 0;
export const nextProviderKey = () => `p${keySeq++}`;

/** Normalise a server provider row into the editable shape. */
export function toEditable(id: string, p: ProviderRow): EditableProvider {
  const stored = p.apiKey === API_KEY_MASK || p.hasApiKey;
  return {
    ...p,
    id,
    _key: nextProviderKey(),
    apiKey: "",
    hasApiKey: !!stored,
    _apiKeyEdited: false,
  };
}

/** Wire shape for one provider. The id lives in the map key, not on
 *  the value, matching config.json's `models.providers` layout. */
export interface ProviderCatalogValue {
  baseUrl?: string;
  api?: string;
  apiKey: string;
  group?: string;
  models: ModelRow[];
}

/**
 * Serialise the editable array into the wire shape the server expects.
 *
 * apiKey resolution:
 *   - untouched field + a stored key → mask sentinel (keep secret)
 *   - user typed something           → the literal value
 *   - user cleared it (edited, empty) → "" (remove)
 *   - no stored key, untouched        → ""
 */
export function toWireProviders(
  providers: EditableProvider[],
): Record<string, ProviderCatalogValue> {
  const out: Record<string, ProviderCatalogValue> = {};
  for (const p of providers) {
    const { _key, id, hasApiKey, _apiKeyEdited, apiKey, ...rest } = p;
    void _key;
    out[id.trim()] = {
      ...rest,
      apiKey: !_apiKeyEdited && hasApiKey ? API_KEY_MASK : (apiKey ?? ""),
      models: (p.models ?? []).map((m) => ({ ...m, id: m.id.trim() })),
    };
  }
  return out;
}

export interface CatalogValidationError {
  message: string;
}

/**
 * Validate the catalog before it goes to the server: unique non-empty
 * provider ids, and unique non-empty model ids within each provider.
 * Returns the first problem, or null when the catalog is saveable.
 */
export function validateProviders(
  providers: EditableProvider[],
  t: (key: string, vars?: Record<string, string | number>) => string,
): CatalogValidationError | null {
  const ids = new Set<string>();
  for (const p of providers) {
    const pid = p.id.trim();
    if (!pid) return { message: t("models.err.providerNeedsId") };
    if (ids.has(pid)) {
      return { message: t("models.err.dupProvider", { id: pid }) };
    }
    ids.add(pid);
    const mids = new Set<string>();
    for (const m of p.models ?? []) {
      const mid = (m.id ?? "").trim();
      if (!mid) {
        return { message: t("models.err.modelNoId", { provider: pid }) };
      }
      if (mids.has(mid)) {
        return { message: t("models.err.dupModel", { provider: pid, id: mid }) };
      }
      mids.add(mid);
    }
  }
  return null;
}

/** A new empty provider row, ready to be appended. */
export function newProviderRow(): EditableProvider {
  return {
    _key: nextProviderKey(),
    id: "",
    api: "anthropic-messages",
    group: "Cloud",
    apiKey: "",
    models: [],
    hasApiKey: false,
  };
}

// ── Components ───────────────────────────────────────────────────

export function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-fg-muted">
        {label}
      </label>
      {children}
    </div>
  );
}

export function ProviderCard({
  provider,
  collapsed,
  onToggle,
  onChange,
  onDelete,
  deletable = true,
}: {
  provider: EditableProvider;
  collapsed: boolean;
  onToggle: () => void;
  onChange: (patch: Partial<EditableProvider>) => void;
  onDelete: () => void;
  /** False for platform-owned providers in the tenant layer: they can
   *  be overridden or disabled, never removed. */
  deletable?: boolean;
}) {
  const t = useT();
  const models = provider.models ?? [];

  const setModel = (idx: number, patch: Partial<ModelRow>) =>
    onChange({
      models: models.map((m, i) => (i === idx ? { ...m, ...patch } : m)),
    });
  const addModel = () => onChange({ models: [...models, { id: "" }] });
  const delModel = (idx: number) =>
    onChange({ models: models.filter((_, i) => i !== idx) });

  return (
    <div className="rounded-md border border-border-subtle bg-bg-elevated/40">
      <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
        <button
          type="button"
          onClick={onToggle}
          className="flex-shrink-0 text-fg-faint hover:text-fg-default"
          aria-label={collapsed ? t("models.expand") : t("models.collapse")}
        >
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </button>
        <input
          value={provider.id}
          onChange={(e) => onChange({ id: e.target.value })}
          placeholder={t("models.providerIdPlaceholder")}
          className="w-44 rounded border border-border-default bg-bg-base px-2 py-1 text-sm font-medium text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
        />
        <span className="text-xs text-fg-fainter">
          {t("models.modelCount", { n: models.length })}
        </span>
        {provider.hasApiKey && (
          <span className="flex items-center gap-1 rounded-full bg-bg-raised px-2 py-0.5 text-xs text-fg-muted">
            <KeyRound size={10} /> {t("models.keySet")}
          </span>
        )}
        <div className="flex-1" />
        {deletable ? (
          <button
            type="button"
            onClick={onDelete}
            className="flex items-center gap-1 rounded-md border border-danger/60 px-2 py-1 text-xs font-medium text-danger hover:bg-danger hover:text-white"
          >
            <Trash2 size={12} /> {t("common.remove")}
          </button>
        ) : (
          <span className="text-xs text-fg-fainter">
            {t("tenantModels.platformOwned")}
          </span>
        )}
      </div>

      {!collapsed && (
        <div className="space-y-4 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label={t("models.field.api")}>
              <select
                value={provider.api ?? ""}
                onChange={(e) => onChange({ api: e.target.value })}
                className="w-full rounded border border-border-default bg-bg-base px-2 py-1.5 text-sm text-fg-default focus:border-link focus:outline-none"
              >
                <option value="">{t("models.unset")}</option>
                {API_OPTIONS.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
                {provider.api && !API_OPTIONS.includes(provider.api) && (
                  <option value={provider.api}>{provider.api}</option>
                )}
              </select>
            </Field>
            <Field label={t("models.field.group")}>
              <input
                value={provider.group ?? ""}
                onChange={(e) => onChange({ group: e.target.value })}
                placeholder={t("models.groupPlaceholder")}
                className="w-full rounded border border-border-default bg-bg-base px-2 py-1.5 text-sm text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
              />
            </Field>
            <Field label={t("models.field.apiKey")}>
              <div className="flex items-center gap-1.5">
                <input
                  type="password"
                  value={provider.apiKey ?? ""}
                  onChange={(e) =>
                    onChange({ apiKey: e.target.value, _apiKeyEdited: true })
                  }
                  placeholder={
                    provider.hasApiKey && !provider._apiKeyEdited
                      ? t("models.apiKeyStored")
                      : t("models.unset")
                  }
                  className="w-full rounded border border-border-default bg-bg-base px-2 py-1.5 text-sm text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
                />
                {provider.hasApiKey && !provider._apiKeyEdited && (
                  <button
                    type="button"
                    onClick={() =>
                      onChange({
                        apiKey: "",
                        hasApiKey: false,
                        _apiKeyEdited: true,
                      })
                    }
                    title={t("models.clearStoredKey")}
                    className="flex-shrink-0 rounded border border-border-default px-2 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
                  >
                    {t("common.clear")}
                  </button>
                )}
              </div>
            </Field>
          </div>
          <Field label={t("models.field.baseUrl")}>
            <input
              value={provider.baseUrl ?? ""}
              onChange={(e) => onChange({ baseUrl: e.target.value })}
              placeholder={t("models.baseUrlPlaceholder")}
              className="w-full rounded border border-border-default bg-bg-base px-2 py-1.5 text-sm text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
            />
          </Field>

          {/* Models */}
          <div>
            <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-fg-muted">
              {t("models.title")}
            </div>
            <div className="space-y-2">
              {models.map((m, idx) => {
                const mode = m.mode ?? "chat";
                const isEmbedding = mode === "embedding";
                const isSystemOne = provider.api === "systemone";
                return (
                  <div
                    key={idx}
                    className="grid grid-cols-12 items-center gap-2 rounded border border-border-subtle bg-bg-base/50 px-2 py-1.5"
                  >
                    <input
                      value={m.id}
                      onChange={(e) => setModel(idx, { id: e.target.value })}
                      placeholder={t("models.modelIdPlaceholder")}
                      className={`${isSystemOne ? "col-span-5" : "col-span-3"} rounded border border-border-default bg-bg-base px-2 py-1 text-[13px] text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none`}
                    />
                    <input
                      value={m.name ?? ""}
                      onChange={(e) => setModel(idx, { name: e.target.value })}
                      placeholder={t("models.displayNamePlaceholder")}
                      className={`${isSystemOne ? "col-span-5" : "col-span-3"} rounded border border-border-default bg-bg-base px-2 py-1 text-[13px] text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none`}
                    />
                    {isSystemOne ? (
                      /* SystemOne models: no mode/context/reasoning — just id + name */
                      <span className="col-span-1 text-[10px] text-fg-fainter">
                        decision
                      </span>
                    ) : (
                      <>
                        <select
                          value={mode}
                          onChange={(e) =>
                            setModel(idx, {
                              mode:
                                e.target.value === "chat"
                                  ? undefined
                                  : e.target.value,
                            })
                          }
                          className="col-span-2 rounded border border-border-default bg-bg-base px-1 py-1 text-xs text-fg-default focus:border-link focus:outline-none"
                          title={t("models.modelKind")}
                        >
                          <option value="chat">chat</option>
                          <option value="embedding">embedding</option>
                          <option value="image-gen">image-gen</option>
                        </select>
                        {isEmbedding ? (
                          <input
                            value={m.dimensions ?? ""}
                            onChange={(e) =>
                              setModel(idx, {
                                dimensions: e.target.value
                                  ? Number(e.target.value)
                                  : undefined,
                              })
                            }
                            placeholder={t("models.dimPlaceholder")}
                            inputMode="numeric"
                            title={t("models.dimTitle")}
                            className="col-span-3 rounded border border-border-default bg-bg-base px-2 py-1 text-[13px] text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
                          />
                        ) : (
                          <>
                            <input
                              value={m.contextWindow ?? ""}
                              onChange={(e) =>
                                setModel(idx, {
                                  contextWindow: e.target.value
                                    ? Number(e.target.value)
                                    : undefined,
                                })
                              }
                              placeholder={t("models.ctxPlaceholder")}
                              inputMode="numeric"
                              className="col-span-1 rounded border border-border-default bg-bg-base px-2 py-1 text-[13px] text-fg-default placeholder:text-fg-fainter focus:border-link focus:outline-none"
                            />
                            <label className="col-span-2 flex items-center gap-1 text-xs text-fg-muted">
                              <input
                                type="checkbox"
                                checked={!!m.reasoning}
                                onChange={(e) =>
                                  setModel(idx, { reasoning: e.target.checked })
                                }
                              />
                              {t("models.reason")}
                            </label>
                          </>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => delModel(idx)}
                      className="col-span-1 flex justify-center rounded p-1 text-danger hover:bg-danger hover:text-white"
                      aria-label={t("models.removeModel")}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })}
              {models.length === 0 && (
                <div className="rounded border border-dashed border-border-subtle px-3 py-3 text-center text-sm text-fg-fainter">
                  {t("models.noModels")}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={addModel}
              className="mt-2 flex items-center gap-1 rounded border border-dashed border-border-default px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
            >
              <Plus size={12} /> {t("models.addModel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** List of provider cards with an "add provider" affordance. */
export function ProviderList({
  providers,
  collapsed,
  onToggleCollapse,
  onChange,
  onDelete,
  onAdd,
  hidePlatformIds,
}: {
  providers: EditableProvider[];
  collapsed: Record<string, boolean>;
  onToggleCollapse: (key: string) => void;
  onChange: (key: string, patch: Partial<EditableProvider>) => void;
  onDelete: (key: string) => void;
  onAdd: () => void;
  /**
   * Provider ids the platform owns. A tenant may override them but must
   * not delete them — deleting would silently sever the platform entry
   * with no way to tell "removed" from "never existed". The tenant route
   * therefore shows the delete button only for ids outside this list.
   */
  hidePlatformIds?: string[];
}) {
  const t = useT();
  const protectedIds = new Set(hidePlatformIds ?? []);
  return (
    <div>
      <div className="space-y-3">
        {providers.map((p) => (
          <ProviderCard
            key={p._key}
            provider={p}
            collapsed={!!collapsed[p._key]}
            onToggle={() => onToggleCollapse(p._key)}
            onChange={(patch) => onChange(p._key, patch)}
            onDelete={() => onDelete(p._key)}
            deletable={!protectedIds.has(p.id)}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={onAdd}
        className="mt-4 flex items-center gap-1.5 rounded-md border border-dashed border-border-default px-3 py-2 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
      >
        <Plus size={14} />
        {t("models.addProvider")}
      </button>
    </div>
  );
}