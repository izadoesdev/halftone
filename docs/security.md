# Security Model

Bloodjet is designed to be secure by construction: every request that Bun can read enters through one admission gate, leaves through one response finalizer, and fails closed when input is malformed or unauthenticated.

## Who we defend against

- **Attackers:** any visitor; another visitor; another website; whoever writes content the site loads (CMS entries, Markdown, uploads, form fields, upstream servers, URLs in data); another machine on the network during dev.
- **Not somebody with thousands of separate networks:** where a server process keeps something for each visitor in its memory, such as which forms were sent, the counts of `rateLimit()` or live connections, that memory has a limit, and whoever takes the most of it gives way first. An address counts as one, and so does an IPv6 network of `/64`, or a larger one when the memory for sent forms fills up. Somebody with more networks than there are places can use them all up. A form that must not run twice then needs a unique key in your database, a count that must hold needs a [store](./ratelimit.md), and a proxy or firewall keeps such a flood away.
- **Trusted:** the project's own code and config, and installed packages. Building a repository runs its code, so a hostile repository has already won. A file the author names in their own config is not an attack.
- **What counts as a security finding:** anything an attacker above can do or see that they should not, on any server or deploy target, or a documented example that leads there. Also any promise in our docs that is false and that a site would rely on for safety.
- **What counts as an ordinary bug:** anything outside the scope above — fixed on its merits and recorded, without treating it as a security vulnerability. Doubtful cases count as security findings.

## Core guarantees

| Area | Guarantee |
| --- | --- |
| Front door & paths | Every server runs one check before routing. Request paths are decoded once, and malformed percent-encoding, encoded slashes and backslashes (`%2f`, `%5c`), `//`, encoded control characters and Unicode that isn't in the form NFC are refused with `400`. A control character that isn't encoded gets `505` from Bun and `400` from Blood. Before that, Bun resolves `.` and `..`, also as `%2e`, and reads `\` as `/`, as browsers do. So `/x/%2e%2e/about/` is `/about/` for middleware, rules and pages alike. A container with [Blood alone](./deploy.md#how-bloods-answers-differ) answers such paths with `400`. If a proxy in front has rules or a cache for some addresses, let it resolve or refuse these paths too: otherwise `/public/%2e%2e/account/` is under `/public/` for the proxy and `/account/` for the site. A page also answers at its Markdown address: a rule of a proxy for `/guarded/` doesn't cover `/guarded.md`, while `Site.middleware` for `/guarded/` covers both. |
| Private by default | One last step sets the caching headers of every response: `Cache-Control: private, no-store`, without validators and CDN cache headers. Only files and pages with `revalidate` are for everybody, and only at an address that `Site.middleware` doesn't cover. Nothing that code reads, sets or answers changes that. |
| Cookies | `cookies.set()` and `cookies.delete()` send `HttpOnly`, `Secure` (except on a plain-http dev server), `SameSite=Lax` and `Path=/` unless you choose otherwise, in pages, actions, middleware and API routes. A page script can read a cookie only if you pass `httpOnly: false`. A raw `Set-Cookie` header, such as one from an auth library, is sent unchanged. In the answer of a page, an action or an API route it replaces the same cookie that middleware wrote before `next()`; what middleware writes after `next()` replaces both, the outer one last. When middleware answers without `next()`, a header in its answer wins over `cookies`. If one middleware does both after `next()`, `cookies` wins over the header, so write a cookie only one way there. |
| Cross-site protection | State-changing HTTP requests, form actions, SSE, and WebSockets enforce `Sec-Fetch-Site` + `Origin` checks against `Site.origin` and exact `allowedOrigins` (no wildcards). The action, endpoint or connection makes this check, because each can have origins of its own. So `Site.middleware` runs before it, also for a request that is then refused: middleware that changes something for a `POST` calls `checkOrigin(request)` from `bloodjet/forms` itself. |
| URL & redirect safety | Redirects, router moves, and form redirect targets pass through one `safeHref` allowlist (`http:`, `https:`, `mailto:`, `tel:`, or a relative path). `i18n.href()` accepts site-relative paths only. An element never gets a `javascript:` address in `href`, `src`, `action`, `formAction`, `data` or an SVG `xlinkHref`: the attribute is left out, on the server and in islands. Client soft navigation stores a response in its public cache only when the server marked it `Cache-Control: public`, and fetches ahead only the scripts of the build. |
| Forms, sessions & draft mode | Failed forms echo back only fields explicitly listed in `keep`, or values the action itself passes to `fail()` (nothing by default). Sessions use random 256-bit server-backed IDs in `HttpOnly`, `Secure`, `__Host-` cookies. `draftMode.enable(ctx, token)` compares the token in constant time with the draft secret and turns nothing on when it is wrong. There is no `secure: false` escape hatch. |
| Content, uploads & realtime | Markdown escapes raw HTML by default (`allowTrustedHtml` is only for trusted repo files), frontmatter refuses YAML anchors/aliases, uploads serve as `attachment` with `nosniff` and `sandbox` CSP (inline only for pictures, video and sound that no browser runs; with [`publicUrl`](./uploads.md) your web server or bucket answers instead), and realtime `auth()` accepts only a user object or `true`. |

## What stays yours

Bloodjet cannot tell whether these are safe, so never fill them from data a visitor or another service controls:

- **HTML as text:** `dangerouslySetInnerHTML`, `srcDoc`, and Markdown rendered with `allowTrustedHtml`. Bloodjet has no sanitizer and never reads, changes or trusts this HTML. If somebody else wrote it, clean it yourself first, see [HTML from somebody else](#html-from-somebody-else).
- **Addresses that load code or styles:** `<script src>`, `<link href>`, `<base href>`, and `import()`.
- **Files of your project:** a `./` address in Markdown publishes that file of the content folder: as an image only when its bytes are one, as a link only a document, text, picture, video, sound or archive. Nothing else of the project can be reached from there. An import of a picture in your code publishes that file, whatever is in it. In raw HTML (`dangerouslySetInnerHTML`) such an address names no file: a visitor's comment can't publish one, make it the social image or stop the build. A page rendered per request finds only what your code imports and what shown entries use, and only by the address Bloodjet gave it, which holds a hash of the file. There, HTML of a visitor that names a file by its path, or a file of a draft, gets nothing. The same goes for the props of an island on every page: import the image and pass that. Downloads belong in `public/`.
- **Moves you write by hand:** `<meta http-equiv="refresh">`, `location.href = …`, and SVG `<animate>` or `<set>` on an `href`.
- **Who a visitor is:** [`Site.visitor`](./sign-in.md#who-a-visitor-is) must return another text for another person. One that returns the same text for everybody keeps the page of one person open for the next, and nothing can notice that.
- **Attribute names:** spreading an object from data (`<a {...row}>`) can add an `onclick`.
- **DOM code in `enhance` islands:** they set attributes themselves, without the check above.

### HTML from somebody else

Put it through [DOMPurify](https://github.com/cure53/DOMPurify) with these options, and store or show only what comes out. On the server it needs a DOM, such as jsdom:

```ts
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

