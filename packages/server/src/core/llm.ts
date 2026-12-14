// Provider catalog → pi-ai `Model<Api>` resolution.
//
// The user-facing config (config.json `models.providers`) maps cleanly
// onto pi-ai's runtime Model shape. We do that mapping here.
//
// Model IDs surfaced to the rest of the system are
// `<providerId>/<modelEntry.id>`, e.g. `anthropic/claude-sonnet-4-6` or
// `local-llama/Qwen3.6-35B-A3B-Q8_0.gguf`.
//
// Placeholder substitution (`${VAR}` / `${VAR:-fallback}`) happens at
// request time, not at config-load time, so secrets do not sit in
// process memory longer than necessary.

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelEntry, ModelsCatalog, ProviderEntry, ResolvedConfig } from "./config.js";

export interface ResolvedModelInfo {
  /** Full id, e.g. "anthropic/claude-sonnet-4-6". */
  id: string;
  providerId: string;
  modelId: string;
  name: string;
  api: Api;
  baseUrl: string;
  group?: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  /** Per-image byte cap before we hand it to the provider. */
  imageMaxBytes: number;
  mode: "chat" | "image-gen";
  compat?: Record<string, unknown>;
  thinkingLevel?: string;
  thinkingLevelMap?: Record<string, string | null>;
  /** Raw apiKey string from config (may still contain ${VAR} placeholders). */
  apiKeyTemplate?: string;
}

const DEFAULT_API_BY_PROVIDER: Record<string, Api> = {
  anthropic: "anthropic-messages",
  openai: "openai-completions",
  google: "google-generative-ai",
};

// Provider per-image byte caps (base64 size, not raw).
//
// We default to 1 MB across the board even though Anthropic accepts
// up to 5 MB and OpenAI/Gemini up to 20 MB. Reasoning:
//   - Vision encoders internally downscale to ~1568px long edge
//     anyway; bigger inputs gain nothing visible to the model but
//     cost real money on per-pixel pricing.
//   - Smaller payloads cut latency dramatically (round-trip
//     dominates above ~2 MB on most networks; gateways like Bedrock
//     impose 60s end-to-end timeouts that high-res phone photos
//     blow through).
//   - Tenants who genuinely need higher fidelity (medical imaging,
//     OCR-heavy layouts) override per-model via
//     `provider.models[].imageMaxBytes` in tenant config.
const DEFAULT_IMAGE_MAX_BYTES_BY_PROVIDER: Record<string, number> = {
  anthropic: 1 * 1024 * 1024,
  openai: 1 * 1024 * 1024,
  google: 1 * 1024 * 1024,
};
const DEFAULT_IMAGE_MAX_BYTES_FALLBACK = 1 * 1024 * 1024;

function defaultImageMaxBytes(providerId: string): number {
  return (
    DEFAULT_IMAGE_MAX_BYTES_BY_PROVIDER[providerId] ??
    DEFAULT_IMAGE_MAX_BYTES_FALLBACK
  );
}

/** Walk a ResolvedConfig and emit one `ResolvedModelInfo` per (provider, model). */
export function listModels(config: ResolvedConfig): ResolvedModelInfo[] {
  const out: ResolvedModelInfo[] = [];
  const catalog = config.models;
  if (!catalog) return out;
  for (const [providerId, provider] of Object.entries(catalog.providers)) {
    if (!provider.models) continue;
    for (const m of provider.models) {
      // Embedding models are a separate catalog (listEmbeddingModels);
      // they are never selectable as chat/agent models.
      if (m.mode === "embedding") continue;
      out.push(toModelInfo(providerId, provider, m));
    }
  }
  return out;
}

/** A resolved embedding model: everything the wiki (or any plugin)
 *  needs to call an OpenAI-compatible `/embeddings` endpoint. Built
 *  from a `mode: "embedding"` catalog entry. apiKey placeholders are
 *  already expanded. */
