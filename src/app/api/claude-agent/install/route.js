import { json } from "@/server/http.js";
import { installClaudeAgent } from "@/lib/claudeAgent/install.js";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const version = typeof body?.version === "string" ? body.version : undefined;
    return json(await installClaudeAgent({ version, force: body?.force === true }));
  } catch (error) {
    const status = error.code === "INVALID_VERSION" ? 400 : 500;
    return json({ error: error.message, code: error.code || null }, { status });
  }
}