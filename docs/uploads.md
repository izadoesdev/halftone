# File Uploads & Storage

Check file size and type before storing uploads locally or in S3-compatible storage. Use an uploader when visitors need to attach a file to a form.

## Run an example

In a fresh starter, save this as `example.ts` and run `bun example.ts` in development.

```ts
import { createUploader, localStorage } from "bloodjet/uploads";

const uploads = createUploader({
  storage: localStorage("./.uploads"),
  maxBytes: 1024 * 1024, accept: ["text/plain"],
});
const file = new File(["Amman"], "cities.txt", { type: "text/plain" });
const body = new FormData();
body.set("file", file);
const saved = await uploads.upload(new Request("http://localhost/upload", {
  method: "POST", body,
}));
console.log(saved.size);
```

The example saves a text file under `.uploads` and prints its size in bytes (`5`).

## Setup

`bloodjet/uploads` provides streaming file uploads (through your server or straight to S3-compatible
storage with `Bun.s3`), local disk storage in development, magic-byte MIME and ZIP-bomb validation,
private downloads, and an optional `< 1 KB` browser progress helper (`bloodjet/uploads/client`).

Unused, it costs **0 B** of client JavaScript and is never loaded at startup.

Create a shared uploader (for example in `lib/uploads.ts`). Use `localStorage` in development and
`s3Storage` in production:

```ts
import { createUploader, localStorage, s3Storage } from "bloodjet/uploads";

const secret = process.env.UPLOAD_SECRET; // required in production (NODE_ENV=production)

export const uploads = createUploader({
  storage: process.env.S3_BUCKET
    ? s3Storage() // reads S3_* / AWS_* env vars via Bun.s3
    : localStorage("./.uploads", { url: "/api/files", secret }),
  prefix: "uploads/",
  maxBytes: 25 * 1024 * 1024,
  accept: ["image/*", "application/pdf"],
  secret,
});
```

- **Private by default.** Neither `s3Storage()` nor `localStorage()` exposes public URLs unless you
  explicitly pass `publicUrl` or `acl`.
- **Safe replacement (`overwrite: false` by default).** All uploads stream into a temporary
  `_pending/<uuid>` object first and promote atomically only after size, magic-byte, and ZIP checks
  pass, so a failed replacement never deletes an existing file. Pass `overwrite: true` on
  `createUploader()`, `upload()`/`receive()`, or `presignPut()` to replace an existing fixed key.
- **Production secret required.** Signing or verifying upload tokens/URLs throws `MISSING_SECRET`
  when `NODE_ENV=production` and neither `secret` nor `UPLOAD_SECRET` is set.
- **Safe wildcards.** `image/*` and `text/*` never match `image/svg+xml` or `text/html`; list them
  explicitly only if you truly need them.
- **Large server-through uploads (> 128 MiB).** Raise `Site.maxRequestBodySize` in `site.tsx` (or
  use direct-to-S3 presigned uploads below, which handle up to 5 GiB off your server).

## 1. Upload Through the Server (0 B Client JS)

Works with plain `<form method="post" enctype="multipart/form-data">` or raw binary `PUT`/`POST`,
streaming with O(1) memory even for multi-gigabyte files. `keyGenerator` receives the full streamed
file `size`.

```ts
// api/upload.ts
import type { Context } from "bloodjet";
import { uploads } from "../lib/uploads";

export async function POST(req: Request, ctx: Context) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  return uploads.receive(req); // JSON { ok: true, key, size, mime, filename? }
}
```

## 2. Direct-to-Storage Uploads with Progress

Direct uploads keep file bytes off your server. The exact same 3-step flow works on both `s3Storage`
(production) and `localStorage` (development):

```ts
// api/uploads/presign.ts
import type { Context } from "bloodjet";
import { UploadError } from "bloodjet/uploads";
import { uploads } from "../../lib/uploads";

export async function POST(req: Request, ctx: Context) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  try {
    const body = (await req.json()) as { mime: string; size?: number; filename?: string };
    return Response.json(
      uploads.presignPut({
        ...body,
        meta: { userId: (ctx.locals.user as { id: string }).id },
      }),
    );
  } catch (err) {
    if (err instanceof UploadError) return err.toResponse();
    throw err;
  }
}
```

```ts
// api/uploads/complete.ts
import type { Context } from "bloodjet";
import { UploadError } from "bloodjet/uploads";
import { uploads } from "../../lib/uploads";

export async function POST(req: Request, ctx: Context) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  try {
    const result = await uploads.complete(req);
    return Response.json(result); // result.meta.userId is HMAC-verified
  } catch (err) {
    if (err instanceof UploadError) return err.toResponse();
    throw err;
  }
}
```

Mount `uploads.handle(req)` at the `localStorage` `url` path for local dev signed URLs:

```ts
// api/files.ts
import { uploads } from "../lib/uploads";
export const GET = (req: Request) => uploads.handle(req);
export const PUT = (req: Request) => uploads.handle(req);
```

In the browser (`bloodjet/uploads/client`, ~930 B brotli, zero framework dependencies):

```ts
import { uploadDirect } from "bloodjet/uploads/client";

const result = await uploadDirect(file, {
  presignUrl: "/api/uploads/presign",
  completeUrl: "/api/uploads/complete",
  onProgress: ({ percent }) => console.log(`${percent}%`),
  signal: abortController.signal,
});
```

On S3, configure bucket CORS allowing `PUT` and `Content-Type` from your app origin, plus 1-day
lifecycle rules expiring `_pending/` and `AbortIncompleteMultipartUpload`.

## 3. Private Downloads

Stream files back from your origin with `uploads.download(key, req, opts)` (supports `HEAD` and
RFC 9110 single byte `Range`, ignoring unsupported/multi-range headers with `200`) or generate a
short-lived signed URL with `uploads.presignGet(key, opts)`:

```ts
// api/download/[...key].ts
import type { Context } from "bloodjet";
import { uploads } from "../../lib/uploads";

export async function GET(req: Request, ctx: Context<"[...key]">) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  return uploads.download(ctx.params.key, req, { disposition: "inline" });
}
```

Active content (`text/html`, `image/svg+xml`, XML, JavaScript) is **always** forced to
`Content-Disposition: attachment`, `Content-Type: application/octet-stream`,
`Content-Security-Policy: sandbox`, and `X-Content-Type-Options: nosniff` even when `inline` is
requested.

## Resumable Uploads

Resumable byte-offset protocols (`tus` / IETF `draft-ietf-httpbis-resumable-upload`) require durable
cross-process upload state and 5 MiB part buffering on S3, so they are intentionally omitted from
v0.0.1. Single-PUT presigned URLs handle up to 5 GiB with automatic client retries on transient
network/`429`/`5xx` errors; for >5 GiB resumable video, plug in `tusd`, `@uppy/aws-s3`, or Mux.
