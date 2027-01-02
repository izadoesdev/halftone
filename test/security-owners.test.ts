import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { API } from "typescript/async";
import { SyntaxKind, type Node, type SourceFile } from "typescript/ast";
import { isCacheHeaderName } from "../src/core/http-utils";
import { scanFiles } from "./_platform";

const REPO = path.resolve(import.meta.dir, "..");
const SRC = path.join(REPO, "src");

/**
 * Named owner table: each security-sensitive step in Bloodjet has a narrow set of owner files.
 * Any file outside the named owner performing the step fails this AST-enforced test.
 */
export const SECURITY_OWNERS = {
  readCookieHeader: ["src/core/cookies.ts"],
  writeCookies: [
    "src/core/cookies.ts",
    // Browser-side HTTP test client simulating a browser jar (not a server response writer).
    "src/server/test-helpers.ts",
  ],
  decodeRequestPath: ["src/routing/admit.ts"],
  // Non-request-path decodeURIComponent callers (build-time paths, URL/header helpers, client hash, test client).
  decodeNonRequestAllowlist: [
    "src/routing/route-match.ts",
    "src/core/redirect.ts",
    "src/build/build.tsx",
    "src/styles/process.ts",
    "src/render/document-assets.ts",
    "src/seo/head.ts",
    "src/seo/structured-data.ts",
    "src/content/content-files.ts",
    "src/content/links.ts",
    "src/check/shared.ts",
    "src/site/env.ts",
    "src/batteries/uploads-input.ts",
    "src/client/navigation.client.ts",
    "src/server/test-helpers.ts",
  ],
  markPublicResponse: [
    "src/core/http-utils.ts",
    "src/server/finish.ts",
    "src/server/static-store.ts",
    "src/server/dev-snapshot.ts",
    "src/server/shared-page.ts",
    "src/images/route.ts",
    "src/render/og.ts",
    "src/dev/server.ts",
  ],
  setCacheHeaders: [
    // Single exit finalizer for every response leaving the server.
    "src/server/finish.ts",
    // Shared NO_STORE header constant for standalone helpers called outside finish().
    "src/core/http-utils.ts",
    // Pre-baked static asset headers (Cache-Control, ETag, Last-Modified).
    "src/http/delivery.ts",
    // Age header on pre-baked 1-second public cache snapshots.
    "src/server/shared-page.ts",
    // Public CDN cache policy headers for shared revalidate pages.
    "src/batteries/cache.ts",
    // Public optimized image Cache-Control and ETag.
    "src/images/route.ts",
    // Public immutable OG image Cache-Control (and dev no-store for direct createOgRoute calls).
    "src/render/og.ts",
    // Standalone download() per-object Cache-Control and ETag.
    "src/batteries/uploads.ts",
    // Standalone SSE stream requires no-transform to stop proxy buffering.
    "src/batteries/realtime-sse.ts",
    // Standalone redirect() default no-store header.
    "src/index.tsx",
  ],
  readSocketPeerIp: ["src/server/pipeline.ts"],
  readForwardedFor: ["src/routing/proxy.ts"],
  resolveClientIp: ["src/routing/proxy.ts"],
  compileTrustProxy: ["src/routing/proxy.ts", "src/routing/rules.ts", "src/site/validate.ts"],
  internalPeerHeader: ["src/server/pipeline.ts", "src/server/serve.ts", "src/blood/start.ts"],
  readSecFetchSite: ["src/routing/origin.ts"],
  readOriginHeader: ["src/routing/origin.ts", "src/dev/server.ts", "src/dev/mcp.ts"],
  setCspHeader: [
    "src/server/finish.ts",
    // Standalone non-HTML sandbox CSP headers for static SVG, remote image proxy, and attachment uploads.
    "src/http/delivery.ts",
    "src/images/route.ts",
    "src/batteries/uploads.ts",
  ],
  generateNonce: ["src/server/csp.ts", "src/server/finish.ts"],
  cspHelperImporters: ["src/server/finish.ts"],
  // Request-triggered background timers must run via scheduleDetached/intervalDetached in src/core/request-scope.ts.
  // Allowlist only process lifecycle / non-request transport timeouts.
  detachedTimerOwner: ["src/core/request-scope.ts"],
  nonRequestTimerAllowlist: [
    "src/server/shutdown.ts",
    "src/server/workers.ts",
    "src/server/test-helpers.ts",
    "src/batteries/cache-redis.ts",
  ],
  terminalOutput: [
    "src/core/terminal.ts",
    // Sends what pages log to stderr while it runs them, and asks if stdout is a terminal.
    "src/check/check.ts",
    // Browser bundles hold this one, and core/terminal.ts is for the server. No visitor can put a control code into what it prints.
    "src/batteries/i18n.ts",
  ],
  // Everyone else goes through patchHeaders() in src/core/http-utils.ts, which forgets that Bloodjet wrote the headers.
  changeHeadersInPlace: [
    // The visitor's address leaves the request.
    "src/server/pipeline.ts",
    // The host of the request gets the one form that everything compares.
    "src/routing/admit.ts",
    // Answers made one line before.
    "src/http/delivery.ts",
    "src/server/request-guard.ts",
  ],
} as const;

