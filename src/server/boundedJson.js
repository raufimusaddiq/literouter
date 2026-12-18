export const LOCALE_BODY_LIMIT = 1024;
export const LOGIN_BODY_LIMIT = 4096;

async function cancelBody(body) {
  try {
    await body?.cancel();
  } catch {}
}

export async function readJsonBody(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed)) return { ok: false, status: 400 };
    if (Number(trimmed) > maxBytes) {
      await cancelBody(request.body);
      return { ok: false, status: 413 };
    }
  }

  if (!request.body) return { ok: false, status: 400 };

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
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
