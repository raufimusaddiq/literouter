import { json } from "@/server/http.js";
import { installClaudeAgent } from "@/lib/claudeAgent/install.js";

export async function POST() {
  try {
    return json(await installClaudeAgent());
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 500 });
  }
}