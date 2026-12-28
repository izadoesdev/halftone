# File Uploads & Storage

Validate and stream uploads to local disk or S3 (`Bun.s3`) with `<Form>` errors, presigned URLs, and private downloads.

Create `lib/uploads.ts`:

```ts
import { createUploader, localStorage, s3Storage } from "bloodjet/uploads";

const secret = process.env.UPLOAD_SECRET; // required in production

export const uploads = createUploader({
  storage: process.env.S3_BUCKET ? s3Storage() : localStorage("./.uploads", { url: "/api/files", secret }),
  prefix: "uploads/",
  maxBytes: 25 * 1024 * 1024,
  accept: ["image/*", "application/pdf"],
  secret,
});
```

Handle multipart uploads inside `<Form>` with `formAction`, turning `UploadError` into `fail()` so rejected files return `413`/`415`, show an inline error, and keep other fields:

```tsx
import { unauthorized, type Context, type Page } from "bloodjet";
import { fail, Form, formAction, type FormResult } from "bloodjet/forms";
import { UploadError } from "bloodjet/uploads";
import { uploads } from "../lib/uploads";

const saveUpload = formAction(
  (d) => {
    const title = String(d.title ?? "").trim();
    const file = d.file instanceof File ? d.file : null;
    if (!title || !file) return fail({ ...(!title && { title: "Required." }), ...(!file && { file: "Required." }) });
    return { title, file };
  },
  async ({ file }) => {
    try {
      await uploads.upload(file);
    } catch (err) {
      if (err instanceof UploadError) return fail({ file: err.message }, { status: err.status });
      throw err;
    }
  },
  { maxBytes: 25 * 1024 * 1024 },
);

export const uploadPage: Page = {
  path: "/upload/",
  meta: { title: "Upload" },
  render: ({ result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && <p role="status">Uploaded.</p>}
      <Form encType="multipart/form-data">
        <label>Title <input name="title" required /></label>
        <label>File <input name="file" type="file" required /></label>
        <button type="submit">Upload</button>
      </Form>
    </main>
  ),
  action: (req, ctx) => (ctx.locals.user ? saveUpload(req, ctx) : unauthorized),
};
```

Private download (`api/download/[...key].ts`):

```ts
import type { Context } from "bloodjet";
import { uploads } from "../../lib/uploads";

export const GET = (req: Request, ctx: Context<"[...key]">) =>
  ctx.locals.user ? uploads.download(ctx.params.key, req, { disposition: "inline" }) : new Response("Unauthorized", { status: 401 });
```

## Reference

| Feature | Behavior |
| --- | --- |
| API & direct uploads | Raw API: `uploads.receive(req)`. Direct (up to 5 GiB): `presignPut({ mime, size, filename, meta })` + `complete(req)` (catch `UploadError` → `err.toResponse()`), mount `uploads.handle(req)` on `GET`/`PUT /api/files` in dev, call `uploadDirect(file, { presignUrl, completeUrl, onProgress, signal })` (`bloodjet/uploads/client`). |
| Safety & replacement | Private by default (`publicUrl`/`acl` opts in). Files up to 256 KB are checked in memory and written once; larger ones stage in `_pending/` until size, MIME, and ZIP checks pass (`overwrite: true` replaces keys). `image/*`/`text/*` exclude SVG/HTML; active downloads get `attachment` + `CSP: sandbox`. |
| Limits, S3 & downloads | Raise `Site.limits.body` above 128 MiB. On S3, allow CORS `PUT` + `Content-Type` and 1-day `_pending/` + multipart expiry. `download()` supports `HEAD`/`Range`; `presignGet()` signs URLs. |
