import { own } from "../core/own-document";
import type { EarlyDocument, Start } from "./early-input";

/** On a slow phone the code of a big page takes about six seconds. A tap older than this would come as a surprise. */
const REPLAY_MS = 10_000;

/** What a real tap sends. Menus often open on the first of these, not on the click. */
const TAP = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];

function repeatTap(event: MouseEvent): void {
  const target = event.target as Element;
  const isRecent = performance.now() - event.timeStamp < REPLAY_MS;
  if (!isRecent || !target.isConnected || !target.checkVisibility()) return;
  for (const type of TAP) {
    const Kind = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    target.dispatchEvent(new Kind(type, event));
  }
}

/**
 * An island, or a late part of one, runs now: repeats what the visitor did there before that, once and in order.
 * Whatever the browser did by itself, like following a link or ticking a box, is not done again.
 */
export function repeatEarlyInput(start: Start): void {
  const events = start._bjReplay || [];
  start._bjReplay = 0;
  const early = (document as EarlyDocument)[Symbol.for("bj.early")];
  if (!early) return;
  for (const event of events) {
    const target = event.target as Element;
    // The island runs now, but the part of it around this element may still be on its way.
    const part = early.waitingAround(target);
    if (part) {
      part._bjReplay ||= [];
      part._bjReplay.push(event);
    } else if (event.type === "click") {
      // After the effects of the island, which may add listeners of their own.
      setTimeout(repeatTap, 0, event);
    } else if (event.type === "submit") {
      // A form is sent once, with the button pressed last, however often it was pressed.
      const last = events.findLast((other) => other.type === "submit" && other.target === target);
      if (event !== last) continue;
      setTimeout(() => {
        early.notice.remove();
        const form = own(target as HTMLFormElement);
        if (!form.isConnected) return;
        const { submitter } = event as SubmitEvent;
        // Pressed again, because the handler that sends the form may be on the button.
        if (submitter?.isConnected) submitter.click();
        else form.requestSubmit();
      });
    } else {
      // The field keeps what was typed or ticked, but the component has not heard of it.
      target.dispatchEvent(new Event(event.type, { bubbles: true }));
    }
  }
}
