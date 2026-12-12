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

const PRIVATE_IPV4 = gen.oneOf(
  gen.tuple(gen.constantFrom(10), OCTET, OCTET, OCTET),
  gen.tuple(gen.constantFrom(127), OCTET, OCTET, OCTET),
  gen.tuple(gen.constantFrom(0), OCTET, OCTET, OCTET),
  gen.tuple(gen.constantFrom(169), gen.constantFrom(254), OCTET, OCTET),
  gen.tuple(gen.constantFrom(172), gen.int({ min: 16, max: 31 }), OCTET, OCTET),
  gen.tuple(gen.constantFrom(192), gen.constantFrom(168), OCTET, OCTET),
  gen.tuple(gen.constantFrom(100), gen.int({ min: 64, max: 127 }), OCTET, OCTET),
);

const PUBLIC_BOUNDARIES = [
  "1.0.0.0", "8.8.8.8", "9.255.255.255", "11.0.0.0", "93.184.216.34",
  "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0",
  "169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0",
  "192.167.255.255", "192.169.0.0", "203.0.113.9",
];

describe("ssrf guard blocks every private range", () => {
  propTest(
    "an address inside a private or loopback range is blocked, in both forms",
    property(PRIVATE_IPV4, (octets) => {
      const ip = host(octets);
      expect(blocked(`http://${ip}/`), `private:${ip}`).toBe(true);
      expect(blocked(`http://[::ffff:${ip}]/`), `mapped:${ip}`).toBe(true);
    }),
  );

  propTest(
    "a public address on either side of the private boundaries is not blocked",
    property(gen.constantFrom(...PUBLIC_BOUNDARIES), (ip) => {
      expect(blocked(`http://${ip}/`), `public:${ip}`).toBe(false);
      expect(blocked(`http://[::ffff:${ip}]/`), `public-mapped:${ip}`).toBe(false);
    }),
  );

  propTest(
    "a private address wrapped in IPv6 Nat64 or compatibility forms is blocked",
    property(gen.constantFrom("64:ff9b::10.0.0.1", "64:ff9b::7f00:1", "::10.0.0.1", "::ffff:169.254.1.1"), (ip) => {
      expect(blocked(`http://[${ip}]/`), `wrapped:${ip}`).toBe(true);
    }),
  );
});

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
