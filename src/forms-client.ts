import type { ActionBrand, FormValues } from "./forms";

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
  idempotencyKey?: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
}

export interface EnhanceFormOptions<T = unknown> {
  onPending?: (pending: boolean, formData?: FormData) => void;
  onOptimistic?: (formData: FormData, submitter: HTMLElement | null) => void | (() => void);
  onResult?: (result: ActionCallResult<T>, form: HTMLFormElement) => void;
  onRedirect?: (url: string) => void;
  resetOnSuccess?: boolean;
  focusError?: boolean;
}

const hasBlob = (o: unknown) =>
  !!o &&
  typeof o === "object" &&
  Object.values(o).some((v) => v instanceof Blob || (Array.isArray(v) && v.some((x) => x instanceof Blob)));

function toFormData(obj: Record<string, unknown>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      for (const x of v) fd.append(k.endsWith("[]") ? k : `${k}[]`, x instanceof Blob ? x : String(x));
    } else {
      fd.append(k, v instanceof Blob ? v : String(v));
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
  if (opts?.idempotencyKey) headers.set("Idempotency-Key", opts.idempotencyKey);

  let body: BodyInit;
  if (input instanceof FormData) body = input;
  else if (hasBlob(input)) body = toFormData(input as Record<string, unknown>);
  else {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(input);
  }

  try {
    const res = await fetch(url, { method: "POST", body, headers, credentials: "same-origin", signal: opts?.signal });
    if (res.redirected) return { ok: true, status: res.status, data: undefined as ActionOutput<A>, redirect: res.url };
    if ((res.headers.get("content-type") ?? "").includes("application/json")) {
      try {
        const j = (await res.json()) as Record<string, unknown>;
        if (typeof j?.ok === "boolean") {
          return j.ok
            ? {
                ok: true,
                status: res.status,
                data: j.data as ActionOutput<A>,
                action: j.action as string | undefined,
                redirect: j.redirect as string | undefined,
              }
            : {
                ok: false,
                status: (j.status as number) || res.status,
                action: j.action as string | undefined,
                errors: (j.errors as Record<string, string[]>) ?? {},
                formErrors: (j.formErrors as string[]) ?? [],
                values: (j.values as FormValues) ?? {},
              };
        }
        if (res.ok) return { ok: true, status: res.status, data: j as ActionOutput<A> };
        return {
          ok: false,
          status: res.status,
          errors: {},
          formErrors: [typeof j?.message === "string" ? j.message : res.statusText || "Request failed"],
          values: {},
        };
      } catch {}
    }
    return res.ok
      ? { ok: true, status: res.status, data: undefined as ActionOutput<A> }
      : {
          ok: false,
          status: res.status,
          errors: {},
          formErrors: [res.statusText || `Request failed (${res.status})`],
          values: {},
        };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      errors: {},
      formErrors: [e instanceof Error ? e.message : "Network error"],
      values: {},
    };
  }
}

function applyAriaAndFocus(form: HTMLFormElement, errors: Record<string, string[]>, focusError: boolean) {
  let firstInvalid: HTMLElement | null = null;
  for (const el of form.querySelectorAll<HTMLElement>("[name]")) {
    const name = el.getAttribute("name") ?? "";
    const type = (el as HTMLInputElement).type;
    if (el.tagName === "BUTTON" || type === "submit" || type === "hidden") continue;
    const bad = Boolean(errors[name]?.length || (name.endsWith("[]") && errors[name.slice(0, -2)]?.length));
    if (bad) {
      el.setAttribute("aria-invalid", "true");
      firstInvalid ??= el;
    } else {
      el.removeAttribute("aria-invalid");
    }
  }
  if (!focusError) return;
  const summary =
    form.querySelector<HTMLElement>("[data-error-summary]") ??
    document.querySelector<HTMLElement>("[data-error-summary]");
  if (summary && (Object.keys(errors).length || summary.textContent?.trim())) {
    if (!summary.hasAttribute("tabindex")) {
      summary.setAttribute("tabindex", "-1");
      summary.addEventListener("blur", () => summary.removeAttribute("tabindex"), { once: true });
    }
    summary.focus();
  } else {
    firstInvalid?.focus();
  }
}

/** Progressively enhance a plain HTML `<form method="post">` with pending state, optimistic rollback, ARIA error focus, and double-submit protection. */
export function enhanceForm<T = unknown>(form: HTMLFormElement, opts?: EnhanceFormOptions<T>): () => void {
  let busy = false;
  let autoKey = crypto.randomUUID();

  const onSubmit = async (e: SubmitEvent) => {
    if (e.defaultPrevented || busy) {
      if (busy) e.preventDefault();
      return;
    }
    e.preventDefault();
    busy = true;
    const sub = e.submitter instanceof HTMLElement ? e.submitter : null;
    const fd = new FormData(form, sub);
    const idemp = form.querySelector<HTMLInputElement>('input[name="_idempotency"]');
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

    const rollback = opts?.onOptimistic?.(fd, sub);
    try {
      const target = sub?.getAttribute("formaction") || form.getAttribute("action") || location.href;
      const res = await callAction<ActionBrand<FormData, T>>(target, fd, { idempotencyKey: idemp?.value || autoKey });
      if (res.ok) {
        autoKey = crypto.randomUUID();
        if (idemp) idemp.value = autoKey;
        if (opts?.resetOnSuccess) form.reset();
        if (res.redirect) (opts?.onRedirect ?? ((u) => location.assign(u)))(res.redirect);
      } else if (typeof rollback === "function") {
        rollback();
      }
      opts?.onResult?.(res, form);
      applyAriaAndFocus(form, res.ok ? {} : res.errors, !res.ok && (opts?.focusError ?? true));
    } finally {
      busy = false;
      delete form.dataset.submitting;
      form.removeAttribute("aria-busy");
      btns.forEach((b, i) => {
        b.disabled = prev[i]!;
      });
      opts?.onPending?.(false, fd);
    }
  };

  form.addEventListener("submit", onSubmit);
  return () => form.removeEventListener("submit", onSubmit);
}