const purifier = createDOMPurify(new JSDOM("").window);
const FORBID_TAGS = ["style", "form", "input", "button", "select", "textarea"];

export const cleanHtml = (html: string) => purifier.sanitize(html, { FORBID_TAGS });
```

Its defaults remove scripts, but keep `<style>`, which can restyle your whole page, and a writer's own `<form action="https://…">` with a password field, which looks like yours. With Markdown, clean the HTML that comes out, not the text that goes in. If your forms never lead to another site, `form-action: ["'self'"]` in `Site.csp` also stops one that gets through.

- What is left can't start, move or change an island, even if ids, `data-*` attributes, templates or comments stay. That holds for what the server and the scripts of `enhance()` and islands write. A script that you add to the page yourself can run before Bloodjet's, so what it writes must have no comments. The options above remove them, as long as you don't add `"#comment"` to `ADD_TAGS`.
- It arrives as you gave it, because a browser may read it differently once anything in it moves, and harmless text could become code. So its images get no sizes, no smaller versions and no remote optimization. There are three exceptions. A zero byte becomes `�`. A comment that starts like one of Bloodjet's own marks (`<!--$i:`, `<!--/$i`, `<!--$l:`, `<!--$s`, `<!--$m`, `<!--$h` and the like, also written as `<!$i:` or `</$i:`) gets a space before the `$` or `/`. And with a `basePath` or `assetPrefix`, the address of a file that you import gets that in front.
- In `<Defer>`, and in a `personal()` part with a `fallback`, what comes later travels as text, and the browser parses each one on its own. A tag or a quote that never ends stays inside its part, also on a click and on Back. What doesn't come later is the page itself, and there such a tag or quote takes in what follows it: a `personal()` part without a `fallback`, `<Defer>` on a static page or one with `revalidate`, and everything in an answer that [`enhanceForm()`](./routing-and-forms.md) puts into the page. DOMPurify closes every tag and quote.
- HTML that still has a `<script>` isn't clean, not even with a strict `Site.csp`: `<script type="bj">` is how an `enhance()` component gets its props, so a writer's own could start one with props of their choice.
- A script in it runs if your `Site.csp` lets it, in a late part as in the page itself. Under `'strict-dynamic'` only one with the nonce of the page runs. One inside an `<svg>` runs in the page itself, but not in a late part.
- `require-trusted-types-for 'script'` in `Site.csp` doesn't work together with late parts: the browser then refuses to parse them, and the visitor keeps the fallback.
- Without [`Site.navigation`](./navigation.md), a late part still goes into a page that is already open when somebody else signs in in another tab, next to what the page showed before. With `Site.navigation` it stays out as soon as our script runs, and the page loads again for whoever is signed in now. The page without it [stays as it is](./navigation.md#sign-in-and-sign-out) until its next move or form.

A `data:` address in an `<iframe>` or `<object>` is allowed. It runs in an origin of its own and cannot read your page.

## Safety nets

These catch common mistakes. They can't prove a site is safe, so don't rely on them instead of reviewing what a page sends.

### Data given to browser components

Everything you pass to a `"use client"` component is sent to the browser, including fields the component never shows. Pick the fields:

```tsx
import Card from "./card";

