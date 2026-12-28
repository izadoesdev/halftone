import { projectState } from "../core/project-state";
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
export type ServerRenderIssueKind = "server-hook" | "form-missing-method";
let issueListener: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null = null;

export function onServerRenderIssue(fn: ((kind: ServerRenderIssueKind, page: string, error: Error) => void) | null) {
  issueListener = fn;
}

export function reportIssue(kind: ServerRenderIssueKind, path: string, err: Error, fatal: boolean) {
  issueListener?.(kind, path, err);
  if (fatal) throw err;
  const k = kind + path;
  const logged = projectState().loggedIssues;
  if (!logged.has(k) && logged.add(k)) console.error(`[bloodjet] ${path}: ${err.message}`);
}

export function afterRender(page: Page, html: string, err: Error | null, fatal: boolean) {
  if (err) reportIssue("server-hook", page.path, err, fatal);
  if (!page.action || html.includes("<!--$i:") || html.includes("data-e=") || html.includes("data-defer=")) return;
  const forms = html.match(/<form\b[^>]*>/gi);
  if (
    forms &&
    !forms.some((t) => /\bmethod\s*=\s*["']?post\b/i.test(t)) &&
    forms.some((t) => !/\b(?:method|action)\s*=/i.test(t) && !/\brole\s*=\s*["']?search\b/i.test(t))
  ) {
    const k = "f:" + page.path;
    const logged = projectState().loggedIssues;
    if (!logged.has(k) && logged.add(k))
      console.warn(
        `[bloodjet] Page "${page.path}" has action() but <form> lacks method="post". Add method="post" or use <Form>.`,
      );
  }
}

export function ensureHookGuard() {
  if (hooksOpt.__bjHookGuard) return;
  hooksOpt.__bjHookGuard = true;
  const prev = hooksOpt.__h;
  hooksOpt.__h = (comp: HookComponent, idx: number, type: number) => {
    prev?.(comp, idx, type);
    const hookName = CLIENT_HOOKS[type];
    if (!hookName) return;
    const reg = islandsCtxKey ? comp?.context?.[islandsCtxKey]?.props?.value : undefined;
    if (reg === "nested") return;
    // Never throw inside options.__h: preact/hooks resets currentHook AFTER __h returns.
    const box = reg as { __bjGuard?: { violation: Error | null }; __bjEnhance?: number } | null | undefined;
    const target = box?.__bjGuard;
    if (target ? target.violation : !syncGuard || syncErr) return;
    const n = comp?.__v?.type?.displayName || comp?.__v?.type?.name || "Component";
    const err = new Error(
      `Cannot use ${hookName} in ${box?.__bjEnhance ? "enhance()" : "server"} component <${n}>. Move it to its own file with island(import.meta, ${n}).`,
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
