import { getComboByName, getModelAliases } from "@/lib/db/index.js";

const TTL_MS = 5000;
let cache = null;
let inflight = null;

export function fanOutSeats(seats, availableIds, comboNames = new Set(), aliases = {}) {
  const out = [];
  for (const seat of seats) {
    if (typeof seat !== "string" || seat.includes("/") || comboNames.has(seat) || Object.hasOwn(aliases, seat)) {
      out.push(seat);
      continue;
    }
    const matches = availableIds.filter((id) => id.endsWith(`/${seat}`));
    out.push(...(matches.length ? matches : [seat]));
  }
  return [...new Set(out)];
}

function loadModelIds() {
  inflight ??= (async () => {
    const { buildModelsList } = await import("@/app/api/v1/models/route.js");
    const list = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const ids = list.filter((m) => m.owned_by !== "combo").map((m) => m.id);
    cache = { ids, expiresAt: Date.now() + TTL_MS };
    return ids;
  })().finally(() => { inflight = null; });
  return inflight;
}

async function availableModelIds() {
  if (cache && cache.expiresAt > Date.now()) return cache.ids;
  return loadModelIds();
}

export async function expandComboSeats(seats) {
  if (!Array.isArray(seats) || seats.length === 0) return [];
  const bare = seats.filter((seat) => typeof seat === "string" && !seat.includes("/"));
  if (bare.length === 0) return [...seats];

  const [aliases, comboNames] = await Promise.all([
    getModelAliases({ clone: false }),
    Promise.all(bare.map(async (seat) => (await getComboByName(seat, { clone: false }) ? seat : null))),
  ]);
  let ids = [];
  try {
    ids = await availableModelIds();
  } catch {
    return [...seats];
  }
  return fanOutSeats(seats, ids, new Set(comboNames.filter(Boolean)), aliases || {});
}
