import { resolve } from "../core/paths";
import { writeJson, writeOut } from "../core/terminal";
import { readSitemapUrls } from "./sitemaps";

const DEFAULT_INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
const INDEXNOW_MAX_BATCH = 10_000;
const KEY_RE = /^[a-zA-Z0-9-]{8,128}$/;

export type IndexNowOptions = {
  host: string;
  key: string;
  urls: readonly string[];
  keyLocation?: string;
  endpoint?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
};
export type IndexNowResult = {
  ok: boolean;
  dryRun: boolean;
  host: string;
  endpoint: string;
  keyLocation: string;
  totalUrls: number;
  batches: { count: number; status: number }[];
};

function validateIndexNowKey(key: string): string {
  if (!KEY_RE.test(key)) throw new Error("Invalid IndexNow key. Must be 8-128 chars matching [a-zA-Z0-9-].");
  return key;
}

export async function submitIndexNow(opts: IndexNowOptions): Promise<IndexNowResult> {
  const key = validateIndexNowKey(opts.key);
  const host = opts.host.trim().toLowerCase();
  if (!host || /[\s/\\]/.test(host)) throw new Error(`Invalid IndexNow host: "${opts.host}"`);
  const ep = URL.parse(opts.endpoint ?? DEFAULT_INDEXNOW_ENDPOINT);
  if (!ep || !/^https?:$/.test(ep.protocol)) throw new Error(`Invalid IndexNow endpoint: "${opts.endpoint}"`);
  const keyLocation = opts.keyLocation ?? `https://${host}/${key}.txt`;
  if (URL.parse(keyLocation)?.host.toLowerCase() !== host)
    throw new Error(`IndexNow keyLocation must match host "${host}"`);

  const urls = [
    ...new Set(
      opts.urls.map((raw) => {
        const u = URL.parse(raw);
        if (!u || !/^https?:$/.test(u.protocol) || u.host.toLowerCase() !== host) {
          throw new Error(`IndexNow URL "${raw}" must be http(s) on host "${host}"`);
        }
        return u.href;
      }),
    ),
  ];
  if (!urls.length) throw new Error("No URLs provided for IndexNow submission");

  const batches: { count: number; status: number }[] = [];
  const fetcher = opts.fetchImpl ?? fetch;
  for (let i = 0; i < urls.length; i += INDEXNOW_MAX_BATCH) {
    const chunk = urls.slice(i, i + INDEXNOW_MAX_BATCH);
    if (opts.dryRun) {
      batches.push({ count: chunk.length, status: 0 });
      continue;
    }
    const res = await fetcher(ep.href, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key, keyLocation, urlList: chunk }),
    });
    batches.push({ count: chunk.length, status: res.status });
    if (res.status !== 200 && res.status !== 202) {
      return { ok: false, dryRun: false, host, endpoint: ep.href, keyLocation, totalUrls: urls.length, batches };
    }
  }
  return { ok: true, dryRun: !!opts.dryRun, host, endpoint: ep.href, keyLocation, totalUrls: urls.length, batches };
}

export async function readUrlsFromBuiltSitemaps(distDir: string): Promise<string[]> {
  const dir = resolve(distDir);
  if (!(await Bun.file(dir + "/sitemap.xml").exists()))
    throw new Error(`No sitemap.xml found in ${dir}. Run "bloodjet build" first.`);
  return readSitemapUrls(dir);
}

export async function runIndexNowCli(
  rawArgs: string[],
  loadConfig: (root: string) => Promise<{ config: { distDir: string } }>,
) {
  let dir = ".",
    hasDir = false,
    key = Bun.env.INDEXNOW_KEY ?? "",
    host = "",
    dryRun = false,
    json = false;
  let keyLocation: string | undefined, endpoint: string | undefined;
  const urls: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--key") key = rawArgs[++i] ?? "";
    else if (a === "--host") host = rawArgs[++i] ?? "";
    else if (a === "--key-location") keyLocation = rawArgs[++i];
    else if (a === "--endpoint") endpoint = rawArgs[++i];
    else if (a === "--url" && rawArgs[i + 1]) urls.push(rawArgs[++i]);
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--json") json = true;
    else if (!a.startsWith("-") && !hasDir) {
      // Written back too, because the command goes on in the folder of the site.
      dir = rawArgs[i] = resolve(a);
      hasDir = true;
    } else throw new Error(`Unknown indexnow option: ${a}`);
  }
  const root = resolve(dir);
  const { config } = await loadConfig(root);
  if (!urls.length) urls.push(...(await readUrlsFromBuiltSitemaps(resolve(root, config.distDir))));
  if (!host && urls.length) host = new URL(urls[0]).host;
  if (!key) throw new Error("Missing IndexNow key. Pass --key <key> or set INDEXNOW_KEY.");
  const result = await submitIndexNow({ host, key, urls, keyLocation, endpoint, dryRun });
  if (json) writeJson(result);
  else
    writeOut(
      `IndexNow ${result.dryRun ? "dry-run" : result.ok ? "submitted" : "failed"}: ${result.totalUrls} URL(s) for ${result.host} -> ${result.endpoint}`,
    );
  process.exitCode = result.ok ? 0 : 1;
}
