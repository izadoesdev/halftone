/** Warm a local navigation on sustained hover, keyboard focus or a primary press. */
export function onIntent(link: HTMLAnchorElement, warm: () => void) {
  let timer: number;
  const cancel = () => clearTimeout(timer);
  function run(event?: MouseEvent) {
    cancel();
    const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
      .connection;
    if (
      network?.saveData ||
      network?.effectiveType?.endsWith("2g") ||
      link.origin !== location.origin ||
      link.hasAttribute("download") ||
      link.target ||
      (event && (event.button || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey))
    )
      return;
    warm();
  }
  link.addEventListener("pointerenter", (e) => {
    if (e.pointerType !== "touch") timer = window.setTimeout(run, 80);
  });
  link.addEventListener("pointerleave", cancel);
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
