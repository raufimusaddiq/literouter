import { describe, expect, it } from "bun:test";

import {
  KIRO_THINKING_BUDGET_DEFAULT,
  KIRO_THINKING_BUDGET_MAX,
  buildKiroAdditionalModelRequestFields,
  buildKiroAdditionalModelRequestFieldsForModel,
  buildThinkingSystemPrefix,
} from "../../open-sse/config/kiroConstants.js";

describe("Kiro effort to thinking budget", () => {
  it("translates the Claude effort tier into an enabled budget", () => {
    const fields = buildKiroAdditionalModelRequestFieldsForModel(
      { reasoning_effort: "high" },
      "claude-opus-5.5",
    );

    expect(fields).toEqual({ thinking: { type: "enabled", budget_tokens: 24576 } });
  });

  it("clamps injected budgets to the Kiro ceiling", () => {
    const fields = buildKiroAdditionalModelRequestFieldsForModel(
      { reasoning_effort: "max" },
      "claude-opus-5.5",
    );

    expect(fields?.thinking?.budget_tokens).toBe(KIRO_THINKING_BUDGET_MAX);
  });

  it.each([
    {},
    { reasoning_effort: "low" },
    { reasoning: { effort: "medium" } },
  ])("preserves explicit Kiro output_config effort with %j", (extra) => {
    const fields = buildKiroAdditionalModelRequestFields(
      { output_config: { effort: "xhigh" }, ...extra },
      "output_config",
      "claude-sonnet-5",
    );

    expect(fields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "xhigh" },
    });
  });

  it("preserves an explicit client thinking budget", () => {
    const fields = buildKiroAdditionalModelRequestFieldsForModel(
      { thinking: { type: "enabled", budget_tokens: 2048 } },
      "claude-opus-5.5",
    );

    expect(fields).toBeUndefined();
  });

  it("keeps the native GPT reasoning effort path", () => {
    const fields = buildKiroAdditionalModelRequestFieldsForModel(
      { reasoning_effort: "high" },
      "gpt-5.6-sol",
    );

    expect(fields).toEqual({ reasoning: { effort: "high" } });
  });

  it("returns nothing without an effort", () => {
    expect(buildKiroAdditionalModelRequestFieldsForModel({}, "claude-opus-5.5")).toBeUndefined();
  });
});

describe("Kiro thinking system prefix", () => {
  it("clamps an oversized budget", () => {
    expect(buildThinkingSystemPrefix(128000)).toContain(
      `<max_thinking_length>${KIRO_THINKING_BUDGET_MAX}</max_thinking_length>`,
    );
  });

  it("falls back to the default budget", () => {
    expect(buildThinkingSystemPrefix()).toContain(
      `<max_thinking_length>${KIRO_THINKING_BUDGET_DEFAULT}</max_thinking_length>`,
    );
  });
});
