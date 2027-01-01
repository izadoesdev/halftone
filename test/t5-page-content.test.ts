import { afterAll, expect, test } from "bun:test";
import { publish } from "../src/build/build";
import { dev } from "../src/dev/server";
import { own } from "../src/core/own-document";
import { start } from "../src/server/serve";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { createTempTracker } from "./security/helpers";

// A site shows HTML that somebody else wrote and a sanitizer cleaned. Whatever is in it, the page around it stays the
// same, and nothing in it comes to life. The attacker copies the site's own pages: every mark Bloodjet has today, and
// every one it gets later, comes back as content.

const { mkProject, cleanup } = createTempTracker();
afterAll(cleanup);

const contents = ((globalThis as { t5Contents?: string[] }).t5Contents = [] as string[]);

/** `name` keeps the personal parts of one site apart from those of the next, because all are in one process. */
const siteFiles = (options: string, name: string) => ({
  "counter.tsx": `"use client";
    import { usePathname } from "bloodjet/navigation";
    import { useEffect, useState } from "preact/hooks";
    export const hydrate = "load";
    export default function Counter({ label, children }) {
      const [count, setCount] = useState(0);
      const [isReady, setReady] = useState(false);
      useEffect(() => setReady(true), []);
      return <button data-ready={isReady} onClick={() => setCount(count + 1)}>{label} {count} {usePathname()} {children}</button>;
    }`,
  "insert.tsx": `"use client";
    import { useEffect, useState } from "preact/hooks";
    export const hydrate = "load";
    export default function Insert({ html }) {
      const [shown, setShown] = useState("");
      useEffect(() => setShown(html), []);
      return <><div class="content" dangerouslySetInnerHTML={{ __html: shown }} />{shown && <b>after</b>}</>;
    }`,
  // Every other way for HTML to enter while Preact is at work. What comes next in the same batch makes new elements.
  "ways.tsx": `"use client";
    import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
    export const hydrate = "load";
    const write = (element, html) => { if (element) element.innerHTML = html; };
    let widgetHtml;
    if (typeof customElements === "object") customElements.define("own-widget", class extends HTMLElement {
      connectedCallback() { write(this.firstChild, widgetHtml); }
    });
    const After = ({ name }) => <b>after {name}</b>;
    const ByEffect = ({ html }) => {
      const holder = useRef();
      useLayoutEffect(() => write(holder.current, html), []);
      return <div class="content" ref={holder} />;
    };
    const ByRef = ({ html }) => <div class="content" ref={(element) => write(element, html)} />;
    const ByWidget = ({ html }) => {
      widgetHtml = html;
      return <own-widget><div class="content" /></own-widget>;
    };
    const ByWidgetInHtml = ({ html }) => {
      widgetHtml = html;
      return <div dangerouslySetInnerHTML={{ __html: '<own-widget><div class="content"></div></own-widget>' }} />;
    };
    const Leaving = ({ html, holder }) => {
      useLayoutEffect(() => () => write(holder.current, html), []);
      return <i>leaving</i>;
    };
    const ByLeaving = ({ html, isLater }) => {
      const holder = useRef();
      return <div><div class="content" ref={holder} />{!isLater && <Leaving html={html} holder={holder} />}</div>;
    };
    const ByHandler = ({ html }) => {
      const [isPressed, setPressed] = useState(false);
      const holder = useRef();
      const press = () => (write(holder.current, html), setPressed(true));
      return <div><button data-ready="true" onClick={press}>Add</button><div class="content" ref={holder} />{isPressed && <After name="handler" />}</div>;
    };
    // Each has a state of its own, so all of them are drawn one after another in a single batch.
    const Later = ({ children }) => {
      const [isLater, setLater] = useState(false);
      useEffect(() => setLater(true), []);
      return <div>{children(isLater)}</div>;
    };
    // One such element makes Preact look more often, so the ways that have none are on a page without any.
    const Written = ({ html }) => <>
      <Later>{(isLater) => isLater && <ByEffect html={html} />}</Later>
      <Later>{(isLater) => isLater && <After name="effect" />}</Later>
      <Later>{(isLater) => isLater && <ByRef html={html} />}</Later>
      <Later>{(isLater) => isLater && <After name="ref" />}</Later>
      <Later>{(isLater) => <><ByLeaving html={html} isLater={isLater} /><p>{isLater && <After name="leaving" />}</p></>}</Later>
      <ByHandler html={html} />
    </>;
    const afterElement = (Element) => ({ html }) =>
      <Later>{(isLater) => <><p>{isLater && <Element html={html} />}</p><p>{isLater && <After name="element" />}</p></>}</Later>;
    const Kept = ({ html }) => {
      const [element] = useState(ByWidget({ html }));
      return <Later>{(isLater) => <>{isLater && <section>{element}<After name="next to it" /></section>}<p>{isLater && <After name="kept" />}</p></>}</Later>;
    };
    const ways = { written: Written, widget: afterElement(ByWidget), "widget-in-html": afterElement(ByWidgetInHtml), kept: Kept };
    export default function Ways({ name, html }) {
      const Way = ways[name];
      return <Way html={html} />;
    }`,
  "show.tsx": `"use client";
    export const hydrate = "load";
    export default function Show({ html, children }) {
      return <aside>{children}<div class="content" dangerouslySetInnerHTML={{ __html: html }} /><b>after</b></aside>;
    }`,
  "write.ts": `export default (element, { html }) => { element.innerHTML = html; };`,
  "writer.tsx": `
    import { enhance } from "bloodjet";
    export default enhance(import.meta, () => <div class="content" />, "./write.ts");`,
  "box.tsx": `
    import { enhance } from "bloodjet";
    export default enhance(import.meta, () => <div class="box">empty</div>, "./fill.ts");`,
  "fill.ts": `export default (element, { label }) => { element.textContent += " " + label; };`,
  "question.tsx": `
    import { enhance } from "bloodjet";
    import { Form } from "bloodjet/navigation";
    const Question = ({ result }) => <Form>
      <input name="text" /><button data-ready="true">Send</button><em class="answer">{result?.errors?.text?.[0]}</em>
    </Form>;
    export default enhance(import.meta, Question, "bloodjet/forms/client");`,
  "site.tsx": `
    import { Defer, personal } from "bloodjet";
    import { fail, formAction } from "bloodjet/forms";
    import Box from "./box";
    import Counter from "./counter";
    import Insert from "./insert";
    import Question from "./question";
    import Show from "./show";
    import Ways from "./ways";
    import Writer from "./writer";
    const Content = ({ searchParams }) =>
      <div class="content" dangerouslySetInnerHTML={{ __html: globalThis.t5Contents[Number(searchParams.content)] }} />;
    const Quick = personal("t5-quick ${name}", async () => <p class="late"><Counter label="mine personal" /></p>);
    const Slow = personal("t5-slow ${name}", async (_props, context) => (await Bun.sleep(20), <div class="late"><Content {...context} /></div>));
    const Outer = ({ children }) => <div><nav><Counter label="mine nav" /></nav>{children}<footer>End</footer></div>;
    const Inner = ({ children }) => <section><Counter label="mine section" />{children}</section>;
    const action = formAction(() => fail({ text: "mine answer" }), () => {});
    const page = (path, render) => ({ path, meta: { title: "Page" }, layout: [Outer, Inner], render, action });
    export default {
      ${options}
      visitor: null, pages: [
        page("/start", () => <Counter label="mine start" />),
        page("/full", (context) => (
          <main>
            <Content {...context} />
            <Question result={context.result} />
            <Counter label="mine page"><b>child</b></Counter>
            <Box label="mine box" />
            <Defer fallback={<i>wait</i>}>{async () => <p class="late"><Counter label="mine defer" /></p>}</Defer>
            <Quick fallback={<i>wait</i>} />
            <Defer fallback={<Content {...context} />}>{async () => (await Bun.sleep(20), <div class="late"><Content {...context} /></div>)}</Defer>
            <Slow fallback={<i>wait</i>} />
            <Content {...context} />
          </main>
        )),
        page("/insert", (context) => (
          <main>
            <Insert html={globalThis.t5Contents[Number(context.searchParams.content)]} />
            <Writer html={globalThis.t5Contents[Number(context.searchParams.content)]} />
            <Counter label="mine page" />
            <Show html={globalThis.t5Contents[Number(context.searchParams.content)]}><Counter label="mine child" /></Show>
            <Box label="mine box" />
            <Defer fallback={<i>wait</i>}>{async () => (await Bun.sleep(50), <p class="late"><Counter label="mine defer" /></p>)}</Defer>
          </main>
        )),
        ...["written", "widget", "widget-in-html", "kept"].map((name) =>
          page("/" + name, (context) => <main><Ways name={name} html={globalThis.t5Contents[Number(context.searchParams.content)]} /></main>)),
        { path: "/", meta: { title: "One" }, render: (context) => <main><Content {...context} /><Counter label="mine only" /></main> },
      ],
    };`,
});

