import { describe, expect, it } from "bun:test";

const { buildProviderHeader, groupModelsByAlias, fetchModelsByAlias } = require("../src/cli/menus/providers");

const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("provider menu model header", () => {
  it("groups the server's models under their routed alias", () => {
    const grouped = groupModelsByAlias([
      { routedModel: "cc/model-a", model: "model-a" },
      { routedModel: "cc/model-b", model: "model-b" },
      { routedModel: "broken" },
    ]);

    expect(grouped).toEqual({
      cc: ["model-a", "model-b"],
    });
  });

  it("labels the models of the selected provider with its alias", () => {
    const grouped = groupModelsByAlias([{ routedModel: "cc/model-a", model: "model-a" }]);

    expect(strip(buildProviderHeader("claude", grouped))).toBe(
      "Alias: cc\nModels: cc/model-a"
    );
  });

  it("shows five models and counts the remaining ones", () => {
    const models = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ routedModel: `cc/${id}`, model: id }));

    expect(strip(buildProviderHeader("claude", groupModelsByAlias(models)))).toContain(
      "Models: cc/a, cc/b, cc/c, cc/d, cc/e (+2 more)"
    );
  });

  it("says the server is not running when the models request fails", async () => {
    const api = require("../src/cli/api/client");
    const original = api.getModels;
    api.getModels = async () => ({ success: false, error: "Request timeout" });
    try {
      expect(strip(buildProviderHeader("claude", await fetchModelsByAlias()))).toContain(
        "Unavailable (server not running)"
      );
    } finally {
      api.getModels = original;
    }
  });

  it("says no models are configured when the server returns none for the provider", () => {
    expect(strip(buildProviderHeader("claude", {}))).toContain("No models configured");
  });
});
