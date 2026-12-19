import { afterEach, beforeEach, expect, test } from "bun:test";
import { asset, prepare } from "../src/delivery";

let root: string;
const data = JSON.stringify({ countries: Array(240).fill("Palestine") });
const request = (accept: string, match?: string) =>
  new Request("http://localhost/", {
    headers: { "Accept-Encoding": accept, ...(match && { "If-None-Match": match }) },
  });

beforeEach(async () => {
  root = (await Bun.$`mktemp -d`.text()).trim();
});
afterEach(async () => {
  await Bun.$`rm -rf ${root}`;
});

test("negotiates the prepared snapshot, including weighted and excluded encodings", async () => {
  const file = Bun.file(root + "/dist/world.geojson");
  await Bun.write(file, data);
  await prepare(root, new Map([["/world.geojson", file]]));
  const get = await asset(root, file, { "Content-Type": file.type });
  const missing = await asset(root, file, { "Content-Type": file.type }, 404);
  await Bun.$`rm -rf ${root}`;
  for (const [accept, expected] of [
    ["GZip, BR", "br"],
    ["br;q=0.3, gzip;q=0.8", "gzip"],
    ["br;q=0, *;q=1", "gzip"],
    ["*;q=0, br; q=0.9", "br"],
    ["identity;q=1, *;q=0.3", null],
    ["br;q=0, gzip;q=0", null],
  ] as const) {
    const res = get(request(accept));
    expect(res.headers.get("content-encoding")).toBe(expected);
    const format = expected === "br" ? ("brotli" as CompressionFormat) : "gzip";
    const body = expected ? res.body?.pipeThrough(new DecompressionStream(format)) : res.body;
    expect(await new Response(body).text()).toBe(data);
  }
  expect(get(request("identity;q=0, br;q=0")).status).toBe(406);
  const etag = get(request("br")).headers.get("etag")!;
  const valid = get(request("gzip", `"old", ${etag.slice(2)}`));
  expect(valid.status).toBe(304);
  expect(valid.headers.get("vary")).toBe("Accept-Encoding");
  expect(missing(request("br", "*")).status).toBe(404);
});

test("skips tiny and binary assets and ignores stale sidecars after deployment", async () => {
  for (const [name, body] of [
    ["tiny.css", "p{}"],
    ["binary.png", data],
    ["page.html", data],
  ]) {
    const path = root + "/dist/" + name;
    await Bun.write(path, body);
    const file = Bun.file(path);
    await prepare(root, new Map([["/" + name, file]]));
    const get = await asset(root, file, { "Content-Type": file.type });
    const res = get(request("br, gzip"));
    expect(res.headers.get("content-encoding")).toBe(name === "page.html" ? "br" : null);
    const etag = res.headers.get("etag")!;
    expect(get(request("identity", etag)).status).toBe(304);
    await Bun.write(path, body + " changed");
    const cold = await asset(root, Bun.file(path), { "Content-Type": file.type });
    const refreshed = cold(request("gzip", etag));
    const decoded = refreshed.headers.has("content-encoding")
      ? refreshed.body?.pipeThrough(new DecompressionStream("gzip"))
      : refreshed.body;
    expect(await new Response(decoded).text()).toBe(body + " changed");
    expect(cold(request("gzip, identity;q=0")).status).toBe(name === "page.html" ? 200 : 406);
  }
});
