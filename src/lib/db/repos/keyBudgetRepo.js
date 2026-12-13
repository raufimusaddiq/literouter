import { getAdapter } from "../driver.js";
import { BUDGET_PERIODS } from "@/shared/utils/keyBudget.js";
import { limitPeriodKey } from "@/shared/utils/keyLimits.js";

const pending = globalThis.__liteRouterBudgetPending ??= new Map();

const pad = (n) => String(n).padStart(2, "0");

export function budgetWindow(period, ts = Date.now()) {
  const d = new Date(ts);
  const month = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  return period === "month" ? month : `${month}-${pad(d.getUTCDate())}`;
}

export function budgetResetsAt(period, ts = Date.now()) {
  const d = new Date(ts);
  const start = period === "month"
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return new Date(start).toISOString();
}

const slotKey = (keyId, window) => `${keyId}\u0000${window}`;
const LIMIT_RESETS = ["never", "daily", "weekly", "monthly"];

export function limitWindows(ts = Date.now()) {
  const now = new Date(ts);
  return LIMIT_RESETS.map((reset) => limitPeriodKey(reset, now));
}

function pendingSlot(keyId, window) {
  let slot = pending.get(slotKey(keyId, window));
  if (!slot) {
    slot = { tokens: 0, cost: 0 };
    pending.set(slotKey(keyId, window), slot);
  }
  return slot;
}

export function noteBudgetSpend({ keyId, tokens, cost, ts = Date.now() }) {
  for (const period of BUDGET_PERIODS) {
    const slot = pendingSlot(keyId, budgetWindow(period, ts));
    slot.tokens += tokens || 0;
    slot.cost += cost || 0;
  }
}

export function noteLimitSpend({ keyId, tokens, cost, ts = Date.now() }) {
  for (const window of limitWindows(ts)) {
    const slot = pendingSlot(keyId, window);
    slot.tokens += tokens || 0;
    slot.cost += cost || 0;
  }
}

export function settleBudgetSpend(entries) {
  for (const entry of entries) {
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) continue;
    if (entry.budgetKeyId) {
      for (const period of BUDGET_PERIODS) {
        const key = slotKey(entry.budgetKeyId, budgetWindow(period, ts));
        const slot = pending.get(key);
        if (!slot) continue;
        slot.tokens = Math.max(0, slot.tokens - (entry.budgetTokens || 0));
        slot.cost = Math.max(0, slot.cost - (entry.budgetCost || 0));
        if (slot.tokens === 0 && slot.cost === 0) pending.delete(key);
      }
    }
    if (!entry.limitKeyId) continue;
    for (const window of limitWindows(ts)) {
      const key = slotKey(entry.limitKeyId, window);
      const slot = pending.get(key);
      if (!slot) continue;
      slot.tokens = Math.max(0, slot.tokens - (entry.budgetTokens || 0));
      slot.cost = Math.max(0, slot.cost - (entry.budgetCost || 0));
      if (slot.tokens === 0 && slot.cost === 0) pending.delete(key);
    }
  }
}

export function addBudgetSpend(db, entry) {
  const ts = Date.parse(entry.timestamp);
  if (!Number.isFinite(ts)) return;
  if (entry.budgetKeyId) {
    for (const period of BUDGET_PERIODS) {
      db.run(
        `INSERT INTO apiKeyBudgetSpend(keyId, window, tokens, cost) VALUES(?, ?, ?, ?)
         ON CONFLICT(keyId, window) DO UPDATE SET tokens = tokens + excluded.tokens, cost = cost + excluded.cost`,
        [entry.budgetKeyId, budgetWindow(period, ts), entry.budgetTokens || 0, entry.budgetCost || 0]
      );
    }
  }
  if (entry.limitKeyId) {
    for (const window of limitWindows(ts)) {
      db.run(
        `INSERT INTO apiKeyBudgetSpend(keyId, window, tokens, cost) VALUES(?, ?, ?, ?)
         ON CONFLICT(keyId, window) DO UPDATE SET tokens = tokens + excluded.tokens, cost = cost + excluded.cost`,
        [entry.limitKeyId, window, entry.budgetTokens || 0, entry.budgetCost || 0]
      );
    }
  }
}

export function pruneBudgetSpend(db, now = Date.now()) {
  const d = new Date(now);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  const month = `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}`;
  db.run(`DELETE FROM apiKeyBudgetSpend WHERE length(window) = 7 AND window < ?`, [month]);
  db.run(`DELETE FROM apiKeyBudgetSpend WHERE length(window) > 7 AND window < ?`, [`${month}-01`]);
  db.run(`DELETE FROM apiKeyBudgetSpend WHERE window LIKE 'daily:%' AND window < ?`, [limitPeriodKey("daily", d)]);
  db.run(`DELETE FROM apiKeyBudgetSpend WHERE window LIKE 'weekly:%' AND window < ?`, [limitPeriodKey("weekly", d)]);
  db.run(`DELETE FROM apiKeyBudgetSpend WHERE window LIKE 'monthly:%' AND window < ?`, [limitPeriodKey("monthly", d)]);
}

export async function getLimitSpend(keyId, reset, now = Date.now()) {
  const db = await getAdapter();
  const window = limitPeriodKey(reset, new Date(now));
  if (!window) return { tokens: 0, cost: 0 };
  const row = db.get(`SELECT tokens, cost FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`, [keyId, window]);
  const slot = pending.get(slotKey(keyId, window));
  return {
    tokens: (row?.tokens || 0) + (slot?.tokens || 0),
    cost: (row?.cost || 0) + (slot?.cost || 0),
  };
}

export async function getBudgetSpend(keyId, period, now = Date.now()) {
  const db = await getAdapter();
  const window = budgetWindow(period, now);
  const row = db.get(`SELECT tokens, cost FROM apiKeyBudgetSpend WHERE keyId = ? AND window = ?`, [keyId, window]);
  const slot = pending.get(slotKey(keyId, window));
  return {
    tokens: (row?.tokens || 0) + (slot?.tokens || 0),
    cost: (row?.cost || 0) + (slot?.cost || 0),
    resetsAt: budgetResetsAt(period, now),
  };
}

export function _resetBudgetPending() {
  pending.clear();
}

export function clearBudgetSpend(keyId) {
  const prefix = `${keyId}\u0000`;
  for (const key of pending.keys()) if (key.startsWith(prefix)) pending.delete(key);
}
