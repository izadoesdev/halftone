import { showOwnFiles } from "./constants";
import { projectState } from "./project-state";
import { sanitizeTerminalLine, writeWarn } from "./terminal";

const MAX_WARNINGS = 256;
const MAX_LENGTH = 400;
const MAX_LOST_ROWS = 10_000;

const toLine = (text: string) => sanitizeTerminalLine(showOwnFiles(text)).slice(0, MAX_LENGTH);

/**
 * Says that a value from data of the site doesn't work. A visitor can have written it, so the site goes on without it,
 * each one is told once, and there is a limit to how many are. `bloodjet check` lists those of the build. Of values with
 * one `topic` only the first is told.
 */
export function warnAboutValue(text: string, topic?: string): void {
  const warnings = projectState().valueWarnings;
  const line = toLine(text);
  const key = topic ?? line;
  if (warnings.size >= MAX_WARNINGS || warnings.has(key)) return;
  warnings.set(key, line);
  writeWarn(`[bloodjet] ${line}`);
  if (warnings.size === MAX_WARNINGS) writeWarn("[bloodjet] More values like these are not reported.");
}

/**
 * Says that a row of data has no page. A visitor can cause any number of warnings and must not hide this one behind them,
 * so each line is told. A server that runs for long forgets what it said and says it again.
 */
export function warnAboutLostRow(text: string): void {
  const { lostRows } = projectState();
  const line = toLine(text);
  if (lostRows.has(line)) return;
  if (lostRows.size >= MAX_LOST_ROWS) lostRows.clear();
  lostRows.add(line);
  writeWarn(`[bloodjet] ${line}`);
}

/** For a picture that isn't shown. A thousand rows can have one each, so it is told once for a folder. */
export function warnAboutPicture(where: string, address: string, problem?: string): void {
  const folder = address.slice(0, address.lastIndexOf("/") + 1);
  const name = address.slice(folder.length);
  const advice = `It names no picture that the site publishes. Put it in public/ and write "/${name}", or import it in the code and use what you imported.`;
  const others = folder && ` Others in "${folder}" aren't listed.`;
  warnAboutValue(`${where}: "${address}" isn't shown. ${problem ?? advice}${others}`, `picture in ${folder}`);
}

/** What `read` makes of a value from data, or undefined and a warning when it can't. */
export function valueOrWarning<T>(where: string, read: () => T, effect: string): T | undefined {
  try {
    return read();
  } catch (error) {
    warnAboutValue(`${where}: ${error instanceof Error ? error.message : error}. ${effect}`);
    return undefined;
  }
}
