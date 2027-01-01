import { options } from "preact";

/** What a visitor does on purpose. The effects of such an update go first, as in React. */
const ACTIONS = "click input change submit keydown keyup pointerdown pointerup mousedown mouseup".split(" ");

declare const scheduler: { postTask(task: () => void, options: { priority: "user-blocking" }): Promise<void> };

/**
 * An older browser has no scheduler. A frame or an element of that name in the page then takes its place, and even
 * looking into a frame of another site throws. Only what the browser or a script put there is the window's own.
 */
const hasScheduler = () => Object.hasOwn(globalThis, "scheduler") && typeof scheduler.postTask === "function";

/**
 * Preact holds useEffect back until a frame after the update. A chart that draws, measures and draws again then needs a
 * frame for every step. Like React, this runs effects as soon as the update is done.
 *
 * A click that loads data sends its request from an effect. That effect does not wait behind timers that were due before
 * it. Only the visitor's own update goes ahead like this: if every effect did, a row of them would hold up the screen.
 */
export function runEffectsAfterUpdate(): void {
  if (options.requestAnimationFrame) return;
  const channel = new MessageChannel();
  let runEffects: (() => void) | undefined;
  channel.port1.onmessage = () => runEffects?.();
  options.requestAnimationFrame = (flush: () => void) => {
    runEffects = flush;
    const { event } = globalThis as { event?: Event };
    const isAction = event !== undefined && ACTIONS.includes(event.type);
    if (isAction && hasScheduler()) scheduler.postTask(flush, { priority: "user-blocking" }).catch(reportError);
    else channel.port2.postMessage(0);
  };
}
