import { json, nextUrl } from "@/server/http.js";
import { getClaudeLogin } from "@/lib/claudeAgent/login.js";

export async function GET(request) {
  const connectionId = nextUrl(request).searchParams.get("connectionId");
  const view = connectionId ? getClaudeLogin(connectionId) : null;
  return json(view ?? { found: false });
}