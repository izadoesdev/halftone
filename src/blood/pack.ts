import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { bloodVersion, resolveBloodBinary } from "./compiler";
import { buildBloodTable, buildTrailer, TABLE_FOOTER_LEN } from "./table";

/** Pack a complete static Bloodjet site into one self-serving native executable. */
export async function packBloodSite(rootDir: string, outPath: string, options?: { json?: boolean }) {
  const started = performance.now();
  const root = resolve(rootDir);
  const table = await buildBloodTable(root);
  if (!table.complete) {
    throw new Error(
      `Cannot build a Blood binary because this site needs Bun:\n${table.bunReasons.map((r) => `  - ${r}`).join("\n")}\nUse "bloodjet build --target binary" (without --engine blood) to bundle Bun with this site.`,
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
  const out = resolve(root, outPath);
  await mkdir(dirname(out), { recursive: true });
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
