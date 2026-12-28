import { expect, test } from "bun:test";
import { normalizeHostRequest } from "../src/routing/rules";

test("F-10: normalizeHostRequest validates Host even when req.url matches cachedOriginPrefix", () => {
  // Prime cachedOriginPrefix with a valid request
  const ok = normalizeHostRequest(new Request("http://good.local:4381/a", { headers: { Host: "good.local:4381" } }));
  expect(ok instanceof Request).toBe(true);

  // Synthetic/proxied Request whose url still starts with the cached prefix but carries a malformed Host header
  const bad = normalizeHostRequest(
    new Request("http://good.local:4381/b", { headers: { Host: "evil.com/../../bad" } }),
  );
  expect(bad instanceof Response).toBe(true);
  expect((bad as Response).status).toBe(400);

  // Missing Host header on an absolute URL with cached prefix must also fail (400)
  const missingHost = normalizeHostRequest(new Request("http://good.local:4381/c"));
  expect(missingHost instanceof Response).toBe(true);
  expect((missingHost as Response).status).toBe(400);
});
