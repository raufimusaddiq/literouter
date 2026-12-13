import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { TYPED_KINDS, buildStandardProviderModels } from "../../src/shared/utils/selectableModels.js";

const ALIAS = "cloudflare-ai";
const model = (id, kind, name = id) => ({ providerAlias: ALIAS, id, kind, name });

function pick(kindFilter, options = {}) {
  return buildStandardProviderModels({
    alias: ALIAS,
    hardcodedModels: [],
    customModels: [],
    modelAliases: {},
    kindFilter,
    ...options,
  });
}

describe("typed custom model selection", () => {
  it("reduces typed kinds to systemone", () => {
    expect([...TYPED_KINDS]).toEqual(["systemone"]);
  });

  it("keeps the registration matching the typed kind when chat uses the same id", () => {
    const models = pick("systemone", {
      customModels: [model("custom", "llm", "Custom Chat"), model("custom", "systemone", "Custom Typed")],
    });

    expect(models).toEqual([
      { id: "custom", name: "Custom Typed", value: `${ALIAS}/custom`, kind: "systemone", isCustom: true },
    ]);
  });

  it("keeps typed registrations when an untyped catalog model or alias shares the id", () => {
    const models = pick("systemone", {
      hardcodedModels: [{ id: "shared", name: "Catalog Chat" }],
      modelAliases: { aliased: `${ALIAS}/aliased` },
      customModels: [model("shared", "systemone"), model("aliased", "systemone")],
    });

    expect(models.map((item) => item.id)).toEqual(["shared", "aliased"]);
    expect(models.every((item) => item.kind === "systemone")).toBe(true);
  });

  it("keeps the systemone catalog model and drops chat-only entries", () => {
    const models = pick("systemone", {
      hardcodedModels: [
        { id: "snap", name: "Snap", kind: "systemone" },
        { id: "chat", name: "Chat" },
      ],
    });

    expect(models).toEqual([{ id: "snap", name: "Snap", value: `${ALIAS}/snap`, kind: "systemone" }]);
  });

  it("preserves catalog and alias precedence in the chat picker", () => {
    const models = pick(null, {
      hardcodedModels: [{ id: "shared", name: "Catalog Chat" }],
      modelAliases: { aliased: `${ALIAS}/aliased` },
      customModels: [model("shared", "systemone"), model("aliased", "systemone"), model("vision", "systemone")],
    });

    expect(models.map((item) => item.name)).toEqual(["Catalog Chat", "aliased", "vision"]);
  });

  const ID = gen.constantFrom("shared", "aliased", "custom", "snap");
  const KIND = gen.constantFrom("llm", "systemone", null);
  const ROW = gen.tuple(ID, KIND);

  propTest(
    "typed selection emits unique routing values with the requested kind",
    property(gen.array(ROW, { minLength: 1, maxLength: 8 }), (rows) => {
      const models = pick("systemone", {
        hardcodedModels: rows.map(([id, kind]) => ({ id, name: id, kind })),
        customModels: rows.map(([id, kind]) => model(id, kind)),
      });
      const values = models.map((item) => item.value);
      expect(new Set(values).size, `unique:${values.join(",")}`).toBe(values.length);
      expect(models.every((item) => item.kind === "systemone"), "kind").toBe(true);
    }),
  );
});
