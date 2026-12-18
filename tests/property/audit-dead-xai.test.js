import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as xai from "../../src/lib/oauth/services/xai.js";
import * as server from "../../src/lib/oauth/utils/server.js";
import * as oauthConstants from "../../src/lib/oauth/constants/oauth.js";

const ROOT = join(import.meta.dir, "../..");

describe("audit dead xai and standalone oauth cleanup", () => {
  test("removed CLI files stay absent", () => {
    for (const path of [
      "src/lib/oauth/services/oauth.js",
      "src/lib/oauth/utils/ui.js",
      "src/shared/utils/openBrowser.js",
    ]) {
      expect(existsSync(join(ROOT, path)), path).toBe(false);
    }
  });

  test("removed interactive helpers stay absent", () => {
    expect(Object.hasOwn(xai, "decodeIdTokenEmail")).toBe(false);
    expect(xai.XaiService.prototype.connect).toBeUndefined();
    expect(xai.XaiService.prototype.buildXaiAuthUrl).toBeUndefined();
    expect(xai.XaiService.prototype.exchangeXaiCode).toBeUndefined();
    expect(Object.hasOwn(server, "startLocalServer")).toBe(false);
    expect(Object.hasOwn(server, "waitForCallback")).toBe(false);
    expect(Object.hasOwn(oauthConstants, "OAUTH_TIMEOUT")).toBe(false);
  });

  test("refresh and live proxy surfaces remain", () => {
    expect(typeof xai.XaiService.prototype.refreshAccessToken).toBe("function");
    expect(typeof xai.discoverEndpoints).toBe("function");
    expect(typeof server.createFixedPortProxy).toBe("function");
    expect(typeof server.registerXaiSession).toBe("function");
    expect(typeof server.startXaiProxy).toBe("function");
    expect(typeof server.registerChatgptSession).toBe("function");
    expect(typeof server.registerZedSession).toBe("function");
  });
});
