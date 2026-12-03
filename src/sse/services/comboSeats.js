import { getComboByName } from "@/lib/db/index.js";

const TTL_MS = 5000;
let cache = null;

export function fanOutSeats(seats, availableIds, comboNames = new Set()) {
  const out = [];
  for (const seat of seats) {
    if (typeof seat !== "string" || seat.includes("/") || comboNames.has(seat)) {
      out.push(seat);
      continue;
    }
    const matches = availableIds.filter((id) => id.endsWith(`/${seat}`));
    out.push(...(matches.length ? matches : [seat]));
  }
  return [...new Set(out)];
}

async function availableModelIds() {
  if (cache && cache.expiresAt > Date.now()) return cache.ids;
  const { buildModelsList } = await import("@/app/api/v1/models/route.js");
  const list = await buildModelsList(["llm"], { skipDynamicFetch: true });
  const ids = list.filter((m) => m.owned_by !== "combo").map((m) => m.id);
  cache = { ids, expiresAt: Date.now() + TTL_MS };
  return ids;
}

export async function expandComboSeats(seats) {
  if (!Array.isArray(seats) || seats.length === 0) return [];
  const bare = seats.filter((seat) => typeof seat === "string" && !seat.includes("/"));
  if (bare.length === 0) return [...seats];

  const comboNames = new Set();
  for (const seat of bare) {
    if (await getComboByName(seat, { clone: false })) comboNames.add(seat);
  }
  return fanOutSeats(seats, await availableModelIds(), comboNames);
}
