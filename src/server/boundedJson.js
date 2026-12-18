export const LOCALE_BODY_LIMIT = 1024;
export const LOGIN_BODY_LIMIT = 4096;
export const BODY_DEADLINE_MS = 10000;

function cancelBody(body) {
  try {
    const pending = body?.cancel();
    pending?.catch?.(() => {});
  } catch {}
}

export async function readJsonBody(request, maxBytes, options = {}) {
  const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs >= 0 ? options.deadlineMs : BODY_DEADLINE_MS;
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed)) return { ok: false, status: 400 };
    if (Number(trimmed) > maxBytes) {
      cancelBody(request.body);
      return { ok: false, status: 413 };
    }
  }

  if (!request.body) return { ok: false, status: 400 };

  const signal = request.signal;
  if (signal?.aborted) {
    cancelBody(request.body);
    return { ok: false, status: 408 };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  let aborted = false;
  let wake;
  const abortedPromise = new Promise((resolve) => {
    wake = resolve;
  });
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    wake();
  };
  const deadline = performance.now() + deadlineMs;
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, deadlineMs);
  timer?.unref?.();
  try {
    while (true) {
      const result = await Promise.race([reader.read(), abortedPromise]);
      if (aborted || performance.now() >= deadline) {
        cancelBody(reader);
        return { ok: false, status: 408 };
      }
      const { done, value } = result;
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        cancelBody(reader);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch (error) {
    if (!aborted && !signal?.aborted) throw error;
    cancelBody(reader);
    return { ok: false, status: 408 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400 };
  }
}
