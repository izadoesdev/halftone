import { onceFor } from "../core/once";
import { closestWeight } from "./font-file";
import type { FontScript, FontSpec, ResolvedFont } from "./fonts";
import { escapeInlineCss } from "./process";

const TEXT_SCRIPTS: [FontScript, RegExp][] = [
  ["arabic", /[\u0600-\u06ff]/],
  ["hebrew", /[\u0590-\u05ff]/],
  ["cyrillic", /[\u0400-\u04ff]/],
  ["greek", /[\u0370-\u03ff]/],
  ["devanagari", /[\u0900-\u097f]/],
  ["japanese", /[\u3040-\u30ff\u4e00-\u9fff]/],
];

function detectPageScriptAndWeights(
  bodyHtml: string,
  cssText: string,
  lang: string | undefined,
  fromLang: (l?: string) => FontScript,
) {
  const top = bodyHtml.slice(0, 4000);
  const byLang = fromLang(lang);
  const script: FontScript =
    byLang !== "latin" ? byLang : (TEXT_SCRIPTS.find(([, re]) => re.test(top))?.[0] ?? "latin");

  const weights = new Set<number>([400]);
  const cssWeightFor = (tag: string): number | undefined => {
    const m = new RegExp(
      `(?:^|[},\\s])${tag}(?:\\s*,[^{]*)?\\s*\\{[^}]*font-weight\\s*:\\s*(bold|normal|\\d+)`,
      "i",
    ).exec(cssText);
    if (!m) return undefined;
    return m[1]!.toLowerCase() === "bold" ? 700 : m[1]!.toLowerCase() === "normal" ? 400 : Number(m[1]);
  };
  const bodyW = cssWeightFor("body");
  if (bodyW && Number.isFinite(bodyW)) {
    weights.clear();
    weights.add(bodyW);
  }
  const twWeight = (attrs: string) =>
    /\bfont-extrabold\b/.test(attrs)
      ? 800
      : /\bfont-bold\b/.test(attrs)
        ? 700
        : /\bfont-semibold\b/.test(attrs)
          ? 600
          : /\bfont-medium\b/.test(attrs)
            ? 500
            : /\bfont-normal\b/.test(attrs)
              ? 400
              : undefined;
  const seenTags = new Map<string, string>();
  let hasCode = false;
  new HTMLRewriter()
    .on("h1,h2,header,strong,b", {
      element(el) {
        if (!seenTags.has(el.tagName)) seenTags.set(el.tagName, el.getAttribute("class") ?? "");
      },
    })
    .on("code,pre,kbd", {
      element() {
        hasCode = true;
      },
    })
    .transform(top);
  for (const tag of ["h1", "h2", "header", "strong", "b"]) {
    const cls = seenTags.get(tag);
    if (cls === undefined) continue;
    const w = twWeight(cls) ?? cssWeightFor(tag) ?? (tag === "header" ? undefined : 700);
    if (w && Number.isFinite(w)) weights.add(w);
    if (weights.size >= 3) break;
  }
  return { script, weights: [...weights], hasCode };
}

