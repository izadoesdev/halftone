import { h, type ComponentType } from "preact";
import { renderServer } from "../render/ssr";
import { compile } from "../build/build";
import { createCookieJar } from "../core/cookies";
import { Islands, type Mode } from "../core/internal";
import { resolve } from "../core/paths";
import { encodeProps } from "../core/props";
import { createFetch } from "./serve";

export { findVisitorLeaks, type VisitorCheck, type VisitorLeak } from "./visitor-leaks";

export type TestInit = RequestInit & { follow?: boolean };
export type FormInput = FormData | URLSearchParams | Record<string, string | Blob | readonly (string | Blob)[]>;
export type SessionInit = { cookies?: Record<string, string>; headers?: HeadersInit };
export type TestAppOptions = { build?: boolean; origin?: string };
type Entry = { name: string; value: string; path: string; secure: boolean };

const drop = (r: Response) => r.body?.cancel().catch(() => {});
const isLocal = (h: string) => /^(?:.*\.)?localhost$|^127\.0\.0\.1$|^\[::1\]$/.test(h);
const pathMatch = (p: string, cp: string) =>
  p === cp || (p.startsWith(cp) && (cp.endsWith("/") || p[cp.length] === "/"));
const toUrl = (p: string, origin: string) =>
  /^https?:\/\//i.test(p) ? new URL(p) : new URL(origin + (p.startsWith("/") ? p : "/" + p));

function toForm(d: FormInput) {
  if (d instanceof FormData || d instanceof URLSearchParams) return d;
  const rows = Object.entries(d),
    arr = (v: string | Blob | readonly (string | Blob)[]) => (Array.isArray(v) ? v : [v]);
  const out = rows.some(([, v]) => arr(v).some((x) => x instanceof Blob)) ? new FormData() : new URLSearchParams();
  for (const [k, v] of rows) for (const x of arr(v)) out.append(k, x);
  return out;
}

export class TestClient implements Disposable, AsyncDisposable {
  readonly cookies: Bun.CookieMap;
  #jar = new Map<string, Entry>();
  #h: Headers;
  #run: (req: Request) => Promise<Response>;

  constructor(
    run: (req: Request) => Promise<Response>,
    readonly origin: string,
    auth?: SessionInit,
  ) {
    this.#run = run;
    this.#h = new Headers(auth?.headers);
    this.cookies = createCookieJar(auth?.cookies);
    for (const [name, value] of this.cookies) this.#jar.set(name + "\0/", { name, value, path: "/", secure: false });
  }

