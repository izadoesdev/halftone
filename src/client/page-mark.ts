import { timingOf } from "./timing";
import { PAGE_HEADER, PAGE_TIMING, USUAL_PAGE } from "../core/page-mark";

/**
 * Whether Bloodjet rendered this answer and gave it the same security headers as the open page. Another website can answer
 * with any header it likes, so its answer never counts, also when an address of ours redirected there.
 */
export const fitsOpenPage = (res: Response) =>
  URL.parse(res.url)?.origin === location.origin &&
  res.headers.get(PAGE_HEADER) === (timingOf(PAGE_TIMING) ?? USUAL_PAGE);