export async function resolvePageFonts(
  specs: readonly FontSpec[],
  options: {
    root: string;
    srcDir: string;
    publicAssetPrefix: string;
    localAssetPrefix: string;
    cache: Map<string, Promise<ResolvedFont>>;
    bodyHtml?: string;
    lang?: string;
    cssText?: string;
  },
) {
  if (!specs.length) return { headHtml: "", preloads: "", fontCss: "", files: new Map<string, Blob>() };
  const { resolveFont, scriptFromLang, weightMatches } = await import("./fonts");
  const seenSpecs = new Set<string>();
  const uniqueSpecs = specs.filter((spec) => !seenSpecs.has(spec.className) && !!seenSpecs.add(spec.className));
  const resolvedFonts = await Promise.all(
    uniqueSpecs.map((spec) => {
      const key = `${spec.className}:${options.publicAssetPrefix}:${options.localAssetPrefix}`;
      return onceFor(options.cache, key, () =>
        resolveFont(spec, {
          root: options.root,
          srcDir: options.srcDir,
          publicPrefix: `${options.publicAssetPrefix}fonts/`,
          localPrefix: `${options.localAssetPrefix}fonts/`,
        }),
      );
    }),
  );

  const needs =
    options.bodyHtml !== undefined
      ? detectPageScriptAndWeights(options.bodyHtml, options.cssText ?? "", options.lang, scriptFromLang)
      : null;
  const anyMatchesScript =
    needs !== null && resolvedFonts.some((f) => f.faces?.some((face) => face.script === needs.script));

  const preloadTags = new Set<string>();
  const cssParts: string[] = [];
  const files = new Map<string, Blob>();
  for (const font of resolvedFonts) {
    cssParts.push(font.css);
    for (const [filePath, bytes] of font.files) {
      files.set(filePath, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: Bun.file(filePath).type }));
    }
    if (!needs || font.hasExplicitPreload || !font.faces?.length) {
      for (const link of font.preloadLinks) {
        preloadTags.add(
          `<link rel="preload" as="font" href="${link.href}" type="${link.type}" crossorigin="anonymous"/>`,
        );
      }
      continue;
    }
    const explicitClass = options.bodyHtml!.includes(font.className);
    const isMono = /\b(?:mono|code)\b/i.test(font.name);
    if (isMono && !needs.hasCode && !explicitClass) continue;
    const coversScript = font.faces.some((f) => f.script === needs.script);
    if (!coversScript && !explicitClass) {
      // Skip non-Latin fonts on Latin pages, and Latin-only fonts when a script-matching font exists
      if (needs.script === "latin" || anyMatchesScript) continue;
    }
    const scriptFaces = coversScript ? font.faces.filter((f) => f.script === needs.script) : font.faces;
    const normalFaces = scriptFaces.filter((f) => f.style === "normal");
    const pool = normalFaces.length ? normalFaces : scriptFaces;
    for (const targetW of needs.weights) {
      const hit =
        pool.find((f) => weightMatches(f.weight, targetW)) ?? (targetW === needs.weights[0] ? pool[0] : undefined);
      if (hit && preloadTags.size < 4) {
        preloadTags.add(`<link rel="preload" as="font" href="${hit.url}" type="${hit.mime}" crossorigin="anonymous"/>`);
      }
    }
  }
  const fontCss = cssParts.length ? escapeInlineCss(cssParts.join("\n")) : "";
  const preloads = [...preloadTags].join("");
  const styleTag = fontCss ? `<style data-bloodjet-fonts>${fontCss}</style>` : "";
  return { headHtml: preloads + styleTag, preloads, fontCss, files };
}

type CssFace = [fam: string, url: string, ext: string, wt: string, style: string, range?: string];
const cssFontCache = new WeakMap<Blob, [CssFace[][], [string, string][], string]>();

const SCRIPT_CODE: Record<FontScript, number> = {
  latin: 97,
  arabic: 0x0627,
  hebrew: 0x05d0,
  cyrillic: 0x0430,
  greek: 0x03b1,
  devanagari: 0x0915,
  japanese: 0x3042,
};

function unicodeRangeHas(rng: string | undefined, code: number): boolean {
  return (
    !rng ||
    rng.split(",").some((part) => {
      const [a, b = a] = part.trim().slice(2).split("-");
      return code >= parseInt(a!.replace(/\?/g, "0"), 16) && code <= parseInt(b!.replace(/\?/g, "f"), 16);
    })
  );
}

function pickBestFace(list: CssFace[], code: number, targetW: number): CssFace {
  const score = ([, , , rw, st, rng]: CssFace) => {
    const wd = Math.abs(targetW - closestWeight(rw, targetW));
    return (unicodeRangeHas(rng, code) ? 0 : 1e4) + (/italic|oblique/i.test(st) ? 1e3 : 0) + wd;
  };
  return list.reduce((a, b) => (score(b) < score(a) ? b : a));
}

function scriptOfUnicodeRange(rng?: string): FontScript {
  if (!rng) return "latin";
  for (const sc of ["arabic", "hebrew", "cyrillic", "greek", "devanagari", "japanese"] as const) {
    if (unicodeRangeHas(rng, SCRIPT_CODE[sc]) && !unicodeRangeHas(rng, 97)) return sc;
  }
  return "latin";
}

