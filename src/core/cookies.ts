import type { RequestScope } from "./request-scope";

export type CookieMapLike = Pick<Bun.CookieMap, "get" | "set">;
export type CookieTarget = Request | CookieMapLike | { cookies: CookieMapLike; request?: Request };
export type CookieWriteOptions = {
  httpOnly?: boolean;
  sameSite?: "strict" | "lax" | "none";
  path?: string;
  secure?: boolean;
  maxAge?: number;
  expires?: Bun.CookieInit["expires"];
  domain?: string | null;
  partitioned?: boolean;
};

const STREAM_COOKIE_ERR = "Cannot access cookies after response streaming has started";
const wrappedMap = new WeakMap<RequestScope, Bun.CookieMap>();
const clearedMap = new WeakMap<CookieMapLike, Set<string>>();

/** What the server registers for this file. Bun finds a symbol by its name slowly, and each read of a cookie needs three. */
const SCOPE = Symbol.for("bloodjet.getRequestScope");
const SHARED_WORK = Symbol.for("bloodjet.refuseInSharedWork");
const IN_PART = Symbol.for("bloodjet.isInPart");
const REFUSE_IN_PART = Symbol.for("bloodjet.refuseCookieInPart");
const server = globalThis as {
  [SCOPE]?: () => RequestScope | undefined;
  [SHARED_WORK]?: (what: string) => void;
  [IN_PART]?: () => boolean;
  [REFUSE_IN_PART]?: () => void;
};

const activeScope = (): RequestScope | undefined => server[SCOPE]?.();
const refuseInSharedWork = () => server[SHARED_WORK]?.("cookies");

/** The Cookie header as it was sent. Everything on the server that needs it asks here. */
export const cookieText = (headers: Headers): string => headers.get("cookie") ?? "";

/** Where a live connection asks who somebody is after its request, which knew this, is over. */
const isLiveInInsecureDev = (): boolean =>
  Boolean(
    (globalThis as Record<symbol, { getStore(): { isInsecureDev: boolean } | undefined } | undefined>)[
      Symbol.for("bloodjet.authReads")
    ]?.getStore()?.isInsecureDev,
  );

/** What tells whether the browser has this site over http on the machine of its author. */
export type CookieOrigin = Pick<RequestScope, "dev" | "siteOrigin" | "originalRequest">;
export function isInsecureDevCookie(scope: CookieOrigin | undefined = activeScope()): boolean {
  if (!scope) return isLiveInInsecureDev();
  return Boolean(
    scope?.dev &&
      !scope.siteOrigin?.toLowerCase().startsWith("https://") &&
      scope.originalRequest.url.startsWith("http://"),
  );
}

function assertCookiesAccessible(scope: RequestScope, extraLocked?: () => boolean): void {
  const active = activeScope();
  refuseInSharedWork();
  // Its answer is always on the way. Reading is fine then, and the jar refuses the rest.
  if (server[IN_PART]?.()) return;
  if (scope.locked || active?.locked || extraLocked?.()) throw new Error(STREAM_COOKIE_ERR);
}

function touchActiveScope(): RequestScope | undefined {
  refuseInSharedWork();
  const scope = activeScope();
  if (scope) {
    assertCookiesAccessible(scope);
  }
  return scope;
}

/**
 * Set-Cookie lines that go out instead of those of the jar: for a deleted cookie, because `CookieMap.delete()` writes one
 * without Secure or HttpOnly, and for one from an earlier answer. With an empty one nothing goes out.
 */
const readyLines = new WeakMap<Bun.CookieMap, Map<string, string>>();
const readyLinesOf = (jar: Bun.CookieMap) => readyLines.getOrInsertComputed(jar, () => new Map<string, string>());

/** The lines of a jar that don't go out, because an answer sets the same cookie itself. */
const replacedLines = new WeakMap<Bun.CookieMap, Map<string, string>>();

