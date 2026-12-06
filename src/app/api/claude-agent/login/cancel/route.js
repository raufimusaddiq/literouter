import { json } from "@/server/http.js";
import { cancelClaudeLogin } from "@/lib/claudeAgent/login.js";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const view = cancelClaudeLogin(body?.connectionId);
    if (!view) return json({ error: "No login job is running" }, { status: 409 });
    return json(view);
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 400 });
  }
}