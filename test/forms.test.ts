import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import {
  actions,
  defineAction,
  fail,
  Form,
  formAction,
  isSecretField,
  parseForm,
  type StandardSchemaV1,
} from "../src/batteries/forms";
import { callAction } from "../src/client/forms-client";
import { redirect, unauthorized } from "../src/index";
import { checkOrigin } from "../src/routing/origin";
import { start } from "../src/server/serve";
import { launchChrome } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium, skipIfNoRedis } from "./_platform";

let root: string;
const write = (path: string, body: string) => Bun.write(`${root}/${path}`, body);

beforeEach(() => {
  root = `${import.meta.dir}/.forms-${Bun.randomUUIDv7()}`;
});
afterEach(() => rmSafe(root));

function mockStandardSchema<O>(
  validate: StandardSchemaV1<unknown, O>["~standard"]["validate"],
): StandardSchemaV1<Record<string, unknown>, O> {
  return { "~standard": { version: 1, vendor: "test-lib", validate } };
}

const mkCtx = () => ({ params: {}, locals: {}, cookies: new Bun.CookieMap(), result: undefined }) as any;

describe("CSRF & shared origin validation", () => {
  const req = (url: string, headers: HeadersInit = {}) => new Request(url, { method: "POST", headers });

  test("rejects cross-site, same-site, null, empty, malformed, prefix, downgrade, and cookie+missing-origin posts", () => {
    const base = "https://example.com/submit/";
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "cross-site", Origin: "https://evil.com" })),
    ).toBe(false);
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "same-site", Origin: "https://sub.example.com" })),
    ).toBe(false);
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "same-origin", Origin: "https://evil.com" })),
    ).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "same-origin", Origin: "null" }))).toBe(
      false,
    );
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "null" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com https://evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com,https://evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com/path" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://user:pass@example.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com.evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "file://" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "http://example.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Referer: "https://evil.com/phish" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Cookie: "sid=secret" }), { requireOrigin: true })).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Cookie: "sid=secret" }))).toBe(true);
    expect(checkOrigin(req(base, { Host: "example.com" }), { requireOrigin: true })).toBe(false);
  });

  test("handles RFC 1123 case-insensitive Host, default ports, IPv6, Referer fallback, and unknown Sec-Fetch-Site", () => {
    expect(checkOrigin(req("https://example.com/p/", { Host: "EXAMPLE.COM", Origin: "https://example.com" }))).toBe(
      true,
    );
    expect(checkOrigin(req("https://example.com/p/", { Host: "example.com", Origin: "https://example.com:443" }))).toBe(
      true,
    );
    expect(checkOrigin(req("http://[::1]:3000/p/", { Host: "[::1]:3000", Origin: "http://[::1]:3000" }))).toBe(true);
    expect(
      checkOrigin(req("https://example.com/p/", { Host: "example.com", Referer: "https://example.com/form?a=1" })),
    ).toBe(true);
    expect(
      checkOrigin(
        req("https://example.com/p/", {
          Host: "example.com",
          "Sec-Fetch-Site": "future-mode",
          Origin: "https://example.com",
        }),
      ),
    ).toBe(true);
    expect(
      checkOrigin(
        req("https://example.com/p/", {
          Host: "example.com",
          "Sec-Fetch-Site": "future-mode",
          Origin: "https://evil.com",
        }),
      ),
    ).toBe(false);
  });

  test("supports reverse proxies via site.origin, TLS termination, allowedOrigins, and verified ClientInfo", () => {
    expect(
      checkOrigin(
        req("http://127.0.0.1:3000/p/", {
          Host: "127.0.0.1:3000",
          Origin: "https://app.example.com",
          "Sec-Fetch-Site": "same-origin",
        }),
        { origin: "https://app.example.com" },
      ),
    ).toBe(true);
    expect(
      checkOrigin(
        req("http://app.example.com/p/", {
          Host: "app.example.com",
          Origin: "https://app.example.com",
          "Sec-Fetch-Site": "same-origin",
        }),
      ),
    ).toBe(true);
    expect(
      checkOrigin(
        req("http://127.0.0.1:3000/p/", {
          Host: "127.0.0.1:3000",
          "X-Forwarded-Host": "evil.com",
          "X-Forwarded-Proto": "https",
          Origin: "https://evil.com",
        }),
      ),
    ).toBe(false);
    const trustedClient = {
      ip: "203.0.113.5",
      proto: "https" as const,
      host: "public.example.com",
      origin: "https://public.example.com",
      trusted: true,
    };
    expect(
      checkOrigin(req("http://127.0.0.1:3000/p/", { Host: "127.0.0.1:3000", Origin: "https://public.example.com" }), {
        client: trustedClient,
      }),
    ).toBe(true);
    expect(
      checkOrigin(req("http://127.0.0.1:3000/p/", { Host: "127.0.0.1:3000", Origin: "https://evil.com" }), {
        client: trustedClient,
      }),
    ).toBe(false);
    expect(
      checkOrigin(
        req("https://app.example.com/p/", {
          Host: "app.example.com",
          "Sec-Fetch-Site": "cross-site",
          Origin: "https://partner.example",
        }),
        { allowedOrigins: ["https://partner.example", "null"] },
      ),
    ).toBe(true);
    expect(
      checkOrigin(
        req("https://app.example.com/p/", { Host: "app.example.com", "Sec-Fetch-Site": "cross-site", Origin: "null" }),
        { allowedOrigins: ["null"] },
      ),
    ).toBe(false);
  });
});

