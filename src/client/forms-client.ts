import { own, parsePage } from "../core/own-document";
import { ownGlobal } from "../core/own-global";
import { withoutShared } from "../core/form-address";
import type { ActionBrand, FormValues } from "../core/constants";
import { safeHref } from "../core/redirect";
import { leavePage } from "../core/leave-page";
import { BUILD_HEADER, PARTS_HEADER } from "../core/page-mark";
import { clearNotSent, FIRST_ERROR, giveKey, renewToken, showNotSent, signForPage } from "./form-send";
import { sendInFull } from "./handle-move";
import { type OpenedPart, partsOf, readInParts } from "./late-parts";
import { fitsOpenPage } from "./page-mark";
import { askForPage, type PageAnswer } from "./ask-for-page";

export type ActionInput<A> = A extends ActionBrand<infer I, unknown> ? I : unknown;
export type ActionOutput<A> = A extends ActionBrand<unknown, infer O> ? O : unknown;
export type ActionCallResult<T = unknown> =
  | { ok: true; status: number; data: T; action?: string; redirect?: string }
  | {
      ok: false;
      status: number;
      action?: string;
      errors: Record<string, string[]>;
      formErrors: string[];
      values: FormValues;
    };

export interface CallActionOptions {
  headers?: HeadersInit;
  signal?: AbortSignal;
}

export interface EnhanceFormOptions<T = unknown> {
  onPending?: (pending: boolean, formData?: FormData) => void;
  onOptimistic?: (formData: FormData, submitter: HTMLElement | null) => void | (() => void);
  onResult?: (result: ActionCallResult<T>, form: HTMLFormElement) => void;
  onRedirect?: (url: string) => void;
}

const isJson = (res: Response) => !!res.headers.get("content-type")?.includes("application/json");
/** A body that nobody reads keeps its connection, and a browser has only six for a site without HTTP/2. */
const letGo = (res: Response) => void res.body?.cancel().catch(() => {});
const busyForms = new WeakSet<HTMLFormElement>();
const hasBlob = (input: unknown) =>
  Object.values(input ?? {})
    .flat()
    .some((value) => value instanceof Blob);

function toFormData(obj: Record<string, unknown>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    for (const x of Array.isArray(v) ? v : [v]) {
      fd.append(Array.isArray(v) && !k.endsWith("[]") ? `${k}[]` : k, x instanceof Blob ? x : String(x));
    }
  }
  return fd;
}

export async function callAction<A>(
  url: string,
  input: ActionInput<A> | FormData,
  opts?: CallActionOptions,
): Promise<ActionCallResult<ActionOutput<A>>> {
  const headers = new Headers(opts?.headers);
  headers.set("Accept", "application/json");
  if (input instanceof FormData) signForPage(input);

  const body: BodyInit =
    input instanceof FormData
      ? input
      : hasBlob(input)
        ? toFormData(input as Record<string, unknown>)
        : (headers.set("Content-Type", "application/json"), JSON.stringify(input));

  const fail = (status: number, msg: string): ActionCallResult<ActionOutput<A>> => ({
    ok: false,
    status,
    errors: {},
    formErrors: [msg],
    values: {},
  });

  return askForPage(async (ask) => {
    try {
      const { res, isRefused, mayUse } = await ask(url, { method: "POST", body, headers, signal: opts?.signal });
      if (isRefused) return fail(409, "Not sent, because somebody else signed in or out");
      if (res.redirected || !isJson(res)) letGo(res);
      let answer = isJson(res) && !res.redirected ? await res.json().catch(() => undefined) : null;
      if (!mayUse()) return fail(409, "Nobody gets the answer, because somebody else signed in or out");
      if (answer === undefined && res.ok) throw new Error("The answer broke off");
      if (typeof answer?.ok !== "boolean") {
        if (!res.ok && !res.redirected) {
          const message = answer?.message;
          return fail(
            res.status,
            typeof message === "string" ? message : res.statusText || `Request failed (${res.status})`,
          );
        }
        answer = { ok: true, data: answer ?? undefined, redirect: res.redirected ? res.url : undefined };
      }
      if (!answer.ok) {
        const { errors, formErrors, values, action, status } = answer;
        return {
          ok: false,
          status: status || res.status,
          action,
          errors: errors ?? {},
          formErrors: formErrors ?? [],
          values: values ?? {},
        };
      }
      if (body instanceof FormData) renewToken(body);
      return { ...answer, status: res.status };
    } catch (e) {
      return fail(0, e instanceof Error ? e.message : "Network error");
    }
  });
}

