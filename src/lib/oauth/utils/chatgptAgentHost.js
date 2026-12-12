import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";

const HOST_ID_PATTERN =
  /^(urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:[a-z0-9-]+:[A-Za-z0-9_-]+|did:key:z[1-9A-HJ-NP-Za-km-z]+)$/i;

export const CHATGPT_AGENT_HOST_ID_FILE = "chatgpt-agent-host-id";

export function assertChatgptAgentHostId(value) {
  const hostId = typeof value === "string" ? value.trim() : "";
  if (!HOST_ID_PATTERN.test(hostId)) {
    throw new Error(
      "ChatGPT agent host ID must be urn:uuid:<v4>, urn:ietf:params:oauth:jwk-thumbprint:<alg>:<thumbprint> or did:key:<key>"
    );
  }
  return hostId;
}

function malformedStoredHostId(file) {
  return new Error(
    `Stored ChatGPT agent host ID at ${file} is malformed; fix or remove the file instead of generating a new host identity`
  );
}

async function readStoredHostId(file) {
  const stored = (await readFile(file, "utf8")).trim();
  if (!HOST_ID_PATTERN.test(stored)) throw malformedStoredHostId(file);
  return stored;
}

export async function resolveChatgptAgentHostId(env = process.env, dataDir = DATA_DIR) {
  const configured = env.LITEROUTER_CHATGPT_AGENT_HOST_ID;
  if (configured !== undefined && configured !== "") return assertChatgptAgentHostId(configured);

  const file = join(dataDir, CHATGPT_AGENT_HOST_ID_FILE);
  try {
    return await readStoredHostId(file);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  await mkdir(dataDir, { recursive: true });
  const hostId = `urn:uuid:${randomUUID()}`;
  const pending = `${file}.${randomUUID()}.tmp`;
  await writeFile(pending, hostId, { mode: 0o600, flag: "wx" });
  try {
    await link(pending, file);
    return hostId;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    return readStoredHostId(file);
  } finally {
    await unlink(pending);
  }
}
