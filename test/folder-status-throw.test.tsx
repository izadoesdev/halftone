import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { rmSafe } from "./_platform";

let root: string;
const write = (rel: string, body: string) => Bun.write(join(root, rel), body);

beforeEach(() => {
  root = import.meta.dir + "/.folder-status-" + Bun.randomUUIDv7();
});

afterEach(async () => {
  await rmSafe(root);
});

test("folder-level not-found.tsx, forbidden.tsx, and unauthorized.tsx handle thrown status symbols identically to returned ones", async () => {
  await write("site.tsx", "export default { visitor: null };");
  await write("routes/page.tsx", `export default function Home() { return <main>HOME</main>; }`);
  await write("routes/not-found.tsx", `export default function RootNF() { return <main>ROOT-404</main>; }`);
  await write("routes/sub/not-found.tsx", `export default function SubNF() { return <main>SUB-404</main>; }`);
  await write("routes/sub/forbidden.tsx", `export default function SubForb() { return <main>SUB-403</main>; }`);
  await write("routes/sub/unauthorized.tsx", `export default function SubUnauth() { return <main>SUB-401</main>; }`);
  await write(
    "routes/sub/page.tsx",
    `import { forbidden, notFound, unauthorized } from "bloodjet";
    export const live = true;
    export const meta = ({ searchParams }: any) => {
      if (searchParams.m === "meta-nf") throw notFound;
      return { title: "Sub" };
    };
    export default async function Sub({ searchParams }: any) {
      if (searchParams.m === "throw-nf") throw notFound;
      if (searchParams.m === "throw-403") throw forbidden;
      if (searchParams.m === "throw-401") throw unauthorized;
      if (searchParams.m === "ret-nf") return notFound;
      return <main>SUB-OK</main>;
    }`,
  );
  await write(
    "routes/sub/sync/page.tsx",
    `import { notFound } from "bloodjet";
    export const live = true;
    export default function SyncSub({ searchParams }: any) {
      if (searchParams.m === "throw-nf") throw notFound;
      return <main>SYNC-OK</main>;
    }`,
  );

  await publish(root);
  for (const open of [start, dev]) {
    using srv = await open(root, 0);
    const get = (p: string) => fetch(new URL(p, srv.url), { headers: { Accept: "text/html" } });

    for (const [path, status, marker] of [
      ["/sub/?m=ret-nf", 404, "SUB-404"],
      ["/sub/?m=throw-nf", 404, "SUB-404"],
      ["/sub/?m=meta-nf", 404, "SUB-404"],
      ["/sub/sync/?m=throw-nf", 404, "SUB-404"],
      ["/sub/?m=throw-403", 403, "SUB-403"],
      ["/sub/?m=throw-401", 401, "SUB-401"],
    ] as const) {
      const r = await get(path);
      const html = await r.text();
      expect(r.status).toBe(status);
      expect(html).toContain(marker);
      expect(html).not.toContain("ROOT-404");
    }
  }
});
