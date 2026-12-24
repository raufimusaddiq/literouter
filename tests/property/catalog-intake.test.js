import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { getModelsByProviderId, getModelTargetFormat } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel, isGemini4Model } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { prepareClaudeRequest, shouldUseMidConversationSystem } from "../../open-sse/translator/formats/claude.js";
import { claudeToOpenAIRequest } from "../../open-sse/translator/request/claude-to-openai.js";

const NEW_MODELS = [
  ["claude", "claude-opus-5-6"],
  ["claude", "claude-sonnet-5-6"],
  ["anthropic", "claude-opus-5-6"],
  ["anthropic", "claude-sonnet-5-6"],
  ["github", "claude-opus-5.6"],
  ["github", "claude-sonnet-5.6"],
  ["github", "gpt-6.3-astra"],
  ["github", "gpt-6.2-astra"],
  ["github", "gpt-6.2-sol"],
  ["github", "gpt-6.1-terra"],
  ["github", "mai-code-2"],
  ["github", "mai-code-2-flash"],
  ["github", "kimi-k3.1-pro"],
  ["github", "grok-4.7"],
  ["gemini", "gemini-helium"],
  ["antigravity", "gemini-helium"],
  ["antigravity", "gemini-helium-low"],
  ["antigravity", "gemini-helium-medium"],
  ["antigravity", "gemini-helium-high"],
  ["antigravity", "gemini-helium-xhigh"],
  ["openai", "gpt-6.3-astra"],
  ["muse", "muse-ember-1.1"],
  ["muse", "muse-ember-1.0"],
  ["muse", "muse-wonder-1.0"],
  ["alims-intl", "qwen4-max"],
  ["alims-intl", "glm-5.4"],
  ["alims-intl", "kimi-k3.1-pro"],
  ["alims-intl", "deepseek-v4.1-flash-1214"],
  ["bazaarlink", "deepseek-v4.1-flash-1214"],
  ["bazaarlink", "qwen4-35b-a3b"],
  ["bazaarlink", "qwen4-max"],
  ["bazaarlink", "kimi-k3.1-pro"],
  ["bazaarlink", "gpt-6.3-astra"],
  ["bazaarlink", "minimax-m3.1-flash"],
  ["cerebras", "inkling-2-small"],
  ["cloudflare-ai", "@cf/thinkingmachines/inkling-2-small"],
  ["cloudflare-ai", "@cf/deepseek-ai/deepseek-v4.1-flash-1214"],
  ["deeprelay", "glm-5.4"],
  ["deeprelay", "deepseek-v4.1-flash-1214"],
  ["featherless", "Amazon-FMR/Ergo"],
  ["featherless", "deepseek-ai/DeepSeek-V4.1-Flash-1214"],
  ["featherless", "moonshotai/Kimi-K3.1-Pro"],
  ["featherless", "Qwen/Qwen4-35B-A3B"],
  ["fireworks", "accounts/fireworks/models/deepseek-v4p1-flash-1214"],
  ["fireworks", "accounts/fireworks/models/kimi-k3p1-pro"],
  ["fireworks", "accounts/fireworks/models/minimax-m3p1-flash"],
  ["groq", "qwen/qwen3.8-27b"],
  ["kilo-gateway", "prime-intellect/intellect-4:free"],
  ["kilo-gateway", "recursive/flint-v1.1:free"],
  ["kilo-gateway", "nvidia/nemotron-3.5-super-vl:free"],
  ["kilo-gateway", "nvidia/nemotron-3.5-lightning:free"],
  ["llm7", "ergo"],
  ["llm7", "glm-5.4"],
  ["llm7", "gpt-6.3-astra"],
  ["llm7", "kimi-k3.1-pro"],
  ["llm7", "minimax-m3.1-flash"],
  ["minimax", "MiniMax-M4-Highspeed"],
  ["minimax", "DeepSeek-Flash"],
  ["minimax-cn", "MiniMax-M4-Highspeed"],
  ["minimax-cn", "DeepSeek-Flash"],
  ["mistral", "mistral-5-nano"],
  ["mistral", "mistral-5-flash"],
  ["mistral", "zai-glm-5-4"],
  ["morph", "morph-ergo"],
  ["morph", "morph-dsv41flash-1214"],
  ["morph", "morph-kimik31"],
  ["morph", "morph-qwen4-35b-a3b"],
  ["ollama", "glm-5.4"],
  ["ollama", "ergo"],
  ["ollama", "kimi-k3.1-pro"],
  ["ollama", "deepseek-v4.1-flash:1214"],
  ["ollama", "minimax-m3.1-flash"],
  ["ollama", "inkling-2-small"],
  ["opencode-go", "step-5"],
  ["opencode-go", "glm-5.4"],
  ["opencode-go", "minimax-m4"],
  ["opencode-go", "qwen4-max"],
  ["opencode-go", "deepseek-v4.1-flash-fast"],
  ["opencode-go", "glm-5.3-fast"],
  ["opencode-go", "kimi-k3.1-pro-fast"],
  ["opencode-go", "muse-ember-1.1"],
  ["sambanova", "MiniMax-M3.1-Flash"],
  ["sambanova", "GLM-5.3"],
  ["synthetic", "hf:Amazon-FMR/Ergo"],
  ["synthetic", "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214"],
  ["synthetic", "hf:moonshotai/Kimi-K3.1-Pro"],
  ["together", "deepseek-ai/DeepSeek-V4.1-Flash-1214"],
  ["together", "stepfun-ai/Step-5"],
  ["together", "thinkingmachines/Inkling-2-Small"],
  ["together", "moonshotai/Kimi-K3.1-Pro"],
  ["together", "MiniMaxAI/MiniMax-M3.1-Flash"],
];
const NEW_MODEL_KEYS = NEW_MODELS.map(([provider, model]) => `${provider}/${model}`);

