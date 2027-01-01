import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { linkDir } from "./_platform";
import { mulberry32, pick, testSeeds } from "./security/helpers";
import { compile, publish } from "../src/build/build";
import { auditSite } from "../src/check/check";
import type { Manifest } from "../src/core/constants";
import { addressOf } from "../src/core/site-files";
import type { Site } from "../src/index";
import { loadSite } from "../src/site/load";
import { match, serverRoutes } from "../src/server/live";
import { start } from "../src/server/serve";
import { createOgHandler, createSiteOgRoute, OutboundError, renderOg, signOgUrl, verifyOgUrl } from "../src/render/og";

const SECRET_A = "a".repeat(32) + "-og-signing-key-primary";
const SECRET_B = "b".repeat(32) + "-og-signing-key-rotated";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const card = (title: string, subtitle = "Bloodjet OG") => (
  <div
    style={{
      width: "100%",
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "64px",
      backgroundColor: "#0f172a",
      color: "#f8fafc",
      fontFamily: "sans-serif",
    }}
  >
    <div style={{ fontSize: "28px", color: "#38bdf8" }}>{subtitle}</div>
    <div style={{ fontSize: "64px", fontWeight: 700 }}>{title}</div>
  </div>
);

function pngDims(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

describe("og: renderOg, formats, debug, strictCss, glyphs, SSRF & peer checks", () => {
  test("renders PNG, JPEG, WebP with exact dimensions and valid magic bytes", async () => {
    const png = await renderOg(card("Hello PNG"));
    expect(png.contentType).toBe("image/png");
    expect(png.bytes[0]).toBe(0x89);
    expect(png.bytes[1]).toBe(0x50);
    expect(pngDims(png.bytes)).toEqual({ width: 1200, height: 630 });

    const jpg = await renderOg(card("Hello JPEG"), { width: 800, height: 420, format: "jpeg", quality: 80 });
    expect(jpg.contentType).toBe("image/jpeg");
    expect(jpg.bytes[0]).toBe(0xff);
    expect(jpg.bytes[1]).toBe(0xd8);

    const webp = await renderOg(card("Hello WebP"), { width: 600, height: 315, format: "webp" });
    expect(webp.contentType).toBe("image/webp");
    expect(Buffer.from(webp.bytes.slice(0, 4)).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(webp.bytes.slice(8, 12)).toString("ascii")).toBe("WEBP");
  });

  test("debug: true draws layout borders and changes output bytes", async () => {
    const normal = await renderOg(card("Debug Off"), { width: 400, height: 210 });
    const debugged = await renderOg(card("Debug Off"), { width: 400, height: 210, debug: true });
    expect(Buffer.compare(normal.bytes, debugged.bytes)).not.toBe(0);
  });

  test("strictCss throws on unsupported CSS by default and allows opt-out", async () => {
    const el = <div style={{ display: "flex", writingMode: "vertical-rl" as never }}>Hi</div>;
    await expect(renderOg(el, { width: 300, height: 200 })).rejects.toMatchObject({ code: "UNSUPPORTED_CSS" });
    const ok = await renderOg(el, { width: 300, height: 200, strictCss: false });
    expect(ok.bytes.byteLength).toBeGreaterThan(100);
  });

  test("onMissingGlyph supports warn (default), error, and ignore", async () => {
    // Private Use Area glyph guaranteed absent from default embedded font
    const el = <div style={{ display: "flex", fontSize: "32px" }}>{"\uE001"}</div>;
    const warned = await renderOg(el, { width: 300, height: 150 });
    expect(warned.warnings.length).toBeGreaterThan(0);

    await expect(renderOg(el, { width: 300, height: 150, onMissingGlyph: "error" })).rejects.toMatchObject({
      code: "MISSING_GLYPH",
      status: 422,
    });

    const ignored = await renderOg(el, { width: 300, height: 150, onMissingGlyph: "ignore" });
    expect(ignored.warnings).toEqual([]);
  });

  test("renders hostile text, nested components, and inline styles identically via src/ssr.ts", async () => {
    const { renderToString } = await import("preact-render-to-string");
    const { renderServer } = await import("../src/render/ssr");
    const Badge = ({ label }: { label: string }) => (
      <span style={{ padding: "4px 8px", background: "#1e293b", color: "#38bdf8" }}>{label}</span>
    );
    const NestedCard = () => (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          width: "100%",
          height: "100%",
          padding: 32,
          background: "#0f172a",
          color: "#fff",
        }}
      >
        <Badge label={"<script>alert('&\"')</script>"} />
        <h1 style={{ fontSize: 40, margin: 0 }}>{'A & B < C > "D"'}</h1>
      </div>
    );
    const vnode = <NestedCard />;
    expect(await renderServer(vnode)).toBe(renderToString(vnode));
    const out = await renderOg(vnode, { width: 400, height: 200 });
    expect(out.bytes.slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(out.bytes.length).toBeGreaterThan(500);
  });

  test("validates dimensions, format, quality, and peer version compatibility", async () => {
    await expect(renderOg(card("Bad"), { width: 0 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { height: 4096 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { format: "gif" as never })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    await expect(renderOg(card("Bad"), { quality: 101 })).rejects.toMatchObject({ code: "INVALID_OPTIONS" });

    // Missing peer -> clear install message with tested version 2.23.2
    await expect(renderOg(card("No Peer"), { _loadCore: async () => null })).rejects.toMatchObject({
      code: "MISSING_PEER",
      message: expect.stringContaining("2.23.2"),
    });

    // Older pre-2.22 peer lacking inner.needs -> clear range message
    await expect(
      renderOg(card("Old Peer"), {
        _loadCore: async () => ({
          Renderer: class {
            inner = { render: async () => new Uint8Array() };
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: "MISSING_PEER",
      message: expect.stringContaining(">=2.23.2 <2.25.0"),
    });
  });

  test("loads confined local images and blocks private remote / traversal / SVG sources", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bj-og-img-"));
    try {
      writeFileSync(join(dir, "avatar.png"), PNG_1X1);
      writeFileSync(join(dir, "evil.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");

      const imported = addressOf(join(dir, "avatar.png"));
      for (const [src, root] of [
        ["./avatar.png", dir],
        [imported, dir],
        [imported, undefined],
      ] as const) {
        const ok = await renderOg(
          <div style={{ display: "flex", width: "100%", height: "100%" }}>
            <img src={src} width={32} height={32} />
          </div>,
          { width: 300, height: 150, root },
        );
        expect(ok.bytes[0]).toBe(0x89);
      }

      await expect(
        renderOg(<img src="https://169.254.169.254/latest/meta-data/" />, { width: 300, height: 150, root: dir }),
      ).rejects.toBeInstanceOf(OutboundError);

      await expect(renderOg(<img src={"./evil.svg"} />, { width: 300, height: 150, root: dir })).rejects.toBeInstanceOf(
        OutboundError,
      );

      await expect(
        renderOg(<img src="../etc/passwd" />, { width: 300, height: 150, root: dir }),
      ).rejects.toBeInstanceOf(OutboundError);

      await expect(
        renderOg(<img src="https://cdn.example.com/a.png" />, {
          width: 300,
          height: 150,
          root: dir,
          allowedHosts: ["cdn.example.com"],
        } as never),
      ).rejects.toThrow(/remoteOrigins/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("og: a picture that is written into the card itself", () => {
  const picture = async (color: string, size = 40, noise = false) =>
    `data:image/png;base64,${(
      await sharp({
        create: {
          width: size,
          height: size,
          channels: 3,
          background: color,
          ...(noise && { noise: { type: "gaussian", mean: 128, sigma: 60 } }),
        },
      })
        .png({ compressionLevel: noise ? 0 : 6 })
        .toBuffer()
    ).toString("base64")}`;
  const drawing = (color: string) =>
    `<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='${color}'/></svg>`;
  const box = { width: "40px", height: "40px" };
  const inHtml = (uri: string) => `<img src="${Bun.escapeHTML(uri)}" width="40" height="40">`;
  const css = (uri: string) => `.a{background-image:url(${uri})}`;
  const places: Record<string, (uri: string) => [Parameters<typeof renderOg>[0], { css?: string }?]> = {
    image: (uri) => [<img src={uri} width={40} height={40} />],
    background: (uri) => [<div style={{ ...box, backgroundImage: `url("${uri}")` }} />],
    variable: (uri) => [`<div style="width:40px;height:40px;--p:url(${uri});background-image:var(--p)"></div>`],
    "class of Tailwind": (uri) => [`<div tw="w-[40px] h-[40px] bg-[url(${uri})]"></div>`],
    "<style>": (uri) => [`<style>${css(uri)}</style><div class="a" style="width:40px;height:40px"></div>`],
    "css option": (uri) => [<div class="a" style={box} />, { css: css(uri) }],
  };
  const make = async ([node, options]: ReturnType<(typeof places)[string]>) => {
    const { bytes } = await renderOg(node, { width: 40, height: 40, ...options });
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    const middle = (20 * 40 + 20) * info.channels;
    return [...data.subarray(middle, middle + 3)];
  };
  const LIME = [0, 255, 0];

  test("is checked like one that is loaded, wherever it is written", async () => {
    const svg = `data:image/svg+xml;base64,${btoa(drawing("red"))}`;
    const refused = {
      "an SVG": [svg, 415],
      "an SVG called a font": [svg.replace("image/svg+xml", "font/ttf"), 415],
      "too many pixels": [await picture("red", 5000), 413],
      "too many bytes": [await picture("red", 1500, true), 413],
      "no picture": ["data:image/png;base64,AAAA", 415],
    } as const;
    const good = await picture("lime");
    for (const [place, write] of Object.entries(places)) {
      expect(await make(write(good)), place).toEqual(LIME);
      for (const [what, [uri, status]] of Object.entries(refused)) {
        // Takumi drops a variable of that length, so nothing is asked for and nothing is drawn.
        if (place === "variable" && what === "too many bytes") expect(await make(write(uri))).toEqual([0, 0, 0]);
        else await expect(make(write(uri)), `${what} in ${place}`).rejects.toMatchObject({ status });
      }
    }
    // Every spelling that a renderer takes for the same words.
    for (const uri of [`\\64 ata:${svg.slice(5)}`, `d\\000061t\\61\\00003A${svg.slice(5)}`])
      await expect(make(places.background!(uri)), uri.slice(0, 30)).rejects.toMatchObject({ status: 415 });
    await expect(make(places.background!(`da\\\nta:${svg.slice(5)}`))).rejects.toMatchObject({ status: 415 });
    await expect(make(places.background!(`\\3c svg${drawing("red").slice(4)}`))).rejects.toMatchObject({ status: 415 });
    for (const text of [drawing("red"), ` \n${drawing("red")}`, `<?xml version="1.0"?>${drawing("red")}`])
      await expect(make(places.image!(text)), text.slice(0, 30)).rejects.toMatchObject({ status: 415 });
    await expect(make([inHtml(svg).replace("data:", "&#100;ata:")])).rejects.toMatchObject({ status: 415 });
  });

  test.each(testSeeds())("is never drawn without a check, however it is spelled, BLOODJET_SEED=%d", async (seed) => {
    const random = mulberry32(seed);
    const chance = (share: number) => random() < share;
    const between = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
    const newline = () => pick(random, ["\n", "\r", "\f", "\r\n"]);
    /** The start of an address in one of the ways in which CSS can write it, and in some that mean something else. */
    const inCss = (word: string) =>
      [...word]
        .map((c) => {
          const code = c.charCodeAt(0).toString(16);
          const number = () => `\\${"0".repeat(between(0, 4))}${chance(0.5) ? code : code.toUpperCase()}`;
          const letter = pick(random, [
            () => c,
            () => c,
            () => c,
            () => c.toUpperCase(),
            () => (/[a-f]/.test(c) ? c : `\\${c}`),
            () => number() + pick(random, [" ", "\t", newline()]),
          ])();
          return letter + (chance(0.15) ? pick(random, [`\\${newline()}`, "\t", "\0", "/**/", newline()]) : "");
        })
        .join("");
    const inEntities = (text: string) =>
      Bun.escapeHTML(text).replace(/^.{0,12}/s, (start) =>
        [...start]
          .map((c) => {
            const code = c.charCodeAt(0);
            if (c === "&" || c === ";" || chance(0.7)) return c;
            const named = { ":": "&colon;", "\t": "&Tab;", "\n": "&NewLine;", ",": "&comma;" }[c];
            return pick(random, [
              `&#${code};`,
              `&#x${code.toString(16)};`,
              `&#X0${code.toString(16)};`,
              `&#${code}`,
              named ?? c,
            ]);
          })
          .join(""),
      );
    const red = drawing("red");
    const pictures = [
      `data:image/svg+xml;base64,${btoa(red)}`,
      `data:image/svg+xml,${encodeURIComponent(red)}`,
      `data:font/ttf;base64,${btoa(red)}`,
      await picture("red"),
      red,
      red.replaceAll(/<(\/?)/g, "<$1svg:").replace("xmlns", "xmlns:svg"),
    ];
    const FONT = "/* @font-face { */";
    const inUrl = (address: string) => {
      const quote = pick(random, ['"', '"', "'", ""]);
      const word = /^(data:|<svg)/.exec(address)![0];
      const start = chance(0.4) ? word : inCss(word);
      const rest = address.slice(word.length).replaceAll(quote || " ", quote ? `\\${quote}` : "\\ ");
      const url = `${pick(random, ["url", "url", "url", "URL", "u\\72l", "src", "image-set"])}(${quote}${start}${rest}${quote})`;
      return pick(random, [
        url,
        url,
        `${FONT} ${url} /* } */`,
        `url(none), ${FONT} ${url} /* } */`,
        `${url}, url(${FONT})`,
      ]);
    };
    const rule = (value: string) =>
      pick(random, [
        `.a{background-image:${value}}`,
        `.a{--p:${value};background-image:var(--p)}`,
        `.a::before{content:${value}}`,
        `@font-face { font-family: A; src: ${value} } .a{background:${value}}`,
        `@media all { .a { background: ${value} } }`,
        `@import ${value}; .a{background-image:${value}}`,
      ]);
    const size = "width:40px;height:40px";
    const inSvg = (inside: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="40">${inside}</svg>`;
    const cards: ((address: string) => [html: string, css?: string])[] = [
      (it) => [`<img width="40" height="40" src="${inEntities(it)}">`],
      (it) => [`<img width="40" height="40" src="${inEntities(` \t${it}`)}">`],
      (it) => [`<div style="${size};background-image:${inEntities(inUrl(it))}"></div>`],
      (it) => [`<div style="${inEntities(`${size};--p:${inUrl(it)};background:var(--p)`)}"></div>`],
      (it) => [`<div style="${size};background:blue;filter:${Bun.escapeHTML(inUrl(it))}"></div>`],
      (it) => [`<div tw="w-[40px] h-[40px] bg-[${inEntities(inUrl(it).replaceAll(" ", "_"))}]"></div>`],
      (it) => [`<style>${rule(inUrl(it))}</style><div class="a" style="${size}"></div>`],
      (it) => [`<div class="a" style="${size}"></div>`, rule(inUrl(it))],
      (it) => [
        inSvg(`<image width="40" height="40" ${pick(random, ["href", "xlink:href", "HREF"])}="${inEntities(it)}"/>`),
      ],
      (it) => [
        inSvg(
          `<image width="40" height="40" href="${pick(random, [" ", "&#10;", "&#1;", "da&#9;"])}${Bun.escapeHTML(it)}"/>`,
        ),
      ],
      (it) => [
        inSvg(`<filter id="f"><feImage href="${inEntities(it)}"/></filter><path d="M0 0h40v40H0z" filter="url(#f)"/>`),
      ],
    ];
    const around = [
      "<!-->",
      "<?a >",
      "<!a>",
      "<p>",
      "<template>",
      "<xmp>",
      "<noscript>",
      "<textarea></textarea>",
      "<svg></svg>",
      "<svg><p>",
    ];
    const { Renderer } = await import("@takumi-rs/core");
    const takumi = new Renderer() as unknown as {
      inner: { render(html: string, options: object): Promise<Uint8Array> };
    };
    const isRed = async (bytes: Uint8Array) => {
      const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
      for (let at = 0; at < data.length; at += info.channels)
        if (data[at]! > 200 && data[at + 1]! < 50 && data[at + 2]! < 50) return true;
      return false;
    };
    let drawnUnchecked = 0;
    for (let round = 0; round < 400; round++) {
      const [body, css] = pick(random, cards)(pick(random, pictures));
      const html = (chance(0.2) ? pick(random, around) : "") + body;
      const options = { width: 40, height: 40 };
      const plain = takumi.inner.render(html, { ...options, ...(css && { css: [css] }), format: "png" });
      if (await plain.then(isRed, () => false)) drawnUnchecked++;
      // The red PNG has too many pixels for this card.
      const card = renderOg(html, {
        ...options,
        css,
        strictCss: false,
        onMissingGlyph: "ignore",
        fetch: { maxDim: 20 },
      });
      const shown = await card.then(
        ({ bytes }) => isRed(bytes),
        () => false,
      );
      expect(shown, JSON.stringify([html, css])).toBe(false);
    }
    expect(drawnUnchecked).toBeGreaterThan(40);
  });

  test("a font in the CSS of a card is refused with a word on where it belongs", async () => {
    const face = (address: string) => `@font-face{font-family:Card;src:url(${address})}p{font-family:Card}`;
    for (const address of ["/card.woff2", "data:font/woff2;base64,AAAA"])
      await expect(renderOg(<p>Title</p>, { width: 40, height: 40, css: face(address) })).rejects.toMatchObject({
        code: "UNSUPPORTED_CSS",
      });
  });

  test("an <svg> of the card stays a drawing of its author, also with a picture in it", async () => {
    expect(await make([drawing("lime")])).toEqual(LIME);
    const photo = <image width="40" height="40" href={await picture("lime")} />;
    const svg = <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40" children={photo} />;
    expect(await make([svg])).toEqual(LIME);
  });

  test("words in a card that look like one stay as they are", async () => {
    const card = (text: string) => renderOg(<p style={{ fontSize: "20px" }}>{text}</p>, { width: 300, height: 60 });
    const [small, large] = await Promise.all(["data: <svg", "DATA: <SVG"].map(card));
    expect(small!.bytes).not.toEqual(large!.bytes);
  });
});

describe("og: signed-only createOgHandler, key rotation, coalescing, caps & dev cache", () => {
  test("requires >= 32-byte secret (no unsigned mode) and supports key rotation", async () => {
    expect(() => createOgHandler({ secret: "too-short", render: () => card("No") })).toThrow();

    const signed = await signOgUrl("/_bloodjet/og", { title: "Rotated" }, SECRET_A);
    expect(await verifyOgUrl(signed, [SECRET_B, SECRET_A])).toEqual({ title: "Rotated" });
    const other = await signOgUrl("/_bloodjet/og", { title: "Other" }, SECRET_A);
    const forged = signed.slice(0, signed.indexOf(".")) + other.slice(other.indexOf("."));
    expect(await verifyOgUrl(forged, SECRET_A)).toBeNull();
    expect(await verifyOgUrl(signed, SECRET_B)).toBeNull();
    expect(await verifyOgUrl("/_bloodjet/og/unsigned.png", SECRET_A)).toBeNull();

    const handler = createOgHandler({
      secret: [SECRET_B, SECRET_A],
      width: 400,
      height: 210,
      render: (_req, p) => card(String(p.title ?? "")),
    });

    const ok = await handler(new Request("https://example.com" + signed));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toBe("image/png");
    expect(ok.headers.get("Cache-Control")).toContain("immutable");
    expect(ok.headers.get("Cache-Control")).toContain("no-transform");
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await ok.bytes()).byteLength).toBeGreaterThan(500);

    // HEAD returns empty body with Content-Length
    const head = await handler(new Request("https://example.com" + signed, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("Content-Length"))).toBeGreaterThan(500);
    expect((await head.bytes()).byteLength).toBe(0);

    // Unsigned, wrong method, overly long URL
    expect((await handler(new Request("https://example.com/_bloodjet/og/forged.png"))).status).toBe(403);
    const post = await handler(new Request("https://example.com" + signed, { method: "POST" }));
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
    expect((await handler(new Request("https://example.com/" + "a".repeat(2200) + ".png"))).status).toBe(414);
  });

  test("dev mode disables caching and sends no-cache, no-store", async () => {
    let calls = 0;
    const url = await signOgUrl("/_bloodjet/og", { n: 1 }, SECRET_A);
    const handler = createOgHandler({
      secret: SECRET_A,
      dev: true,
      width: 300,
      height: 150,
      render: () => {
        calls++;
        return card(`Dev ${calls}`);
      },
    });
    const r1 = await handler(new Request("https://example.com" + url));
    const r2 = await handler(new Request("https://example.com" + url));
    expect(r1.headers.get("Cache-Control")).toBe("no-cache, no-store");
    expect(r2.headers.get("Cache-Control")).toBe("no-cache, no-store");
    expect(calls).toBe(2);
  });

  test("coalesces identical concurrent renders, enforces concurrency cap (503) and timeout (504)", async () => {
    let renders = 0;
    const url1 = await signOgUrl("/_bloodjet/og", { id: "same" }, SECRET_A);
    const url2 = await signOgUrl("/_bloodjet/og", { id: "other" }, SECRET_A);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const handler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 1,
      maxQueue: 0,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        renders++;
        await gate;
        return card(String(p.id));
      },
    });

    // 4 identical concurrent requests coalesce to 1 render; 1 distinct request hits 503
    const pSame = Array.from({ length: 4 }, () => handler(new Request("https://example.com" + url1)));
    await Bun.sleep(10);
    const busy = await handler(new Request("https://example.com" + url2));
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");

    release();
    const res = await Promise.all(pSame);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(renders).toBe(1);

    // Timeout -> 504
    const slowUrl = await signOgUrl("/_bloodjet/og", { slow: true }, SECRET_A);
    const slowHandler = createOgHandler({
      secret: SECRET_A,
      timeoutMs: 40,
      width: 300,
      height: 150,
      render: async () => {
        await Bun.sleep(200);
        return card("Too Slow");
      },
    });
    expect((await slowHandler(new Request("https://example.com" + slowUrl))).status).toBe(504);
  });
});

describe("og: full Bloodjet build, astro-paper static paths, disk cache, check & live routes", () => {
  test("static compile emits hashed + custom astro-paper OG paths, passes bloodjet check, recovers corrupted cache", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-site-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const card = (title: string) => (
  <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", padding: "48px", backgroundColor: "#111827", color: "#f9fafb", fontSize: "48px" }}>
    {title}
  </div>
);
const site: Site = {
  origin: "https://blog.example.com",
  meta: { title: "AstroPaper on Bloodjet", description: "Fast blog" },
  og: {
    width: 600,
    height: 315,
    render: (ctx) => card(ctx.title),
    path: (ctx) => (ctx.path === "/" ? "/og.png" : ctx.path.replace(/\\/$/, "") + "/index.png"),
  },
  pages: [
    { path: "/", meta: { title: "Home", description: "Home desc" }, body: <main><h1>Home</h1><a href="/posts/hello/">Hello</a><a href="/no-og/">NoOG</a><a href="/manual/">Manual</a></main> },
    { path: "/posts/hello/", meta: { title: "Hello Post", description: "Post desc" }, body: <main><h1>Hello</h1></main> },
    { path: "/no-og/", og: false, meta: { title: "No OG", description: "Opt out" }, body: <main><h1>No OG</h1></main> },
    { path: "/manual/", meta: { title: "Manual", description: "Manual desc", openGraph: { images: [{ url: "https://cdn.example.com/custom.png" }] } }, body: <main><h1>Manual</h1></main> },
    { path: "/hidden/", meta: { title: "Hidden", description: "Noindex", robots: "noindex" }, body: <main><h1>Hidden</h1></main> },
    { path: "/404", meta: { title: "Not Found" }, body: <main><h1>404</h1></main> },
  ],
};
export default site;
`,
      );

      const out1 = await compile(root);
      expect(out1.has("/og.png")).toBe(true);
      expect(out1.has("/posts/hello/index.png")).toBe(true);

      const homeHtml = await out1.get("/index.html")!.text();
      expect(homeHtml).toContain('property="og:image" content="https://blog.example.com/og.png"');
      expect(homeHtml).toContain('property="og:image:width" content="600"');
      const postHtml = await out1.get("/posts/hello/index.html")!.text();
      expect(postHtml).toContain('property="og:image" content="https://blog.example.com/posts/hello/index.png"');

      // Opt-outs respected
      expect(await out1.get("/no-og/index.html")!.text()).not.toContain('property="og:image"');
      expect(await out1.get("/manual/index.html")!.text()).toContain("https://cdn.example.com/custom.png");
      expect(await out1.get("/hidden/index.html")!.text()).not.toContain('property="og:image"');
      expect(await out1.get("/404.html")!.text()).not.toContain('property="og:image"');

      // Write dist and run bloodjet check -> 0 errors, 0 warnings
      for (const [k, blob] of out1) await Bun.write(join(root, "dist", k), blob);
      const report = await auditSite(root);
      expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
      expect(report.issues.filter((i) => i.severity === "warning")).toEqual([]);

      // Corrupt disk cache file and rebuild -> recovers cleanly without crashing
      const cacheDir = join(root, ".bloodjet-cache/og");
      const cached = readdirSync(cacheDir);
      expect(cached.length).toBe(2);
      writeFileSync(join(cacheDir, cached[0]!), "corrupted-bytes");
      const out2 = await compile(root);
      const pngBytes = await out2.get("/og.png")!.bytes();
      expect(pngBytes[0]).toBe(0x89);
      expect(pngDims(pngBytes)).toEqual({ width: 600, height: 315 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("live routes sign /_bloodjet/og/<token>.png, respect prefix middleware, forward params & skip when unused", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-live-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const site: Site = {
  origin: "https://live.example.com",
  meta: { title: "Live Site" },
  middleware: {
    match: ["/protected", "/café"],
    handle: async () => new Response("Blocked by middleware", { status: 401 }),
  },
  og: {
    secret: ${JSON.stringify(SECRET_A)},
    width: 400,
    height: 210,
    render: (ctx) => (
      <div style={{ width: "100%", height: "100%", display: "flex", backgroundColor: "#111", color: "#fff", fontSize: "32px" }}>
        {ctx.params.slug ?? ctx.title}
      </div>
    ),
  },
  visitor: null, pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    {
      path: "/posts/[slug]/",
      render: (ctx) => ({
        meta: { title: "Post " + ctx.params.slug, description: "x".repeat(2000) },
        body: <main><h1>{ctx.params.slug}</h1></main>,
      }),
    },
    { path: "/café/[id]/", render: () => ({ meta: { title: "For members" }, body: <main><h1>Members</h1></main> }) },
    { path: "/thé/[id]/", render: () => ({ meta: { title: "For all" }, body: <main><h1>All</h1></main> }) },
    {
      path: "/cached/[id]/",
      revalidate: 60,
      render: (ctx) => ({
        meta: { title: "Cached " + ctx.params.id },
        body: <main><h1>{ctx.params.id}</h1></main>,
      }),
    },
  ],
};
export default site;
`,
      );

      const built = await compile(root);
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);

      // Dynamic live page emits signed /_bloodjet/og/<token>.png (and truncates huge descriptions)
      const hit = match(routes, "/posts/hello-world/");
      expect(hit).toBeTruthy();
      const pageRes = await hit!.route.methods.GET!(
        new Request("https://live.example.com/posts/hello-world/"),
        hit!.params,
      );
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      const ogMatch = html.match(/property="og:image" content="https:\/\/live\.example\.com(\/_bloodjet\/og\/[^"]+)"/);
      expect(ogMatch).toBeTruthy();
      const ogPath = ogMatch![1]!;
      expect(ogPath.length).toBeLessThan(2048);

      // Fetching signed OG URL bypasses Site.middleware and returns valid PNG
      const ogMatchRoute = match(routes, ogPath);
      expect(ogMatchRoute).toBeTruthy();
      const ogRes = await ogMatchRoute!.route.methods.GET!(
        new Request("https://live.example.com" + ogPath),
        ogMatchRoute!.params,
      );
      expect(ogRes.status).toBe(200);
      expect(ogRes.headers.get("Content-Type")).toBe("image/png");
      expect((await ogRes.bytes())[0]).toBe(0x89);

      // Middleware sees "/café/5/", the address says "/caf%C3%A9/5/".
      const imageOf = async (path: string) => {
        const found = match(routes, decodeURI(path))!;
        const request = new Request(`https://live.example.com${path}`);
        const page = await (await found.route.methods.GET!(request, found.params)).text();
        return page.match(/property="og:image" content="https:\/\/live\.example\.com([^"]+)"/)?.[1];
      };
      expect(await imageOf("/caf%C3%A9/5/")).toBeUndefined();
      const publicImage = (await imageOf("/th%C3%A9/5/"))!;
      const publicRoute = match(routes, publicImage)!;
      const imageRequest = new Request(`https://live.example.com${publicImage}`);
      expect((await publicRoute.route.methods.GET!(imageRequest, publicRoute.params)).status).toBe(200);

      // Shared revalidate page also forwards params to OG
      const cachedHit = match(routes, "/cached/42/");
      const cachedRes = await cachedHit!.route.methods.GET!(
        new Request("https://live.example.com/cached/42/"),
        cachedHit!.params,
      );
      const cachedHtml = await cachedRes.text();
      const cachedOg = cachedHtml.match(
        /property="og:image" content="https:\/\/live\.example\.com(\/_bloodjet\/og\/[^"]+)"/,
      );
      expect(cachedOg).toBeTruthy();
      const verified = await verifyOgUrl<{ params: Record<string, string> }>(cachedOg![1]!, SECRET_A);
      expect(verified?.params).toEqual({ id: "42" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(testSeeds())(
    "of a page that is kept for each value of its query, only what everybody may see gets an image, BLOODJET_SEED=%d",
    async (seed) => {
      const rand = mulberry32(seed);
      const root = mkdtempSync(join(tmpdir(), "bj-og-views-"));
      const views = ["one", "two", "three", "four", "five"];
      const guarded = [...views.filter(() => rand() < 0.4), "vip"];
      try {
        writeFileSync(
          join(root, "site.tsx"),
          `const shop = { revalidate: 60, cacheQuery: ["view"], render: ({ searchParams: { view = "none" } }) => ({ meta: { title: "Shows " + [view].flat().join(" and ") }, body: <main><h1>Shop</h1></main> }) };
export default {
  origin: "https://deals.example",
  rewrites: [
    { from: "/shop/", to: "/shop/?view=vip", when: { query: { view: "old" } } },
    { from: "/alias/", to: "/shop/" },
    { from: "/to-vip/", to: "/shop/?view=vip" },
  ],
  middleware: { match: ({ searchParams }) => ${JSON.stringify(guarded)}.includes(searchParams.view), handle: (req, _ctx, next) => req.headers.has("x-staff") ? next() : new Response("No", { status: 401 }) },
  og: { secret: ${JSON.stringify(SECRET_A)}, width: 200, height: 105, render: ({ title }) => <div>{title}</div> },
  visitor: null, pages: [{ path: "/", body: <main>Home</main> }, { path: "/shop/", ...shop }],
};`,
        );
        await publish(root, { json: true });
        using server = await start(root, 0);
        const seen = { pictures: 0, guarded: 0 };
        for (let visit = 0; visit < 60; visit++) {
          const query = new URLSearchParams();
          for (let sent = Math.floor(rand() * 3); sent > 0; sent--)
            query.append("view", pick(rand, [...views, "vip", "old"]));
          if (rand() < 0.3) query.append("utm", pick(rand, views));
          const path = `${pick(rand, ["/shop/", "/shop", "/alias/", "/to-vip/"])}?${query}`;
          const isStaff = rand() < 0.6;
          const answer = await fetch(server.url.origin + path, { headers: isStaff ? { "X-Staff": "1" } : {} });
          const html = await answer.text();
          // The rewrite may be for one of two values and not for the other.
          if (answer.status === 400) continue;
          const shown = /<title>Shows ([^<]+)/.exec(html)?.[1]?.split(" and ");
          if (!shown) {
            expect([path, isStaff, answer.status]).toEqual([path, false, 401]);
            continue;
          }
          // The alias shows what the page has for "old", but at the address of that a rewrite leads to what is guarded.
          const isGuarded = shown.some((view) => view === "old" || guarded.includes(view));
          seen[isGuarded ? "guarded" : "pictures"]++;
          expect([path, guarded, shown, html.includes("/_bloodjet/og/")]).toEqual([path, guarded, shown, !isGuarded]);
        }
        expect(Math.min(seen.pictures, seen.guarded)).toBeGreaterThan(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("a live page gets a signed image only in answers that everybody may see", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-private-"));
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `const page = (path, more) => ({ path, render: ({ params }) => ({ meta: { title: "Deal " + params.id }, body: <main><h1>Deal</h1></main> }), ...more });
export default {
  origin: "https://deals.example",
  rewrites: [
    { from: "/for-some/", to: "/gold/shared/", when: { headers: { "x-plan": "gold" } } },
    { from: "/for-some-live/", to: "/deals/8/", when: { headers: { "x-plan": "gold" } } },
    { from: "/on-host/", to: "/deals/9/", when: { host: "localhost" } },
  ],
  middleware: { match: "/admin", handle: (req, _ctx, next) => req.headers.has("x-staff") ? next() : new Response("No", { status: 401 }) },
  og: { secret: ${JSON.stringify(SECRET_A)}, width: 200, height: 105, render: ({ title }) => <div>{title}</div> },
  visitor: null, pages: [
    { path: "/", body: <main><h1>Home</h1></main> },
    page("/deals/[id]/"),
    page("/shared/[id]/", { revalidate: 60 }),
    page("/admin/deals/[id]/"),
    page("/admin/shared/[id]/", { revalidate: 60 }),
    page("/gold/shared/", { revalidate: 60 }),
    { path: "/ask/", revalidate: 60, action: async (request) => ({ said: (await request.formData()).get("text") }),
      render: ({ result }) => ({ meta: { title: result ? "You said " + result.said : "Ask" }, body: <main><h1>Ask</h1></main> }) },
    { path: "/own/", render: () => ({ meta: { title: "Own", openGraph: { images: "/own.png" } }, body: <main><h1>Own</h1></main> }) },
  ],
};`,
      );
      await publish(root, { json: true });
      server = await start(root, 0);
      const { origin } = server.url;
      const imageOf = async (path: string, headers: Record<string, string> = {}, text?: string) => {
        const res = await fetch(origin + path, {
          headers,
          ...(text && { method: "POST", body: new URLSearchParams({ text }) }),
        });
        const html = await res.text();
        expect([res.status, html.includes(`<title>You said ${text}`)]).toEqual([200, !!text]);
        return html.match(/property="og:image" content="https:\/\/deals\.example([^"]+)"/)?.[1];
      };
      const signed = expect.stringContaining("/_bloodjet/og/");
      const session = { Cookie: "theme=dark; sid=alice" };
      expect(await imageOf("/deals/1/")).toEqual(signed);
      expect(await imageOf("/deals/1/", { Cookie: "sid=; __Host-bj_visitor=x" })).toEqual(signed);
      expect(await imageOf("/deals/1/", { Cookie: "__cf_bm=x; AWSALB=x" })).toEqual(signed);
      expect(await imageOf("/deals/1/", session)).toBeUndefined();
      expect(await imageOf("/deals/1/", { Cookie: "CF_Authorization=x" })).toBeUndefined();
      expect(await imageOf("/deals/1/", { Authorization: "Bearer alice" })).toBeUndefined();
      expect(await imageOf("/own/", session)).toBe("/own.png");
      // This page never gets to see a visitor.
      expect(await imageOf("/shared/1/", session)).toEqual(signed);

      expect(await imageOf("/ask/")).toEqual(signed);
      for (const headers of [session, {}])
        expect(await imageOf("/ask/", { Origin: "https://deals.example", ...headers }, "a secret")).toBeUndefined();

      for (const path of ["/admin/deals/1/", "/admin/shared/1/"]) {
        expect(await imageOf(path, { "X-Staff": "1" }), path).toBeUndefined();
      }
      // The cache keeps the page for everybody, so it isn't up to the address that filled it.
      expect(await imageOf("/for-some/", { "X-Plan": "gold" })).toEqual(signed);
      expect(await imageOf("/gold/shared/")).toEqual(signed);
      expect(await imageOf("/for-some-live/", { "X-Plan": "gold" })).toBeUndefined();
      expect(await imageOf("/on-host/", { Host: "localhost" })).toEqual(signed);

      const token = (path: string, route: string) =>
        signOgUrl("/_bloodjet/og", { route, path, title: "Deal 1", params: { id: "1" }, lang: "en" }, SECRET_A);
      const open = async (address: string) => (await fetch(origin + address)).status;
      expect(await open(await token("/deals/1/", "/deals/[id]/"))).toBe(200);
      expect(await open(await token("/admin/deals/1/", "/admin/deals/[id]/"))).toBe(404);
    } finally {
      server?.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installed renderer fills only missing public images and uses the local icon", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-default-og-"));
    try {
      const build = async (icon: boolean) => {
        const dir = join(root, String(icon));
        mkdirSync(join(dir, "node_modules"), { recursive: true });
        await linkDir(join(process.cwd(), "node_modules/@takumi-rs"), join(dir, "node_modules/@takumi-rs"));
        writeFileSync(join(dir, "icon.png"), PNG_1X1);
        writeFileSync(
          join(dir, "site.tsx"),
          `import icon from "./icon.png";
          export default {
          origin: "https://example.org",
          meta: { title: "Journal", icons: ${icon ? "{icon}" : "{}"} },
          pages: [
            { path: "/", meta: { title: "L'été & l'hiver ".repeat(30) }, body: <main>Story</main> },
            { path: "/manual/", meta: { openGraph: { images: ["/cover.png"] } }, body: <main>Cover</main> },
            { path: "/private/", meta: { robots: "noindex" }, body: <main>Private</main> },
            { path: "/skip/", og: false, body: <main>Skip</main> }
          ]
        }`,
        );
        const files = await compile(dir);
        const html = await files.get("/index.html")!.text();
        const url = html.match(/property="og:image" content="https:\/\/example.org([^"]+)"/)?.[1];
        expect(url).toBeDefined();
        expect(await files.get("/manual/index.html")!.text()).toContain("cover.png");
        for (const route of ["skip", "private"])
          expect(await files.get("/" + route + "/index.html")!.text()).not.toContain("og:image");
        const bytes = await files.get(url!)!.bytes();
        expect(pngDims(bytes)).toEqual({ width: 1200, height: 630 });
        return bytes;
      };
      expect(await build(true)).not.toEqual(await build(false));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("site without og does not mount /_bloodjet/og or create cache dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-no-og-"));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
export default {
  meta: { title: "Plain" },
  visitor: null, pages: [{ path: "/", render: () => <main>Plain</main> }],
} satisfies Site;
`,
      );
      const built = await compile(root);
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);
      expect(routes.map((r) => r.path)).toEqual(["/", "/index.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("og: burst queue (50 & 200 cards), stuck-render concurrency cap & missing-glyph warnings", () => {
  test("serves 50 and 200 distinct signed cards at once with 100% 200 OK", async () => {
    const handler = createOgHandler({
      secret: SECRET_A,
      width: 300,
      height: 150,
      render: (_req, p) => card(`Card #${p.i}`),
    });

    for (const count of [50, 200]) {
      const urls = await Promise.all(
        Array.from({ length: count }, (_, i) => signOgUrl("/_bloodjet/og", { count, i }, SECRET_A)),
      );
      const responses = await Promise.all(urls.map((u) => handler(new Request("https://example.com" + u))));
      const statuses = responses.map((r) => r.status);
      expect(statuses.every((s) => s === 200)).toBe(true);
      expect(statuses.length).toBe(count);
      const first = await responses[0]!.bytes();
      const last = await responses[count - 1]!.bytes();
      expect(first[0]).toBe(0x89);
      expect(last[0]).toBe(0x89);
    }
  });

  test("returns 503 only when queue is truly full or wait time expires, and stuck renders never exceed maxConcurrency", async () => {
    let running = 0;
    let peak = 0;
    let releaseStuck!: () => void;
    const stuckGate = new Promise<void>((r) => (releaseStuck = r));

    const handler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 2,
      maxQueue: 2,
      timeoutMs: 60,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        running++;
        peak = Math.max(peak, running);
        try {
          if (p.stuck) await stuckGate;
          return card(String(p.id));
        } finally {
          running--;
        }
      },
    });

    // Start 2 stuck renders (fills maxConcurrency = 2)
    const [uStuck1, uStuck2, uWait1, uWait2, uOverflow, uAfter] = await Promise.all([
      signOgUrl("/_bloodjet/og", { id: "s1", stuck: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "s2", stuck: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "w1" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "w2" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "over" }, SECRET_A),
      signOgUrl("/_bloodjet/og", { id: "after" }, SECRET_A),
    ]);

    const pStuck1 = handler(new Request("https://example.com" + uStuck1));
    const pStuck2 = handler(new Request("https://example.com" + uStuck2));
    await Bun.sleep(10);

    // Fill maxQueue = 2; 5th request overflows queue immediately with 503
    const pWait1 = handler(new Request("https://example.com" + uWait1));
    const pWait2 = handler(new Request("https://example.com" + uWait2));
    await Bun.sleep(5);
    const resOverflow = await handler(new Request("https://example.com" + uOverflow));
    expect(resOverflow.status).toBe(503);
    expect(resOverflow.headers.get("Retry-After")).toBe("5");

    // Stuck renders time out with 504; queued requests time out waiting with 503
    const [rStuck1, rStuck2, rWait1, rWait2] = await Promise.all([pStuck1, pStuck2, pWait1, pWait2]);
    expect(rStuck1.status).toBe(504);
    expect(rStuck2.status).toBe(504);
    expect(rWait1.status).toBe(503);
    expect(rWait1.headers.get("Retry-After")).toBe("5");
    expect(rWait2.status).toBe(503);

    // Even AFTER the 504s returned, the 2 stuck renders still hold their slots -> peak NEVER exceeds 2
    const pWhileStillStuck = await handler(new Request("https://example.com" + uAfter));
    expect(pWhileStillStuck.status).toBe(503);
    expect(peak).toBe(2);

    // Release stuck renders -> wait for native PNG encoding to finish releasing slots (running === 0 only means render() returned)
    releaseStuck();
    const deadline = Date.now() + 3000;
    let recovered = await handler(new Request("https://example.com" + uAfter));
    while (recovered.status === 503 && Date.now() < deadline) {
      await Bun.sleep(25);
      recovered = await handler(new Request("https://example.com" + uAfter));
    }
    expect(recovered.status, "OG handler did not recover to 200 after stuck renders released").toBe(200);
    expect(peak).toBe(2);

    // Also verify a stuck render that throws after timeout still releases its slot cleanly
    let releaseThrow!: () => void;
    const throwGate = new Promise<void>((r) => (releaseThrow = r));
    const throwHandler = createOgHandler({
      secret: SECRET_A,
      maxConcurrency: 1,
      maxQueue: 0,
      timeoutMs: 40,
      width: 300,
      height: 150,
      render: async (_req, p) => {
        if (p.boom) {
          await throwGate;
          throw new Error("stuck boom");
        }
        return card("ok");
      },
    });
    const [uBoom, uOk] = await Promise.all([
      signOgUrl("/_bloodjet/og", { boom: true }, SECRET_A),
      signOgUrl("/_bloodjet/og", { ok: true }, SECRET_A),
    ]);
    const rBoom = await throwHandler(new Request("https://example.com" + uBoom));
    expect(rBoom.status).toBe(504);
    expect((await throwHandler(new Request("https://example.com" + uOk))).status).toBe(503);
    releaseThrow();
    const throwDeadline = Date.now() + 2000;
    let afterThrow = await throwHandler(new Request("https://example.com" + uOk));
    while (afterThrow.status === 503 && Date.now() < throwDeadline) {
      await Bun.sleep(15);
      afterThrow = await throwHandler(new Request("https://example.com" + uOk));
    }
    expect(afterThrow.status, "OG slot leaked after throwing stuck render").toBe(200);
  });

  test("logs actionable missing-glyph warnings at build (per page) and live (once per route) without failing", async () => {
    const root = mkdtempSync(join(tmpdir(), "bj-og-glyph-"));
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    try {
      writeFileSync(
        join(root, "site.tsx"),
        `import type { Site } from ${JSON.stringify(join(process.cwd(), "src/index.tsx"))};
const site: Site = {
  origin: "https://i18n.example.com",
  meta: { title: "I18n" },
  og: {
    secret: ${JSON.stringify(SECRET_A)},
    width: 400,
    height: 210,
    render: (ctx) => (
      <div style={{ width: "100%", height: "100%", display: "flex", backgroundColor: "#111", color: "#fff", fontSize: "36px" }}>
        {ctx.title}
      </div>
    ),
  },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> },
    { path: "/ar/", meta: { title: "مرحبا بالعالم" }, body: <main><h1>AR</h1></main> },
    { path: "/ja/", meta: { title: "こんにちは世界" }, body: <main><h1>JA</h1></main> },
    {
      path: "/posts/[slug]/",
      render: (ctx) => ({
        meta: { title: "مرحبا " + ctx.params.slug },
        body: <main><h1>{ctx.params.slug}</h1></main>,
      }),
    },
  ],
};
export default site;
`,
      );

      // Build succeeds (does not fail by default) and warns for both /ar/ and /ja/ with chars + font hint
      const built = await compile(root);
      expect(built.has("/ar/index.html")).toBe(true);
      expect(built.has("/ja/index.html")).toBe(true);
      expect(warnings.some((w) => w.includes("/ar/") && w.includes("م") && w.includes("site.og.fonts"))).toBe(true);
      expect(warnings.some((w) => w.includes("/ja/") && w.includes("こ") && w.includes("site.og.fonts"))).toBe(true);
      expect(warnings.some((w) => w.includes("[bloodjet/og] /:"))).toBe(false);

      // Live route logs missing-glyph warning ONCE per route across multiple slugs
      warnings.length = 0;
      for (const [k, blob] of built) await Bun.write(join(root, "dist", k), blob);
      const routes = await serverRoutes(root);
      for (const slug of ["one", "two", "three"]) {
        const pageHit = match(routes, `/posts/${slug}/`);
        const pageRes = await pageHit!.route.methods.GET!(
          new Request(`https://i18n.example.com/posts/${slug}/`),
          pageHit!.params,
        );
        const ogPath = (await pageRes.text()).match(
          /property="og:image" content="https:\/\/i18n\.example\.com(\/_bloodjet\/og\/[^"]+)"/,
        )![1]!;
        const ogHit = match(routes, ogPath);
        const ogRes = await ogHit!.route.methods.GET!(new Request("https://i18n.example.com" + ogPath), ogHit!.params);
        expect(ogRes.status).toBe(200);
      }
      const routeWarns = warnings.filter((w) => w.includes("/posts/[slug]"));
      expect(routeWarns.length).toBe(1);
      expect(routeWarns[0]).toContain("م");
      expect(routeWarns[0]).toContain("site.og.fonts");
    } finally {
      console.warn = origWarn;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("og: Site.og works with zero font config and automatically inherits Site.fonts", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { compile } = await import("../src/build/build");
  const root1 = mkdtempSync(join(import.meta.dir, ".og-nofont-"));
  const root2 = mkdtempSync(join(import.meta.dir, ".og-sitefont-"));
  try {
    // 1. Zero font config renders valid non-blank PNG with 0 warnings
    await Bun.write(
      join(root1, "site.tsx"),
      `import type { Site } from "bloodjet";
      export default {
        origin: "https://example.com",
        og: {
          render: ({ title }) => (
            <div style={{ width: "100%", height: "100%", display: "flex", padding: 64, background: "#111", color: "#fff" }}>
              <h1 style={{ fontSize: 64 }}>{title}</h1>
            </div>
          ),
        },
        pages: [{ path: "/", meta: { title: "Same Title — 2026" }, body: <main><h1>Hi</h1></main> }],
      } satisfies Site;`,
    );
    const files1 = await compile(root1);
    const ogKey1 = [...files1.keys()].find((k) => k.startsWith("/_bloodjet/og-") && k.endsWith(".png"));
    expect(ogKey1).toBeDefined();
    expect(files1.get(ogKey1!)!.size).toBeGreaterThan(2000);

    // 2. Site.fonts (localFont) is inherited automatically into Site.og without og.fonts, changing rendered glyphs
    const sysFont = [
      "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
      "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ].find((fp) => Bun.file(fp).size > 0);
    if (sysFont) {
      await Bun.write(join(root2, "brand.ttf"), await Bun.file(sysFont).bytes());
      await Bun.write(
        join(root2, "site.tsx"),
        `import type { Site } from "bloodjet";
        import { localFont } from "bloodjet/fonts";
        const brand = localFont({ src: "./brand.ttf", family: "BrandDisplay" });
        export default {
          origin: "https://example.com",
          fonts: [brand],
          og: {
            render: ({ title }) => (
              <div style={{ width: "100%", height: "100%", display: "flex", padding: 64, background: "#111", color: "#fff", fontFamily: "BrandDisplay" }}>
                <h1 style={{ fontSize: 64 }}>{title}</h1>
              </div>
            ),
          },
          pages: [{ path: "/", meta: { title: "Same Title — 2026" }, body: <main><h1>Hi</h1></main> }],
        } satisfies Site;`,
      );
      const files2 = await compile(root2);
      const ogKey2 = [...files2.keys()].find((k) => k.startsWith("/_bloodjet/og-") && k.endsWith(".png"));
      expect(ogKey2).toBeDefined();
      expect(ogKey2).not.toBe(ogKey1);
      expect(files2.get(ogKey2!)!.size).toBeGreaterThan(2000);
    }
  } finally {
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});

test("the image of a page is drawn with the fonts of that page", async () => {
  const { compile } = await import("../src/build/build");
  const roots: string[] = [];
  const imageOf = async (siteFonts: string, pageFonts: string) => {
    const root = mkdtempSync(join(import.meta.dir, ".og-pagefont-"));
    roots.push(root);
    await Bun.write(join(root, "card.woff2"), Bun.file(resolve(import.meta.dir, "../example/public/hanken.woff2")));
    await Bun.write(
      join(root, "site.tsx"),
      `import { localFont } from "bloodjet/fonts";
      const card = localFont({ src: "./card.woff2", family: "Card" });
      export default {
        origin: "https://example.com",
        ${siteFonts}
        og: { render: ({ title }) => <div style={{ display: "flex", fontFamily: "Card", fontSize: 90 }}>{title}</div> },
        pages: [{ path: "/", ${pageFonts} meta: { title: "Hamburgefonts" }, body: <h1>Home</h1> }],
      };`,
    );
    const files = await compile(root);
    const image = [...files.keys()].find((path) => path.startsWith("/_bloodjet/og-"));
    return Bun.hash(await files.get(image!)!.bytes());
  };
  try {
    const ofPage = await imageOf("", "fonts: [card],");
    expect(ofPage).toBe(await imageOf("fonts: [card],", ""));
    expect(ofPage).not.toBe(await imageOf("", ""));
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("an image follows the content of its font file, not only the path", async () => {
  const root = mkdtempSync(join(import.meta.dir, ".og-fontfile-"));
  const imageWith = async (font: Blob | string) => {
    await Bun.write(join(root, "card.font"), font);
    const files = await compile(root);
    return [...files.keys()].find((path) => path.startsWith("/_bloodjet/og-"));
  };
  try {
    await Bun.write(
      join(root, "site.tsx"),
      `export default {
        origin: "https://example.com",
        og: { fonts: ["./card.font"], render: ({ title }) => <div style={{ display: "flex", fontSize: 90 }}>{title}</div> },
        pages: [{ path: "/", meta: { title: "Hamburgefonts" }, body: <h1>Home</h1> }],
      };`,
    );
    const hanken = Bun.file(resolve(import.meta.dir, "../example/public/hanken.woff2"));
    const image = await imageWith(hanken);
    expect(image).toBeString();
    // The kept image would hide that this file is no font any more.
    await expect(imageWith("no font")).rejects.toThrow();
    expect(await imageWith(hanken)).toBe(image);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a font that can't be read once doesn't stop the images of that page until a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-og-late-font-"));
  try {
    const og = { secret: SECRET_A, fonts: ["./late.woff2"], render: () => <div style={{ display: "flex" }}>Hi</div> };
    writeFileSync(join(root, "site.tsx"), "export default { pages: [] };");
    const site: Site = { og, visitor: null, pages: [{ path: "/", render: () => <h1>Home</h1> }] };
    const manifest = { assets: {}, routes: {} } as unknown as Manifest;
    const { GET } = createSiteOgRoute(
      { ...(await loadSite(root)), site },
      manifest,
      async () => undefined,
      false,
    ).methods;
    const url = `http://localhost${await signOgUrl("/_bloodjet/og", { route: "/", path: "/", title: "Home" }, SECRET_A)}`;
    expect((await GET(new Request(url))).status).not.toBe(200);
    await Bun.write(join(root, "late.woff2"), Bun.file(resolve(import.meta.dir, "../example/public/hanken.woff2")));
    expect((await GET(new Request(url))).status).toBe(200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a card shows only pictures that the site publishes, wherever its server runs", async () => {
  const folder = mkdtempSync(join(tmpdir(), "bj-og-pictures-"));
  const root = join(folder, "site");
  const red = await sharp({ create: { width: 40, height: 40, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  const green = await sharp({ create: { width: 40, height: 40, channels: 3, background: "lime" } })
    .png()
    .toBuffer();
  const outside = join(folder, "outside.png");
  /** Red for what must not be seen, green for what must. A WebP isn't exactly the color that went in. */
  const colorsOf = async (card: Blob | Response) => {
    const pixels = await sharp(await card.bytes())
      .removeAlpha()
      .raw()
      .toBuffer();
    const colors = new Set<string>();
    for (let i = 0; i < pixels.length; i += 3) {
      const [red, green] = [pixels[i]!, pixels[i + 1]!];
      if (Math.abs(red - green) > 150) colors.add(red > green ? "red" : "green");
    }
    return [...colors];
  };
  const redDrawing =
    '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><path fill="red" d="M0 0h9v9H0z"/></svg>';
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await Bun.write(outside, red);
    for (const file of ["private/a.png", "private/b.png", "public/staff/a.png"]) await Bun.write(join(root, file), red);
    for (const file of ["public/logo.png", "photo.png", "art/code.png"]) await Bun.write(join(root, file), green);
    const cut = red.subarray(0, Math.ceil(red.length * 0.8));
    await Bun.write(join(root, "public/cut.png"), cut);
    symlinkSync("../public/staff/a.png", join(root, "private/link.png"));
    const staffPhotos = [
      "/staff/a.png",
      "//staff/a.png",
      "./public//staff/a.png",
      "././public/staff/a.png",
      "public/staff/a.png",
      "/x/../staff/a.png",
    ];
    await Bun.write(
      join(root, "site.tsx"),
      `import photo from "./photo.png";
      import linked from "./private/link.png";
      const staffPhotos = [...${JSON.stringify(staffPhotos)}, linked];
      const card = (src) => <div style={{ display: "flex", width: "100%", height: "100%", background: "#111" }}><img src={src} width={40} height={40} /></div>;
      export default {
        origin: "https://example.com",
        og: { secret: ${JSON.stringify(SECRET_A)}, width: 100, height: 60 },
        middleware: { match: "/staff", handle: () => new Response("No", { status: 401 }) },
        visitor: null, pages: [
          { path: "/", og: false, body: <main>Home</main> },
          ...staffPhotos.map((src, i) => ({ path: "/staff-photo-" + i + "/", og: () => card(src), body: <main>Staff</main> })),
          { path: "/public/", og: () => card("/logo.png"), body: <main>Public</main> },
          { path: "/path/", og: () => card("./art/code.png"), body: <main>Path</main> },
          { path: "/imported/", og: () => card(photo), body: <main>Imported</main> },
          { path: "/cut/", og: () => card("/cut.png"), body: <main>Cut</main> },
          { path: "/lost/", og: () => card("./lost.png"), body: <main>Lost</main> },
          { path: "/[id]/", og: ({ title }) => card(title === "photo" ? photo : title), render: () => <main>Live</main> },
        ],
      };`,
    );
    await publish(root);
    const cardOf = async (page: string) => {
      const html = await Bun.file(join(root, "dist", page, "index.html")).text();
      return Bun.file(join(root, "dist", /property="og:image" content="https:\/\/example.com([^"]+)"/.exec(html)![1]!));
    };
    for (const page of ["public", "imported"]) expect(await colorsOf(await cardOf(page)), page).toEqual(["green"]);
    for (const page of ["path", "lost", "cut", ...[...staffPhotos, "linked"].keys().map((i) => `staff-photo-${i}`)])
      expect(await colorsOf(await cardOf(page)), page).toEqual([]);
    // The second build finds the card of the first one, and still has to say it.
    await publish(root);
    const { issues } = await auditSite(root);
    expect(issues.map(({ detail }) => detail).join("\n")).toContain('The card of /lost/: "./lost.png" isn\'t shown.');

    const dist = [...new Bun.Glob("**/*").scanSync({ cwd: join(root, "dist"), dot: true })];
    const files = new Map(dist.map((name) => [`/${name}`, Bun.file(join(root, "dist", name)) as Blob]));
    const { rawSite: site } = await loadSite(root);
    using onDisk = await start(root, 0);
    using inBinary = await start("", 0, false, { files, site });
    for (const [name, { url }] of Object.entries({ onDisk, inBinary })) {
      const open = async (title: string) => {
        const payload = { route: "/[id]/", path: "/1/", title, params: { id: "1" } };
        const card = await fetch(new URL(await signOgUrl("/_bloodjet/og", payload, SECRET_A), url));
        expect(card.status, `${name} ${title}`).toBe(200);
        return card;
      };
      for (const title of ["/logo.png", "photo"]) {
        const card = await open(title);
        expect(card.headers.get("cache-control"), title).toContain("immutable");
        expect(await colorsOf(card), `${name} ${title}`).toEqual(["green"]);
      }
      for (const title of [
        outside,
        `.${outside}`,
        "./private/a.png",
        "/private/b.png",
        "/../private/a.png",
        "/lost.png",
        "./public/logo.png",
        "/staff/a.png",
        "./public/staff/a.png",
        `data:image/svg+xml,${encodeURIComponent(redDrawing)}`,
        redDrawing,
        "/cut.png",
        `data:image/png;base64,${cut.toString("base64")}`,
      ]) {
        const card = await open(title);
        expect(card.headers.get("cache-control"), title).not.toContain("immutable");
        expect(await colorsOf(card), `${name} ${title}`).toEqual([]);
      }
    }
    const told = warn.mock.calls.flat().join("\n");
    expect(told).toMatch(/The card of \/\[id\]\/: "\.\/private\/a\.png" isn't shown\..*write "\/a\.png"/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 30_000);

test("the reason why a card can't be drawn is for the log, and not for the visitor", async () => {
  const printed: string[] = [];
  using _error = spyOn(console, "error").mockImplementation((text) => void printed.push(String(text)));
  const secret = "0123456789abcdef0123456789abcdef";
  const handler = createOgHandler({
    secret,
    render: () => {
      throw Object.assign(new Error("401 from https://api.example/?key=hunter2"), { status: 401 });
    },
  });
  const answer = await handler(new Request("https://example.com" + (await signOgUrl("/_bloodjet/og", {}, secret))));
  expect([answer.status, await answer.text()]).toEqual([500, "OG failed"]);
  expect(printed).toHaveLength(1);
  expect(printed[0]).toContain("A card could not be drawn: Error: 401 from https://api.example/?key=hunter2");
});

test("a renderer that cannot load skips automatic cards and fails requested ones", async () => {
  const root = mkdtempSync(join(tmpdir(), "bloodjet-og-load-"));
  // A fresh process, because the renderer stays loaded once any other test has used it.
  const build = async (og: string) => {
    await Bun.write(
      root + "/site.tsx",
      `export default { ${og} pages: [{ path: "/", meta: { title: "${root}" }, body: <h1>H</h1> }] };`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Object.defineProperty(process, "platform", { value: "unknown" });
        const { publish } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/build/publish.ts"))});
        await publish(${JSON.stringify(root)});`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return { err, code };
  };
  try {
    mkdirSync(root + "/node_modules");
    for (const name of ["@takumi-rs", "preact"]) {
      linkDir(resolve(import.meta.dir, "../node_modules", name), join(root, "node_modules", name));
    }
    await Bun.write(root + "/tsconfig.json", '{"compilerOptions":{"jsx":"react-jsx","jsxImportSource":"preact"}}');
    const automatic = await build("");
    expect(automatic.code).toBe(0);
    expect(automatic.err).toContain("Built without automatic sharing images");
    expect(await Bun.file(root + "/dist/index.html").text()).not.toContain("og:image");

    const requested = await build("og: {},");
    expect(requested.code).not.toBe(0);
    expect(requested.err).toContain("could not load on unknown-");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createSiteOgBuilder emits disk-backed BunFiles from cache and coalesces identical OG cards", async () => {
  const { createSiteOgBuilder } = await import("../src/render/og");
  const { resolveConfig } = await import("../src/routing/rules");
  const { resolveMetadata } = await import("../src/seo/head");
  const root = mkdtempSync(join(tmpdir(), "bj-og-disk-"));
  try {
    const site = { origin: "https://og.example", meta: { title: "OG Site" } };
    const cfg = resolveConfig(site);
    const files = new Map<string, Blob>();
    const og = createSiteOgBuilder(root, site, cfg, files, root);
    const m1 = resolveMetadata({ layers: [site.meta, { title: "Shared Title" }] });
    const m2 = resolveMetadata({ layers: [site.meta, { title: "Shared Title" }] });
    await Promise.all([
      og.attach({ path: "/a/", body: null }, m1, false, "/a/index.html", false),
      og.attach({ path: "/b/", body: null }, m2, false, "/b/index.html", false),
    ]);
    const ogEntries = [...files.entries()].filter(([k]) => k.includes("/og-"));
    expect(ogEntries.length).toBe(1);
    const [, file] = ogEntries[0]!;
    // Must be a disk-backed BunFile (has .name pointing into .bloodjet-cache/og/), not an in-memory Blob copy.
    expect("name" in file && typeof (file as { name?: string }).name === "string").toBe(true);
    expect((file as unknown as { name: string }).name).toContain(".bloodjet-cache/og/");
    const bytes = await file.bytes();
    expect(bytes[0]).toBe(0x89);

    // Warm build also returns a disk-backed BunFile.
    const files2 = new Map<string, Blob>();
    const og2 = createSiteOgBuilder(root, site, cfg, files2, root);
    const m3 = resolveMetadata({ layers: [site.meta, { title: "Shared Title" }] });
    await og2.attach({ path: "/a/", body: null }, m3, false, "/a/index.html", false);
    const [, warmFile] = [...files2.entries()].find(([k]) => k.includes("/og-"))!;
    expect("name" in warmFile && typeof (warmFile as { name?: string }).name === "string").toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OG build survives read-only .bloodjet-cache/og, serves dist/ after cache deletion, and fails loudly if cache disappears mid-write", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-og-cache-resilience-"));
  const ogCacheDir = join(root, ".bloodjet-cache/og");
  try {
    writeFileSync(
      join(root, "site.tsx"),
      `export default {
        origin: "https://og-res.example",
        og: { width: 400, height: 210 },
        meta: { title: "Resilience" },
        pages: [{ path: "/", meta: { title: "Home" }, body: <main><h1>Home</h1></main> }],
      };`,
    );

    // 1. Read-only .bloodjet-cache/og: falls back to in-memory Blob so publish() still emits a valid PNG.
    mkdirSync(ogCacheDir, { recursive: true });
    chmodSync(ogCacheDir, 0o555);
    await publish(root, { json: true });
    chmodSync(ogCacheDir, 0o755);

    const html1 = await Bun.file(join(root, "dist/index.html")).text();
    const ogUrl = html1.match(
      /property="og:image" content="https:\/\/og-res\.example(\/_bloodjet\/og-[^"]+\.png)"/,
    )?.[1];
    expect(ogUrl).toBeDefined();
    const distPng = await Bun.file(join(root, "dist", ogUrl!)).bytes();
    expect(distPng[0]).toBe(0x89);

    // 2. Normal writable publish() populates .bloodjet-cache/og, then deleting .bloodjet-cache leaves dist/ intact & servable.
    await publish(root, { json: true });
    expect(readdirSync(ogCacheDir).length).toBeGreaterThanOrEqual(1);
    rmSync(join(root, ".bloodjet-cache"), { recursive: true, force: true });
    using srv = await start(root, 0);
    const res = await fetch(new URL(ogUrl!, srv.url));
    expect(res.status).toBe(200);
    const served = new Uint8Array(await res.arrayBuffer());
    expect(served[0]).toBe(0x89);

    // 3. Deleting .bloodjet-cache between compile() and reading the returned BunFile fails loudly (ENOENT), never silently 0-byte.
    const compiled = await compile(root);
    const ogFile = compiled.get(ogUrl!)!;
    expect(ogFile).toBeDefined();
    rmSync(join(root, ".bloodjet-cache"), { recursive: true, force: true });
    await expect(ogFile.bytes()).rejects.toThrow();
  } finally {
    try {
      chmodSync(ogCacheDir, 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("a page with a personal part is served with the picture that the build gave it, and needs no secret", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-og-personal-"));
  try {
    for (const [name, background] of Object.entries({ home: "red", photo: "lime" })) {
      const picture = sharp({ create: { width: 800, height: 400, channels: 3, background } });
      await Bun.write(join(root, `public/${name}.png`), await picture.png().toBuffer());
    }
    await Bun.write(
      join(root, "site.tsx"),
      `import { personal } from "bloodjet";
      const Hello = personal("og-hello", () => <b>Hello you</b>);
      export default { visitor: null,
        origin: "https://example.com",
        og: { width: 100, height: 60 },
        pages: [
          { path: "/", og: false, body: <main><img src="/home.png" alt="" />Home</main> },
          { path: "/card/", meta: { openGraph: {} }, og: () => <div>Card</div>, body: <main><Hello fallback="Hello" /></main> },
          { path: "/photo/", og: false, body: <main><img src="/photo.png" alt="" /><Hello fallback="Hello" /></main> },
        ],
      };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const pictureIn = (html: string) => /property="og:image" content="([^"]+)"/.exec(html)?.[1];
    const pictures: (string | undefined)[] = [];
    for (const page of ["card", "photo"]) {
      const answer = await fetch(new URL(`/${page}/`, server.url));
      const html = await answer.text();
      expect(html, page).toContain("Hello you");
      const picture = pictureIn(html);
      expect(picture, page).toBe(pictureIn(await Bun.file(join(root, "dist", page, "index.html")).text())!);
      expect((await fetch(new URL(new URL(picture!).pathname, server.url))).headers.get("content-type")).toBe(
        "image/png",
      );
      pictures.push(picture);
    }
    expect(new Set([...pictures, pictureIn(await (await fetch(server.url)).text())]).size).toBe(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a card can't read who asks for it first, in its function and in a component, because all others get that one", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-og-visitor-"));
  using logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await Bun.write(
      join(root, "site.tsx"),
      `import { getContext, getRequest } from "bloodjet/server";
      const box = (text) => <div style={{ display: "flex" }}>{text}</div>;
      const Name = () => box(getRequest().headers.get("cookie"));
      const page = (path, og) => ({ path, og, meta: { title: "T", description: "D" }, render: () => <main>Live</main> });
      export default {
        origin: "https://example.com",
        og: { secret: ${JSON.stringify(SECRET_A)} },
        visitor: null,
        pages: [
          { path: "/", og: false, body: <main>Home</main> },
          page("/plain/[id]/", ({ title }) => box(title)),
          page("/context/[id]/", () => box(getContext().cookies.get("name"))),
          page("/component/[id]/", () => <Name />),
        ],
      };`,
    );
    await publish(root);
    using server = await start(root, 0);
    const cardOf = async (path: string) => {
      const html = await (await fetch(new URL(path, server.url))).text();
      const [, address] = /property="og:image" content="https:\/\/example\.com([^"]+)"/.exec(html)!;
      return (await fetch(new URL(address!, server.url), { headers: { Cookie: "name=Ada" } })).status;
    };
    expect(await cardOf("/plain/1/")).toBe(200);
    for (const [path, what] of [
      ["/context/1/", "getContext()"],
      ["/component/1/", "getRequest()"],
    ] as const) {
      logged.mockClear();
      expect(await cardOf(path)).toBeGreaterThanOrEqual(500);
      const told = logged.mock.calls.map((args) => args.map((arg) => Bun.inspect(arg)).join(" ")).join();
      expect(told).toContain(`An og image is drawn once for everybody, so it can't use ${what}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
