const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

export const isIdentStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
export const isIdentPart = (code: number) => isIdentStart(code) || (code >= 48 && code <= 57);
export const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 13;

function skipString(src: string, index: number, quote: number): number {
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === quote) return index + 1;
  }
  return index;
}

function skipRegex(src: string, index: number): number {
  let inClass = false;
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === 91) inClass = true;
    else if (code === 93) inClass = false;
    else if (code === 47 && !inClass) {
      for (index++; index < src.length && isIdentPart(src.charCodeAt(index)); index++);
      return index;
    }
  }
  return index;
}

function skipTemplate(src: string, index: number): number {
  for (index++; index < src.length; index++) {
    const code = src.charCodeAt(index);
    if (code === 92) index++;
    else if (code === 96) return index + 1;
    else if (code === 36 && src.charCodeAt(index + 1) === 123) {
      index = skipBalanced(src, index + 1, 123, 125) - 1;
    }
  }
  return index;
}

function canStartRegex(prevToken: string): boolean {
  if (!prevToken) return true;
  const last = prevToken.charCodeAt(prevToken.length - 1);
  if (last === 41 || last === 93 || prevToken === "++" || prevToken === "--") return false;
  if (isIdentStart(prevToken.charCodeAt(0))) return REGEX_PREV_KEYWORDS.has(prevToken);
  return !(last >= 48 && last <= 57) && last !== 34 && last !== 39 && last !== 96;
}

/** Advance past one JS trivia, literal, comment, identifier, or number token; returns null for punctuation. */
export function scanNonPunct(src: string, index: number, limit: number, prevToken: string): [number, string] | null {
  const code = src.charCodeAt(index);
  if (isSpace(code)) return [index + 1, prevToken];
  if (code === 34 || code === 39) return [Math.min(limit, skipString(src, index, code)), '"'];
  if (code === 96) return [Math.min(limit, skipTemplate(src, index)), "`"];
  if (code === 47) {
    const next = src.charCodeAt(index + 1);
    if (next === 47) {
      for (index += 2; index < limit && src.charCodeAt(index) !== 10; index++);
      return [index, prevToken];
    }
    if (next === 42) {
      const end = src.indexOf("*/", index + 2);
      return [end === -1 || end + 2 > limit ? limit : end + 2, prevToken];
    }
    if (canStartRegex(prevToken)) return [Math.min(limit, skipRegex(src, index)), ")"];
  }
  if (isIdentStart(code)) {
    const start = index++;
    while (index < limit && isIdentPart(src.charCodeAt(index))) index++;
    return [index, src.slice(start, index)];
  }
  if (code >= 48 && code <= 57) {
    const start = index++;
    while (index < limit && (isIdentPart(src.charCodeAt(index)) || src.charCodeAt(index) === 46)) index++;
    return [index, src.slice(start, index)];
  }
  if ((code === 43 && src.charCodeAt(index + 1) === 43) || (code === 45 && src.charCodeAt(index + 1) === 45)) {
    return [index + 2, src.slice(index, index + 2)];
  }
  if (code === 61 && src.charCodeAt(index + 1) === 62) {
    return [index + 2, "=>"];
  }
  return null;
}

export function skipBalanced(src: string, index: number, open: number, close: number): number {
  let depth = 0;
  let prevToken = "";
  while (index < src.length) {
    const step = scanNonPunct(src, index, src.length, prevToken);
    if (step) {
      [index, prevToken] = step;
      continue;
    }
    const code = src.charCodeAt(index);
    if (code === open) depth++;
    else if (code === close && --depth === 0) return index + 1;
    prevToken = src[index++];
  }
  return index;
}

export function splitTopLevel(src: string, start: number, end: number): string[] {
  const out: string[] = [];
  const limit = end - 1;
  let index = start + 1;
  let itemStart = index;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let prevToken = "";

  while (index < limit) {
    const step = scanNonPunct(src, index, limit, prevToken);
    if (step) {
      [index, prevToken] = step;
      continue;
    }
    const code = src.charCodeAt(index);
    if (code === 40) parenDepth++;
    else if (code === 41) parenDepth--;
    else if (code === 91) bracketDepth++;
    else if (code === 93) bracketDepth--;
    else if (code === 123) braceDepth++;
    else if (code === 125) braceDepth--;
    else if (code === 44 && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const piece = src.slice(itemStart, index).trim();
      if (piece) out.push(piece);
      itemStart = index + 1;
    }
    prevToken = src[index++];
  }
  const tail = src.slice(itemStart, limit).trim();
  if (tail) out.push(tail);
  return out;
}

export function parseStringLiteral(exprSrc: string): string | null {
  if (exprSrc.length < 2) return null;
  const quote = exprSrc.charCodeAt(0);
  if ((quote !== 34 && quote !== 39) || skipString(exprSrc, 0, quote) !== exprSrc.length) return null;
  let raw = exprSrc;
  if (quote === 39) {
    let inner = "";
    for (let i = 1; i < exprSrc.length - 1; i++) {
      const ch = exprSrc[i];
      if (ch === "\\") {
        const next = exprSrc[++i];
        inner += next === "'" ? "'" : next === '"' ? '\\"' : "\\" + next;
      } else {
        inner += ch === '"' ? '\\"' : ch;
      }
    }
    raw = '"' + inner + '"';
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

type StaticLit = { ok: true; value: string | number | boolean | null | undefined } | { ok: false };

export function parseStaticLiteral(exprSrc: string): StaticLit {
  if (exprSrc === "null") return { ok: true, value: null };
  if (exprSrc === "undefined" || exprSrc === "void 0") return { ok: true, value: undefined };
  if (exprSrc === "true") return { ok: true, value: true };
  if (exprSrc === "false") return { ok: true, value: false };
  const str = parseStringLiteral(exprSrc);
  if (str !== null) return { ok: true, value: str };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(exprSrc)) {
    const num = Number(exprSrc);
    if (Number.isFinite(num)) return { ok: true, value: num };
  }
  return { ok: false };
}

export function parsePropsObject(propsSrc: string): { key: string; valSrc: string }[] | null {
  if (propsSrc === "null" || propsSrc === "undefined" || propsSrc === "void 0") return [];
  if (!propsSrc.startsWith("{") || !propsSrc.endsWith("}")) return null;
  if (skipBalanced(propsSrc, 0, 123, 125) !== propsSrc.length) return null;

  const byKey = new Map<string, string>();
  for (const item of splitTopLevel(propsSrc, 0, propsSrc.length)) {
    if (item.startsWith("...") || item.startsWith("[")) return null;
    let index = 0;
    let key: string | null = null;
    const code = item.charCodeAt(0);
    if (code === 34 || code === 39) {
      index = skipString(item, 0, code);
      key = parseStringLiteral(item.slice(0, index));
    } else if (isIdentStart(code)) {
      while (index < item.length && isIdentPart(item.charCodeAt(index))) index++;
      key = item.slice(0, index);
    } else {
      return null;
    }
    if (key === null) return null;
    while (index < item.length && isSpace(item.charCodeAt(index))) index++;
    const valSrc = index === item.length ? key : item.charCodeAt(index) === 58 ? item.slice(index + 1).trim() : "";
    if (!valSrc) return null;
    byKey.set(key, valSrc);
  }
  return [...byKey].map(([key, valSrc]) => ({ key, valSrc }));
}
