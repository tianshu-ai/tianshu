/**
 * Moss-Live Settings page — tenant-level configuration only.
 *
 * User-level API Key is configured in the voice popover (MossLiveVoice.tsx).
 * This page is for admins to set tenant-wide defaults.
 */

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, CheckCircle, Eye, EyeOff, Loader2, Save, Sparkles } from "lucide-react";
import { useT } from "../../hooks/useT";

const MODELS = ["moss-live-1.0", "moss-live-1.0-250430"] as const;

export default function MossLiveSettingsPage() {
  const t = useT();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [tenantKey, setTenantKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState("moss-live-1.0");
  const [persona, setPersona] = useState("");
  const [instructions, setInstructions] = useState("");
  const [keySource, setKeySource] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/moss-live/config", { credentials: "include" });
        if (res.ok) {
          const data = await res.json();
          setTenantKey(data.apiKey || "");
          setModel(data.model || "moss-live-1.0");
          setPersona(data.persona || "");
          setInstructions(data.instructions || "");
          setKeySource(data.keySource ?? null);
        }
      } catch { /* ignore */ }
      setLoading(false);
    })();
  }, []);

  const save = useCallback(async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/moss-live/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ apiKey: tenantKey, model, persona, instructions }),
      });
      if (!res.ok) setError(t("moss.saveFailed", { status: res.status }));
      else { setSaved(true); setTimeout(() => setSaved(false), 3000); }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setSaving(false);
  }, [tenantKey, model, persona, instructions]);

  if (loading) {
    return (
      <div className="flex items-center justify-center p-8">
        <Loader2 className="h-5 w-5 animate-spin text-fg-muted" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <div>
        <h2 className="text-lg font-semibold text-fg-default">{t("moss.title")}</h2>
        <p className="mt-1 text-sm text-fg-muted">
          {t("moss.subtitle")}
        </p>
        {keySource && (
          <p className="mt-1 text-xs text-fg-faint">
            {t("moss.keySource", {
              source:
                keySource === "user"
                  ? t("moss.keySourceUser")
                  : t("moss.keySourceTenant"),
            })}
          </p>
        )}
      </div>

      {/* API Key */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-fg-default">{t("moss.apiKey.label")}</label>
        <p className="text-xs text-fg-faint">
          {t("moss.apiKey.hint")}
        </p>
        <div className="relative">
          <input
            type={showKey ? "text" : "password"}
            value={tenantKey}
            onChange={(e) => setTenantKey(e.target.value)}
            placeholder="sk-..."
            autoComplete="off"
            data-1p-ignore
            className="w-full rounded-lg border border-border-default bg-bg-base px-3 py-2 pr-10 text-sm text-fg-default placeholder:text-fg-faint focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <button
            type="button"
            onClick={() => setShowKey(v => !v)}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-fg-muted hover:text-fg-default"
          >
            {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
      </div>

      {/* Model */}
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-fg-default">{t("moss.model.label")}</label>
        <div className="relative">
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="w-full appearance-none rounded-lg border border-border-default bg-bg-base px-3 py-2 pr-8 text-sm text-fg-default focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
          >
            {MODELS.map((m) => (
              <option key={m} value={m}>
                {m} ({m.endsWith("250430") ? t("moss.model.snapshot") : t("moss.model.recommended")})
              </option>
            ))}
          </select>
          <svg className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-fg-muted" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6l4 4 4-4" /></svg>
        </div>
      </div>

      {/* Persona */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label className="block text-sm font-medium text-fg-default">{t("moss.persona.label")}</label>
          {!persona && (
            <button
              type="button"
              onClick={() => setPersona(t("moss.defaultPersona"))}
              className="flex items-center gap-1 text-xs text-accent hover:text-accent/80"
            >
              <Sparkles size={12} /> {t("moss.persona.generate")}
            </button>
          )}
        </div>
        <textarea
          value={persona}
          onChange={(e) => setPersona(e.target.value)}
          placeholder={t("moss.persona.placeholder")}
          rows={5}
          className="w-full rounded-lg border border-border-default bg-bg-base px-3 py-2 text-sm text-fg-default placeholder:text-fg-faint focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent resize-y"
        />
        <p className="text-xs text-fg-faint">{t("moss.persona.counter", { n: persona.length })}</p>
      </div>

      {/* Instructions */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label className="block text-sm font-medium text-fg-default">{t("moss.instructions.label")}</label>
          {!instructions && (
            <button
              type="button"
              onClick={() => setInstructions(t("moss.defaultInstructions"))}
              className="flex items-center gap-1 text-xs text-accent hover:text-accent/80"
            >
              <Sparkles size={12} /> {t("moss.instructions.generate")}
            </button>
          )}
        </div>
        <textarea
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder={t("moss.instructions.placeholder")}
          rows={4}
          className="w-full rounded-lg border border-border-default bg-bg-base px-3 py-2 text-sm text-fg-default placeholder:text-fg-faint focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent resize-y"
        />
        <p className="text-xs text-fg-faint">{t("moss.instructions.counter", { n: instructions.length })}</p>
      </div>

      {/* Save */}
      <div className="flex items-center gap-3">
        <button
          onClick={save}
          disabled={saving}
          className="flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent/90 disabled:opacity-50"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {t("moss.save")}
        </button>
        {saved && (
          <span className="flex items-center gap-1 text-sm text-green-500">
            <CheckCircle size={14} /> {t("moss.saved")}
          </span>
        )}
        {error && (
          <span className="flex items-center gap-1 text-sm text-red-400">
            <AlertCircle size={14} /> {error}
          </span>
        )}
      </div>
    </div>
  );
}
