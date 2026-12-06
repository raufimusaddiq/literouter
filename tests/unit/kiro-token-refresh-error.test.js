import { describe, it, expect, beforeEach } from "bun:test";
import { vi } from "#test/vi";

const { proxyFetchMock } = vi.hoisted(() => ({ proxyFetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  resolveProxyUrl: () => null,
  proxyIntended: () => false,
  normalizeString: (value) => (value === undefined || value === null ? "" : String(value).trim()), proxyAwareFetch: proxyFetchMock }));

describe("refreshKiroToken network and parse error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null and logs on network rejection during AWS IdC refresh", async () => {
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), {
        code: "ECONNRESET",
      }),
    });
    proxyFetchMock.mockRejectedValue(err);

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");

    const result = await refreshKiroToken(
      "aor-refresh-idc",
      {
        authMethod: "idc",
        region: "us-east-1",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC",
      },
      log
    );

    expect(result).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      expect.stringContaining("fetch failed")
    );
  });

  it("returns null and logs on network rejection during social refresh", async () => {
    proxyFetchMock.mockRejectedValue(new Error("socket hang up"));

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");

    const result = await refreshKiroToken(
      "aor-refresh-social",
      {
        profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC",
      },
      log
    );

    expect(result).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      expect.stringContaining("socket hang up")
    );
  });

  it("returns null and logs on network rejection during external_idp refresh", async () => {
    proxyFetchMock.mockRejectedValue(new Error("ETIMEDOUT"));

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");

    const result = await refreshKiroToken(
      "aor-refresh-ext",
      {
        authMethod: "external_idp",
        clientId: "00000000-0000-4000-8000-000000000000",
        tokenEndpoint: "https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token",
        scope: "offline_access",
      },
      log
    );

    expect(result).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      expect.stringContaining("ETIMEDOUT")
    );
  });

  it("returns null when response.json() throws on malformed JSON", async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true,
      json: vi.fn().mockRejectedValue(new SyntaxError("Unexpected token < in JSON")),
    });

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");

    const result = await refreshKiroToken(
      "aor-refresh-bad-json",
      {
        authMethod: "idc",
        region: "us-east-1",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC",
      },
      log
    );

    expect(result).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      "TOKEN_REFRESH",
      expect.stringContaining("Unexpected token")
    );
  });

  it("preserves normal AWS IdC refresh when proxyAwareFetch succeeds", async () => {
    proxyFetchMock.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        accessToken: "new-access-token",
        refreshToken: "new-refresh-token",
        expiresIn: 3600,
      }),
    });

    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { refreshKiroToken } = await import("../../open-sse/services/tokenRefresh/providers.js");

    const result = await refreshKiroToken(
      "aor-refresh-ok",
      {
        authMethod: "idc",
        region: "us-east-1",
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC",
      },
      log
    );

    expect(result).toEqual({
      accessToken: "new-access-token",
      refreshToken: "new-refresh-token",
      expiresIn: 3600,
    });
    expect(log.error).not.toHaveBeenCalled();
  });
});