/** Reads the page itself, whatever names its content uses. */
const pastContent = (code: string) => `((document) => ${code.trim()})((${own})(window.document))`;

/** Every name the browser itself gives a document, so whatever a script reads there is among them. */
const DOCUMENT_NAMES = "(() => { const names = []; for (const name in document) names.push(name); return names; })()";

/** Every way to take a name on `document`. */
const elementsNamed = (names: string[]) =>
  names
    .map((name) => `<form name="${name}" id="${name}"></form><object id="${name}"></object><img name="x" id="${name}">`)
    .join("") + names.map((name) => `<input name="${name}">`).join("");

const KEPT_ELEMENTS = ["template", "div", "span", "style", "svg", "form", "input"];

/** What the loosest sanitizer leaves: no scripts, nothing that loads by itself, but every attribute and comment. */
function sanitize(html: string, scriptBecomes?: string): string {
  return new HTMLRewriter()
    .on("*", {
      element(element) {
        element.removeAttribute("nonce"); // The browser hides its value.
        if (element.getAttribute("class") === "content") element.setAttribute("class", "copied");
        const isMark = element.tagName === "script" && !element.getAttribute("src");
        if (isMark && scriptBecomes) {
          element.tagName = scriptBecomes;
          element.removeAttribute("type");
        } else if (/^(?:script|link|meta|base|iframe|object|embed|noscript|title)$|-/.test(element.tagName)) {
          element.remove();
        }
      },
    })
    .transform(html)
    .replaceAll("mine", "forged");
}

