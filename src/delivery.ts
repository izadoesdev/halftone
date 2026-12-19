const cache = ".halftone-cache/http/";
const text = /^(text\/|image\/svg\+xml|application\/(?:[\w.-]+\+)?(?:xml|json|javascript|wasm)\b)/;
const compressible = (size: number, mime: string) => size >= 128 && text.test(mime);
const key = (bytes: Uint8Array) => Bun.hash(bytes).toString(36);

async function brotli(bytes: Uint8Array<ArrayBuffer>) {
  const stream = new CompressionStream("brotli" as CompressionFormat);
  return new Response(new Blob([bytes]).stream().pipeThrough(stream)).bytes();
}

export async function prepare(root: string, files: Map<string, Blob>) {
  const unused = new Set(new Bun.Glob(cache + "*.{br,gz}").scanSync({ cwd: root }));
  const seen = new Set<string>();
  for (const [name, file] of files) {
    if (!compressible(file.size, Bun.file(name).type)) continue;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = key(bytes);
    if (seen.has(hash)) continue;
    seen.add(hash);
    for (const ext of ["br", "gz"]) {
      const path = cache + hash + "." + ext;
      if (unused.delete(path)) continue;
      const encoded = ext === "br" ? await brotli(bytes) : Bun.gzipSync(bytes, { level: 9 });
      if (encoded.length >= bytes.length) continue;
      const target = root + "/" + path;
      const temp = target + "." + Bun.randomUUIDv7();
      await Bun.write(temp, encoded);
      await Bun.$`mv ${temp} ${target}`;
    }
  }
  for (const path of unused) await Bun.file(root + "/" + path).delete();
}

function choose<T>(header: string | null, plain: T, br?: T, gzip?: T) {
  if (!header) return plain;
  if (!header.includes(";")) {
    if (br && /(?:^|,)\s*(?:br|\*)\s*(?:,|$)/i.test(header)) return br;
    if (gzip && /(?:^|,)\s*(?:gzip|\*)\s*(?:,|$)/i.test(header)) return gzip;
    return plain;
  }
  const weights = new Map<string, number>();
  for (const token of header.toLowerCase().split(",")) {
    const [name, weight] = token.trim().split(/\s*;\s*q\s*=\s*/);
    const q = Number(weight ?? 1);
    weights.set(name, q >= 0 && q <= 1 ? q : 0);
  }
  const wildcard = weights.get("*");
  const brotli = br ? (weights.get("br") ?? wildcard ?? 0) : 0;
  const gz = gzip ? (weights.get("gzip") ?? wildcard ?? 0) : 0;
  const identity = weights.get("identity");
  if (brotli > 0 && brotli >= gz && brotli >= (identity ?? 0)) return br;
  if (gz > 0 && gz >= (identity ?? 0)) return gzip;
  return (identity ?? wildcard) === 0 ? undefined : plain;
}

function unacceptable() {
  return new Response(null, { status: 406, headers: { Vary: "Accept-Encoding" } });
}

export function privatePage(req: Request, html: string) {
  // Compress live HTML with fast gzip. Static responses get the slower Brotli pass at build time.
  const format = choose(
    req.headers.get("accept-encoding"),
    "identity",
    undefined,
    html.length >= 512 ? "gzip" : undefined,
  );
  if (!format) return unacceptable();
  const gzip = format === "gzip";
  return new Response(gzip ? Bun.gzipSync(html, { level: 1 }) : html, {
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(gzip && { "Content-Encoding": "gzip" }),
    },
  });
}

export async function asset(
  root: string | undefined,
  file: Blob,
  headers: Record<string, string>,
  status = 200,
) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = key(bytes);
  const etag = `W/"${hash}"`;
  const canCompress = root && compressible(bytes.length, file.type);
  const common = { ...headers, ETag: etag, ...(canCompress && { Vary: "Accept-Encoding" }) };
  const plain = new Response(bytes, { status, headers: common });
  async function variant(ext: string, encoding: string) {
    if (!root || !canCompress) return;
    const sidecar = Bun.file(root + "/" + cache + hash + "." + ext);
    const encoded = await sidecar.bytes().catch((error: Bun.SystemError) => {
      if (error.code !== "ENOENT") throw error;
    });
    // A copied dist still compresses even when its build cache was left behind.
    const data = encoded ?? (ext === "br" ? await brotli(bytes) : Bun.gzipSync(bytes));
    if (data.length >= bytes.length) return;
    return new Response(data, {
      status,
      headers: { ...common, "Content-Encoding": encoding },
    });
  }
  const [br, gzip] = await Promise.all([variant("br", "br"), variant("gz", "gzip")]);
  return (req: Request) => {
    const response = choose(req.headers.get("accept-encoding"), plain, br, gzip);
    if (!response) return unacceptable();
    const match = req.headers.get("if-none-match");
    if (
      status === 200 &&
      match &&
      (match === etag ||
        match === "*" ||
        match.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag.slice(2)))
    ) {
      return new Response(null, { status: 304, headers: common });
    }
    return response.clone();
  };
}
