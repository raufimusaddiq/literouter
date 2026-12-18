import { ANTIGRAVITY_CONFIG, getOAuthClientMetadata } from "../constants/oauth.js";
import {
  ANTIGRAVITY_ONBOARD_ATTEMPTS,
  ANTIGRAVITY_ONBOARD_POLL_MS,
  ANTIGRAVITY_ONBOARD_TIMEOUT_MS,
} from "open-sse/config/appConstants.js";

export function resolveAntigravityRedirectUri(fallback) {
  const configured = process.env.ANTIGRAVITY_REDIRECT_URI?.trim();
  if (!configured) return fallback;
  const invalid = () => new Error("ANTIGRAVITY_REDIRECT_URI must be an HTTPS /callback URL (HTTP allowed only on loopback), without credentials, query, or fragment");
  let url;
  try {
    url = new URL(configured);
  } catch {
    throw invalid();
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.pathname !== "/callback" || url.username || url.password || url.search || url.hash) {
    throw invalid();
  }
  return configured;
}

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  flowType: "authorization_code",
  buildAuthUrl: (config, redirectUri, state) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state: state,
      access_type: "offline",
      prompt: "consent",
    });
    return `${config.authorizeUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri) => {
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: code,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Token exchange failed: ${error}`);
    }

    return await response.json();
  },
  postExchange: async (tokens) => {
    const loadHeaders = {
      "Authorization": `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent,
      "x-request-source": "local",
    };
    const metadata = getOAuthClientMetadata();

    const userInfoRes = await fetch(`${ANTIGRAVITY_CONFIG.userInfoUrl}?alt=json`, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "x-request-source": "local",
      },
    });
    const userInfo = userInfoRes.ok ? await userInfoRes.json() : {};

    let projectId = "";
    let tierId = "legacy-tier";
    try {
      const loadRes = await fetch(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint, {
        method: "POST",
        headers: loadHeaders,
        body: JSON.stringify({ metadata }),
        signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
      });
      if (loadRes.ok) {
        const data = await loadRes.json();
        const provisioned = data.cloudaicompanionProject;
        projectId = String(typeof provisioned === "string" ? provisioned : provisioned?.id || "").trim();
        if (Array.isArray(data.allowedTiers)) {
          for (const tier of data.allowedTiers) {
            if (tier.isDefault && tier.id) {
              tierId = tier.id.trim();
              break;
            }
          }
        }
      }
    } catch (e) {
      console.log("Failed to load code assist:", e);
    }

    if (!projectId) {
      for (let attempt = 0; attempt < ANTIGRAVITY_ONBOARD_ATTEMPTS; attempt++) {
        try {
          const onboardRes = await fetch(ANTIGRAVITY_CONFIG.onboardUserEndpoint, {
            method: "POST",
            headers: loadHeaders,
            body: JSON.stringify({ tier_id: tierId, metadata }),
            signal: AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS),
          });
          if (onboardRes.ok) {
            const result = await onboardRes.json();
            if (result?.done === true) {
              const provisioned = result.response?.cloudaicompanionProject;
              projectId = String(typeof provisioned === "string" ? provisioned : provisioned?.id || "").trim();
              break;
            }
          } else if (onboardRes.status !== 429 && onboardRes.status < 500) {
            break;
          }
        } catch {
          break;
        }
        if (attempt + 1 < ANTIGRAVITY_ONBOARD_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_ONBOARD_POLL_MS));
        }
      }
    }

    return { userInfo, projectId };
  },
  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;
