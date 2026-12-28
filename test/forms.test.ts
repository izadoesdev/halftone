import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { publish } from "../src/build";
import { dev } from "../src/dev-server";
import { actions, defineAction, fail, formAction, isSecretField, parseForm, type StandardSchemaV1 } from "../src/forms";
import { callAction } from "../src/forms-client";
import { redirect, unauthorized } from "../src/index";
import { checkOrigin } from "../src/origin";
import { start } from "../src/serve";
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

    const dispatch = actions({ save: () => "ok" });
    for (const bad of ["__proto__", "constructor", "toString", ""]) {
      const r = new Request(`http://localhost/p?_action=${bad}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "x=1",
      });
      expect(((await dispatch(r, mkCtx())) as any).status).toBe(400);
    }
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
        'await import("./src/forms.ts"); const k = Object.keys(require.cache).filter(x => x.includes("forms-client") || x.includes("sqlite")); if (k.length) throw new Error("Eagerly loaded: " + k.join(","));',
      ],
      { cwd: `${import.meta.dir}/..` },
    );
    expect(check.exitCode).toBe(0);
  });

  test("multi-action page, 422 status, PRG stripping _action, Bun.CSRF, middleware, revalidate, and typed island RPC", async () => {
    await write(
      "api/todos.ts",
      `import { defineAction, fail } from ${JSON.stringify(import.meta.dir + "/../src/forms")};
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
      import { actions, fail, formAction } from ${JSON.stringify(import.meta.dir + "/../src/forms")};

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
            render: (_, { result }: any) => (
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
            render: (_, { locals }: any) => <p data-user={locals.user}>{Bun.CSRF.generate(SECRET, { sessionId: String(locals.user) })}</p>,
            action: formAction(
              (d) => ({ msg: String(d.msg ?? "") }),
              ({ msg }, { locals }) => { secretActionRuns++; return { saved: msg, by: locals.user }; },
              { csrf: { secret: SECRET, sessionId: (_, ctx) => String(ctx?.locals.user ?? "") } },
            ),
          },
          {
            path: "/shared/",
            meta: { title: "Shared" },
            body: null,
            revalidate: 60,
            render: (_, { result }: any) => <p>R{++sharedRenders}:{result?.errors?.name?.[0] ?? "ok"}</p>,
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
      expect(await okAdmin.json()).toEqual({ ok: true, data: { saved: "hi", by: "ada" } });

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