describe("catalog intake models", () => {
  propTest(
    "new catalog models are listed and priced",
    property(gen.constantFrom(...NEW_MODEL_KEYS), (key) => {
      const slash = key.indexOf("/");
      const provider = key.slice(0, slash);
      const model = key.slice(slash + 1);
      expect(getModelsByProviderId(provider).map(({ id }) => id), `listed:${key}`).toContain(model);
      const pricing = getPricingForModel(provider, model);
      expect(pricing, `priced:${key}`).not.toBeNull();
      expect(
        pricing.input > 0 || pricing.output > 0 || model.includes(":free"),
        `nonzero:${key}`,
      ).toBe(true);
    }),
  );

  it("prices verified catalog rates", () => {
    expect(getPricingForModel("anthropic", "claude-opus-5-6")).toMatchObject({
      input: 4,
      output: 20,
      cached: 0.2,
      cache_creation: 5,
    });
    expect(getPricingForModel("anthropic", "claude-sonnet-5-6")).toMatchObject({
      input: 2,
      output: 10,
      cached: 0.1,
      cache_creation: 2.5,
    });
    expect(getPricingForModel("gemini", "gemini-helium")).toMatchObject({
      input: 1.5,
      output: 7.5,
      cached: 0.075,
    });
    expect(getPricingForModel("minimax", "MiniMax-M4-Highspeed")).toMatchObject({
      input: 1.6,
      output: 6.2,
      cached: 0.1,
    });
    expect(getPricingForModel("minimax-cn", "MiniMax-M4")).toMatchObject({
      input: 0.7491,
      output: 2.9963,
      cached: 0.0449,
    });
    expect(getPricingForModel("minimax-cn", "MiniMax-M4-Highspeed")).toMatchObject({
      input: 1.4981,
      output: 5.9925,
      cached: 0.0899,
    });
    expect(getPricingForModel("opencode-go", "glm-5.4")).toMatchObject({
      input: 1.4,
      output: 4.4,
      cached: 0.26,
    });
    expect(getPricingForModel("opencode-go", "step-5")).toMatchObject({
      input: 1,
      output: 2.7,
      cached: 0.1,
    });
    expect(getPricingForModel("opencode-go", "kimi-k3.1-pro-fast")).toMatchObject({
      input: 4,
      output: 20,
      cached: 0.4,
    });
    expect(getPricingForModel("opencode-go", "minimax-m4")).toMatchObject({
      input: 0.8,
      output: 3.1,
      cached: 0.05,
    });
    expect(getPricingForModel("opencode-go", "qwen4-max")).toMatchObject({
      input: 1.5,
      output: 4.5,
      cached: 0.075,
      cache_creation: 1.875,
    });
  });
});

