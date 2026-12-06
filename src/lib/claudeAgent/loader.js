import { pathToFileURL } from "url";
import { getInstallInfo, packageRoot } from "./install.js";

const SDK_ENTRY = pathToFileURL(`${packageRoot()}/sdk.mjs`).href;

export async function loadClaudeAgentSdk() {
  const info = getInstallInfo();
  if (!info.installed) {
    const err = new Error("Claude Agent SDK is not installed");
    err.code = "NOT_INSTALLED";
    throw err;
  }
  return import(/* webpackIgnore: true */ `${SDK_ENTRY}?v=${encodeURIComponent(info.sdkVersion || "0")}`);
}