export interface ResolvedEmbeddingModel {
  /** Full id `<provider>/<model>` — the value stored in plugin config. */
  id: string;
  providerId: string;
  /** Model id passed as `model` in the /embeddings request. */
  model: string;
  name: string;
  /** Provider base URL; the caller POSTs `<baseUrl>/embeddings`. */
  baseUrl: string;
  /** Provider wire protocol. `google-generative-ai` uses Gemini's
   *  native `:batchEmbedContents`; everything else assumes an
   *  OpenAI-compatible `/embeddings` endpoint. */
  api: string;
  /** Resolved API key (env placeholders expanded). May be empty for
   *  keyless local servers. */
  apiKey: string;
  /** Optional output dimensions. */
  dimensions?: number;
}

/** Enumerate every `mode: "embedding"` model in the catalog. */
export function listEmbeddingModels(
  config: ResolvedConfig,
): ResolvedEmbeddingModel[] {
  const out: ResolvedEmbeddingModel[] = [];
  const catalog = config.models;
  if (!catalog) return out;
  for (const [providerId, provider] of Object.entries(catalog.providers)) {
    if (!provider.models) continue;
    for (const m of provider.models) {
      if (m.mode !== "embedding") continue;
      out.push({
        id: `${providerId}/${m.id}`,
        providerId,
        model: m.id,
        name: m.name ?? m.id,
        baseUrl: provider.baseUrl ?? "",
        api:
          (provider.api as string | undefined) ??
          DEFAULT_API_BY_PROVIDER[providerId] ??
          "openai-completions",
        apiKey: expandEnvPlaceholders(provider.apiKey) ?? "",
        dimensions: m.dimensions,
      });
    }
  }
  return out;
}

/** Resolve a single embedding model by its full id `<provider>/<model>`. */
export function findEmbeddingModel(
  config: ResolvedConfig,
  fullId: string | undefined,
): ResolvedEmbeddingModel | undefined {
  if (!fullId) return undefined;
  return listEmbeddingModels(config).find((m) => m.id === fullId);
}

/** Look up by full id `<provider>/<model>`. Returns undefined if missing. */
export function findModel(
  config: ResolvedConfig,
  fullId: string,
): ResolvedModelInfo | undefined {
  const slash = fullId.indexOf("/");
  if (slash < 0) return undefined;
  const providerId = fullId.slice(0, slash);
  const modelId = fullId.slice(slash + 1);
  const provider = config.models?.providers?.[providerId];
  if (!provider) return undefined;
  const entry = provider.models?.find((m) => m.id === modelId);
  if (!entry) return undefined;
  return toModelInfo(providerId, provider, entry);
}

/**
 * Resolve the configured default model, falling back to the first listed.
 *
 * Reads `models.defaultModelId` first (the canonical field, Yu
 * decided 2026-09-17 00:58 to unify onto the nested location) and
 * only falls back to top-level `config.defaultModel` for backward
 * compatibility with existing config.json files. New config should
 * write `models.defaultModelId`; top-level `defaultModel` is
 * deprecated and will be removed in a future major.
 */
export function getDefaultModel(config: ResolvedConfig): ResolvedModelInfo | undefined {
  const preferred = config.models?.defaultModelId ?? config.defaultModel;
  if (preferred) {
    const found = findModel(config, preferred);
    if (found) return found;
  }
  return listModels(config)[0];
}

/**
 * Build a pi-ai `Model<Api>` from a ResolvedModelInfo.
 */
export function buildModel(info: ResolvedModelInfo): Model<Api> {
  const thinkingLevelMap = resolveThinkingLevelMap(info);
  return {
    id: info.modelId,
    name: info.name,
    api: info.api,
    provider: info.providerId,
    baseUrl: info.baseUrl,
    reasoning: info.reasoning,
    input: info.supportsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    ...(info.compat ? { compat: info.compat as never } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap: thinkingLevelMap as never } : {}),
  };
}

