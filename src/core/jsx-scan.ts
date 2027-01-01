const VALUE_PREV_KEYWORDS = new Set([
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
  "default",
  "do",
  "yield",
  "await",
]);

export const isIdentStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code > 160;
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

const CTRL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

export function stepParenToken(code: number, prevToken: string, parenStack: boolean[], ch: string): string {
  if (code === 40) {
    parenStack.push(CTRL_PAREN_KEYWORDS.has(prevToken));
    return ch;
  }
  if (code === 41) {
    return parenStack.pop() ? ")stmt" : ch;
  }
  return ch;
}

/** True when a value comes after this token, so `/` starts a regex and `<` an element. */
function comesValue(prevToken: string): boolean {
  if (!prevToken || prevToken === ")stmt") return true;
  const last = prevToken.charCodeAt(prevToken.length - 1);
  if (last === 41 || last === 93 || prevToken === "++" || prevToken === "--") return false;
  if (isIdentStart(prevToken.charCodeAt(0))) return VALUE_PREV_KEYWORDS.has(prevToken);
  return !(last >= 48 && last <= 57) && last !== 34 && last !== 39 && last !== 96;
}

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
    if (comesValue(prevToken)) return [Math.min(limit, skipRegex(src, index)), ")"];
  }
  // The `!` of TypeScript after a value.
  if (code === 33 && src.charCodeAt(index + 1) !== 61 && !comesValue(prevToken)) return [index + 1, prevToken];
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
  const parenStack: boolean[] = [];
  while (index < src.length) {
    const step = scanNonPunct(src, index, src.length, prevToken);
    if (step) {
      [index, prevToken] = step;
      continue;
    }
    const code = src.charCodeAt(index);
    if (code === open) depth++;
    else if (code === close && --depth === 0) return index + 1;
    prevToken = stepParenToken(code, prevToken, parenStack, src[index++]!);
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
  const parenStack: boolean[] = [];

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
    prevToken = stepParenToken(code, prevToken, parenStack, src[index++]!);
  }
  const tail = src.slice(itemStart, limit).trim();
  if (tail) out.push(tail);
  return out;
}

/** Code of the author: a whole file, or what stands between two braces. */
export type Code = { start: number; end: number; elements: JsxElement[] };

/** An element, with the code and the elements inside it in the order of the source. */
export type JsxElement = { start: number; end: number; gaps: Gap[] };

/** A part of an element that is compiled by itself. Its `id` counts all gaps of a file. */
export type Gap = { id: number; start: number; end: number; value: Code | JsxElement };

function skipBlank(src: string, index: number): number {
  for (;;) {
    if (isSpace(src.charCodeAt(index))) index++;
    else if (src.startsWith("//", index) || src.startsWith("/*", index)) {
      index = scanNonPunct(src, index, src.length, "")![0];
    } else return index;
  }
}

/** Skips a name, also one like `item.name`, `aria-label` or `xlink:href`. */
export function skipName(src: string, index: number): number {
  for (; ; index++) {
    const code = src.charCodeAt(index);
    if (!isIdentPart(code) && code !== 45 && code !== 46 && code !== 58) return index;
  }
}

/** Skips the types in `<List<Item> items={items} />`. */
function skipTypes(src: string, index: number): number {
  for (let depth = 0; index < src.length; ) {
    const step = scanNonPunct(src, index, src.length, "");
    if (step) {
      index = step[0];
      continue;
    }
    const char = src[index++];
    if (char === "<") depth++;
    else if (char === ">" && --depth === 0) return index;
  }
  return index;
}

/**
 * Finds the elements in a file. It goes from the first to the last character once: whether a `<` starts an element is
 * decided there, and an element that can't be read ends it all instead of being tried in another way. So the time it
 * takes grows with the length of the file, however deep elements and braces are nested.
 */
export class SourceReader {
  readonly elements: JsxElement[] = [];
  readonly gaps: Gap[] = [];
  /** What an image names by a path in the project, which means nothing in a page. */
  readonly relativePictures: { index: number; path: string }[] = [];
  private closings: Map<string, number> | undefined;

  constructor(readonly src: string) {}

  read(start: number): Code {
    const code: Code = { start, end: start, elements: [] };
    this.readCode(code, start);
    code.end = this.src.length;
    return code;
  }

  /** Reads up to the `}` that closes the code, or to the end of the file. Returns the index after it. */
  private readCode(code: Code, index: number): number {
    const { src } = this;
    const parenStack: boolean[] = [];
    let prevToken = "";
    let depth = 0;
    while (index < src.length) {
      const next = skipBlank(src, index);
      if (next !== index) {
        index = next;
        continue;
      }
      const char = src[index]!;
      if (char === "}" && depth-- === 0) return index + 1;
      if (char === "{") depth++;
      // The compiler puts code in parentheses, which would make `{a) + (b}` valid.
      if (char === ")" && !parenStack.length) throw cannotRead(index);
      if (char === "`") {
        index = this.readTemplate(code, index + 1);
        prevToken = char;
      } else if (char === "<" && this.isElement(index, prevToken)) {
        const element = this.readElement(index);
        code.elements.push(element);
        index = element.end;
        prevToken = ")";
      } else {
        const step = scanNonPunct(src, index, src.length, prevToken);
        if (step) [index, prevToken] = step;
        else prevToken = stepParenToken(src.charCodeAt(index++), prevToken, parenStack, char);
      }
      code.end = index;
    }
    return index;
  }

  private readTemplate(code: Code, index: number): number {
    const { src } = this;
    while (index < src.length) {
      const char = src[index++];
      if (char === "\\") index++;
      else if (char === "`") return index;
      else if (char === "$" && src[index] === "{") index = this.readCode(code, index + 1);
    }
    return index;
  }

