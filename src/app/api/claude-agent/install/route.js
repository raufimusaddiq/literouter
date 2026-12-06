import { json } from "@/server/http.js";
import { installClaudeAgent } from "@/lib/claudeAgent/install.js";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    return json(await installClaudeAgent({ force: body?.force === true }));
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 500 });
  }
}