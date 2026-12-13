import { PROVIDER_OAUTH } from "open-sse/providers/index.js";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function serverOf(config) {
  return String(config.server || "https://opencode.ai/console").replace(/\/+$/, "");
}

function absoluteUrl(value, server) {
  if (!value || typeof value !== "string") return null;
  try {
    const trusted = new URL(server);
    const resolved = new URL(value, `${server}/`);
    if (trusted.protocol !== "https:" || resolved.protocol !== "https:" || resolved.origin !== trusted.origin) {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}

async function readJson(response) {
  return response.json().catch(() => null);
}

async function consoleUser(config, accessToken, path) {
  const response = await fetch(`${serverOf(config)}${path}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": config.userAgent,
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) return null;
  return readJson(response);
}

const opencodeConsole = {
  config: PROVIDER_OAUTH["opencode-go"],
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const server = serverOf(config);
    const response = await fetch(config.deviceCodeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": config.userAgent,
      },
      body: JSON.stringify({ client_id: config.clientId, supports_org_scope: true }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const error = await response.text().catch(() => "");
      throw new Error(`OpenCode device sign-in failed (HTTP ${response.status}): ${error.slice(0, 200)}`);
    }
    const data = await readJson(response);
    if (!data?.device_code) {
      throw new Error("OpenCode device sign-in response is missing device_code");
    }
    const verificationUri = absoluteUrl(data.verification_uri, server);
    if (!verificationUri) {
      throw new Error("OpenCode device sign-in returned an untrusted verification_uri");
    }
    return {
      device_code: data.device_code,
      user_code: data.user_code,
      verification_uri: verificationUri,
      verification_uri_complete: absoluteUrl(data.verification_uri_complete, server) || verificationUri,
      expires_in: data.expires_in || 600,
      interval: data.interval || 5,
    };
  },
  pollToken: async (config, deviceCode) => {
    const server = serverOf(config);
    let response;
    try {
      response = await fetch(config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": config.userAgent,
        },
        body: JSON.stringify({
          grant_type: DEVICE_GRANT,
          device_code: deviceCode,
          client_id: config.clientId,
        }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      return { ok: true, data: { error: "poll_failed", error_description: error.message } };
    }

    const data = await readJson(response);
    if (!response.ok || data?.error) {
      return {
        ok: true,
        data: {
          error: data?.error || `HTTP ${response.status}`,
          error_description: data?.error_description,
        },
      };
    }
    if (!data?.access_token) {
      return { ok: true, data: { error: "no_access_token", error_description: "No access token received" } };
    }

    const [user, orgs] = await Promise.all([
      consoleUser(config, data.access_token, "/api/user").catch(() => null),
      consoleUser(config, data.access_token, "/api/orgs").catch(() => null),
    ]);
    const list = Array.isArray(orgs) ? orgs : [];
    const org = data.org_id
      ? list.find((item) => item?.id === data.org_id)
      : [...list].sort((a, b) => String(a?.name).localeCompare(String(b?.name)) || String(a?.id).localeCompare(String(b?.id)))[0];

    return {
      ok: true,
      data: {
        ...data,
        _server: server,
        _userEmail: user?.email || null,
        _accountId: user?.id || null,
        _orgId: org?.id || data.org_id || null,
        _orgName: org?.name || null,
      },
    };
  },
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || null,
    expiresIn: tokens.expires_in,
    email: tokens._userEmail || null,
    providerSpecificData: {
      authMethod: "oauth",
      server: tokens._server,
      ...(tokens._accountId ? { accountId: tokens._accountId } : {}),
      ...(tokens._orgId ? { orgId: tokens._orgId } : {}),
      ...(tokens._orgName ? { orgName: tokens._orgName } : {}),
    },
  }),
};

export default opencodeConsole;