const SETTLED = pastContent(`
  (() => {
    if (document.querySelector("[data-bj-nav][src]") && typeof window.__bloodjetNav?.push !== "function") return false;
    const own = (selector) => [...document.querySelectorAll(selector)].filter((element) => !element.closest(".content"));
    const late = { "/full": 4, "/insert": 1 }[location.pathname.replace(/\\/$/, "")] ?? 0;
    return own("button").length > 0 && own("button").every((button) => button.dataset.ready === "true") &&
      own(".late").length === late && own(".box").every((box) => box.textContent !== "empty");
  })()`);

/** An element of the content may lose such a name, so that the page works. */
const dropDocumentNames = `(root) => {
  const isTaken = (element, attribute) => element.getAttribute(attribute) in Document.prototype;
  for (const element of root.querySelectorAll(":is(embed, form, iframe, img, object)[name]")) {
    if (isTaken(element, "name") || (element.matches("img") && isTaken(element, "id"))) element.removeAttribute("name");
  }
  for (const element of root.querySelectorAll("object[id]")) {
    if (isTaken(element, "id")) element.removeAttribute("id");
  }
}`;

/** Presses every button of the page, then reads all there is around the content, and what became of the content. */
const READ = pastContent(`
  (async () => {
    for (const button of document.querySelectorAll("button")) {
      if (!button.closest(".content form")) button.click();
    }
    const last = Date.now() + 2000;
    const isAnswered = () => [...document.querySelectorAll("em.answer")].every((answer) => answer.closest(".content") || answer.textContent);
    do await new Promise((resolve) => setTimeout(resolve, 30)); while (!isAnswered() && Date.now() < last);
    const page = document.documentElement.cloneNode(true);
    // What the dev server marks, in no fixed order.
    for (const element of page.querySelectorAll("[data-bj-eh]")) element.removeAttribute("data-bj-eh");
    page.removeAttribute("style"); // The browser is still fading the page before.
    (${dropDocumentNames})(page);
    const inContent = [...page.querySelectorAll(".content")].map((content) => content.innerHTML);
    for (const content of page.querySelectorAll(".content")) content.replaceChildren();
    for (const token of page.querySelectorAll("input[name=_token]")) token.remove();
    const comments = [];
    const walker = document.createTreeWalker(page, NodeFilter.SHOW_COMMENT);
    while (walker.nextNode()) comments.push(walker.currentNode);
    for (const comment of comments) comment.remove();
    for (const script of page.querySelectorAll("script, link[rel=modulepreload]")) script.remove();
    return { around: page.outerHTML, inContent };
  })()`);

/** The server puts a space into a comment that reads like a mark. */
const asWritten = (html: string) => html.replaceAll("<!-- $", "<!--$").replaceAll("<!-- /$", "<!--/$");

function firstDifference(expected: string, actual: string): string {
  let at = 0;
  while (at < expected.length && expected[at] === actual[at]) at++;
  if (at === expected.length && at === actual.length) return "";
  const from = Math.max(0, at - 40);
  return `has ${actual.slice(from, at + 80)} instead of ${expected.slice(from, at + 80)}`;
}