/** Moves to the first error. Names are for an answer without HTML, where no field is marked. */
function focusError(form: HTMLFormElement, errors: object = {}) {
  const refused = Object.keys(errors).map((name) => `[name="${CSS.escape(name)}"]`);
  const target = own(form).querySelector<HTMLElement>([FIRST_ERROR, ...refused].join());
  if (!target) return;
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
    target.tabIndex = -1;
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  target.focus();
}

const attributeOf = (element: Element, name: string) => own(element).getAttribute(name) ?? "";
/** For a page of `own`. */
const queryAll = (page: Document, selector: string) => [...page.querySelectorAll(selector)];
const titleOf = (page: Document) => queryAll(page, "title")[0]?.textContent;

/**
 * The form in the answer that is this one: with the same id, or else sent to the same address. Forms that share that,
 * such as one per row, are told apart by their order as long as there are as many. Anything else would be a guess.
 */
function sameFormIn(answer: Document, form: HTMLFormElement, answerUrl: string) {
  const answerBase = URL.parse(answerUrl)?.pathname === location.pathname ? location.href : answerUrl;
  const identify = (other: Element, base: string) =>
    attributeOf(other, "id") || URL.parse(withoutShared(attributeOf(other, "action")), base)?.href;
  const identity = identify(form, location.href);
  const formsLikeThis = (page: Document, base: string) =>
    queryAll(page, "form").filter((other) => identify(other, base) === identity);
  const here = formsLikeThis(own(document), location.href);
  const there = formsLikeThis(answer, answerBase);
  return here.length === there.length ? there[here.indexOf(form)] : undefined;
}

function unmountIslands(root: ParentNode) {
  const run = (n: Node) => {
    const u = (n as { _bjUnmount?: (() => void) | 0 })._bjUnmount;
    if (typeof u === "function") u();
  };
  const w = Document.prototype.createTreeWalker.call(document, root, 128);
  for (let n: Node | null; (n = w.nextNode()); ) run(n);
  own(root).querySelectorAll("[data-bj-e],[data-e]").forEach(run);
}

