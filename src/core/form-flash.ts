import {
  type CookieMapLike,
  clearCookie,
  cookieHeaderContains,
  FORM_FLASH_COOKIE,
  isInsecureDevCookie,
  readFromRequest,
  setCookie,
} from "./cookies";
import { signForBuild, timingSafeEqual } from "./crypto";

/**
 * A form that went well sends the browser on, and the page it leads to gets `ctx.result` for one view. This cookie
 * carries it there. It is signed for that page, so nobody can make a page say that a form went well. A browser takes the
 * name with `__Host-` only from this host itself, so a site beside it can't hand its own cookie to somebody else. Only the
 * browser counts its minute, because the clocks of two servers can differ by more than that.
 */
const cookieName = () => (isInsecureDevCookie() ? FORM_FLASH_COOKIE : `__Host-${FORM_FLASH_COOKIE}`);
const LIFETIME_SECONDS = 60;

function sign(address: string, action: string): string {
  const path = new URL(address, "http://localhost").pathname.replace(/\/$/, "");
  return signForBuild("form", [path, action]);
}

export function setFormFlash(cookies: CookieMapLike, location: string, action: string): void {
  setCookie(cookies, cookieName(), `${sign(location, action)}.${action}`, { maxAge: LIFETIME_SECONDS });
}

/**
 * The result this request brings for its page. A cookie that isn't ours, or is for another page, counts as none.
 * `asked` is the address the visitor sees, which a rewrite leaves as it was.
 */
export function readFormFlash(req: Request, asked = req.url): { ok: true; action?: string } | undefined {
  if (req.method !== "GET" || !cookieHeaderContains(req, FORM_FLASH_COOKIE)) return undefined;
  const [signature = "", action = ""] = (readFromRequest(req, cookieName()) ?? "").split(".");
  if (!timingSafeEqual(signature, sign(asked, action))) return undefined;
  return action ? { ok: true, action } : { ok: true };
}

export const clearFormFlash = (cookies: CookieMapLike): void => clearCookie(cookies, cookieName());
