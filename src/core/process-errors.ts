import { logError, printFew } from "./log-error";

type Report = (error: unknown) => void;

const printUncaught = printFew("that nobody caught");

export const logProcessError = (error: unknown, label = "[bloodjet] Nobody caught this error"): void =>
  printUncaught(() => logError(error, label));

/** One for each server that runs in this process. */
const reports: Report[] = [];

/** Whether visitors depend on this process. A build isn't a server, and may take as long as it needs. */
export const isServing = () => reports.length > 0;

function reportToAll(error: unknown): void {
  for (const report of new Set(reports)) {
    try {
      report(error);
    } catch {
      // An error in here would end the process after all.
      logProcessError(error);
    }
  }
}

/**
 * Keeps this process alive when site code throws where nobody catches it: in a timer, in a promise that nobody waits for,
 * or in a stream whose visitor hung up. Bun and Node end the process then, as nobody knows what was left undone. For a
 * server that means one visitor can cut off all others, so like Next it reports the error and goes on.
 *
 * Only for a server that has started. Before that the error has to end the process, or something that is broken would seem
 * to run. What the site itself does with such errors still happens, and may end the process.
 *
 * Returns what ends it again.
 */
export function surviveErrors(report: Report = logProcessError): () => void {
  if (reports.push(report) === 1) {
    process.on("uncaughtException", reportToAll);
    process.on("unhandledRejection", reportToAll);
  }
  return () => {
    const index = reports.indexOf(report);
    if (index >= 0) reports.splice(index, 1);
    if (reports.length) return;
    process.off("uncaughtException", reportToAll);
    process.off("unhandledRejection", reportToAll);
  };
}