  private readElement(start: number): JsxElement {
    const { src } = this;
    const gaps: Gap[] = [];
    let index = skipName(src, start + 1);
    const name = src.slice(start + 1, index);
    if (name && src[index] === "<") index = skipTypes(src, index);
    for (;;) {
      index = skipBlank(src, index);
      if (src[index] === ">") break;
      if (name && src.startsWith("/>", index)) return this.addElement(start, index + 2, gaps);
      if (src[index] === "{") {
        index = this.readBraces(index, "", gaps);
        continue;
      }
      const nameEnd = skipName(src, index);
      if (nameEnd === index) throw cannotRead(index);
      const attribute = src.slice(index, nameEnd);
      index = skipBlank(src, nameEnd);
      if (src[index] !== "=") continue;
      const value = skipBlank(src, index + 1);
      index = this.readAttribute(value, attribute, gaps);
      if (attribute === "src" && /^(?:img|Image)$/.test(name) && /^["']\.\//.test(src.slice(value, value + 3)))
        this.relativePictures.push({ index: value, path: src.slice(value + 1, index - 1) });
    }
    for (index++; index < src.length; ) {
      const char = src[index];
      if (char === "{") index = this.readBraces(index, "", gaps);
      else if (char !== "<") index++;
      else if (src[index + 1] !== "/") index = this.readInnerElement(index, gaps);
      else {
        const nameStart = skipBlank(src, index + 2);
        const nameEnd = skipName(src, nameStart);
        const end = skipBlank(src, nameEnd);
        if (src[end] !== ">" || src.slice(nameStart, nameEnd) !== name) break;
        return this.addElement(start, end + 1, gaps);
      }
    }
    throw cannotRead(index);
  }

  private readAttribute(index: number, attribute: string, gaps: Gap[]): number {
    const char = this.src[index];
    if (char === "{") return this.readBraces(index, attribute, gaps);
    if (char === "<") return this.readInnerElement(index, gaps);
    const end = char === '"' || char === "'" ? this.src.indexOf(char, index + 1) : -1;
    if (end === -1) throw cannotRead(index);
    return end + 1;
  }

  private readInnerElement(index: number, gaps: Gap[]): number {
    const element = this.readElement(index);
    this.addGap(gaps, element.start, element.end, element);
    return element.end;
  }

  /** Adds what stands in the braces, unless it is a constant or only a comment. */
  private readBraces(open: number, attribute: string, gaps: Gap[]): number {
    const { src } = this;
    let start = skipBlank(src, open + 1);
    if (src.startsWith("...", start)) start = skipBlank(src, start + 3);
    const code: Code = { start, end: start, elements: [] };
    const close = this.readCode(code, start);
    if (code.end === start) return close;
    // Code with an element in it is no constant. All other code is in no gap but this one, so it is read again once.
    if (!code.elements.length && isConstant(src.slice(start, code.end), attribute)) return close;
    this.addGap(gaps, start, code.end, code);
    return close;
  }

  private addGap(gaps: Gap[], start: number, end: number, value: Code | JsxElement): void {
    const gap: Gap = { id: this.gaps.length, start, end, value };
    this.gaps.push(gap);
    gaps.push(gap);
  }

  private addElement(start: number, end: number, gaps: Gap[]): JsxElement {
    const element: JsxElement = { start, end, gaps };
    this.elements.push(element);
    return element;
  }

  /** Whether a `<` starts an element. Otherwise it compares two values or belongs to a type. */
  private isElement(index: number, prevToken: string): boolean {
    const { src } = this;
    const next = src.charCodeAt(index + 1);
    if (!comesValue(prevToken) || (!isIdentStart(next) && next !== 62)) return false;
    const nameEnd = skipName(src, index + 1);
    const name = src.slice(index + 1, nameEnd);
    const after = skipBlank(src, nameEnd);
    // `<T,>(value: T) => value`, `<T extends Item>(item: T) => item` and `<const T,>(value: T) => value`
    if (name === "const" || src[after] === "," || src[after] === "=") return false;
    if (src.startsWith("extends", after) && isSpace(src.charCodeAt(after + 7))) return false;
    // `type Pick = <T>(value: T) => T` looks like `<p>(text)</p>`, but nothing closes it.
    if (src[after] !== ">" || src[skipBlank(src, after + 1)] !== "(") return true;
    return (this.closingTags().get(name) ?? -1) > index;
  }

  /** Where the last closing tag with each name is. */
  private closingTags(): Map<string, number> {
    if (this.closings) return this.closings;
    this.closings = new Map();
    const { src } = this;
    for (let index = src.indexOf("</"); index !== -1; index = src.indexOf("</", index + 2)) {
      const start = skipBlank(src, index + 2);
      this.closings.set(src.slice(start, skipName(src, start)), index);
    }
    return this.closings;
  }
}

const cannotRead = (index: number) => new SyntaxError(`No element can be read at ${index}`);

function isConstant(code: string, attribute: string): boolean {
  if (attribute !== "dangerouslySetInnerHTML") return parseStaticLiteral(code).ok;
  const props = parsePropsObject(code);
  return props?.length === 1 && props[0]!.key === "__html" && parseStaticLiteral(props[0]!.valSrc).ok;
}

export function parseStringLiteral(exprSrc: string): string | null {
  if (exprSrc.length < 2) return null;
  const quote = exprSrc.charCodeAt(0);
  if (quote === 96) {
    const isPlain = !exprSrc.includes("\\") && !exprSrc.includes("${");
    return isPlain && skipTemplate(exprSrc, 0) === exprSrc.length ? exprSrc.slice(1, -1) : null;
  }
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
  if (exprSrc === "true" || exprSrc === "!0") return { ok: true, value: true };
  if (exprSrc === "false" || exprSrc === "!1") return { ok: true, value: false };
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
