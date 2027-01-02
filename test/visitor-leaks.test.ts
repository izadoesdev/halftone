import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { getCacheStore } from "../src/batteries/cache";
import { createTestApp, findVisitorLeaks } from "../src/server/test-helpers";
import { linkDir, rmSafe } from "./_platform";

let root: string;
beforeEach(() => {
  root = `${import.meta.dir}/.site-${Bun.randomUUIDv7()}`;
});
afterEach(() => rmSafe(root));

/** `state` is module-level code. Each page is the body of a render function that has `who`, the visitor's name. */
async function write(state: string, pages: Record<string, string>, extra = "") {
  const list = Object.entries(pages).map(
    ([path, body]) => `{ path: "${path}", meta: { title: "Page", description: "d" }, ${extra}
      render: async ({ cookies }) => { const who = names[cookies.get("who")]; ${body} } }`,
  );
  await Bun.write(
    `${root}/site.tsx`,
    `// @ts-nocheck so that only what a test is about counts as an error
    const names = { a1: "Alice", b2: "Bob" };
    ${state}
    export default {
      visitor: ({ headers }) => new Bun.CookieMap(headers.get("cookie") ?? "").get("who"),
      pages: [{ path: "/", meta: { title: "Home", description: "d" }, body: "Home" }, ${list}] };`,
  );
}

async function check(paths: string[]) {
  const app = await createTestApp(root);
  const visitors = ["b2", "a1"].map((who) => app.session({ cookies: { who } }));
  return findVisitorLeaks(app, paths, [visitors[0]!, visitors[1]!]);
}