type ParsedFile = { rel: string; sf: SourceFile };

let api: API;
let parsedFiles: ParsedFile[] = [];

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

const textOf = (node: Node): string => (node as unknown as { text: string }).text;

function stringLiteralOf(node: Node | undefined): string | null {
  if (!node) return null;
  if (node.kind === SyntaxKind.StringLiteral || node.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return textOf(node);
  }
  return null;
}

function propertyNameOf(node: Node | undefined): string | null {
  if (!node) return null;
  if (
    node.kind === SyntaxKind.Identifier ||
    node.kind === SyntaxKind.StringLiteral ||
    node.kind === SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return textOf(node);
  }
  return null;
}

function calleeName(expr: Node): { full: string; method?: string; receiver?: string } {
  if (expr.kind === SyntaxKind.Identifier) {
    return { full: textOf(expr) };
  }
  if (expr.kind === SyntaxKind.PropertyAccessExpression) {
    const pae = expr as Node & { expression: Node; name: Node };
    const method = propertyNameOf(pae.name) ?? "";
    const left = calleeName(pae.expression);
    return { full: `${left.full}.${method}`, method, receiver: left.method ?? left.full };
  }
  return { full: "" };
}

function assertOwnersOnly(hits: Map<string, string[]>, allowed: readonly string[], label: string): void {
  const allowSet = new Set(allowed);
  const violations: string[] = [];
  for (const [file, details] of hits) {
    if (!allowSet.has(file)) {
      violations.push(`${file}: ${details.slice(0, 3).join(", ")}`);
    }
  }
  expect(violations, `Owner violation for ${label} (allowed: ${allowed.join(", ")})`).toEqual([]);
}

beforeAll(async () => {
  api = new API();
  const rels = scanFiles("**/*.{ts,tsx}", { cwd: SRC })
    .map((f) => `src/${f.replaceAll("\\", "/")}`)
    .sort();
  parsedFiles = await Promise.all(
    rels.map(async (rel) => {
      let text = readFileSync(path.join(REPO, rel), "utf8");
      if (text.startsWith("#!")) text = text.slice(text.indexOf("\n") + 1);
      const { sourceFile } = await api.createSourceFile(rel, text, {});
      return { rel, sf: sourceFile };
    }),
  );
});

afterAll(async () => {
  await (api as { close?: () => Promise<void> }).close?.();
});

