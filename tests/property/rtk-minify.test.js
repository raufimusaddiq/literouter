import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { minifyJson } from "../../open-sse/rtk/filters/minifyJson.js";
import { autoDetectFilter, detectFilter } from "../../open-sse/rtk/autodetect.js";

const LEAF = gen.oneOf(
  gen.int({ min: -1000, max: 1000 }),
  gen.bool(),
  gen.string({ maxLength: 16 }),
);
const OBJECT = gen.record({
  id: gen.string({ maxLength: 8 }),
  count: gen.int({ min: 0, max: 99 }),
  nested: gen.array(gen.record({ key: gen.string({ maxLength: 6 }), value: gen.int({ min: 0, max: 9 }) }), { maxLength: 3 }),
  items: gen.array(LEAF, { maxLength: 4 }),
});

const pretty = (value) => JSON.stringify(value, null, 2);

describe("rtk minify-json", () => {
  propTest(
    "minifying a pretty document is lossless",
    property(OBJECT, (value, cx) => {
      const input = pretty(value);
      const out = minifyJson(input);
      cx.collect(out.length < input.length ? "shrank" : "unchanged");
      expect(JSON.parse(out), "round-trip").toEqual(value);
      expect(out, "compact").toBe(JSON.stringify(value));
    }),
  );

  propTest(
    "the output is never longer than the input",
    property(OBJECT, (value) => {
      const input = pretty(value);
      expect(minifyJson(input).length <= input.length, "no-growth").toBe(true);
    }),
  );

  propTest(
    "a pretty document is detected while a prose body is not",
    property(OBJECT, gen.string({ maxLength: 24 }), (value, prose) => {
      const json = pretty(value);
      expect(detectFilter(json)?.filterName, `detect:${JSON.stringify(value).slice(0, 40)}`).toBe("minify-json");
      expect(autoDetectFilter(json)?.filterName, "enabled").toBe("minify-json");
      expect(detectFilter(prose)?.filterName ?? null, `prose:${prose}`).not.toBe("minify-json");
    }),
  );

  propTest(
    "malformed, already compact, non-finite, duplicate-key and oversized-integer documents pass through untouched",
    property(gen.constantFrom(
      "{\"a\":1}",
      "[1,2,3]",
      "{\"a\":1,",
      "{\"id\":12345678901234567890}",
      "{\n  \"n\": 1e400\n}",
      "{\n  \"a\": 1,\n  \"a\": 2\n}",
      "{\n  \"z\": -0\n}",
      "not json",
      "[]",
      "{}",
    ), (input) => {
      expect(minifyJson(input), `untouched:${input}`).toBe(input);
    }),
  );
});
