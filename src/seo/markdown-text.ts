/**
 * Keeps text that goes into Markdown text, whatever it contains. A character only starts something next to certain
 * others, and those may come from another element. So text goes in with its special characters marked, and `finishLine`
 * decides about them once the line is complete. "snake_case", "5 * 3" and "~5 minutes" stay as they are.
 */
const SPECIAL = "\\`*_~[]<&";
// Unicode reserves these for use inside a program.
const FIRST_MARK = 0xfdd0;
const MARK = /[\ufdd0-\ufdef]/;
const MARKS = /[\ufdd0-\ufdef]/g;
const markOf = (char: string) => String.fromCharCode(FIRST_MARK + SPECIAL.indexOf(char));
const unmark = (mark: string) => SPECIAL[mark.charCodeAt(0) - FIRST_MARK]!;
const BACKSLASH = markOf("\\");
const TICK = markOf("`");
const STAR = markOf("*");
const LOW_LINE = markOf("_");
const TILDE = markOf("~");
export const OPEN_BRACKET = markOf("[");
export const CLOSE_BRACKET = markOf("]");
const LESS = markOf("<");
const AND = markOf("&");

/** Goes in front of code, where a line may need a space. */
export const CODE_START = "\ufdee";
/** Parsers make a link of an address in text, and take all characters up to the next space for it, also a backtick. */
const ADDRESS_START = /:\/\/|www\.|@/i;

const NEEDS_READING = /[\r\ufdd0-\ufdef]/;
/**
 * For everything that comes in. Nobody else can write a mark, and `\r` is the end of a line for Markdown too, which would
 * end a block of code before its last line.
 */
export const readText = (text: string): string =>
  NEEDS_READING.test(text) ? text.replace(/\r\n?/g, "\n").replace(MARKS, "\ufffd") : text;

const NEEDS_WORK = /[\\`*_~[\]<&\ufdd0-\ufdef]|[^\S ]| {2}/;

/** Text for a line that `finishLine` completes, on one line. In the label of a link, brackets are escaped right away. */
export function markText(text: string, isInLabel = false): string {
  if (!NEEDS_WORK.test(text)) return text;
  const marked = readText(text)
    .replace(/\s+/g, " ")
    .replace(/[\\`*_~[\]<&]/g, markOf);
  return isInLabel ? marked.replaceAll(OPEN_BRACKET, "\\[").replaceAll(CLOSE_BRACKET, "\\]") : marked;
}

/** What starts something because of the character after it. */
const BY_NEXT = new RegExp(
  [
    `${BACKSLASH}(?=[!-/:-@[-\`{-~\ufdd0-\ufdef\\n]|$)`,
    `${CLOSE_BRACKET}(?=[([${OPEN_BRACKET}])`,
    `${LESS}(?=\\S)`,
    `${AND}(?=(?:#\\d{1,7}|#x[\\da-f]{1,6}|[a-z][a-z\\d]*);)`,
  ].join("|"),
  "gi",
);
/** Ends with the character that starts something. */
const AT_LINE_START = new RegExp(
  `^ *(?:${[
    "#(?=#{0,5}(?:\\s|$))",
    ">",
    `[-+${STAR}](?=\\s|$)`,
    `[-${STAR}${LOW_LINE}](?=[-${STAR}${LOW_LINE} ]*$)`,
    // The line under a heading, or under the first row of a table.
    "[=:|-](?=[=:| -]*$)",
    `${TICK}(?=${TICK}{2})`,
    `${TILDE}(?=${TILDE}{2})`,
    // A task, an alert, or the address of a reference.
    `${OPEN_BRACKET}(?=[ x]${CLOSE_BRACKET}|!|[^${CLOSE_BRACKET}\\n]*(?:${CLOSE_BRACKET}:|\\n|$))`,
    "\\d{1,9}[.)](?=\\s|$)",
  ].join("|")})`,
  "gim",
);
const TICKS = new RegExp(`[\`${TICK}]+`, "g");
const EMPHASIS = new RegExp(`([*_~${STAR}${LOW_LINE}${TILDE}])\\1*`, "g");
const EMPHASIS_CHAR = new RegExp(`[*_~${STAR}${LOW_LINE}${TILDE}]`);
const SPACE = /^\s?$/;
const PUNCTUATION = /[\p{P}\p{S}\ufdd0-\ufdef]/u;

