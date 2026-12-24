import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { NETLIFY_RELAY_FUNCTION_CODE } from "../../src/lib/network/netlifyRelay.js";

const PRIVATE = ["X-Forwarded-For", "x-nf-client-connection-ip", "X-Real-IP", "cf-connecting-ip", "Forwarded", "Client-IP", "Via", "Content-Length", "Host"];

describe("Netlify relay headers", () => {
  propTest(
    "drops caller network headers and keeps provider headers",
    property(gen.constantFrom(...PRIVATE), async (name) => {
      const sent = [];
      const exports = {};
      const fetchImpl = async (url, init) => {
        sent.push({ url, init });
        return new Response("{}", { headers: { "content-type": "application/json" } });
      };
      new Function("exports", "fetch", NETLIFY_RELAY_FUNCTION_CODE)(exports, fetchImpl);
      const result = await exports.handler({
        httpMethod: "POST",
        body: "{}",
        headers: { "x-relay-target": "https://provider.test", "x-relay-path": "/v1", authorization: "Bearer key", [name]: "203.0.113.7" },
      });
      expect(result.statusCode).toBe(200);
      expect(sent[0].url).toBe("https://provider.test/v1");
      expect(sent[0].init.headers).toEqual({ authorization: "Bearer key" });
    }),
  );
});
