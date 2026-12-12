import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import PROVIDERS from "../../open-sse/providers/registry/index.js";
import { resolveProviderAlias } from "../../open-sse/services/model.js";

const ENTRY = gen.constantFrom(...PROVIDERS);

describe("provider registry entries", () => {
  propTest(
    "every provider declares an id, a name and a transport",
    property(ENTRY, (provider) => {
      expect(typeof provider.id === "string" && provider.id.length > 0, "id").toBe(true);
      expect(typeof provider.display?.name === "string" && provider.display.name.length > 0, `name:${provider.id}`).toBe(true);
      const transport = provider.transport;
      expect(Boolean(transport) && typeof transport === "object", `transport:${provider.id}`).toBe(true);
      const urls = transport.baseUrls ?? (transport.baseUrl ? [transport.baseUrl] : []);
      expect(urls.every((url) => /^https?:\/\//.test(url)), `url-shape:${provider.id}`).toBe(true);
    }),
  );

  propTest(
    "no provider id is declared twice",
    property(ENTRY, (provider) => {
      expect(PROVIDERS.filter((other) => other.id === provider.id).length, `unique:${provider.id}`).toBe(1);
    }),
  );

  propTest(
    "every alias and id resolves back to its provider",
    property(ENTRY, (provider) => {
      if (!provider.alias) return;
      expect(resolveProviderAlias(provider.alias), `alias:${provider.alias}`).toBe(provider.id);
      expect(resolveProviderAlias(provider.id), `id:${provider.id}`).toBe(provider.id);
    }),
  );
});
