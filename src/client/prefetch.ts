import { mayFetchAhead, onMouseRest } from "./link-intent";

export function onIntent(link: HTMLAnchorElement, warm: () => void) {
  let cancel = () => {};
  function run(event?: MouseEvent) {
    cancel();
    if (
      !mayFetchAhead() ||
      link.origin !== location.origin ||
      link.hasAttribute("download") ||
      link.target ||
      (event && (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey))
    )
      return;
    warm();
  }
  link.addEventListener("pointerenter", (e) => {
    if (e.pointerType !== "touch") cancel = onMouseRest(link, run);
  });
  link.addEventListener("pointerleave", () => cancel());
  link.addEventListener("focus", () => {
    if (link.matches(":focus-visible")) run();
  });
  // A touch that turns into a scroll is cancelled before pointerup.
  link.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") run(e);
  });
  link.addEventListener("pointerup", (e) => {
    if (e.pointerType === "touch") run(e);
  });
}
