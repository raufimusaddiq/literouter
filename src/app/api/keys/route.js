import { json } from "@/server/http.js";
import { getApiKeys, createApiKey, updateApiKey } from "@/lib/localDb";
import { getApiKeyPeriodUsage } from "@/lib/db/repos/apiKeysRepo.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { getBudgetSpend } from "@/lib/db/repos/keyBudgetRepo.js";
import { keyLimitStatus, validateKeyLimitInput, validateKeyProfileInput } from "@/shared/utils/keyLimits.js";

export async function GET() {
  try {
    const keys = await getApiKeys();
    const withSpend = await Promise.all(keys.map(async (key) => {
      const entry = key.budget ? { ...key, budgetUsage: await getBudgetSpend(key.id, key.budget.period) } : key;
      const usage = key.limit ? await getApiKeyPeriodUsage(key, key.limit.reset) : null;
      return { ...entry, limitStatus: keyLimitStatus(key, usage) };
    }));
    return json({ keys: withSpend });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    if (body?.name === undefined) {
      return json({ error: "Name is required" }, { status: 400 });
    }

    const profile = validateKeyProfileInput(body);
    if (!profile.ok) return json({ error: profile.error }, { status: 400 });

    const limits = validateKeyLimitInput(body);
    if (!limits.ok) return json({ error: limits.error }, { status: 400 });

    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(profile.value.name, machineId, limits.value);
    if (profile.value.note) await updateApiKey(apiKey.id, { note: profile.value.note });

    return json({
      key: apiKey.key,
      name: apiKey.name,
      note: profile.value.note || null,
      id: apiKey.id,
      machineId: apiKey.machineId,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return json({ error: "Failed to create key" }, { status: 500 });
  }
}
