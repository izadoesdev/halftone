import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { crc32 } from "node:zlib";
import { bloodVersion, resolveBloodBinary } from "./compiler";
import { buildBloodTable, buildTrailer, TABLE_FOOTER_LEN } from "./table";

/** Pack a complete static Bloodjet site into one self-serving executable (same binary as `--engine blood`). */
export async function packBloodSite(rootDir: string, outPath: string, options?: { json?: boolean }) {
  const started = performance.now();
  const root = resolve(rootDir);
  const table = await buildBloodTable(root);
  if (!table.complete) {
    throw new Error(
      `bloodjet pack cannot pack this site because it needs Bun:\n${table.bunReasons.map((r) => `  - ${r}`).join("\n")}`,
    );
  }
  const binary = await resolveBloodBinary(root, {
    onCompile: () => {
      if (!options?.json) console.error(`Compiling Blood ${bloodVersion} native engine (cached for future runs)...`);
    },
  });
  const [stubBytes, tableFile] = await Promise.all([Bun.file(binary).bytes(), Bun.file(table.tablePath).bytes()]);
  const payload = tableFile.subarray(0, tableFile.byteLength - TABLE_FOOTER_LEN);
  const combined = Buffer.concat([
    stubBytes,
    payload,
    buildTrailer(stubBytes.byteLength, payload.byteLength, crc32(payload)),
  ]);
  const out = resolve(outPath);
  await mkdir(resolve(out, ".."), { recursive: true });
  const tmp = `${out}.tmp-${Bun.randomUUIDv7()}`;
  try {
    await Bun.write(tmp, combined);
    await chmod(tmp, 0o755);
    await rename(tmp, out);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return {
    out,
    routes: table.routeCount,
    stubBytes: stubBytes.byteLength,
    payloadBytes: payload.byteLength,
    binaryBytes: combined.byteLength,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

export async function runPackCli(rawArgs: string[]): Promise<void> {
  let targetDir = ".",
    outPath = "./bloodjet-site",
    json = false,
    hasTarget = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (a === "-h" || a === "--help")
      return void console.log("Usage: bloodjet pack [dir] [-o <output-executable>] [--json]");
    if (a === "--json") json = true;
    else if (a === "-o" || a === "--out" || a.startsWith("--out=")) {
      outPath = a.includes("=") ? a.slice(6) : (rawArgs[++i] ?? "");
      if (!outPath) throw new Error("bloodjet pack: -o requires an output path.");
    } else if (a.startsWith("-")) throw new Error(`Unknown pack option: ${a}`);
    else if (!hasTarget) (targetDir = a), (hasTarget = true);
    else throw new Error(`Unexpected extra argument: ${a}`);
  }
  const res = await packBloodSite(targetDir, outPath, { json });
  if (json) console.log(JSON.stringify({ ok: true, ...res }));
  else console.log(`Bloodjet packed ${res.routes} routes -> ${res.out} (${res.binaryBytes} B) in ${res.elapsedMs} ms`);
}
