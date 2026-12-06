import { json } from "@/server/http.js";
import { getInstallInfo, getInstallLogTail, isInstalling } from "@/lib/claudeAgent/install.js";

export async function GET() {
  return json({ ...getInstallInfo(), installing: isInstalling(), logTail: getInstallLogTail() });
}