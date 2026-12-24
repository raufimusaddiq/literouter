import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { sortProviderCards } from "../../src/web/pages/dashboard/providers/utils.js";

const CARD = gen.record({
  name: gen.constantFrom("Alpha", "Beta", "Gamma", "Delta", "Omega"),
  priority: gen.int({ min: 0, max: 30 }),
  noAuth: gen.bool(),
  allDisabled: gen.bool(),
  hasActiveConnection: gen.bool(),
});

const isReady = ({ info, stats }) => !stats.allDisabled && Boolean(info.noAuth || stats.hasActiveConnection);

describe("provider card order", () => {
  it("ranks connected and ready providers before disabled, unhealthy and unconfigured providers", () => {
    const card = (name, priority, stats = {}, noAuth = false) => ({ info: { name, priority, noAuth }, stats });
    const providers = [
      card("Unconfigured", 0),
      card("Disabled", 1, { allDisabled: true, connected: 1 }),
      card("Unhealthy", 1, { total: 1, connected: 1, hasActiveConnection: false }),
      card("Zulu connected", 20, { hasActiveConnection: true }),
      card("Alpha ready", 20, {}, true),
      card("Priority connected", 10, { hasActiveConnection: true }),
    ];
    expect(sortProviderCards(providers).map(({ info }) => info.name)).toEqual([
      "Priority connected", "Alpha ready", "Zulu connected", "Unconfigured", "Disabled", "Unhealthy",
    ]);
    expect(providers[0].info.name).toBe("Unconfigured");
  });

  propTest(
    "sorting is a stable partition by readiness, priority and name",
    property(gen.array(CARD, { minLength: 0, maxLength: 20 }), (rows) => {
      const cards = rows.map((row) => ({
        info: { name: row.name, priority: row.priority, noAuth: row.noAuth },
        stats: { allDisabled: row.allDisabled, hasActiveConnection: row.hasActiveConnection },
      }));
      const before = cards.map(({ info }) => info.name);
      const sorted = sortProviderCards(cards);
      expect(sorted).toHaveLength(cards.length);
      expect(new Set(sorted).size).toBe(cards.length);
      for (const card of cards) expect(sorted).toContain(card);
      expect(cards.map(({ info }) => info.name)).toEqual(before);
      const flags = sorted.map(isReady);
      expect(flags).toEqual([...flags].sort((a, b) => Number(b) - Number(a)));
      for (let i = 1; i < sorted.length; i += 1) {
        if (isReady(sorted[i - 1]) !== isReady(sorted[i])) continue;
        expect(sorted[i - 1].info.priority).toBeLessThanOrEqual(sorted[i].info.priority);
        if (sorted[i - 1].info.priority === sorted[i].info.priority) {
          expect((sorted[i - 1].info.name || "").localeCompare(sorted[i].info.name || "")).toBeLessThanOrEqual(0);
        }
      }
    }),
  );
});
