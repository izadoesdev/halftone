import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { crc32 } from "node:zlib";
import type { ResolvedConfig } from "../routing/rules";
import { bloodVersion, resolveBloodBinary } from "./compiler";
import { buildBloodTable, buildTrailer, TABLE_FOOTER_LEN } from "./table";

function throwIncomplete(kind: "binary" | "docker", reasons: readonly string[]): never {
  const label = kind === "binary" ? "a Blood binary" : "a Blood scratch Docker image";
  throw new Error(
    `Cannot build ${label} because this site needs Bun:\n${reasons.map((r) => `  - ${r}`).join("\n")}\nUse "bloodjet build --target ${kind}" (without --engine blood) to bundle Bun with this site.`,
  );
}

/** Pack a complete static Bloodjet site into one self-serving native executable. */
export async function packBloodSite(
  rootDir: string,
  outPath: string,
  options?: { json?: boolean; staticLink?: boolean },
) {
  const started = performance.now();
  const root = resolve(rootDir);
  const table = await buildBloodTable(root);
  if (!table.complete) throwIncomplete("binary", table.bunReasons);
  const binary = await resolveBloodBinary(root, {
    staticLink: options?.staticLink,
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

/** Emit a FROM scratch Dockerfile (and statically-linked server binary on Linux) for a complete static site. */
export async function buildBloodDocker(
  rootDir: string,
  config: ResolvedConfig,
  options?: { json?: boolean; port?: number; outDir?: string; baseImage?: string },
) {
  const root = resolve(rootDir);
  const table = await buildBloodTable(root);
  if (!table.complete) throwIncomplete("docker", table.bunReasons);

  const outDir = resolve(root, options?.outDir ?? ".bloodjet/docker");
  const img = options?.baseImage ?? "oven/bun:1.5-slim";
  const port = options?.port ?? 4381;
  const healthPath = `${config.basePath || ""}/_bloodjet/health`;
  const df = resolve(outDir, "Dockerfile");
  const di = resolve(outDir, "Dockerfile.dockerignore");
  const files = [df, di];

  await mkdir(outDir, { recursive: true });
  if (process.platform === "linux") {
    const packed = await packBloodSite(root, resolve(outDir, "server"), { json: options?.json, staticLink: true });
    files.push(packed.out);
  }
  await Promise.all([
    Bun.write(
      df,
      [
        `# syntax=docker/dockerfile:1`,
        `FROM ${img} AS build`,
        `WORKDIR /app`,
        `RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates curl git clang lld && rm -rf /var/lib/apt/lists/*`,
        `COPY package.json bun.lock* ./`,
        `RUN bun install --frozen-lockfile`,
        `RUN bash node_modules/bloodjet/native/setup.sh /tmp/blood`,
        `COPY . .`,
        `RUN BLOODJET_BLOOD=/tmp/blood/blood BLOODJET_BLOOD_STATIC=1 bun node_modules/.bin/bloodjet build . --target binary --engine blood --outfile .bloodjet/docker/server`,
        `FROM scratch AS runner`,
        `ENV HOST=0.0.0.0 PORT=${port}`,
        `COPY --from=build /app/.bloodjet/docker/server /server`,
        `USER 65532:65532`,
        `EXPOSE ${port}`,
        `STOPSIGNAL SIGTERM`,
        `HEALTHCHECK --interval=30s --timeout=3s --start-period=2s CMD ["/server","--healthcheck",${JSON.stringify(healthPath)}]`,
        `ENTRYPOINT ["/server"]`,
        ``,
      ].join("\n"),
    ),
    Bun.write(
      di,
      `node_modules\n.git\n.DS_Store\n.env\n.env.*\n*.log\n.bloodjet*\n.vercel\ndist-binary\ntest\n${config.distDir}\n`,
    ),
  ]);
  return { target: "docker" as const, outDir, files };
}
