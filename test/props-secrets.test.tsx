import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { publish } from "../src/build/build";
import { encodeProps } from "../src/core/props";
import { dev } from "../src/dev/server";
import { start } from "../src/server/serve";
import { defineEnv, e } from "../src/site/env";
import { unwatchEnvValues, watchEnvValues } from "../src/core/secrets";
import { rmSafe } from "./_platform";

const hash = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
const send = (props: object) => () => encodeProps(props, "<Card> (card.tsx)");

describe("values given to a browser component", () => {
  test("a name such as `password` stops nothing: what a value is called doesn't say what it is", () => {
    const props = { user: { password: "Too short", apiKey: hash }, errors: { secret: ["Too short"] } };
    expect(encodeProps(props, "/form.tsx").value).toEqual(props);
  });

  test("functions and class instances are refused by name", () => {
    class User {
      name = "Ada";
    }
    expect(send({ user: new User() })).toThrow("not an instance of User. Pass only the fields");
    expect(send({ onSave: () => {} })).toThrow("not a function. Pass only the fields");
  });

  test("in development, a value of the environment is refused unless its name says that it is public", () => {
    const env = {
      PROPS_TEST_PLAIN: "plain-env-value-1",
      PROPS_TEST_SHORT: "fifteen-letters",
      PUBLIC_PROPS_TEST: "public-by-its-name",
    };
    Object.assign(process.env, env);
    const props = { sort: "asc", config: { ids: [env.PROPS_TEST_PLAIN] } };
    try {
      expect(send(props)).not.toThrow();
      watchEnvValues();
      expect(send(props)).toThrow(
        '<Card> (card.tsx): island prop "config" has the value of the environment variable PROPS_TEST_PLAIN',
      );
      expect(send(props)).not.toThrow(env.PROPS_TEST_PLAIN);
      expect(send({ id: env.PROPS_TEST_SHORT, name: env.PUBLIC_PROPS_TEST })).not.toThrow();
      expect(send({ text: `It is ${env.PROPS_TEST_PLAIN}` })).not.toThrow();
    } finally {
      for (const name of Object.keys(env)) delete process.env[name];
      unwatchEnvValues();
    }
  });
});

test("a value whose name somebody else chose may be shown once a variable with a public name has it too", () => {
  const env = { PROPS_TEST_SHA: "0123456789abcdef0123", PUBLIC_PROPS_TEST_BUILD: "0123456789abcdef0123" };
  Object.assign(process.env, env);
  try {
    watchEnvValues();
    expect(send({ build: env.PROPS_TEST_SHA })).not.toThrow();
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
    unwatchEnvValues();
  }
});

test("a number that the site declared as a secret is one as text too", () => {
  const env = defineEnv({
    server: { PROPS_TEST_PIN: e.number({ secret: true }) },
    source: { PROPS_TEST_PIN: "9182736450" },
  });
  expect(send({ door: { pin: env.PROPS_TEST_PIN } })).toThrow('contain server secret "PROPS_TEST_PIN"');
  expect(send({ text: `The pin is ${env.PROPS_TEST_PIN}.` })).toThrow('contain server secret "PROPS_TEST_PIN"');
});

describe("a site whose page passes a value of the environment", () => {
  const root = resolve(import.meta.dir, ".site-" + Bun.randomUUIDv7());
  const value = "plain-env-value-of-the-site";
  beforeAll(async () => {
    process.env.PROPS_TEST_SITE = value;
    process.env.PROPS_TEST_DECLARED = hash;
    await Bun.write(
      root + "/card.tsx",
      `"use client";\nexport default function Card({ user }) { return <p>{user.name}</p>; }`,
    );
    await Bun.write(
      root + "/site.tsx",
      `import { Defer, personal } from "bloodjet";
      import { defineEnv, e } from "bloodjet/env";
      import Card from "./card";
      const env = defineEnv({ server: { PROPS_TEST_DECLARED: e.secret() } });
      const user = { name: "Ada", stored: env.PROPS_TEST_DECLARED };
      const Own = personal("props-secrets-own", () => <Card user={user} />);
      const page = (path, render) => ({ path, meta: { title: path, description: "d" }, render });
      export default { env, visitor: null, pages: [
        { path: "/", meta: { title: "Home", description: "d" }, body: "Home" },
        page("/whole/", () => <Card user={user} />),
        page("/late/", () => <Defer fallback="Loading">{async () => <Card user={user} />}</Defer>),
        page("/own/", () => <main>Shell<Own /></main>),
        page("/picked/", () => <Card user={{ name: user.name }} />),
        page("/plain/", () => <Card user={{ name: process.env.PROPS_TEST_SITE }} />),
      ] };`,
    );
    await publish(root);
  }, 60_000);
  afterAll(() => {
    delete process.env.PROPS_TEST_SITE;
    delete process.env.PROPS_TEST_DECLARED;
    return rmSafe(root);
  });

  test("in production, a page fails instead of sending a secret that the site declared", async () => {
    using server = await start(root, 0);
    const whole = await fetch(new URL("/whole/", server.url));
    expect(whole.status).toBe(500);
    expect(await whole.text()).not.toContain(hash);
    for (const path of ["/late/", "/own/"]) {
      expect(await (await fetch(new URL(path, server.url))).text()).not.toContain(hash);
    }
    const picked = await fetch(new URL("/picked/", server.url));
    expect(picked.status).toBe(200);
    expect(await picked.text()).toContain("Ada");
    expect((await fetch(new URL("/plain/", server.url))).status).toBe(200);
  });

  test("in dev and in `check`, a page fails that passes any value of the environment", async () => {
    const said = 'island prop "user" has the value of the environment variable PROPS_TEST_SITE';
    const server = dev(root, 0);
    try {
      const plain = await fetch(new URL("/plain/", server.url));
      expect(plain.status).toBe(500);
      expect(await plain.text()).toContain(Bun.escapeHTML(said));
      expect((await fetch(new URL("/picked/", server.url))).status).toBe(200);
    } finally {
      await server.stop(true);
    }
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const check = Bun.spawn([process.execPath, cli, "check", root, "--json"], {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const texts = await Promise.all([new Response(check.stdout).text(), new Response(check.stderr).text()]);
    expect(JSON.stringify(texts)).toContain("environment variable PROPS_TEST_SITE");
    expect(await check.exited).not.toBe(0);
  }, 60_000);
});