describe("Single owner per security-sensitive step (TypeScript AST enforcement)", () => {
  test("single owner for reading cookies (src/core/cookies.ts)", () => {
    const hits = new Map<string, string[]>();
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.CallExpression) {
          const call = node as Node & { expression: Node; arguments: readonly Node[] };
          const { method } = calleeName(call.expression);
          if (method === "get" || method === "has") {
            const arg0 = stringLiteralOf(call.arguments[0]);
            if (arg0?.toLowerCase() === "cookie") add(rel, `.${method}("cookie")`);
          }
        } else if (node.kind === SyntaxKind.NewExpression) {
          const ne = node as Node & { expression: Node };
          const { full, method } = calleeName(ne.expression);
          if (full === "CookieMap" || method === "CookieMap") add(rel, `new ${full}`);
        }
      });
    }

    expect(hits.has("src/core/cookies.ts")).toBe(true);
    assertOwnersOnly(hits, SECURITY_OWNERS.readCookieHeader, "reading Cookie header / CookieMap");
  });

  test("single owner for writing cookies (src/core/cookies.ts)", () => {
    const hits = new Map<string, string[]>();
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.CallExpression) return;
        const call = node as Node & { expression: Node; arguments: readonly Node[] };
        const { full, method, receiver } = calleeName(call.expression);
        if (method === "toSetCookieHeaders") {
          add(rel, `${full}()`);
          return;
        }
        if (method === "set" || method === "append") {
          const arg0 = stringLiteralOf(call.arguments[0]);
          if (arg0?.toLowerCase() === "set-cookie") add(rel, `.${method}("set-cookie")`);
        }
        if ((method === "set" || method === "delete") && receiver === "cookies") {
          add(rel, `cookies.${method}()`);
        }
      });
    }

    expect(hits.has("src/core/cookies.ts")).toBe(true);
    assertOwnersOnly(hits, SECURITY_OWNERS.writeCookies, "writing cookies");
  });

  test("the headers of a response that exists change only through patchHeaders()", () => {
    const HEADER_WRITERS = ["setHeaders", "appendSetCookies", "copySetCookies"];
    const isHeadersOf = (node: Node) => calleeName(node).method === "headers";
    const hits = new Map<string, string[]>();
    for (const { rel, sf } of parsedFiles) {
      if (rel.startsWith("src/client/")) continue;
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.CallExpression) return;
        const call = node as Node & { expression: Node; arguments: readonly Node[] };
        const { full, method = "" } = calleeName(call.expression);
        const target = call.arguments[full === "copySetCookies" ? 1 : 0];
        const isWrite = full.endsWith(`.headers.${method}`) && ["set", "append", "delete"].includes(method);
        if (isWrite || (HEADER_WRITERS.includes(full) && target && isHeadersOf(target))) {
          hits.set(rel, [...(hits.get(rel) ?? []), `${full}()`]);
        }
      });
    }
    expect(hits.has("src/http/delivery.ts")).toBe(true);
    assertOwnersOnly(hits, SECURITY_OWNERS.changeHeadersInPlace, "changing the headers of a response in place");
  });

  test("single owner for decoding request paths (src/routing/admit.ts)", () => {
    const hits = new Map<string, string[]>();
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.Identifier && textOf(node) === "decodeURIComponent") {
          add(rel, "decodeURIComponent");
        }
      });
    }

    expect(hits.has("src/routing/admit.ts")).toBe(true);
    assertOwnersOnly(
      hits,
      [...SECURITY_OWNERS.decodeRequestPath, ...SECURITY_OWNERS.decodeNonRequestAllowlist],
      "decodeURIComponent",
    );
    for (const forbidden of [
      "src/routing/route-claims.ts",
      "src/routing/rules.ts",
      "src/server/pipeline.ts",
      "src/server/live.ts",
      "src/server/serve.ts",
      "src/server/static-store.ts",
      "src/server/endpoints.ts",
      "src/dev/server.ts",
    ]) {
      expect(hits.has(forbidden), `Request path layer ${forbidden} must never call decodeURIComponent`).toBe(false);
    }
  });

  test("marking responses public is restricted to producer files and markPublicStatic is absent", () => {
    const hits = new Map<string, string[]>();
    const bannedHits: string[] = [];
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.Identifier && textOf(node) === "markPublicStatic") {
          bannedHits.push(rel);
        }
        if (node.kind !== SyntaxKind.CallExpression) return;
        const call = node as Node & { expression: Node; arguments: readonly Node[] };
        const { full, method } = calleeName(call.expression);
        const fn = method ?? full;
        if (fn === "markPublicResponse") {
          add(rel, `${fn}()`);
        } else if (fn === "markVisibility" && stringLiteralOf(call.arguments[1]) === "public") {
          add(rel, `markVisibility("public")`);
        }
      });
    }

    expect(bannedHits, "markPublicStatic wrapper must stay absent").toEqual([]);
    assertOwnersOnly(hits, SECURITY_OWNERS.markPublicResponse, "marking a response public");
  });

  test("setting or deleting cache headers is restricted to finish() and explicit exceptions", () => {
    const hits = new Map<string, string[]>();
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.CallExpression) {
          const call = node as Node & { expression: Node; arguments: readonly Node[] };
          const { method } = calleeName(call.expression);
          if (method === "set" || method === "append" || method === "delete") {
            const arg0 = stringLiteralOf(call.arguments[0]);
            if (arg0 && isCacheHeaderName(arg0)) add(rel, `.${method}("${arg0}")`);
          }
        } else if (node.kind === SyntaxKind.PropertyAssignment) {
          const prop = node as Node & { name: Node };
          if (prop.name.kind === SyntaxKind.StringLiteral) {
            const name = stringLiteralOf(prop.name);
            if (name && isCacheHeaderName(name)) add(rel, `{"${name}": ...}`);
          }
        }
      });
    }

    expect(hits.has("src/server/finish.ts")).toBe(true);
    assertOwnersOnly(hits, SECURITY_OWNERS.setCacheHeaders, "setting/deleting cache headers");
  });

  test("single owner per peer IP source (requestIP, x-forwarded-for, internalPeerHeader)", () => {
    const requestIpHits = new Map<string, string[]>();
    const xffHits = new Map<string, string[]>();
    const internalPeerHits = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, file: string, detail: string) => {
      const list = map.get(file) ?? [];
      list.push(detail);
      map.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.PropertyAccessExpression) {
          const pae = node as Node & { name: Node };
          if (propertyNameOf(pae.name) === "requestIP") add(requestIpHits, rel, ".requestIP");
        } else if (node.kind === SyntaxKind.CallExpression) {
          const call = node as Node & { expression: Node; arguments: readonly Node[] };
          const { method } = calleeName(call.expression);
          if (method === "get" && stringLiteralOf(call.arguments[0])?.toLowerCase() === "x-forwarded-for") {
            add(xffHits, rel, '.get("x-forwarded-for")');
          }
        } else if (node.kind === SyntaxKind.Identifier && textOf(node) === "internalPeerHeader") {
          add(internalPeerHits, rel, "internalPeerHeader");
        }
      });
    }

    expect(requestIpHits.has("src/server/pipeline.ts")).toBe(true);
    expect(xffHits.has("src/routing/proxy.ts")).toBe(true);
    assertOwnersOnly(requestIpHits, SECURITY_OWNERS.readSocketPeerIp, "server.requestIP");
    assertOwnersOnly(xffHits, SECURITY_OWNERS.readForwardedFor, 'headers.get("x-forwarded-for")');
    assertOwnersOnly(internalPeerHits, SECURITY_OWNERS.internalPeerHeader, "internalPeerHeader");
  });

  test("reading sec-fetch-site and origin headers is restricted to origin owners", () => {
    const sfsHits = new Map<string, string[]>();
    const originHits = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, file: string, detail: string) => {
      const list = map.get(file) ?? [];
      list.push(detail);
      map.set(file, list);
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.CallExpression) return;
        const call = node as Node & { expression: Node; arguments: readonly Node[] };
        const { method } = calleeName(call.expression);
        if (method !== "get") return;
        const arg0 = stringLiteralOf(call.arguments[0])?.toLowerCase();
        if (arg0 === "sec-fetch-site") add(sfsHits, rel, '.get("sec-fetch-site")');
        else if (arg0 === "origin") add(originHits, rel, '.get("origin")');
      });
    }

    expect(sfsHits.has("src/routing/origin.ts")).toBe(true);
    expect(originHits.has("src/routing/origin.ts")).toBe(true);
    assertOwnersOnly(sfsHits, SECURITY_OWNERS.readSecFetchSite, 'headers.get("sec-fetch-site")');
    assertOwnersOnly(originHits, SECURITY_OWNERS.readOriginHeader, 'headers.get("origin")');
  });

  test("resolving client IP from trustProxy is owned solely by src/routing/proxy.ts", () => {
    const resolveHits = new Map<string, string[]>();
    const compileHits = new Map<string, string[]>();
    const add = (map: Map<string, string[]>, file: string, detail: string) => {
      const list = map.get(file) ?? [];
      list.push(detail);
      map.set(file, list);
    };
    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.Identifier) return;
        const id = textOf(node);
        if (id === "resolveClientIp") add(resolveHits, rel, "resolveClientIp");
        else if (id === "compileTrustProxy") add(compileHits, rel, "compileTrustProxy");
      });
    }
    expect(resolveHits.has("src/routing/proxy.ts")).toBe(true);
    assertOwnersOnly(resolveHits, SECURITY_OWNERS.resolveClientIp, "resolveClientIp");
    assertOwnersOnly(compileHits, SECURITY_OWNERS.compileTrustProxy, "compileTrustProxy");
  });

  test("setting CSP headers, generating nonces, and importing src/server/csp.ts are owned by src/server/finish.ts", () => {
    const cspHits = new Map<string, string[]>();
    const nonceHits = new Map<string, string[]>();
    const cspImporterHits = new Map<string, string[]>();
    const bannedCspMiddleware: string[] = [];
    const add = (map: Map<string, string[]>, file: string, detail: string) => {
      const list = map.get(file) ?? [];
      list.push(detail);
      map.set(file, list);
    };
    const isCspHeader = (s: string) => {
      const l = s.toLowerCase();
      return l === "content-security-policy" || l === "content-security-policy-report-only";
    };

    for (const { rel, sf } of parsedFiles) {
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.Identifier) {
          const id = textOf(node);
          if (id === "generateNonce") add(nonceHits, rel, "generateNonce");
          else if (id === "CSP_MIDDLEWARE") bannedCspMiddleware.push(rel);
        }
        if (node.kind === SyntaxKind.ImportDeclaration || node.kind === SyntaxKind.ExportDeclaration) {
          const spec = stringLiteralOf((node as Node & { moduleSpecifier?: Node }).moduleSpecifier);
          if (spec && spec.startsWith(".")) {
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
            if (resolved === "src/server/csp" || resolved === "src/server/csp.ts") {
              add(cspImporterHits, rel, spec);
            }
          }
        }
        if (node.kind === SyntaxKind.CallExpression) {
          const call = node as Node & { expression: Node; arguments: readonly Node[] };
          const { method } = calleeName(call.expression);
          if (method === "set" || method === "append") {
            const arg0 = stringLiteralOf(call.arguments[0]);
            if (arg0 && isCspHeader(arg0)) add(cspHits, rel, `.${method}("${arg0}")`);
          }
        } else if (node.kind === SyntaxKind.PropertyAssignment) {
          const prop = node as Node & { name: Node };
          if (prop.name.kind === SyntaxKind.StringLiteral) {
            const name = stringLiteralOf(prop.name);
            if (name && isCspHeader(name)) add(cspHits, rel, `{"${name}": ...}`);
          }
        }
      });
    }

    expect(bannedCspMiddleware, "CSP_MIDDLEWARE must stay absent").toEqual([]);
    expect(cspHits.has("src/server/finish.ts")).toBe(true);
    expect(nonceHits.has("src/server/csp.ts")).toBe(true);
    expect(nonceHits.has("src/server/finish.ts")).toBe(true);
    expect(cspImporterHits.has("src/server/finish.ts")).toBe(true);
    assertOwnersOnly(cspHits, SECURITY_OWNERS.setCspHeader, "setting CSP headers");
    assertOwnersOnly(nonceHits, SECURITY_OWNERS.generateNonce, "generateNonce");
    assertOwnersOnly(cspImporterHits, SECURITY_OWNERS.cspHelperImporters, "importing src/server/csp.ts");
  });
});

