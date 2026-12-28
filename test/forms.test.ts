import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { publish } from "../src/build";
import { dev } from "../src/dev-server";
import { actions, defineAction, fail, formAction, isSecretField, parseForm, type StandardSchemaV1 } from "../src/forms";
import { callAction } from "../src/forms-client";
import {
  idempotencyKey,
  idempotent,
  memoryAtomicStore,
  sqliteAtomicStore,
  submissionId,
} from "../src/forms-idempotency";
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

describe("Atomic Stripe-grade idempotency via shared AtomicStore (multipart, isolation, 2-process SQLite & Redis, crash)", () => {
  const U = "http://x.test/checkout/";
  const H = { origin: "http://x.test", host: "x.test" };
  const post = (body: BodyInit, headers: HeadersInit = {}) =>
    new Request(U, { method: "POST", body, headers: { ...H, ...headers } });

  test("multipart file form submitted twice with different boundaries & _csrf succeeds once; changed file byte returns 422", async () => {
    let calls = 0;
    const act = idempotent(
      formAction(
        (d) => d,
        async () => {
          calls++;
          await Bun.sleep(25);
          return { order: calls };
        },
      ),
      { store: memoryAtomicStore() },
    );
    const mkFd = (k: string, content: string, csrf: string) => {
      const f = new FormData();
      f.set("_idempotency", k);
      f.set("_csrf", csrf);
      f.set("item", "shoe");
      f.set("photo", new File([content], "a.txt", { type: "text/plain" }));
      return f;
    };

    const [r1, r2] = (await Promise.all([
      act(post(mkFd("k-file", "same-bytes", "tok1")), mkCtx()),
      act(post(mkFd("k-file", "same-bytes", "tok2")), mkCtx()),
    ])) as any[];
    expect(calls).toBe(1);
    expect(r1).toEqual({ ok: true, data: { order: 1 } });
    expect(r2).toEqual({ ok: true, data: { order: 1 } });

    const mismatch = (await act(post(mkFd("k-file", "DIFFERENT", "tok3")), mkCtx())) as any;
    expect(mismatch.ok).toBe(false);
    expect(mismatch.status).toBe(422);
  });

  test("visitor scoping isolates Alice and Bob; Set-Cookie is never replayed; keys > 255 chars rejected with 400; 422/500 release claim", async () => {
    const store = memoryAtomicStore();
    const act = idempotent(
      formAction(
        (d) => (d.bad ? fail({ item: "Bad" }) : d),
        async (d, c) => {
          if (d.boom) throw new Error("boom");
          return new Response(`hello ${c.request.headers.get("cookie") ?? c.request.headers.get("authorization")}`, {
            headers: { "set-cookie": "session=SECRET" },
          });
        },
      ),
      { store },
    );

    const longKey = (await act(post(new URLSearchParams({ _idempotency: "k".repeat(256) })), mkCtx())) as any;
    expect(longKey.status).toBe(400);

    expect(((await act(post(new URLSearchParams({ _idempotency: "retry-k", bad: "1" })), mkCtx())) as any).status).toBe(
      422,
    );
    await expect(act(post(new URLSearchParams({ _idempotency: "retry-k", boom: "1" })), mkCtx())).rejects.toThrow(
      "boom",
    );

    const b = () => new URLSearchParams({ _idempotency: "shared-k" });
    const alice1 = (await act(post(b(), { cookie: "u=alice" }), mkCtx())) as Response;
    expect(alice1.headers.get("set-cookie")).toBe("session=SECRET");
    expect(await alice1.text()).toBe("hello u=alice");

    const alice2 = (await act(post(b(), { cookie: "u=alice" }), mkCtx())) as Response;
    expect(alice2.headers.get("set-cookie")).toBeNull();
    expect(await alice2.text()).toBe("hello u=alice");

    const bob = (await act(post(b(), { cookie: "u=bob" }), mkCtx())) as Response;
    expect(await bob.text()).toBe("hello u=bob");

    const authA = (await act(post(b(), { authorization: "Bearer A" }), mkCtx())) as Response;
    const authB = (await act(post(b(), { authorization: "Bearer B" }), mkCtx())) as Response;
    expect(await authA.text()).toBe("hello Bearer A");
    expect(await authB.text()).toBe("hello Bearer B");

    // Anonymous visitors (no cookie) from distinct client IPs never share replies or cookies
    let anonRuns = 0;
    const anonAct = idempotent(
      formAction(
        (d) => d,
        async () => {
          anonRuns++;
          return new Response(`receipt-${anonRuns}`, { headers: { "set-cookie": `guest=${anonRuns}` } });
        },
      ),
      { store: memoryAtomicStore() },
    );
    const anonA = (await anonAct(post(b()), {
      ...mkCtx(),
      client: { ip: "198.51.100.1", proto: "http", host: "example.com", origin: "http://example.com" },
    } as any)) as Response;
    const anonB = (await anonAct(post(b()), {
      ...mkCtx(),
      client: { ip: "203.0.113.2", proto: "http", host: "example.com", origin: "http://example.com" },
    } as any)) as Response;
    const anonAReplay = (await anonAct(post(b()), {
      ...mkCtx(),
      client: { ip: "198.51.100.1", proto: "http", host: "example.com", origin: "http://example.com" },
    } as any)) as Response;
    expect(anonRuns).toBe(2);
    expect(await anonA.text()).toBe("receipt-1");
    expect(await anonB.text()).toBe("receipt-2");
    expect(await anonAReplay.text()).toBe("receipt-1");
    expect(anonAReplay.headers.get("set-cookie")).toBeNull();

    // Unrelated analytics/consent/banner cookies changing between click and retry keep the SAME scope (1 run)
    let sessRuns = 0;
    let seenKey: string | undefined;
    const sessAct = idempotent(
      formAction(
        (d) => d,
        async (_d, c) => {
          sessRuns++;
          seenKey = idempotencyKey(c.request);
          return { run: sessRuns };
        },
      ),
      { store: memoryAtomicStore() },
    );
    const s1 = (await sessAct(
      post(new URLSearchParams({ _idempotency: "pay-1", item: "shoe" }), {
        cookie: "__bloodjet_session=tok-alice; _ga=GA1.1.111; cookie_consent=pending; promo_banner=v1",
      }),
      mkCtx(),
    )) as any;
    const s2 = (await sessAct(
      post(new URLSearchParams({ _idempotency: "pay-1", item: "shoe" }), {
        cookie: "promo_banner=v2; _ga=GA1.1.999; cookie_consent=accepted; _fbp=fb.1; __bloodjet_session=tok-alice",
      }),
      mkCtx(),
    )) as any;
    expect(sessRuns).toBe(1);
    expect(seenKey).toBe("pay-1");
    expect(s1).toEqual({ ok: true, data: { run: 1 } });
    expect(s2).toEqual({ ok: true, data: { run: 1 } });

    // Custom cookie name (e.g. u=alice) still ignores analytics/consent churn while isolating u=bob
    let customRuns = 0;
    const customAct = idempotent(
      formAction(
        (d) => d,
        async () => ({ run: ++customRuns }),
      ),
      { store: memoryAtomicStore() },
    );
    await customAct(
      post(new URLSearchParams({ _idempotency: "pay-2", item: "hat" }), {
        cookie: "u=alice; _ga=GA1.1.1; cookie_consent=no",
      }),
      mkCtx(),
    );
    const c2 = (await customAct(
      post(new URLSearchParams({ _idempotency: "pay-2", item: "hat" }), {
        cookie: "cookie_consent=yes; _ga=GA1.1.2; u=alice",
      }),
      mkCtx(),
    )) as any;
    const c3 = (await customAct(
      post(new URLSearchParams({ _idempotency: "pay-2", item: "hat" }), { cookie: "u=bob" }),
      mkCtx(),
    )) as any;
    expect(customRuns).toBe(2);
    expect(c2).toEqual({ ok: true, data: { run: 1 } });
    expect(c3).toEqual({ ok: true, data: { run: 2 } });

    // Explicit sessionCookie option pins scoping to a custom app cookie
    let pinRuns = 0;
    const pinAct = idempotent(
      formAction(
        (d) => d,
        async () => ({ run: ++pinRuns }),
      ),
      { store: memoryAtomicStore(), sessionCookie: "my_login" },
    );
    await pinAct(
      post(new URLSearchParams({ _idempotency: "pay-3" }), { cookie: "my_login=u1; totally_custom=a" }),
      mkCtx(),
    );
    await pinAct(
      post(new URLSearchParams({ _idempotency: "pay-3" }), { cookie: "my_login=u1; totally_custom=b" }),
      mkCtx(),
    );
    expect(pinRuns).toBe(1);

    // Slow action (> lockTtlMs) renews lease automatically on Memory and SQLite -> runs ONCE
    await write(".keep", "");
    for (const st of [memoryAtomicStore(), sqliteAtomicStore(`${root}/slow.sqlite`)]) {
      let slowRuns = 0;
      const slowAct = idempotent(
        formAction(
          (d) => d,
          async () => {
            slowRuns++;
            await Bun.sleep(650);
            return { slowRuns };
          },
        ),
        { store: st, lockTtlMs: 220, waitMs: 3000 },
      );
      const [sr1, sr2] = await Promise.all([
        slowAct(post(new URLSearchParams({ _idempotency: "slow-k", i: "1" })), mkCtx()),
        Bun.sleep(340).then(() => slowAct(post(new URLSearchParams({ _idempotency: "slow-k", i: "1" })), mkCtx())),
      ]);
      expect(slowRuns).toBe(1);
      expect(sr1 as any).toEqual({ ok: true, data: { slowRuns: 1 } });
      expect(sr2 as any).toEqual({ ok: true, data: { slowRuns: 1 } });
      st.close?.();
    }
  });

  test("two real OS processes sharing SQLite WAL execute handler ONCE and recover after SIGKILL crash", async () => {
    const dbPath = `${root}/idemp.sqlite`;
    const counterPath = `${root}/count.txt`;
    await write("count.txt", "0");
    await write(
      "worker.ts",
      `import { appendFileSync } from "node:fs";
      import { defineAction } from ${JSON.stringify(import.meta.dir + "/../src/forms")};
      import { idempotent, sqliteAtomicStore } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
      const [mode, dbPath, counterPath, key] = Bun.argv.slice(2);
      const store = sqliteAtomicStore(dbPath);
      const act = idempotent(
        defineAction((d) => d, async () => {
          appendFileSync(counterPath, "X");
          if (mode === "crash") { console.log("CLAIMED"); await Bun.sleep(5000); }
          await Bun.sleep(60);
          return { pid: process.pid };
        }),
        { store, lockTtlMs: 250, waitMs: mode === "fast409" ? 50 : 3000 },
      );
      const res = await act(new Request("http://x.test/order", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ item: "book" }),
      }));
      console.log(JSON.stringify({ status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() }));
      store.close?.();`,
    );

    const spawn = (mode: string, key: string) =>
      Bun.spawn([process.execPath, `${root}/worker.ts`, mode, dbPath, counterPath, key], {
        stdout: "pipe",
        stderr: "pipe",
      });
    const [p1, p2] = [spawn("ok", "sql-k1"), spawn("ok", "sql-k1")];
    const [o1, o2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
    expect(await p1.exited).toBe(0);
    expect(await p2.exited).toBe(0);
    const j1 = JSON.parse(o1.trim());
    const j2 = JSON.parse(o2.trim());
    expect(j1.status).toBe(200);
    expect(j2.status).toBe(200);
    expect(j1.body.data.pid).toBe(j2.body.data.pid);
    expect((await Bun.file(counterPath).text()).replace(/^0/, "")).toBe("X");

    const crashProc = spawn("crash", "sql-crash");
    for await (const chunk of crashProc.stdout) {
      if (new TextDecoder().decode(chunk).includes("CLAIMED")) break;
    }
    crashProc.kill("SIGKILL");
    await crashProc.exited;

    const p409 = spawn("fast409", "sql-crash");
    const out409 = JSON.parse((await new Response(p409.stdout).text()).trim());
    expect(out409.status).toBe(409);
    expect(out409.retryAfter).toBe("1");

    await Bun.sleep(280);
    const pRecover = spawn("ok", "sql-crash");
    const outRecover = JSON.parse((await new Response(pRecover.stdout).text()).trim());
    expect(outRecover.status).toBe(200);
  }, 25_000);

  test.skipIf(skipIfNoRedis("forms 2-process Redis idempotency"))(
    "two real OS processes sharing Redis execute handler ONCE and recover after SIGKILL crash",
    async () => {
      const port = 34000 + Math.floor(Math.random() * 5000);
      const redis = Bun.spawn(
        ["redis-server", "--port", String(port), "--save", "", "--appendonly", "no", "--loglevel", "warning"],
        {
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      const url = `redis://127.0.0.1:${port}`;
      try {
        for (let i = 0; i < 40; i++) {
          try {
            const c = new Bun.RedisClient(url, { enableOfflineQueue: false });
            await c.connect();
            c.close();
            break;
          } catch {
            await Bun.sleep(50);
          }
        }
        const counterPath = `${root}/rcount.txt`;
        await write("rcount.txt", "");
        await write(
          "rworker.ts",
          `import { appendFileSync } from "node:fs";
        import { defineAction } from ${JSON.stringify(import.meta.dir + "/../src/forms")};
        import { idempotent, redisAtomicStore } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
        const [mode, redisUrl, counterPath, key] = Bun.argv.slice(2);
        const store = redisAtomicStore(redisUrl, { prefix: "test:idemp:" });
        const act = idempotent(
          defineAction((d) => d, async () => {
            appendFileSync(counterPath, "X");
            if (mode === "crash") { console.log("CLAIMED"); await Bun.sleep(5000); }
            await Bun.sleep(60);
            return { pid: process.pid };
          }),
          { store, lockTtlMs: 300, waitMs: mode === "fast409" ? 50 : 3000 },
        );
        const res = await act(new Request("http://x.test/order", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": key },
          body: JSON.stringify({ item: "book" }),
        }));
        console.log(JSON.stringify({ status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() }));
        store.close?.();`,
        );

        const spawn = (mode: string, key: string) =>
          Bun.spawn([process.execPath, `${root}/rworker.ts`, mode, url, counterPath, key], {
            stdout: "pipe",
            stderr: "pipe",
          });
        const [p1, p2] = [spawn("ok", "red-k1"), spawn("ok", "red-k1")];
        const [o1, o2] = await Promise.all([new Response(p1.stdout).text(), new Response(p2.stdout).text()]);
        expect(await p1.exited).toBe(0);
        expect(await p2.exited).toBe(0);
        const j1 = JSON.parse(o1.trim());
        const j2 = JSON.parse(o2.trim());
        expect(j1.status).toBe(200);
        expect(j2.status).toBe(200);
        expect(j1.body.data.pid).toBe(j2.body.data.pid);
        expect(await Bun.file(counterPath).text()).toBe("X");

        const crashProc = spawn("crash", "red-crash");
        for await (const chunk of crashProc.stdout) {
          if (new TextDecoder().decode(chunk).includes("CLAIMED")) break;
        }
        crashProc.kill("SIGKILL");
        await crashProc.exited;

        const p409 = spawn("fast409", "red-crash");
        const out409 = JSON.parse((await new Response(p409.stdout).text()).trim());
        expect(out409.status).toBe(409);
        expect(out409.retryAfter).toBe("1");

        await Bun.sleep(340);
        const pRecover = spawn("ok", "red-crash");
        const outRecover = JSON.parse((await new Response(pRecover.stdout).text()).trim());
        expect(outRecover.status).toBe(200);

        // 200 simultaneous submits on real Redis execute the handler exactly once
        const { redisAtomicStore } = await import("../src/forms-idempotency");
        const rStore = redisAtomicStore(url, { prefix: "test:idemp200:" });
        let rRuns = 0;
        const rAct = idempotent(
          defineAction(
            (d) => d,
            async () => {
              rRuns++;
              await Bun.sleep(25);
              return { ran: rRuns };
            },
          ),
          { store: rStore },
        );
        const burst = await Promise.all(
          Array.from({ length: 200 }, () =>
            rAct(
              new Request("http://x.test/order", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Idempotency-Key": "burst-200" },
                body: JSON.stringify({ item: "shoe" }),
              }),
            ),
          ),
        );
        expect(rRuns).toBe(1);
        expect(burst.every((r) => r.status === 200)).toBe(true);

        // Slow action (> lockTtlMs) renews its Redis lease and executes ONCE
        let rSlowRuns = 0;
        const rSlowAct = idempotent(
          defineAction(
            (d) => d,
            async () => {
              rSlowRuns++;
              await Bun.sleep(650);
              return { rSlowRuns };
            },
          ),
          { store: rStore, lockTtlMs: 220, waitMs: 3000 },
        );
        const [rs1, rs2] = await Promise.all([
          rSlowAct(
            new Request("http://x.test/order", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Idempotency-Key": "slow-redis" },
              body: JSON.stringify({ item: "shoe" }),
            }),
          ),
          Bun.sleep(340).then(() =>
            rSlowAct(
              new Request("http://x.test/order", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Idempotency-Key": "slow-redis" },
                body: JSON.stringify({ item: "shoe" }),
              }),
            ),
          ),
        ]);
        expect(rSlowRuns).toBe(1);
        expect(rs1.status).toBe(200);
        expect(rs2.status).toBe(200);
        rStore.close?.();
      } finally {
        redis.kill("SIGTERM");
        await redis.exited;
      }
    },
    25_000,
  );
});

