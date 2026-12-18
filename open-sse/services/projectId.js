import {
    CLOUD_CODE_API,
    LOAD_CODE_ASSIST_HEADERS,
    ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS,
    LOAD_CODE_ASSIST_METADATA,
    ANTIGRAVITY_ONBOARD_ATTEMPTS,
    ANTIGRAVITY_ONBOARD_POLL_MS,
    ANTIGRAVITY_ONBOARD_TIMEOUT_MS,
} from "../config/appConstants.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { abortableSleep } from "../utils/requestTimeouts.js";

const projectIdCache = new Map();

const CACHE_TTL_MS = 60 * 60 * 1000;

const discoveryBackoff = new Map();

const DISCOVERY_BACKOFF_MS = 5 * 60 * 1000;

const pendingFetches = new Map();

const PENDING_TTL_MS = 2 * 60 * 1000;

const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

const MAX_ONBOARD_ATTEMPTS = 5;

const MAX_ONBOARD_POLL_MS = 15_000;

const MAX_ONBOARD_TIMEOUT_MS = 30_000;

let _cleanupTimer = null;

function boundedInt(raw, fallback, max) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return fallback;
    return Math.max(1, Math.min(Math.floor(value), max));
}

function requestProject(url, init, proxyOptions, fetchImpl) {
    if (fetchImpl) return fetchImpl(url, init, proxyOptions);
    if (proxyOptions) return proxyAwareFetch(url, init, proxyOptions);
    return fetch(url, init);
}

export function cleanupNow() {
    const now = Date.now();

    for (const [id, entry] of projectIdCache) {
        if (!entry || now - entry.fetchedAt >= CACHE_TTL_MS) {
            projectIdCache.delete(id);
        }
    }

    for (const [id, item] of pendingFetches) {
        if (!item || typeof item.startedAt !== "number") {
            pendingFetches.delete(id);
            continue;
        }
        if (now - item.startedAt > PENDING_TTL_MS) {
            try { item.controller.abort(); } catch (_) {}
            pendingFetches.delete(id);
        }
    }

    for (const [id, until] of discoveryBackoff) {
        if (until <= now) discoveryBackoff.delete(id);
    }
}

export function startCacheCleanup() {
    if (_cleanupTimer) return;
    _cleanupTimer = setInterval(() => {
        try { cleanupNow(); } catch (e) {
            console.warn("[ProjectId] cleanup sweep error:", e?.message ?? e);
        }
    }, CLEANUP_INTERVAL_MS);
    _cleanupTimer?.unref?.();
}

startCacheCleanup();

export async function getProjectIdForConnection(connectionId, accessToken, provider = "gemini-cli", log = null, options = null) {
    if (!connectionId || !accessToken) return null;

    const cached = projectIdCache.get(connectionId);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        return cached.projectId;
    }

    if (provider === "antigravity" && (discoveryBackoff.get(connectionId) || 0) > Date.now()) return null;

    if (pendingFetches.has(connectionId)) {
        return pendingFetches.get(connectionId).promise;
    }

    const { proxyOptions = null, fetchImpl = null } = options || {};
    const controller = new AbortController();
    let entry = null;

    const promise = (async () => {
        try {
            const projectId = await fetchProjectId(accessToken, controller.signal, provider, log, proxyOptions, fetchImpl);
            if (projectId) {
                projectIdCache.set(connectionId, { projectId, fetchedAt: Date.now() });
                discoveryBackoff.delete(connectionId);
                return projectId;
            }
            if (!controller.signal.aborted && provider === "antigravity") {
                discoveryBackoff.set(connectionId, Date.now() + DISCOVERY_BACKOFF_MS);
            }
            if (!controller.signal.aborted) {
                console.warn("[ProjectId] could not fetch projectId for connection", connectionId.slice(0, 8));
            }
            return null;
        } catch (error) {
            if (!controller.signal.aborted) {
                console.warn(`[ProjectId] Error fetching project ID: ${error.message}`);
            }
            return null;
        } finally {
            if (pendingFetches.get(connectionId) === entry) {
                pendingFetches.delete(connectionId);
            }
        }
    })();

    entry = { promise, controller, startedAt: Date.now() };
    pendingFetches.set(connectionId, entry);
    return promise;
}

