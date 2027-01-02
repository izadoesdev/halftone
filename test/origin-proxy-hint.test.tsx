import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.origin-hint-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("origin mismatch 403 hint: normal 403 + custom /403 preserved in prod, deduped one-shot server log pointing to Site.origin (no proxy advice), actionable hint in dev", async () => {
  await write("api/save.ts", "export const POST = () => Response.json({ ok: true });");
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      trustProxy: 1,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/403", meta: { title: "Denied" }, body: <main><h1>Custom 403 Page</h1></main> },
        { path: "/contact/", meta: { title: "Contact" }, render: () => <main>Contact</main>, action: () => ({ ok: true }) },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  const uniqueOrigin = `https://origin-hint-${Bun.randomUUIDv7().slice(0, 8)}.example.com`;
  const crossHeaders = {
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Forwarded-For": "203.0.113.5",
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": new URL(uniqueOrigin).host,
    Origin: uniqueOrigin,
  };

  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    // 1) Production: normal 403 responses (custom /403 preserved, ZERO config leak in body), server warns ONCE across many requests
    using prod = await start(root, 0);
    const pBase = prod.url.origin;

    const pHtml = await fetch(pBase + "/contact/", {
      method: "POST",
      headers: { ...crossHeaders, Accept: "text/html" },
      body: "a=1",
    });
    expect(pHtml.status).toBe(403);
    const pHtmlText = await pHtml.text();
    expect(pHtmlText).toContain("Custom 403 Page");
    expect(pHtmlText).not.toContain("trustProxy");
    expect(pHtmlText).not.toContain("Site.origin");

    const pJson = await fetch(pBase + "/contact/", {
      method: "POST",
      headers: { ...crossHeaders, "x-bloodjet-form": "1" },
      body: "a=1",
    });
    expect(pJson.status).toBe(403);
    const pJsonBody = (await pJson.json()) as { formErrors: string[] };
    expect(pJsonBody.formErrors).toEqual(["Cross-site form post"]);

    const pApi = await fetch(pBase + "/api/save", { method: "POST", headers: crossHeaders, body: "a=1" });
    expect(pApi.status).toBe(403);
    expect(await pApi.text()).toBe("Cross-site request forbidden");

    // Repeated outsider requests must NOT flood server logs
    for (let i = 0; i < 8; i++) {
      await fetch(pBase + "/contact/", { method: "POST", headers: crossHeaders, body: "a=1" });
    }
    const hintLogs = warnSpy.mock.calls.filter((c) => String(c[0]).includes("Site.origin"));
    expect(hintLogs.length).toBe(1);
    expect(String(hintLogs[0]![0])).toContain("Site.origin");
    expect(String(hintLogs[0]![0])).not.toContain("host: true");
    expect(String(hintLogs[0]![0])).not.toContain("trustProxy");

    // 2) Dev: surfaces crisp Site.origin hint directly in 403 responses
    using devSrv = dev(root, 0);
    const dBase = devSrv.url.origin;

    const dPlain = await fetch(dBase + "/contact/", { method: "POST", headers: crossHeaders, body: "a=1" });
    expect(dPlain.status).toBe(403);
    const dPlainText = await dPlain.text();
    expect(dPlainText).toContain("Cross-site form post");
    expect(dPlainText).toContain("Site.origin");
    expect(dPlainText).not.toContain("host: true");

    const dJson = await fetch(dBase + "/contact/", {
      method: "POST",
      headers: { ...crossHeaders, "x-bloodjet-form": "1" },
      body: "a=1",
    });
    expect(dJson.status).toBe(403);
    const dJsonBody = (await dJson.json()) as { formErrors: string[] };
    expect(dJsonBody.formErrors[0]).toContain("Site.origin");

    const dApi = await fetch(dBase + "/api/save", { method: "POST", headers: crossHeaders, body: "a=1" });
    expect(dApi.status).toBe(403);
    const dApiText = await dApi.text();
    expect(dApiText).toContain("Site.origin");
    expect(dApiText).not.toContain("host: true");
  } finally {
    warnSpy.mockRestore();
  }
});