export function enhanceForm<T = unknown>(
  root: HTMLFormElement | ParentNode = document,
  opts?: EnhanceFormOptions<T>,
): () => void {
  const isSingle = root instanceof HTMLFormElement;
  const onSubmit = async (e: Event) => {
    const se = e as SubmitEvent;
    const form = isSingle ? root : se.target instanceof HTMLFormElement ? se.target : null;
    if (!form || se.defaultPrevented) return;
    if (!isSingle && (attributeOf(form, "method") || "get").toLowerCase() === "get") return;
    const sub = se.submitter as HTMLButtonElement | null;
    const target = (sub && attributeOf(sub, "formaction")) || attributeOf(form, "action") || location.href;
    // A <base> in the page changes where an address leads. What another website answers can't go into this page.
    const { protocol, origin } = URL.parse(target, Reflect.get(Node.prototype, "baseURI", document)) ?? {};
    if (/^https?:$/.test(protocol ?? "") && origin !== location.origin) return;
    if (busyForms.has(form)) return se.preventDefault();
    se.preventDefault();
    busyForms.add(form);
    clearNotSent(form);

    const fd = new FormData(form, sub);
    giveKey(form, fd);
    // The same as when Site.navigation sends the form.
    if (sub) sub.disabled = true;
    own(form).dataset.bjPending = "";
    own(form).ariaBusy = "true";
    opts?.onPending?.(true, fd);

    const unlock = () => {
      busyForms.delete(form);
      delete own(form).dataset.bjPending;
      own(form).ariaBusy = null;
      if (sub) sub.disabled = false;
      opts?.onPending?.(false, fd);
    };

    const undo = opts?.onOptimistic?.(fd, sub);
    const rollback = () => typeof undo === "function" && undo();
    // It may have been saved, so the form keeps its token: sending it again can't save twice.
    const loseAnswer = ({ ok, status }: Response) => {
      if (ok) rollback();
      showNotSent(form, status);
    };
    const nav = ownGlobal<{ push: (href: string) => Promise<void>; invalidate?: () => void }>("__bloodjetNav");
    let navigating = false;
    const waitForReturn = () => {
      navigating = true;
      window.addEventListener("pageshow", unlock, { once: true });
    };
    /** Without `answer` the caller has just asked whether it may be used. */
    const go = (url: string, answer?: PageAnswer) => {
      if (answer && !answer.mayUse()) return loseAnswer(answer.res);
      nav?.invalidate?.();
      renewToken(fd);
      if (!safeHref(url, location.href)) return;
      if (opts?.onRedirect) {
        opts.onRedirect(url);
        return;
      }
      if (nav) {
        navigating = true;
        void nav.push(url).finally(unlock);
      } else {
        waitForReturn();
        leavePage(url, target);
      }
    };

    try {
      if (opts?.onResult) {
        const res = await callAction<ActionBrand<FormData, T>>(target, fd);
        if (!res.ok) rollback();
        else if (res.redirect) go(res.redirect);
        else nav?.invalidate?.();
        opts.onResult(res, form);
        if (!res.ok) focusError(form, res.errors);
        return;
      }
      await askForPage(async (ask) => {
        const headers = { "X-Bloodjet-Form": "html", [PARTS_HEADER]: "0", Accept: "text/html" };
        const sent = await ask(target, { method: "POST", body: fd, headers }).catch(() => null);
        if (!sent?.res.ok) rollback();
        if (!sent || sent.isRefused) return showNotSent(form, sent?.res.status);
        const { res, mayUse } = sent;
        if (res.status === 204 && res.headers.has(BUILD_HEADER)) {
          // The page changed since it was opened and nothing has run. What the browser sends itself is never refused so.
          rollback();
          if (!mayUse()) return showNotSent(form, 409);
          if (!nav) waitForReturn();
          return sendInFull(target, fd);
        }
        if (isJson(res)) {
          const answer = await res.json().catch(() => undefined);
          if (answer === undefined || !mayUse()) return loseAnswer(res);
          if (answer?.redirect) go(answer.redirect, sent);
          else if (res.ok) renewToken(fd);
          else showNotSent(form, res.status);
          return;
        }
        if (!fitsOpenPage(res)) {
          letGo(res);
          return res.ok ? go(res.url, sent) : showNotSent(form, res.status);
        }
        // A page for whoever this answer signs in doesn't fit in here. Loaded in full it is for them.
        if (res.ok && sent.changesVisitor) return (letGo(res), go(res.url, sent));
        // Only what ends with the mark of this answer is a part, so nothing that somebody wrote into the page passes for one.
        const mark = res.headers.get(PARTS_HEADER);
        const page = await (mark
          ? readInParts(res.body!, mark)
          : res.text().then((html) => ({ html, late: undefined }))
        ).catch(() => undefined);
        if (!page) return loseAnswer(res);
        sent.markIn(page.html);
        const answer = parsePage(page.html);
        const parts = page.late && partsOf(answer, page.late);
        for (let part: OpenedPart | undefined; (part = await parts?.take()); parts!.place(part)) {
          const leadsTo = part.template.getAttribute("data-leads-to");
          if (leadsTo !== null) return leadsTo || res.ok ? go(leadsTo || res.url, sent) : showNotSent(form, res.status);
        }
        if ((parts && !parts.isWhole()) || !mayUse()) return loseAnswer(res);
        // Before the page has it, see islands.ts.
        ownGlobal<(root: Node) => void>("$bjMark")?.(answer.body);
        const next = sameFormIn(answer, form, res.url);
        if (next) {
          const extraBags = queryAll(answer, "script[data-bj-p]").filter((el) => !next.contains(el));
          unmountIslands(form);
          own(form).replaceChildren(...next.childNodes, ...extraBags);
          ownGlobal<(root: ParentNode) => void>("$mount")?.(form);
          if (res.ok) nav?.invalidate?.();
          else focusError(form);
        } else if (res.ok) go(res.url, sent);
        // Loading the page after an error would empty the form as if it was sent, so what was typed stays.
        else showNotSent(form, res.status, titleOf(answer) !== titleOf(own(document)) ? titleOf(answer) : "");
      });
    } finally {
      if (!navigating) unlock();
    }
  };
  own(root).addEventListener("submit", onSubmit);
  return () => own(root).removeEventListener("submit", onSubmit);
}

export default (el: HTMLElement) => enhanceForm(el);
