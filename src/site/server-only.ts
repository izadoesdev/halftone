import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

const EXP = /^((bloodjet\/)?server-only|bloodjet\/(env|server|build))$/;
const OWN = /(^|\/)src\/(?:site\/)?(server-only|env)\.ts$/;
const CONV = /(^|\/)server\/|\.server(\.[^/]+)*$/;
const norm = (p: string) => p.replaceAll("\\", "/").split(/[?#]/, 1)[0];
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const rel = (p: string, r: string) => (isAbsolute(p) ? relative(real(r), real(p)).replaceAll("\\", "/") : p);
const deny = (p: string, by?: string): never => {
  throw new Error(`Server-only "${p}" in browser${by ? ` (${by})` : ""}`);
};
const conv = (p: string, r: string) => !/(?:^|\/)node_modules\//.test(p) && CONV.test(rel(p, r));

export const assertServerOnly = () => {
  if ((process as { browser?: boolean }).browser || (typeof window !== "undefined" && typeof Bun === "undefined"))
    throw new Error("Server-only in browser");
};
assertServerOnly();

export const serverOnlyPlugin = (root = process.cwd()): Bun.BunPlugin => ({
  name: "bloodjet-server-only",
  target: "browser",
  setup(b) {
    b.onResolve({ filter: /server|bloodjet\/(env|build)|src[\\/](?:site[\\/])?env\.ts$/ }, ({ path, importer }) => {
      const p = norm(path);
      if (EXP.test(p) || OWN.test(p) || (!norm(importer).includes("/node_modules/") && conv(p, root)))
        deny(path, importer);
      return undefined;
    });
    b.onLoad({ filter: /server|src[\\/](?:site[\\/])?env\.ts$/ }, ({ path }) => {
      const p = norm(path);
      if (OWN.test(p) || conv(p, root)) deny(OWN.test(p) ? path : rel(p, root));
      return undefined;
    });
  },
});