/** When each cookie of a jar was written last. Two writes can look the same, so their text doesn't tell which was later. */
const writtenAt = new WeakMap<Bun.CookieMap, Map<string, number>>();
let writes = 0;
export const cookieWritesSoFar = (): number => writes;
const noteWrite = (jar: Bun.CookieMap, name: string) =>
  writtenAt.getOrInsertComputed(jar, () => new Map<string, number>()).set(name, ++writes);

/** A `Bun.Cookie` reports false for a flag nobody chose, so only plain options can turn a default off. */
function chosenCookieOptions(init: Bun.CookieInit | Bun.Cookie): CookieWriteOptions {
  if (!(init instanceof Bun.Cookie)) return init;
  return {
    httpOnly: init.httpOnly || undefined,
    secure: init.secure || undefined,
    sameSite: init.sameSite,
    path: init.path,
    domain: init.domain,
    maxAge: init.maxAge,
    expires: init.expires,
    partitioned: init.partitioned,
  };
}

/** What browsers keep of one cookie, name and value together. A larger one they leave out without a word. */
const MAX_COOKIE_BYTES = 4096;

function assertBrowserKeeps(name: string, value: string): void {
  // The value as it is sent, with its special characters encoded.
  const [pair = ""] = new Bun.Cookie(name, value).toString().split(";", 1);
  const bytes = Buffer.byteLength(pair) - 1;
  if (bytes <= MAX_COOKIE_BYTES) return;
  throw new Error(
    `Cookie "${name}" has ${bytes} bytes. Browsers ignore cookies above ${MAX_COOKIE_BYTES} bytes and keep the old one. Keep the data on the server, for example with createSession(), and only its id in the cookie.`,
  );
}

/** The writing methods of a jar. They accept what `Bun.CookieMap` accepts and start from Bloodjet's defaults. */
const jarWriters = {
  set(raw: Bun.CookieMap, ...args: unknown[]): void {
    const [first, value, options] = args;
    const isInit = typeof first === "object" && first !== null;
    if (!isInit && args.length < 2) throw new TypeError("cookies.set() needs a name and a value");
    const init = (isInit ? first : { ...(options as Bun.CookieInit), name: String(first), value: String(value) }) as
      | Bun.CookieInit
      | Bun.Cookie;
    const { name = "", value: text = "" } = init;
    assertBrowserKeeps(name, text);
    raw.set({ ...resolveCookieOptions(name, chosenCookieOptions(init)), value: text });
    readyLines.get(raw)?.delete(name);
    noteWrite(raw, name);
  },
  delete(raw: Bun.CookieMap, first: string | Bun.CookieStoreDeleteOptions, options?: CookieWriteOptions): void {
    const init: CookieWriteOptions = typeof first === "object" ? first : { ...options };
    const name = typeof first === "object" ? first.name : String(first);
    const expired = new Bun.Cookie({
      ...resolveCookieOptions(name, { ...init, maxAge: 0, expires: new Date(0) }),
      name,
      value: "",
    });
    raw.delete(name);
    readyLinesOf(raw).set(name, expired.toString());
    noteWrite(raw, name);
  },
  toSetCookieHeaders(raw: Bun.CookieMap): string[] {
    const headers = raw.toSetCookieHeaders();
    const ready = readyLines.get(raw);
    if (!ready?.size) return headers;
    return headers.map((header) => ready.get(cookieNameOf(header)) ?? header).filter(Boolean);
  },
};

