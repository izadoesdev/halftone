# Testing

Test pages, forms, API endpoints, sessions, and islands in memory with `bun test` (no server, port, or `dist/` build required). These tests are for a site with the [contact form](routing-and-forms.md), a sign-in at `/login/`, an `/account/` that sends guests there, and an API at `/api/items`:

```ts
import { expect, test } from "bun:test";
import { createTestApp, findVisitorLeaks, renderIsland } from "bloodjet/test";

test("pages, forms, API, and auth", async () => {
  using app = await createTestApp(import.meta.dir);

  expect((await app.get("/")).status).toBe(200);
  const md = await app.get("/", { headers: { Accept: "text/markdown" } });
  expect(md.headers.get("content-type")).toContain("text/markdown");

  // Forms send CSRF headers automatically; override Sec-Fetch-Site to test rejection
  const ok = await app.submit("/contact/", { email: "ada@example.com", message: "Hello there" }, { follow: true });
  expect(ok.status).toBe(200);

  // API helpers JSON-encode plain objects/arrays automatically
  const created = await app.post("/api/items", { title: "Ship v1" });
  expect(created.status).toBe(201);

  // Isolated per-user sessions with cookie jars
  const ada = await app.signIn("/login/", { email: "ada@example.com", password: "secret" });
  expect((await ada.get("/account/")).status).toBe(200);
  expect((await app.get("/account/")).headers.get("location")).toBe("/login/");
});

test("no visitor sees another visitor's data", async () => {
  using app = await createTestApp(import.meta.dir);
  const ada = await app.signIn("/login/", { email: "ada@example.com", password: "secret" });
  const bob = await app.signIn("/login/", { email: "bob@example.com", password: "secret" });
  const { leaks, skipped } = await findVisitorLeaks(app, ["/", "/account/"], [ada, bob]);
  expect(leaks).toEqual([]);
  expect(skipped).toEqual([]); // pages that answered one of the three with an error, which are not compared at all
});

test("island renders and checks serializable props", async () => {
  using _app = await createTestApp(import.meta.dir);
  const { default: Counter } = await import("./counter"); // only after createTestApp(), which makes it an island
  const { html, props } = await renderIsland(Counter, { start: 5 });
  expect(props).toEqual({ start: 5 });
  expect(html).toContain("Count: 5");
});
```

For real browser hydration, `"visible"`/`"idle"` triggers, and focus/layout checks, install `@playwright/test` and point `webServer.command` at `bun run build && PORT=4399 bun run start`.

## Reference

| Helper / Option | Behavior |
| --- | --- |
| `createTestApp(root, opts?)` | Compiles site in memory through routing, middleware, redirects, Markdown twins, compression, and streaming. Options: `{ build: false }` (use existing `dist/`), `{ origin }` (defaults to `http://localhost`, where `Secure` cookies work). |
| `get` / `post` / `put` / `patch` / `delete` | Relative paths stay on `app.origin`. Pass `{ follow: true }` to follow up to 10 same-origin redirects carrying cookies. |
| `submit(path, data, init?)` | Encodes as `application/x-www-form-urlencoded` (or `multipart/form-data` if any value is a `File`/`Blob`) with same-origin CSRF headers. |
| `signIn(path, creds)` / `session(opts)` | Returns an isolated `TestClient` with its own RFC 6265 `cookies` jar. Clone auth safely via `app.session({ cookies: Object.fromEntries(ada.cookies) })` or pass `{ headers: { authorization: "Bearer ..." } }`. |
| `findVisitorLeaks(app, paths, [ada, bob]?)` | Loads the paths signed out and as both clients, and returns `{ leaks, skipped }`: what one visitor was shown because another came by. Without clients it uses made-up cookies. A net, [not a proof](security.md#two-visitors-one-page). |
| `renderIsland(Comp, props)` | SSRs a `"use client"` or `enhance()` component, imported after `createTestApp()`, and validates Bloodjet prop serialization (`Date`, `Map`, `Set`, `BigInt`, `URL`, `RegExp`, `Uint8Array`). |
