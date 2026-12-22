import { describe, expect, it } from "bun:test";
import { resolveObservabilityEnabled } from "../../src/lib/db/repos/requestDetailsRepo.js";

describe("resolveObservabilityEnabled", () => {
  it("lets ENABLE_REQUEST_LOGS=true win over the dashboard setting", () => {
    expect(resolveObservabilityEnabled({ enableObservability: false }, { ENABLE_REQUEST_LOGS: "true" })).toBe(true);
    expect(resolveObservabilityEnabled({ enableObservability: false }, { ENABLE_REQUEST_LOGS: "TRUE" })).toBe(true);
  });

  it("lets ENABLE_REQUEST_LOGS=false win over the dashboard setting", () => {
    expect(resolveObservabilityEnabled({ enableObservability: true }, { ENABLE_REQUEST_LOGS: "false" })).toBe(false);
    expect(resolveObservabilityEnabled({ enableObservability: true }, { ENABLE_REQUEST_LOGS: "False" })).toBe(false);
  });

  it("follows the dashboard setting when ENABLE_REQUEST_LOGS is unset", () => {
    expect(resolveObservabilityEnabled({ enableObservability: true }, {})).toBe(true);
    expect(resolveObservabilityEnabled({ enableObservability: false }, {})).toBe(false);
  });
});
