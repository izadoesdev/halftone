import { basename, join, resolve } from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import { version } from "../../package.json";
import { resolveInstallSpec } from "../core/source";

const TEMPLATES_DIR = resolve(import.meta.dir, "../../templates");
const STARTER_FILES = ["site.tsx", "boost.ts", "engine.svg", "style.css", "mark.png"] as const;
const GITIGNORE = "node_modules/\ndist/\n.bloodjet-cache/\n.bloodjet-*/\n";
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
          react: ["./node_modules/preact/compat/"],
          "react-dom": ["./node_modules/preact/compat/"],
          "react-dom/*": ["./node_modules/preact/compat/*"],
          "react/jsx-runtime": ["./node_modules/preact/jsx-runtime/"],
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
  for (const [name, content] of [
    ["AGENTS.md", agents],
    ["CLAUDE.md", "@AGENTS.md\n"],
  ] as const) {
    const target = join(root, name);
    if (await Bun.file(target).exists()) {
      skipped.push(name);
    } else {
      await Bun.write(target, content);
      created.push(name);
    }
  }
  return { created, skipped };
}

/** Scaffold a new Bloodjet site in an empty or new directory, or add AGENTS.md/CLAUDE.md safely with `agentsOnly`. */
export async function init(directory: string, options?: { agentsOnly?: boolean; json?: boolean }) {
  const root = resolve(directory);
  if (options?.agentsOnly) {
    await mkdir(root, { recursive: true });
    const { created, skipped } = await writeAgentFiles(root);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, root, created, skipped }));
    } else {
      const made = created.join(", ") || "none";
      const kept = skipped.join(", ") || "none";
      console.log(`Bloodjet agent files in ${root}: created [${made}], kept existing [${kept}]`);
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
    dependencies: { bloodjet: resolveInstallSpec(), preact: "^11.3.0" },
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
    console.log(JSON.stringify({ ok: true, root, version, agentFiles }));
    return;
  }
  const quoted = /[^\w./@-]/.test(directory) ? `'${directory.replaceAll("'", "'\\''")}'` : directory;
  const cdLine = directory === "." ? "" : `  cd ${quoted}\n`;
  console.log(`Created Bloodjet site in ${root}\n\n${cdLine}  bun install\n  bun run dev`);
}
