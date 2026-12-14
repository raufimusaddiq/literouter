import { json } from "@/server/http.js";
import { getLatestSdkInfo, installClaudeAgent, TESTED } from "@/lib/claudeAgent/install.js";
import { isLocalOperator } from "@/server/guard.js";

async function isOfferedVersion(version) {
  if (version === TESTED.highest) return true;
  return version === (await getLatestSdkInfo())?.latest;
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const version = body?.version ?? undefined;
    if (version !== undefined && !(await isLocalOperator(request)) && !(await isOfferedVersion(version))) {
      return json({ error: "Remote installs are limited to the tested or latest version" }, { status: 403 });
    }
    return json(await installClaudeAgent({ version, force: body?.force === true }));
  } catch (error) {
    const status = error.code === "INVALID_VERSION" ? 400 : 500;
    return json({ error: error.message, code: error.code || null }, { status });
  }
}