export function invalidateProjectId(connectionId) {
    projectIdCache.delete(connectionId);
    discoveryBackoff.delete(connectionId);
}

export function removeConnection(connectionId) {
    if (!connectionId) return;
    projectIdCache.delete(connectionId);
    discoveryBackoff.delete(connectionId);
    const pending = pendingFetches.get(connectionId);
    if (pending) {
        try { pending.controller.abort(); } catch (_) {}
        pendingFetches.delete(connectionId);
    }
}

async function fetchProjectId(accessToken, signal, provider, log = null, proxyOptions = null, fetchImpl = null) {
    const endpoints = CLOUD_CODE_API[provider] || CLOUD_CODE_API["gemini-cli"];
    const headers = provider === "antigravity" ? ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS : LOAD_CODE_ASSIST_HEADERS;
    let tierID = "legacy-tier";

    try {
        const response = await requestProject(endpoints.loadCodeAssist, {
            method: "POST",
            headers: { ...headers, "Authorization": `Bearer ${accessToken}` },
            body: JSON.stringify({ metadata: LOAD_CODE_ASSIST_METADATA }),
            signal: provider === "antigravity"
                ? AbortSignal.any([signal, AbortSignal.timeout(ANTIGRAVITY_ONBOARD_TIMEOUT_MS)])
                : signal
        }, proxyOptions, fetchImpl);

        if (!response.ok) {
            const errorText = await response.text().catch(() => "");
            if (provider !== "antigravity") {
                throw new Error(`loadCodeAssist failed: HTTP ${response.status} ${errorText.slice(0, 200)}`);
            }
            console.warn(`[ProjectId] loadCodeAssist HTTP ${response.status} ${errorText.slice(0, 200)} - trying onboarding`);
        } else {
            const data = await response.json();
            const projectId = extractProjectId(data);
            if (projectId) return projectId;

            if (Array.isArray(data.allowedTiers)) {
                for (const tier of data.allowedTiers) {
                    if (tier && typeof tier === "object" && tier.isDefault === true) {
                        if (tier.id && typeof tier.id === "string" && tier.id.trim()) {
                            tierID = tier.id.trim();
                            break;
                        }
                    }
                }
            }
        }
    } catch (error) {
        if (signal?.aborted) throw error;
        if (provider !== "antigravity") throw error;
        console.warn(`[ProjectId] loadCodeAssist failed: ${error.message} - trying onboarding`);
    }

    return onboardUser(accessToken, tierID, signal, endpoints, provider, log, proxyOptions, fetchImpl);
}

