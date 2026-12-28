// Plain output stays compatible with pipes, NO_COLOR and dumb terminals.
function colorOutput() {
  return !!process.stdout.isTTY && !("NO_COLOR" in process.env) && process.env.TERM !== "dumb";
}
function line(fields: [string, string?][], gap: string, color: boolean, width = process.stdout.columns) {
  if (!color) return fields.map(([text]) => text).join(gap);
  let used = 0;
  return fields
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
export function buildSummary(pages: number, assets: number, elapsed: number, color = colorOutput(), width?: number) {
  return line(
    [
      ["Bloodjet built", crimson],
      [pages + " pages"],
      ["and " + assets + " assets"],
      ["in " + Math.round(elapsed) + " ms", "1"],
    ],
    " ",
    color,
    width,
  );
}
export function serverLine(
  command: "dev" | "start" | "start (blood)",
  url: URL | string,
  processes = 1,
  color = colorOutput(),
  width?: number,
) {
  const fields: [string, string?][] = [
    ["Bloodjet " + command, crimson],
    [String(url), "1;4"],
  ];
  if (processes > 1) fields.push([processes + " processes"]);
  return line(fields, "  ", color, width);
}
