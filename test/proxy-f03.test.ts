import { expect, test } from "bun:test";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";

test("F-03: trustProxy header: 'forwarded' ignores Forwarded host= unless host: true is configured", () => {
  const req = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'for=203.0.113.5;proto=https;host="evil.attacker:8443"',
    },
  });

  // Without host: true -> Host header is preserved (Forwarded host= ignored, matching X-Forwarded-Host)
  expect(resolveClient(req, "10.0.0.1", compileTrustProxy({ hops: 1, header: "forwarded" })!)).toEqual({
    ip: "203.0.113.5",
    proto: "https",
    host: "app.example",
    origin: "https://app.example",
  });
  expect(resolveClient(req, "10.0.0.1", compileTrustProxy({ cidrs: ["10.0.0.0/8"], header: "forwarded" })!)).toEqual({
    ip: "203.0.113.5",
    proto: "https",
    host: "app.example",
    origin: "https://app.example",
  });

  // With explicit host: true -> Forwarded host= IS honored
  expect(resolveClient(req, "10.0.0.1", compileTrustProxy({ hops: 1, header: "forwarded", host: true })!)).toEqual({
    ip: "203.0.113.5",
    proto: "https",
    host: "evil.attacker:8443",
    origin: "https://evil.attacker:8443",
  });
});
