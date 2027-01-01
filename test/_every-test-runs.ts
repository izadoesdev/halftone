import * as real from "bun:test";
import { IS_LINUX_CI } from "./_platform";

/**
 * `bun test` says nothing about a `describe` without a test in it, or about `.each([])`: a block whose list or file is
 * gone would vanish while the suite stays green. Here both fail. On Linux CI a skipped test fails too, so every test
 * that exists has run there.
 */
type Callable = (...args: any[]) => unknown;

/** The forms that skip a test, and whether they do with what they got. */
const SKIPS: Record<string, (condition: unknown) => boolean> = {
  skip: () => true,
  todo: () => true,
  skipIf: Boolean,
  todoIf: Boolean,
  if: (condition) => !condition,
};

let registered = 0;

/** `test` or `describe` in every form, such as `.if(…)` and `.each(…)`. `onNamed` gets the call that has a name. */
function watch(fn: Callable, owner: unknown, onNamed: (register: Callable, args: any[]) => unknown): Callable {
  return new Proxy(fn, {
    get(_, key) {
      const value = Reflect.get(fn, key, fn);
      if (typeof value !== "function") return value;
      const form = watch(value, fn, onNamed);
      const skips = IS_LINUX_CI && SKIPS[String(key)];
      if (key !== "each" && !skips) return form;
      return (...args: any[]) => {
        if (key === "each" && !args[0].length)
          throw new Error("each() got an empty list, so its tests would never run");
        if (skips && skips(args[0]))
          throw new Error(`CI on Linux runs every test, and .${String(key)}() would skip one`);
        return form(...args);
      };
    },
    apply(_, __, args) {
      if (typeof args[0] === "string") return onNamed(fn.bind(owner), args);
      const next = Reflect.apply(fn, owner, args);
      return typeof next === "function" ? watch(next as Callable, undefined, onNamed) : next;
    },
  });
}

const test = watch(real.test as Callable, undefined, (register, args) => {
  registered++;
  return register(...args);
});

const describe = watch(real.describe as Callable, undefined, (register, [name, ...rest]) => {
  const failIfEmpty = (before: number) => {
    if (registered === before) throw new Error(`describe(${JSON.stringify(name)}) has no test in it`);
  };
  registered++; // The block around it isn't empty. Bun runs this body only after that one.
  const watched =
    (body: Callable) =>
    (...row: unknown[]) => {
      const before = registered;
      const done = body(...row);
      if (done instanceof Promise) return done.then(() => failIfEmpty(before));
      failIfEmpty(before);
    };
  return register(name, ...rest.map((arg) => (typeof arg === "function" ? watched(arg) : arg)));
});

/** The matchers behind `.rejects` and `.resolves`, which look at the promise one turn after it has settled. */
const afterSettled = (promise: Promise<unknown>, matchers: object): object =>
  new Proxy(matchers, {
    get(_, key) {
      const value = Reflect.get(matchers, key, matchers);
      if (key === "not") return afterSettled(promise, value);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        await promise.catch(() => {});
        await Bun.sleep(0);
        return value.apply(matchers, args);
      };
    },
  });

/**
 * When a module graph ends, as in publish(), `toThrow()` of Bun 1.5.0 is wrong about every error until the next turn of
 * the event loop, and `expect(promise).rejects` loses its failure: a test that names the wrong reason passes.
 */
const expect = new Proxy(real.expect as Callable, {
  apply(bunExpect, _, args) {
    const matchers = bunExpect(...args) as object;
    const promise = args[0];
    if (!(promise instanceof Promise)) return matchers;
    return new Proxy(matchers, {
      get(_, key) {
        const value = Reflect.get(matchers, key, matchers);
        if (key === "rejects" || key === "resolves") return afterSettled(promise, value);
        return typeof value === "function" ? value.bind(matchers) : value;
      },
    });
  },
});

real.mock.module("bun:test", () => ({ ...real, test, it: test, describe, expect }));
