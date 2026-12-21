import { randomUUID } from "node:crypto";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { flagUnrecordedUsage, isUsageAccountingDegraded } from "@/lib/db/repos/usageRepo.js";
import { keyAccountingDegradedResponse } from "./keyAccess.js";

const active = new Map();

export function isMeteredKeyAccess(keyAccess) {
  return Boolean(typeof keyAccess?.keyId === "string" && keyAccess.keyId && (keyAccess.budget || keyAccess.limit));
}

function busyResponse(keyAccess) {
  const name = keyAccess.keyName || keyAccess.keyId;
  return errorResponse(
    HTTP_STATUS.RATE_LIMITED,
    `API key "${name}" already has a chat request in flight; retry after it completes`,
    { "retry-after": "1" },
    FORMATS.OPENAI,
    "key_concurrency_limit",
  );
}

export function createAccountingAttempt(keyId = null) {
  let resolveAcknowledged;
  const acknowledged = new Promise((resolve) => { resolveAcknowledged = resolve; });
  let settled = false;
  const attempt = {
    keyId,
    eventId: randomUUID(),
    acknowledged,
    started: false,
    start() {
      attempt.started = true;
      return acknowledged;
    },
    acknowledge(result = { ok: true }) {
      if (settled) return;
      settled = true;
      attempt.started = true;
      if (result?.ok === false) flagUnrecordedUsage(keyId, attempt.eventId);
      resolveAcknowledged(result);
    },
  };
  return attempt;
}

function createLease(keyAccess, request) {
  const { keyId } = keyAccess;
  let finished = false;
  let releasePromise = null;
  let resolveReleased;
  const released = new Promise((resolve) => { resolveReleased = resolve; });
  const attempts = new Set();
  const signal = request?.signal;
  let reader;
  const onAbort = () => {
    reader.cancel(signal.reason).catch(() => {}).finally(() => lease.finish());
  };
  const lease = {
    keyId,
    released,
    watchResponse(responseReader) {
      reader = responseReader;
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.("abort", onAbort, { once: true });
    },
    createAttempt() {
      const attempt = createAccountingAttempt(keyId);
      attempt.requirePricing = keyAccess.limit?.type === "usd" || keyAccess.budget?.maxCost != null;
      attempts.add(attempt);
      return attempt;
    },
    finish({ waitAccounting = true } = {}) {
      if (finished) return releasePromise;
      finished = true;
      releasePromise = (async () => {
        try {
          if (waitAccounting) {
            const pending = [];
            for (const attempt of attempts) {
              if (attempt.started) pending.push(attempt.acknowledged);
            }
            if (pending.length) await Promise.allSettled(pending);
          }
        } finally {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          if (active.get(keyId) === lease) active.delete(keyId);
          resolveReleased();
        }
      })();
      return releasePromise;
    },
  };
  return lease;
}

export function isChatKeyBusy(keyId) {
  return Boolean(keyId) && active.has(keyId);
}

export function acquireChatAdmission(keyAccess, request = null) {
  if (!isMeteredKeyAccess(keyAccess)) return { ok: true, lease: null };
  const { keyId } = keyAccess;
  if (isUsageAccountingDegraded(keyId)) return { ok: false, response: keyAccountingDegradedResponse(keyAccess) };
  if (active.has(keyId)) return { ok: false, response: busyResponse(keyAccess) };
  const lease = createLease(keyAccess, request);
  active.set(keyId, lease);
  return { ok: true, lease };
}

export function wrapAdmittedResponse(lease, response) {
  if (!lease) return response;
  if (!response?.ok || !response.body) {
    lease.finish();
    return response;
  }
  const reader = response.body.getReader();
  lease.watchResponse(reader);
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await lease.finish();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        try {
          controller.error(error);
        } catch {}
        await lease.finish();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {}
      await lease.finish();
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function _resetChatAdmissions() {
  for (const lease of active.values()) lease.finish({ waitAccounting: false });
  active.clear();
}
