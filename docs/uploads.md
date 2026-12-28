# File Uploads & Storage

Stream and validate uploads to local disk or S3-compatible storage (`Bun.s3`), with direct-to-storage presigned URLs and private downloads.

Create a shared uploader in `lib/uploads.ts`:

```ts
import { createUploader, localStorage, s3Storage } from "bloodjet/uploads";

const secret = process.env.UPLOAD_SECRET; // required when NODE_ENV=production

export const uploads = createUploader({
  storage: process.env.S3_BUCKET ? s3Storage() : localStorage("./.uploads", { url: "/api/files", secret }),
  prefix: "uploads/",
  maxBytes: 25 * 1024 * 1024,
  accept: ["image/*", "application/pdf"],
  secret,
});
```

Handle server-through uploads (0 B client JS) in `api/upload.ts`, or private downloads in `api/download/[...key].ts`:

```ts
// api/upload.ts
import type { Context } from "bloodjet";
import { uploads } from "../lib/uploads";

export async function POST(req: Request, ctx: Context) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  return uploads.receive(req); // { ok: true, key, size, mime, filename? }
}
```

```ts
// api/download/[...key].ts
import type { Context } from "bloodjet";
import { uploads } from "../../lib/uploads";

export async function GET(req: Request, ctx: Context<"[...key]">) {
  if (!ctx.locals.user) return new Response("Unauthorized", { status: 401 });
  return uploads.download(ctx.params.key, req, { disposition: "inline" });
}
```

## Direct-to-Storage Flow (Progress & Large Files up to 5 GiB)

1. `POST /api/uploads/presign`: return `Response.json(uploads.presignPut({ mime, size, filename, meta }))` (catch `UploadError` → `err.toResponse()`).
2. `POST /api/uploads/complete`: return `Response.json(await uploads.complete(req))` (HMAC-verifies `meta` and promotes from `_pending/`).
3. Local dev only: mount `export const GET = (req: Request) => uploads.handle(req)` and `PUT` at `/api/files`.
4. Browser (`bloodjet/uploads/client`):

```ts
import { uploadDirect } from "bloodjet/uploads/client";

export const uploadFile = (file: File) =>
  uploadDirect(file, {
    presignUrl: "/api/uploads/presign",
    completeUrl: "/api/uploads/complete",
    onProgress: ({ percent }) => console.log(`${percent}%`),
    signal: abortController.signal,
  });
```

## Reference

| Option / Rule | Behavior |
| --- | --- |
| Privacy & replacement | Private by default (`publicUrl` or `acl` opts in). Streams to `_pending/` and promotes after size, magic-byte MIME, and ZIP-bomb checks pass (`overwrite: true` to replace fixed keys). |
| Safe wildcards | `image/*` and `text/*` exclude `image/svg+xml` and `text/html`; list them explicitly if needed. Downloads force active content (HTML/SVG/XML/JS) to `attachment` + `CSP: sandbox`. |
| Size limits & S3 | Raise `Site.limits.body` for server-through uploads `> 128 MiB`. On S3, allow CORS `PUT` + `Content-Type` and add 1-day lifecycle rules for `_pending/` and incomplete multipart uploads. |
| Downloads | `uploads.download(key, req, opts)` supports `HEAD` and single byte `Range`; `uploads.presignGet(key, opts)` creates short-lived signed URLs. |
