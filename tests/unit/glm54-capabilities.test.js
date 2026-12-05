import { describe, expect, it } from "bun:test";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

describe("GLM-5.4 capabilities", () => {
  it("publishes a 1M window, 128K output and forced thinking", () => {
    const caps = getCapabilitiesForModel("glm", "glm-5.4");
    expect(caps.contextWindow).toBe(1048576);
    expect(caps.maxOutput).toBe(131072);
    expect(caps.thinkingCanDisable).toBe(false);
    expect(caps.thinkingFormat).toBe("zai");
  });

  it("does not change the GLM-5 catch-all", () => {
    const caps = getCapabilitiesForModel("glm", "glm-5");
    expect(caps.contextWindow).toBe(200000);
    expect(caps.thinkingCanDisable).toBe(true);
  });
});