async function parseCssFontSheet(
  raw: string,
  blob: Blob,
  key: string,
  files: Map<string, Blob>,
  toLocalKey: (url: string) => string,
  basePath: string,
  existingFontHead: string | undefined,
  fm: typeof import("./fonts"),
): Promise<[CssFace[][], [string, string][], string]> {
  const map = new Map<string, CssFace[]>();
  const haveFb = new Set<string>();
  const clean = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@font-face\s*\{([^}]*)\}/gi, (_, b: string) => {
      const get = (k: string) => new RegExp(`(?:^|;)\\s*${k}\\s*:\\s*([^;]+)`, "i").exec(b)?.[1]?.trim();
      const f = get("font-family")?.replace(/^(['"])(.*)\1$/, "$2");
      if (!f) return "";
      if (/(?:size-adjust|ascent-override|descent-override)/i.test(b)) {
        haveFb.add(f.toLowerCase().replace(/ fallback(?: alt)?$/, ""));
        return "";
      }
      let best: [string, string, number] | undefined;
      for (const [, u, ext] of (get("src") ?? "").matchAll(
        /url\(\s*["']?((?!https?:|data:|\/\/)[^)"'\s?#]+\.(woff2|ttf|otf|woff)(?:[?#][^)"'\s]*)?)["']?\s*\)/gi,
      )) {
        const e = ext!.toLowerCase();
        const pr = "woffotfttfwoff2".indexOf(e);
        if (!best || pr > best[2]) best = [u!, e, pr];
      }
      if (best) {
        const k = f.toLowerCase();
        (map.get(k) ?? map.set(k, []).get(k)!).push([
          f,
          best[0],
          best[1],
          get("font-weight") || "400",
          get("font-style") || "normal",
          get("unicode-range"),
        ]);
      }
      return "";
    })
    .toLowerCase();

  const vals = [...clean.matchAll(/(?:^|[;{])\s*font(?:-family)?\s*:\s*([^;{}]+)/g)].map((m) => m[1]!);
  const fontVars = new Set<string>();
  for (const v of vals) {
    for (const [, vn] of v.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (!fontVars.has(vn!) && fontVars.add(vn!)) {
        const dm = new RegExp(`(?:^|[;{])\\s*${vn}\\s*:\\s*([^;{}]+)`).exec(clean);
        if (dm) vals.push(dm[1]!);
      }
    }
  }

  const fileAt = (url: string) =>
    files.get(toLocalKey(url)) ?? (basePath ? files.get(url.slice(basePath.length)) : undefined);

  const refGroups: CssFace[][] = [];
  const rules: [RegExp, string][] = [];
  const blocks: string[] = [];
  const bad: [string, string][] = [];
  for (const [k, list] of map) {
    const fam = list[0]![0];
    const ef = fam.replace(/\W/g, "\\$&");
    const name = `"${ef}"|'${ef}'|(?<=(?:^|,|\\)\\s|\\d(?:[a-z]+|%)\\s|\\/\\s*[\\d.]+\\s)\\s*)${ef}(?=\\s*(?:[,!]|$))`;
    const hits = vals.filter((v) => new RegExp(name, "i").test(v));
    if (hits.length) refGroups.push(list);
    const fb = fam + " Fallback";
    if (haveFb.has(k) || existingFontHead?.includes(fb)) continue;

    const byScript = new Map<FontScript, CssFace[]>();
    for (const face of list) {
      const sc = scriptOfUnicodeRange(face[5]);
      (byScript.get(sc) ?? byScript.set(sc, []).get(sc)!).push(face);
    }
    const multiScript = byScript.size > 1;
    let hasAlt = false;
    let emitted = false;
    for (const [sc, scList] of byScript) {
      const sample = pickBestFace(scList, SCRIPT_CODE[sc], 400);
      const cu = sample[1].split(/[?#]/, 1)[0]!;
      const fBlob = fileAt(cu);
      if (!fBlob) continue;
      const g = fm.guessSystemFallback(fam, { fallback: hits });
      const ext = fm.extractFontMetrics(await fBlob.bytes(), {
        system: g === "Arial" ? undefined : g,
        script: sc,
        weight: closestWeight(sample[3], 400),
      });
      if (!ext) {
        if (!multiScript || sc === "latin") bad.push([fam, cu]);
        continue;
      }
      emitted = true;
      const ur = multiScript ? sample[5] : undefined;
      blocks.push(fm.formatFallbackFontFace(fb, ext.metrics, ext.locals, ur));
      const bold = pickBestFace(scList, SCRIPT_CODE[sc], 700);
      const boldUrl = bold[1].split(/[?#]/, 1)[0]!;
      const boldFile = !multiScript && fm.isForBoldText(bold[3]) ? fileAt(boldUrl) : undefined;
      if (boldFile) {
        const face = { bytes: await boldFile.bytes(), weight: bold[3], isAlsoRegular: boldUrl === cu };
        blocks.push(fm.formatBoldFallbackFontFace(fb, face, ext.system));
      }
      if (ext.alt) {
        hasAlt = true;
        blocks.push(fm.formatFallbackFontFace(fb + " Alt", ext.alt.metrics, ext.alt.locals, ur));
      }
    }
    if (emitted) {
      const qfb = `'${fb.replace(/'/g, "\\'")}'`;
      rules.push([new RegExp(name, "gi"), hasAlt ? `${qfb},'${(fb + " Alt").replace(/'/g, "\\'")}'` : qfb]);
    }
  }

  let stored = blob;
  if (blocks.length) {
    const rw = raw.replace(
      /@font-face\s*\{[^}]*\}|((?:^|[;{])\s*(font-family|font|--[\w-]+)\s*:\s*)([^;{}]+)/gi,
      (full, p?: string, name?: string, v?: string) => {
        if (!p || !v || (name![0] === "-" && !fontVars.has(name!.toLowerCase()))) return full;
        let next = v;
        for (const [re, fb] of rules) if (!next.includes(fb)) next = next.replace(re, `$&,${fb}`);
        return next === v ? full : p + next;
      },
    );
    files.set(key, (stored = new Blob([blocks.join("") + rw], { type: blob.type })));
  }
  const info: [CssFace[][], [string, string][], string] = [refGroups, bad, clean];
  cssFontCache.set(stored, info);
  return info;
}

const WHOLE_PAGE = new Set(["html", "body", ":root", "*"]);
const CODE_TAGS = new Set(["code", "pre", "kbd", "samp"]);

/**
 * Whether a page uses a font that these CSS selectors apply. A font nobody sees yet would take bandwidth from the ones on
 * screen. A live page has no HTML at build time (`bodyHtml` is empty); it counts on fonts for the page and its plain
 * tags, not on a class or code sample that may never appear.
 */
function showsFont(rules: readonly string[], bodyHtml: string, hasCode: boolean): boolean {
  const all = rules.flatMap((rule) => rule.split(",")).map((selector) => selector.trim());
  if (all.some((selector) => WHOLE_PAGE.has(selector) || (hasCode && CODE_TAGS.has(selector)))) return true;
  const selectors = all.filter((selector) => !CODE_TAGS.has(selector));
  if (!bodyHtml) return selectors.some((selector) => !selector.includes("."));

  let shown = false;
  const page = new HTMLRewriter();
  for (const selector of selectors) {
    try {
      page.on(selector, { element: () => void (shown = true) });
    } catch {
      // HTMLRewriter can't match states such as `:hover`. Then the font may be in use.
      return true;
    }
  }
  page.transform(bodyHtml);
  return shown;
}

function selectCssFontPreloads(
  groups: CssFace[][],
  combinedCss: string,
  needs: { script: FontScript; weights: number[]; hasCode: boolean },
  existingFontHead: string | undefined,
  bodyHtml: string,
): string | undefined {
  const varDefs = new Map<string, string>();
  for (const m of combinedCss.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) varDefs.set(m[1]!, m[2]!);
  const famRules = new Map<string, { sels: string[]; weights: Set<number> }>();
  for (const m of combinedCss.matchAll(/([^{};]+)\{([^}]*)\}/g)) {
    const body = m[2]!;
    const fmMatch = /(?:^|;)\s*font(?:-family)?\s*:\s*([^;]+)/.exec(body);
    if (!fmMatch) continue;
    let expanded = fmMatch[1]!;
    for (const [, vn] of expanded.matchAll(/var\(\s*(--[\w-]+)/g)) expanded += "," + (varDefs.get(vn!) ?? "");
    const wm = /(?:^|;)\s*font-weight\s*:\s*(bold|normal|\d+)/.exec(body)?.[1];
    const rw = wm === "bold" ? 700 : wm === "normal" ? 400 : wm ? Number(wm) : undefined;
    for (const list of groups) {
      const k = list[0]![0].toLowerCase();
      if (!expanded.includes(k)) continue;
      const rec = famRules.get(k) ?? famRules.set(k, { sels: [], weights: new Set() }).get(k)!;
      rec.sels.push(m[1]!.trim());
      if (rw && Number.isFinite(rw)) rec.weights.add(rw);
    }
  }

  const code = SCRIPT_CODE[needs.script];
  const links = new Set<string>();
  const cap = Math.min(4, Math.max(2, needs.weights.length));
  for (const list of groups) {
    const fam = list[0]![0];
    const rec = famRules.get(fam.toLowerCase());
    // No rule names this font, so all there is to go by is its own name.
    const unnamedCodeFont = !rec && !!bodyHtml && !needs.hasCode && /\b(?:mono|code)\b/i.test(fam);
    if (unnamedCodeFont || (rec && !showsFont(rec.sels, bodyHtml, needs.hasCode))) continue;

    let famWeights = needs.weights;
    if (rec?.sels.length && bodyHtml) {
      const wSet = new Set<number>(rec.weights);
      const onBody = rec.sels.some((sl) => /(?:^|,|\s)(?:html|body|:root)(?:$|[\s,.[])/.test(sl));
      const onHeading = rec.sels.some((sl) => /(?:^|,|\s)(?:h[1-3]|strong|b)(?:$|[\s,.[])/.test(sl));
      if (onBody) for (const w of needs.weights) wSet.add(w);
      else if (onHeading && !wSet.size) wSet.add(needs.weights.find((w) => w >= 600) ?? 700);
      famWeights = wSet.size ? [...wSet] : [400];
    }
    for (const w of famWeights) {
      const [, u, ext] = pickBestFace(list, code, w);
      if (!existingFontHead?.includes(u)) {
        links.add(`<link rel="preload" as="font" href="${u}" type="font/${ext}" crossorigin="anonymous"/>`);
        if (links.size >= cap) break;
      }
    }
    if (links.size >= cap) break;
  }
  return links.size ? (existingFontHead ?? "") + [...links].join("") : existingFontHead;
}

export async function enhancePageCssFonts(
  urls: readonly string[],
  files: Map<string, Blob>,
  toLocalKey: (url: string) => string,
  lang: string | undefined,
  basePath: string,
  existingFontHead: string | undefined,
  unmeasured: Map<string, string>,
  bodyHtml = "",
): Promise<string | undefined> {
  let fm: typeof import("./fonts") | undefined;
  const groups: CssFace[][] = [];
  let combinedCss = "";
  for (const url of urls) {
    const key = toLocalKey(url);
    const blob = files.get(key);
    if (!blob) continue;
    let info = cssFontCache.get(blob);
    if (!info) {
      const raw = await blob.text();
      if (!raw.includes("@font-face")) continue;
      fm ??= await import("./fonts");
      info = await parseCssFontSheet(raw, blob, key, files, toLocalKey, basePath, existingFontHead, fm);
    }
    groups.push(...info[0]);
    combinedCss += info[2];
    for (const [f, h] of info[1]) unmeasured.set(f, h);
  }
  if (!groups.length) return existingFontHead;
  const needs = detectPageScriptAndWeights(
    bodyHtml,
    combinedCss,
    lang,
    (fm ??= await import("./fonts")).scriptFromLang,
  );
  return selectCssFontPreloads(groups, combinedCss, needs, existingFontHead, bodyHtml);
}
