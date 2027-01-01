import { afterAll, beforeAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { compile } from "../src/build/build";
import { publish } from "../src/build/publish";
import { dev } from "../src/dev/server";
import { createAppHandler, start } from "../src/server/serve";
import { useDataFolder } from "./_data-folder";

useDataFolder();

const root = `${import.meta.dir}/.development-${Bun.randomUUIDv7()}`;
const { NODE_ENV, UPLOAD_SECRET } = Bun.env;

beforeAll(async () => {
  delete Bun.env.UPLOAD_SECRET;
  const src = `${import.meta.dir}/../src`;
  await Bun.write(
    `${root}/site.tsx`,
    `import { actions, formAction } from "${src}/batteries/forms";
import { createTranslator } from "${src}/batteries/i18n";
import { createUploader, localStorage } from "${src}/batteries/uploads";
import { Form } from "${src}/render/navigation";

const uploads = createUploader({ storage: localStorage("files", { url: "/api/files" }), maxBytes: 1024, accept: ["image/*"] });
const t = createTranslator("en", {} as Record<string, string>);
const outcome = (run: () => unknown) => {
  try { return String(run()); } catch (error) { return "refused: " + (error as Error).message; }
};
let drawn = 0;
export default {
  origin: "https://example.com",
  og: { secret: "${"s".repeat(40)}", render: () => <div style={{ display: "flex" }}>{++drawn}</div> },
  visitor: null, pages: [
    { path: "/", meta: { title: "Home" }, body: <h1>Home</h1> },
    { path: "/live/", meta: { title: "Live" }, render: () => <>
      <p id="upload">{outcome(() => uploads.presignPut({ mime: "image/png", size: 1 }).token.length > 0)}</p>
      <p id="word">{outcome(() => t("missing.word"))}</p>
      <p id="form">{outcome(() => Form({ method: "get", action: "save", children: null }) && "a form")}</p>
      <p id="drawn">{drawn}</p>
    </>, action: actions({ save: formAction(() => {}), removeEverything: formAction(() => {}) }) },
  ],
};`,
  );
});
afterAll(async () => {
  for (const [name, value] of Object.entries({ NODE_ENV, UPLOAD_SECRET })) {
    if (value === undefined) delete Bun.env[name];
    else Bun.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

/** What a visitor gets to see where an author would be told about a mistake. */
async function visit(ask: (path: string, init?: RequestInit) => Promise<Response>) {
  const page = async () => (await ask("/live/")).text();
  const html = await page();
  const part = (id: string, from = html) => new RegExp(`id="${id}">([^<]*)<`).exec(from)?.[1];
  const picture = /\/_bloodjet\/og\/[^"]+\.png/.exec(html)![0];
  const drawnBefore = Number(part("drawn"));
  const pictures = [await ask(picture), await ask(picture)];
  const gone = await ask("/live/?_action=renamed", {
    method: "POST",
    headers: { Accept: "application/json", "Sec-Fetch-Site": "same-origin" },
    body: new URLSearchParams({ a: "b" }),
  });
  return {
    upload: part("upload"),
    word: part("word"),
    form: part("form"),
    pictures: pictures.map(({ status, headers }) => [status, headers.get("cache-control")?.includes("immutable")]),
    drawn: Number(part("drawn", await page())) - drawnBefore,
    gone: [gone.status, (await gone.text()).includes("removeEverything")],
  };
}

const FOR_VISITORS = {
  upload: "refused: Signing upload URLs in production requires UPLOAD_SECRET or an explicit secret option",
  word: "missing.word",
  form: "a form",
  pictures: [
    [200, true],
    [200, true],
  ],
  drawn: 1,
  gone: [409, false],
};

test.each([[undefined], [""], ["development"], ["test"], ["production"]])(
  "every server but our dev server is production, with NODE_ENV=%p",
  async (environment) => {
    if (environment === undefined) delete Bun.env.NODE_ENV;
    else Bun.env.NODE_ENV = environment;
    await publish(root, { json: true });
    using server = await start(root, 0);
    expect(await visit((path, init) => fetch(new URL(path, server.url), init))).toEqual(FOR_VISITORS);
    // A binary and Vercel have their files in memory.
    const app = await createAppHandler({ root, files: await compile(root), nativeRoutes: false });
    const ask = async (path: string, init?: RequestInit) =>
      (await app.fetch(new Request(`https://example.com${path}`, init))) as Response;
    expect(await visit(ask)).toEqual(FOR_VISITORS);
  },
);

test("our dev server is development, also with NODE_ENV=production", async () => {
  Bun.env.NODE_ENV = "production";
  using server = dev(root, 0);
  expect(await visit((path, init) => fetch(new URL(path, server.url), init))).toEqual({
    upload: "true",
    word: "refused: Missing &quot;missing.word&quot; in &quot;en&quot;",
    form: expect.stringContaining("refused: &lt;Form method="),
    pictures: [
      [200, false],
      [200, false],
    ],
    drawn: 2,
    gone: [409, true],
  });
});

test("a missing word stops the build, whatever NODE_ENV says", async () => {
  Bun.env.NODE_ENV = "production";
  const site = `${root}-build`;
  await Bun.write(
    `${site}/site.tsx`,
    `import { createTranslator } from "${import.meta.dir}/../src/batteries/i18n";
const Title = () => <h1>{createTranslator("en", {} as Record<string, string>)("missing.word")}</h1>;
export default { pages: [{ path: "/", meta: { title: "Home" }, body: <Title /> }] };`,
  );
  try {
    await expect(publish(site, { json: true })).rejects.toThrow('Missing "missing.word" in "en"');
  } finally {
    await rm(site, { recursive: true, force: true });
  }
});
