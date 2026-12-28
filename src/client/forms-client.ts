import type { ActionBrand, FormValues } from "../core/constants";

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
  csrfToken?: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
}

export interface EnhanceFormOptions<T = unknown> {
  onPending?: (pending: boolean, formData?: FormData) => void;
  onOptimistic?: (formData: FormData, submitter: HTMLElement | null) => void | (() => void);
  onResult?: (result: ActionCallResult<T>, form: HTMLFormElement) => void;
  onRedirect?: (url: string) => void;
}

const busyForms = new WeakSet<HTMLFormElement>();
const hasBlob = (o: unknown) =>
  !!o &&
  typeof o === "object" &&
  Object.values(o).some((v) => v instanceof Blob || (Array.isArray(v) && v.some((x) => x instanceof Blob)));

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

/** Call a typed Bloodjet server action from an island or client script. */
export async function callAction<A>(
  url: string,
  input: ActionInput<A> | FormData,
  opts?: CallActionOptions,
): Promise<ActionCallResult<ActionOutput<A>>> {
  const headers = new Headers(opts?.headers);
  headers.set("Accept", "application/json");
  headers.set("X-Bloodjet-Form", "1");
  if (opts?.csrfToken) headers.set("X-CSRF-Token", opts.csrfToken);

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

  try {
    const res = await fetch(url, { method: "POST", body, headers, credentials: "same-origin", signal: opts?.signal });
    if (res.redirected) return { ok: true, status: res.status, data: undefined as ActionOutput<A>, redirect: res.url };
    if ((res.headers.get("content-type") ?? "").includes("application/json")) {
      const j = (await res.json().catch(() => null)) as {
        ok?: boolean;
        status?: number;
        data?: ActionOutput<A>;
        action?: string;
        redirect?: string;
        errors?: Record<string, string[]>;
        formErrors?: string[];
        values?: FormValues;
        message?: unknown;
      } | null;
      if (j && typeof j.ok === "boolean") {
        return j.ok
          ? { ok: true, status: res.status, data: j.data as ActionOutput<A>, action: j.action, redirect: j.redirect }
          : {
              ok: false,
              status: j.status || res.status,
              action: j.action,
              errors: j.errors ?? {},
              formErrors: j.formErrors ?? [],
              values: j.values ?? {},
            };
      }
      if (j) {
        return res.ok
          ? { ok: true, status: res.status, data: j as ActionOutput<A> }
          : fail(res.status, typeof j.message === "string" ? j.message : res.statusText || "Request failed");
      }
    }
    return res.ok
      ? { ok: true, status: res.status, data: undefined as ActionOutput<A> }
      : fail(res.status, res.statusText || `Request failed (${res.status})`);
  } catch (e) {
    return fail(0, e instanceof Error ? e.message : "Network error");
  }
}

function focusError(form: HTMLFormElement) {
  const s = form.querySelector<HTMLElement>("[data-error-summary]");
  if (s?.textContent?.trim()) {
    if (!s.hasAttribute("tabindex")) {
      s.setAttribute("tabindex", "-1");
      s.addEventListener("blur", () => s.removeAttribute("tabindex"), { once: true });
    }
    s.focus();
  } else {
    form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }
}

/** Progressively enhance one `<form method="post">` or all POST forms inside `root` (defaults to `document`). */
export function enhanceForm<T = unknown>(
  root: HTMLFormElement | ParentNode = document,
  opts?: EnhanceFormOptions<T>,
): () => void {
  const isSingle = root instanceof HTMLFormElement;
  const onSubmit = async (e: Event) => {
    const se = e as SubmitEvent;
    const form = isSingle ? root : se.target instanceof HTMLFormElement ? se.target : null;
    if (!form || se.defaultPrevented) return;
    if (!isSingle && (form.getAttribute("method") ?? "get").toLowerCase() === "get") return;
    if (busyForms.has(form)) return se.preventDefault();
    se.preventDefault();
    busyForms.add(form);

    const sub = se.submitter instanceof HTMLElement ? se.submitter : null;
    const fd = new FormData(form, sub);
    const btns = [
      ...form.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
        'button:not([type]),button[type="submit"],input[type="submit"]',
      ),
    ];
    const prev = btns.map((b) => b.disabled);
    for (const b of btns) b.disabled = true;
    form.dataset.submitting = "true";
    form.setAttribute("aria-busy", "true");
    opts?.onPending?.(true, fd);

    const unlock = () => {
      busyForms.delete(form);
      delete form.dataset.submitting;
      form.removeAttribute("aria-busy");
      btns.forEach((b, i) => {
        b.disabled = prev[i]!;
      });
      opts?.onPending?.(false, fd);
    };

    const rollback = opts?.onOptimistic?.(fd, sub);
    let navigating = false;
    const go = (url: string) => {
      if (opts?.onRedirect) opts.onRedirect(url);
      else {
        navigating = true;
        window.addEventListener("pageshow", unlock, { once: true });
        location.assign(url);
      }
    };

    try {
      const target = sub?.getAttribute("formaction") || form.getAttribute("action") || location.href;
      if (opts?.onResult) {
        const res = await callAction<ActionBrand<FormData, T>>(target, fd);
        if (res.ok && res.redirect) go(res.redirect);
        else if (!res.ok && typeof rollback === "function") rollback();
        // Saved, so the next submit is a new one. After a lost reply the token stays, so a retry can't save twice.
        const token = form.querySelector<HTMLInputElement>('input[name="_token"]');
        if (res.ok && token) token.value = token.value.slice(0, 36) + performance.now();
        opts.onResult(res, form);
        if (!res.ok) focusError(form);
      } else {
        const idx = [...document.querySelectorAll("form")].indexOf(form);
        const res = await fetch(target, {
          method: "POST",
          body: fd,
          headers: { "X-Bloodjet-Form": "html" },
          credentials: "same-origin",
        });
        if ((res.headers.get("content-type") ?? "").includes("application/json")) {
          const j = (await res.json()) as { redirect?: string };
          if (j.redirect) go(j.redirect);
        } else {
          if (!res.ok && typeof rollback === "function") rollback();
          const next = new DOMParser().parseFromString(await res.text(), "text/html").querySelectorAll("form")[idx];
          if (next) form.replaceChildren(...next.childNodes);
          if (!res.ok) focusError(form);
        }
      }
    } finally {
      if (!navigating) unlock();
    }
  };
  root.addEventListener("submit", onSubmit);
  return () => root.removeEventListener("submit", onSubmit);
}

export default (el: HTMLElement) => enhanceForm(el);