describe("findVisitorLeaks", () => {
  test("finds the last, the first and every visitor kept in a module-level variable", async () => {
    await write("let last = 'nobody'; let first; const all = [];", {
      "/last/": "if (who) last = who; return <p>{last}</p>;",
      "/first/": "first ??= who; return <p>{first}</p>;",
      "/all/": "if (who) all.push(who); return <p>{all.join()}</p>;",
    });
    const { leaks, skipped } = await check(["/last/", "/first/", "/all/"]);
    expect(skipped).toEqual([]);
    for (const page of ["/last/", "/first/", "/all/"]) {
      expect(leaks).toContainEqual({ page, seenBy: "signed-out visitor", words: ["Bob"] });
    }
  });

  test("finds a variable set by one page and shown by another, shared page", async () => {
    await write("let last = 'nobody';", { "/account/": "if (who) last = who; return <p>Account</p>;" });
    const site = await Bun.file(`${root}/site.tsx`).text();
    const shared = `{ path: "/a-shared/", meta: { title: "S", description: "d" }, revalidate: 60, render: () => <p>{last}</p> }`;
    await Bun.write(`${root}/site.tsx`, site.replace("] };", `, ${shared}] };`));
    const { leaks } = await check(["/a-shared/", "/account/"]);
    expect(leaks).toContainEqual({ page: "/a-shared/", seenBy: "signed-out visitor", words: ["Bob"] });
  });

  test("finds a variable that only mixes up two visitors who load the page at the same moment", async () => {
    await write("let current;", {
      "/race/": "current = who; await Bun.sleep(1); return <p>{current}</p>;",
    });
    const { leaks } = await check(["/race/"]);
    expect(leaks).toEqual([
      { page: "/race/", seenBy: "signed-out visitor", words: ["Bob"] },
      { page: "/race/", seenBy: "first visitor", words: ["Alice"] },
    ]);
  });

  test("finds a leak between two signed-in visitors when signed-out visitors only see the sign-in page", async () => {
    await write("let last;", {
      "/account/":
        "if (!who) return new Response(null, { status: 303, headers: { location: '/login/' } }); const shown = last; last = who; return <p>{shown}</p>;",
    });
    const { leaks } = await check(["/account/"]);
    expect(leaks).toEqual([{ page: "/account/", seenBy: "first visitor", words: ["Alice"] }]);
  });

  test("compares two signed-in visitors on a page that turns away whoever is signed out", async () => {
    await write(
      `import { forbidden, notFound, unauthorized } from "bloodjet";
      let last;
      const show = (who) => { const shown = last; last = who; return <p>{shown}</p>; };`,
      {
        "/no-session/": "return who ? show(who) : unauthorized;",
        "/no-right/": "return who ? show(who) : forbidden;",
        "/hidden/": "return who ? show(who) : notFound;",
        "/own/": "return who ? <p>{who}</p> : unauthorized;",
      },
    );
    for (const page of ["/no-session/", "/no-right/", "/hidden/"]) {
      expect(await check([page])).toEqual({
        leaks: [{ page, seenBy: "first visitor", words: ["Alice"] }],
        skipped: [],
      });
    }
    expect(await check(["/own/"])).toEqual({ leaks: [], skipped: [] });
  });

  test("names a page that one of the two visitors isn't shown, and still loads it", async () => {
    await write('import { forbidden } from "bloodjet"; let last = "nobody";', {
      "/admin/": "return who === 'Bob' ? <p>{who}</p> : forbidden;",
      "/expired/": "return new Response(null, { status: 303, headers: { location: '/login/' } });",
      "/ok/": "if (who) last = who; return <p>{last}</p>;",
    });
    const { leaks, skipped } = await check(["/admin/", "/expired/", "/ok/"]);
    expect(leaks).toEqual([{ page: "/ok/", seenBy: "signed-out visitor", words: ["Bob"] }]);
    expect(skipped.toSorted((a, b) => a.page.localeCompare(b.page))).toEqual([
      { page: "/admin/", reason: "answered 403", status: 403 },
      { page: "/expired/", reason: "answered 303", status: 303 },
    ]);
  });

  test("stays quiet about each visitor's own data, counters and lists of people", async () => {
    await write("let hits = 0;", {
      "/own/": "return <p>Hello {who ?? 'guest'}</p>;",
      "/hits/": "return <p>{++hits} visits</p>;",
      "/team/": "return <p>Alice, Bob {who}</p>;",
    });
    expect(await check(["/own/", "/hits/", "/team/"])).toEqual({ leaks: [], skipped: [] });
  });

  test("never mistakes changing values for a leak, and still finds a real one between them", async () => {
    await write(
      `const started = Date.now();
      const english = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
      const seconds = () => Math.round((started - Date.now()) / 40);
      let last = "nobody";
      const noise = () => \`\${Date.now()} \${Math.random()} \${new Date().toISOString()} \${crypto.randomUUID()}
        \${Math.floor(Date.now() / 1000)} \${new Date().toLocaleString("en")} \${new Date()} \${performance.now()}
        \${english.format(seconds(), "second")} \${english.format(Math.round(seconds() / 5), "minute")}\`;`,
      {
        "/one/": "return <main><h1>Hi</h1><p>{cookies.get('who') ?? 'x'} {Date.now()} {Math.random()}</p></main>;",
        "/many/": "return <p>{who} {noise()} {noise()}</p>;",
        "/list/": "return <ul>{[1, 2, 3].map(() => <li title={noise()}>{noise()}</li>)}</ul>;",
        "/shared-variable/": "if (who) last = who; return <p>{noise()} {last} {noise()}</p>;",
      },
    );
    for (let i = 0; i < 40; i++) {
      expect(await check(["/one/", "/many/", "/list/"])).toEqual({ leaks: [], skipped: [] });
    }
    const { leaks } = await check(["/one/", "/many/", "/list/", "/shared-variable/"]);
    expect(leaks).toEqual([{ page: "/shared-variable/", seenBy: "signed-out visitor", words: ["Bob"] }]);
  }, 60_000);

  test("lists pages that fail, and puts the site's own cache back", async () => {
    await write("", { "/broken/": "throw new Error('no database');", "/ok/": "return <p>{who}</p>;" });
    const app = await createTestApp(root);
    const store = getCacheStore();
    const result = await findVisitorLeaks(app, ["/broken/", "/ok/"]);
    expect(result).toEqual({ leaks: [], skipped: [{ page: "/broken/", reason: "answered 500", status: 500 }] });
    expect(getCacheStore()).toBe(store);
  });
});

