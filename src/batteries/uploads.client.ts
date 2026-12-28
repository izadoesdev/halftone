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
  /** Retry transient network, 429, and 5xx errors (default 2, never retries 4xx). */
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

function sendOnce(url: string, file: Blob, opts: UploadFileOptions): Promise<UploadRes> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const { method = "PUT", fieldName, headers, onProgress, signal } = opts;
    if (signal?.aborted) {
      return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);
    xhr.open(method, url);
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        if (!fieldName || k.toLowerCase() !== "content-type") xhr.setRequestHeader(k, v);
      }
    }
    if (onProgress) {
      xhr.upload.onprogress = (e) => {
        const total = e.lengthComputable ? e.total : file.size;
        const percent = total ? Math.min(100, Math.round((e.loaded / total) * 100)) : 0;
        onProgress({ loaded: e.loaded, total, percent });
      };
    }
    xhr.onload = () => {
      done();
      const text = xhr.responseText ?? "";
      resolve({
        status: xhr.status,
        ok: xhr.status >= 200 && xhr.status < 300,
        text,
        json: () => JSON.parse(text),
      });
    };
    xhr.onerror = () => {
      done();
      reject(new Error("Upload network error"));
    };
    xhr.onabort = () => {
      done();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (fieldName) {
      const fd = new FormData();
      fd.append(fieldName, file, (file as File).name || "file");
      xhr.send(fd);
    } else {
      xhr.send(file);
    }
  });
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const onA = () => {
      clearTimeout(t);
      rej(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onA);
      res();
    }, ms);
    signal?.addEventListener("abort", onA, { once: true });
  });

/** Upload a Blob/File with progress, AbortSignal, and Uppy-style retries on network/429/5xx. */
export async function uploadFile(url: string, file: Blob, opts: UploadFileOptions = {}): Promise<UploadRes> {
  const maxRetries = opts.retries ?? 2;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await sendOnce(url, file, opts);
      if (res.ok || attempt >= maxRetries || (res.status !== 429 && res.status < 500)) return res;
    } catch (e) {
      if (opts.signal?.aborted || attempt >= maxRetries) throw e;
    }
    await wait(150 * 2 ** attempt, opts.signal);
  }
}

/** Presign -> PUT directly to storage with progress -> optional server verification. */
export async function uploadDirect<T = unknown>(file: Blob, opts: DirectUploadOptions): Promise<T> {
  const filename = opts.filename ?? ((file as File).name || undefined);
  const preRes = await fetch(opts.presignUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify({
      mime: file.type || "application/octet-stream",
      size: file.size,
      filename,
    }),
    signal: opts.signal,
  });
  if (!preRes.ok) throw new Error(`Presign failed (${preRes.status}): ${await preRes.text()}`);
  const pre = (await preRes.json()) as {
    url: string;
    method?: "PUT" | "POST";
    headers?: Record<string, string>;
    token?: string;
    key: string;
  };
  const putRes = await uploadFile(pre.url, file, {
    method: pre.method ?? "PUT",
    headers: pre.headers,
    onProgress: opts.onProgress,
    signal: opts.signal,
    retries: opts.retries,
  });
  if (!putRes.ok) throw new Error(`Upload failed (${putRes.status}): ${putRes.text}`);
  if (!opts.completeUrl) return putRes.text ? putRes.json<T>() : (pre as unknown as T);
  const finRes = await fetch(opts.completeUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify({ token: pre.token, key: pre.key }),
    signal: opts.signal,
  });
  if (!finRes.ok) {
    throw new Error(`Upload verification failed (${finRes.status}): ${await finRes.text()}`);
  }
  return finRes.json() as Promise<T>;
}
