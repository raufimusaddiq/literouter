import { json } from "@/server/http.js";
import { getInstallInfo } from "@/lib/claudeAgent/install.js";

export async function GET() {
  return json(getInstallInfo());
}