describe("Whole-word secret redaction (ordinary vs sensitive fields)", () => {
  const ordinaryFields = [
    "shippingAddress",
    "opinion",
    "mapping",
    "company_secretary",
    "tokens_used",
    "cardHolder",
    "cardholderName",
    "keyword",
    "pinpoint",
    "spinner",
    "couponCode",
    "accountName",
    "accountType",
    "postcode",
    "billingAddress",
    "username",
    "phone",
    "email",
    "title",
    "notes",
  ];
  const secretFields = [
    "password",
    "confirmPassword",
    "new_password",
    "passwd",
    "passcode",
    "pin",
    "pinCode",
    "atm_pin",
    "secret",
    "client_secret",
    "apiSecret",
    "token",
    "csrf_token",
    "accessToken",
    "apiKey",
    "api_key",
    "privateKey",
    "cvv",
    "cvc",
    "cardNumber",
    "card_number",
    "creditCardNumber",
    "cc_num",
    "ccNumber",
    "iban",
    "ssn",
    "accountNumber",
    "routingNumber",
    "bank_account",
    "otp",
    "_csrf",
    "_internal",
  ];

  test("keeps all ordinary English field names and redacts whole-word secrets, card numbers, and bank fields", async () => {
    for (const f of ordinaryFields) expect(isSecretField(f)).toBe(false);
    for (const f of secretFields) expect(isSecretField(f)).toBe(true);

    const params = new URLSearchParams();
    for (const f of ordinaryFields) params.set(f, `val-${f}`);
    for (const f of secretFields) params.set(f, `sec-${f}`);

    const res = await parseForm(new Request("http://localhost/checkout", { method: "POST", body: params }), () =>
      fail({ email: "bad" }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      for (const f of ordinaryFields) expect(res.values[f]).toBe(`val-${f}`);
      for (const f of secretFields) expect(res.values[f]).toBeUndefined();
    }
  });
});

describe("Content-Type tricks, prototype pollution, nested/repeated fields, huge & slow bodies", () => {
  const passAll = (raw: Record<string, unknown>) => raw;

  test("rejects text/plain JSON smuggling, missing content-type, and mismatched accept with 415", async () => {
    const P = defineAction(passAll, (d) => d);
    const textPlain = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: '{"email":"victim@example.com","_":"="}',
    });
    expect((await P(textPlain.clone())).status).toBe(415);
    expect(((await parseForm(textPlain.clone(), passAll)) as any).status).toBe(415);

    const noCt = new Request("http://localhost/api", { method: "POST", body: "a=1" });
    expect(((await parseForm(noCt, passAll)) as any).status).toBe(415);

    const problemJson = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/problem+json; charset=utf-8" },
      body: JSON.stringify({ ok: 1 }),
    });
    expect((await P(problemJson)).status).toBe(200);

    const jsonOnly = defineAction(passAll, (d) => d, { accept: "json" });
    expect(
      (
        await jsonOnly(
          new Request("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "a=1",
          }),
        )
      ).status,
    ).toBe(415);

    const formOnly = defineAction(passAll, (d) => d, { accept: "form" });
    expect(
      (
        await formOnly(
          new Request("http://localhost/api", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: '{"a":1}',
          }),
        )
      ).status,
    ).toBe(415);

    const badMultipart = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=---missing" },
      body: "not valid multipart",
    });
    expect(((await parseForm(badMultipart, passAll)) as any).status).toBe(400);
  });

  test("blocks prototype pollution across JSON, urlencoded, dot/bracket paths, and actions()", async () => {
    const P = defineAction(passAll, (d) => d);
    expect(
      (
        await P(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: '{"__proto__":{"polluted":true}}',
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await P(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: '{"user":{"constructor":{"prototype":{"pwn":1}}}}',
          }),
        )
      ).status,
    ).toBe(400);

    for (const payload of [
      "__proto__[polluted]=yes",
      "a.__proto__.polluted=yes",
      "a[constructor][prototype]=yes",
      "prototype=yes",
    ]) {
      const r = new Request("http://localhost/a", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: payload,
      });
      expect(((await parseForm(r, passAll)) as any).status).toBe(400);
    }
    expect(({} as any).polluted).toBeUndefined();

    const single = actions({ save: () => "ok" });
    expect(
      await single(
        new Request("http://localhost/p", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "x=1",
        }),
        mkCtx(),
      ),
    ).toBe("ok");
    for (const bad of ["__proto__", "constructor", "toString", "other"]) {
      const r = new Request(`http://localhost/p?_action=${bad}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "x=1",
      });
      expect(((await single(r, mkCtx())) as any).status).toBe(400);
    }
    let firstRuns = 0;
    const multi = actions({
      create: () => {
        firstRuns++;
        return "created";
      },
      remove: () => "removed",
    });
    for (const bad of ["", "__proto__", "constructor", "toString", "unknown"]) {
      const r = new Request(`http://localhost/p${bad ? `?_action=${bad}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "x=1",
      });
      const res = (await multi(r, mkCtx())) as any;
      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      expect(res.formErrors[0]).toContain("create, remove");
    }
    expect(firstRuns).toBe(0);
  });

  test("handles nested/repeated fields and rejects excessive depth, field counts, huge indices, and path conflicts", async () => {
    const okForm = new Request("http://localhost/a", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "tags[]=ts&tags[]=bun&solo[]=one&dup=a&dup=b&items[0].name=Apple&items[0].qty=2&items[1].name=Pear",
    });
    expect(await parseForm(okForm, passAll)).toEqual({
      ok: true,
      data: {
        tags: ["ts", "bun"],
        solo: ["one"],
        dup: ["a", "b"],
        items: [{ name: "Apple", qty: "2" }, { name: "Pear" }],
      },
    });

    const P = defineAction(passAll, (d) => d);
    const deepJson = "[".repeat(500) + "]".repeat(500);
    expect(
      (
        await P(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: deepJson,
          }),
        )
      ).status,
    ).toBe(400);

    const deepField = `${Array.from({ length: 18 }, (_, i) => `k${i}`).join(".")}=1`;
    expect(
      (
        (await parseForm(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: deepField,
          }),
          passAll,
        )) as any
      ).status,
    ).toBe(400);

    for (const bad of [
      "items[999999]=x",
      "a=1&a.b=2",
      "a.b=1&a=2",
      "items[0]=1&items[foo]=2",
      "a=1&a[]=2",
      "a[0=1",
      "a..b=1",
      ".a=1",
    ]) {
      const r = new Request("http://localhost/a", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: bad,
      });
      expect(((await parseForm(r, passAll)) as any).status).toBe(400);
    }

    const many = Array.from({ length: 25 }, (_, i) => `f${i}=1`).join("&");
    expect(
      (
        (await parseForm(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: many,
          }),
          passAll,
          { maxFields: 10 },
        )) as any
      ).status,
    ).toBe(400);
  });

  test("enforces maxBytes (413) on Content-Length & streaming bodies and timeoutMs (408) on slow bodies", async () => {
    const P = defineAction(passAll, (d) => d, { maxBytes: 128 });
    expect(
      (
        await P(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": "999999" },
            body: '{"a":1}',
          }),
        )
      ).status,
    ).toBe(413);

    let chunksSent = 0;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (chunksSent >= 100) {
          ctrl.close();
          return;
        }
        chunksSent++;
        ctrl.enqueue(new Uint8Array(64).fill(97));
      },
    });
    expect(
      (
        (await parseForm(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: bigStream,
          }),
          passAll,
          { maxBytes: 128 },
        )) as any
      ).status,
    ).toBe(413);
    expect(chunksSent).toBeLessThan(10);

    let cancelled = false;
    const slowStream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("a="));
        await Bun.sleep(250);
        try {
          ctrl.enqueue(new TextEncoder().encode("b"));
          ctrl.close();
        } catch {}
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(
      (
        (await parseForm(
          new Request("http://localhost/a", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: slowStream,
          }),
          passAll,
          { timeoutMs: 60 },
        )) as any
      ).status,
    ).toBe(408);
    expect(cancelled).toBe(true);
  });
});

