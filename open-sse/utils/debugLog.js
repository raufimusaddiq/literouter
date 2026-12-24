import { redactUrlSecrets } from "./redactUrl.js";

const isDev = process.env.NODE_ENV !== "production";

function ts() {
  return new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function dbg(tag, msg) {
  if (!isDev) return;
  console.debug(`[${ts()}] 🐛 [DBG:${tag}] ${redactUrlSecrets(String(msg))}`);
}

export const isDebugEnabled = isDev;