test.skipIf(skipIfNoChromium("page content"))(
  "HTML from somebody else can't make, move or change anything of the page around it",
  async () => {
    const chrome = await launchChrome();
    try {
      for (const [options, serve] of [
        ["navigation: { prefetch: false },", start],
        ["navigation: { prefetch: false },", dev],
        ["csp: true,", start],
      ] as const) {
        const root = await mkProject("t5-content", siteFiles(options, Bun.randomUUIDv7()));
        if (serve === start) await publish(root, { json: true });
        using server = await serve(root, 0);
        using page = await openPage(chrome);

        contents.splice(0, contents.length, "<p>Hello</p>");
        const own: string[] = [];
        for (const path of ["/full", "/insert", "/"]) {
          const html = await (await fetch(new URL(`${path}?content=0`, server.url))).text();
          own.push(html.slice(html.indexOf("<body"), html.indexOf("</html>")).replaceAll(/<\/?body[^>]*>/g, ""));
        }
        await page.open(new URL("/full?content=0", server.url).href);
        await page.waitFor(SETTLED);
        const isForgeable = (name: string) => /^\$|^__bj|bloodjet/i.test(name);
        const names = (await page.run<string[]>("Object.getOwnPropertyNames(window)")).filter(isForgeable);
        contents.push(
          "<!--/$i--><!--/$s--></i>",
          "<!--$i:0:0:x:--><!--$l:0--><!--$s-->",
          // An end without a start, which would be the end of the template that a late part comes in.
          "<p>Hi</p></template><p>out</p><template><p>instead</p></template>",
          "<svg><template><p>out of both</p></template><div>left</div>",
          "<template><b>kept</b><template>inner</template></template><p>after</p>",
          names.map((name) => `<a id="${name}" name="${name}">x</a>`).join(""),
          elementsNamed(await page.run<string[]>(DOCUMENT_NAMES)),
          ...own.map((html) => sanitize(html)),
          ...KEPT_ELEMENTS.map((element) => own.map((html) => sanitize(html, element)).join("")),
        );

        // What the content became has to be what the browser makes of it on its own.
        const look = async (attack: number) => {
          // A page that never gets ready differs below, in the part that is not.
          const isSettled = await page.run<boolean>(`new Promise((resolve) => {
            const last = Date.now() + 3000;
            const poll = () => (${SETTLED} ? resolve(true) : Date.now() > last ? resolve(false) : setTimeout(poll, 10));
            poll();
          })`);
          if (!attack) expect(isSettled).toBeTrue();
          const { around, inContent } = await page.run<{ around: string; inContent: string[] }>(READ);
          const alone = await page.run<string>(
            pastContent(`(() => {
              const { body } = document.implementation.createHTMLDocument("");
              body.innerHTML = ${JSON.stringify(contents[attack])};
              (${dropDocumentNames})(body);
              return body.innerHTML;
            })()`),
          );
          const changed = inContent.map((html) => firstDifference(alone, asWritten(html))).filter(Boolean);
          return { around: around.replaceAll(`content=${attack}`, "content=0"), changed };
        };
        // Preact is the same everywhere, so one kind of server is enough for these.
        const ways =
          serve === start && !options.startsWith("csp") ? ["/written", "/widget", "/widget-in-html", "/kept"] : [];
        const visit = async (attack: number) => {
          const seen = new Map<string, Awaited<ReturnType<typeof look>>>();
          for (const path of ["/full", "/insert", ...ways, "/"]) {
            await page.open(new URL(`${path}?content=${attack}`, server.url).href);
            await page.waitFor(`location.search === "?content=${attack}" && location.pathname.startsWith("${path}")`);
            seen.set(`first load of ${path}`, await look(attack));
          }
          if (!options.startsWith("navigation")) return seen;
          await page.open(new URL("/start", server.url).href);
          await page.waitFor(`window.__bloodjetNav && ${SETTLED}`);
          await page.run("(window.isSameDocument = true, document.querySelector('nav button').click())");
          for (const path of ["/full", "/insert", "/start"]) {
            await page.run(`window.__bloodjetNav.push("${path}?content=${attack}")`);
            await page.waitFor(`location.pathname.startsWith("${path}")`);
            seen.set(`move to ${path}`, await look(attack));
            expect(await page.run<boolean>("window.isSameDocument"), path).toBeTrue();
          }
          return seen;
        };

        const expected = await visit(0);
        const problems: string[] = [];
        const report = (problem: string) => (Bun.env.T5_DEBUG && console.log(problem), problems.push(problem));
        for (let attack = 1; attack < contents.length; attack++) {
          const start = contents[attack]!.slice(0, 80);
          for (const [place, { around, changed }] of await visit(attack)) {
            const difference = firstDifference(expected.get(place)!.around, around);
            if (difference) report(`${serve.name} ${options} ${place}: ${start}: the page ${difference}`);
            for (const change of changed) report(`${serve.name} ${options} ${place}: ${start}: the content ${change}`);
          }
        }
        expect(problems).toEqual([]);
      }
    } finally {
      await chrome.close();
    }
  },
  120_000,
);

