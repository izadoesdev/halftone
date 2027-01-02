import { askForPage } from "../client/ask-for-page";

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}
export interface UploadFileOptions {
  method?: "PUT" | "POST";
  fieldName?: string;
  headers?: Record<string, string>;
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  retries?: number;
}
export interface DirectUploadOptions {
  presignUrl: string;
  completeUrl?: string;
  filename?: string;
  headers?: Record<string, string>;
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  retries?: number;
}

type UploadRes = { status: number; ok: boolean; text: string; json<T = unknown>(): T };

type Ask = Parameters<Parameters<typeof askForPage>[0]>[0];
const isForAnother = () => new Error("Nobody gets the answer, because somebody else signed in or out");
const isAborted = (signal?: AbortSignal | null) => signal?.reason ?? new DOMException("Aborted", "AbortError");

async function askServer<T>(ask: Ask, what: string, url: string, body: object, opts: DirectUploadOptions): Promise<T> {
  const { res, mayUse } = await ask(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify(body),
    signal: opts.signal,
  });
  const text = await res.text();
  if (!mayUse()) throw isForAnother();
  if (!res.ok) throw new Error(`${what} failed (${res.status}): ${text}`);
  return JSON.parse(text) as T;
}

/** As `fetch`, which doesn't tell how much of a file has been sent. */
const sendWithProgress =
  (size: number, onProgress: UploadFileOptions["onProgress"]) =>
  (url: string, { method, headers, body, signal }: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(isAborted(signal));
      const xhr = new XMLHttpRequest();
      const onAbort = () => xhr.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      xhr.onloadend = () => signal?.removeEventListener("abort", onAbort);
      xhr.open(method!, url);
      (headers as Headers).forEach((value, name) => xhr.setRequestHeader(name, value));
      if (onProgress) {
        xhr.upload.onprogress = (e) => {
          const total = e.lengthComputable ? e.total : size;
          const percent = total ? Math.min(100, Math.round((e.loaded / total) * 100)) : 0;
          onProgress({ loaded: e.loaded, total, percent });
        };
      }
      xhr.onload = () => {
        const { status, responseText } = xhr;
        const answered = new Headers();
        for (const line of xhr.getAllResponseHeaders().split("\r\n")) {
          const end = line.indexOf(":");
          if (end > 0) answered.append(line.slice(0, end), line.slice(end + 1));
        }
        // A `Response` takes no text for the statuses that never have one.
        resolve(new Response(responseText || null, { status, headers: answered }));
      };
      xhr.onerror = () => reject(new Error("Upload network error"));
      xhr.onabort = () => reject(isAborted(signal));
      xhr.send(body as XMLHttpRequestBodyInit);
    });

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(isAborted(signal));
    const onA = () => {
      clearTimeout(t);
      rej(isAborted(signal));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onA);
      res();
    }, ms);
    signal?.addEventListener("abort", onA, { once: true });
  });

async function sendFile(ask: Ask, url: string, file: Blob, opts: UploadFileOptions): Promise<UploadRes> {
  const { method = "PUT", fieldName, onProgress, signal, retries = 2 } = opts;
  const headers = new Headers(opts.headers);
  let body: Blob | FormData = file;
  if (fieldName) {
    headers.delete("Content-Type");
    body = new FormData();
    body.append(fieldName, file, (file as File).name || "file");
  }
  for (let attempt = 0; ; attempt++) {
    let error: unknown;
    const answer = await ask(url, { method, headers, body, signal }, sendWithProgress(file.size, onProgress)).catch(
      (reason) => void (error = reason),
    );
    if (answer) {
      const { status, ok } = answer.res;
      const text = await answer.res.text();
      if (!answer.mayUse()) throw isForAnother();
      if (ok || attempt >= retries || (status !== 429 && status < 500))
        return { status, ok, text, json: () => JSON.parse(text) };
    } else if (signal?.aborted || attempt >= retries) throw error;
    await wait(150 * 2 ** attempt, signal);
  }
}

export const uploadFile = (url: string, file: Blob, opts: UploadFileOptions = {}): Promise<UploadRes> =>
  askForPage((ask) => sendFile(ask, url, file, opts));

export const uploadDirect = <T = unknown>(file: Blob, opts: DirectUploadOptions): Promise<T> =>
  askForPage(async (ask) => {
    const filename = opts.filename ?? ((file as File).name || undefined);
    const about = { mime: file.type || "application/octet-stream", size: file.size, filename };
    const pre = await askServer<{
      url: string;
      method?: "PUT" | "POST";
      headers?: Record<string, string>;
      token?: string;
      key: string;
    }>(ask, "Presign", opts.presignUrl, about, opts);
    const putRes = await sendFile(ask, pre.url, file, {
      method: pre.method,
      headers: pre.headers,
      onProgress: opts.onProgress,
      signal: opts.signal,
      retries: opts.retries,
    });
    if (!putRes.ok) throw new Error(`Upload failed (${putRes.status}): ${putRes.text}`);
    if (!opts.completeUrl) return putRes.text ? putRes.json<T>() : (pre as unknown as T);
    return askServer<T>(ask, "Upload verification", opts.completeUrl, { token: pre.token, key: pre.key }, opts);
  });
