import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { cp } from "node:fs/promises";
import { z } from "zod";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import {
  actions,
  defineAction,
  fail,
  formAction,
  parseForm,
  type FormFailure,
  type StandardSchemaV1,
} from "../src/batteries/forms";
import { callAction } from "../src/client/forms-client";
import { startDevelopment } from "../src/core/development";
import { createSession } from "../src/batteries/session";
import { runRequestScope } from "../src/core/request-scope";
import { notFound, redirect, unauthorized } from "../src/index";
import { checkOrigin } from "../src/routing/origin";
import { start } from "../src/server/serve";
import { createTestApp } from "../src/server/test-helpers";
import { launchChrome, openPage } from "./_chrome";
import { CHROMIUM_BIN, rmSafe, skipIfNoChromium, skipIfNoRedis } from "./_platform";
import { readLateParts } from "./security/helpers";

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

  test("rejects cross-site, same-site, null, empty, malformed, prefix, downgrade, and WS cookie+missing-origin requests", () => {
    const base = "https://example.com/submit/";
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "cross-site", Origin: "https://evil.com" })),
    ).toBe(false);
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "same-site", Origin: "https://sub.example.com" })),
    ).toBe(false);
    // Sec-Fetch-Site: same-origin passes per Go net/http.CrossOriginProtection (forbidden browser header)
    expect(
      checkOrigin(req(base, { Host: "example.com", "Sec-Fetch-Site": "same-origin", Origin: "https://example.com" })),
    ).toBe(true);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "null" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com https://evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com,https://evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com/path" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://user:pass@example.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "https://example.com.evil.com" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "file://" }))).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Origin: "http://example.com" }))).toBe(false);
    // WebSocket upgrade with Cookie and missing Origin fails; non-WS non-browser POST passes
    expect(
      checkOrigin(new Request(base, { method: "GET", headers: { Host: "example.com", Cookie: "sid=secret" } }), {
        websocket: true,
      }),
    ).toBe(false);
    expect(checkOrigin(req(base, { Host: "example.com", Cookie: "sid=secret" }))).toBe(true);
    expect(
      checkOrigin(new Request(base, { method: "GET", headers: { Host: "example.com" } }), { websocket: true }),
    ).toBe(true);
  });

  test("handles RFC 1123 case-insensitive Host, non-canonical Origin rejection, IPv6, and unknown Sec-Fetch-Site (fails closed unless in allowedOrigins)", () => {
    expect(checkOrigin(req("https://example.com/p/", { Host: "EXAMPLE.COM", Origin: "https://example.com" }))).toBe(
      true,
    );
    expect(checkOrigin(req("https://example.com/p/", { Host: "example.com:443", Origin: "https://example.com" }))).toBe(
      true,
    );
    // non-canonical Origin with explicit default port is rejected by parseExactOrigin
    expect(checkOrigin(req("https://example.com/p/", { Host: "example.com", Origin: "https://example.com:443" }))).toBe(
      false,
    );
    expect(checkOrigin(req("http://[::1]:3000/p/", { Host: "[::1]:3000", Origin: "http://[::1]:3000" }))).toBe(true);
    // Unknown Sec-Fetch-Site fails closed unless Origin is in allowedOrigins
    expect(
      checkOrigin(
        req("https://example.com/p/", {
          Host: "example.com",
          "Sec-Fetch-Site": "future-mode",
          Origin: "https://example.com",
        }),
      ),
    ).toBe(false);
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

  test("supports reverse proxies via site.origin and allowedOrigins (never trusts X-Forwarded-* or ClientInfo)", () => {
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
    expect(
      checkOrigin(req("http://127.0.0.1:3000/p/", { Host: "127.0.0.1:3000", Origin: "https://public.example.com" }), {
        origin: "https://public.example.com",
      }),
    ).toBe(true);
    expect(
      checkOrigin(req("http://127.0.0.1:3000/p/", { Host: "127.0.0.1:3000", Origin: "https://evil.com" }), {
        origin: "https://public.example.com",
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

describe("Explicit keep allowlist (never echoes unlisted or secret fields)", () => {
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
    "password1",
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
    "cvv2",
    "cvc",
    "securityCode",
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

  test("omits all values by default when keep is omitted, and echoes only allowlisted keep fields on failure", async () => {
    const params = new URLSearchParams();
    for (const f of ordinaryFields) params.set(f, `val-${f}`);
    for (const f of secretFields) params.set(f, `sec-${f}`);

    const defaultRes = await parseForm(new Request("http://localhost/checkout", { method: "POST", body: params }), () =>
      fail({ email: "bad" }),
    );
    expect(defaultRes.ok).toBe(false);
    if (!defaultRes.ok) {
      expect(defaultRes.values).toEqual({});
    }

    const res = await parseForm(
      new Request("http://localhost/checkout", { method: "POST", body: params }),
      () => fail({ email: "bad" }),
      { keep: ordinaryFields },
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
      expect(((await single(r, mkCtx())) as any).status).toBe(409);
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
      const res = (await multi(r.clone() as Request, mkCtx())) as any;
      expect(res.ok).toBe(false);
      expect(res.status).toBe(bad ? 409 : 400);
      expect(res.formErrors[0]).not.toMatch(/create|remove/);
      using _development = { [Symbol.dispose]: startDevelopment() };
      expect(((await multi(r, mkCtx())) as any).formErrors[0]).toContain("create, remove");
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

  test("a list may have gaps, but a small form can't make millions of them", async () => {
    const parse = (body: string, maxFields?: number) =>
      parseForm(
        new Request("http://localhost/a", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
        }),
        passAll,
        maxFields ? { maxFields } : undefined,
      ) as Promise<any>;
    const rows = (count: number, name: (i: number) => string) =>
      Array.from({ length: count }, (_, i) => `${name(i)}=1`).join("&");

    // Each array has 1,000 gaps, which is allowed for all of them together.
    expect((await parse(rows(1000, (i) => `a[${i}][1000]`))).status).toBe(400);
    expect((await parse(rows(2, (i) => `a[${i}][501]`))).status).toBe(400);
    expect((await parse(rows(2, (i) => `a[${i}][500]`))).ok).toBe(true);

    const some = await parse("task[3].done=1&task[1].done=1");
    expect(some.data.task).toHaveLength(4);
    // From the last to the first, the gaps are filled again.
    const backwards = await parse(rows(900, (i) => `a[${899 - i}]`) + "&" + rows(90, (i) => `b[${i}][10]`));
    expect(backwards.ok).toBe(true);
    // A long list without gaps is only limited by its fields.
    expect(
      (
        await parse(
          rows(1500, (i) => `a[${i}]`),
          2000,
        )
      ).data.a,
    ).toHaveLength(1500);
  });

  test("enforces maxBytes (413) on Content-Length & streaming bodies", async () => {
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
    const badRes = await parseForm(badReq, schema, { keep: ["email", "website", "shippingAddress"] });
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

  test("multi-action page, 422 status, PRG stripping _action, origin check, middleware, revalidate, and typed island RPC", async () => {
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
      import { actions, actionUrl, fail, formAction } from ${JSON.stringify(import.meta.dir + "/../src/batteries/forms")};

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
        visitor: null, pages: [
          {
            path: "/",
            meta: { title: "Workspace" },
            body: null,
            render: ({ result }) => (
              <main>
                <form method="post" action={actionUrl("add")}>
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
                { keep: ["shippingAddress"] },
              ),
              clear: formAction((d) => d, () => { notes.length = 0; }),
            }),
          },
          { path: "/done/", meta: { title: "Done" }, body: <h1>All done</h1> },
          {
            path: "/admin/",
            meta: { title: "Admin", robots: { index: false } },
            body: null,
            render: ({ locals }) => <p data-user={locals.user}>admin</p>,
            action: formAction(
              (d) => ({ msg: String(d.msg ?? "") }),
              ({ msg }, { locals }) => { secretActionRuns++; void msg; void locals.user; },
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

      const bad = await fetch(url("/?_action=add"), {
        method: "POST",
        headers: same,
        body: new URLSearchParams({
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

      const enhRedir = await fetch(url("/?_action=add"), {
        method: "POST",
        redirect: "manual",
        headers: { ...same, "X-Bloodjet-Form": "1", Accept: "application/json" },
        body: new URLSearchParams({ title: "go" }),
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

      expect(
        (
          await fetch(url("/admin/"), {
            method: "POST",
            headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example", Cookie: "auth=valid" },
            body: new URLSearchParams({ msg: "hi" }),
          })
        ).status,
      ).toBe(403);
      const okAdmin = await fetch(url("/admin/"), {
        method: "POST",
        headers: { ...same, Cookie: "auth=valid", "X-Bloodjet-Form": "1" },
        body: new URLSearchParams({ msg: "hi" }),
      });
      expect(okAdmin.status).toBe(200);
      expect(await okAdmin.json()).toEqual({ ok: true, redirect: "/admin/" });
      expect((globalThis as any).__formsTest.getSecretRuns()).toBe(1);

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
  test("fail() exposes explicit values, keep filters secrets, schema-less actions work, returning plain data warns in dev, and TS rejects plain data on formAction", async () => {
    const f = fail({ email: "bad" }, { values: { email: "a@b", shippingAddress: "1 St" } });
    expect(f.values).toEqual({ email: "a@b", shippingAddress: "1 St" });

    const parsed = await parseForm(
      new Request("http://localhost/signup", {
        method: "POST",
        body: new URLSearchParams({
          email: "a@b",
          password: "nope",
          password1: "nope1",
          cvv2: "999",
          securityCode: "123",
          shippingAddress: "1 St",
        }),
      }),
      () => fail({ email: "bad" }),
      { keep: ["email", "shippingAddress"] },
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.values).toEqual({ email: "a@b", shippingAddress: "1 St" });
    }

    // @ts-expect-error formAction redirects (303) on success so returned plain data is rejected
    void formAction(() => ({ saved: true }));

    let warned = "";
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warned = args.join(" ");
    };
    const stopDevelopment = startDevelopment();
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
      expect(ctx.cookies.get("__Host-bj_form")).toEndWith(".save");
      expect(warned).toContain("discarded");
    } finally {
      stopDevelopment();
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

  test.each([
    ["cached() keeps", 'cached("poll", async () => renderToString(form))'],
    ["the site rendered once when it started", "((html) => () => html)(renderToString(form))"],
  ])("two visitors who send the same from a form that %s are both heard", async (_name, poll) => {
    const src = `${import.meta.dir}/../src`;
    const votes: string[] = [];
    (globalThis as { __votes?: string[] }).__votes = votes;
    await write(
      "site.tsx",
      `import { renderToString } from "preact-render-to-string";
      import { cached } from ${JSON.stringify(`${src}/batteries/cache`)};
      import { formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      const form = <Form><input name="vote" /></Form>;
      const poll = ${poll};
      export default { visitor: null, pages: [{
        path: "/", meta: { title: "Poll" },
        render: async () => <main dangerouslySetInnerHTML={{ __html: await poll() }} />,
        action: formAction(({ vote }) => void globalThis.__votes.push(vote)),
      }] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    try {
      for (let visitor = 0; visitor < 2; visitor++) {
        const body = new URLSearchParams();
        const readField = (field: HTMLRewriterTypes.Element) =>
          body.set(field.getAttribute("name")!, field.getAttribute("value") ?? "yes");
        await new HTMLRewriter()
          .on("input", { element: readField })
          .transform(await fetch(server.url))
          .text();
        expect(body.get("vote")).toBe("yes");
        await fetch(server.url, { method: "POST", headers: { Origin: server.url.origin }, body });
      }
      expect(votes).toEqual(["yes", "yes"]);
    } finally {
      delete (globalThis as { __votes?: string[] }).__votes;
    }
  });

  test("an action of a page knows as much about the request as its render does", async () => {
    const { href } = new URL("../src/batteries/forms.ts", import.meta.url);
    await write(
      "site.tsx",
      `import { formAction } from ${JSON.stringify(href)};
      const know = ({ client, searchParams, params, locals, publicUrl, draft, log }) =>
        ({ ip: client.ip, searchParams, params, locals, publicUrl, draft, canLog: typeof log.set });
      export default {
        rewrites: [{ from: "/join/", to: "/teams/a/?plan=pro" }],
        middleware: (_req, ctx, next) => ((ctx.locals.user = "ada"), next()),
        visitor: null, pages: [
          { path: "/", body: <main>Home</main> },
          {
            path: "/teams/[id]/",
            render: (ctx) => Response.json(know(ctx)),
            action: formAction((_input, ctx) => Response.json(know(ctx))),
          },
        ],
      };`,
    );
    await publish(root, { json: true });
    using server = await start(root, 0);
    const address = new URL("/join/", server.url);
    const shown = await (await fetch(address)).json();
    expect(shown).toMatchObject({
      ip: "127.0.0.1",
      searchParams: { plan: "pro" },
      params: { id: "a" },
      canLog: "function",
    });
    expect(shown.publicUrl).toEndWith("/join/");
    const body = new URLSearchParams({ name: "Ann" });
    const sent = await fetch(address, { method: "POST", body, headers: { "sec-fetch-site": "same-origin" } });
    expect(await sent.json()).toEqual(shown);
  });

  test("an action that throws its redirect is as done as one that returns it, and one that throws an error isn't", async () => {
    let runs = 0;
    const id = crypto.randomUUID();
    const save = formAction(async ({ how }, { cookies }) => {
      cookies.set("sid", `s${++runs}`);
      await Bun.sleep(1);
      if (how === "refuse") throw new Response("No", { status: 403 });
      if (how === "missing") throw notFound;
      throw redirect("/done/");
    });
    const send = async (how: string) => {
      const body = new URLSearchParams({ how, _token: "thrown" });
      const headers = { cookie: `__Host-bj_sent=${id}.${id}` };
      const request = new Request("http://localhost/save/", { method: "POST", headers, body });
      return runRequestScope({ request, locals: {}, visitorSource: null }, async ({ cookies }) => {
        const answer = await save(request, { ...mkCtx(), cookies }).catch((thrown: unknown) => thrown);
        const isFlashed = cookies.toSetCookieHeaders().some((line) => line.includes("bj_form="));
        if (!(answer instanceof Response)) return [answer, cookies.get("sid"), isFlashed];
        return [answer.headers.get("location") ?? answer.status, cookies.get("sid"), isFlashed];
      });
    };
    // Either of two at the same time can be the first.
    const both = async (how: string) =>
      (await Promise.all([send(how), send(how)])).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    expect(await both("go")).toEqual([
      ["/done/", "s1", true],
      ["/done/", "s1", true],
    ]);
    expect(await both("refuse")).toEqual([
      [403, "s2", false],
      [403, "s3", false],
    ]);
    expect(await both("missing")).toEqual([
      [notFound, "s4", false],
      [notFound, "s5", false],
    ]);
  });

  test("ctx.result delivers failed form values/errors to components without HTML rewriting, redacts secrets, and flash { ok: true, action } shows once", async () => {
    const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
    await write(
      "site.tsx",
      `import type { Context } from ${JSON.stringify(`${import.meta.dir}/../src/index`)};
      import { actions, actionUrl, fail, formAction, type FormResult } from ${formsMod};
      import { Form } from ${JSON.stringify(`${import.meta.dir}/../src/render/navigation`)};

      function Field({ name, label, type = "text", result }: { name: string; label: string; type?: string; result?: FormResult }) {
        const val = type === "password" ? "" : String(result?.values?.[name] ?? "");
        const err = result?.errors?.[name]?.[0];
        return (
          <div>
            <label>
              {label} <input id={name} name={name} type={type} value={val} aria-invalid={err ? "true" : undefined} />
            </label>
            {err && <p id={name + "-error"} role="alert" data-field-error={name}>{err}</p>}
          </div>
        );
      }

      const TEXT_FIELDS = [
        { name: "title", label: "Title" },
        { name: "email", label: "Email", type: "email" },
      ];

      export default {
        visitor: null, pages: [
          {
            path: "/",
            meta: { title: "Create" },
            render: ({ result }: Context<string, FormResult>) => (
              <main>
                {result?.ok && <p id="flash">Saved:{result.action ?? "default"}</p>}
                {result?.formErrors?.length ? <div role="alert" data-error-summary>{result.formErrors.map((m) => <p key={m}>{m}</p>)}</div> : null}
                <Form encType="multipart/form-data">
                  {TEXT_FIELDS.map((f) => (
                    <Field key={f.name} {...f} result={result} />
                  ))}
                  <Field name="password" label="Password" type="password" result={result} />
                  <Field name="pw" label="Short PW" type="password" result={result} />
                  <label>Bio <textarea id="bio" name="bio">{String(result?.values?.bio ?? "initial")}</textarea></label>
                  <label>Photo <input id="photo" name="photo" type="file" /></label>
                  {result?.errors?.photo && <p role="alert" data-field-error="photo">{result.errors.photo[0]}</p>}
                  {result?.errors?.roles && <p role="alert" data-field-error="roles">{result.errors.roles[0]}</p>}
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
              { keep: ["title", "email", "bio"] },
            ),
          },
          {
            path: "/multi/",
            meta: { title: "Multi" },
            render: ({ result }: Context<string, FormResult>) => (
              <main>
                {result?.ok && <p id="flash">Done:{result.action}</p>}
                {result?.formErrors?.length ? <p id="form-err">{result.formErrors[0]}</p> : null}
                <Form action="create">
                  <Field name="title" label="Title" result={result?.action === "create" ? result : undefined} />
                  <button type="submit">Create</button>
                </Form>
                <Form action={actionUrl("remove")}>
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

    const multiGet = await (await fetch(url("/multi/"))).text();
    expect(multiGet).toContain('action="?_action=create"');
    expect(multiGet).toContain('action="?_action=remove"');

    const evil = `He said "hi" & 'yo' <script>alert(1)</script></textarea>`;
    const fd = new FormData();
    fd.set("_token", tok1!);
    fd.set("title", evil);
    fd.set("email", "bad-email");
    fd.set("password", "sec-pw!");
    fd.set("pw", "tiny-pw");
    fd.set("bio", evil);
    fd.append("roles[]", "admin");
    fd.set("photo", new File([], "", { type: "application/octet-stream" }));

    const bad = await fetch(url("/"), { method: "POST", headers: same, body: fd });
    expect(bad.status).toBe(422);
    const html = await bad.text();
    expect(html).toContain("&quot;hi&quot;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("</textarea></textarea>");
    expect(html).toContain(`value="bad-email"`);
    expect(html).toContain("&lt;script>alert(1)&lt;/script>&lt;/textarea></textarea>");
    expect(html).not.toContain("sec-pw!");
    expect(html).not.toContain("tiny-pw");
    expect(html).toContain(`data-field-error="email">Enter a valid email</p>`);
    expect(html).toContain(`data-field-error="password">Password too short</p>`);
    expect(html).toContain(`data-field-error="photo">Photo required</p>`);
    expect(html).toContain(`data-field-error="roles">Pick 2 roles</p>`);
    expect(html).toContain("Fix highlighted fields.");

    const badMulti = await fetch(url("/multi/?_action=create"), {
      method: "POST",
      headers: same,
      body: new URLSearchParams({ title: "" }),
    });
    expect(badMulti.status).toBe(422);
    const multiHtml = await badMulti.text();
    expect(multiHtml.match(/Title needed/g)?.length).toBe(1);

    const missingAct = await fetch(url("/multi/"), {
      method: "POST",
      headers: same,
      body: new URLSearchParams({ _action: "create", title: "Hi" }),
    });
    expect(missingAct.status).toBe(400);
    const missingText = await missingAct.text();
    expect(missingText).toContain("Missing &quot;_action&quot;");
    expect(missingText).not.toContain("create, remove");

    const okMulti = await fetch(url("/multi/?_action=create"), {
      method: "POST",
      redirect: "manual",
      headers: same,
      body: new URLSearchParams({ title: "Valid" }),
    });
    expect(okMulti.status).toBe(303);
    const flashSet = okMulti.headers.get("set-cookie") ?? "";
    expect(flashSet).toMatch(/^__Host-bj_form=[^;]+\.create;/);
    expect(flashSet).toContain("HttpOnly");
    const cookieVal = flashSet.split(";")[0]!;

    const headRes = await fetch(url("/multi/"), { method: "HEAD", headers: { Cookie: cookieVal } });
    expect(headRes.headers.get("set-cookie")).toBeNull();

    const get1 = await fetch(url("/multi/"), { headers: { Cookie: cookieVal } });
    expect(await get1.text()).toContain("Done:create");
    expect(get1.headers.get("set-cookie")).toContain("__Host-bj_form=;");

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

test("only a form that went through clears the page's stored copy, and never one that was refused or failed", async () => {
  await write(
    "site.tsx",
    `import { forbidden, notFound, redirect, unauthorized } from "bloodjet";
    import { fail, formAction } from "bloodjet/forms";
    let renders = 0;
    const answers = {
      unauthorized: () => unauthorized,
      forbidden: () => forbidden,
      notFound: () => notFound,
      thrown: () => { throw unauthorized; },
      response: () => new Response("slow down", { status: 429 }),
      failed: formAction(() => fail({ title: "Needed" })),
      broken: () => { throw new Error("no database"); },
      saved: () => undefined,
      value: () => ({ id: 1 }),
      sent: () => redirect("/"),
      thrownRedirect: () => { throw redirect("/"); },
      ok: () => new Response("ok"),
    };
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      { path: "/board/", meta: { title: "Board" }, revalidate: 300, render: () => <p>render {++renders}</p>,
        action: (request, ctx) => answers[new URL(request.url).searchParams.get("answer")](request, ctx) },
    ] };`,
  );
  await publish(root);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    using server = await start(root, 0);
    const board = new URL("/board/", server.url).href;
    const isKeptAfter = async (answer: string, headers: HeadersInit) => {
      const before = await (await fetch(board)).text();
      const body = new URLSearchParams({ a: "1" });
      const reply = await fetch(`${board}?answer=${answer}`, { method: "POST", redirect: "manual", headers, body });
      await reply.text();
      return { status: reply.status, isKept: (await (await fetch(board)).text()) === before };
    };
    for (const headers of [{ Accept: "text/html" }, { Accept: "application/json" }]) {
      for (const [answer, status] of [
        ["unauthorized", 401],
        ["forbidden", 403],
        ["notFound", 404],
        ["thrown", 401],
        ["response", 429],
        ["failed", 422],
        ["broken", 500],
      ] as const) {
        expect({ answer, ...(await isKeptAfter(answer, headers)) }).toEqual({ answer, status, isKept: true });
      }
      for (const answer of ["saved", "value", "sent", "thrownRedirect", "ok"]) {
        const { status, isKept } = await isKeptAfter(answer, headers);
        expect({ answer, isDone: status < 400, isKept }).toEqual({ answer, isDone: true, isKept: false });
      }
    }
  } finally {
    errors.mockRestore();
  }
});

test.each([["start"], ["dev"]] as const)(
  "what a page shows one visitor stays private when middleware says that every answer is public (%s)",
  async (mode) => {
    await write(
      "site.tsx",
      `import { Form, personal } from "bloodjet";
    import { fail, formAction } from "bloodjet/forms";
    const City = personal("forms-city", (_props, { request }) => request.headers.get("x-city"));
    const middleware = async (request, ctx, next) => {
      const { body, status, headers } = await next();
      const all = new Headers(headers);
      all.set("Cache-Control", "public, max-age=60");
      return new Response(body, { status, headers: all });
    };
    const action = formAction((data) => (data.text ? data : fail({ text: "Write something" })), () => {});
    const render = ({ result }) => <main>{JSON.stringify(result ?? null)}</main>;
    export default {
      middleware,
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/board/", meta: { title: "Board" }, revalidate: 300, render, action },
        { path: "/live/", meta: { title: "Live" }, render, action },
        { path: "/hello/", meta: { title: "Hello" }, revalidate: 300,
          render: () => <main><City /></main> },
      ],
    };`,
    );
    if (mode === "start") await publish(root);
    using server = await (mode === "start" ? start : dev)(root, 0);
    const cachingOf = async (path: string, init: RequestInit, shown: string) => {
      const headers = { Origin: server.url.origin, ...init.headers };
      const answer = await fetch(new URL(path, server.url), { ...init, headers, redirect: "manual" });
      expect(await answer.text()).toContain(shown);
      return answer.headers.get("cache-control");
    };
    const form = { method: "POST", body: new URLSearchParams({ text: "" }) };
    for (const path of ["/board/", "/live/"]) {
      expect(await cachingOf(path, {}, "null")).toBe("private, no-store");
      expect(await cachingOf(path, form, "Write something")).toBe("private, no-store");
    }
    expect(await cachingOf("/hello/", { headers: { "X-City": "Amman" } }, "Amman")).toBe("private, no-store");
  },
);

test.each([["start"], ["dev"]] as const)(
  "a page made for everybody that isn't found after a form has the styles and the policy of any 404 (%s)",
  async (mode) => {
    await write(
      "site.tsx",
      `import { notFound } from "bloodjet";
    import { h } from "preact";
    const pages = ["render", "component"].map((where) => ({
      path: "/" + where + "/", revalidate: 300, action: () => ({ done: true }),
      render: () => where === "render" ? notFound : { body: h(() => { throw notFound; }) },
    }));
    export default { visitor: null, csp: true, pages: [{ path: "/", body: "Home" }, ...pages] };`,
    );
    if (mode === "start") await publish(root);
    using server = await (mode === "start" ? start : dev)(root, 0);
    const ask = async (path: string, init?: RequestInit) => {
      const headers = { Accept: "text/html", Origin: server.url.origin };
      const answer = await fetch(new URL(path, server.url), { ...init, headers });
      const { status } = answer;
      return {
        status,
        hashes: answer.headers
          .get("content-security-policy")!
          .match(/'sha256-[^']+'/g)
          ?.sort(),
      };
    };
    const missing = await ask("/nowhere/");
    expect(missing).toEqual({ status: 404, hashes: expect.arrayContaining([expect.any(String)]) });
    for (const path of ["/render/", "/component/"]) {
      expect(await ask(path, { method: "POST", body: new URLSearchParams({ a: "1" }) })).toEqual(missing);
    }
  },
);

test.each([["start"], ["dev"]] as const)(
  "a page made for everybody shows the same after a form, and only a personal part knows the visitor (%s)",
  async (mode) => {
    await write(
      "site.tsx",
      `import { AsyncLocalStorage } from "node:async_hooks";
    import { personal } from "bloodjet";
    import { fail, formAction } from "bloodjet/forms";
    const visitor = new AsyncLocalStorage();
    const attempt = (read) => { try { return read() ?? null; } catch (error) { return error.message; } };
    const look = (ctx) => JSON.stringify({
      search: new URLSearchParams(ctx.searchParams).toString(),
      request: attempt(() => ctx.request.url),
      cookie: attempt(() => ctx.cookies.get("name")),
      locals: attempt(() => ctx.locals.name),
      context: visitor.getStore() ?? null,
    });
    const Late = async ({ ctx }) => { await Bun.sleep(1); return <pre>{look(ctx)}</pre>; };
    const Name = personal("forms-name", async (_props, { request, cookies, locals, result }) => {
      const name = cookies.get("name");
      await Bun.sleep(1);
      return <b>{[name, locals.name, request.headers.get("x-name"), visitor.getStore(), result ? "after a form" : "before"].join()}</b>;
    });
    export default {
      middleware: (request, ctx, next) => {
        const name = request.headers.get("x-name");
        ctx.locals.name = name;
        return visitor.run(name, next);
      },
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        {
          path: "/board/",
          revalidate: 300,
          cacheQuery: ["tab"],
          meta: (ctx) => ({ title: "Board", description: look(ctx) }),
          layout: ({ children }) => <div>{children}</div>,
          render: (ctx) => <main><pre>{look(ctx)}</pre><Late ctx={ctx} /><i>{JSON.stringify(ctx.result ?? null)}</i><Name /></main>,
          action: formAction((data) => (data.text ? data : fail({ text: "Write something" })), () => {}),
        },
      ],
    };`,
    );
    if (mode === "start") await publish(root);
    using server = await (mode === "start" ? start : dev)(root, 0);
    const address = new URL("/board/?tab=new&from=mail", server.url).href;
    const ask = async (cookie = "", body?: URLSearchParams) => {
      const headers = {
        Cookie: `name=ada; ${cookie}`,
        "X-Name": "ada",
        Authorization: "Bearer ada",
        Origin: server.url.origin,
      };
      const init = body ? { method: "POST", body } : {};
      const answer = await fetch(address, { ...init, headers, redirect: "manual" });
      const html = await answer.text();
      const textOf = (tag: string) => [...html.matchAll(new RegExp(`<${tag}>(.*?)</${tag}>`, "g"))].map((it) => it[1]);
      const description = /<meta name="?description"?[^>]*>/.exec(html)?.[0];
      return { answer, seen: [description, ...textOf("pre")], result: textOf("i")[0], personal: textOf("b") };
    };

    const usual = await ask();
    expect(usual.answer.status).toBe(200);
    expect(usual.seen).toHaveLength(3);
    expect(usual.seen.join()).toContain("tab=new");
    expect(usual.seen.join()).not.toMatch(/mail|ada/);
    expect(usual.result).toBe("null");
    expect(usual.personal).toEqual(["ada,ada,ada,ada,before"]);

    const refused = await ask("", new URLSearchParams({ text: "" }));
    expect(refused.answer.status).toBe(422);
    expect(refused.seen).toEqual(usual.seen);
    expect(refused.result).toContain("Write something");
    expect(refused.personal).toEqual(["ada,ada,ada,ada,after a form"]);

    const saved = await ask("", new URLSearchParams({ text: "Hi" }));
    expect(saved.answer.status).toBe(303);
    const flash = saved.answer.headers.getSetCookie().find((line) => line.includes("bj_form="))!;
    const after = await ask(flash.split(";")[0]);
    expect(after.answer.status).toBe(200);
    expect(after.seen).toEqual(usual.seen);
    expect(after.result).toContain("ok");
    expect(after.personal).toEqual(["ada,ada,ada,ada,after a form"]);
    expect(after.answer.headers.get("cache-control")).toContain("private");
    expect(after.answer.headers.get("set-cookie")).toContain("bj_form=;");
  },
);

test.each([["start"], ["dev"]] as const)(
  "a form for one visitor has a token of its own, also when it comes late, and one that others get too has none (%s)",
  async (mode) => {
    await write(
      "parts.tsx",
      `import { Defer, personal } from "bloodjet";
      import { Form } from "bloodjet/navigation";
      import { cached } from "bloodjet/server";
      import { renderToString } from "preact-render-to-string";
      export const Ask = ({ name }) => <Form class={name}><input name="text" /></Form>;
      const later = (name) => async () => { await Bun.sleep(20); return <Ask name={name} />; };
      const kept = cached("kept", async () => { await Bun.sleep(5); return renderToString(<Ask name="kept" />); });
      const Own = personal("forms-own", () => <Ask name="own" />);
      const OwnLate = personal("forms-own-late", later("own-late"));
      const OwnLater = personal("forms-own-later", later("own-later"));
      const Kept = personal("forms-kept", async () => { await Bun.sleep(20); return <div dangerouslySetInnerHTML={{ __html: await kept() }} />; });
      export const everything = <main>
        <Ask name="shell" />
        <Defer fallback="Wait">{later("late")}</Defer>
        <Own />
        <OwnLate />
        <OwnLater fallback="Wait" />
        <Kept fallback="Wait" />
      </main>;`,
    );
    await write(
      "site.tsx",
      `import { fail, formAction } from "bloodjet/forms";
      import { everything } from "./parts";
      let saves = 0;
      const action = formAction(({ text }) => (text ? void saves++ : fail({ text: "no" })));
      const page = (path, rest) => ({ path, meta: { title: path }, action, ...rest });
      export default { navigation: true, visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "Home" },
        { path: "/saves/", meta: { title: "Saves" }, render: () => <b>{saves} saves</b> },
        page("/live/", { render: () => everything }),
        page("/shared/", { render: () => everything, revalidate: 300 }),
        { path: "/static/", meta: { title: "Static" }, body: everything },
      ] };`,
    );
    if (mode === "start") await publish(root);
    using server = await (mode === "start" ? start : dev)(root, 0);
    const read = async (path: string, init?: RequestInit) => {
      const url = new URL(path, server.url);
      const headers = { Origin: url.origin, ...init?.headers };
      return readLateParts(await (await fetch(url, { redirect: "manual", ...init, headers })).text());
    };
    const seen: string[] = [];
    /** The forms that have a token. No token is ever given twice. */
    const withToken = (html: string) => {
      const forms = [...html.matchAll(/<form\b[^>]*class="?([\w-]+)[^>]*>(.*?)<\/form>/gs)];
      const given = forms.map(([, name, inside]) => [name!, /name="?_token"? value="([^"]+)"/.exec(inside!)?.[1]]);
      seen.push(...given.flatMap(([, token]) => token ?? []));
      expect(given.map(([name]) => name).sort()).toEqual(["kept", "late", "own", "own-late", "own-later", "shell"]);
      return given.flatMap(([name, token]) => (token ? name! : [])).sort();
    };
    const own = ["own", "own-late", "own-later"];
    const all = ["late", ...own, "shell"];
    const softly = { headers: { "X-Bloodjet-Nav": "1" } };
    const refused = { method: "POST", body: new URLSearchParams({ text: "" }) };
    // Twice, for two visitors. The second one gets the copy that is kept.
    for (const visitor of ["first", "second"]) {
      for (const init of [undefined, softly]) {
        expect(withToken(await read("/live/", init)), visitor).toEqual(all);
        expect(withToken(await read("/shared/", init)), visitor).toEqual(own);
        expect(withToken(await read("/static/", init)), visitor).toEqual(own);
      }
      for (const path of ["/live/", "/shared/"]) expect(withToken(await read(path, refused)), path).toEqual(all);
    }
    expect(new Set(seen).size).toBe(seen.length);

    const late = /class="?own-later.*?name="?_token"? value="([^"]+)"/s.exec(await read("/shared/"))![1]!;
    const body = () => new URLSearchParams({ text: "tea", _token: late });
    await Promise.all([1, 2].map(() => read("/shared/", { method: "POST", body: body() })));
    expect(await read("/saves/")).toContain("<b>1 saves</b>");
  },
);

test("an error answer marks the refused fields of a form inside a late part too, unless two forms could be the one", async () => {
  await write(
    "site.tsx",
    `import { personal } from "bloodjet";
    import { Defer } from "bloodjet";
    import { fail, formAction } from "bloodjet/forms";
    import { Form } from "bloodjet/navigation";
    const Ask = ({ name }) => <Form><input name="text" class={name} /></Form>;
    const Inside = personal("forms-inside", () => <Ask name="inside" />);
    const Late = personal("forms-late", async () => { await Bun.sleep(1); return <Ask name="late" />; });
    const Field = personal("forms-field", () => <input name="text" class="inside" />);
    const page = (path, body, rest) => ({
      path, meta: { title: path }, render: () => <main>{body}</main>, action: formAction(() => fail({ text: "no" })), ...rest,
    });
    const late = <Late fallback={<i>Wait</i>} />;
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      page("/live/", <Inside />),
      page("/shared/", <><p>For everybody</p><Inside /></>, { revalidate: 300 }),
      page("/late/", late),
      page("/defer/", <Defer fallback="Wait">{async () => <Ask name="late" />}</Defer>),
      page("/nested/", <Defer>{async () => <Defer>{async () => <Ask name="late" />}</Defer>}</Defer>),
      page("/late-and-defer/", <>{late}<Defer>{async () => <Ask name="defer" />}</Defer></>),
      page("/shared-late/", late, { revalidate: 300 }),
      page("/alone/", <Ask name="alone" />, { revalidate: 300 }),
      page("/around/", <><Ask name="around" /><Field /></>, { revalidate: 300 }),
      page("/two/", <><Ask name="around" /><Inside /></>, { revalidate: 300 }),
    ] };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const marked = async (path: string) => {
    const url = new URL(path, server.url);
    const answer = await fetch(url, {
      method: "POST",
      headers: { Origin: url.origin },
      body: new URLSearchParams({ text: "" }),
    });
    const names: (string | null)[] = [];
    const html = readLateParts(await answer.text()).replace(/<\/?template[^>]*>/g, "");
    expect(html.split("<input").length, path).toBeGreaterThan(1);
    new HTMLRewriter()
      .on("[aria-invalid]", { element: (field) => void names.push(field.getAttribute("class")) })
      .transform(html);
    return [answer.status, ...names];
  };
  expect(await marked("/live/")).toEqual([422, "inside"]);
  expect(await marked("/shared/")).toEqual([422, "inside"]);
  for (const path of ["/late/", "/defer/", "/nested/"]) expect(await marked(path), path).toEqual([422, "late"]);
  expect(await marked("/late-and-defer/")).toEqual([422]);
  expect(await marked("/shared-late/")).toEqual([422, "late"]);
  expect(await marked("/alone/")).toEqual([422, "alone"]);
  expect(await marked("/around/")).toEqual([422, "around"]);
  expect(await marked("/two/")).toEqual([422]);
});

test("a form whose send did not run says why itself, also when the page shows every error it gets", async () => {
  await write(
    "ask.tsx",
    `"use client"; import { Form } from "bloodjet/navigation"; export default ({ result, isOpen }) => <Form action="gone">{isOpen && <b>{result.formErrors[0]}</b>}<button /></Form>;`,
  );
  await write(
    "site.tsx",
    `import { enhance, personal } from "bloodjet";
    import { actions, fail, formAction } from "bloodjet/forms";
    import { Form } from "bloodjet/navigation";
    import Ask from "./ask";
    const Gone = () => <Form action="gone"><button>Send</button></Form>;
    const Enhanced = enhance(import.meta, Gone, "bloodjet/forms/client");
    const OwnGone = personal("forms-gone", () => <Gone />);
    const action = actions({ save: formAction(() => fail("no")), other: formAction(() => {}) });
    const page = (path, body, rest) => ({ path, meta: { title: path }, render: ({ result }) => <main>{body(result)}</main>, action, ...rest });
    export default { visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: "Home" },
      page("/silent/", () => <Gone />),
      page("/enhanced/", (result) => <Enhanced result={result} />),
      page("/shared/", () => <Gone />, { revalidate: 300 }),
      page("/personal/", () => <OwnGone />),
      page("/island/", (result) => <Ask result={result} />),
      page("/island-says-it/", (result) => <Ask result={result} isOpen />),
      page("/renamed/", () => <><Form action="save"><button /></Form><Form action="/elsewhere/"><button /></Form></>),
      page("/two/", () => <><Gone /><Gone /><Form action="other"><button /></Form></>),
      page("/says-it/", (result) => <><Gone /><b>{result?.formErrors?.[0] && "Neu laden"}</b></>),
      page("/refused/", () => <Form action="save"><button /></Form>),
    ] };`,
  );
  await publish(root);
  using server = await start(root, 0);
  const notice = '<p role="alert">This page has changed. Check the form and send it again.</p>';
  const send = async (path: string, action = "gone") => {
    const url = new URL(`${path}?_action=${action}`, server.url);
    const answer = await fetch(url, {
      method: "POST",
      headers: { Origin: url.origin },
      body: new URLSearchParams({ a: "b" }),
    });
    const html = await answer.text();
    return [answer.status, html.split(notice).length - 1, html] as const;
  };
  for (const path of ["/silent/", "/enhanced/", "/shared/", "/personal/"]) {
    const [status, notices, html] = await send(path);
    expect([path, status, notices]).toEqual([path, 409, 1]);
    expect(html).toContain(`${notice}</form>`);
  }
  // An island that starts would remove it.
  expect((await send("/island/"))[2]).toContain(`${notice}<!--$i:`);
  const [, inRenamed, renamed] = await send("/renamed/");
  expect([inRenamed, renamed.indexOf(notice) < renamed.indexOf("/elsewhere/")]).toEqual([1, true]);
  // Nothing says which of the two was sent.
  expect((await send("/two/")).slice(0, 2)).toEqual([409, 2]);
  const [, notices, html] = await send("/says-it/");
  expect([notices, html.includes("Neu laden")]).toEqual([1, false]);
  expect((await send("/island-says-it/"))[2].match(/This page has changed[^<]*<\/[bp]>/g)).toHaveLength(1);
  expect((await send("/refused/", "save"))[2]).not.toContain('role="alert"');
});

test.each([["start"], ["dev"]] as const)(
  "only a page that a form really led to gets ctx.result, once, and only for a minute (%s)",
  async (mode) => {
    const counter = globalThis as { sharedRenders?: number };
    counter.sharedRenders = 0;
    await write(
      "site.tsx",
      `import { personal, redirect } from "bloodjet";
    import { actions, formAction } from "bloodjet/forms";
    const Method = personal("forms-method", (_props, { request }) => <b>static {request.method}</b>);
    const Result = ({ result }) => <p>result {JSON.stringify(result ?? null)}</p>;
    const page = (path, rest) => ({ path, meta: { title: path }, render: ({ result }) => <Result result={result} />, ...rest });
    export default { basePath: "/app", rewrites: [{ from: "/done/", to: "/thanks/" }], visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <Method /> },
      page("/form/", { action: actions({
        save: formAction(() => {}),
        send: formAction(() => redirect("/app/thanks")),
        done: formAction(() => redirect("/app/done/")),
        home: formAction(() => redirect("/app/")),
        share: formAction(() => redirect("/app/shared/")),
      }) }),
      page("/thanks/"),
      page("/shared/", { revalidate: 300, render: ({ result }) => (globalThis.sharedRenders++, <Result result={result} />) }),
    ] };`,
    );
    if (mode === "start") await publish(root);
    using server = await (mode === "start" ? start : dev)(root, 0);
    const base = `${server.url.origin}/app`;
    const submit = async (action: string) => {
      const answer = await fetch(`${base}/form/?_action=${action}`, {
        method: "POST",
        redirect: "manual",
        headers: { Origin: server.url.origin },
        body: new URLSearchParams({ a: "1" }),
      });
      expect(answer.status).toBe(303);
      const [cookie] = answer.headers.getSetCookie();
      const attributes = cookie!.split("; ").slice(1);
      expect(attributes).toEqual(
        expect.arrayContaining(["Path=/", "HttpOnly", "Max-Age=60", ...(mode === "start" ? ["Secure"] : [])]),
      );
      return cookie!.split(";")[0]!;
    };
    const open = async (path: string, cookie = "") => {
      const answer = await fetch(base + path, { headers: { Cookie: cookie } });
      expect(answer.status, `${path} with ${cookie}`).toBe(200);
      return { html: await answer.text(), isCleared: answer.headers.get("set-cookie")?.includes("bj_form=;") ?? false };
    };
    const NONE = "result null";
    const success = (action: string) => `result {&quot;ok&quot;:true,&quot;action&quot;:&quot;${action}&quot;}`;

    const [saved, sent, done, home, shared] = [
      await submit("save"),
      await submit("send"),
      await submit("done"),
      await submit("home"),
      await submit("share"),
    ];
    for (const [path, cookie, action] of [
      ["/form/", saved, "save"],
      ["/thanks/", sent, "send"],
      ["/done/", done, "done"],
      ["/shared/", shared, "share"],
    ] as const) {
      const { html, isCleared } = await open(path, `theme=dark; ${cookie}`);
      expect(html).toContain(success(action));
      expect(isCleared).toBe(true);
    }
    expect((await open("/", home)).html).toContain("static GET");

    const [signature] = saved.split("=")[1]!.split(".");
    const name = saved.split("=")[0]!;
    expect(name).toBe(mode === "start" ? "__Host-bj_form" : "bj_form");
    const forged = [
      ...[
        "x_bj_form=1",
        "_bj_form=1",
        "_bj_form=pwn",
        `x${saved}`,
        `_${saved}`,
        `${mode === "start" ? "" : "__Host-"}bj_form=${saved.split("=")[1]}`,
      ],
      ...["", "1", "pwn", "..", ".save", `${signature}.pwn`, `${signature}.`, signature, `x${signature}.save`].map(
        (value) => `${name}=${value}`,
      ),
      `${name}=${"A".repeat(43)}.save`,
      sent,
      home,
    ];
    await open("/shared/");
    const renders = counter.sharedRenders;
    for (const cookie of forged) {
      for (const path of ["/form/", "/shared/"]) {
        const { html, isCleared } = await open(path, cookie);
        expect(html, `${path} with ${cookie}`).toContain(NONE);
        expect(isCleared, `${path} with ${cookie}`).toBe(false);
      }
      expect((await open("/", cookie)).html).toContain("static GET");
    }
    expect(counter.sharedRenders, "a forged cookie renders the shared page again").toBe(renders);

    if (mode === "start") {
      const load = JSON.stringify(`${import.meta.dir}/../src/server/serve.ts`);
      const other = Bun.spawnSync([
        process.execPath,
        "-e",
        `const server = await (await import(${load})).start(${JSON.stringify(root)}, 0);
      const answer = await fetch(server.url.origin + "/app/form/", { headers: { Cookie: ${JSON.stringify(saved)} } });
      await Bun.write(Bun.stdout, await answer.text());
      process.exit();`,
      ]);
      expect(`${other.exitCode} ${other.signalCode} ${other.stderr}`).toBe("0 undefined ");
      expect(other.stdout.toString(), "another process of the same build").toContain(success("save"));
      expect(await Bun.file(`${root}/dist/.bloodjet`).text()).toContain("buildKey");
      for (const path of ["/.bloodjet", "/app/.bloodjet", "/app/%2ebloodjet"]) {
        expect(await (await fetch(server.url.origin + path)).text()).not.toContain("buildKey");
      }
    }

    delete counter.sharedRenders;
  },
);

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
  test("a failed form inside <Defer> or a personal part keeps its values and shows its error", async () => {
    const src = `${import.meta.dir}/../src`;
    await write(
      "site.tsx",
      `import { Defer, personal } from ${JSON.stringify(`${src}/index`)};
      import { fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      const showLate = async (result: any) => {
        await Bun.sleep(5);
        return (
          <Form>
            <input name="item" />
            {result?.errors?.item && <p role="alert">{result.errors.item[0]}</p>}
            <input name="note" value={String(result?.values?.note ?? "")} />
          </Form>
        );
      };
      const Own = personal("forms-late-form", (_props, { result }) => showLate(result));
      const page = (path, show) => ({
        path,
        meta: { title: "Late" },
        action: formAction(async () => fail({ item: "Needed" }), { keep: ["note"] }),
        render: ({ result }) => ({ body: <main>{show(result)}</main> }),
      });
      export default { visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
        page("/late/", (result) => <Defer fallback={<p>wait</p>}>{() => showLate(result)}</Defer>),
        page("/personal/", () => <Own fallback={<p>wait</p>} />),
      ] };`,
    );
    await publish(root);
    const srv = await start(root, 0);
    try {
      for (const path of ["/late/", "/personal/"]) {
        const url = new URL(path, srv.url);
        const page = await (await fetch(url)).text();
        expect(page).toContain("wait");
        const _token = /name="_token" value="([^"]+)"/.exec(page)![1]!;
        for (const byScript of [false, true]) {
          const res = await fetch(url, {
            method: "POST",
            headers: { origin: srv.url.origin, ...(byScript && { "X-Bloodjet-Form": "html" }) },
            body: new URLSearchParams({ item: "", note: 'keep "me"', _token }),
          });
          const html = readLateParts(await res.text());
          expect(res.status).toBe(422);
          expect(html, path).toContain('value="keep &quot;me&quot;"');
          expect(html).toContain("Needed");
        }
      }
    } finally {
      await srv.stop(true);
    }
  });

  test.each([false, true])(
    "pressing again after an answer saves again, before it or after a lost reply it doesn't (navigation: %p)",
    async (navigation) => {
      if (skipIfNoChromium("forms repeat submit")) return;
      const src = `${import.meta.dir}/../src`;
      const senders = {
        swap: "enhanceForm(form)",
        result: "enhanceForm(form, { onRedirect() {}, onResult: showResult })",
        call: `form.addEventListener("submit", (event) => {
          event.preventDefault();
          void callAction(form.action, new FormData(form)).then(showResult);
        })`,
      };
      for (const [name, send] of Object.entries(senders)) {
        await write(
          `${name}.ts`,
          `import { callAction, enhanceForm } from ${JSON.stringify(`${src}/client/forms-client.ts`)};
          const showResult = (result: { ok: boolean }) => { document.title = "ok:" + result.ok; };
          export default (form: HTMLFormElement) => void ${send};`,
        );
      }
      const shop = { orders: [] as string[], posts: 0, presses: 0, isOpen: Promise.resolve() };
      (globalThis as { __shop?: typeof shop }).__shop = shop;
      await write(
        "api/add.ts",
        `import { defineAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        export const POST = defineAction(({ item }) => globalThis.__shop.orders.push(item));`,
      );
      await write(
        "site.tsx",
        `import { enhance } from ${JSON.stringify(`${src}/index`)};
        import { formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        const shop = globalThis.__shop;
        const Add = ({ item, action }) => <Form action={action}><input name="item" value={item} /><button>Add</button></Form>;
        const senders = {
          browser: Add,
          swap: enhance(import.meta, Add, "./swap.ts"),
          result: enhance(import.meta, Add, "./result.ts"),
          call: enhance(import.meta, Add, "./call.ts"),
        };
        const action = formAction(async ({ item }, { cookies }) => {
          await shop.isOpen;
          shop.orders.push((cookies.get("visitor") ?? "") + item);
        });
        const show = (Sender, item, address) => ({ request }) => request && <main><Sender item={item} action={address} /><Form id="other" /></main>;
        const pages = Object.entries(senders).flatMap(([name, Sender]) => [
          { path: "/" + name + "/", meta: { title: name }, action, render: show(Sender, name) },
          { path: "/" + name + "-json/", meta: { title: name }, render: show(Sender, name + "-json", "/api/add") },
        ]);
        export default {
          navigation: ${navigation},
          middleware(request, ctx, next) {
            const { pathname } = new URL(request.url);
            if (pathname === "/posts/") return Response.json(shop.posts);
            if (pathname === "/pressed/") return Response.json(shop.presses++);
            if (request.method === "POST") shop.posts++;
            return next();
          },
          visitor: null, pages: [{ path: "/", meta: { title: "Add" }, render: () => <main>Add</main> }, ...pages],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      const chrome = await launchChrome();
      try {
        using page = await openPage(chrome);
        const ordersOf = (item: string) => shop.orders.filter((order) => order === item).length;
        const token = () => page.run<string>("document.querySelector('[name=_token]').value");
        const waitForNewToken = (old: string) =>
          page.waitFor(`document.querySelector('[name=_token]')?.value !== ${JSON.stringify(old)}`);
        const click = () => page.runSoon("document.querySelector('button').click()");
        const press = async (item: string) => {
          const orders = ordersOf(item);
          await page.waitFor("document.querySelector('button:enabled')");
          await click();
          while (ordersOf(item) === orders) await Bun.sleep(10);
        };
        const openForm = async (item: string) => {
          await page.open(new URL(`/${item}/`, server.url).href);
          await page.waitFor(`document.querySelector('[name=item]')?.value === ${JSON.stringify(item)}`);
          await page.waitFor("document.readyState === 'complete'");
        };

        for (const item of ["browser", "swap", "result", "call", "swap-json", "result-json", "call-json"]) {
          await openForm(item);
          const tokenOfOther = () => page.run<string>("document.querySelector('#other [name=_token]').value");
          const other = await tokenOfOther();
          for (let presses = 0; presses < 3; presses++) {
            const sent = await token();
            await press(item);
            await waitForNewToken(sent);
          }
          if (item === "call") expect(await tokenOfOther()).toBe(other);
          expect({ item, orders: ordersOf(item) }).toEqual({ item, orders: 3 });
        }

        for (const item of ["browser", "swap", "result", "call"]) {
          await openForm(item);
          const sent = await token();
          const door = Promise.withResolvers<void>();
          Object.assign(shop, { posts: 0, presses: 1, isOpen: door.promise });
          // Chrome runs nothing for a test while a form is on its way, so the page itself presses again.
          await page.runSoon(`(async () => {
            const button = document.querySelector("button");
            button.click();
            while ((await (await fetch("/posts/")).json()) < 1);
            button.click();
            await fetch("/pressed/");
          })()`);
          while (shop.presses < 2) await Bun.sleep(10);
          door.resolve();
          await waitForNewToken(sent);
          expect({ item, orders: ordersOf(item) }).toEqual({ item, orders: 4 });
        }

        for (const item of ["result", "call"]) {
          await openForm(item);
          await page.run(`(() => {
            const real = window.fetch;
            window.fetch = async (...sent) => { await real(...sent); window.fetch = real; throw new TypeError("lost"); };
          })()`);
          await press(item);
          await page.waitFor("document.title === 'ok:false'");
          await click();
          await page.waitFor("document.title === 'ok:true'");
          expect({ item, orders: ordersOf(item) }).toEqual({ item, orders: 5 });
        }

        // The headers arrive, and the connection breaks off before the rest.
        for (const [item, orders] of [
          ["swap", 5],
          ["result", 6],
          ["call", 6],
        ] as const) {
          await openForm(item);
          await page.run(`(() => {
            document.title = "";
            const real = window.fetch;
            window.fetch = async (...sent) => {
              window.fetch = real;
              const { status, headers } = await real(...sent);
              return new Response(new ReadableStream({ start: (body) => body.error(new TypeError("lost")) }), { status, headers });
            };
          })()`);
          const sent = await token();
          await press(item);
          await page.waitFor(
            item === "swap"
              ? "document.querySelector('form [role=alert]')?.textContent === 'Something went wrong, but the form may have been received'"
              : "document.title === 'ok:false'",
          );
          expect(await token()).toBe(sent);
          await page.waitFor("document.querySelector('button:enabled')");
          await click();
          await waitForNewToken(sent);
          expect({ item, orders: ordersOf(item) }).toEqual({ item, orders });
        }

        // A token is no key to somebody's account: who sends it orders for themselves.
        const renewed = await token();
        await fetch(new URL("/call/", server.url), {
          method: "POST",
          headers: { Origin: server.url.origin, Cookie: "visitor=bob:" },
          body: new URLSearchParams({ item: "tea", _token: renewed }),
        });
        expect(shop.orders.at(-1)).toBe("bob:tea");
        await press("call");
        expect(ordersOf("call")).toBe(7);
      } finally {
        delete (globalThis as { __shop?: typeof shop }).__shop;
        await chrome.close();
      }
    },
    60_000,
  );

  test.each([
    [false, "nobody"],
    [true, "nobody"],
    [false, "a guest whose session is renewed on each request"],
    [true, "a guest whose session is renewed on each request"],
  ])(
    "who presses Sign in twice is signed in, although the browser drops the first answer (navigation: %p, before: %s)",
    async (navigation, before) => {
      if (skipIfNoChromium("sign in twice")) return;
      const src = `${import.meta.dir}/../src`;
      const door = { posts: 0, presses: 0, isOpen: Promise.withResolvers<void>() };
      (globalThis as { __door?: typeof door }).__door = door;
      await write(
        "site.tsx",
        `import { createSession } from ${JSON.stringify(`${src}/batteries/session`)};
        import { formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        import { redirect } from ${JSON.stringify(`${src}/index`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        const door = globalThis.__door;
        const sessions = createSession({ store: ":memory:", rolling: 0 });
        const isGuest = ${before !== "nobody"};
        const signIn = formAction(async ({ name }, ctx) => {
          await door.isOpen.promise;
          await sessions.regenerate(ctx, { name });
          return redirect("/account/");
        });
        export default {
          navigation: ${navigation},
          async middleware(request, ctx, next) {
            const { pathname } = new URL(request.url);
            if (pathname === "/posts/") return Response.json(door.posts);
            if (pathname === "/pressed/") return Response.json(++door.presses);
            if (isGuest && !(await sessions.get(ctx))) await sessions.set(ctx, { name: "Guest" });
            if (request.method === "POST") door.posts++;
            return next();
          },
          visitor: null, pages: [
            { path: "/", meta: { title: "Sign in" }, action: signIn,
              render: ({ request }) => request && <Form action="/"><input name="name" value="Ann" /><button>Sign in</button></Form> },
            { path: "/account/", meta: { title: "Account" },
              render: async (ctx) => <main>{(await sessions.get(ctx))?.name ?? "Nobody"}</main> },
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor("document.readyState === 'complete' && document.querySelector('button')");
      await page.runSoon(`(async () => {
        const button = document.querySelector("button");
        button.click();
        while ((await (await fetch("/posts/")).json()) < 1);
        button.click();
        await fetch("/pressed/");
      })()`);
      while (!door.presses) await Bun.sleep(10);
      door.isOpen.resolve();
      await page.waitFor("document.title === 'Account'");
      expect(await page.run("document.querySelector('main').textContent")).toBe("Ann");
    },
    60_000,
  );

  test.each([true, false])(
    "who sends a form again after another one is asked, and then it runs (navigation: %p)",
    async (navigation) => {
      if (skipIfNoChromium("form sent again late")) return;
      const src = `${import.meta.dir}/../src`;
      const orders: Record<string, number> = {};
      (globalThis as { __orders?: typeof orders }).__orders = orders;
      await write(
        "ask.tsx",
        `"use client";
        import { useEffect, useState } from "preact/hooks";
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        export default function Ask() {
          const [isReady, setReady] = useState(false);
          useEffect(() => setReady(true), []);
          return <Form data-ready={isReady}><input name="item" /><button>Order</button></Form>;
        }`,
      );
      await write(
        "site.tsx",
        `import { enhance } from ${JSON.stringify(`${src}/index`)};
        import { formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        import { redirect } from ${JSON.stringify(`${src}/index`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        import Ask from "./ask";
        const orders = globalThis.__orders;
        const Plain = ({ result }) => <Form><input name="item" defaultValue={result?.values?.item} /><button>Order</button></Form>;
        const Enhanced = enhance(import.meta, Plain, ${JSON.stringify(`${src}/client/forms-client.ts`)});
        const page = (path, render) => ({
          path, meta: { title: "Order" }, render: ({ result }) => <main>{render(result)}</main>,
          action: formAction(() => redirect("/thanks/" + (orders[path] = (orders[path] ?? 0) + 1) + "/"), { keep: ["item"] }),
        });
        export default {
          navigation: ${navigation},
          visitor: null, pages: [
            { path: "/", meta: { title: "Home" }, render: () => "Home", action: formAction(() => {}) },
            page("/says-it/", (result) => <><p>{result?.formErrors?.[0]}</p><Plain result={result} /></>),
            page("/silent/", (result) => <Plain result={result} />),
            page("/enhanced/", (result) => <Enhanced result={result} />),
            page("/island/", () => <Ask />),
            { path: "/thanks/[nr]/", meta: { title: "Thanks" }, render: ({ params }) => <main>{params.nr}</main> },
          ],
        };`,
      );
      await publish(root);
      using server = await start(root, 0);
      await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
      const orderTwice = async (path: string) => {
        using page = await openPage(chrome);
        const isReady = `document.readyState === 'complete' && document.querySelector(${JSON.stringify(path === "/island/" ? "[data-ready=true] button" : "button")})`;
        await page.open(new URL(path, server.url).href);
        await page.waitFor(isReady);
        await page.runSoon(`(async () => {
          document.querySelector("input[name=item]").value = "tea";
          await fetch("", { method: "POST", body: new URLSearchParams(new FormData(document.querySelector("form"))), redirect: "manual" });
          await fetch("/", { method: "POST", body: new URLSearchParams(), redirect: "manual" });
          document.querySelector("button").click();
        })()`);
        await page.waitFor(
          "document.body.textContent.includes('already sent') && !document.querySelector('[aria-busy]')",
          15,
        );
        await page.waitFor(isReady);
        expect(await page.run("document.body.textContent.split('already sent').length - 1"), path).toBe(1);
        if (path !== "/island/") expect(await page.run("document.querySelector('input[name=item]').value")).toBe("tea");
        expect(orders[path]).toBe(1);
        await page.runSoon("document.querySelector('button').click()");
        await page.waitFor("document.title === 'Thanks'");
        expect(orders[path]).toBe(2);
      };
      for (const path of ["/says-it/", "/silent/", "/enhanced/", "/island/"]) await orderTwice(path);
    },
    60_000,
  );

  test("an image that HTML of others names _token doesn't stop a link that leads elsewhere", async () => {
    if (skipIfNoChromium("link beside an image named _token")) return;
    await write(
      "site.tsx",
      `import { redirect } from ${JSON.stringify(`${import.meta.dir}/../src/index`)};
      const comment = { __html: '<img name="_token">' };
      const render = ({ request }) => {
        const { search } = new URL(request.url);
        if (search === "?old") return redirect("/?new");
        return <main><a href="/?old">Old</a><p id={search.slice(1)} dangerouslySetInnerHTML={comment} /></main>;
      };
      export default { navigation: true, visitor: null, pages: [{ path: "/", meta: { title: "Comments" }, render }] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const chrome = await launchChrome();
    try {
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor("document.readyState === 'complete' && document.querySelector('a')");
      await page.run("window.isSamePage = true");
      await page.runSoon("document.querySelector('a').click()");
      await page.waitFor("document.querySelector('#new')");
      expect(await page.run("window.isSamePage")).toBe(true);
    } finally {
      await chrome.close();
    }
  }, 30_000);

  test("the answer to a form goes into that form, also when the page around it changed", async () => {
    if (skipIfNoChromium("forms find the same form")) return;
    const src = `${import.meta.dir}/../src`;
    await write(
      "ask.tsx",
      `import { enhance } from ${JSON.stringify(`${src}/index`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      const Ask = ({ result, name, field = "note", button, ...form }) => (
        <Form class={name} {...form}>
          <input name={field} class="typed" value={result?.values?.[field]} />
          <button class="send" formAction={button}>Send</button>
          <em>{result?.values?.[field] && result.formErrors[0]}</em>
        </Form>
      );
      export default enhance(import.meta, Ask, ${JSON.stringify(`${src}/client/forms-client.ts`)});`,
    );
    await write(
      "site.tsx",
      `import { fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      import Ask from "./ask";
      const Banner = (form) => <Form class="banner" {...form}><input name="note" value="from the banner" /></Form>;
      const page = (path, body) => ({
        path, meta: { title: path },
        action: formAction(({ note }) => note === "good" ? undefined : fail("Not good"), { keep: ["note", "id"] }),
        render: ({ result }) => <main>{body(result)}</main>,
      });
      const Row = ({ id, result }) => <Ask name={"row" + id} field={"note"} result={id === 1 ? result : undefined} />;
      export default { visitor: null, pages: [
        page("/", () => <Ask name="mine" action="/address/" />),
        page("/id/", (result) => <>{result && <Banner />}<Ask name="mine" id="mine" result={result} /></>),
        page("/address/", (result) => <>{result && <Banner action="/id/" />}<Ask name="mine" result={result} /></>),
        page("/button/", (result) => <>{result && <Banner action="/id/" />}<Ask name="mine" button="?_action=other" result={result} /></>),
        page("/field-named-id/", (result) => <>{result && <Banner action="/id/" />}<Ask name="mine" field="id" result={result} /></>),
        page("/copied-id/", (result) => <><Banner id="mine" /><Ask name="mine" id="mine" result={result} /></>),
        page("/rows/", (result) => <>{result && <Banner action="/id/" />}{[0, 1, 2].map((id) => <Row id={id} result={result} />)}</>),
        page("/unclear/", (result) => <>{result && <Banner />}<Ask name="mine" result={result} /></>),
        { ...page("/gone/", (result) => result ? <p>Sent</p> : <Ask name="mine" />), action: () => "sent" },
      ] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    using page = await openPage(chrome);
    const send = async (path: string, form = ".mine") => {
      await page.open(new URL(path, server.url).href);
      await page.waitFor(`location.pathname === "${path}" && document.readyState === "complete"`);
      await page.run(`(() => {
        window.isSame = true;
        document.querySelector("${form} .typed").value = "bad";
        document.querySelector("${form} .send").click();
      })()`);
    };
    const read = (form = ".mine") =>
      page.run<
        unknown[]
      >(`[...document.querySelectorAll("${form} input:not([type=hidden])")].map(({ value }) => value).concat(
        document.querySelector("${form} em")?.textContent, window.isSame, document.querySelectorAll("form").length)`);

    for (const path of ["/id/", "/address/", "/button/", "/field-named-id/", "/"]) {
      await send(path);
      await page.waitFor(`document.querySelector(".mine em")?.textContent`);
      expect(await read(), path).toEqual(["bad", "Not good", true, 1]);
    }
    await send("/copied-id/");
    await page.waitFor(`document.querySelector(".mine em")?.textContent`);
    expect(await read()).toEqual(["bad", "Not good", true, 2]);

    await send("/rows/", ".row1");
    await page.waitFor(`document.querySelector(".row1 em")?.textContent`);
    expect(await read(".row1")).toEqual(["bad", "Not good", true, 3]);
    expect(await read(".row0")).toEqual(["", "", true, 3]);

    // Two forms with nothing to tell them apart, where there was one. What was typed stays and can be sent again.
    await send("/unclear/");
    await page.waitFor(`document.querySelector(".mine [role=alert]")`);
    expect(await read()).toEqual(["bad", "", true, 1]);

    await send("/gone/");
    await page.waitFor(`!window.isSame && document.querySelector(".mine .typed")`);
  }, 60_000);

  test("a picture in a form can't stand in front of anything that the form is asked", async () => {
    if (skipIfNoChromium("named pictures")) return;
    const src = `${import.meta.dir}/../src`;
    for (const [name, options] of [
      ["swap", ""],
      ["result", ", { onResult: () => {} }"],
    ])
      await write(
        `${name}.ts`,
        `import { enhanceForm } from ${JSON.stringify(`${src}/client/forms-client.ts`)};
        export default (form) => void enhanceForm(form${options});`,
      );
    await write(
      "site.tsx",
      `import { enhance } from ${JSON.stringify(`${src}/index`)};
      import { fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      const Ask = () => <Form id="ask"><input name="age" /><button>Send</button><div id="text" /></Form>;
      const forms = { soft: Ask, swap: enhance(import.meta, Ask, "./swap.ts"), result: enhance(import.meta, Ask, "./result.ts") };
      const action = formAction(({ age }) => age === "7" ? {} : fail({ age: "no number" }));
      export default { navigation: true, visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: "home" },
        ...Object.entries(forms).map(([name, Form]) => ({ path: "/" + name + "/", meta: { title: name }, action,
          render: ({ result }) => <main data-ok={String(result?.ok)}><Form /></main> })),
      ] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    using page = await openPage(chrome);
    for (const name of ["soft", "swap", "result"]) {
      await page.open(new URL(`/${name}/`, server.url).href);
      await page.waitFor("window.__bloodjetNav?.push && document.readyState === 'complete'");
      // The names hide the same things of the document.
      await page.run("void (window.find1 = Document.prototype.querySelector.bind(document), window.isSame = true)");
      // What a writer's HTML in the form can bring: one picture with the name of each thing that a form has.
      const addPictures = `(() => {
        const names = new Set();
        for (let it = HTMLFormElement.prototype; it; it = Object.getPrototypeOf(it)) for (const name of Object.getOwnPropertyNames(it)) names.add(name);
        const text = find1("#text");
        text.innerHTML = [...names].map((name) => '<img name="' + name + '">').join("");
        return names.size > 300 && find1("#ask").querySelector instanceof HTMLImageElement;
      })()`;
      const send = (age: string) =>
        page.run(`void (find1("[name=age]").value = "${age}", find1("#ask button").click())`);
      expect(await page.run<boolean>(addPictures)).toBe(true);
      await send("x");
      await page.waitFor(`find1("#ask :focus")?.name === "age" && find1("#ask button:enabled")`);
      // The answer with the error can have brought a form without them.
      await page.run(addPictures);
      const token = await page.run<string>(`find1("#ask [name=_token]").value`);
      await send("7");
      await page.waitFor(`find1("#ask [name=_token]")?.value !== "${token}"`);
      expect([name, await page.run("window.isSame")]).toEqual([name, true]);
    }
  }, 60_000);

  test("an error answer marks the refused fields, and the first one gets the focus", async () => {
    if (skipIfNoChromium("refused fields")) return;
    const src = `${import.meta.dir}/../src`;
    await write(
      "ask.tsx",
      `import { enhance } from ${JSON.stringify(`${src}/index`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      const Ask = () => (
        <Form id="ask" action="save">
          <input name="id" type="hidden" value="7" />
          <input name="name" />
          <input name="people[0][mail]" />
          <select name="tags[]" multiple><option>a</option></select>
          <textarea name="own" aria-invalid="false" />
          <button>Send</button>
        </Form>
      );
      export default enhance(import.meta, Ask, ${JSON.stringify(`${src}/client/forms-client.ts`)});`,
    );
    await write(
      "asks.ts",
      `import { enhanceForm } from ${JSON.stringify(`${src}/client/forms-client.ts`)};
      export default (form) => enhanceForm(form, { onResult: () => {} });`,
    );
    await write(
      "site.tsx",
      `import { enhance } from ${JSON.stringify(`${src}/index`)};
      import { actions, fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
      import Ask from "./ask";
      const wrong = { id: "no", "people.0.mail": "no", "tags.1": "no", own: "no", '"]<b>': "no" };
      const action = actions({ save: formAction(() => fail(wrong)), other: formAction(() => {}) });
      const Custom = enhance(import.meta, () => (
        <Form id="ask" action="save"><input name="name" /><input name="own" /><button>Send</button></Form>
      ), "./asks.ts");
      const Row = () => <form method="post" action="?_action=save"><input name="own" /></form>;
      const page = (path, body) => ({ path, meta: { title: path }, action, render: () => <main>{body}</main> });
      export default { visitor: null, pages: [
        page("/", <><Form method="get" action="/"><input name="own" /></Form><Form action="other"><input name="own" /></Form><Ask /></>),
        page("/rows/", <><Row /><Row /></>),
        page("/custom/", <Custom />),
        page("/comments/", <>
          <div dangerouslySetInnerHTML={{ __html: '<svg><form/></svg><math><form/><input name="own"></math>' }} />
          <Form action="save"><input name="own" /></Form>
        </>),
      ] };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const post = async (path: string, name: string) =>
      (
        await fetch(new URL(`${path}?_action=${name}`, server.url), {
          method: "POST",
          headers: { Origin: server.url.origin },
          body: new URLSearchParams({ name: "x" }),
        })
      ).text();
    const invalid = (html: string) => {
      const names: string[] = [];
      new HTMLRewriter()
        .on('[aria-invalid="true"]', { element: (field) => void names.push(field.getAttribute("name")!) })
        .transform(html);
      return names;
    };
    expect(invalid(await post("/", "save"))).toEqual(["people[0][mail]", "tags[]"]);
    // A form in an <svg> has no end, and is none of the page.
    expect(invalid(await post("/comments/", "save"))).toEqual(["own"]);
    // Nothing says which of these was sent.
    const rows = await post("/rows/", "save");
    expect(rows.match(/<input name="own"/g)).toHaveLength(2);
    expect(invalid(rows)).toEqual([]);

    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    using page = await openPage(chrome);
    for (const [path, focused] of [
      ["/", "people[0][mail]"],
      ["/custom/", "own"],
    ] as const) {
      await page.open(new URL(path, server.url).href);
      await page.waitFor(`location.pathname === "${path}" && document.readyState === "complete"`);
      await page.run(`(window.isSame = true, document.querySelector("#ask button").click())`);
      await page.waitFor(`document.activeElement.name === "${focused}" && window.isSame`);
    }
  }, 60_000);

  test("a form that was not sent says so, in the words of the site, until it is sent again", async () => {
    if (skipIfNoChromium("form not sent")) return;
    const src = `${import.meta.dir}/../src`;
    const enhanced = (name: string, form: string) =>
      write(
        `${name}.tsx`,
        `import { enhance } from ${JSON.stringify(`${src}/index`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        export default enhance(import.meta, () => ${form}, ${JSON.stringify(`${src}/client/forms-client.ts`)});`,
      );
    await enhanced("ask", `<Form id="ask"><input name="text" /><button>Send</button></Form>`);
    await write(
      "site.tsx",
      `import { formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
      import Ask from "./ask";
      let hits = 0;
      const page = (path, body, action) => ({ path, meta: { title: "Ask" }, action, render: () => body });
      const breakOnce = formAction(() => { if (!hits++) throw new Error("on purpose"); });
      export default { visitor: null, pages: [
        page("/", <main><Ask /></main>, breakOnce),
        page("/de/", <main data-not-sent="Nicht gesendet" data-maybe-sent="Vielleicht angekommen"><Ask /></main>, (request) => new URL(request.url).searchParams.has("refused") ? new Response("<title>Ask</title>", { status: 403, headers: { "Content-Type": "text/html" } }) : new Response("<title><img src=x onerror=window.isForeign=1></title><form id=ask>foreign</form>", { status: 502, headers: { "Content-Type": "text/html" } })),
      ] };`,
    );
    await publish(root);
    const server = await start(root, 0);
    using _quiet = spyOn(console, "error").mockImplementation(() => {});
    try {
      await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
      using page = await openPage(chrome);
      const open = async (path: string) => {
        await page.open(new URL(path, server.url).href);
        await page.waitFor(`location.pathname === "${path}" && document.readyState === "complete"`);
        await page.run(`(window.isSame = true, document.querySelector("#ask input").value = "typed")`);
      };
      const send = () => page.run(`document.querySelector("#ask button").click()`);
      const notices = () =>
        page.run<unknown>(`[...document.querySelectorAll("#ask [role=alert]")].map((notice) => notice.innerHTML)
          .concat(document.querySelector("#ask input").value, window.isSame)`);

      await open("/de/");
      for (let sends = 0; sends < 2; sends++) {
        await send();
        await page.waitFor(`document.querySelector("#ask [role=alert]") && !document.querySelector("[aria-busy]")`);
        expect(await notices()).toEqual(["Vielleicht angekommen", "typed", true]);
      }
      await page.run(`document.querySelector("#ask").action = "/de/?refused"`);
      await send();
      await page.waitFor(`document.querySelector("#ask [role=alert]")?.textContent === "Nicht gesendet"`);

      await open("/");
      await send();
      await page.waitFor(`document.querySelector("#ask [role=alert]")`);
      expect(await notices()).toEqual(["Something went wrong, but the form may have been received", "typed", true]);
      await send();
      await page.waitFor(`!window.isSame && document.querySelector("#ask")`);

      await open("/");
      server.stop(true);
      await send();
      await page.waitFor(`document.querySelector("#ask [role=alert]")`);
      expect(await notices()).toEqual(["Something went wrong, but the form may have been received", "typed", true]);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a form that is too large says so and keeps every field, and can be sent again with less", async () => {
    if (skipIfNoChromium("form too large")) return;
    const src = `${import.meta.dir}/../src`;
    using _quiet = spyOn(console, "warn").mockImplementation(() => {});
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    for (const navigation of [false, true]) {
      const dir = `${root}/${navigation ? "navigation" : "plain"}`;
      await Bun.write(
        `${dir}/ask.tsx`,
        `import { enhance } from ${JSON.stringify(`${src}/index`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        export const Ask = ({ result }) => (
          <Form encType="multipart/form-data">
            <input name="file" type="file" /><input name="text" /><input name="pin" type="password" />
            <button>Send</button><output>{result?.ok ? "Saved" : result?.errors?.text}</output>
          </Form>
        );
        export default enhance(import.meta, Ask, ${JSON.stringify(`${src}/client/forms-client.ts`)});`,
      );
      await Bun.write(
        `${dir}/site.tsx`,
        `import { fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        import Enhanced, { Ask } from "./ask";
        const action = formAction(({ text }) => (text === "bad" ? fail({ text: "Refused" }, { status: 413 }) : undefined));
        const page = (path, Form) => ({ path, meta: { title: "Ask" }, action, render: ({ result }) => <main><Form result={result} /></main> });
        export default { visitor: null, navigation: ${navigation}, pages: [page("/", Ask), page("/enhanced/", Enhanced)] };`,
      );
      await publish(dir);
      const server = await start(dir, 0);
      try {
        for (const path of ["/", "/enhanced/"]) {
          using page = await openPage(chrome);
          const says = `document.querySelector("output").textContent`;
          const send = (text: string, size: number) =>
            page.runSoon(`
              const files = new DataTransfer();
              files.items.add(new File([new Uint8Array(${size})], "a.bin"));
              document.querySelector("[name=file]").files = files.files;
              document.querySelector("[name=text]").value = "${text}";
              document.querySelector("[name=pin]").value = "1234";
              document.querySelector("button").click();`);
          const isReady = `document.readyState === "complete" && document.querySelector("form") && ${navigation ? "window.__bloodjetNav" : "true"}`;
          await page.open(new URL(path, server.url).href);
          await page.waitFor(isReady);

          await send("typed", 11 * 1024 * 1024);
          if (navigation || path === "/enhanced/") {
            await page.waitFor(`document.querySelector("form [role=alert]") && !document.querySelector("[aria-busy]")`);
            const notices = `[...document.querySelectorAll("[role=alert]")].map((notice) => notice.textContent)`;
            expect(await page.run<string[]>(notices)).toEqual(["Form not sent: Too large (max. 10 MB)"]);
          } else {
            await page.waitFor(`document.title === "Too large (max. 10 MB)"`);
            expect(await page.run<string>("document.body.innerText")).toContain("what you typed is still there");
            await page.runSoon("history.back()");
            await page.waitFor(`document.querySelector("[name=text]")?.value === "typed"`);
          }
          // A browser never fills in a password again after going back.
          const fields = `["text", "pin"].map((name) => document.querySelector("[name=" + name + "]").value)`;
          const kept = await page.run<string[]>(fields);
          expect(kept).toEqual(["typed", navigation || path === "/enhanced/" ? "1234" : kept[1]!]);

          // The site's own answer with that status is a page like any other.
          await send("bad", 10);
          await page.waitFor(`${says} === "Refused" && !document.querySelector("[role=alert]")`);
          await page.waitFor(isReady);
          await send("typed", 10);
          await page.waitFor(`document.querySelector("output") && ${says} === "Saved"`);
        }
      } finally {
        await server.stop(true);
      }
    }
  }, 60_000);

  test("a form that was open during a deploy is saved once and says so, or keeps what was typed", async () => {
    if (skipIfNoChromium("form open during a deploy")) return;
    const src = `${import.meta.dir}/../src`;
    const saved: string[] = [];
    const shared = globalThis as { __saved?: string[]; __posts?: number };
    shared.__saved = saved;
    const build = async (version: number, navigation: boolean) => {
      const dir = `${root}/${navigation ? "navigation" : "plain"}-${version}`;
      const renamed = version === 1 ? "save" : "update";
      await Bun.write(
        `${dir}/ask.tsx`,
        `import { enhance } from ${JSON.stringify(`${src}/index`)};
        import { Form } from ${JSON.stringify(`${src}/render/navigation`)};
        export const Ask = ({ action, result, id }) => (
          <Form id={id} action={action}>
            <input name="text" value={String(result?.values?.text ?? "")} /><input name="pin" type="password" />
            <button name="by" value="button">Send</button>
            <output>{result?.ok ? "Saved" : (result?.errors?.text ?? result?.formErrors ?? [])[0]}</output>
          </Form>
        );
        export default enhance(import.meta, Ask, ${JSON.stringify(`${src}/client/forms-client.ts`)});`,
      );
      await Bun.write(
        `${dir}/site.tsx`,
        `import { actions, fail, formAction } from ${JSON.stringify(`${src}/batteries/forms`)};
        import Enhanced, { Ask } from "./ask";
        const save = (path) => formAction(({ text, by }) => {
          if (text === "bad") return fail({ text: "Refused" });
          globalThis.__saved.push([path, text, by].join(" "));
        }, { keep: ["text"] });
        const other = formAction(() => {}, { keep: ["text"] });
        const page = (path, name = "save", hasAction = true, runs = name) => ["", "enhanced/"].map((kind) => ({
          path: path + kind, meta: { title: "Ask" },
          action: hasAction ? actions({ [name]: save(path + kind), other }) : undefined,
          render: ({ result }) => <main data-version="${version}">{kind ? <Enhanced id="ask" action={runs} result={result} /> : <Ask id="ask" action={runs} result={result} />}</main>,
        }));
        export default {
          navigation: ${navigation}, middleware: ({ method }, _, next) => (method === "POST" && globalThis.__posts++, next()), head: <script>{"window.version = ${version}"}</script>,
          visitor: null, pages: [...page("/"), ...page("/never/", "update", true, "save"), ...page("/same/"), ...page("/renamed/", "${renamed}"), ...page("/stopped/", "save", ${version === 1})${version === 1 ? ', ...page("/gone/")' : ""}],
        };`,
      );
      await publish(dir);
      return dir;
    };

    type Outcome = { version: string; says: string | null; text: string | null; pin: string | null };
    const onNewPage = (says: string, text = ""): Outcome => ({ version: "2", says, text, pin: "" });
    const errorPage: Outcome = { version: "", says: "Form not sent", text: null, pin: null };
    const notSent: Outcome = { version: "1", says: "Form not sent", text: "typed", pin: "1234" };
    const unknown = "This page has changed. Check the form and send it again.";
    const cases: [path: string, text: string, plain: Outcome, enhanced: Outcome][] = [
      ["/same/", "typed", onNewPage("Saved"), onNewPage("Saved")],
      ["/same/", "bad", onNewPage("Refused", "bad"), { version: "1", says: "Refused", text: "bad", pin: "" }],
      // Nobody can say any more which of its fields are secret.
      ["/renamed/", "typed", onNewPage(unknown), onNewPage(unknown)],
      ["/stopped/", "typed", errorPage, notSent],
      ["/gone/", "typed", errorPage, notSent],
    ];
    try {
      await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
      for (const navigation of [false, true]) {
        const [open, deployed] = await Promise.all([build(1, navigation), build(2, navigation)]);
        const before = await start(open, 0);
        const port = before.port!;
        const forms = await Promise.all(
          cases.flatMap(([path, text, plain, enhanced]) =>
            ["", "enhanced/"].map(async (kind) => {
              const page = await openPage(chrome);
              await page.open(new URL(path + kind, before.url).href);
              await page.waitFor(
                `document.readyState === "complete" && ${navigation ? "window.__bloodjetNav" : "true"}`,
              );
              await page.run(
                `(window.submits = 0, document.addEventListener("submit", () => sessionStorage.submits = ++window.submits), document.querySelector("[name=text]").value = "${text}", document.querySelector("[name=pin]").value = "1234")`,
              );
              return { page, path: path + kind, text, expected: kind ? enhanced : plain };
            }),
          ),
        );
        saved.length = 0;
        await before.stop(true);
        const after = await start(deployed, port);
        try {
          for (const { page, path, text, expected } of forms) {
            using _page = page;
            await page.runSoon(`document.querySelector("#ask button").click()`);
            const says = `(document.querySelector("[role=alert]")?.textContent || document.querySelector("output")?.textContent || document.title)`;
            await page.waitFor(`document.readyState === "complete" && ${says} === ${JSON.stringify(expected.says)}`);
            const outcome = await page.run<Outcome>(`({
              version: document.querySelector("[data-version]")?.dataset.version ?? "", says: ${says},
              text: document.querySelector("[name=text]")?.value ?? null, pin: document.querySelector("[name=pin]")?.value ?? null })`);
            expect({ navigation, path, sent: text, ...outcome }).toEqual({ navigation, path, sent: text, ...expected });
            expect(await page.run("sessionStorage.submits")).toBe("1");
            if (expected !== errorPage || path.startsWith("/gone/")) continue;
            await page.runSoon("history.back()");
            await page.waitFor(`document.querySelector("[name=text]")?.value === "typed"`);
          }
          expect(saved.sort()).toEqual(["/same/ typed button", "/same/enhanced/ typed button"]);

          // A form for an action that this very build doesn't have: refused once, then sent by the browser and answered.
          using page = await openPage(chrome);
          await page.open(new URL("/never/enhanced/", after.url).href);
          await page.waitFor(`document.readyState === "complete" && ${navigation ? "window.__bloodjetNav" : "true"}`);
          shared.__posts = 0;
          await page.runSoon(
            `document.querySelector("[name=text]").value = "typed"; document.querySelector("#ask button").click()`,
          );
          await page.waitFor(`document.querySelector("#ask [role=alert]")?.textContent === ${JSON.stringify(unknown)}`);
          expect(await page.run(`document.querySelector("[name=text]").value`)).toBe("");
          expect(shared.__posts).toBe(2);
        } finally {
          await after.stop(true);
        }
      }
    } finally {
      delete shared.__saved;
      delete shared.__posts;
    }
  }, 60_000);

  test("a form whose action is gone gets nothing back, because nobody knows which of its fields are secret", async () => {
    const action = actions({ create: formAction(() => {}, { keep: ["title"] }) });
    const body = new URLSearchParams({ title: "T", secret: "s", _token: "t" });
    const answer = await action(new Request("http://localhost/notes/?_action=gone", { method: "POST", body }), mkCtx());
    expect(answer).toMatchObject({
      status: 409,
      values: {},
      formErrors: ["This page has changed. Check the form and send it again."],
    });
  });

  test("real Chromium with JS OFF and JS ON: nested <Field /> components, quotes/<, password hidden, one-time PRG flash, double-click dedupe, and Back+edit creates new record", async () => {
    if (skipIfNoChromium("forms Chromium E2E")) return;

    const indexMod = JSON.stringify(`${import.meta.dir}/../src/index`);
    const formsMod = JSON.stringify(`${import.meta.dir}/../src/batteries/forms`);
    const clientMod = JSON.stringify(`${import.meta.dir}/../src/client/forms-client.ts`);

    await write(
      "site.tsx",
      `import { enhance, type Context } from ${indexMod};
      import { fail, formAction, type FormResult } from ${formsMod};
      import { Form } from ${JSON.stringify(`${import.meta.dir}/../src/render/navigation`)};

      type Entry = { id: number; name: string; email: string; category: string; message: string };
      const entries: Entry[] = [];
      let nextId = 1;

      function Field({ name, label, type = "text", result }: { name: string; label: string; type?: string; result?: FormResult }) {
        const val = type === "password" ? "" : String(result?.values?.[name] ?? "");
        const err = result?.errors?.[name]?.[0];
        return (
          <label>
            {label} <input id={name} name={name} type={type} value={val} aria-invalid={err ? "true" : undefined} />
            {err && <span data-field-error={name}>{err}</span>}
          </label>
        );
      }

      function BookingForm({ result }: { result?: FormResult }) {
        const cat = String(result?.values?.category ?? "studio-a");
        const msg = String(result?.values?.message ?? "");
        const msgErr = result?.errors?.message?.[0];
        return (
          <Form noValidate encType="multipart/form-data">
            <Field name="name" label="Name" result={result} />
            <Field name="email" label="Email" type="email" result={result} />
            <Field name="password" label="Password" type="password" result={result} />
            <label>Category
              <select id="category" name="category" value={cat}>
                <optgroup label="Rooms">
                  <option value="studio-a" selected={cat === "studio-a"}>Studio A</option>
                  <option value="studio-b" selected={cat === "studio-b"}>Studio B</option>
                </optgroup>
              </select>
            </label>
            <label>Message <textarea id="message" name="message" aria-invalid={msgErr ? "true" : undefined}>{msg}</textarea>{msgErr && <span data-field-error="message">{msgErr}</span>}</label>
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
        { keep: ["name", "email", "category", "message"] },
      );

      export default {
        visitor: null, pages: [
          {
            path: "/",
            meta: { title: "Bookings" },
            render: ({ result }) => (
              <main>
                <script dangerouslySetInnerHTML={{ __html: "window.__pageScriptRan = true;" }} />
                {result?.ok && <p id="flash">Thanks, booking saved!</p>}
                <EnhancedBookingForm result={result} />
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

  test("actionUrl builds ?_action= URLs and rejects unsupported csrf/body options on actions()", async () => {
    const formsMod = await import("../src/batteries/forms");
    expect(formsMod.actionUrl("create")).toBe("?_action=create");
    expect(formsMod.actionUrl("save", "/posts/?page=2#top")).toBe("/posts/?page=2&_action=save#top");
    expect(() => formsMod.actionUrl("__proto__")).toThrow(RangeError);
    expect(() => formsMod.formAction(() => {}, { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => formsMod.defineAction(() => ({}), { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => formsMod.actions({ a: () => {} }, { csrf: { secret: "x" } } as never)).toThrow(/csrf.*not supported/i);
    expect(() => formsMod.actions({ a: () => {} }, { maxBytes: 100 } as never)).toThrow(/does not accept "maxBytes"/i);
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

  test("enhanceForm inside a persistent layout unlocks cleanly after a Site.navigation soft redirect", async () => {
    if (skipIfNoChromium("enhanceForm soft redirect unlock")) return;
    let srv: Awaited<ReturnType<typeof start>> | undefined;
    let chrome: Awaited<ReturnType<typeof launchChrome>> | undefined;
    try {
      const repo = `${import.meta.dir}/..`.replaceAll("\\", "/");
      await write(
        "sidebar-form.tsx",
        `import { enhance } from "${repo}/src/index.tsx";
import { Form } from "${repo}/src/render/navigation.tsx";
function SidebarForm() {
  return (
    <Form id="layout-form" action="/save/">
      <input name="note" defaultValue="hi" />
      <button id="layout-submit" type="submit">Save</button>
    </Form>
  );
}
export default enhance(import.meta, SidebarForm, "${repo}/src/client/forms-client.ts");`,
      );
      await write(
        "site.tsx",
        `import { redirect, type Site } from "${repo}/src/index.tsx";
import { formAction } from "${repo}/src/batteries/forms.ts";
import SidebarForm from "./sidebar-form";
export default {
  navigation: true,
  layout: ({ children }) => <div><header><SidebarForm /></header><main>{children}</main></div>,
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <section><h1 id="home">Home</h1></section> },
    { path: "/done/", meta: { title: "Done" }, body: <section><h1 id="done">Done</h1></section> },
    {
      path: "/save/",
      meta: { title: "Save" },
      render: () => <section>Save</section>,
      action: formAction(() => redirect("/done/", 303)),
    },
  ],
} satisfies Site;`,
      );
      await publish(root, { json: true });
      srv = await start(root, 0);
      chrome = await launchChrome();
      const tab = await chrome.newTab();
      const ws = new WebSocket(tab.webSocketDebuggerUrl);
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = rej;
      });
      let seq = 1;
      const cdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = seq++;
          const onMsg = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data)) as {
              id?: number;
              result?: Record<string, unknown>;
              error?: unknown;
            };
            if (msg.id !== id) return;
            ws.removeEventListener("message", onMsg);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result ?? {});
          };
          ws.addEventListener("message", onMsg);
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T>(expression: string): Promise<T> =>
        (
          (await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
            result?: { value: T };
          }
        ).result!.value;
      await cdp("Page.enable");
      await cdp("Page.navigate", { url: `http://127.0.0.1:${srv.port}/` });
      for (let i = 0; i < 60; i++) {
        if (await evalJs<boolean>('Boolean(document.getElementById("layout-submit") && window.__bloodjetNav)')) break;
        await Bun.sleep(40);
      }
      await evalJs("window.__alive = 1; document.getElementById('layout-submit').click()");
      for (let i = 0; i < 60; i++) {
        if (await evalJs<boolean>('location.pathname === "/done/" && Boolean(document.getElementById("done"))')) break;
        await Bun.sleep(40);
      }
      for (let i = 0; i < 20; i++) {
        if (await evalJs<boolean>('!document.getElementById("layout-submit").disabled')) break;
        await Bun.sleep(25);
      }
      const state = await evalJs<{
        path: string;
        alive: number;
        disabled: boolean;
        submitting: string | undefined;
        busy: string | null;
      }>(`({
        path: location.pathname,
        alive: window.__alive,
        disabled: document.getElementById("layout-submit").disabled,
        submitting: document.getElementById("layout-form").dataset.bjPending,
        busy: document.getElementById("layout-form").getAttribute("aria-busy"),
      })`);
      ws.close();
      expect(state).toEqual({ path: "/done/", alive: 1, disabled: false, submitting: undefined, busy: null });
    } finally {
      await chrome?.close();
      srv?.stop(true);
    }
  }, 30_000);
});

test("fail() exposes dot-path errors and non-secret values cleanly via FormFailure", () => {
  const failure = fail({ "items.0.name": "Too short", "user.email": "Invalid" }, { values: { "items[0].name": "A" } });
  expect(failure.status).toBe(422);
  expect(failure.errors).toEqual({ "items.0.name": ["Too short"], "user.email": ["Invalid"] });
  expect(failure.values).toEqual({ "items[0].name": "A" });
});

test.skipIf(skipIfNoChromium("unread-answers"))(
  "answers that nobody reads keep no connection of the browser",
  async () => {
    const names = [
      "an action without JSON",
      "an action that leads elsewhere",
      "a form with an answer from elsewhere",
      "a form with an error from elsewhere",
      "a report without sendBeacon",
      "a live text whose page fails",
    ];
    const source = `${import.meta.dir}/../src`;
    await write(
      "page.ts",
      `import { callAction, enhanceForm } from ${JSON.stringify(`${source}/client/forms-client.ts`)};
      import { reportBrowser } from ${JSON.stringify(`${source}/batteries/vitals.client.ts`)};
      import { showText } from ${JSON.stringify(`${source}/batteries/realtime-text.client.ts`)};
      const send = (action) => new Promise((resolve) => {
        const form = document.createElement("form");
        form.method = "post";
        form.action = action;
        document.body.append(form);
        enhanceForm(form, { onRedirect() {}, onPending: (isPending) => isPending || resolve() });
        form.requestSubmit();
      });
      const report = async () => {
        navigator.sendBeacon = () => false;
        const stop = reportBrowser({ url: "/long", vitals: false });
        dispatchEvent(new ErrorEvent("error", { message: "broken" }));
        stop();
      };
      const live = document.createElement("p");
      window.asks = {
        "an action without JSON": () => callAction("/long", {}),
        "an action that leads elsewhere": () => callAction("/moved", {}),
        "a form with an answer from elsewhere": () => send("/long"),
        "a form with an error from elsewhere": () => send("/long?status=500"),
        "a report without sendBeacon": report,
        "a live text whose page fails": () => showText(live, { u: "", c: "", m: "text", l: "live" }).onResync(),
      };`,
    );
    const built = await Bun.build({ entrypoints: [`${root}/page.ts`], target: "browser" });
    const script = await built.outputs[0]!.text();
    const long = "x".repeat(5_000_000);
    const chrome = await launchChrome();
    // The connections are counted for each address, so each kind of answer gets a server of its own.
    const ask = async (name: string) => {
      let longAnswers = 0;
      let isPageBroken = false;
      const answerLong = (status = 200) => {
        longAnswers++;
        // Chromium reads an answer to its end by itself when it may keep it. A visitor's own answer it may not.
        return new Response(long, { status, headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } });
      };
      const html = { headers: { "Content-Type": "text/html" } };
      using server = Bun.serve({
        port: 0,
        routes: {
          "/": () => (isPageBroken ? answerLong(500) : new Response('<body><script src="/page.js"></script>', html)),
          "/page.js": new Response(script, { headers: { "Content-Type": "text/javascript" } }),
          "/long": (req) => answerLong(Number(new URL(req.url).searchParams.get("status") ?? 200)),
          "/moved": Response.redirect("/long", 303),
          "/short": new Response("through"),
        },
      });
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor("window.asks");
      isPageBroken = true;
      await page.run(`Promise.race([
        Promise.all(Array.from({ length: 6 }, asks[${JSON.stringify(name)}])),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ])`);
      for (let wait = 0; wait < 100 && longAnswers < 6; wait++) await Bun.sleep(20);
      return await page.run<string>(
        `fetch("/short", { signal: AbortSignal.timeout(4000) }).then((res) => res.text(), () => "blocked")`,
      );
    };
    try {
      const got: Record<string, string> = {};
      for (const name of names) got[name] = await ask(name);
      expect(got).toEqual(Object.fromEntries(names.map((name) => [name, "through"])));
    } finally {
      await chrome.close();
    }
  },
  60_000,
);

test("the form of the example site answers whatever is sent to it", async () => {
  await cp(`${import.meta.dir}/../example`, root, { recursive: true });
  using app = await createTestApp(root);
  const good = await app.submit("/hello/you/", { name: " Ada " });
  expect(good.status).toBe(303);
  expect(good.headers.get("location")).toBe("/hello/Ada/");

  const bad = await app.submit("/hello/you/", { name: ".." });
  expect(bad.status).toBe(422);
  expect(await bad.text()).toContain('<p role="alert">Enter a name, such as Ada.</p>');

  const json = await app.fetch("/hello/you/", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ name: "Ada" }),
  });
  expect(json.headers.get("location")).toBe("/hello/Ada/");
});
