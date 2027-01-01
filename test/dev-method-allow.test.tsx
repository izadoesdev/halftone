import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.dev-allow-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("dev and prod both advertise POST in 405 Allow header on live pages with action", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        { path: "/contact/", meta: { title: "Contact" }, render: () => <main>Contact</main>, action: () => ({ ok: true }) },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using srv = await open(root, 0);
    for (const method of ["OPTIONS", "DELETE", "PUT"]) {
      const r = await fetch(new URL("/contact/", srv.url), { method });
      expect(r.status).toBe(405);
      const allow = (r.headers.get("allow") ?? "")
        .split(",")
        .map((s) => s.trim())
        .sort();
      expect(allow).toEqual(["GET", "HEAD", "POST"]);
    }
  }
});

test("the page after a form that no page took has the language, name and address of the site", async () => {
  await write(
    "site.tsx",
    `export default {
      basePath: "/shop",
      meta: { title: "متجر", lang: "ar", dir: "rtl" },
      pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }],
    };`,
  );
  await publish(root);
  for (const open of [start, dev]) {
    using server = await open(root, 0);
    const answer = await fetch(new URL("/shop/", server.url), { method: "POST", headers: { Accept: "text/html" } });
    expect(answer.status).toBe(405);
    const page = await answer.text();
    expect(page).toContain('<html lang="ar" dir="rtl">');
    expect(page).toContain("<title>النموذج لم يُرسل · متجر</title>");
    expect(page).toContain('href="/shop/"');
  }
});
