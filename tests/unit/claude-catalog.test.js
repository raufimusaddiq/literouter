import { describe, expect, it } from "bun:test";
import {
  catalogListsModel,
  isClaudeCatalogFresh,
  mergeClaudeCatalogModels,
  normalizeInitModels,
  unionClaudeCatalogs,
} from "open-sse/services/claudeCatalog.js";

const model = (id, extra = {}) => ({ id, name: id, ...extra });

describe("claude catalog", () => {
  describe("normalizeInitModels", () => {
    it("keeps id, display name and resolvedModel of each listed model", () => {
      expect(normalizeInitModels([
        { value: "claude-opus-5", displayName: "Claude Opus 5", resolvedModel: "claude-opus-5" },
        { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5" },
      ])).toEqual([
        { id: "claude-opus-5", name: "Claude Opus 5", resolvedModel: "claude-opus-5" },
        { id: "opus", name: "Opus", resolvedModel: "claude-opus-5" },
      ]);
    });

    it("drops the default row, duplicates and rows without a usable id", () => {
      expect(normalizeInitModels([
        { value: "default", displayName: "Default" },
        { value: "claude-opus-5", displayName: "Opus" },
        { value: "claude-opus-5", displayName: "Opus again" },
        { displayName: "No value" },
        null,
      ])).toEqual([{ id: "claude-opus-5", name: "Opus" }]);
    });
  });

  describe("mergeClaudeCatalogModels", () => {
    it("marks saved models no account lists as hidden instead of deleting them", () => {
      const merged = mergeClaudeCatalogModels(
        [model("claude-fable-5"), model("claude-opus-5")],
        [model("claude-opus-5")],
      );
      expect(merged).toEqual([
        model("claude-fable-5", { hidden: true }),
        model("claude-opus-5", { hidden: false }),
      ]);
    });

    it("keeps a saved context window when the fresh row does not report one", () => {
      const merged = mergeClaudeCatalogModels(
        [model("claude-opus-5", { contextWindow: 1000000 })],
        [model("claude-opus-5")],
      );
      expect(merged[0].contextWindow).toBe(1000000);
    });

    it("lets a fresh context window replace the saved one", () => {
      const merged = mergeClaudeCatalogModels(
        [model("claude-opus-5", { contextWindow: 200000 })],
        [model("claude-opus-5", { contextWindow: 1000000 })],
      );
      expect(merged[0].contextWindow).toBe(1000000);
    });
  });

  describe("catalogListsModel", () => {
    const catalog = {
      models: [
        model("claude-opus-5"),
        model("opus", { resolvedModel: "claude-opus-5" }),
        model("claude-fable-5-2[1m]", { resolvedModel: "claude-fable-5-2" }),
        model("claude-sonnet-5", { hidden: true }),
      ],
    };

    it.each([
      ["claude-opus-5", true],
      ["opus", true],
      ["claude-fable-5-2", true],
      ["claude-fable-5-2[1m]", true],
      ["claude-sonnet-5", false],
      ["claude-ghost", false],
    ])("answers %s listed=%s", (modelId, listed) => {
      expect(catalogListsModel(catalog, modelId)).toBe(listed);
    });

    it("does not count an empty or missing catalog", () => {
      expect(catalogListsModel({ models: [] }, "claude-opus-5")).toBe(false);
      expect(catalogListsModel(null, "claude-opus-5")).toBe(false);
    });
  });

  describe("unionClaudeCatalogs", () => {
    it("maps an alias row onto the one canonical entry of its resolved model", () => {
      const union = unionClaudeCatalogs([
        { models: [model("claude-opus-5", { name: "Claude Opus 5" }), model("opus", { name: "Opus", resolvedModel: "claude-opus-5" })] },
      ]);
      expect(union).toHaveLength(1);
      expect(union[0]).toMatchObject({ id: "claude-opus-5", name: "Claude Opus 5" });
    });

    it("merges accounts so a model any account lists is not deprecated", () => {
      const union = unionClaudeCatalogs([
        { models: [model("claude-opus-5", { hidden: true })] },
        { models: [model("claude-opus-5", { name: "Claude Opus 5" })] },
      ]);
      expect(union).toHaveLength(1);
      expect(union[0].deprecated).toBeUndefined();
      expect(union[0].name).toBe("Claude Opus 5");
    });

    it("marks a model deprecated when no account lists it and keeps a reported context window", () => {
      const union = unionClaudeCatalogs([
        { models: [model("claude-fable-5", { hidden: true })] },
        { models: [model("claude-sonnet-5", { contextWindow: 1000000 })] },
      ]);
      const fable = union.find((entry) => entry.id === "claude-fable-5");
      const sonnet = union.find((entry) => entry.id === "claude-sonnet-5");
      expect(fable.deprecated).toBe(true);
      expect(sonnet.deprecated).toBeUndefined();
      expect(sonnet.contextWindow).toBe(1000000);
    });
  });

  describe("isClaudeCatalogFresh", () => {
    it("is fresh only inside the ten-minute window", () => {
      const now = Date.now();
      expect(isClaudeCatalogFresh({ fetchedAt: new Date(now - 60_000).toISOString() }, now)).toBe(true);
      expect(isClaudeCatalogFresh({ fetchedAt: new Date(now - 11 * 60_000).toISOString() }, now)).toBe(false);
      expect(isClaudeCatalogFresh(null, now)).toBe(false);
      expect(isClaudeCatalogFresh({}, now)).toBe(false);
    });
  });
});