  session = (auth?: SessionInit) => new TestClient(this.#run, this.origin, auth);
  close() {
    this.#jar.clear();
    for (const [k] of [...this.cookies]) this.cookies.delete(k);
  }
  [Symbol.dispose] = () => this.close();
  [Symbol.asyncDispose] = async () => this.close();

  async fetch(path: string, { follow, ...init }: TestInit = {}): Promise<Response> {
    let url = toUrl(path, this.origin),
      method = (init.method ?? "GET").toUpperCase();
    let body = follow && init.body instanceof ReadableStream ? await new Response(init.body).bytes() : init.body;
    const h = new Headers(this.#h);
    new Headers(init.headers).forEach((v, k) => h.set(k, v));
    const explicit = createCookieJar(h),
      updated = new Set<string>();
    h.delete("cookie");

    for (let hops = 0; ; hops++) {
      // As browsers do. They keep this part for themselves.
      url.hash = "";
      for (const [name, value] of this.cookies) {
        if (![...this.#jar.values()].some((e) => e.name === name && e.value === value))
          this.#jar.set(name + "\0/", { name, value, path: "/", secure: false });
      }
      for (const [k, e] of this.#jar) if (!this.cookies.has(e.name)) this.#jar.delete(k);

      const rh = new Headers(h),
        sec = url.protocol === "https:" || isLocal(url.hostname);
      if (!rh.has("host")) rh.set("host", url.host);
      const pairs: string[] = [],
        seen = new Set<string>();
      const addC = (k: string, v: string) => pairs.push(`${k}=${encodeURIComponent(v)}`);
      for (const [k, v] of explicit)
        if (!updated.has(k)) {
          addC(k, v);
          seen.add(k);
        }
      for (const e of [...this.#jar.values()]
        .filter((e) => pathMatch(url.pathname, e.path) && (!e.secure || sec))
        .sort((a, b) => b.path.length - a.path.length)) {
        if (!seen.has(e.name)) addC(e.name, e.value);
      }
      if (pairs.length) rh.set("cookie", pairs.join("; "));

      let res = await this.#run(
        new Request(url.href, {
          ...init,
          method,
          headers: rh,
          body: method !== "GET" && method !== "HEAD" ? body : undefined,
        }),
      );
      let nh: Headers | undefined;
      if (!res.headers.has("content-type") && res.body) {
        const c = res.clone();
        const ct = await Promise.race([
          c.blob().then(
            (b) => b.type,
            () => "",
          ),
          new Promise<string>((r) => setTimeout(() => r(""), 5)),
        ]);
        if (ct) (nh = new Headers(res.headers)).set("content-type", ct);
        else void drop(c);
      }
      if (method === "HEAD" && res.body) {
        await drop(res);
        res = new Response(null, { status: res.status, headers: nh ?? res.headers });
      } else if (nh) res = new Response(res.body, { status: res.status, headers: nh });

      for (const raw of res.headers.getSetCookie()) {
        const c = Bun.Cookie.parse(raw);
        if (!c.name) continue;
        const cp = c.path || url.pathname.slice(0, url.pathname.lastIndexOf("/")) || "/",
          key = `${c.name}\0${cp}`;
        updated.add(c.name);
        if (c.isExpired()) {
          this.#jar.delete(key);
          const rem = [...this.#jar.values()].find((e) => e.name === c.name);
          rem ? this.cookies.set(c.name, rem.value) : this.cookies.delete(c.name);
        } else {
          let value = c.value;
          try {
            value = decodeURIComponent(value);
          } catch {
            // Preserve raw cookie value when percent-encoding is malformed.
          }
          this.#jar.set(key, { name: c.name, value, path: cp, secure: c.secure });
          this.cookies.set(c.name, value);
        }
      }
      const loc = follow && [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") : null;
      const next = loc ? new URL(loc, url) : null;
      if (!next || next.origin !== this.origin) return res;
      if (hops >= 10) throw new Error(`Too many redirects at ${next.pathname}`);
      await drop(res);
      url = next;
      if (res.status < 307) {
        method = "GET";
        body = undefined;
        h.delete("content-type");
        h.delete("content-length");
      }
    }
  }

  #send(m: string, p: string, b?: unknown, i?: TestInit) {
    const h = new Headers(i?.headers);
    const json = Array.isArray(b) || (!!b && Object.getPrototypeOf(b) === Object.prototype);
    if (json && !h.has("content-type")) h.set("content-type", "application/json");
    if (!h.has("origin") && !h.has("sec-fetch-site")) {
      h.set("origin", this.origin);
      h.set("sec-fetch-site", "same-origin");
    }
    return this.fetch(p, { ...i, method: m, headers: h, body: json ? JSON.stringify(b) : (b as BodyInit | undefined) });
  }
  get = (p: string, i?: TestInit) => this.fetch(p, i);
  post = (p: string, b?: unknown, i?: TestInit) => this.#send("POST", p, b, i);
  put = (p: string, b?: unknown, i?: TestInit) => this.#send("PUT", p, b, i);
  patch = (p: string, b?: unknown, i?: TestInit) => this.#send("PATCH", p, b, i);
  delete = (p: string, i?: TestInit) => this.#send("DELETE", p, undefined, i);

  submit(path: string, data: FormInput, init?: TestInit) {
    const h = new Headers(init?.headers);
    if (!h.has("origin") && !h.has("sec-fetch-site")) {
      h.set("origin", this.origin);
      h.set("sec-fetch-site", "same-origin");
    }
    return this.fetch(path, { ...init, method: "POST", headers: h, body: toForm(data) });
  }

  async signIn(path: string, creds: FormInput, init?: TestInit): Promise<TestClient> {
    const s = this.session(),
      opts: TestInit = { follow: true, ...init };
    const res = new Headers(init?.headers).get("content-type")?.includes("json")
      ? await s.post(path, creds, opts)
      : await s.submit(path, creds, opts);
    if (res.status >= 400)
      throw new Error(`signIn(${path}) failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    await drop(res);
    return s;
  }
}

export async function createTestApp(root: string, options: TestAppOptions = {}) {
  const dir = resolve(root),
    origin = new URL(options.origin ?? "http://localhost").origin;
  const files = options.build === false ? undefined : await compile(dir);
  return new TestClient(await createFetch(dir, files), origin);
}

export async function renderIsland<P extends object>(Island: ComponentType<P>, props: P) {
  let path = "",
    mode: Mode = "load";
  const html = await renderServer(
    h(Islands.Provider, { value: (p, m) => ((path = p), (mode = m), [0, ["I0-0", 0], 0, ""]) }, h(Island, props)),
  );
  if (!path) throw new Error('Pass a "use client" or enhance() component');
  return { html, props: encodeProps(props, path).value as P, mode: mode as Mode, path };
}