describe("Standard Schema v1, Conform emptyAsUndefined, and file fields", () => {
  test("supports sync/async Standard Schema v1 and strips empty HTML strings while keeping user values", async () => {
    const schema = mockStandardSchema<{ email: string; website?: string }>(async (val) => {
      await Bun.sleep(5);
      const o = val as Record<string, unknown>;
      const issues: { message: string; path: ({ key: string } | string)[] }[] = [];
      if (o.email === undefined) issues.push({ message: "Email is required", path: [{ key: "email" }] });
      if (o.website !== undefined && !String(o.website).startsWith("https://"))
        issues.push({ message: "Invalid URL", path: ["website"] });
      return issues.length
        ? { issues }
        : { value: { email: String(o.email), website: o.website as string | undefined } };
    });

    const okReq = new Request("http://localhost/p", {
      method: "POST",
      body: new URLSearchParams({ email: "ada@example.com", website: "" }),
    });
    expect(await parseForm(okReq, schema)).toEqual({
      ok: true,
      data: { email: "ada@example.com", website: undefined },
    });

    const badReq = new Request("http://localhost/p", {
      method: "POST",
      body: new URLSearchParams({ email: "", website: "bad", shippingAddress: "1 Main" }),
    });
    const badRes = await parseForm(badReq, schema);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.errors).toEqual({ email: ["Email is required"], website: ["Invalid URL"] });
      expect(badRes.values).toEqual({ email: "", website: "bad", shippingAddress: "1 Main" });
    }
  });

  test("handles single/multi file fields, Unicode filenames, and browser empty ghost File inputs", async () => {
    const fd = new FormData();
    fd.set("doc", new File(["hello"], "résumé-🚀.txt", { type: "text/plain" }));
    fd.set("optionalAvatar", new File([], "", { type: "application/octet-stream" }));
    fd.set("namedEmpty", new File([], "empty.txt", { type: "text/plain" }));
    fd.append("photos[]", new File(["a"], "a.png", { type: "image/png" }));
    fd.append("photos[]", new File(["b"], "b.png", { type: "image/png" }));
    fd.append("emptyMulti[]", new File([], "", { type: "application/octet-stream" }));

    const res = await parseForm(new Request("http://localhost/upload", { method: "POST", body: fd }), (d) => d);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const d = res.data as any;
      expect(d.doc.name).toBe("résumé-🚀.txt");
      expect(d.optionalAvatar).toBeUndefined();
      expect(d.namedEmpty.name).toBe("empty.txt");
      expect(d.photos).toHaveLength(2);
      expect(d.emptyMulti).toEqual([]);
    }
  });
});

