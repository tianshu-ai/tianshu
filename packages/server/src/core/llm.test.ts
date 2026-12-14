import { describe, expect, it } from "vitest";
import { getApiProvider, registerBuiltInApiProviders } from "@earendil-works/pi-ai/compat";
import { buildModel, type ResolvedModelInfo } from "./llm.js";

function info(overrides: Partial<ResolvedModelInfo> = {}): ResolvedModelInfo {
  return {
    id: "gateway/gpt-6.1-sol", providerId: "gateway", modelId: "gpt-6.1-sol",
    name: "GPT", api: "openai-responses", baseUrl: "https://api.openai.com/v1",
    reasoning: true, contextWindow: 1050000, maxTokens: 4096,
    supportsImages: true, imageMaxBytes: 1000000, mode: "chat", ...overrides,
  };
}

describe("GPT Sol reasoning compatibility", () => {
  it.each(["gpt-6.1-sol", "gpt-6.1-sol-2026-09-29"])("maps unsupported reasoning levels for %s", (modelId) => {
    expect(buildModel(info({ modelId })).thinkingLevelMap).toMatchObject({
      off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high",
    });
  });

  it("preserves supported configured values and explicit unsupported levels", () => {
    expect(buildModel(info({ thinkingLevelMap: { off: "medium", minimal: null, high: "low" } })).thinkingLevelMap)
      .toMatchObject({ off: "medium", minimal: null, high: "low", low: "low" });
  });

  it("normalizes an existing none override rejected by this model", () => {
    expect(buildModel(info({ thinkingLevelMap: { off: "none" } })).thinkingLevelMap?.off).toBe("low");
  });

  it.each(["gpt-5.1", "gpt-6.1", "other-gpt-6.1-sol", "gpt-6.1-solar"])("does not change unrelated model %s", (modelId) => {
    expect(buildModel(info({ modelId })).thinkingLevelMap).toBeUndefined();
  });

  it("does not add reasoning controls to non-reasoning models", () => {
    expect(buildModel(info({ reasoning: false })).thinkingLevelMap).toBeUndefined();
  });

  it.each(["openai-responses", "openai-completions"] as const)("sends low instead of none through the actual %s SDK", async (api) => {
    registerBuiltInApiProviders();
    const model = buildModel(info({ api, thinkingLevelMap: { off: "none" } }));
    let payload: Record<string, any> | undefined;
    const stream = getApiProvider(api)!.streamSimple(model as never, { messages: [] }, {
      apiKey: "test-key", reasoning: "off",
      onPayload: (body) => {
        payload = body as Record<string, any>;
        // Inspect the wire payload without calling an external service.
        throw new Error("payload captured");
      },
    });
    await stream.result();
    expect(payload).toBeDefined();
    expect(api === "openai-responses" ? payload!.reasoning.effort : payload!.reasoning_effort).toBe("low");
  });
});
