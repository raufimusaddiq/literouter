import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { LOCALE_BODY_LIMIT, LOGIN_BODY_LIMIT, readJsonBody } from "../../src/server/boundedJson.js";
import { POST as setLocale } from "../../src/app/api/locale/route.js";
import { POST as login } from "../../src/app/api/auth/login/route.js";
import { setRequestContext } from "../../src/server/context.js";
import { applyCookies } from "../../src/server/http.js";
import { beginAttempt } from "../../src/lib/auth/loginLimiter.js";

const encoder = new TextEncoder();

function splitBytes(bytes, cuts) {
  const chunks = [];
  let offset = 0;
  let index = 0;
  while (offset < bytes.length) {
    const size = cuts.length ? cuts[index++ % cuts.length] : bytes.length;
    chunks.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

function streamRequest(chunks, { headers = {}, close = true, onCancel } = {}) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else if (close) {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
  return { headers: new Headers(headers), body };
}

function localeJson(pad) {
  return JSON.stringify({ locale: "en", pad });
}

function exactLocaleJson(limit) {
  const base = localeJson("");
  return localeJson("x".repeat(limit - encoder.encode(base).length));
}

function postRequest(path, body, ip = crypto.randomUUID()) {
  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  setRequestContext(request, { peerIp: ip, clientIp: ip, isLocal: false });
  return request;
}

describe("bounded JSON body reader", () => {
  propTest(
    "reads arbitrary chunk splits with no declared length",
    property(
      gen.string({ minLength: 0, maxLength: 80 }),
      gen.array(gen.int({ min: 1, max: 17 }), { maxLength: 8 }),
      async (pad, cuts) => {
        const text = localeJson(pad);
        const bytes = encoder.encode(text);
        const chunks = splitBytes(bytes, cuts).map((chunk) => chunk.slice());
        const result = await readJsonBody(streamRequest(chunks), LOCALE_BODY_LIMIT);
        expect(result.ok).toBe(true);
        expect(result.data).toEqual({ locale: "en", pad });
      },
    ),
  );

  it("accepts the exact boundary, rejects one byte over, and rejects malformed input", async () => {
    const exact = exactLocaleJson(LOCALE_BODY_LIMIT);
    expect(encoder.encode(exact).length).toBe(LOCALE_BODY_LIMIT);
    const accepted = await readJsonBody(streamRequest([encoder.encode(exact)]), LOCALE_BODY_LIMIT);
    expect(accepted.ok).toBe(true);

    const over = exactLocaleJson(LOCALE_BODY_LIMIT + 1);
    const rejected = await readJsonBody(streamRequest([encoder.encode(over)]), LOCALE_BODY_LIMIT);
    expect(rejected).toMatchObject({ ok: false, status: 413 });

    const malformed = await readJsonBody(streamRequest([encoder.encode("{\"locale\":")]), LOCALE_BODY_LIMIT);
    expect(malformed).toMatchObject({ ok: false, status: 400 });

    const invalidUtf8 = await readJsonBody(streamRequest([Uint8Array.from([0x22, 0xff, 0x22])]), LOCALE_BODY_LIMIT);
    expect(invalidUtf8).toMatchObject({ ok: false, status: 400 });
  });

  it("rejects a declared length over the limit before reading and cancels the body", async () => {
    let cancelled = false;
    const request = streamRequest([encoder.encode("{}")], {
      headers: { "content-length": String(LOCALE_BODY_LIMIT + 1) },
      close: false,
      onCancel: () => {
        cancelled = true;
      },
    });
    const result = await readJsonBody(request, LOCALE_BODY_LIMIT);
    expect(result).toMatchObject({ ok: false, status: 413 });
    expect(cancelled).toBe(true);
  });

  it("rejects malformed declared lengths", async () => {
    for (const value of ["abc", "-1", "1.5", ""]) {
      const result = await readJsonBody(
        streamRequest([encoder.encode("{}")], { headers: { "content-length": value } }),
        LOCALE_BODY_LIMIT,
      );
      expect(result).toMatchObject({ ok: false, status: 400 });
    }
  });

  it("cancels an open stream once streamed bytes exceed the limit", async () => {
    let cancelled = false;
    const request = streamRequest(
      [encoder.encode("a".repeat(600)), encoder.encode("b".repeat(500))],
      {
        close: false,
        onCancel: () => {
          cancelled = true;
        },
      },
    );
    const result = await readJsonBody(request, LOCALE_BODY_LIMIT);
    expect(result).toMatchObject({ ok: false, status: 413 });
    expect(cancelled).toBe(true);
  });
});

describe("bounded locale route", () => {
  it("normalizes a valid locale and sets its cookie", async () => {
    const request = postRequest("/api/locale", JSON.stringify({ locale: "zh-CN" }));
    const response = applyCookies(request, await setLocale(request));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, locale: "zh-CN" });
    expect(response.headers.get("set-cookie")).toContain("locale=zh-CN");
  });

  it("accepts the exact limit and rejects oversized or malformed bodies", async () => {
    const exact = exactLocaleJson(LOCALE_BODY_LIMIT);
    expect((await setLocale(postRequest("/api/locale", exact))).status).toBe(200);

    const over = exactLocaleJson(LOCALE_BODY_LIMIT + 1);
    expect((await setLocale(postRequest("/api/locale", over))).status).toBe(413);
    expect((await setLocale(postRequest("/api/locale", "{"))).status).toBe(400);
    expect((await setLocale(postRequest("/api/locale", "null"))).status).toBe(400);
  });
});

describe("bounded login route", () => {
  it("checks the login limiter before reading the request body", async () => {
    const ip = crypto.randomUUID();
    for (let i = 0; i < 5; i++) beginAttempt(ip);
    const oversized = JSON.stringify({ password: "x".repeat(LOGIN_BODY_LIMIT + 100) });
    const response = await login(postRequest("/api/auth/login", oversized, ip));
    expect(response.status).toBe(429);
  });

  it("rejects oversized login bodies with 413", async () => {
    const oversized = JSON.stringify({ password: "x".repeat(5000) });
    const response = await login(postRequest("/api/auth/login", oversized));
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the exact boundary and wrong-password rejection", async () => {
    const prefix = "{\"password\":\"";
    const suffix = "\"}";
    const password = "x".repeat(LOGIN_BODY_LIMIT - prefix.length - suffix.length);
    const exact = `${prefix}${password}${suffix}`;
    expect(encoder.encode(exact).length).toBe(LOGIN_BODY_LIMIT);
    const response = await login(postRequest("/api/auth/login", exact));
    expect(response.status).toBe(401);
  });

  it("rejects malformed login JSON with 400", async () => {
    const response = await login(postRequest("/api/auth/login", "{"));
    expect(response.status).toBe(400);
  });
});
