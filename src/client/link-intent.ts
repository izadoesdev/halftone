/** A mouse that comes to rest on a link is about to press it. SvelteKit waits as long. */
const REST_MS = 20;
/** So is one that is still on the link by now, even if it keeps moving. One that only crosses it has left. */
const STAY_MS = 65;

/** Runs `warm` once the mouse that just came onto `link` rests or stays there. The result stops waiting for that. */
export function onMouseRest(link: Element, warm: () => void): () => void {
  let rest: number;
  const waitForRest = () => {
    clearTimeout(rest);
    rest = window.setTimeout(run, REST_MS);
  };
  const stay = window.setTimeout(run, STAY_MS);
  const stop = () => {
    clearTimeout(rest);
    clearTimeout(stay);
    link.removeEventListener("pointermove", waitForRest);
  };
  function run() {
    stop();
    warm();
  }
  link.addEventListener("pointermove", waitForRest);
  waitForRest();
  return stop;
}

/** Whether the visitor's connection may carry pages nobody has asked for yet. */
export function mayFetchAhead(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
  return !connection?.saveData && !connection?.effectiveType?.endsWith("2g");
}
