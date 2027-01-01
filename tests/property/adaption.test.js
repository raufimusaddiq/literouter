import { describe, expect, it } from "bun:test";
import adaption from "../../open-sse/providers/registry/adaption.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getProviderIconSrc } from "../../src/shared/utils/providerIcon.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { parseModel, resolveProviderAlias } from "../../open-sse/services/model.js";

describe("adaption registry entry", () => {
  it("maps the three Adaption wires onto the transport lanes", () => {
    expect(PROVIDERS.adaption.transports.map((t) => t.format))
      .toEqual(["openai", "claude", "openai-responses"]);
    expect(resolveTransport("adaption", "openai").baseUrl)
      .toBe("https://api.prod.adaptionlabs.ai/api/v1/chat/completions");
    expect(resolveTransport("adaption", "claude").baseUrl)
      .toBe("https://api.prod.adaptionlabs.ai/api/v1/messages");
    expect(resolveTransport("adaption", "openai-responses").baseUrl)
      .toBe("https://api.prod.adaptionlabs.ai/api/v1/responses");
    expect(resolveTransport("adaption", "claude").auth).toMatchObject({
      header: "Authorization",
      scheme: "bearer",
    });
  });

  it("validates keys against the hosted model list and passes stacks through", () => {
    expect(adaption.transport.validateUrl).toBe("https://api.prod.adaptionlabs.ai/api/v1/models");
    expect(adaption.passthroughModels).toBe(true);
    expect(parseModel("adaption/stack/support-assistant")).toMatchObject({
      provider: "adaption",
      model: "stack/support-assistant",
    });
    expect(parseModel("adp/glm-5.2")).toMatchObject({
      provider: "adaption",
      model: "glm-5.2",
      providerAlias: "adp",
    });
  });

  it("resolves the alias and serves the logo", () => {
    expect(resolveProviderAlias("adp")).toBe("adaption");
    expect(getProviderIconSrc("adaption")).toBe("/providers/adaption.png");
  });

  it("seeds the hosted catalogue with published limits and rates", () => {
    const ids = adaption.models.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROVIDER_MODELS.adaption.length).toBe(ids.length);
    for (const id of ids) {
      expect(getCapabilitiesForModel("adaption", id).contextWindow, id).toBeGreaterThan(0);
      expect(getPricingForModel("adaption", id), id).toBeTruthy();
    }
    expect(getPricingForModel("adaption", "qwen4-35b-a3b")).toMatchObject({
      input: 0.06,
      output: 0.36,
      cached: 0.003,
    });
    expect(getCapabilitiesForModel("adaption", "glm-5.2")).toMatchObject({
      contextWindow: 786432,
      maxOutput: 786432,
      vision: false,
    });
    expect(getCapabilitiesForModel("adaption", "deepseek-v4.1-flash-1017").maxOutput).toBe(1048576);
  });

  it("sends reasoning_effort on the Chat Completions wire instead of an unsupported thinking field", () => {
    const chat = applyThinking("openai", "deepseek-v4.1-flash-1017", { reasoning_effort: "high" }, "adaption");
    expect(chat.reasoning_effort).toBe("high");
    expect(chat.thinking).toBeUndefined();
    expect(chat.enable_thinking).toBeUndefined();
    const responses = applyThinking("openai-responses", "deepseek-v4.1-flash-1017", { reasoning_effort: "max" }, "adaption");
    expect(responses.reasoning).toMatchObject({ effort: "max" });
    expect(responses.thinking).toBeUndefined();
    const claude = applyThinking("claude", "glm-5.3-flash", { reasoning_effort: "high" }, "adaption");
    expect(claude.reasoning_effort).toBe("high");
    expect(claude.thinking).toBeUndefined();
  });

  it("emits reasoning_effort none for disabled reasoning and passes generic levels through", () => {
    const chatOff = applyThinking("openai", "glm-5.3-flash", { reasoning_effort: "none" }, "adaption");
    expect(chatOff.reasoning_effort).toBe("none");
    expect(chatOff.thinking).toBeUndefined();
    const claudeOff = applyThinking("claude", "glm-5.2", { reasoning_effort: "none" }, "adaption");
    expect(claudeOff.reasoning_effort).toBe("none");
    expect(claudeOff.thinking).toBeUndefined();
    const responsesOff = applyThinking("openai-responses", "deepseek-v4.1-flash-1017", { reasoning_effort: "none" }, "adaption");
    expect(responsesOff.reasoning).toMatchObject({ effort: "none" });
    expect(responsesOff.thinking).toBeUndefined();
    const generic = applyThinking("openai", "gemma-4-31b-it", { reasoning_effort: "medium" }, "adaption");
    expect(generic.reasoning_effort).toBe("medium");
  });
});
