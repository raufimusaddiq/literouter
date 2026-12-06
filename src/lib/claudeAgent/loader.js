import { pathToFileURL } from "url";
import fs from "fs";
import path from "path";
import { getInstallInfo, packageRoot } from "./install.js";

const SDK_ENTRY = pathToFileURL(`${packageRoot()}/sdk.mjs`).href;

export async function loadClaudeAgentSdk() {
  const info = getInstallInfo();
  if (!info.installed) {
    const err = new Error("Claude Agent SDK is not installed");
    err.code = "NOT_INSTALLED";
    throw err;
  }
  const pkgJson = path.join(packageRoot(), "package.json");
  const version = JSON.parse(fs.readFileSync(pkgJson, "utf8")).version || "0";
  return import(/* webpackIgnore: true */ `${SDK_ENTRY}?v=${encodeURIComponent(version)}`);
}