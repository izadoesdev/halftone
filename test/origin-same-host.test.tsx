import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.origin-host-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("checkOrigin allows same-origin Fetch Metadata posts on www/preview hosts and enforces Site.origin when Sec-Fetch-Site is absent", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://shop.test",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/form/", meta: { title: "Form" }, render: () => <main>Form</main>, action: () => ({ ok: true }) },
      ],
    } satisfies Site;`,
  );
  await publish(root);
  using srv = await start(root, 0);

  // Same-origin browser posts (Sec-Fetch-Site: same-origin) on www/preview aliases succeed (200)
  for (const host of ["www.shop.test", "pr-7.preview.test"]) {
    const res = await fetch(srv.url.origin + "/form/", {
      method: "POST",
      headers: {
        Host: host,
        Origin: `https://${host}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "a=1",
    });
    expect(res.status).toBe(200);
  }

  // Without Sec-Fetch-Site, Origin must match Site.origin (Host header alone cannot bypass Site.origin)
  const canonical = await fetch(srv.url.origin + "/form/", {
    method: "POST",
    headers: {
      Host: "shop.test",
      Origin: "https://shop.test",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "a=1",
  });
  expect(canonical.status).toBe(200);

  const spoofedHost = await fetch(srv.url.origin + "/form/", {
    method: "POST",
    headers: {
      Host: "evil.test",
      Origin: "http://evil.test",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "a=1",
  });
  expect(spoofedHost.status).toBe(403);

  // Cross-site posts from evil.test MUST be rejected (403)
  for (const host of ["shop.test", "www.shop.test", "pr-7.preview.test"]) {
    const cross = await fetch(srv.url.origin + "/form/", {
      method: "POST",
      headers: {
        Host: host,
        Origin: "https://evil.test",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "a=1",
    });
    expect(cross.status).toBe(403);
  }
});
