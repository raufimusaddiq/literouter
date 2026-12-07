import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const TRANSLATOR_DIR = path.join(ROOT, "open-sse/translator");
const INDEX = path.join(TRANSLATOR_DIR, "index.js");
const SIDES = ["request", "response"];

function selfRegisteringFiles() {
  const out = [];
  for (const side of SIDES) {
    const dir = path.join(TRANSLATOR_DIR, side);
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith(".js")) continue;
      if (/\bregister\s*\(/.test(fs.readFileSync(path.join(dir, file), "utf8"))) out.push(`${side}/${file}`);
    }
  }
  return out;
}

function indexImports() {
  const source = fs.readFileSync(INDEX, "utf8");
  return new Set([...source.matchAll(/import\s+["']\.\/((?:request|response)\/[^"']+)["']/g)].map((m) => m[1]));
}

describe("translator self-registration", () => {
  it("imports every self-registering translator from the translator index", () => {
    const imported = indexImports();
    expect(selfRegisteringFiles().filter((file) => !imported.has(file))).toEqual([]);
  });

  it("populates the request registry from the index alone", async () => {
    const { translateRequest } = await import("../../open-sse/translator/index.js");
    const { FORMATS } = await import("../../open-sse/translator/formats.js");
    const body = {
      model: "claude-sonnet-4",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
      ],
    };
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-4", body, true, null, "cc");
    expect(JSON.stringify(out)).not.toBe(JSON.stringify(body));
  });
});
