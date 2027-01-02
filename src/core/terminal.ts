import { fromElsewhere } from "./elsewhere";

// Plain output stays compatible with pipes, NO_COLOR and dumb terminals.
const ANSI_ESC_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
// The last ones are other line breaks, and marks that turn the order of the letters around.
const CTRL_INLINE_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const CTRL_MULTILINE_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Strip ANSI escape sequences and control characters from untrusted paths/values printed to a terminal. */
export function sanitizeTerminalLine(text: string): string {
  return text.replace(ANSI_ESC_RE, "").replace(CTRL_INLINE_RE, "");
}

/** Strip ANSI escape sequences and non-newline/tab control characters from multi-line terminal output. */
export function sanitizeTerminalText(text: string): string {
  return text.replace(ANSI_ESC_RE, "").replace(CTRL_MULTILINE_RE, "");
}

/** Each line, so that none of a visitor on another device or website can pass for one of ours. */
const markOrigin = (text: string): string =>
  fromElsewhere.getStore() ? text.replace(/^/gm, "[from elsewhere] ") : text;

// Nothing is printed in another way, so nobody has to think of who caused it.
const printable = (text: string): string => markOrigin(sanitizeTerminalText(text));

export const writeOut = (text: string): void => console.log(printable(text));
export const writeErr = (text: string): void => console.error(printable(text));
export const writeWarn = (text: string): void => console.warn(printable(text));
export const writeJson = (value: unknown): void => console.log(sanitizeTerminalText(JSON.stringify(value)));
/** Write output already formatted & sanitized by buildLine/serverLine. */
export const writeStyled = (text: string): void => console.log(markOrigin(text));

/** `1 page`, `2 pages`. */
export const countOf = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function colorOutput() {
  return !!process.stdout.isTTY && !("NO_COLOR" in process.env) && process.env.TERM !== "dumb";
}
function line(fields: [string, string?][], gap: string, color: boolean, width = process.stdout.columns) {
  const cleanFields = fields.map(([text, code]): [string, string?] => [sanitizeTerminalLine(text), code]);
  if (!color) return cleanFields.map(([text]) => text).join(gap);
  let used = 0;
  return cleanFields
    .map(([text, code], i) => {
      const size = Bun.stringWidth(text);
      const wrap = i > 0 && used + gap.length + size > width;
      const space = wrap ? "\n  " : i ? gap : "";
      used = (wrap ? 2 : used + space.length) + size;
      return space + (code ? "\x1b[" + code + "m" + text + "\x1b[0m" : text);
    })
    .join("");
}
const crimson = "1;38;5;204";

export function buildLine(
  path: string,
  html: number,
  js: number,
  transfer: number,
  color = colorOutput(),
  width?: number,
  upTo = false,
) {
  return line(
    [
      ["  " + path, crimson],
      ["HTML " + html + " B"],
      [(upTo ? "initial JS up to " : "initial JS ") + js + " B", js ? "1" : "38;5;114"],
      ["local transfer " + transfer + " B"],
    ],
    "   ",
    color,
    width,
  );
}
export function serverLine(
  command: "dev" | "start" | "start (blood)",
  url: URL | string,
  processes = 1,
  color = colorOutput(),
) {
  const fields: [string, string?][] = [
    ["Bloodjet " + command, crimson],
    [String(url), "1;4"],
  ];
  if (processes > 1) fields.push([processes + " processes"]);
  return line(fields, "  ", color);
}
