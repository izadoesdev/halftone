import { constants } from "node:fs";
import { mkdir, open, readdir } from "node:fs/promises";
import { version } from "../../package.json";
import { basename, join, resolve } from "../core/paths";
import { sanitizeTerminalLine, writeJson, writeOut } from "../core/terminal";

const TEMPLATES_DIR = resolve(import.meta.dir, "../../templates");
const PKG_DIR = basename(resolve(import.meta.dir, "..")) === "dist" ? "dist" : "src";
const STARTER_FILES = ["site.tsx", "boost.ts", "engine.svg", "style.css", "mark.png"] as const;
const GITIGNORE =
  "node_modules/\ndist/\n.bloodjet/\n.bloodjet-*/\n.data/\ndist-binary/\n.vercel/\n.env\n.env.*\n!.env.example\n";
const TSCONFIG =
  JSON.stringify(
    {
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        jsxImportSource: "preact",
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
        paths: {
          react: [`./node_modules/bloodjet/${PKG_DIR}/react-compat.d.ts`],
          "react-dom": ["./node_modules/preact/compat/"],
          "react-dom/*": ["./node_modules/preact/compat/*"],
          "react/jsx-runtime": [`./node_modules/bloodjet/${PKG_DIR}/jsx-runtime.d.ts`],
          "preact/jsx-runtime": [`./node_modules/bloodjet/${PKG_DIR}/jsx-runtime.d.ts`],
        },
      },
    },
    null,
    2,
  ) + "\n";

async function writeAgentFiles(root: string) {
  const template = await Bun.file(join(TEMPLATES_DIR, "AGENTS.md")).text();
  const agents = template.replace("{{VERSION}}", version);
  const created: string[] = [];
  const skipped: string[] = [];
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  for (const [name, content] of [
    ["AGENTS.md", agents],
    ["CLAUDE.md", "@AGENTS.md\n"],
  ] as const) {
    const target = join(root, name);
    try {
      const fh = await open(target, flags, 0o666);
      try {
        await fh.writeFile(content, "utf8");
      } finally {
        await fh.close();
      }
      created.push(name);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST" || code === "ELOOP") {
        skipped.push(name);
      } else {
        throw err;
      }
    }
  }
  return { created, skipped };
}

export async function init(directory: string, options?: { agentsOnly?: boolean; json?: boolean }) {
  const root = resolve(directory);
  if (options?.agentsOnly) {
    await mkdir(root, { recursive: true });
    const { created, skipped } = await writeAgentFiles(root);
    if (options.json) {
      writeJson({ ok: true, root, created, skipped });
    } else {
      const made = created.join(", ") || "none";
      const kept = skipped.join(", ") || "none";
      writeOut(`Bloodjet agent files in ${sanitizeTerminalLine(root)}: created [${made}], kept existing [${kept}]`);
    }
    return;
  }

  const existing = await readdir(root).catch((err: Bun.SystemError) =>
    err.code === "ENOENT" ? null : Promise.reject(err),
  );
  const allowed = new Set([".git", "AGENTS.md", "CLAUDE.md"]);
  if (existing?.some((name) => !allowed.has(name))) {
    throw new Error(
      `Refusing to initialize non-empty directory: ${root}. Pass an empty directory, or use "bloodjet init --agents".`,
    );
  }

  await mkdir(root, { recursive: true });
  const name =
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[._-]+|[._-]+$/g, "") || "bloodjet-site";
  const pkg = {
    name,
    private: true,
    type: "module",
    scripts: { dev: "bloodjet dev", build: "bloodjet build", start: "bloodjet start", check: "bloodjet check" },
    dependencies: { bloodjet: `^${version}`, preact: "^11.3.0" },
    devDependencies: { "@types/bun": "^1.5.0" },
  };

  await Promise.all([
    Bun.write(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n"),
    Bun.write(join(root, "tsconfig.json"), TSCONFIG),
    Bun.write(join(root, ".gitignore"), GITIGNORE),
    ...STARTER_FILES.map((file) => Bun.write(join(root, file), Bun.file(join(TEMPLATES_DIR, file)))),
  ]);

  const agentFiles = await writeAgentFiles(root);
  if (options?.json) {
    writeJson({ ok: true, root, version, agentFiles });
    return;
  }
  const safeDir = sanitizeTerminalLine(directory);
  const quoted = /[^\w./@-]/.test(safeDir) ? `'${safeDir.replaceAll("'", "'\\''")}'` : safeDir;
  const cdLine = directory === "." ? "" : `  cd ${quoted}\n`;
  writeOut(`Created Bloodjet site in ${sanitizeTerminalLine(root)}\n\n${cdLine}  bun install\n  bun run dev`);
}
