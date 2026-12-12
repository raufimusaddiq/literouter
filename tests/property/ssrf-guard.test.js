import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { assertPublicUrl } from "../../src/shared/utils/ssrfGuard.js";

const FIRST_OCTETS = gen.constantFrom(0, 1, 9, 10, 11, 100, 101, 126, 127, 168, 169, 172, 192, 223, 224, 255);
const OCTET = gen.int({ min: 0, max: 255 });

function blocked(url) {
  try {
    assertPublicUrl(url);
    return false;
  } catch {
    return true;
  }
}

const host = ([a, b, c, d]) => `${a}.${b}.${c}.${d}`;
const hexPair = (hi, lo) => `${hi.toString(16)}:${lo.toString(16)}`;

describe("ssrf guard agrees across encodings of one host", () => {
  propTest(
    "IPv4 and its IPv4-mapped IPv6 forms block alike",
    property(gen.tuple(FIRST_OCTETS, OCTET, OCTET, OCTET), (octets, cx) => {
      const [a, b, c, d] = octets;
      const ip = host(octets);
      const expected = blocked(`http://${ip}/`);
      cx.collect(expected ? "blocked" : "public");
      expect(blocked(`http://[::ffff:${ip}]/`), `dotted:${ip}`).toBe(expected);
      expect(blocked(`http://[::ffff:${hexPair(a * 256 + b, c * 256 + d)}]/`), `hex:${ip}`).toBe(expected);
      expect(blocked(`http://[0:0:0:0:0:ffff:${hexPair(a * 256 + b, c * 256 + d)}]/`), `long:${ip}`).toBe(expected);
    }),
  );

  propTest(
    "a trailing dot does not unblock a host",
    property(gen.tuple(FIRST_OCTETS, OCTET, OCTET, OCTET), (octets) => {
      const ip = host(octets);
      expect(blocked(`http://${ip}./`), `dot:${ip}`).toBe(blocked(`http://${ip}/`));
    }),
  );

  propTest(
    "IPv6 loopback blocks in every textual form",
    property(gen.constantFrom("::1", "0:0:0:0:0:0:0:1", "::0001", "0000::1"), (ip) => {
      expect(blocked(`http://[${ip}]/`), ip).toBe(true);
    }),
  );

  propTest(
    "link-local and unique-local IPv6 block",
    property(gen.constantFrom("fe80::1", "fe80::abcd:1", "fc00::1", "fdff:ffff::1"), (ip) => {
      expect(blocked(`http://[${ip}]/`), ip).toBe(true);
    }),
  );

  propTest(
    "3-part, 2-part, decimal and hex IPv4 forms match their dotted-quad",
    property(gen.tuple(FIRST_OCTETS, OCTET, OCTET), ([a, c, n]) => {
      const hi = Math.floor(n / 256);
      const lo = n % 256;
      const expected = blocked(`http://${a}.${c}.${hi}.${lo}/`);
      const numeric = a * 16777216 + c * 65536 + n;
      expect(blocked(`http://${a}.${c}.${n}/`), `3part:${a}.${c}.${n}`).toBe(expected);
      expect(blocked(`http://${a}.${c * 65536 + n}/`), `2part:${a}.${c}.${n}`).toBe(expected);
      expect(blocked(`http://${numeric}/`), `decimal:${a}.${c}.${n}`).toBe(expected);
      expect(blocked(`http://0x${numeric.toString(16)}/`), `hexnum:${a}.${c}.${n}`).toBe(expected);
    }),
  );
});
