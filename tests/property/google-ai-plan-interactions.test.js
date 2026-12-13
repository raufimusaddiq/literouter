import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { geminiToInteractionsBody, InteractionsToGemini } from "../../open-sse/executors/google-ai-plan.js";

const TEXT = gen.string({ minLength: 0, maxLength: 40 });
const NAME = gen.string({ minLength: 1, maxLength: 12 });
const ID = gen.string({ minLength: 1, maxLength: 12 });
const SIGNATURE = gen.string({ minLength: 1, maxLength: 40 });
const USAGE = gen.record({
  total_input_tokens: gen.int({ min: 0, max: 10000 }),
  total_cached_tokens: gen.int({ min: 0, max: 1000 }),
  total_output_tokens: gen.int({ min: 0, max: 10000 }),
  total_thought_tokens: gen.int({ min: 0, max: 1000 }),
  total_tokens: gen.int({ min: 0, max: 20000 }),
});

describe("Gemini requests become Interactions steps", () => {
  propTest(
    "keeps user text, tool calls and tool results paired by call id",
    property(TEXT, NAME, ID, (text, name, id) => {
      const value = `t${text}`;
      const body = {
        contents: [
          { role: "user", parts: [{ text: value }] },
          { role: "model", parts: [{ functionCall: { id, name, args: { value: 1 } } }] },
          { role: "user", parts: [{ functionResponse: { id, name, response: { result: value } } }] },
        ],
      };
      const out = geminiToInteractionsBody("models/gemini-4-hydrogen", body);
      expect(out.model, "model").toBe("gemini-4-hydrogen");
      expect(out.store, "store").toBe(false);
      expect(out.stream, "stream").toBe(true);
      expect(out.input[0], "user").toEqual({ type: "user_input", content: [{ type: "text", text: value }] });
      expect(out.input[1], "call").toMatchObject({ type: "function_call", id, name, arguments: { value: 1 } });
      expect(out.input[2], "result").toMatchObject({ type: "function_result", call_id: id, name, result: value, is_error: false });
    }),
  );

  propTest(
    "packs signed thoughts with the call that follows them",
    property(NAME, ID, SIGNATURE, (name, id, signature) => {
      const thoughtSignature = `thought-${signature}`;
      const callSignature = `call-${signature}`;
      const body = {
        contents: [
          {
            role: "model",
            parts: [
              { thought: true, text: "why", thoughtSignature },
              { functionCall: { id, name, args: {} }, thoughtSignature: callSignature },
            ],
          },
          { role: "user", parts: [{ functionResponse: { name, response: { result: "ok" } } }] },
        ],
      };
      const out = geminiToInteractionsBody("gemini-4-hydrogen", body);
      const thought = out.input.find((step) => step.type === "thought");
      const call = out.input.find((step) => step.type === "function_call");
      const result = out.input.find((step) => step.type === "function_result");
      expect(thought, "thought").toMatchObject({ signature: thoughtSignature });
      expect(call, "call").toMatchObject({ id, name, signature: callSignature });
      expect(result, "result").toMatchObject({ call_id: id });
    }),
  );
});

describe("Interactions events fold back into Gemini chunks", () => {
  propTest(
    "emits text, a signed call and the final usage in order",
    property(TEXT, USAGE, (text, usage) => {
      const value = `t${text}`;
      const folder = new InteractionsToGemini("gemini-4-hydrogen");
      const chunks = [];
      const push = (event) => chunks.push(...folder.push(event));
      push({ event_type: "step.start", index: 0, step: { type: "thought", summary: [{ text: "thinking" }] } });
      push({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig-thought" } });
      push({ event_type: "step.stop", index: 0 });
      push({ event_type: "step.start", index: 1, step: { type: "model_output", content: [{ text: value }] } });
      push({ event_type: "step.stop", index: 1 });
      push({ event_type: "step.start", index: 2, step: { type: "function_call", id: "call-1", name: "lookup", arguments: {} } });
      push({ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"city":"Paris"}' } });
      push({ event_type: "step.stop", index: 2 });
      push({ event_type: "interaction.completed", interaction: { status: "completed", usage } });

      const parts = chunks.flatMap((chunk) => chunk.candidates[0].content.parts);
      const textParts = parts.filter((part) => part.text && !part.thought);
      const call = parts.find((part) => part.functionCall);
      const last = chunks.at(-1);
      expect(textParts.map((part) => part.text).join(""), "text").toBe(value);
      expect(call.functionCall, "call").toEqual({ id: "call-1", name: "lookup", args: { city: "Paris" } });
      expect(call.thoughtSignature, "signature").toBe("gaip1:sig-thought:");
      expect(last.candidates[0].finishReason, "finish").toBe("STOP");
      expect(last.usageMetadata, "usage").toEqual({
        promptTokenCount: usage.total_input_tokens,
        cachedContentTokenCount: usage.total_cached_tokens,
        candidatesTokenCount: usage.total_output_tokens,
        thoughtsTokenCount: usage.total_thought_tokens,
        totalTokenCount: usage.total_tokens,
      });
      expect(folder.completed, "completed").toBe(true);
    }),
  );
});