describe("bloodjet check", () => {
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "check", root, "--json", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, errors, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, errors, report: JSON.parse(output) };
  };
  const leakPages = (report: { issues: { kind: string; page: string }[] }) =>
    report.issues.filter((issue) => issue.kind === "visitor-leak").map((issue) => issue.page);

  beforeEach(async () => {
    await mkdir(`${root}/node_modules`, { recursive: true });
    await linkDir(`${import.meta.dir}/..`, `${root}/node_modules/bloodjet`);
  });

  test("fails on a leak with made-up cookies, and says what they can't show", async () => {
    await write("let last = 'nobody';", {
      "/last/": "console.log('rendering'); const raw = cookies.get('who'); if (raw) last = raw; return <p>{last}</p>;",
    });
    const { exitCode, report } = await run();
    expect(exitCode).toBe(1);
    expect(leakPages(report)).toContain("/last/");
    expect(report.hints.join()).toContain("--visitor");
  });

  test("doesn't ask for cookies where the site says that nobody signs in", async () => {
    await write("let last = 'nobody';", { "/live/": "return <p>live</p>;" });
    expect((await run()).report.hints.join()).toContain("--visitor");
    const source = await Bun.file(`${root}/site.tsx`).text();
    await Bun.write(`${root}/site.tsx`, source.replace(/visitor: .*/, "visitor: null,"));
    const { exitCode, report } = await run();
    expect(exitCode).toBe(0);
    expect(report.hints?.join() ?? "").not.toContain("--visitor");
  });

  test("fails on a page that answers 500, and only hints at one that asks for a sign-in", async () => {
    await write("import { unauthorized } from 'bloodjet';", {
      "/broken/": "throw new Error('no database');",
      "/members/": "return unauthorized;",
    });
    const { exitCode, report } = await run();
    expect(exitCode).toBe(1);
    const failed = report.issues.filter(({ kind }: { kind: string }) => kind === "page-failed");
    expect(failed).toEqual([expect.objectContaining({ page: "/broken/", severity: "error" })]);
    const countOf = (kind: string) =>
      report.issues.filter(({ severity }: { severity: string }) => severity === kind).length;
    expect([report.errors, report.warnings]).toEqual([countOf("error"), countOf("warning")]);
    expect(report.hints.join()).toContain("skipped /members/: answered 401");
    expect(report.hints.join()).not.toContain("/broken/");
  });

  test("prints an error once, with all the pages it hit", async () => {
    await write("const connect = () => { throw new Error('no database'); };", {
      "/one/": "return <p>{connect()}</p>;",
      "/two/": "await 0; return <p>{connect()}</p>;",
      "/other/": "throw new Error('no picture');",
    });
    const { errors } = await run();
    expect(errors.split("no database")).toHaveLength(2);
    expect(errors.split("no picture")).toHaveLength(2);
    expect(errors).toMatch(/^ {2}On (\/one\/, \/two\/|\/two\/, \/one\/)$/m);
    expect(errors).toMatch(/^ {2}On \/other\/$/m);
  });

  test("uses the cookies of two real visitors when given", async () => {
    await write("let last = 'nobody';", { "/last/": "if (who) last = who; return <p>{last}</p>;" });
    expect(leakPages((await run()).report)).toEqual([]);
    const { report } = await run("--visitor", "who=b2", "--visitor", "who=a1");
    expect(leakPages(report)).toEqual(["/last/"]);
    expect(report.issues.find((issue: { kind: string }) => issue.kind === "visitor-leak").detail).toContain('"Bob"');
    expect(report.hints?.join() ?? "").not.toContain("made-up");
  });
});
