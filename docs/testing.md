# Testing

Test pages and API responses in memory with Bun. Start with a request to your home page when you want to catch routing or rendering errors before deploying.

## Run an example

Save this as `site.test.ts` next to `site.tsx` in a fresh starter and run `bun test`.

```ts
import { expect, test } from "bun:test";
import { createTestApp } from "bloodjet/test";

test("home page", async () => {
  using app = await createTestApp(import.meta.dir);
  expect((await app.get("/")).status).toBe(200);
});
```

Import `createTestApp` and `renderIsland` from `bloodjet/test` to test pages, forms, API endpoints, authentication, and islands directly with `bun test` — no server, no port, and no `dist/` directory needed.

## Requesting Pages

`createTestApp(root)` compiles your site in memory and dispatches requests through the full Bloodjet pipeline (routing, middleware, redirects, rewrites, headers, Markdown twins, compression, and streaming):

```ts
import { expect, test } from "bun:test";
import { createTestApp } from "bloodjet/test";

test("home page renders HTML and Markdown twin", async () => {
  using app = await createTestApp(import.meta.dir + "/..");

  const res = await app.get("/");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("<h1>Welcome</h1>");

  const md = await app.get("/", { headers: { Accept: "text/markdown" } });
  expect(md.headers.get("content-type")).toContain("text/markdown");
  expect(await md.text()).toContain("# Welcome");
});
```

- Relative paths — including security probes starting with `//` or `\` (like `//members/`) — stay on `app.origin` verbatim rather than being parsed as another host.
- Pass `{ follow: true }` to follow same-origin redirects (up to 10 hops, preserving method and body on `307`/`308` and carrying cookies across hops).
- Pass `{ build: false }` to test an already-built `dist/` directory, or `{ origin: "https://example.com" }` to customize the origin (defaults to `http://localhost`, where `Secure` cookies are sent just like Chromium).
- Compression negotiates automatically whenever you send `Accept-Encoding: gzip` or `br`. Plain string `Response` bodies get `text/plain;charset=utf-8` matching `bloodjet start` (set `Content-Type` explicitly when returning raw binary `Uint8Array`s).

## Submitting Forms

`app.submit(path, data, init?)` encodes plain objects as `application/x-www-form-urlencoded` (or `multipart/form-data` when any value is a `Blob`/`File`) and sends same-origin CSRF headers automatically:

```ts
test("contact form validates input and redirects on success", async () => {
  using app = await createTestApp(import.meta.dir + "/..");

  const invalid = await app.submit("/contact/", { email: "not-an-email" });
  expect(invalid.status).toBe(200);
  expect(await invalid.text()).toContain("role=\"alert\"");

  const redirected = await app.submit("/contact/", { email: "ada@example.com" });
  expect(redirected.status).toBe(303);
  expect(redirected.headers.get("location")).toBe("/thanks/");

  const final = await app.submit("/contact/", { email: "ada@example.com" }, { follow: true });
  expect(final.status).toBe(200);
  expect(await final.text()).toContain("Thanks");
});
```

Override `Origin` or `Sec-Fetch-Site` to verify cross-site CSRF rejection:

```ts
const blocked = await app.submit("/contact/", { email: "eve@evil.test" }, {
  headers: { "Sec-Fetch-Site": "cross-site" },
});
expect(blocked.status).toBe(403);
```

## Calling API Endpoints

`get`, `post`, `put`, `patch`, and `delete` automatically JSON-encode plain objects and arrays with `Content-Type: application/json`:

```ts
test("items API creates and fetches records", async () => {
  using app = await createTestApp(import.meta.dir + "/..");

  const created = await app.post("/api/items", { title: "Ship v1" });
  expect(created.status).toBe(201);
  const item = await created.json();

  const fetched = await app.get(`/api/items/${item.id}`);
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toEqual(item);
});
```

## Signing In & Multi-User Sessions

Every client keeps an RFC 6265 cookie jar (`Path` scoping, longest-path-first ordering, `Secure` enforcement on non-loopback HTTP, and `Max-Age=0`/`Expires` deletion), exposed via `client.cookies`.

- **`app.signIn(path, credentials)`** creates an isolated session, submits credentials (form by default, or JSON if `Content-Type: application/json` is set), throws if the response is HTTP 400+, and returns the signed-in client without mutating `app`.
- **`app.session({ cookies, headers })`** creates an isolated client pre-seeded with cookies or auth headers. To sign in once and reuse auth safely across tests without logout tests poisoning shared state, clone cookies into a fresh session: `app.session({ cookies: Object.fromEntries(ada.cookies) })`.

```ts
test("protected routes require sign-in and isolate users", async () => {
  using app = await createTestApp(import.meta.dir + "/..");

  expect((await app.get("/account/")).status).toBe(401);

  const ada = await app.signIn("/login/", { email: "ada@example.com", password: "secret" });
  expect((await ada.get("/account/")).status).toBe(200);
  expect(await (await ada.get("/account/")).text()).toContain("ada@example.com");

  expect((await app.get("/account/")).status).toBe(401);
  const api = app.session({ headers: { authorization: "Bearer test-token" } });
  expect((await api.get("/api/me")).status).toBe(200);
});
```

## Testing Islands

`renderIsland(Island, props)` renders any `island()` or `enhance()` component in `bun test` with Bloodjet prop-serialization checks (including typed `Date`, `Map`, `Set`, `BigInt`, `URL`, `RegExp`, and `Uint8Array` props) and ID scoping — without bundling a fake DOM (`jsdom` lacks `IntersectionObserver` used by `"visible"` islands, `happy-dom` stubs it as a no-op, and neither runs layout):

```ts
import { expect, test } from "bun:test";
import { renderIsland } from "bloodjet/test";
import Counter from "../counter";

test("Counter renders initial state and rejects non-JSON props", async () => {
  const { html, props, mode } = await renderIsland(Counter, { start: 5 });
  expect(mode).toBe("load");
  expect(props).toEqual({ start: 5 });
  expect(html).toContain(">5</button>");

  await expect(renderIsland(Counter, { start: (() => 1) as never })).rejects.toThrow("JSON data");
});
```

## Browser Test Recipe (Playwright)

Use `bloodjet/test` for fast server, form, auth, and island render tests. Use a real browser for client-side hydration, `"visible"`/`"idle"`/`"media:..."` triggers, focus order, and layout. Prefer accessible queries (`getByRole`, `getByLabel`, `getByText`) over test IDs or CSS classes so tests match how users and assistive tech interact with your page.

Install Playwright (`bun add -d @playwright/test`) and point `webServer` at the built app:

```ts
// playwright.config.ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  use: { baseURL: "http://127.0.0.1:4399" },
  webServer: {
    command: "bun run build && PORT=4399 bun run start",
    url: "http://127.0.0.1:4399/",
    reuseExistingServer: !process.env.CI,
  },
});
```

```ts
// e2e/counter.spec.ts
import { expect, test } from "@playwright/test";

test("counter island hydrates and increments in a real browser", async ({ page }) => {
  await page.goto("/");
  const btn = page.getByRole("button");
  await expect(btn).toHaveText("Count: 0");
  await btn.click();
  await expect(btn).toHaveText("Count: 1");
});
```

Run `bunx playwright test`.