// Until its script runs, only a listener of the page's first script keeps a sign-in form out of the address.
test.skipIf(skipIfNoChromium("page content and early forms"))(
  "HTML from somebody else can't stop a form from waiting for its island, or the page from answering",
  async () => {
    const chrome = await launchChrome();
    try {
      for (const navigation of [true, false]) {
        const root = await mkProject("t5-early", {
          "sign-in.tsx": `"use client";
            import { useState } from "preact/hooks";
            export const hydrate = "idle";
            export default function SignIn({ html, inForm }) {
              const [sent, setSent] = useState("");
              return <section>
                <div dangerouslySetInnerHTML={{ __html: html }} />
                <form id="own" data-code="SIGN_IN_CODE" onSubmit={(event) => {
                  event.preventDefault();
                  setSent(sent + new FormData(event.currentTarget).get("password"));
                }}><div dangerouslySetInnerHTML={{ __html: inForm }} /><input name="password" value="hunter2" /><button>Sign in</button></form>
                <output>{sent}</output>
              </section>;
            }`,
          "site.tsx": `
            import SignIn from "./sign-in";
            // A field takes the place of what its form has under the same name. These are called on a form that waits.
            const FIELDS = ["getAttribute", "requestSubmit"].map((name) => '<input name="' + name + '">').join("");
            const html = (context) => globalThis.t5Contents[Number(context.searchParams.content)];
            export default { navigation: ${navigation}, visitor: null, pages: [{ path: "/", meta: { title: "Sign in" }, render: (context) => (
              <main><div dangerouslySetInnerHTML={{ __html: html(context) }} /><SignIn html={html(context)} /></main>
            ) }, { path: "/fields", meta: { title: "Sign in" }, render: () => <main><SignIn html="" inForm={FIELDS} /></main> }] };`,
        });
        await publish(root, { json: true });
        using site = await start(root, 0);
        let islandCode = Promise.withResolvers<void>();
        using slow = Bun.serve({
          port: 0,
          async fetch(request) {
            const { pathname, search } = new URL(request.url);
            const answer = await fetch(new URL(pathname + search, site.url));
            const body = await answer.text();
            if (pathname.endsWith(".js") && body.includes("SIGN_IN_CODE")) await islandCode.promise;
            return new Response(body, { headers: { "Content-Type": answer.headers.get("Content-Type")! } });
          },
        });
        using page = await openPage(chrome);

        contents.splice(0, contents.length, "<p>Hello</p>");
        islandCode.resolve();
        await page.open(new URL("/?content=0", slow.url).href);
        await page.waitFor("document.readyState === 'complete'");
        const [pageNames, formNames] = await page.run<string[][]>(`(() => {
          const own = [...Object.getOwnPropertyNames(window).filter((name) => /^(?:_|\\$)|bloodjet/i.test(name))];
          const ofForm = [];
          for (let type = HTMLFormElement.prototype; type; type = Object.getPrototypeOf(type)) ofForm.push(...Object.getOwnPropertyNames(type));
          return [own, ofForm];
        })()`);
        contents.push(
          elementsNamed(pageNames!),
          elementsNamed(await page.run<string[]>(DOCUMENT_NAMES)),
          `<form class="trap">${formNames!.map((name) => `<input name="${name}">`).join("")}</form>`,
          "<!--/$i--><!--/$s-->",
        );

        for (let attack = 0; attack < contents.length; attack++) {
          islandCode = Promise.withResolvers<void>();
          await page.open(new URL(`/?content=${attack}`, slow.url).href);
          await page.waitFor(
            pastContent(`location.search === "?content=${attack}" && document.readyState === "complete"`),
          );
          const pressed = page.run(
            pastContent(`(() => {
            for (const trap of document.querySelectorAll(".trap")) {
              EventTarget.prototype.addEventListener.call(trap, "submit", (event) => event.preventDefault());
              HTMLFormElement.prototype.requestSubmit.call(trap);
            }
            document.querySelector("#own button").click();
          })()`),
          );
          const answer = await Promise.race([pressed.then(() => "answers"), Bun.sleep(5000).then(() => "hangs")]);
          expect([contents[attack], answer]).toEqual([contents[attack], "answers"]);
          await Bun.sleep(100);
          expect(await page.run<string>("location.search")).toBe(`?content=${attack}`);
          islandCode.resolve();
          await page.waitFor(pastContent(`document.querySelector("output").textContent === "hunter2"`));
        }

        islandCode = Promise.withResolvers<void>();
        await page.open(new URL("/fields", slow.url).href);
        await page.waitFor("document.readyState === 'complete'");
        await page.run('HTMLFormElement.prototype.requestSubmit.call(document.getElementById("own"))');
        await Bun.sleep(100);
        expect(await page.run<string>("location.search")).toBe("");
        islandCode.resolve();
        await page.waitFor('document.querySelector("output").textContent === "hunter2"');
      }
    } finally {
      await chrome.close();
    }
  },
  60_000,
);

