import { expect, test } from "bun:test";
import { compileTrustProxy, resolveClient } from "../src/routing/proxy";

test("F-09: Forwarded parser handles quoted commas, semicolons, and escaped quotes without injecting fake proxy hops", () => {
  const cidrFwd = compileTrustProxy({ cidrs: ["10.0.0.0/8"], header: "forwarded" })!;

  // 1) Quoted comma cannot forge an extra hop to satisfy hops: 2 or inject host=/for= from inside ext="..."
  const forgedHop = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'for=1.2.3.4;ext="a,for=10.0.0.5;host=evil.attacker"',
    },
  });
  expect(
    resolveClient(forgedHop, "10.0.0.1", compileTrustProxy({ hops: 2, header: "forwarded", host: true })!),
  ).toEqual({
    ip: "10.0.0.1",
    proto: "http",
    host: "app.example",
    origin: "http://app.example",
  });
  // With hops: 1 and host: true, host=evil.attacker inside ext="..." must NOT be read as a host parameter
  expect(
    resolveClient(forgedHop, "10.0.0.1", compileTrustProxy({ hops: 1, header: "forwarded", host: true })!),
  ).toEqual({
    ip: "1.2.3.4",
    proto: "http",
    host: "app.example",
    origin: "http://app.example",
  });

  // 2) Under CIDR mode, attacker's quoted ",for=10.0.0.5" cannot inject a fake trusted proxy hop
  const cidrSpoof = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'for=1.2.3.4, for=203.0.113.9;ext="a,for=10.0.0.5", for=10.0.0.2;proto=https',
    },
  });
  expect(resolveClient(cidrSpoof, "10.0.0.1", cidrFwd)).toEqual({
    ip: "203.0.113.9",
    proto: "http",
    host: "app.example",
    origin: "http://app.example",
  });

  // Real client 203.0.113.9 behind trusted proxy 10.0.0.2 with quoted comma + escaped quote in attacker prefix
  const realClient = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'for=1.2.3.4;ext="a\\",for=10.0.0.5;for=10.0.0.6", for=203.0.113.9;proto=https',
    },
  });
  expect(resolveClient(realClient, "10.0.0.1", cidrFwd).ip).toBe("203.0.113.9");

  // Multi-hop (hops: 2): quoted comma in first element must NOT shift hop index
  const hops2 = compileTrustProxy({ hops: 2, header: "forwarded" })!;
  const multiHop = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'for=1.2.3.4;ext="x,for=5.5.5.5", for=203.0.113.9;proto=https, for=10.0.0.2;proto=http',
    },
  });
  expect(resolveClient(multiHop, "10.0.0.1", hops2)).toEqual({
    ip: "203.0.113.9",
    proto: "https",
    host: "app.example",
    origin: "https://app.example",
  });

  // Semicolon inside quoted parameter must NOT inject a fake for=
  const quotedSemi = new Request("http://127.0.0.1:4381/", {
    headers: {
      Host: "app.example",
      Forwarded: 'ext="a;for=1.2.3.4";for=203.0.113.9;proto=https',
    },
  });
  expect(resolveClient(quotedSemi, "10.0.0.1", compileTrustProxy({ hops: 1, header: "forwarded" })!).ip).toBe(
    "203.0.113.9",
  );
});