/** Runs `beforeAccess` on every property read and method call, so a jar captured earlier can't skip the check. */
function guardCookieJar(raw: Bun.CookieMap, beforeAccess: () => void = refuseInSharedWork): Bun.CookieMap {
  const jar: Bun.CookieMap = new Proxy(raw, {
    get(target, prop) {
      beforeAccess();
      if (prop === "forEach")
        return (each: (value: string, name: string, jar: Bun.CookieMap) => void) => {
          for (const [name, value] of target) each(value, name, jar);
        };
      const writer = Object.hasOwn(jarWriters, prop) ? jarWriters[prop as keyof typeof jarWriters] : undefined;
      if (writer) {
        return (...args: unknown[]) => {
          beforeAccess();
          if (prop !== "toSetCookieHeaders") server[REFUSE_IN_PART]?.();
          return Reflect.apply(writer, jarWriters, [target, ...args]);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function"
        ? (...args: unknown[]) => {
            beforeAccess();
            return Reflect.apply(value, target, args);
          }
        : value;
    },
  });
  return jar;
}

export function wrapScopedCookies(raw: Bun.CookieMap, scope: RequestScope, extraLocked?: () => boolean): Bun.CookieMap {
  const proxy = guardCookieJar(raw, () => {
    assertCookiesAccessible(scope, extraLocked);
  });
  if (!extraLocked) wrappedMap.set(scope, proxy);
  return proxy;
}

const rawCookiesOf = (scope: RequestScope): Bun.CookieMap =>
  (scope.rawCookies ??= new Bun.CookieMap(cookieText(scope.request.headers)));

export function accessScopedCookies(scope: RequestScope, extraLocked?: () => boolean): Bun.CookieMap {
  assertCookiesAccessible(scope, extraLocked);
  const raw = rawCookiesOf(scope);
  if (extraLocked) return wrapScopedCookies(raw, scope, extraLocked);
  return wrappedMap.get(scope) ?? wrapScopedCookies(raw, scope);
}

export function createCookieJar(init?: Request | Headers | string | Record<string, string>): Bun.CookieMap {
  refuseInSharedWork();
  if (init instanceof Request) {
    const scope = activeScope();
    if (scope && (scope.request === init || scope.originalRequest === init)) return accessScopedCookies(scope);
    return guardCookieJar(new Bun.CookieMap(cookieText(init.headers)));
  }
  if (init instanceof Headers) return guardCookieJar(new Bun.CookieMap(cookieText(init)));
  return guardCookieJar(init !== undefined ? new Bun.CookieMap(init) : new Bun.CookieMap());
}

export function createReadOnlyCookieJar(req: Request): Bun.CookieMap {
  const guarded = createCookieJar(req.headers);
  return new Proxy(guarded, {
    get(target, prop) {
      if (prop === "set" || prop === "delete") {
        return () => {
          throw new Error("Cannot mutate cookies on a read-only background jar");
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Each as the browser wrote it: `name=value`. */
const splitCookies = (cookies: string): string[] =>
  cookies
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean);

const isRemoval = (cookie: Bun.Cookie): boolean => !cookie.value || cookie.isExpired();

/** A browser keeps one cookie for each name, path and domain. It ignores a dot before the domain. */
const placeOf = ({ name, path, domain }: Bun.Cookie): string =>
  JSON.stringify([name, path, domain?.replace(/^\./, "")]);

/** What an answer leaves in each place it names, and the lines that Bun can't read. A browser may read more. */
export function answeredCookies(setCookies: readonly string[], pathname = "/") {
  // The last line counts for the same name, path and domain, as in a browser.
  const places = new Map<string, Bun.Cookie>();
  const unread: string[] = [];
  for (const line of setCookies) {
    try {
      const cookie = Bun.Cookie.parse(line);
      // Bun says "/" for a line without a path. For a browser that is the folder of the address.
      if (!/;\s*path\s*=\s*\//i.test(line)) cookie.path = pathname.slice(0, pathname.lastIndexOf("/")) || "/";
      places.set(placeOf(cookie), cookie);
    } catch {
      unread.push(line);
    }
  }
  return { places, unread };
}

/** Bloodjet's own. They say nothing about who the visitor is. */
const isOwnCookie = (name: string): boolean => /^(?:__Host-)?bj_(?:form|sent|visitor|visitor_key|flash_.+)$/.test(name);

/**
 * What a proxy in front of the site sets for its own use, for everybody. Exact names only, each from its maker's docs:
 * a sign-in at the proxy, such as `CF_Authorization` of Cloudflare Access, does say who the visitor is.
 */
const PROXY_COOKIES = new Set([
  // Bot score, rate limits and passed challenges:
  // https://developers.cloudflare.com/fundamentals/reference/policies-compliances/cloudflare-cookies/
  "__cf_bm",
  "_cfuvid",
  "cf_clearance",
  // Which server answers:
  // https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html
  "AWSALB",
  "AWSALBCORS",
  // Which group of servers answers:
  // https://docs.aws.amazon.com/elasticloadbalancing/latest/application/rule-action-types.html
  "AWSALBTG",
  "AWSALBTGCORS",
]);

/**
 * What scripts for statistics and ads keep in the browser for themselves. They write it again on every page view, and no
 * server needs it to make a page. Each name is from its maker's docs. Not here: a cookie for consent, a language or a test
 * with several versions of a page, one that holds who signed in, and one the docs tell a server to read.
 */
const MEASURING_COOKIES = [
  // https://support.google.com/analytics/answer/11397207 and https://business.safety.google/adscookies/
  /^_ga(?:_[A-Z0-9]+)?$/,
  /^_gid$/,
  /^_gat(?:_\w+)?$/,
  /^_gac_[\w-]+$/,
  /^_gcl_(?:ag|au|aw|dc|gb|gf|gs|ha)$/,
  /^__(?:eoi|gads|gpi)$/,
  // https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/fbp-and-fbc
  /^_fb[cp]$/,
  // https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-cookies
  /^_cl(?:ck|sk)$/,
  // https://matomo.org/faq/general/faq_146/ and `getCookieName` in its tracker: the name, the site and a hash.
  /^_pk_(?:hsr|id|ref|ses)\.\w+\.[0-9a-f]{4}$/,
  // https://knowledge.hubspot.com/privacy-and-consent/what-cookies-does-hubspot-set-in-a-visitor-s-browser
  /^__hs(?:sc|src|tc)$/,
  // https://docs.contentsquare.com/en/web/cookies/
  /^_cs_(?:id|s)$/,
];

/** Whether a cookie says nothing about who the visitor is, although it isn't Bloodjet's own. */
const isHarmlessCookie = (name: string): boolean =>
  PROXY_COOKIES.has(name) || MEASURING_COOKIES.some((pattern) => pattern.test(name));

/** One without "=" has no name, as a browser sends it. */
export const cookieNameOf = (pair: string): string => pair.slice(0, Math.max(0, pair.indexOf("="))).trim();

/** The cookies with a value that may say who the visitor is, as `name=value`, and the names of those that never do. */
export function sortCookies(cookies: string): { ofVisitor: string[]; harmless: string[] } {
  const ofVisitor: string[] = [];
  const harmless: string[] = [];
  for (const pair of splitCookies(cookies)) {
    const name = cookieNameOf(pair);
    if (isHarmlessCookie(name)) harmless.push(name);
    else if (/=./.test(pair) && !isOwnCookie(name)) ofVisitor.push(pair);
  }
  return { ofVisitor, harmless };
}

export const hasCookieHeader = (req: Request): boolean => req.headers.has("cookie");
export const cookieHeaderContains = (req: Request, needle: string): boolean =>
  Boolean(req.headers.get("cookie")?.includes(needle));

function isCookieCleared(cookies: CookieMapLike, name: string): boolean {
  if (clearedMap.get(cookies)?.has(name)) return true;
  if ("toSetCookieHeaders" in cookies && typeof (cookies as Bun.CookieMap).toSetCookieHeaders === "function") {
    return (cookies as Bun.CookieMap).toSetCookieHeaders().some((h) => h.startsWith(`${name}=;`));
  }
  return false;
}

/** Without a scope, reading a cookie doesn't make the answer private. */
export const readFromRequest = (req: Request, name: string, scope?: RequestScope): string | null => {
  if (scope && (scope.request === req || scope.originalRequest === req)) return accessScopedCookies(scope).get(name);
  return readCookieIn(req.headers.get("cookie"), name);
};

export const readCookieIn = (cookies: string | null, name: string): string | null =>
  cookies ? new Bun.CookieMap(cookies).get(name) : null;

export function readCookie(target: CookieTarget, name: string, fallbackReq?: Request): string | null {
  const scope = touchActiveScope();
  let raw: string | null;
  if (target instanceof Request) {
    raw = readFromRequest(target, name, scope);
  } else {
    const cookies = "cookies" in target ? target.cookies : target;
    raw = cookies.get(name);
    if (!raw && !isCookieCleared(cookies, name)) {
      const req = ("cookies" in target ? target.request : undefined) ?? fallbackReq;
      if (req) raw = readFromRequest(req, name, scope);
    }
  }
  return raw || null;
}

export function resolveCookieOptions(name: string, opts: CookieWriteOptions = {}): Bun.CookieInit {
  // A browser refuses a cookie whose name begins like this if the rest doesn't fit, whatever the case of the letters.
  const [prefix = ""] = /^__(?:host-http|host|secure|http)-/i.exec(name) ?? [];
  const host = /host/i.test(prefix);
  const sameSite = opts.sameSite ?? "lax";
  const forceSecure = prefix !== "" || sameSite === "none" || Boolean(opts.partitioned);
  const secure = opts.secure ?? (forceSecure ? true : !isInsecureDevCookie());
  const path = opts.path ?? "/";
  if (host && (!secure || path !== "/" || opts.domain)) {
    throw new Error(`Cookie "${name}" uses the prefix ${prefix} and requires secure: true, path: "/", and no domain.`);
  }
  if (forceSecure && !secure) throw new Error(`Cookie "${name}" requires secure: true`);
  if (/http/i.test(prefix) && opts.httpOnly === false) throw new Error(`Cookie "${name}" requires httpOnly: true`);
  return {
    name,
    value: "",
    httpOnly: opts.httpOnly !== false,
    sameSite,
    path,
    secure,
    ...(opts.partitioned ? { partitioned: true } : {}),
    ...(opts.maxAge !== undefined ? { maxAge: opts.maxAge } : {}),
    ...(opts.expires !== undefined ? { expires: opts.expires } : {}),
    ...(opts.domain ? { domain: opts.domain } : {}),
  };
}

export function setCookie(cookies: CookieMapLike, name: string, value: string, opts?: CookieWriteOptions): void {
  touchActiveScope();
  clearedMap.get(cookies)?.delete(name);
  cookies.set({ ...resolveCookieOptions(name, opts), value });
}

export function clearCookie(cookies: CookieMapLike, name: string, opts?: CookieWriteOptions): void {
  touchActiveScope();
  let set = clearedMap.get(cookies);
  if (!set) clearedMap.set(cookies, (set = new Set()));
  set.add(name);
  cookies.set({ ...resolveCookieOptions(name, { ...opts, maxAge: 0, expires: new Date(0) }), value: "" });
}

/**
 * A dev server over plain HTTP writes its cookies without the prefix `__Host-`. One with it, from another server on
 * localhost, is read first, so it has to go whenever ours is written or removed.
 */
export function clearHostCookie(target: { cookies: CookieMapLike } | CookieMapLike, hostName: string): void {
  if (readCookie(target, hostName)) clearCookie("cookies" in target ? target.cookies : target, hostName);
}

/** Says which form action just ran, for one page view. It never decides who is signed in. */
export const FORM_FLASH_COOKIE = "bj_form";

/** Whether a browser at this address sends a cookie with this path. */
const coversPath = (path: string, pathname: string): boolean =>
  pathname === path || pathname.startsWith(path.endsWith("/") ? path : path + "/");

/**
 * So many jars one answer can leave behind: two cookies of one name, and one line that replaces either or comes before or
 * after both. The site is asked about each, and a visitor can send a name as often as they like, so more are never made.
 */
const MOST_JARS = 4;
/** One cookie that an answer sets, or removes when there is no pair. */
type CookieChange = { name: string; pair?: string };

/** What a jar can be after one change, where nobody but the browser knows which of two with one name it is about. */
function withChange(pairs: string[], { name, pair }: CookieChange, isSure: boolean): string[][] | undefined {
  const added = pair === undefined ? [] : [pair];
  const places = pairs.flatMap((other, at) => (cookieNameOf(other) === name ? [at] : []));
  if (!places.length) return [[...pairs, ...added]];
  if (places.length + 2 > MOST_JARS) return undefined;
  const replaced = places.map((at) => pairs.toSpliced(at, 1, ...added));
  return isSure ? replaced : [...replaced, [...added, ...pairs], [...pairs, ...added]];
}

/** Each of them once. Those that differ only in cookies which say nothing of the visitor are the same. */
const differentJars = (jars: string[][]): string[][] => [
  ...new Map(jars.map((pairs) => [sortCookies(pairs.join("; ")).ofVisitor.join("; "), pairs])).values(),
];

/**
 * The cookies a browser that sent `arrived` may send to the same address once it has an answer with these lines. There is
 * more than one way where only the browser knows, such as with two cookies of one name, and undefined stands for too many.
 * Bun reads the lines, but has nothing that applies them as a browser does. Only for who the visitor is: Bloodjet's own
 * cookies may be missing.
 */
export function cookiesAfter(
  arrived: string,
  setCookies: readonly string[],
  hosts: readonly string[],
  pathname: string,
): string[] | undefined {
  const lines = setCookies.filter((line) => !isOwnCookie(cookieNameOf(line)) && !isHarmlessCookie(cookieNameOf(line)));
  // As after most forms.
  if (!lines.length) return [arrived];
  const { places, unread } = answeredCookies(lines, pathname);
  const before = splitCookies(arrived);
  const arrivedNames = new Set<string>();
  /** Names with more than one place by now, so that nobody knows which one the next line is about. */
  const unsure = new Set<string>();
  for (const name of before.map(cookieNameOf)) (arrivedNames.has(name) ? unsure : arrivedNames).add(name);

  const after = (start: string[][] | undefined, changes: CookieChange[]): string[][] | undefined => {
    let jars = start;
    for (const change of changes) {
      const ways = jars?.map((pairs) => withChange(pairs, change, !unsure.has(change.name)));
      if (!ways || ways.includes(undefined)) return undefined;
      jars = differentJars(ways.flatMap((way) => way!));
      if (jars.length > MOST_JARS) return undefined;
      if (change.pair) unsure.add(change.name);
    }
    return jars;
  };
  const isOfSite = ({ domain }: Bun.Cookie) => {
    const name = domain?.replace(/^\./, "").toLowerCase();
    return !name || hosts.some((host) => host === name || host.endsWith(`.${name}`));
  };
  const changeOf = (cookie: Bun.Cookie): CookieChange =>
    cookie.isExpired() ? { name: cookie.name } : { name: cookie.name, pair: `${cookie.name}=${cookie.value}` };
  // One that this address doesn't get says nothing here. A name can be removed for one path or domain, and get a new value
  // for another in the same answer.
  const forHere = [...places.values()].filter((cookie) => coversPath(cookie.path, pathname));
  const inOrder = [...forHere.filter((it) => it.isExpired()), ...forHere.filter((it) => !it.isExpired())];
  const taken = after([before], inOrder.filter(isOfSite).map(changeOf));
  // A browser refuses those for another site. Behind a proxy that can also be the site's own name, and then it takes them.
  const withForeign = after(taken, inOrder.filter((cookie) => !isOfSite(cookie)).map(changeOf));
  // It can also read a line that Bun doesn't. Without a name a cookie is nobody's login.
  const withUnread = after(
    taken,
    unread.flatMap((line) => {
      const [, ...rest] = line.split(";")[0]!.split("=");
      const name = cookieNameOf(line);
      const value = rest.join("=").trim();
      return rest.length ? [{ name, pair: value ? `${name}=${value}` : undefined }] : [];
    }),
  );
  if (!taken || !withForeign || !withUnread) return undefined;
  const all = differentJars([...taken, ...withForeign, ...withUnread]);
  return all.length > MOST_JARS ? undefined : all.map((pairs) => pairs.join("; "));
}

/** What goes out of the jar, or only what was written to it later than `since`. */
export function takeSetCookieHeaders({ rawCookies: jar }: RequestScope, since = 0): string[] {
  if (!jar) return [];
  const lines = jarWriters.toSetCookieHeaders(jar);
  return since ? lines.filter((line) => (writtenAt.get(jar)?.get(cookieNameOf(line)) ?? 0) > since) : lines;
}

/**
 * What an answer sets itself replaces what the jar got before, as from a middleware that renewed the old session. The
 * cookies of the jar go out last, so the browser would keep that one. What the jar got later than `since` stays.
 */
export function putBeforeJar(scope: RequestScope, ownCookies: readonly string[], since = writes): void {
  if (!scope.rawCookies || !ownCookies.length) return;
  const pathname = URL.parse(scope.originalRequest.url, "http://localhost")?.pathname;
  const { places } = answeredCookies(ownCookies, pathname);
  const later = new Set(takeSetCookieHeaders(scope, since).map(cookieNameOf));
  const ready = readyLinesOf(scope.rawCookies);
  for (const line of takeSetCookieHeaders(scope)) {
    const cookie = Bun.Cookie.parse(line);
    if (later.has(cookie.name) || !places.has(placeOf(cookie))) continue;
    ready.set(cookie.name, "");
    replacedLines.getOrInsertComputed(scope.rawCookies, () => new Map<string, string>()).set(cookie.name, line);
  }
}

/** Whoever makes another answer throws away what the first one set, and then the cookie that it replaced counts again. */
export function restoreReplaced(
  { rawCookies: jar, originalRequest }: RequestScope,
  ownCookies: readonly string[],
): void {
  const replaced = jar && replacedLines.get(jar);
  if (!replaced) return;
  const { places } = answeredCookies(ownCookies, URL.parse(originalRequest.url, "http://localhost")?.pathname);
  const ready = readyLinesOf(jar);
  for (const [name, line] of replaced)
    if (ready.get(name) === "" && !places.has(placeOf(Bun.Cookie.parse(line)))) ready.set(name, line);
}

/**
 * Gives this answer the cookies that an earlier one took from its jar. They replace what this request got before, and
 * whoever reads the jar after this finds them.
 */
export function repeatCookies(scope: RequestScope, setCookies: readonly string[]): void {
  const jar = rawCookiesOf(scope);
  const ready = readyLinesOf(jar);
  for (const line of setCookies) {
    const cookie = Bun.Cookie.parse(line);
    if (isRemoval(cookie)) jar.delete(cookie.name);
    // A parsed cookie still has its value as it was sent, and a jar has it decoded.
    else jar.set(cookie.name, new Bun.CookieMap(`${cookie.name}=${cookie.value}`).get(cookie.name) ?? "");
    ready.set(cookie.name, line);
  }
}
export const takeJarSetCookieHeaders = (jar: Bun.CookieMap): string[] => jar.toSetCookieHeaders();
export const appendSetCookies = (headers: Headers, cookies: readonly string[]): void => {
  for (const c of cookies) headers.append("Set-Cookie", c);
};
export const copySetCookies = (from: Headers, to: Headers): void => {
  for (const c of from.getSetCookie()) to.append("Set-Cookie", c);
};