async function onboardUser(accessToken, tierID, externalSignal, endpoints, provider, log = null, proxyOptions = null, fetchImpl = null) {
    const antigravity = provider === "antigravity";
    log?.info?.("PROJECT_ID", `Onboarding user with tier: ${tierID}`);

    const reqBody = antigravity
        ? { tier_id: tierID, metadata: LOAD_CODE_ASSIST_METADATA }
        : { tierId: tierID, metadata: LOAD_CODE_ASSIST_METADATA };
    const headers = antigravity ? ANTIGRAVITY_LOAD_CODE_ASSIST_HEADERS : LOAD_CODE_ASSIST_HEADERS;
    const MAX_ATTEMPTS = antigravity
        ? boundedInt(process.env.ONBOARD_MAX_ATTEMPTS, ANTIGRAVITY_ONBOARD_ATTEMPTS, MAX_ONBOARD_ATTEMPTS)
        : Number(process.env.ONBOARD_MAX_ATTEMPTS) || 2;
    const BASE_RETRY_DELAY_MS = antigravity
        ? boundedInt(process.env.ONBOARD_RETRY_DELAY_MS, ANTIGRAVITY_ONBOARD_POLL_MS, MAX_ONBOARD_POLL_MS)
        : Number(process.env.ONBOARD_RETRY_DELAY_MS) || 12_000;
    const ATTEMPT_TIMEOUT_MS = antigravity
        ? boundedInt(process.env.ONBOARD_TIMEOUT_MS, ANTIGRAVITY_ONBOARD_TIMEOUT_MS, MAX_ONBOARD_TIMEOUT_MS)
        : 30_000;

    const waitForRetry = async () => {
        if (externalSignal?.aborted) return false;
        try {
            const jitter = antigravity ? 0 : Math.floor(Math.random() * 5000);
            await abortableSleep(BASE_RETRY_DELAY_MS + jitter, externalSignal);
            return !externalSignal?.aborted;
        } catch {
            return false;
        }
    };

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (externalSignal?.aborted) return null;

        const localCtrl = new AbortController();
        const timeoutId = setTimeout(() => localCtrl.abort(), ATTEMPT_TIMEOUT_MS);
        timeoutId.unref?.();
        const forwardAbort = () => localCtrl.abort();
        externalSignal?.addEventListener("abort", forwardAbort, { once: true });
        if (externalSignal?.aborted) localCtrl.abort();

        try {
            const response = await requestProject(endpoints.onboardUser, {
                method: "POST",
                headers: { ...headers, "Authorization": `Bearer ${accessToken}` },
                body: JSON.stringify(reqBody),
                signal: localCtrl.signal
            }, proxyOptions, fetchImpl);

            if (!response.ok) {
                const errorText = await response.text().catch(() => "");
                if (antigravity && response.status < 500 && response.status !== 429) return null;
                throw new Error(`onboardUser HTTP ${response.status}: ${errorText.slice(0, 200)}`);
            }

            const data = await response.json();

            if (data.done === true) {
                const projectId = extractProjectIdFromOnboard(data);
                if (projectId) {
                    log?.info?.("PROJECT_ID", `Successfully onboarded, project ID: ${projectId}`);
                    return projectId;
                }
                throw new Error("onboardUser done but no project_id in response");
            }

            log?.info?.("PROJECT_ID", `Onboard attempt ${attempt}/${MAX_ATTEMPTS}: not done yet, waiting...`);
            if (attempt < MAX_ATTEMPTS && !(await waitForRetry())) return null;
        } catch (error) {
            clearTimeout(timeoutId);
            if (error?.name === "AbortError" || externalSignal?.aborted) {
                if (externalSignal?.aborted) return null;
                console.warn(`[ProjectId] onboardUser attempt ${attempt} aborted (timeout or connection removed)`);
                if (attempt < MAX_ATTEMPTS && !(await waitForRetry())) return null;
                continue;
            }
            if (attempt === MAX_ATTEMPTS) {
                console.warn(`[ProjectId] onboardUser failed after ${MAX_ATTEMPTS} attempts: ${error.message}`);
                return null;
            }
            console.warn(`[ProjectId] onboardUser attempt ${attempt} failed: ${error.message}, retrying...`);
            if (!(await waitForRetry())) return null;
        } finally {
            clearTimeout(timeoutId);
            externalSignal?.removeEventListener("abort", forwardAbort);
        }
    }

    return null;
}

function extractProjectId(data) {
    if (!data) return null;

    if (typeof data.cloudaicompanionProject === "string") {
        const id = data.cloudaicompanionProject.trim();
        if (id) return id;
    }

    if (data.cloudaicompanionProject && typeof data.cloudaicompanionProject === "object") {
        const id = data.cloudaicompanionProject.id;
        if (typeof id === "string" && id.trim()) return id.trim();
    }

    return null;
}

function extractProjectIdFromOnboard(data) {
    if (!data?.response) return null;

    const project = data.response.cloudaicompanionProject;

    if (typeof project === "string") {
        const id = project.trim();
        if (id) return id;
    }

    if (project && typeof project === "object") {
        const id = project.id;
        if (typeof id === "string" && id.trim()) return id.trim();
    }

    return null;
}
