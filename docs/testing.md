# Testing

Test pages, forms, API endpoints, sessions, and islands in memory with `bun test` — no server, port, or `dist/` build required.

```ts
import { expect, test } from "bun:test";
import { createTestApp, renderIsland } from "bloodjet/test";
import Counter from "./counter";

test("pages, forms, API, and auth", async () => {
  using app = await createTestApp(import.meta.dir);

  expect((await app.get("/")).status).toBe(200);
  const md = await app.get("/", { headers: { Accept: "text/markdown" } });
  expect(md.headers.get("content-type")).toContain("text/markdown");

  // Forms send CSRF headers automatically; override Sec-Fetch-Site to test rejection
  const ok = await app.submit("/contact/", { email: "ada@example.com" }, { follow: true });
  expect(ok.status).toBe(200);

  // API helpers JSON-encode plain objects/arrays automatically
  const created = await app.post("/api/items", { title: "Ship v1" });
  expect(created.status).toBe(201);

  // Isolated per-user sessions with cookie jars
  const ada = await app.signIn("/login/", { email: "ada@example.com", password: "secret" });
  expect((await ada.get("/account/")).status).toBe(200);
  expect((await app.get("/account/")).status).toBe(401);
});

test("island renders and checks serializable props", async () => {
  const { html, props } = await renderIsland(Counter, { start: 5 });
  expect(props).toEqual({ start: 5 });
  expect(html).toContain(">5</button>");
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
| `renderIsland(Comp, props)` | SSRs an `island()` or `enhance()` component and validates Bloodjet prop serialization (`Date`, `Map`, `Set`, `BigInt`, `URL`, `RegExp`, `Uint8Array`). |