describe("Full-stack integration & lazy-loading", () => {
  test("importing bloodjet/forms never loads forms-client or sqlite", () => {
    const check = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'await import("./src/batteries/forms.ts"); const k = Object.keys(require.cache).filter(x => x.includes("forms-client") || x.includes("sqlite")); if (k.length) throw new Error("Eagerly loaded: " + k.join(","));',
      ],
      { cwd: `${import.meta.dir}/..` },
    );
    expect(check.exitCode).toBe(0);
  });

  test("multi-action page, 422 status, PRG stripping _action, Bun.CSRF, middleware, revalidate, and typed island RPC", async () => {
    await write(
      "api/todos.ts",
      `import { defineAction, fail } from ${JSON.stringify(import.meta.dir + "/../src/batteries/forms")};
      export const POST = defineAction(
        (d) => {
          const title = String(d.title ?? "").trim();
          if (title.length < 2) return fail({ title: "At least 2 characters" });
          return { title };
        },
        async (input, { context }) => ({ id: "t1", title: input.title, user: context?.locals.user ?? "anon" }),
      );`,
    );

    await write(
      "site.tsx",
      `import { redirect, unauthorized } from ${JSON.stringify(import.meta.dir + "/../src/index")};
      import { actions, fail, formAction } from ${JSON.stringify(import.meta.dir + "/../src/batteries/forms")};

      const SECRET = "site-csrf-secret";
      const notes: string[] = [];
      let secretActionRuns = 0;
      let sharedRenders = 0;
      (globalThis as any).__formsTest = { getSecretRuns: () => secretActionRuns };

      export default {
        origin: "https://app.example.com",
        middleware(req, ctx, next) {
          const p = new URL(req.url).pathname;
          if (p.startsWith("/admin/")) {
            if (ctx.cookies.get("auth") !== "valid") return unauthorized;
            ctx.locals.user = "ada";
          }
          return next();
        },
        pages: [
          {
            path: "/",
            meta: { title: "Workspace" },
            body: null,
            render: ({ result }) => (
              <main>
                <form method="post">
                  <input type="hidden" name="_action" value="add" />
                  <input name="shippingAddress" value={result?.action === "add" ? (result.values?.shippingAddress ?? "") : ""} />
                  <input name="password" type="password" value={result?.action === "add" ? (result.values?.password ?? "") : ""} />
                  <input name="cardNumber" value={result?.action === "add" ? (result.values?.cardNumber ?? "") : ""} />
                  {result?.action === "add" && result.errors?.title && <p class="err">{result.errors.title[0]}</p>}
                  <button type="submit">Add</button>
                </form>
              </main>
            ),
            action: actions({
              add: formAction(
                (d) => {
                  const title = String(d.title ?? "").trim();
                  if (!title) return fail({ title: "Title is required" });
                  return { title };
                },
                ({ title }, { cookies }) => {
                  notes.push(title);
                  cookies.set("last", title);
                  if (title === "go") return redirect("/done/");
                },
              ),
              clear: formAction((d) => d, () => { notes.length = 0; }),
            }),
          },
          { path: "/done/", meta: { title: "Done" }, body: <h1>All done</h1> },
          {
            path: "/admin/",
            meta: { title: "Admin", robots: { index: false } },
            body: null,
            render: ({ locals }) => <p data-user={locals.user}>{Bun.CSRF.generate(SECRET, { sessionId: String(locals.user) })}</p>,
            action: formAction(
              (d) => ({ msg: String(d.msg ?? "") }),
              ({ msg }, { locals }) => { secretActionRuns++; void msg; void locals.user; },
              { csrf: { secret: SECRET, sessionId: (_, ctx) => String(ctx?.locals.user ?? "") } },
            ),
          },
          {
            path: "/shared/",
            meta: { title: "Shared" },
            body: null,
            revalidate: 60,
            render: ({ result }) => <p>R{++sharedRenders}:{result?.errors?.name?.[0] ?? "ok"}</p>,
            action: formAction((d) => (d.name ? { name: String(d.name) } : fail({ name: "Name needed" })), () => undefined),
          },
        ],
      };`,
    );

    await publish(root);
    for (const open of [start, dev]) {
      using server = await open(root, 0);
      const url = (p: string) => new URL(p, server.url).href;
      const same = { "Sec-Fetch-Site": "same-origin" };

      const bad = await fetch(url("/"), {
        method: "POST",
        headers: same,
        body: new URLSearchParams({
          _action: "add",
          title: "   ",
          shippingAddress: "1 Main St",
          password: "pw",
          cardNumber: "4242",
        }),
      });
      expect(bad.status).toBe(422);
      const badHtml = await bad.text();
      expect(badHtml).toContain("Title is required");
      expect(badHtml).toContain('value="1 Main St"');
      expect(badHtml).not.toContain('value="pw"');
      expect(badHtml).not.toContain('value="4242"');

      const saved = await fetch(url("/?page=2&_action=add"), {
        method: "POST",
        redirect: "manual",
        headers: same,
        body: new URLSearchParams({ title: "Milk" }),
      });
      expect(saved.status).toBe(303);
      expect(saved.headers.get("location")).toBe("/?page=2");
      expect(saved.headers.get("set-cookie")).toContain("last=Milk");

      const enhRedir = await fetch(url("/"), {
        method: "POST",
        redirect: "manual",
        headers: { ...same, "X-Bloodjet-Form": "1", Accept: "application/json" },
        body: new URLSearchParams({ _action: "add", title: "go" }),
      });
      expect(enhRedir.status).toBe(200);
      expect(await enhRedir.json()).toEqual({ ok: true, redirect: "/done/" });

      const unauth = await fetch(url("/admin/"), {
        method: "POST",
        headers: same,
        body: new URLSearchParams({ msg: "hi" }),
      });
      expect(unauth.status).toBe(401);
      expect((globalThis as any).__formsTest.getSecretRuns()).toBe(0);

      const adminHtml = await (await fetch(url("/admin/"), { headers: { Cookie: "auth=valid" } })).text();
      const token = adminHtml.match(/data-user="ada">([^<]+)</)![1]!;
      expect(
        (
          await fetch(url("/admin/"), {
            method: "POST",
            headers: { ...same, Cookie: "auth=valid", "X-Bloodjet-Form": "1" },
            body: new URLSearchParams({ msg: "hi", _csrf: "bad" }),
          })
        ).status,
      ).toBe(403);
      const okAdmin = await fetch(url("/admin/"), {
        method: "POST",
        headers: { ...same, Cookie: "auth=valid", "X-Bloodjet-Form": "1" },
        body: new URLSearchParams({ msg: "hi", _csrf: token }),
      });
      expect(okAdmin.status).toBe(200);
      expect(await okAdmin.json()).toEqual({ ok: true, redirect: "/admin/" });

      const rA = await (await fetch(url("/shared/"))).text();
      expect(
        (await fetch(url("/shared/"), { method: "POST", headers: same, body: new URLSearchParams({ name: "" }) }))
          .status,
      ).toBe(422);
      expect(await (await fetch(url("/shared/"))).text()).toBe(rA);
      expect(
        (
          await fetch(url("/shared/"), {
            method: "POST",
            redirect: "manual",
            headers: same,
            body: new URLSearchParams({ name: "Ada" }),
          })
        ).status,
      ).toBe(303);
      expect(await (await fetch(url("/shared/"))).text()).not.toBe(rA);

      const rpcErr = await callAction(url("/api/todos"), { title: "x" }, { headers: same });
      expect(rpcErr.ok).toBe(false);
      const rpcOk = await callAction(url("/api/todos"), { title: "Ship forms" }, { headers: same });
      expect(rpcOk).toEqual({
        ok: true,
        status: 200,
        data: { id: "t1", title: "Ship forms", user: "anon" },
        action: undefined,
        redirect: undefined,
      });
    }
    delete (globalThis as any).__formsTest;
  });
});