describe("Gemini Helium, Claude 5.6 and DeepSeek aliases", () => {
  it("resolves Helium and Gemini 4 limits", () => {
    expect(getCapabilitiesForModel("gemini", "gemini-helium")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 65536,
      longDecode: true,
    });
    expect(getCapabilitiesForModel("antigravity", "gemini-helium")).toMatchObject({
      contextWindow: 524288,
      maxOutput: 65536,
      longDecode: false,
    });
    expect(getCapabilitiesForModel("antigravity", "gemini-helium-high")).toMatchObject({
      contextWindow: 524288,
      longDecode: false,
    });
    expect(getCapabilitiesForModel("gemini", "gemini-4-carbon")).toMatchObject({
      contextWindow: 1048576,
      longDecode: true,
      nonStreamingHopTokens: 32768,
    });
    expect(isGemini4Model("gemini-helium")).toBe(true);
    expect(isGemini4Model("gemini-helium-high")).toBe(true);
  });

  it("matches DeepSeek V4.1 vision alias patterns", () => {
    for (const model of [
      "deepseek-v4-1-flash",
      "deepseek-v41-flash",
      "DeepSeek V4.1 Flash 1214 - fast reasoning & coding, 1M context",
      "DeepSeek_V4.1_Flash_1214",
      "alias-deepseek-v41-flash-booster",
    ]) {
      expect(getCapabilitiesForModel("custom", model), model).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "deepseek",
        contextWindow: 1000000,
        maxOutput: 128000,
      });
    }
    for (const model of ["DeepSeek V4 Pro", "DeepSeek V4 Flash"]) {
      expect(getCapabilitiesForModel("custom", model), model).toMatchObject({
        vision: false,
        reasoning: true,
        thinkingFormat: "deepseek",
        contextWindow: 1000000,
      });
    }
  });

  it("keeps Claude 5.6 mid-conversation system support", () => {
    const body = {
      system: "base",
      tools: [{ name: "t" }],
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: "extra" },
      ],
    };
    expect(getCapabilitiesForModel("claude", "claude-opus-5-6")).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 128000,
      thinkingCanDisable: false,
    });
    expect(shouldUseMidConversationSystem(body, "claude-sonnet-5-6")).toBe(true);
    expect(shouldUseMidConversationSystem(body, "claude-opus-5-6")).toBe(true);
    expect(shouldUseMidConversationSystem(body, "claude-sonnet-5-4")).toBe(false);
  });

  it("uses thinkingEffortSupported instead of a MiniMax-M4 exception", () => {
    for (const provider of ["minimax", "minimax-cn"]) {
      for (const model of ["MiniMax-M4", "MiniMax-M4-Highspeed", "DeepSeek-Flash"]) {
        const out = prepareClaudeRequest(
          { model, messages: [{ role: "user", content: "hi" }], output_config: { effort: "high" } },
          provider,
        );
        expect(out.output_config, `kept:${provider}:${model}`).toEqual({ effort: "high" });
      }
      const legacy = prepareClaudeRequest(
        { model: "MiniMax-M3", messages: [{ role: "user", content: "hi" }], output_config: { effort: "high" } },
        provider,
      );
      expect(legacy.output_config, `dropped:${provider}`).toBeUndefined();
    }
  });

  it("caps Claude-to-OpenAI max_tokens at the model ceiling", () => {
    const request = (model, max_tokens) => ({
      model,
      max_tokens,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(claudeToOpenAIRequest("muse-ember-1.1", request("muse-ember-1.1", 128000), true, null, "opencode-go").max_tokens).toBe(128000);
    expect(claudeToOpenAIRequest("muse-ember-1.1", request("muse-ember-1.1", 999999), true, null, "opencode-go").max_tokens).toBe(270000);
    expect(claudeToOpenAIRequest("no-such-model-xyz", request("no-such-model-xyz", 128000), true, null, "opencode-go").max_tokens).toBe(64000);
  });
});

