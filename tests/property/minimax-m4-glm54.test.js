import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";

const DIRECT_MINIMAX = ["minimax", "minimax-cn"];
const M4 = "MiniMax-M4";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

describe("MiniMax M4 direct API", () => {
  propTest(
    "both direct catalogs list M4 with its limits, levels and pricing",
    property(gen.constantFrom(...DIRECT_MINIMAX), (provider) => {
      expect(getModelsByProviderId(provider).map((model) => model.id), `listed:${provider}`).toContain(M4);
      expect(getCapabilitiesForModel(provider, M4), `caps:${provider}`).toMatchObject({
        tools: true,
        vision: true,
        contextWindow: 1000000,
        maxOutput: 262144,
      });
      expect(getThinkingLevels(provider, M4), `levels:${provider}`).toEqual(EFFORTS);
      expect(getPricingForModel(provider, M4), `pricing:${provider}`).toMatchObject(
        provider === "minimax-cn"
          ? { input: 0.7491, output: 2.9963, cached: 0.0449 }
          : { input: 0.8, output: 3.1, cached: 0.05 },
      );
    }),
  );

  propTest(
    "M4 keeps its effort on both wires while older MiniMax drops output_config",
    property(
      gen.constantFrom(...DIRECT_MINIMAX),
      gen.constantFrom(...EFFORTS),
      (provider, effort) => {
        const messages = [{ role: "user", content: "Hi" }];
        const body = { model: M4, messages, max_tokens: 262144, reasoning_effort: effort };
        const chat = applyThinking("openai", M4, { ...body }, provider);
        expect(chat.reasoning_effort, `chat:${provider}:${effort}`).toBe(effort);
        const sent = prepareClaudeRequest(applyThinking("claude", M4, { ...body }, provider), provider);
        expect(sent.output_config?.effort, `claude:${provider}:${effort}`).toBe(effort);
        expect(sent.max_tokens, `tokens:${provider}`).toBe(262144);
        const legacy = prepareClaudeRequest(
          { model: "MiniMax-M3", messages, output_config: { effort } },
          provider,
        );
        expect(legacy.output_config, `legacy:${provider}`).toBeUndefined();
      },
    ),
  );
});

describe("GLM-5.4 capabilities", () => {
  it("accepts image, video and document input on every wire", () => {
    for (const provider of ["glm", "glm-cn", "openkodo"]) {
      expect(getCapabilitiesForModel(provider, "glm-5.4"), `caps:${provider}`).toMatchObject({
        vision: true,
        videoInput: true,
        pdf: true,
        contextWindow: 1048576,
        maxOutput: 131072,
      });
    }
  });

  it("leaves the GLM-5 catch-all unchanged", () => {
    expect(getCapabilitiesForModel("glm", "glm-5")).toMatchObject({
      contextWindow: 200000,
      maxOutput: 128000,
    });
    expect(getCapabilitiesForModel("glm", "glm-5").vision).toBe(false);
  });
});