export function Profile({ user }: { user: { name: string; passwordHash: string } }) {
  return <Card user={{ name: user.name }} />; // user={user} would send the hash too
}
```

A page fails with an error that names the component when a value is or contains a secret that you declared with [`e.secret()`](./env.md), or is a function or a class instance.

In `dev` and `bloodjet check` it also fails when a value equals any environment variable of 16 characters or more, and says which prop and which variable. A name that starts with `PUBLIC_` says that everybody may read the value, so for a name that you can't choose, set a second one: `PUBLIC_BUILD=$GITHUB_SHA`. A server in production doesn't look for these, so declare what must never leave it.

What still gets through:

- everything else, whatever its name is: `password`, `user.passwordHash` or a token from your database. Bloodjet doesn't guess from names;
- a secret your page writes into its HTML as text, also inside `<Defer>` and `personal()` parts. Only values passed to browser components are checked. `dev` stops a page, or such a part of it, that shows a declared secret.

`children` are props too. A client layout with `if (!user) return <Login />` only hides the page: everything in it is still in the HTML, also for a visitor who isn't signed in. Check the session on the server, before the page is made, as the account page in [Sign-in](./sign-in.md) does.

### Errors

An error is written to your server's own output, with its message, and nowhere else. The message can hold a secret, such as the address of a database with its password, so give the output of your server only to people who may see that. Every line of an error but its first is indented, so what a visitor wrote can't look like an entry of its own. In `dev` the error page shows the message to every device that can open the site, which is only your own computer unless you start it with `--host`, allow the address of a tunnel in `allowedOrigins`, or have a tunnel send `localhost` as the host. Code, also in the source map of a stylesheet, the panel and `/_bloodjet/mcp` are only for your own computer, and a request with a header that proxies and tunnels add, such as `X-Forwarded-For`, doesn't count as one from there. A tunnel that passes on plain TCP adds none, and neither does nginx with only `proxy_pass`, so nobody can tell their visitors from you. Don't open `dev` through such a tunnel, and give nginx `proxy_set_header X-Forwarded-For $remote_addr;`. Another website can't read any of it. An agent connected to `/_bloodjet/mcp` reads the errors as they are: a secret in one goes to whatever model you use.

`Page.error`, the `error` of `<Defer>` and `personal()`, and the `fallback` of `<ErrorBoundary>` can show a visitor what went wrong. When what was thrown, one of its causes or an error inside an `AggregateError` has a declared secret in its text or its fields, they get an `Internal Server Error` in its place. Anything else in a message is shown as it is, so write your own text for visitors.

### Two visitors, one page

A variable outside the page function lives as long as the server and is shared by every visitor. No framework can stop your own code from putting one visitor's data in it:

```tsx
import type { Page } from "bloodjet";

let user: string | undefined; // shared by everyone

export const page: Page = {
  path: "/account/",
  meta: { title: "Account" },
  render: ({ cookies }) => {
    user ??= cookies.get("name") ?? undefined; // every later visitor sees the first visitor's name
    return <p>Hello {user}</p>;
  },
};
```

`bloodjet check` loads each live page signed out, as a first visitor and as a second visitor, one after another and at the same moment. It fails when one visitor is shown words from another's page. Times, counters and random ids don't count, and a finding must repeat three times.

Without options it uses made-up cookies with common names, so pages that check a session are only seen signed out. Give it the cookies of two test accounts to check those:

```sh
bloodjet check --visitor "session=<first account>" --visitor "session=<second account>"
```

A page that shows other visitors on purpose, such as who is online, is reported too. Choose the other pages with `--page`.

In tests, use [`findVisitorLeaks`](testing.md) with two signed-in clients. What this can't find:

- leaks on pages it didn't load: addresses with parameters unless you pass `--page /orders/42/`, API routes unless you pass their address the same way, forms and actions;
- pages that fail, take longer than 10 seconds, or don't let one of the two visitors in, which it lists. A page that only turns away whoever is signed out is compared between the two;
- a value that is wrong only after certain steps, such as a purchase;
- a visitor's own words that disappear, a number of up to four digits, or words also used for dates and times.
