import { describe, expect, it } from "bun:test";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { modelKind } from "../../open-sse/providers/models/schema.js";
import { resolveProviderAlias } from "../../open-sse/services/model.js";
import { getProviderAlias } from "../../src/shared/constants/providers.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";

describe("SubQ native provider", () => {
  it("registers the chat, Responses and System One transports", () => {
    expect(PROVIDERS.subq).toMatchObject({
      format: "openai",
      baseUrl: "https://api.subq.ai/v1/chat/completions",
      validateUrl: "https://api.subq.ai/v1/models",
      systemOneTransport: { baseUrl: "https://api.subq.ai/v1/systemone" },
    });
    expect(PROVIDERS.subq.transports.map((transport) => transport.baseUrl)).toEqual([
      "https://api.subq.ai/v1/chat/completions",
      "https://api.subq.ai/v1/responses",
    ]);
  });

  it("exposes Savant as a chat model and Snap as a decision model", () => {
    const models = getModelsByProviderId("subq");
    const savant = models.find((model) => model.id === "subq-savant-1.4");
    expect(savant).toMatchObject({ noSamplingControls: true });
    expect(modelKind(savant)).toBe("llm");
    expect(models.find((model) => model.id === "subq-snap-1.3")).toMatchObject({ kind: "systemone" });
  });

  it("resolves the subquadratic alias without claiming an existing compatible prefix", () => {
    expect(resolveProviderAlias("subq")).toBe("subq");
    expect(resolveProviderAlias("subquadratic")).toBe("subq");
    expect(resolveProviderAlias("sq")).toBe("sq");
    expect(getProviderAlias("subq")).toBe("subq");
  });

  it("offers only Savant's low/high/max reasoning effort", () => {
    expect(getThinkingLevels("subq", "subq-savant-1.4")).toEqual(["low", "high", "max"]);
  });
});