test.skipIf(skipIfNoChromium("page content after an error"))(
  "HTML that enters after a component failed can't stop the next one",
  async () => {
    const chrome = await launchChrome();
    try {
      const root = await mkProject("t5-error", {
        "island.tsx": `"use client";
          import { useState } from "preact/hooks";
          export const hydrate = "load";
          const Broken = () => { throw new Error("A mistake of the site"); };
          export default function Island({ isBroken }) {
            const [isPressed, setPressed] = useState(false);
            return <p><button onClick={() => setPressed(true)}>{isBroken ? "Fail" : "Show"}</button>{isPressed && (isBroken ? <Broken /> : <b>shown</b>)}</p>;
          }`,
        "site.tsx": `
          import Island from "./island";
          export default { pages: [{ path: "/", meta: { title: "Page" }, body: <main><Island isBroken /><Island /><div id="content" /></main> }] };`,
      });
      await publish(root, { json: true });
      using server = await start(root, 0);
      using page = await openPage(chrome);
      await page.open(server.url.href);
      await page.waitFor(`document.querySelectorAll("button").length === 2`);
      await page.run(`(async () => {
        const [fail, show] = document.querySelectorAll("button");
        const holder = document.getElementById("content");
        const later = () => new Promise((resolve) => setTimeout(resolve, 50));
        const failed = new Promise((resolve) => addEventListener("error", resolve, { once: true }));
        while (await Promise.race([failed.then(() => false), later().then(() => true)])) fail.click();
        holder.innerHTML = ${JSON.stringify(elementsNamed(["createElementNS", "createTextNode"]))};
        show.click();
      })()`);
      await page.waitFor(pastContent(`document.querySelector("b")?.textContent === "shown"`));
    } finally {
      await chrome.close();
    }
  },
  30_000,
);

// `Site.csp` keeps the code of a writer from running, also when no sanitizer dropped it. The marks of the layouts are
// scripts too, and everybody can read them in the page.
test.skipIf(skipIfNoChromium("marks in raw HTML"))(
  "HTML that nobody sanitized can't catch the next page with the mark of a layout",
  async () => {
    const shown = ((globalThis as { t5Marks?: Record<string, string> }).t5Marks = {} as Record<string, string>);
    const trap = (depth: number) =>
      `<form class="trap"><script type="bj" data-bj-outlet="${depth}" data-bj-layout="L${depth}"></script><div></div></form>`;
    const root = await mkProject("t5-marks", {
      "site.tsx": `
        const Raw = ({ name }) => <div dangerouslySetInnerHTML={{ __html: globalThis.t5Marks[name] ?? "" }} />;
        const Outer = ({ children }) => <div><p id="outer">Shop</p><Raw name="layout" />{children}</div>;
        const Inner = ({ children }) => <section>{children}</section>;
        const page = (path, layout) => ({ path, meta: { title: path }, layout, render: () =>
          <main><Raw name="page" /><p class="own">for you on {path}</p></main> });
        export default { visitor: null, csp: true, navigation: { prefetch: false }, pages: [
          page("/", []), page("/one/", [Outer]), page("/same/", [Outer]), page("/deeper/", [Outer, Inner]),
        ] };`,
    });
    await publish(root, { json: true });
    using server = await start(root, 0);
    const chrome = await launchChrome();
    try {
      using page = await openPage(chrome);
      const textsOf = (selector: string) =>
        page.run<string[]>(`[...document.querySelectorAll("${selector}")].map((element) => element.textContent)`);
      for (const [html, path, next, staysOuter] of [
        [{}, "/one/", "/deeper/", true],
        [{ layout: trap(0) }, "/one/", "/same/", false],
        [{ page: trap(1) }, "/one/", "/same/", false],
        [{ page: trap(1) }, "/one/", "/deeper/", false],
        [{ page: `<meta name="bloodjet-build" data-layouts="1">${trap(0)}` }, "/", "/one/", false],
      ] as const) {
        Object.assign(shown, { layout: "", page: "" }, html);
        await page.open(new URL(path, server.url).href);
        await page.waitFor("window.__bloodjetNav");
        await page.run(`(window.outer = document.getElementById("outer"), window.__bloodjetNav.push("${next}"))`);
        await page.waitFor(`document.title === "${next}" && !document.documentElement.ariaBusy`);
        expect(await textsOf(".own")).toEqual([`for you on ${next}`]);
        expect(await textsOf(".trap .own")).toEqual([]);
        expect(await page.run<boolean>(`!!window.outer && window.outer === document.getElementById("outer")`)).toBe(
          staysOuter,
        );
      }
    } finally {
      await chrome.close();
    }
  },
  30_000,
);