describe("Shortest-path <Form>, PRG flash, content-hashed _token, single-flight mutex, and HTMLRewriter restoration", () => {
  test("fail() redacts secrets, schema-less actions work, returning plain data warns in dev, and TS rejects plain data on formAction", async () => {
    const f = fail(
      { email: "bad" },
      { values: { email: "a@b", password: "nope", pw: "nope2", shippingAddress: "1 St" } },
    );
    expect(f.values).toEqual({ email: "a@b", shippingAddress: "1 St" });

    // @ts-expect-error formAction redirects (303) on success so returned plain data is rejected
    void formAction(() => ({ saved: true }));

    let warned = "";
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warned = args.join(" ");
    };
    try {
      const ctx = mkCtx();
      const fa = formAction((({ note }: Record<string, unknown>) => ({ saved: note })) as any);
      const res = await fa(
        new Request("http://localhost/dashboard?_action=save", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "note=hello",
        }),
        ctx,
      );
      expect(res instanceof Response).toBe(true);
      expect((res as Response).status).toBe(303);
      expect((res as Response).headers.get("location")).toBe("/dashboard");
      expect(ctx.cookies.get("_bj_form")).toBe("save");
      expect(warned).toContain("discarded");
    } finally {
      console.warn = origWarn;
    }

    const da = defineAction(({ note }) => ({ saved: note }));
    const apiRes = await da(
      new Request("http://localhost/api/note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: "hi" }),
      }),
    );
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({ ok: true, data: { saved: "hi" } });
  });

  test("same _token + same content (including File bytes) replays; Back + edited field or File runs as new submit; failed first run wakes ONLY ONE waiter", async () => {
    const saved: string[] = [];
    const save = formAction(
      (d) => (String(d.title ?? "").trim().length >= 2 ? d : fail({ title: "Too short" })),
      async (d) => {
        await Bun.sleep(40);
        const f = d.doc instanceof File ? `:${d.doc.name}:${await d.doc.text()}` : "";
        saved.push(String(d.title) + f);
      },
    );

    const tok = crypto.randomUUID();
    const mkPost = (title: string, file?: File) => {
      const fd = new FormData();
      fd.set("_token", tok);
      fd.set("title", title);
      if (file) fd.set("doc", file);
      return new Request("http://localhost/notes/", { method: "POST", body: fd });
    };

    expect(((await save(mkPost("x"), mkCtx())) as any).ok).toBe(false);
    expect(saved).toEqual([]);

    const [r1, r2] = await Promise.all([
      save(mkPost("First", new File(["aaa"], "a.txt")), mkCtx()),
      save(mkPost("First", new File(["aaa"], "a.txt")), mkCtx()),
    ]);
    expect((r1 as Response).status).toBe(303);
    expect((r2 as Response).status).toBe(303);
    expect(saved).toEqual(["First:a.txt:aaa"]);

    await save(mkPost("First", new File(["aaa"], "a.txt")), mkCtx());
    expect(saved).toEqual(["First:a.txt:aaa"]);

    await save(mkPost("Second", new File(["aaa"], "a.txt")), mkCtx());
    expect(saved).toEqual(["First:a.txt:aaa", "Second:a.txt:aaa"]);

    await save(mkPost("Second", new File(["bbb"], "a.txt")), mkCtx());
    expect(saved).toEqual(["First:a.txt:aaa", "Second:a.txt:aaa", "Second:a.txt:bbb"]);

    let attempts = 0;
    let inFlight = 0;
    let maxConcurrentAfterFail = 0;
    let succeeded = 0;
    const flaky = formAction(async () => {
      attempts++;
      if (attempts === 1) {
        await Bun.sleep(40);
        throw new Error("transient db error");
      }
      inFlight++;
      maxConcurrentAfterFail = Math.max(maxConcurrentAfterFail, inFlight);
      await Bun.sleep(60);
      inFlight--;
      succeeded++;
    });
    const tok2 = crypto.randomUUID();
    const mkFlaky = () =>
      new Request("http://localhost/flaky/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ _token: tok2, x: "1" }),
      });
    const settled = await Promise.allSettled([
      flaky(mkFlaky(), mkCtx()),
      flaky(mkFlaky(), mkCtx()),
      flaky(mkFlaky(), mkCtx()),
    ]);
    expect(attempts).toBe(2);
    expect(maxConcurrentAfterFail).toBe(1);
    expect(succeeded).toBe(1);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(1);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(2);
  });

  test("HTMLRewriter restores nested <Field /> components, .map(), select/optgroup, textarea, checkbox groups, [] names, quotes/<, never echoes password/file, and flash { ok: true, action } shows once", async () => {
    const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
    await write(
      "site.tsx",
      `import type { Context } from ${JSON.stringify(`${import.meta.dir}/../src/index`)};
      import { actions, fail, Form, formAction, type FormResult } from ${formsMod};

      function Field({ name, label, type = "text" }: { name: string; label: string; type?: string }) {
        return (
          <label>
            {label} <input id={name} name={name} type={type} />
          </label>
        );
      }

      const TEXT_FIELDS = [
        { name: "title", label: "Title" },
        { name: "email", label: "Email", type: "email" },
      ];

      export default {
        pages: [
          {
            path: "/",
            meta: { title: "Create" },
            render: ({ result }) => (
              <main>
                {result?.ok && <p id="flash">Saved:{result.action ?? "default"}</p>}
                <Form encType="multipart/form-data">
                  {TEXT_FIELDS.map((f) => (
                    <Field key={f.name} {...f} />
                  ))}
                  <Field name="password" label="Password" type="password" />
                  <Field name="pw" label="Short PW" type="password" />
                  <label>
                    Category
                    <select id="category" name="category">
                      <optgroup label="Main">
                        <option value="a & b">A and B</option>
                        <option value="books">Books</option>
                      </optgroup>
                    </select>
                  </label>
                  <label>
                    Plain Select
                    <select id="plain" name="plain">
                      <option>One</option>
                      <option>Two</option>
                    </select>
                  </label>
                  <label>Bio <textarea id="bio" name="bio">initial</textarea></label>
                  <fieldset>
                    <label><input type="checkbox" name="roles[]" value="admin" /> Admin</label>
                    <label><input type="checkbox" name="roles[]" value="editor" checked /> Editor</label>
                  </fieldset>
                  <input name="tags[]" />
                  <input name="tags[]" />
                  <label>Photo <input id="photo" name="photo" type="file" /></label>
                  <button type="submit">Save</button>
                </Form>
              </main>
            ),
            action: formAction(
              (d) => {
                const errs: Record<string, string> = {};
                if (!String(d.email ?? "").includes("@")) errs.email = "Enter a valid email";
                if (String(d.password ?? "").length < 8) errs.password = "Password too short";
                if (!(d.photo instanceof File) || d.photo.size === 0) errs.photo = "Photo required";
                if (!Array.isArray(d.roles) || d.roles.length < 2) errs.roles = "Pick 2 roles";
                return Object.keys(errs).length ? fail(errs, { formErrors: ["Fix highlighted fields."] }) : d;
              },
              () => {},
            ),
          },
          {
            path: "/multi/",
            meta: { title: "Multi" },
            render: ({ result }) => (
              <main>
                {result?.ok && <p id="flash">Done:{result.action}</p>}
                <Form>
                  <Field name="title" label="Title" />
                  <button name="_action" value="create" type="submit">Create</button>
                </Form>
                <Form action="?_action=remove">
                  <input type="hidden" name="id" value="7" />
                  <button type="submit">Remove</button>
                </Form>
              </main>
            ),
            action: actions({
              create: formAction(
                (d) => (String(d.title ?? "").trim() ? { title: String(d.title) } : fail({ title: "Title needed" })),
                () => {},
              ),
              remove: formAction(() => {}),
            }),
          },
          {
            path: "/cached/",
            meta: { title: "Cached" },
            revalidate: 60,
            render: ({ result }) => (
              <main>
                {result?.ok && <p id="flash">CachedSaved</p>}
                <Form><input name="q" /><button>Go</button></Form>
              </main>
            ),
            action: formAction(() => {}),
          },
        ],
      };`,
    );

    await publish(root);
    using server = await start(root, 0);
    const url = (p: string) => new URL(p, server.url).href;
    const same = { "Sec-Fetch-Site": "same-origin" };

    const g1 = await (await fetch(url("/"))).text();
    const g2 = await (await fetch(url("/"))).text();
    expect(g1).not.toMatch(/<script(?! type="speculationrules")/);
    const tok1 = g1.match(/name="_token"[^>]*value="([^"]+)"/)?.[1];
    const tok2 = g2.match(/name="_token"[^>]*value="([^"]+)"/)?.[1];
    expect(tok1 && tok2 && tok1 !== tok2).toBe(true);
    expect(await (await fetch(url("/cached/"))).text()).not.toContain(`name="_token"`);

    const evil = `He said "hi" & 'yo' <script>alert(1)</script></textarea>`;
    const fd = new FormData();
    fd.set("_token", tok1!);
    fd.set("title", evil);
    fd.set("email", "bad-email");
    fd.set("password", "sec-pw!");
    fd.set("pw", "tiny-pw");
    fd.set("category", "a & b");
    fd.set("plain", "Two");
    fd.set("bio", evil);
    fd.append("roles[]", "admin");
    fd.append("tags[]", "alpha");
    fd.append("tags[]", "beta");
    fd.set("photo", new File([], "", { type: "application/octet-stream" }));

    const bad = await fetch(url("/"), { method: "POST", headers: same, body: fd });
    expect(bad.status).toBe(422);
    const html = await bad.text();
    expect(html).toContain("&quot;hi&quot;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("</textarea></textarea>");
    expect(html).toContain(`value="bad-email"`);
    expect(html).toMatch(/<option[^>]*value="a &amp; b"[^>]*selected/);
    expect(html).toMatch(/<option[^>]*selected[^>]*>Two<\/option>/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&lt;/textarea&gt;</textarea>");
    expect(html).toMatch(/value="admin"[^>]*checked/);
    expect(html).not.toMatch(/value="editor"[^>]*checked/);
    expect(html).toContain(`value="alpha"`);
    expect(html).toContain(`value="beta"`);
    expect(html).not.toContain("sec-pw!");
    expect(html).not.toContain("tiny-pw");
    expect(html).toContain(`</label><p id="email-error" role="alert" data-field-error="email">Enter a valid email</p>`);
    expect(html).toContain(`data-field-error="password">Password too short</p>`);
    expect(html).toContain(`data-field-error="photo">Photo required</p>`);
    expect(html).toContain(`data-field-error="roles">Pick 2 roles</p>`);
    expect(html).toContain("Fix highlighted fields.");

    const badMulti = await fetch(url("/multi/"), {
      method: "POST",
      headers: same,
      body: new URLSearchParams({ _action: "create", title: "" }),
    });
    expect(badMulti.status).toBe(422);
    const multiHtml = await badMulti.text();
    expect(multiHtml.match(/Title needed/g)?.length).toBe(1);

    const missingAct = await fetch(url("/multi/"), {
      method: "POST",
      headers: same,
      body: new URLSearchParams({ title: "Hi" }),
    });
    expect(missingAct.status).toBe(400);
    expect(await missingAct.text()).toContain("create, remove");

    const okMulti = await fetch(url("/multi/"), {
      method: "POST",
      redirect: "manual",
      headers: same,
      body: new URLSearchParams({ _action: "create", title: "Valid" }),
    });
    expect(okMulti.status).toBe(303);
    const flashSet = okMulti.headers.get("set-cookie") ?? "";
    expect(flashSet).toContain("_bj_form=create");
    expect(flashSet).toContain("HttpOnly");
    const cookieVal = flashSet.split(";")[0]!;

    const headRes = await fetch(url("/multi/"), { method: "HEAD", headers: { Cookie: cookieVal } });
    expect(headRes.headers.get("set-cookie")).toBeNull();

    const get1 = await fetch(url("/multi/"), { headers: { Cookie: cookieVal } });
    expect(await get1.text()).toContain("Done:create");
    expect(get1.headers.get("set-cookie")).toContain("_bj_form=;");

    const get2 = await fetch(url("/multi/"));
    expect(await get2.text()).not.toContain("Done:create");

    const okCached = await fetch(url("/cached/"), {
      method: "POST",
      redirect: "manual",
      headers: same,
      body: new URLSearchParams({ q: "hello" }),
    });
    expect(okCached.status).toBe(303);
    const cachedFlash = (okCached.headers.get("set-cookie") ?? "").split(";")[0]!;
    const visitorGet = await fetch(url("/cached/"), { headers: { Cookie: cachedFlash } });
    expect(await visitorGet.text()).toContain("CachedSaved");
    const otherVisitor = await fetch(url("/cached/"));
    expect(await otherVisitor.text()).not.toContain("CachedSaved");
  });
});