/** Finds text that could begin or end emphasis together with something else on the line. */
function findEmphasis(line: string, isFound: (index: number) => void): void {
  const runs = Array.from(line.matchAll(EMPHASIS), ({ 0: run, index }) => {
    const before = line.charAt(index - 1);
    const after = line.charAt(index + run.length);
    const isText = MARK.test(run);
    const char = isText ? unmark(run[0]!) : run[0]!;
    // The rules of CommonMark: https://spec.commonmark.org/0.31.2/#left-flanking-delimiter-run
    // Parsers differ about "~" and about different characters next to each other, so those always count.
    const isLoose = char === "~";
    const isLeft =
      !SPACE.test(after) && (isLoose || !PUNCTUATION.test(after) || SPACE.test(before) || PUNCTUATION.test(before));
    const isRight =
      !SPACE.test(before) && (isLoose || !PUNCTUATION.test(before) || SPACE.test(after) || PUNCTUATION.test(after));
    const isInWord = char === "_" && isLeft && isRight;
    return {
      index,
      length: run.length,
      char,
      isText,
      isNextToOwn: isText && (before === char || after === char),
      canOpen: (isLeft && (!isInWord || PUNCTUATION.test(before))) || EMPHASIS_CHAR.test(after),
      canClose: (isRight && (!isInWord || PUNCTUATION.test(after))) || EMPHASIS_CHAR.test(before),
    };
  });
  const firstOpen = new Map<string, number>();
  const lastClose = new Map<string, number>();
  for (const { char, index, canOpen, canClose } of runs) {
    if (canOpen && !firstOpen.has(char)) firstOpen.set(char, index);
    if (canClose) lastClose.set(char, index);
  }
  for (const { index, length, char, isText, isNextToOwn, canOpen, canClose } of runs) {
    if (!isText) continue;
    const hasEnd = canOpen && (lastClose.get(char) ?? -1) > index;
    const hasStart = canClose && (firstOpen.get(char) ?? Infinity) < index;
    if (isNextToOwn || hasEnd || hasStart) for (let i = 0; i < length; i++) isFound(index + i);
  }
}

/** Where a line goes: at the start of a paragraph, a list item or a quote, after something else, or in a heading. */
type Place = "start" | "inline" | "heading";

/** Replaces each `CODE_START` with a space if an address goes on right up to it, and else with nothing. */
function placeCode(text: string): string {
  const parts = text.split(CODE_START);
  const last = parts.pop()!;
  return parts.map((part) => (ADDRESS_START.test(part.split(/\s/).at(-1)!) ? `${part} ` : part)).join("") + last;
}

/** Completes a line of Markdown and `markText`, which starts nothing in it. */
export function finishLine(text: string, place: Place = "start"): string {
  const line = text.includes(CODE_START) ? placeCode(text) : text;
  const escaped = new Set<number>();
  if (place === "start" || line.includes("\n")) {
    for (const { 0: start, index } of line.matchAll(AT_LINE_START)) {
      if (place === "start" || index > 0) escaped.add(index + start.length - 1);
    }
  }
  if (place === "heading") {
    // Number signs at the end belong to the heading and don't show.
    const end = /(?:^| )(#+)$/.exec(line);
    if (end) escaped.add(line.length - end[1]!.length);
  }
  if (MARK.test(line)) {
    for (const { index } of line.matchAll(BY_NEXT)) escaped.add(index);
    findEmphasis(line, (index) => escaped.add(index));
    const ticks = [...line.matchAll(TICKS)];
    if (ticks.length > 1)
      for (const { 0: run, index } of ticks)
        for (let i = 0; i < run.length; i++) if (run[i] === TICK) escaped.add(index + i);
  }
  if (!escaped.size) return line.replace(MARKS, unmark);
  let out = "";
  let from = 0;
  const write = (to: number) => (out += line.slice(from, to).replace(MARKS, unmark));
  for (const index of [...escaped].sort((a, b) => a - b)) {
    write(index);
    const char = line[index]!;
    out += char === LESS ? "&lt;" : char === AND ? "&amp;" : `\\${MARK.test(char) ? unmark(char) : char}`;
    from = index + 1;
  }
  write(line.length);
  return out;
}

/** Text as one line of Markdown that shows exactly that text. */
export const escapeMarkdown = (text: string, place?: Place): string => finishLine(markText(text).trim(), place);