describe("Request admission, proxy forwarding, cookie locks, cache finalizer, and detached timers", () => {
  test("admit() strips the headers of the connection, never one the visitor names, and rejects C1 controls", async () => {
    const { admit, admitPathname } = await import("../src/routing/admit");

    // C1 control characters U+0080..U+009F rejected both raw and percent-encoded
    expect(admitPathname("/a\u0080b")).toBeNull();
    expect(admitPathname("/a\u0085b")).toBeNull();
    expect(admitPathname("/a\u009fb")).toBeNull();
    expect(admitPathname("/a%C2%80b")).toBeNull();
    expect(admitPathname("/a%C2%9Fb")).toBeNull();

    // `Connection` names headers for the next server. Here they stay, or a visitor could switch off our own checks.
    const raw = new Request("http://app.test/api", {
      headers: {
        Connection: "x-auth-user, keep-alive",
        "X-Auth-User": "attacker",
        "Keep-Alive": "timeout=5",
        "Proxy-Authorization": "Basic secret",
        "X-Normal": "kept",
      },
    });
    const res = admit(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.req.headers.get("connection")).toBeNull();
      expect(res.req.headers.get("keep-alive")).toBeNull();
      expect(res.req.headers.get("proxy-authorization")).toBeNull();
      expect(res.req.headers.get("x-auth-user")).toBe("attacker");
      expect(res.connection).toBe("x-auth-user, keep-alive");
      expect(res.req.headers.get("x-normal")).toBe("kept");
    }

    // A WebSocket upgrade keeps Upgrade: websocket and gets a plain Connection: Upgrade
    const wsRaw = new Request("http://app.test/_bloodjet/rt", {
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade, x-spoof",
        "X-Spoof": "kept",
        TE: "trailers",
      },
    });
    const wsRes = admit(wsRaw);
    expect(wsRes.ok).toBe(true);
    if (wsRes.ok) {
      expect(wsRes.req.headers.get("upgrade")).toBe("websocket");
      expect(wsRes.req.headers.get("connection")).toBe("Upgrade");
      expect(wsRes.req.headers.get("x-spoof")).toBe("kept");
      expect(wsRes.req.headers.get("te")).toBeNull();
    }
  });

  test("proxyRewrite drops visitor Forwarded/X-Forwarded-* and sets them from active client without re-parsing Connection", async () => {
    const { proxyRewrite } = await import("../src/routing/proxy");
    let captured: Headers | null = null;
    const req = new Request("http://app.test/api/data", {
      headers: {
        Forwarded: "for=1.2.3.4;proto=http;host=evil.test",
        "X-Forwarded-For": "1.2.3.4",
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Host": "evil.test",
        "X-Forwarded-Port": "9999",
        Connection: "x-auth-user",
        "X-Auth-User": "verified-alice",
      },
    });
    await proxyRewrite(req, new URL("https://upstream.example/data"), {
      client: { ip: "198.51.100.42", proto: "https", host: "shop.example", origin: "https://shop.example" },
      fetch: async (_input, init) => {
        captured = new Headers(init?.headers);
        return new Response("ok");
      },
    });
    expect(captured).not.toBeNull();
    expect(captured!.get("forwarded")).toBeNull();
    expect(captured!.get("x-forwarded-port")).toBeNull();
    expect(captured!.get("x-forwarded-for")).toBe("198.51.100.42");
    expect(captured!.get("x-forwarded-proto")).toBe("https");
    expect(captured!.get("x-forwarded-host")).toBe("shop.example");
    expect(captured!.get("x-auth-user")).toBe("verified-alice");
  });

  test("destructured cookie methods enforce streaming, cached(), and shared-page locks synchronously", async () => {
    const { accessScopedCookies, isInsecureDevCookie } = await import("../src/core/cookies");
    const { runRequestScope } = await import("../src/core/request-scope");

    runRequestScope(
      {
        request: new Request("http://localhost:3000/", { headers: { Cookie: "sid=abc" } }),
        locals: {},
        dev: true,
        siteOrigin: null,
      },
      (scope) => {
        expect(isInsecureDevCookie(scope)).toBe(true);
        const { get, set } = accessScopedCookies(scope);
        expect(get("sid")).toBe("abc");
        scope.locked = true;
        expect(() => get("sid")).toThrow(/streaming/);
        expect(() => set("a", "b")).toThrow(/streaming/);
      },
    );

    // Production scope over plain http://localhost NEVER gets insecure dev cookies (ignores NODE_ENV & req.url)
    runRequestScope(
      {
        request: new Request("http://localhost:3000/"),
        locals: {},
        dev: false,
        siteOrigin: null,
      },
      (scope) => {
        expect(isInsecureDevCookie(scope)).toBe(false);
      },
    );

    // Dev scope with HTTPS Site.origin NEVER gets insecure dev cookies
    runRequestScope(
      {
        request: new Request("http://localhost:3000/"),
        locals: {},
        dev: true,
        siteOrigin: "https://app.example",
      },
      (scope) => {
        expect(isInsecureDevCookie(scope)).toBe(false);
      },
    );
  });

  test("compileRules rejects cache/CDN/validator/surrogate headers in Site.headers at startup, and when.query marks private", async () => {
    const { compileRules, evaluateRedirects } = await import("../src/routing/rules");
    const { finish } = await import("../src/server/finish");
    const { markPublicResponse } = await import("../src/core/http-utils");

    for (const forbidden of [
      "Cache-Control",
      "CDN-Cache-Control",
      "Vercel-CDN-Cache-Control",
      "Netlify-CDN-Cache-Control",
      "Cache-Tag",
      "X-Custom-Cache",
      "Surrogate-Control",
      "Surrogate-Key",
      "Edge-Control",
      "X-Accel-Expires",
      "Expires",
      "Pragma",
      "Age",
      "ETag",
      "Last-Modified",
      "No-Vary-Search",
    ]) {
      expect(() => compileRules({ headers: [{ match: "/*", set: { [forbidden]: "public" } }] })).toThrow(
        /Site\.headers/,
      );
    }

    // Any when condition (including when.query) triggers onPrivate
    const rules = compileRules({ redirects: [{ from: "/go/", to: "/dest/", when: { query: { v: "1" } } }] });
    let markedPrivate = false;
    evaluateRedirects(
      rules,
      new Request("http://app.test/go/?v=2"),
      () => new URL("http://app.test/go/?v=2"),
      "/go/",
      "",
      "app.test",
      true,
      () => {
        markedPrivate = true;
      },
    );
    expect(markedPrivate).toBe(true);

    // finish() drops ALL cache/surrogate/validator headers of an answer of the site, and of one of ours where the address is private
    const ofTheSite = new Response("ok", {
      headers: {
        "Cache-Control": "public, no-store",
        "Netlify-CDN-Cache-Control": "public, max-age=3600",
        "Surrogate-Key": "k1",
        "No-Vary-Search": "params",
        Expires: "Wed, 21 Oct 2027 07:28:00 GMT",
        Pragma: "public",
        Age: "42",
        ETag: '"abc"',
        "Last-Modified": "Tue, 29 Dec 2026 00:00:00 GMT",
      },
    });
    const request = new Request("http://app.test/");
    const { runRequestScope } = await import("../src/core/request-scope");
    const behindMiddleware = await runRequestScope({ request, locals: {} }, async (scope) => {
      scope.isPrivate = true;
      return finish(markPublicResponse(ofTheSite.clone()), { scope });
    });
    for (const out of [finish(ofTheSite), behindMiddleware])
      expect(out.headers.get("cache-control")).toBe("private, no-store");
    for (const h of [
      "netlify-cdn-cache-control",
      "surrogate-key",
      "no-vary-search",
      "expires",
      "pragma",
      "age",
      "etag",
      "last-modified",
    ]) {
      expect(behindMiddleware.headers.get(h), `${h} must be stripped`).toBeNull();
      expect(ofTheSite.headers.get(h), `${h} must be stripped`).toBeNull();
    }
  });

  test("request-triggered timers in src/batteries and src/server go through scheduleDetached/intervalDetached", () => {
    const allowed = new Set<string>([
      ...SECURITY_OWNERS.detachedTimerOwner,
      ...SECURITY_OWNERS.nonRequestTimerAllowlist,
    ]);
    const violations: string[] = [];
    for (const { rel, sf } of parsedFiles) {
      if (!(rel.startsWith("src/batteries/") || rel.startsWith("src/server/"))) continue;
      if (rel.endsWith(".client.ts") || allowed.has(rel)) continue;
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.CallExpression) return;
        const call = node as Node & { expression: Node };
        const name = calleeName(call.expression).full;
        if (name === "setTimeout" || name === "setInterval") {
          violations.push(
            `${rel}: direct ${name}() call (use scheduleDetached/intervalDetached from src/core/request-scope.ts)`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });

  test("client navigation leaving the page goes solely through src/core/leave-page.ts", () => {
    const violations: string[] = [];
    for (const { rel, sf } of parsedFiles) {
      // The second one only loads the page's own address, and the check of others would cost every live page 270 B.
      if (rel === "src/core/leave-page.ts" || rel === "src/client/visitor.ts") continue;
      walk(sf, (node) => {
        if (node.kind === SyntaxKind.CallExpression) {
          const name = calleeName((node as Node & { expression: Node }).expression).full;
          if (
            name === "location.assign" ||
            name === "location.replace" ||
            name === "window.location.assign" ||
            name === "window.location.replace"
          ) {
            violations.push(`${rel}: direct ${name}() call (use leavePage from src/core/leave-page.ts)`);
          }
        }
      });
    }
    expect(violations).toEqual([]);
  });

  test("code in the browser asks the server solely through src/client/ask-for-page.ts, which says whose page it is", () => {
    /** What these get goes into no page, or is for everybody. */
    const others: Record<string, string> = {
      "src/batteries/uploads.client.ts": "XMLHttpRequest, which it hands to ask-for-page.ts to call",
      "src/batteries/vitals.client.ts": "fetch and sendBeacon, whose answers nobody reads",
      "src/client/live-reload.ts": "fetch in development, and it looks whose page it gets",
      "src/client/static-host.ts": "fetch of the list of files",
      "src/client/visitor.ts": "fetch with HEAD, for what kind of answer an address has",
    };
    const senders = parsedFiles
      .filter(({ rel, sf }) => {
        if (!rel.startsWith("src/client/") && !/\.client\.tsx?$/.test(rel)) return false;
        let sends = false;
        walk(sf, (node) => {
          if (node.kind === SyntaxKind.Identifier && /^(?:fetch|XMLHttpRequest|sendBeacon)$/.test(textOf(node)))
            sends = true;
        });
        return sends;
      })
      .map(({ rel }) => rel);
    expect(senders.sort()).toEqual([...Object.keys(others), "src/client/ask-for-page.ts"].sort());
  });

  test("no code of ours loads a page again but src/core/leave-page.ts, because the browser would send a form again", () => {
    const violations = parsedFiles
      .filter(
        ({ rel, sf }) =>
          rel !== "src/core/leave-page.ts" && /\blocation\s*\??\.\s*reload\b|\bhistory\.go\(0?\)/.test(sf.text),
      )
      .map(({ rel }) => rel);
    expect(violations).toEqual([]);
  });

  test("terminal output of the server and the CLI goes solely through src/core/terminal.ts", () => {
    const hits = new Map<string, string[]>();
    const add = (file: string, detail: string) => {
      const list = hits.get(file) ?? [];
      list.push(detail);
      hits.set(file, list);
    };
    for (const { rel, sf } of parsedFiles) {
      if (/\.client\.tsx?$/.test(rel)) continue;
      walk(sf, (node) => {
        if (node.kind !== SyntaxKind.PropertyAccessExpression) return;
        const pae = node as Node & { expression: Node; name: Node };
        const prop = propertyNameOf(pae.name);
        const object = pae.expression.kind === SyntaxKind.Identifier ? textOf(pae.expression) : "";
        const isStream = (object === "process" || object === "Bun") && (prop === "stdout" || prop === "stderr");
        if ((object === "console" && prop) || isStream) add(rel, `${object}.${prop}`);
      });
    }

    expect(hits.has("src/core/terminal.ts")).toBe(true);
    assertOwnersOnly(hits, SECURITY_OWNERS.terminalOutput, "terminal output (console.*, process.stdout/stderr)");
  });
});
