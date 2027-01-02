import { afterEach, beforeEach, expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { join } from "node:path";
import { memoryCacheStore, revalidate, setCacheStore } from "../src/batteries/cache";
import { publish } from "../src/build/build";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.shared-enc-" + Bun.randomUUIDv7();
  setCacheStore(memoryCacheStore());
});

afterEach(async () => {
  await rmSafe(root);
});

type Case = {
  label: string;
  header: string | null;
  expectedStatus: number;
  expectedEnc: "br" | "gzip" | null;
};

const CASES: Case[] = [
  { label: "star", header: "*", expectedStatus: 200, expectedEnc: "br" },
  { label: "upper-BR", header: "BR", expectedStatus: 200, expectedEnc: "br" },
  { label: "br-q0", header: "br;q=0", expectedStatus: 200, expectedEnc: null },
  { label: "identity-q0", header: "identity;q=0", expectedStatus: 406, expectedEnc: null },
  { label: "x-brotli", header: "x-brotli", expectedStatus: 200, expectedEnc: null },
  { label: "gzip-q1", header: "gzip;q=1.0", expectedStatus: 200, expectedEnc: "gzip" },
  { label: "empty", header: "", expectedStatus: 200, expectedEnc: null },
  { label: "missing", header: null, expectedStatus: 200, expectedEnc: null },
  { label: "junk", header: ";;;, br;q=abc, invalid=1", expectedStatus: 200, expectedEnc: null },
  { label: "br", header: "br", expectedStatus: 200, expectedEnc: "br" },
];

async function fetchRaw(url: string, acceptEncoding: string | null, accept?: string) {
  const headers = new Headers();
  if (acceptEncoding !== null) headers.set("Accept-Encoding", acceptEncoding);
  if (accept) headers.set("Accept", accept);
  // Use Bun's decompress: false so we verify exact wire Content-Encoding and decompress bytes ourselves.
  const res = await fetch(url, { headers, decompress: false });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, ce: res.headers.get("content-encoding"), bytes };
}

function decodeBody(ce: string | null, bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (ce === "br") return new Uint8Array(brotliDecompressSync(bytes));
  if (ce === "gzip") return new Uint8Array(Bun.gunzipSync(bytes));
  if (ce === null) return bytes;
  throw new Error(`Unexpected Content-Encoding: ${ce}`);
}

test("revalidate fast path negotiates Accept-Encoding identically to delivery.ts across every order and decodes byte-for-byte", async () => {
  await write(
    "site.tsx",
    `import type { Site } from "bloodjet";
    export default {
      origin: "https://example.com",
      visitor: null, pages: [
        { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
        {
          path: "/reval/",
          revalidate: 60,
          render: () => (
            <main>
              <h1>Shared Encoding Test</h1>
              <p>{"The quick brown fox jumps over the lazy dog. ".repeat(40)}</p>
            </main>
          ),
        },
        {
          path: "/reval-small-md/",
          revalidate: 60,
          markdown: () => "hi",
          render: () => <main><h1>Tiny MD</h1><p>{"body content ".repeat(30)}</p></main>,
        },
      ],
    } satisfies Site;`,
  );

  await publish(root);
  using srv = await start(root, 0);
  const url = srv.url.origin + "/reval/";

  // Capture canonical plain HTML and plain Markdown bytes first.
  const canonHtml = await fetchRaw(url, null);
  expect(canonHtml.status).toBe(200);
  expect(canonHtml.ce).toBeNull();
  const canonMd = await fetchRaw(url, null, "text/markdown");
  expect(canonMd.status).toBe(200);
  expect(canonMd.ce).toBeNull();

  // Rotate starting case across EVERY case (forward and reverse) after revalidating so each case gets to warm slot.bake first.
  const orders: Case[][] = [];
  for (let startIdx = 0; startIdx < CASES.length; startIdx++) {
    orders.push([...CASES.slice(startIdx), ...CASES.slice(0, startIdx)]);
  }
  orders.push([...CASES].reverse());

  for (const order of orders) {
    // Revalidate forces a fresh FastPageSlot with empty bake without waiting a second.
    await revalidate("/reval/");
    // Prime cache entry (cold miss -> populates FastPageSlot with empty bake).
    const warm = await fetchRaw(url, null);
    expect(warm.status).toBe(200);
    expect(warm.bytes).toEqual(canonHtml.bytes);

    // Hit warm tryFast in this exact order, twice so both first-bake and cached-bake paths run.
    for (let pass = 0; pass < 2; pass++) {
      for (const c of order) {
        const r = await fetchRaw(url, c.header);
        expect({ label: c.label, pass, status: r.status, ce: r.ce }).toEqual({
          label: c.label,
          pass,
          status: c.expectedStatus,
          ce: c.expectedEnc,
        });
        if (c.expectedStatus === 200) {
          expect(decodeBody(r.ce, r.bytes)).toEqual(canonHtml.bytes);
        }
      }
    }

    // Same check for negotiated Markdown twin on the warm fast path.
    for (const c of order) {
      const r = await fetchRaw(url, c.header, "text/markdown");
      expect({ label: "md:" + c.label, status: r.status, ce: r.ce }).toEqual({
        label: "md:" + c.label,
        status: c.expectedStatus,
        ce: c.expectedEnc,
      });
      if (c.expectedStatus === 200) {
        expect(decodeBody(r.ce, r.bytes)).toEqual(canonMd.bytes);
      }
    }
  }

  // Incompressible (< 128 B) Markdown twin: even with Accept-Encoding: br or *, actual encoding is plain (never Content-Encoding: br),
  // and Accept-Encoding: br, identity;q=0 returns 406 because no br representation exists.
  const smallUrl = srv.url.origin + "/reval-small-md/";
  await fetchRaw(smallUrl, null); // prime
  for (const ae of ["*", "BR", "br", "gzip;q=1.0", "x-brotli", "", null]) {
    const r = await fetchRaw(smallUrl, ae, "text/markdown");
    expect(r.status).toBe(200);
    expect(r.ce).toBeNull();
    expect(new TextDecoder().decode(r.bytes)).toBe("hi\n");
  }
  const rNoPlain = await fetchRaw(smallUrl, "br, identity;q=0", "text/markdown");
  expect(rNoPlain.status).toBe(406);
});
