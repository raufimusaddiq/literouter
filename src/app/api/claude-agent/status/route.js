import { json } from "@/server/http.js";
import { getInstallInfo, getInstallLogTail, isInstalling, INSTALL_LOG_TAIL_LINES } from "@/lib/claudeAgent/install.js";

export async function GET() {
  try {
    return json({ ...getInstallInfo(), installing: isInstalling(), logTail: getInstallLogTail(INSTALL_LOG_TAIL_LINES) });
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 500 });
  }
}