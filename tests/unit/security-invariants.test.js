import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");

function source(relative) {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

describe("secret files", () => {
  it("writes the machine id and the CLI secret with mode 0600", () => {
    const writes = source("src/shared/utils/machineId.js")
      .split("\n")
      .filter((line) => line.includes("writeFileSync"));
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((line) => !line.includes("mode: 0o600"))).toEqual([]);
  });
});

describe("settings password", () => {
  it("never lets a settings patch write the password field", () => {
    const settings = source("src/app/api/settings/route.js");
    expect(settings).toMatch(/PROTECTED_SETTING_KEYS\s*=\s*\[[^\]]*"password"[^\]]*\]/);
    expect(settings).toMatch(/for \(const key of PROTECTED_SETTING_KEYS\) delete body\[key\]/);
  });
});

describe("default password", () => {
  it("refuses the default password to a remote client before it sets a session cookie", () => {
    const login = source("src/app/api/auth/login/route.js");
    expect(login).toContain("!isLocalRequest(request)");
    expect(login).toMatch(/status: 403/);
    expect(login.indexOf("mustChangePassword")).toBeLessThan(login.indexOf("await setDashboardAuthCookie("));
  });
});