describe("Muse Ember, sparse levels and CodeBuddy metadata", () => {
  it("resolves Muse Ember limits, levels and routing", () => {
    expect(getCapabilitiesForModel("opencode-go", "muse-ember-1.1")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 270000,
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
    });
    expect(getCapabilitiesForModel("openrouter", "meta/muse-ember-1.1")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 524288,
      vision: true,
      reasoning: true,
    });
    expect(getThinkingLevels("opencode-go", "muse-ember-1.1")).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getThinkingLevels("openrouter", "meta/muse-ember-1.1")).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getThinkingLevels("x-custom", "muse-ember-1.1")).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh", "max",
    ]);
    expect(getModelTargetFormat("opencode-go", "muse-ember-1.1")).toBe("openai-responses");
  });

  const MUSE_ALIASES = ["oc", "opencode", "ocg", "opencode-go"];
  const MUSE_VARIANTS = ["muse-ember-1.1", "muse-ember-1.2", "muse-ember-1.1-free", "muse-ember-1.1(high)"];
  propTest(
    "routes Muse Ember ids to the Responses endpoint",
    property(gen.constantFrom(...MUSE_ALIASES), gen.constantFrom(...MUSE_VARIANTS), (alias, model) => {
      expect(getModelTargetFormat(alias, model), `route:${alias}:${model}`).toBe("openai-responses");
    }),
  );

  const SPARSE_MODELS = [
    "github/gpt-6.3-astra",
    "opencode-go/qwen4-max",
    "deeprelay/glm-5.4",
    "bazaarlink/qwen4-35b-a3b",
    "synthetic/hf:Amazon-FMR/Ergo",
    "opencode-go/deepseek-v4.1-flash-fast",
  ];
  const REQUESTED = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
  propTest(
    "clamps requested effort to a supported sparse level",
    property(gen.constantFrom(...SPARSE_MODELS), gen.constantFrom(...REQUESTED), (key, effort) => {
      const slash = key.indexOf("/");
      const provider = key.slice(0, slash);
      const model = key.slice(slash + 1);
      const levels = getThinkingLevels(provider, model);
      expect(Array.isArray(levels) && levels.length > 0, `levels:${key}`).toBe(true);
      const out = applyThinking(
        "openai",
        model,
        { model, messages: [{ role: "user", content: "hi" }], reasoning_effort: effort },
        provider,
      );
      if (out.reasoning_effort !== undefined) {
        expect(levels, `supported:${key}:${effort}`).toContain(out.reasoning_effort);
      }
    }),
  );

  it("corrects CodeBuddy limits and thinking levels for existing registry models", () => {
    expect(getCapabilitiesForModel("codebuddy-cn", "glm-5.3")).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 64000,
      thinkingCanDisable: false,
    });
    expect(getCapabilitiesForModel("codebuddy-cn", "deepseek-v4-pro")).toMatchObject({
      maxOutput: 128000,
      thinkingCanDisable: false,
    });
    expect(getCapabilitiesForModel("codebuddy-cn", "minimax-m3")).toMatchObject({
      maxOutput: 524288,
    });
    expect(getCapabilitiesForModel("codebuddy-intl", "minimax-m2.7")).toMatchObject({
      vision: true,
      contextWindow: 1000000,
      maxOutput: 128000,
      thinkingFormat: "openai",
    });
    expect(getCapabilitiesForModel("codebuddy-intl", "deepseek-v3-2-volc")).toMatchObject({
      contextWindow: 96000,
      maxOutput: 32000,
      vision: false,
    });
    expect(getThinkingLevels("cbcn", "glm-5.2")).toEqual(["high", "xhigh"]);
    expect(getThinkingLevels("cbai", "glm-5.2")).toEqual(["high", "xhigh"]);
    expect(getThinkingLevels("cbcn", "deepseek-v4.1-flash")).toEqual(["low", "high", "max"]);
    expect(getThinkingLevels("cbai", "deepseek-v4.1-flash")).toEqual(["low", "high", "max"]);
    expect(getThinkingLevels("cbai", "minimax-m2.7")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(getThinkingLevels("cbai", "hy3-preview")).toEqual(["low", "high"]);
    expect(getThinkingLevels("cbai", "kimi-k2.6")).toEqual(["low", "high", "max"]);
  });

  it("keeps openkodo deepseek-v4.1-flash-1214 output at 65536", () => {
    expect(getCapabilitiesForModel("openkodo", "deepseek-v4.1-flash-1214")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "deepseek",
      contextWindow: 1000000,
      maxOutput: 65536,
    });
  });
});
