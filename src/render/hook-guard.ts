import { FOR_EVERYBODY, PLAIN_FORM } from "../core/form-address";
import { runsOnce } from "../core/http-body";
import { projectState } from "../core/project-state";
import { setPropWriteCheck } from "../core/props";
import { writeErr, writeWarn } from "../core/terminal";
import { options } from "preact";
import { Islands } from "../core/internal";
import type { Page } from "../index";

const CLIENT_HOOKS: Record<number, string> = {
  1: "useState",
  2: "useReducer",
  3: "useEffect",
  4: "useLayoutEffect",
  6: "useImperativeHandle",
};
const islandsCtxKey = (Islands as unknown as { __c?: string }).__c;
type RenderedContext = Record<string, { props?: { value?: unknown } } | undefined>;
const islandsValueIn = (context: RenderedContext | undefined) =>
  islandsCtxKey ? context?.[islandsCtxKey]?.props?.value : undefined;
/** The browser renders an island again, so what fails in it here can still work there. */
export const isInIsland = (context: Record<string, unknown>): boolean =>
  islandsValueIn(context as RenderedContext) === "nested";
type HookComponent =
  | {
      context?: Record<string, { props?: { value?: unknown } }>;
      __v?: { type?: { displayName?: string; name?: string } };
    }
  | null
  | undefined;
const hooksOpt = options as { __h?: (comp: HookComponent, idx: number, type: number) => void; __bjHookGuard?: boolean };
let syncGuard = false,
  syncErr: Error | null = null;
export type ServerRenderIssueKind = "server-hook" | "plain-form" | "revalidate-with-defer";
let issueListener: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null = null;
const revalidateDeferByPage = new WeakMap<Page, number>();

export function onServerRenderIssue(fn: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null) {
  issueListener = fn;
}

export function getRevalidateDeferWarning(page: Page | undefined): { detail: string; fix: string } | undefined {
  const ttl = page ? revalidateDeferByPage.get(page) : undefined;
  if (ttl === undefined || !page) return undefined;
  return {
    detail: `Page "${page.path}" sets revalidate: ${ttl} and renders <Defer>, which buffers the response instead of streaming.`,
    fix: "Use cached() inside <Defer> without page revalidate, or drop <Defer>.",
  };
}

export function reportRevalidateDefer(page: Page, revalidate: number) {
  revalidateDeferByPage.set(page, revalidate);
  const detail = `Page "${page.path}" sets revalidate: ${revalidate} and renders <Defer>, which buffers the response instead of streaming.`;
  issueListener?.("revalidate-with-defer", page.path, new Error(detail));
  const k = "rd:" + page.path;
  const logged = projectState().loggedIssues;
  if (!logged.has(k) && logged.add(k)) {
    writeWarn(`[bloodjet] ${detail} Use cached() inside <Defer> without page revalidate, or drop <Defer>.`);
  }
}

export function reportIssue(kind: ServerRenderIssueKind, path: string, err: Error, fatal: boolean) {
  issueListener?.(kind, path, err);
  if (fatal) throw err;
  const k = kind + path;
  const logged = projectState().loggedIssues;
  if (!logged.has(k) && logged.add(k)) writeErr(`[bloodjet] ${path}: ${err.message}`);
}

export function afterRender(page: Page, html: string, err: Error | null, fatal: boolean) {
  if (err) reportIssue("server-hook", page.path, err, fatal);
  // Dev scans live rendered HTML via scanHtml in dev/server.ts and dev/mcp.ts; prod keeps this lightweight warning.
  if (fatal || !page.action || html.includes("<!--$i:") || html.includes("data-e=") || html.includes("data-bj-late="))
    return;
  // Every `<Form>` that goes to an action has one of these.
  const forms = html.match(/<form\b(?![^>]*\b(?:method="?get|role="?search|action="?[^?\s">]))[^>]*>/gi);
  if (!forms || html.includes('name="_token"') || forms.every((form) => form.includes(FOR_EVERYBODY))) return;
  // A function of the site's own takes any form that is sent with POST.
  if (!runsOnce(page.action) && forms.some((form) => /\bmethod="?post/i.test(form))) return;
  reportIssue("plain-form", page.path, new Error(`${PLAIN_FORM.detail}. ${PLAIN_FORM.fix}`), false);
}

const isSameProp = (given: unknown, own: unknown): boolean =>
  Object.is(given, own) ||
  (Array.isArray(given) &&
    Array.isArray(own) &&
    given.length === own.length &&
    given.every((item, i) => Object.is(item, own[i])));

/** Tells an author once per component that a write to its props lasts for this one render only. */
export function warnOfPropWrites() {
  const warned = new WeakSet<Function>();
  setPropWriteCheck((type, given, own) => {
    const written = Object.keys({ ...given, ...own }).find((name) => !isSameProp(given[name], own[name]));
    if (written === undefined || warned.has(type)) return;
    warned.add(type);
    const name = (type as { displayName?: string }).displayName || type.name || "Component";
    writeWarn(
      `[bloodjet] <${name}> changes its prop "${written}". Every render gets its own props, so nothing outside this render sees the change. Keep the new value in a variable.`,
    );
  });
}

export function ensureHookGuard() {
  if (hooksOpt.__bjHookGuard) return;
  hooksOpt.__bjHookGuard = true;
  const prev = hooksOpt.__h;
  hooksOpt.__h = (comp: HookComponent, idx: number, type: number) => {
    prev?.(comp, idx, type);
    const hookName = CLIENT_HOOKS[type];
    if (!hookName) return;
    const reg = islandsValueIn(comp?.context);
    if (reg === "nested") return;
    // Never throw inside options.__h: preact/hooks resets currentHook after __h returns.
    const box = reg as { __bjGuard?: { violation: Error | null }; __bjEnhance?: number } | null | undefined;
    const target = box?.__bjGuard;
    if (target ? target.violation : !syncGuard || syncErr) return;
    const n = comp?.__v?.type?.displayName || comp?.__v?.type?.name || "Component";
    const err = new Error(
      `Cannot use ${hookName} in ${box?.__bjEnhance ? "enhance()" : "server"} component <${n}>. Move it to its own file with "use client" at the top.`,
    );
    if (target) target.violation = err;
    else syncErr = err;
  };
}

export function setSyncGuard(active: boolean) {
  syncGuard = active;
  if (active) syncErr = null;
}

export function takeSyncErr(): Error | null {
  const err = syncErr;
  syncErr = null;
  return err;
}