async function openCdp(_port: number) {
  const chrome = await launchChrome({ bin: CHROMIUM_BIN! });
  const ws = new WebSocket(await chrome.firstPageWsUrl());
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  let seq = 0;
  const pending = new Map<number, (msg: any) => void>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const fn = pending.get(msg.id)!;
      pending.delete(msg.id);
      fn(msg);
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++seq;
      pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "eval error");
    }
    return r.result?.value as T;
  };
  const goto = async (target: string) => {
    await send("Page.navigate", { url: target });
    await Bun.sleep(450);
  };
  return {
    send,
    evalJs,
    goto,
    async close() {
      ws.close();
      await chrome.close();
    },
  };
}

describe("Real Chromium browser E2E (JavaScript OFF and JavaScript ON)", () => {
  test("a failed form inside <Defer> keeps its values and shows its error", async () => {
    const src = `${import.meta.dir}/../src`;
    await write(
      "site.tsx",
      `import { Defer } from ${JSON.stringify(`${src}/index`)};
      import { Form, fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      const Late = async () => {
        await Bun.sleep(5);
        return <Form><input name="item" /><input name="note" /></Form>;
      };
      export default { pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        {
          path: "/late/",
          meta: { title: "Late" },
          action: formAction(async () => fail({ item: "Needed" })),
          render: () => ({ body: <main><Defer fallback={<p>wait</p>}>{Late}</Defer></main> }),
        },
      ] };`,
    );
    await publish(root);
    const srv = await start(root, 0);
    try {
      const url = new URL("/late/", srv.url);
      expect(await (await fetch(url)).text()).toContain("wait");
      const res = await fetch(url, {
        method: "POST",
        headers: { origin: srv.url.origin },
        body: new URLSearchParams({ item: "", note: 'keep "me"' }),
      });
      const html = await res.text();
      expect(res.status).toBe(422);
      expect(html).toContain('value="keep &quot;me&quot;"');
      expect(html).toContain("Needed");
    } finally {
      await srv.stop(true);
    }
  });

  test("one page can save the same values twice, but a retry after a lost reply saves once", async () => {
    if (skipIfNoChromium("forms repeat submit")) return;
    const src = `${import.meta.dir}/../src`;
    await write(
      "add.ts",
      `import { enhanceForm } from ${JSON.stringify(`${src}/client/forms-client.ts`)};
      export default (el: HTMLElement) => enhanceForm(el, { onRedirect() {}, onResult: (r) => { document.title = "ok:" + r.ok; } });`,
    );
    await write(
      "site.tsx",
      `import { enhance } from ${JSON.stringify(`${src}/index`)};
      import { Form, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      let saved = 0;
      const Add = enhance(import.meta, () => <Form><input name="item" value="tea" /><button>Add</button></Form>, "./add.ts");
      export default { pages: [{
        path: "/",
        meta: { title: "Add" },
        action: formAction(async () => { saved++; }),
        render: () => ({ body: <main><Add /><p id="count">{saved}</p></main> }),
      }] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const cdp = await openCdp(9340 + (Math.floor(Math.random() * 400) | 0));
    try {
      await cdp.goto(server.url.href);
      const add = async () => {
        await cdp.evalJs(`document.title = ""; document.querySelector("button").click()`);
        await Bun.sleep(400);
        return cdp.evalJs<string>("document.title");
      };
      const saved = async () => {
        const html = await (await fetch(server.url)).text();
        return Number(/id="count">(\d+)/.exec(html)?.[1]);
      };
      expect(await add()).toBe("ok:true");
      expect(await add()).toBe("ok:true");
      expect(await saved()).toBe(2);

      await cdp.evalJs(`(() => {
        const real = window.fetch;
        window.fetch = async (...a) => { await real(...a); window.fetch = real; throw new TypeError("lost"); };
      })()`);
      expect(await add()).toBe("ok:false");
      expect(await add()).toBe("ok:true");
      expect(await saved()).toBe(3);
    } finally {
      await cdp.close();
    }
  }, 30_000);

  test("real Chromium with JS OFF and JS ON: nested <Field /> components, quotes/<, password hidden, one-time PRG flash, double-click dedupe, and Back+edit creates new record", async () => {
    if (skipIfNoChromium("forms Chromium E2E")) return;

    const indexMod = JSON.stringify(`${import.meta.dir}/../src/index`);
    const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
    const clientMod = JSON.stringify(`${import.meta.dir}/../src/client/forms-client.ts`);

    await write(
      "site.tsx",
      `import { enhance, type Context } from ${indexMod};
      import { fail, Form, formAction, type FormResult } from ${formsMod};

      type Entry = { id: number; name: string; email: string; category: string; message: string };
      const entries: Entry[] = [];
      let nextId = 1;

      function Field({ name, label, type = "text" }: { name: string; label: string; type?: string }) {
        return <label>{label} <input id={name} name={name} type={type} /></label>;
      }

      function BookingForm() {
        return (
          <Form noValidate encType="multipart/form-data">
            <Field name="name" label="Name" />
            <Field name="email" label="Email" type="email" />
            <Field name="password" label="Password" type="password" />
            <label>Category
              <select id="category" name="category">
                <optgroup label="Rooms">
                  <option value="studio-a">Studio A</option>
                  <option value="studio-b">Studio B</option>
                </optgroup>
              </select>
            </label>
            <label>Message <textarea id="message" name="message" /></label>
            <label>Attachment <input id="photo" name="photo" type="file" /></label>
            <button id="submit-btn" type="submit">Save booking</button>
          </Form>
        );
      }

      const EnhancedBookingForm = enhance(import.meta, BookingForm, ${clientMod});

      const bookingAction = formAction(
        (d) => {
          const errs: Record<string, string> = {};
          const name = String(d.name ?? "").trim();
          const email = String(d.email ?? "").trim();
          const password = String(d.password ?? "");
          const category = String(d.category ?? "studio-a");
          const message = String(d.message ?? "").trim();
          if (name.length < 2) errs.name = "Name too short";
          if (!email.includes("@")) errs.email = "Enter a valid email";
          if (password.length < 4) errs.password = "Passcode too short";
          if (message.length < 3) errs.message = "Message too short";
          return Object.keys(errs).length ? fail(errs) : { name, email, category, message };
        },
        async (data) => {
          await Bun.sleep(150);
          entries.push({ id: nextId++, ...data });
        },
      );

      export default {
        pages: [
          {
            path: "/",
            meta: { title: "Bookings" },
            render: ({ result }) => (
              <main>
                <script dangerouslySetInnerHTML={{ __html: "window.__pageScriptRan = true;" }} />
                {result?.ok && <p id="flash">Thanks, booking saved!</p>}
                <EnhancedBookingForm />
                <ul id="entries">
                  {entries.map((e) => (
                    <li key={e.id}>{e.name} | {e.category} | {e.message}</li>
                  ))}
                </ul>
                <p id="count">{entries.length}</p>
              </main>
            ),
            action: bookingAction,
          },
        ],
      };`,
    );

    await publish(root);
    using server = await start(root, 0);
    const home = new URL("/", server.url).href;

    const cdp = await openCdp(9340 + (Math.floor(Math.random() * 400) | 0));
    try {
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");

      // === PART 1: JAVASCRIPT COMPLETELY OFF ===
      await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
      await cdp.goto(home);
      expect(await cdp.evalJs("Boolean(window.__pageScriptRan)")).toBe(false);

      await cdp.evalJs(`(() => {
        document.querySelector("#name").value = 'Maya "Q" <ok>';
        document.querySelector("#email").value = "not-an-email";
        document.querySelector("#password").value = "secret-nojs-99";
        document.querySelector("#category").value = "studio-b";
        document.querySelector("#message").value = 'Take <1> & "2"';
        document.querySelector("#submit-btn").click();
      })()`);
      await Bun.sleep(500);
      const noJsErr = await cdp.evalJs(`({
        name: document.querySelector("#name").value,
        email: document.querySelector("#email").value,
        password: document.querySelector("#password").value,
        category: document.querySelector("#category").value,
        message: document.querySelector("#message").value,
        emailErr: document.querySelector("[data-field-error=email]")?.textContent ?? "",
        ariaInvalid: document.querySelector("#email").getAttribute("aria-invalid"),
        count: document.querySelector("#count").textContent,
        htmlHasSecret: document.documentElement.innerHTML.includes("secret-nojs-99"),
      })`);
      expect(noJsErr).toEqual({
        name: 'Maya "Q" <ok>',
        email: "not-an-email",
        password: "",
        category: "studio-b",
        message: 'Take <1> & "2"',
        emailErr: "Enter a valid email",
        ariaInvalid: "true",
        count: "0",
        htmlHasSecret: false,
      });

      const usedToken = await cdp.evalJs<string>(`(() => {
        document.querySelector("#email").value = "maya@studio.test";
        document.querySelector("#password").value = "pass1234";
        return document.querySelector("input[name=_token]").value;
      })()`);
      const box = await cdp.evalJs<{ x: number; y: number }>(`(() => {
        const r = document.querySelector("#submit-btn").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      const clickAt = async () => {
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1,
        });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1,
        });
      };
      await clickAt();
      await Bun.sleep(25);
      await clickAt();
      await Bun.sleep(650);

      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("1");
      expect(await cdp.evalJs(`document.querySelector("#flash")?.textContent ?? ""`)).toBe("Thanks, booking saved!");

      await cdp.send("Page.reload");
      await Bun.sleep(450);
      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("1");
      expect(await cdp.evalJs(`document.querySelector("#flash")`)).toBeNull();

      // Same _token + SAME content (Back -> resubmit unchanged) -> replays, still 1 record!
      await cdp.evalJs(`(() => {
        document.querySelector("input[name=_token]").value = ${JSON.stringify(usedToken)};
        document.querySelector("#name").value = 'Maya "Q" <ok>';
        document.querySelector("#email").value = "maya@studio.test";
        document.querySelector("#password").value = "pass1234";
        document.querySelector("#category").value = "studio-b";
        document.querySelector("#message").value = 'Take <1> & "2"';
        document.querySelector("#submit-btn").click();
      })()`);
      await Bun.sleep(650);
      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("1");

      // Same _token + EDITED name (Back -> edit -> submit) -> creates 2nd record (NO data loss!)
      await cdp.evalJs(`(() => {
        document.querySelector("input[name=_token]").value = ${JSON.stringify(usedToken)};
        document.querySelector("#name").value = "Maya Second Edit";
        document.querySelector("#email").value = "maya@studio.test";
        document.querySelector("#password").value = "pass1234";
        document.querySelector("#category").value = "studio-b";
        document.querySelector("#message").value = "Second take";
        document.querySelector("#submit-btn").click();
      })()`);
      await Bun.sleep(650);
      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("2");
      expect(await cdp.evalJs(`document.querySelector("#entries").textContent`)).toContain("Maya Second Edit");

      // === PART 2: JAVASCRIPT ON (enhanceForm HTML swap via bloodjet/forms/client) ===
      await cdp.send("Emulation.setScriptExecutionDisabled", { value: false });
      await cdp.goto(home);
      expect(await cdp.evalJs("Boolean(window.__pageScriptRan)")).toBe(true);

      await cdp.evalJs(`(() => {
        window.__sameDoc = "alive";
        document.querySelector("#name").value = "Ada WithJS";
        document.querySelector("#email").value = "bad-js-email";
        document.querySelector("#password").value = "secret-js-77";
        document.querySelector("#category").value = "studio-b";
        document.querySelector("#message").value = "Synth patch";
        document.querySelector("#submit-btn").click();
      })()`);
      await Bun.sleep(450);
      const jsErr = await cdp.evalJs(`({
        sameDoc: window.__sameDoc,
        name: document.querySelector("#name").value,
        email: document.querySelector("#email").value,
        password: document.querySelector("#password").value,
        category: document.querySelector("#category").value,
        message: document.querySelector("#message").value,
        emailErr: document.querySelector("[data-field-error=email]")?.textContent ?? "",
        ariaInvalid: document.querySelector("#email").getAttribute("aria-invalid"),
        focusedId: document.activeElement?.id ?? "",
        count: document.querySelector("#count").textContent,
      })`);
      expect(jsErr).toEqual({
        sameDoc: "alive",
        name: "Ada WithJS",
        email: "bad-js-email",
        password: "",
        category: "studio-b",
        message: "Synth patch",
        emailErr: "Enter a valid email",
        ariaInvalid: "true",
        focusedId: "email",
        count: "2",
      });

      const midState = await cdp.evalJs(`(async () => {
        document.querySelector("#email").value = "ada@studio.test";
        document.querySelector("#password").value = "pass9999";
        const btn = document.querySelector("#submit-btn");
        btn.click();
        const disabledAfterFirst = btn.disabled;
        const busyAfterFirst = document.querySelector("form").getAttribute("aria-busy");
        btn.click();
        return { disabledAfterFirst, busyAfterFirst };
      })()`);
      expect(midState).toEqual({ disabledAfterFirst: true, busyAfterFirst: "true" });
      await Bun.sleep(650);

      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("3");
      expect(await cdp.evalJs(`document.querySelector("#flash")?.textContent ?? ""`)).toBe("Thanks, booking saved!");

      await cdp.send("Page.reload");
      await Bun.sleep(450);
      expect(await cdp.evalJs(`document.querySelector("#count").textContent`)).toBe("3");
      expect(await cdp.evalJs(`document.querySelector("#flash")`)).toBeNull();
    } finally {
      await cdp.close();
    }
  }, 30_000);

  test("fillFailedForms skips cross-route POST forms (e.g. sidebar /logout) when a same-page POST form exists", async () => {
    const { fillFailedForms } = await import("../src/batteries/forms");
    const html = [
      '<aside><form method="post" action="/logout"><button type="submit">Sign Out</button></form></aside>',
      '<main><form method="post"><input name="amount" value="" /><button type="submit">Create</button></form></main>',
    ].join("");
    const out = fillFailedForms(
      html,
      {
        ok: false,
        status: 422,
        errors: { amount: ["Enter an amount"] },
        formErrors: ["Missing fields"],
        values: { amount: "0" },
      },
      "/dashboard/invoices/create",
    );
    const aside = out.slice(0, out.indexOf("</aside>"));
    const main = out.slice(out.indexOf("<main>"));
    expect(aside).not.toContain("Missing fields");
    expect(aside).not.toContain("Enter an amount");
    expect(main).toContain("Missing fields");
    expect(main).toContain("Enter an amount");
  });

  test("FormResult allows optional access to errors, formErrors, and values without manual narrowing", async () => {
    const { fail } = await import("../src/batteries/forms");
    type FR = import("../src/batteries/forms").FormResult<{ id: number }>;
    const readEmailError = (res?: FR) => res?.errors?.email;
    const readFormErrors = (res?: FR) => res?.formErrors;
    const readValues = (res?: FR) => res?.values;
    const okRes: FR = { ok: true, data: { id: 1 } };
    const errRes: FR = fail({ email: "Invalid email" });
    expect(readEmailError(okRes)).toBeUndefined();
    expect(readFormErrors(okRes)).toBeUndefined();
    expect(readValues(okRes)).toBeUndefined();
    expect(readEmailError(errRes)).toEqual(["Invalid email"]);
    if (!errRes.ok) {
      expect(errRes.errors.email).toEqual(["Invalid email"]);
    }
  });
});