// A script of the site can write the HTML of somebody else into the page long before the last script of an island is there.
test.skipIf(skipIfNoChromium("forged islands"))(
  "a comment like that of an island starts nothing, whichever script of the page comes first",
  async () => {
    const shared = globalThis as { t5Forged?: string; t5Late?: Promise<void> };
    const island = (hydrate: string) => `"use client";
      import { useEffect, useState } from "preact/hooks";
      import { write } from "./early";
      export const hydrate = ${JSON.stringify(hydrate)};
      export default function Island({ label, children }) {
        const [isReady, setReady] = useState(false);
        useEffect(() => setReady(true), []);
        return <p data-code="ISLAND_CODE" data-writes={typeof write}><button data-ready={isReady}>{label}</button>{children}</p>;
      }`;
    const modes = { Load: "load", Only: "only", Idle: "idle", Visible: "visible", Media: "media:(min-width: 1px)" };
    const names = Object.keys(modes);
    // Above the page, so that everything is on screen.
    const content = 'class="content" style="position:absolute;top:0" data-html={globalThis.t5Forged}';
    const files = (options: string) => ({
      ...Object.fromEntries(Object.entries(modes).map(([name, mode]) => [`${name}.tsx`, island(mode)])),
      "early.ts": `
        export const write = (element) => { element.innerHTML = element.dataset.html; };
        if (typeof customElements === "object") {
          customElements.define("own-widget", class extends HTMLElement {
            connectedCallback() { write(this.firstElementChild); }
          });
          for (const element of document.querySelectorAll(".content")) write(element);
          fetch("/written");
        }`,
      "write.ts": `import { write } from "./early"; export default (element) => write(element);`,
      "writer.tsx": `
        import { enhance } from "bloodjet";
        export default enhance(import.meta, () => <div ${content} />, "./write.ts");`,
      "send.ts": `
        import { enhanceForm } from "bloodjet/forms/client";
        export default (element) => { enhanceForm(element.previousElementSibling); element.textContent = "sends"; };`,
      "sender.tsx": `
        import { enhance } from "bloodjet";
        export default enhance(import.meta, () => <output />, "./send.ts");`,
      "widget.tsx": `export const Widget = () => <own-widget><div ${content} /></own-widget>;`,
      "site.tsx": `
        import { Defer } from "bloodjet";
        import { fail, formAction } from "bloodjet/forms";
        ${names.map((name) => `import ${name} from "./${name}";`).join("\n")}
        import { Form } from "bloodjet/navigation";
        import Sender from "./sender";
        import { Widget } from "./widget";
        import Writer from "./writer";
        const All = ({ place }) => <>
          <Writer /><Widget />
          ${names.map((name) => `<${name} label={"mine ${name} " + place}><i ${content} /></${name}>`).join("")}
        </>;
        export default { ${options} visitor: null, pages: [
          { path: "/", meta: { title: "Start" }, body: <main>Start</main> },
          { path: "/static/", meta: { title: "Static" }, body: <main><All place="static" /></main> },
          { path: "/live/", meta: { title: "Live" }, action: formAction(() => fail({ text: "answered" }), () => {}), render: ({ result }) => <main>
            <All place="live" />
            <Form>
              <input name="text" /><button id="send">Send</button><em>{result?.errors?.text?.[0]}</em>
              <Load label="mine in the form" /><Widget />
            </Form>
            <Sender />
            <Defer fallback={<i>wait</i>}>{async () => (await globalThis.t5Late, <section><All place="late" /></section>)}</Defer>
          </main> },
        ] };`,
    });
    /** The islands of a page as its server writes them, with a button of the attacker, their own props, and ends on their own. */
    const forge = (html: string) =>
      "<!--/$i-->" +
      [...html.matchAll(/<!--\$i:([^:]+):(\d+):([^:>]*):([^>]*)-->/g)]
        .flatMap(([mark, id]) => [mark, `<!--$i:${id}:0:x:-->`])
        .map((mark) => `${mark}<p><button>forged</button></p><!--/$i-->`)
        .join("") +
      `<script type="bj" data-bj-p="" data-props='${JSON.stringify(Array(9).fill({ label: "forged" }))}'></script>`;
    /** Files that wait until the page has the HTML of the attacker. */
    const LATE_FILES = { none: [], islands: ["ISLAND_CODE"], all: [""] };
    const READY = `[...document.querySelectorAll("button:not(#send)")].filter((button) => !button.closest(".content"))`;
    const chrome = await launchChrome();
    try {
      for (const options of ["navigation: { prefetch: false },", ""]) {
        for (const serve of [start, dev]) {
          shared.t5Forged = "";
          shared.t5Late = undefined;
          const root = await mkProject("t5-forged", files(options));
          const open = async () => {
            if (serve === start) await publish(root, { json: true });
            return serve(root, 0);
          };
          {
            using honest = await open();
            const read = async (path: string) => (await fetch(new URL(path, honest.url))).text();
            shared.t5Forged = forge((await read("/static/")) + (await read("/live/")));
          }
          using site = await open();
          let late: readonly string[] = [];
          let written = Promise.withResolvers<void>();
          let filesMayCome = Promise.withResolvers<void>();
          using front = Bun.serve({
            port: 0,
            async fetch(request) {
              const { pathname, search } = new URL(request.url);
              if (pathname === "/written") return (written.resolve(), new Response());
              const { method, headers, body } = request;
              const answer = await fetch(new URL(pathname + search, site.url), { method, headers, body });
              if (!pathname.endsWith(".js")) return new Response(answer.body, answer);
              const code = await answer.text();
              if (late.some((part) => code.includes(part)))
                // A browser asks a site for six files at a time, so if all of them wait, the page does too.
                await (late === LATE_FILES.all ? Bun.sleep(100) : filesMayCome.promise);
              return new Response(code, { headers: { "Content-Type": answer.headers.get("Content-Type")! } });
            },
          });
          const problems: string[] = [];
          for (const path of ["/static/", "/live/"]) {
            for (const [name, parts] of Object.entries(LATE_FILES)) {
              for (const isMove of options ? [false, true] : [false]) {
                for (const isPartFirst of path === "/live/" ? [true, false] : [false]) {
                  const what = `${serve.name} ${options} ${isMove ? "move to" : "load of"} ${path}, late: ${name}, part ${isPartFirst ? "first" : "last"}`;
                  late = isMove ? [] : parts;
                  written = Promise.withResolvers<void>();
                  filesMayCome = Promise.withResolvers<void>();
                  const partMayCome = Promise.withResolvers<void>();
                  shared.t5Late = partMayCome.promise;
                  using page = await openPage(chrome, await chrome.newContext());
                  await page.open(new URL(isMove ? "/" : path, front.url).href);
                  if (isMove) {
                    await page.waitFor("window.__bloodjetNav?.push && document.readyState === 'complete'");
                    // Its own files come with the first move.
                    await page.run(`window.__bloodjetNav.push("/?again")`);
                    await page.waitFor(`location.search === "?again" && !document.documentElement.ariaBusy`);
                    late = parts;
                    await page.run(`void window.__bloodjetNav.push("${path}")`);
                  }
                  await page.waitFor(`document.querySelector(".content")`);
                  if (isPartFirst) {
                    partMayCome.resolve();
                    await page.waitFor(`document.querySelector("section")`);
                  }
                  await Promise.race([written.promise, Bun.sleep(1000)]);
                  const send = async () => {
                    await page.waitFor(`document.querySelector("output").textContent === "sends"`);
                    // The one before says "answered" too, until the new one is here.
                    await page.run(
                      `document.querySelector("em").textContent = ""; document.getElementById("send").click()`,
                    );
                    await page.waitFor(`document.querySelector("em").textContent === "answered"`);
                  };
                  if (isPartFirst && name === "islands" && !isMove) await send();
                  filesMayCome.resolve();
                  const check = async (when: string, count: number) => {
                    const isWhole = `${READY}.length === ${count} && ${READY}.every((button) => button.dataset.ready === "true")`;
                    await page.waitFor(isWhole, 5).catch(() => {});
                    await Bun.sleep(50);
                    const found = await page.run<{ own: string[]; forged: string[] }>(`({
                      own: ${READY}.filter((button) => button.dataset.ready !== "true" || !button.textContent.startsWith("mine")).map((button) => button.outerHTML),
                      forged: [...document.querySelectorAll(".content [data-ready]")].map((button) => button.outerHTML),
                    })`);
                    if (!(await page.run<boolean>(isWhole))) problems.push(`${what}, ${when}: not all islands run`);
                    for (const button of found.own) problems.push(`${what}, ${when}: ${button} is wrong`);
                    for (const button of found.forged) problems.push(`${what}, ${when}: ${button} runs`);
                    if (!(await page.run<boolean>(`!!document.querySelector(".content button")`)))
                      problems.push(`${what}, ${when}: nothing was forged`);
                  };
                  const inPage = names.length + (path === "/live/" ? 1 : 0);
                  if (path === "/live/" && !isPartFirst) {
                    await check("before the part", inPage);
                    partMayCome.resolve();
                  }
                  await check("in the end", path === "/live/" ? inPage + names.length : inPage);
                  if (path === "/live/") {
                    await send();
                    await check("after the answer", inPage + names.length);
                  }
                }
              }
            }
          }
          expect(problems).toEqual([]);
        }
      }
    } finally {
      await chrome.close();
    }
  },
  180_000,
);
