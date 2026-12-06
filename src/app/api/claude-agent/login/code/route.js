import { json } from "@/server/http.js";
import { submitClaudeLoginCode } from "@/lib/claudeAgent/login.js";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const code = String(body?.code ?? "").trim();
    if (!code) return json({ error: "A code is required" }, { status: 400 });
    const view = submitClaudeLoginCode(body?.connectionId, code);
    if (!view) return json({ error: "No login job is running" }, { status: 409 });
    return json(view);
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 400 });
  }
}