describe("Full-stack integration & lazy-loading", () => {
  test("importing bloodjet/forms never loads forms-idempotency or forms-client", () => {
    const check = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'await import("./src/forms.ts"); const k = Object.keys(require.cache).filter(x => x.includes("forms-idempotency") || x.includes("forms-client") || x.includes("sqlite")); if (k.length) throw new Error("Eagerly loaded: " + k.join(","));',
      ],
      { cwd: `${import.meta.dir}/..` },
    );
    expect(check.exitCode).toBe(0);
  });

  test("multi-action page, 422 status, PRG stripping _action, Bun.CSRF, middleware, revalidate, and typed island RPC", async () => {
    await write(
      "api/todos.ts",
      `import { defineAction, fail } from ${JSON.stringify(import.meta.dir + "/../src/forms")};
      import { idempotent } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
      export const POST = idempotent(defineAction(
        (d) => {
          const title = String(d.title ?? "").trim();
          if (title.length < 2) return fail({ title: "At least 2 characters" });
          return { title };
        },
        async (input, { context }) => ({ id: "t1", title: input.title, user: context?.locals.user ?? "anon" }),
      ));`,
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
      const rpcOk = await callAction(
        url("/api/todos"),
        { title: "Ship forms" },
        { headers: same, idempotencyKey: "k-rpc-1" },
      );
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

  test("submissionId() is forbidden in static build, cached(), revalidate, and Personal shell, works in live & <Personal>, and static baked keys are refused", async () => {
    const { cached } = await import("../src/batteries/cache");
    // 1. Inside cached() -> throws clearly
    await expect(cached("idem-bad", () => submissionId(), { ttl: 60 })).rejects.toThrow(/static or shared HTML/i);

    // 2. Static page calling submissionId() -> bloodjet build fails clearly
    const d1 = `${root}/site-static-idem`;
    await Bun.write(
      `${d1}/site.tsx`,
      `import { submissionId } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
      const F = () => <form method="post"><input type="hidden" name="_idempotency" value={submissionId()} /></form>;
      export default { pages: [{ path: "/", meta: { title: "Home" }, body: <F /> }] };`,
    );
    await expect(publish(d1)).rejects.toThrow(/static or shared HTML/i);

    // 3. Static page with hardcoded _idempotency value (bypassing submissionId) -> bloodjet build fails clearly
    const d2 = `${root}/site-hardcoded-idem`;
    await Bun.write(
      `${d2}/site.tsx`,
      `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <form method="post"><input type="hidden" name="_idempotency" value="baked-fixed-key" /></form> }] };`,
    );
    await expect(publish(d2)).rejects.toThrow(/fixed _idempotency key/i);

    // 4. Public shell around <Personal> calling submissionId() -> build fails clearly
    const d3 = `${root}/site-personal-shell`;
    await Bun.write(
      `${d3}/site.tsx`,
      `import { Personal } from ${JSON.stringify(import.meta.dir + "/../src/index")};
      import { submissionId } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
      const Shell = () => <div><input type="hidden" name="_idempotency" value={submissionId()} /><Personal>{() => <p>hi</p>}</Personal></div>;
      export default { pages: [{ path: "/", meta: { title: "Home" }, body: <Shell /> }] };`,
    );
    await expect(publish(d3)).rejects.toThrow(/static or shared HTML/i);

    // 5. Working site: <Personal> slot + /live/ mint unique keys per visitor; /shared/ (revalidate) fails; public/baked.html key is refused with 400
    const d4 = `${root}/site-good-idem`;

    await Bun.write(
      `${d4}/site.tsx`,
      `import { Personal } from ${JSON.stringify(import.meta.dir + "/../src/index")};
      import { formAction } from ${JSON.stringify(import.meta.dir + "/../src/forms")};
      import { idempotent, submissionId } from ${JSON.stringify(import.meta.dir + "/../src/forms-idempotency")};
      let n = 0;
      const act = idempotent(formAction((v: any) => v, async () => new Response("order " + ++n)));
      const F = () => <form method="post"><input type="hidden" name="_idempotency" value={submissionId()} /><input name="msg" /></form>;
      export default {
        origin: "https://a.example",
        pages: [
          { path: "/", meta: { title: "Home" }, body: <Personal>{() => <F />}</Personal> },
          { path: "/shared/", meta: { title: "Shared" }, revalidate: 60, body: null, render: () => <F />, action: act },
          { path: "/live/", meta: { title: "Live" }, body: null, render: () => <F />, action: act },
        ],
      };`,
    );
    await publish(d4);
    await Bun.write(
      `${d4}/dist/baked/index.html`,
      `<!doctype html><form method="post" action="/live/"><input type="hidden" name="_idempotency" value="from-public-static-html" /></form>`,
    );
    await using srv = await start(d4, 0);
    const getKey = async (p: string) =>
      (await (await fetch(new URL(p, srv.url))).text()).match(/name="_idempotency" value="([^"]+)"/)?.[1];

    // <Personal> slot gives two visitors distinct keys
    const pA = await getKey("/");
    const pB = await getKey("/");
    expect(pA).toBeTruthy();
    expect(pB).toBeTruthy();
    expect(pA).not.toBe(pB);

    // /shared/ (revalidate) refuses to render submissionId()
    expect((await fetch(new URL("/shared/", srv.url))).status).toBe(500);

    // /live/ gives distinct keys per visitor and per reload
    const lA = await getKey("/live/");
    const lB = await getKey("/live/");
    expect(lA).toBeTruthy();
    expect(lA).not.toBe(lB);

    // Key from public/baked.html is refused with 400
    const bakedRes = await fetch(new URL("/live/", srv.url), {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin", "X-Bloodjet-Form": "1", Accept: "application/json" },
      body: new URLSearchParams({ _idempotency: "from-public-static-html", msg: "shoe" }),
    });
    expect(bakedRes.status).toBe(400);
    expect(await bakedRes.text()).toContain("static HTML");
  });

  test.skipIf(skipIfNoChromium("forms enhanceForm Chromium E2E"))(
    "enhanceForm in Chromium preserves typed values, toggles aria-invalid, and focuses first invalid field on 422",
    async () => {
      const chrome = CHROMIUM_BIN!;
      const clientPath = `${import.meta.dir}/../src/forms-client.ts`;
      const formsPath = `${import.meta.dir}/../src/forms.ts`;
      const built = await Bun.build({ entrypoints: [clientPath], format: "esm", target: "browser" });
      const clientJs = await built.outputs[0]!.text();
      const act = (await import(formsPath)).defineAction(
        (d: any) =>
          String(d.email ?? "").includes("@")
            ? { email: String(d.email) }
            : (globalThis as any).__fail({ email: "Invalid email" }),
        async (d: any) => ({ ok: true, email: d.email }),
      );
      (globalThis as any).__fail = (await import(formsPath)).fail;
      const srv = Bun.serve({
        port: 0,
        async fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === "/client.js")
            return new Response(clientJs, { headers: { "Content-Type": "text/javascript" } });
          if (u.pathname === "/submit" && req.method === "POST") return act(req);
          return new Response(
            `<!doctype html><html><body>
              <form id="f" method="post" action="/submit" novalidate>
                <input id="email" name="email" value="" />
                <p id="err"></p>
                <button id="btn" type="submit">Send</button>
              </form>
              <script type="module">
                import { enhanceForm } from "/client.js";
                const f = document.getElementById("f");
                enhanceForm(f, {
                  onResult(r) {
                    document.getElementById("err").textContent = r.ok ? "OK" : (r.errors.email?.[0] ?? "");
                    queueMicrotask(() => {
                      document.body.dataset.done = JSON.stringify({
                        ok: r.ok,
                        val: document.getElementById("email").value,
                        ariaInvalid: document.getElementById("email").getAttribute("aria-invalid"),
                        active: document.activeElement?.id,
                        err: document.getElementById("err").textContent,
                      });
                    });
                  },
                });
                const inp = document.getElementById("email");
                inp.value = "not-an-email";
                document.getElementById("btn").focus();
                document.getElementById("btn").click();
              </script>
            </body></html>`,
            { headers: { "Content-Type": "text/html" } },
          );
        },
      });
      const userData = `${root}/chrome-profile`;
      try {
        const proc = Bun.spawn(
          [
            chrome,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            `--user-data-dir=${userData}`,
            "--virtual-time-budget=3000",
            "--dump-dom",
            srv.url.toString(),
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const dom = await new Response(proc.stdout).text();
        await proc.exited;
        const m = dom.match(/data-done="([^"]+)"/);
        expect(m).not.toBeNull();
        const state = JSON.parse(m![1]!.replaceAll("&quot;", '"'));
        expect(state).toEqual({
          ok: false,
          val: "not-an-email",
          ariaInvalid: "true",
          active: "email",
          err: "Invalid email",
        });
      } finally {
        srv.stop(true);
        delete (globalThis as any).__fail;
      }
    },
    25_000,
  );
});