function resolveThinkingLevelMap(info: ResolvedModelInfo): ResolvedModelInfo["thinkingLevelMap"] {
  // GPT Sol accepts only low/medium/high: pi's default Responses request
  // for thinking=off sends "none", which this model rejects with a 400.
  // Keep this capability profile narrow; other GPT models can support none.
  if (!info.reasoning || !/^gpt-6\.1-sol(?:-|$)/i.test(info.modelId) ||
      !["openai-completions", "openai-responses", "azure-openai-responses", "openai-codex-responses"].includes(info.api)) {
    return info.thinkingLevelMap;
  }
  const map: Record<string, string | null> = {
    off: "low", minimal: "low", low: "low", medium: "medium",
    high: "high", xhigh: "high", max: "high",
    ...info.thinkingLevelMap,
  };
  // Existing configs can explicitly map off to none. Correct that known
  // invalid wire value too, while preserving supported overrides and null.
  for (const level of Object.keys(map)) {
    if (map[level] === "none") map[level] = "low";
  }
  return map;
}

/**
 * Resolve the API key string for a model, expanding `${VAR}` placeholders.
 * Falls back to `DEFAULT_API_KEY` env, then to empty string.
 * Callers should treat empty as "no key configured".
 */
export function resolveApiKey(info: ResolvedModelInfo): string {
  const expanded = expandEnvPlaceholders(info.apiKeyTemplate);
  if (expanded && expanded.length > 0) return expanded;
  return process.env.DEFAULT_API_KEY ?? "";
}

// ─── internals ────────────────────────────────────────────────────

/** Resolved decision model info for the SystemOne protocol. */
export interface ResolvedDecisionModel {
  /** Full id `<provider>/<model>`. */
  id: string;
  /** Provider base URL (e.g. https://api.siliconflow.cn). */
  baseUrl: string;
  /** Model id sent in the SystemOne request body. */
  model: string;
  /** API key (already env-expanded). Empty for local sidecar. */
  apiKey: string;
}

/** Resolve the configured decision model from the models catalog.
 *  Returns undefined when no decision model is configured. */
export function resolveDecisionModel(config: ResolvedConfig): ResolvedDecisionModel | undefined {
  const modelId = config.models?.decisionModelId;
  if (!modelId) return undefined;
  const slash = modelId.indexOf("/");
  if (slash < 0) return undefined;
  const providerId = modelId.slice(0, slash);
  const model = modelId.slice(slash + 1);
  const provider = config.models?.providers?.[providerId];
  if (!provider) return undefined;
  const entry = provider.models?.find((m) => m.id === model);
  if (!entry) return undefined;
  // SystemOne API type is the identifier for decision models
  const providerApi = provider.api ?? "";
  if (providerApi !== "systemone") return undefined;
  return {
    id: modelId,
    baseUrl: provider.baseUrl ?? "",
    model: entry.id,
    apiKey: provider.apiKey ? (expandEnvPlaceholders(provider.apiKey) ?? "") : "",
  };
}

function toModelInfo(
  providerId: string,
  provider: ProviderEntry,
  entry: ModelEntry,
): ResolvedModelInfo {
  const api =
    (provider.api as Api | undefined) ?? DEFAULT_API_BY_PROVIDER[providerId] ?? "openai-completions";
  return {
    id: `${providerId}/${entry.id}`,
    providerId,
    modelId: entry.id,
    name: entry.name ?? entry.id,
    api,
    baseUrl: provider.baseUrl ?? "",
    group: provider.group,
    reasoning: entry.reasoning ?? false,
    contextWindow: entry.contextWindow ?? 128000,
    maxTokens: entry.maxTokens ?? 4096,
    supportsImages: entry.supportsImages ?? true,
    imageMaxBytes: entry.imageMaxBytes ?? defaultImageMaxBytes(providerId),
    mode: entry.mode === "image-gen" ? "image-gen" : "chat",
    compat: entry.compat,
    thinkingLevel: entry.thinkingLevel,
    thinkingLevelMap: entry.thinkingLevelMap,
    apiKeyTemplate: provider.apiKey,
  };
}

/** `${VAR}` and `${VAR:-fallback}` → process.env[VAR] | fallback | "". */
function expandEnvPlaceholders(value: string | undefined): string | undefined {
  if (!value) return value;
  return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_m, name, fallback) => {
    return process.env[name] ?? fallback ?? "";
  });
}

export const __internal = { expandEnvPlaceholders };

// Quiet unused-import fix when typings shift.
export type { ModelsCatalog };
