# File Uploads & Storage

Stream uploads to local disk or S3 (`Bun.s3`) with `<Form>` errors, presigned URLs, and private downloads. **A file is stored as one of a few types that no browser runs, or it is a download.**

Create `lib/uploads.ts`:

```ts
import { createUploader, localStorage, s3Storage } from "bloodjet/uploads";

const secret = process.env.UPLOAD_SECRET; // required in production

export const uploads = createUploader({
  storage: process.env.S3_BUCKET ? s3Storage() : localStorage("files", { url: "/api/files", secret }),
  prefix: "uploads/",
  maxBytes: 25 * 1024 * 1024,
  accept: ["image/*", ".pdf"], // pictures that a page may show, and PDFs as downloads
  secret,
});
```

Handle multipart uploads inside `<Form>` with `formAction`, turning `UploadError` into `fail()` so rejected files return `413`/`415`, show an inline error, and `keep` puts the title back:

```tsx
import { unauthorized, type Context, type Page } from "bloodjet";
import { fail, formAction, type FormResult } from "bloodjet/forms";
import { Form } from "bloodjet/navigation";
import { UploadError } from "bloodjet/uploads";
import { uploads } from "../lib/uploads";

const saveUpload = formAction(
  (d) => {
    const title = String(d.title ?? "").trim();
    const file = d.file instanceof File ? d.file : null;
    if (!title || !file) return fail({ ...(!title && { title: "Required." }), ...(!file && { file: "Required." }) });
    return { title, file };
  },
  async ({ file }, ctx) => {
    if (!ctx.locals.user) return unauthorized;
    try {
      await uploads.upload(file);
    } catch (err) {
      if (err instanceof UploadError) return fail({ file: err.message }, { status: err.status });
      throw err;
    }
  },
  { maxBytes: 25 * 1024 * 1024, keep: ["title"] },
);

export const uploadPage: Page = {
  path: "/upload/",
  meta: { title: "Upload" },
  render: ({ result }: Context<string, FormResult>) => (
    <main>
      {result?.ok && <p role="status">Uploaded.</p>}
      <Form encType="multipart/form-data">
        <label>Title <input name="title" value={String(result?.values?.title ?? "")} required /></label>
        {result?.errors?.title && <p role="alert">{result.errors.title[0]}</p>}
        <label>
          File
          <input name="file" type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif,.pdf" required />
        </label>
        {result?.errors?.file && <p role="alert">{result.errors.file[0]}</p>}
        <button type="submit">Upload</button>
      </Form>
    </main>
  ),
  action: saveUpload,
};
```

