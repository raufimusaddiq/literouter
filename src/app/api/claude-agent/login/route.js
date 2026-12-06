import { json } from "@/server/http.js";
import { startClaudeLogin } from "@/lib/claudeAgent/login.js";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    return json(await startClaudeLogin({ connectionId: body?.connectionId ?? null, mode: body?.mode }));
  } catch (error) {
    const status = error.code === "NOT_FOUND" ? 404 : error.code === "PROXY_REQUIRED" ? 502 : 400;
    return json({ error: error.message, code: error.code || null }, { status });
  }
}