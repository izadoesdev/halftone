import { AsyncLocalStorage } from "node:async_hooks";
import { showOwnFiles } from "./constants";
import { fromElsewhere } from "./elsewhere";
import { writeErr, writeWarn } from "./terminal";

const MAX_ERRORS = 10;
/** Of some errors only so many are printed in a minute, because others may be able to cause one with each request. */
const PRINTED_A_MINUTE = 10;

/** Prints the first errors of each minute and counts the rest. `which` says in the log which errors these are. */
export function printFew(which: string): (print: () => void) => void {
  let minuteStart = Number.NEGATIVE_INFINITY;
  let sinceThen = 0;
  return (print) => {
    const now = performance.now();
    if (now - minuteStart >= 60_000) {
      const left = sinceThen - PRINTED_A_MINUTE;
      if (left > 0) writeWarn(`[bloodjet] ${left} more errors ${which} were not printed.`);
      minuteStart = now;
      sinceThen = 0;
    }
    if (++sinceThen > PRINTED_A_MINUTE) return;
    print();
    if (sinceThen === PRINTED_A_MINUTE)
      writeWarn("[bloodjet] More of them are only counted for the rest of this minute.");
  };
}

const printFromElsewhere = printFew("from elsewhere");

/** Set around work that loads the same pages again and again. It gets the errors instead, and prints each of them once. */
export const errorTaker = new AsyncLocalStorage<(text: string, description: string) => void>();

function describeOne(error: unknown): string {
  if (error === null || typeof error !== "object") return String(error);
  const { name = "Error", message, stack, code } = error as Partial<Error & { code: unknown }>;
  if (typeof message !== "string") return String(stack || error);
  // The errors of Bun's own Redis, S3 and file calls have no stack, and some say what went wrong only in the code.
  let text = stack ?? "";
  if (!text.includes(message)) text = `${name}: ${message}\n${text}`.trimEnd();
  return typeof code === "string" && !text.includes(code) ? `${text}\n  Code: ${code}` : text;
}

/** The error, what caused it, and those it is made of. Any other property can hold a whole request, so none is shown. */
function describe(error: unknown, seen: Set<unknown>): string {
  seen.add(error);
  const isNew = (other: unknown) => other !== undefined && !seen.has(other) && seen.size < MAX_ERRORS;
  let text = "An error that can't be shown as text";
  try {
    text = describeOne(error);
    if (error === null || typeof error !== "object") return text;
    const { cause, errors } = error as { cause?: unknown; errors?: unknown };
    for (const part of Array.isArray(errors) ? errors : [])
      if (isNew(part)) text += `\nOne of its errors: ${describe(part, seen)}`;
    if (isNew(cause)) text += `\nCaused by: ${describe(cause, seen)}`;
  } catch {
    // Code of the site can run when a property is read. What was read before that is still worth printing.
  }
  return text;
}

/**
 * The one way to print an error that Bloodjet did not write itself. It goes to the server's own output and nowhere else.
 * Pass `writeWarn` where the work goes on without what failed. It never throws, since most callers have nobody left to tell.
 */
export function logError(error: unknown, label?: string, write = writeErr): void {
  const description = describe(error, new Set());
  // A visitor can have written a part of it, so no line but the first starts where an entry of the log does.
  const text = showOwnFiles(label ? `${label}: ${description}` : description).replaceAll("\n", "\n  ");
  const take = errorTaker.getStore();
  if (take) return take(text, description);
  if (!fromElsewhere.getStore()) return write(text);
  printFromElsewhere(() => write(text.slice(0, 4000)));
}