Name the exact types in the input, not `image/*`. Then the browser knows what you take, and a phone can convert a photo to one of them. With `image/*`, [Safari 26.4 and later](https://developer.apple.com/documentation/safari-release-notes/safari-26_4-release-notes) send a photo as it is, which can be HEIC, and that is refused. To keep such photos as they are, for a download, add `.heic` and `.heif` to `accept`.

A photo also says where and with what it was taken. Before you show one to others, write it again. That takes out all of it, turns the photo the right way up, and refuses what is no picture:

```ts
import { uploads } from "../lib/uploads";

export async function savePhoto(file: File) {
  const photo = await new Bun.Image(file, { maxPixels: 50_000_000 }).webp({ quality: 85 }).blob();
  return uploads.upload(photo);
}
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
| API & direct uploads | Raw API: `uploads.receive(req)`. Direct (up to 5 GiB): `presignPut({ mime, size, filename, meta })` + `complete(req)` (catch `UploadError` → `err.toResponse()`). The address takes one file of exactly that `size`; send it with the `headers` you get. Until `complete()` it is a download for everybody, whatever it is. Mount `uploads.handle(req)` on `GET`/`PUT /api/files` in dev, call `uploadDirect(file, { presignUrl, completeUrl, onProgress, signal })` (`bloodjet/uploads/client`). |
| `accept` | **Files that a page may show:** `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `video/mp4`, `video/quicktime` (`.mov`), `video/webm`, `audio/mpeg` (`.mp3`), `audio/mp4` (`.m4a`), or `image/*`, `video/*`, `audio/*` for those of one kind. Never SVG, which can run code. What is sent as a video or sound can be a playlist, and then the browser that plays it loads from any address the sender chose. [`csp: true`](./routing-and-forms.md) stops that. **Files that are only downloads:** an ending such as `.pdf`, `.docx`, `.csv` or `.svg`, or `application/octet-stream` for any file. Anything else in `accept` stops the start with an error. |
| What a visitor says | The type that the browser names, or else the ending of the file's name, picks among what `accept` has. A refused file is answered with `415` and the endings that you take; `presignPut()` refuses before the visitor sends it. A file that is only known by its ending needs a name, so send it in a form, or with its `filename`. |
| Content is never looked at | A page that calls itself `photo.png` is stored as `image/png`, and every browser then shows a broken picture. So `accept` says nothing about what is in a file: it can be damaged, a virus, or a ZIP that unpacks to far more than its size. Check it yourself before your code or a colleague opens it. For pictures, `Bun.Image` above does that. |
| Downloads | They end in `.bin`, have the type `application/octet-stream`, and are only ever given out as an `attachment`. The answer to the upload has the visitor's name of the file in `filename`. Keep it, and pass it to `download(key, req, { filename })`. |
| Safety & replacement | Private by default (`publicUrl`/`acl` opts in). A file gets its key when all of it has arrived, and until then a larger one waits in `_pending/` (`overwrite: true` replaces keys). An uploader gives out only finished files under its own `prefix`, which is a folder with or without the last `/`: for any other key, such as one in `_pending/`, `download()` answers `404`, `presignGet()` and `delete()` throw an `UploadError` with status `404`, and `exists()` is `false`. Check yourself which visitor may have which file. Every download from Bloodjet sends `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`. With `disposition: "inline"` a file that a page may show is shown, and nothing else. |
| Limits, S3 & downloads | `maxBytes` is all an uploader needs for a request it reads itself. A file inside a form also needs `maxBytes` on the action, or `Site.limits.body` above its 10 MB. `localStorage("files")` keeps its files in `.data/uploads/files/`, a folder that no build reads or publishes ([the data of a site](deploy.md#the-data-of-a-site)). Two uploaders with the same name share their files. `s3Storage()` takes the options of `Bun.S3Client`, or its environment variables (`S3_BUCKET`, `S3_ACCESS_KEY_ID` and so on); a signed local address allows one operation on one key until it expires. Each address and each token for `complete()` works once, whichever worker or server it reaches, because an empty file in `_pending/` of the storage says that it was used. `localStorage()` clears `_pending/` of what is older than a day. S3 itself takes a file at a signed address until it expires, but such a file is never shown without the token. AWS S3, Cloudflare R2 and RustFS can write that mark, and any key without `overwrite: true`, in one step (`If-None-Match`). On a storage that says it doesn't know this (`NotImplemented`), such as Backblaze B2, or that ignores it, two calls at the same moment can both pass. A storage that is busy or in trouble is asked up to three times. After that, or with any other refusal, nothing is written: the upload fails with `STORAGE_ERROR`, and the log has the status and the code of the storage. A large file gets its key by a copy inside the storage, so it doesn't pass your server again, except on a storage without `CopyObject`. A web server in front of a folder goes by the ending of a name, so `keyGenerator` gets the right one as `ext`, and in `filename` it has replaced the visitor's (`a.b.html` is `a_b.bin`). The name that a file is saved under ends as its type does too: `setup.exe` sent as a PNG is saved as `setup.png`. A key with any other ending is an error. Give `publicUrl` a domain of its own: one on the site's own domain stops the build, the start and the check. Never allow it in `script-src` either, because a bucket sends no `nosniff`, so a page could load a download from there as a script. On S3, allow CORS `PUT` with `Content-Type` and `Content-Disposition`, and set a rule that deletes `_pending/` and unfinished multipart uploads after 1 day, not earlier than addresses expire (1 hour at most). S3 clears nothing in `_pending/` by itself, and `acl` never applies there. `download()` supports `HEAD`/`Range`. `presignGet()` signs URLs. With `localStorage()` Bloodjet answers them like `download()`. With `s3Storage()` the storage answers by itself, with the same type and disposition but without `nosniff` and `sandbox`. Use `download()` where the headers matter. |
