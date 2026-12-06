import { json } from "@/server/http.js";
import { getInstallInfo, getInstallLogTail, isInstalling, getLatestSdkInfo, chosenVersion, compareVersions, INSTALL_LOG_TAIL_LINES, TESTED } from "@/lib/claudeAgent/install.js";

export async function GET() {
  try {
    const latest = await getLatestSdkInfo();
    const latestVersion = latest?.latest ?? null;
    const chosen = chosenVersion();
    return json({
      ...getInstallInfo(),
      installing: isInstalling(),
      logTail: getInstallLogTail(INSTALL_LOG_TAIL_LINES),
      chosenVersion: chosen,
      tested: TESTED,
      latest: latestVersion,
      claudeCodeVersion: latest?.claudeCodeVersion ?? null,
      updateAvailable: Boolean(latestVersion && compareVersions(latestVersion, chosen) > 0),
      latestUntested: Boolean(latestVersion && compareVersions(latestVersion, TESTED.highest) > 0),
    });
  } catch (error) {
    return json({ error: error.message, code: error.code || null }, { status: 500 });
  }
}