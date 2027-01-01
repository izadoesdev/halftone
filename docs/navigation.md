# Navigation

Prefetching and view transitions are on by default with 0 B JS. Turn them off with `prefetch: false` or `viewTransitions: false` on `Site`, or opt into `Site.navigation` to keep layouts and island state mounted across swaps.

Without `Site.navigation` the browser fetches ahead by itself, and at a click it shows what it has to whoever is there by then. So it only gets pages that are the same for everybody: static ones and those with `revalidate`. A page made for one visitor, or behind middleware that may refuse somebody, is answered with an empty `425` before any of your code runs, and the click asks again. You may see that status in your logs. With `Site.navigation` our own client also fetches those pages ahead, because it checks who is there.

```tsx
import type { Site } from "bloodjet";

export default {
  navigation: { prefetch: true, staleTimeMs: 30_000 }, // opt-in in-page navigation
  pages: [
    { path: "/", body: <a href="/shows/">Shows</a> },
    { path: "/shows/", body: <a href="/">Home</a> },
  ],
} satisfies Site;
```

### Share Context between a layout and its pages

`<IslandProvider>` in a layout island gives its Context to the islands of every page. It needs `Site.navigation`, which keeps the layout island while pages change. `app-shell.tsx`:

```tsx
"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { IslandProvider } from "bloodjet/navigation";
import { useState } from "preact/hooks";
import { Sidebar } from "./sidebar";

export function AppShell() {
  const [qc] = useState(() => new QueryClient());
  return (
    <IslandProvider id="app-shell" wrap={(children) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>}>
      <Sidebar />
    </IslandProvider>
  );
}
```

An island of the page renders without that Context on the server, and can do so once in the browser, before the layout island has started. `useQueryClient()` and `useQuery()` throw then, which stops the build. So ask for the Context first, and show something else until it is there. `orders.tsx`:

```tsx
"use client";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext } from "preact/hooks";

export default function Orders() {
  return useContext(QueryClientContext) ? <OrderCount /> : <p>Loading…</p>;
}

function OrderCount() {
  const { data } = useQuery({ queryKey: ["orders"], queryFn: async () => (await fetch("/api/orders")).json() });
  return <p>{data ? `${data.length} orders` : "Loading…"}</p>;
}
```

`site.tsx`:

```tsx
import type { Site } from "bloodjet";
import { AppShell } from "./app-shell";
import Orders from "./orders";

export default {
  navigation: true,
  layout: ({ children }) => <><AppShell /><main>{children}</main></>,
  pages: [{ path: "/", body: <Orders /> }],
} satisfies Site;
```

### What stays when the page changes

- A layout that both pages share stays as it is: its islands, focus, scroll position and typed text. Its islands get the props of the new page. A client layout can also show `children` only once its own data is there. The next page then appears in it without its loading state.
- On a site where people sign in, a layout is not kept between a page made for one visitor and one that is the same for everybody, such as a static page or one with `revalidate`. Its islands start again and text typed in it is gone. If a form, an upload or a player in the layout has to go on, render the pages around it the same way, all with `render` or all static.
- The islands of the page itself start fresh on another path. They stay when only the query changes, such as a filter.
- `history.pushState` and `history.replaceState` change only the address, so a filter library such as nuqs keeps the page as it is. `usePathname()` and `useSearchParams()` follow, and Back over such an entry keeps the page too. To ask the server for the page at the new address, call `router.push(href)` or `router.replace(href)` instead, or `router.refresh()` afterwards.
- The new page shows as soon as its HTML and styles are there, and its islands start once their code has arrived.
- On the first load too, a click or a sent form in an island that has not started yet is repeated once it has, and typed text stays. A link with an address is followed at once, without its click handler.
- A form without an `action` waits for its island, so its fields never end up in the address of the page. After five seconds the visitor reads that it has not been sent yet. Give a form an `action` if it has to work without JavaScript.
- An island with `hydrate = "media:..."` sleeps while its query doesn't match. Until it does, a click in it does nothing and a form without an `action` in it is not sent.
- A form with an `onSubmit` handler and neither a `method` nor an address in `action` leaves the server as `method="post"`. If the browser sends it before any script runs, the fields stay out of the address, and the visitor gets a page that says the form was not sent, with a link back. A static host, such as Vercel without a function, shows its own error page there. Write `method="get"` for a form the browser should send by itself, such as a search. A form with a password field and no `method` is always a POST, unless the field comes later, in a `<Defer>` inside the form. If the handler is on the button or around the form, and it has no password field, write `method="post"` yourself; `bloodjet check` names the forms that lack it.
- Islands are matched by component, `key` and place. Put different islands in a layout for some pages and the whole layout is replaced on those moves.
- An element from `enhance()` and a `<Live>` start once, with the props they have then. If their props in a layout differ on the next page, that layout is replaced, with the state of its islands, and the element starts with the new ones. For a value that changes with every page, such as the path, use an island, or let the script read `location`: the layout then stays. In a `<Defer>` or `personal()` part of a layout they keep the props of the first page.

### Pass the page to a client layout as children

A client component that holds the layout and also imports every page starts only when the code of all of them has arrived. Pass the page in as `children`, as in Next.js. The server still renders all of it, but the layout starts first and each page brings only its own code:

```tsx
import type { Site } from "bloodjet";
import { Events } from "./events";
import { Overview } from "./overview";
import { Shell } from "./shell"; // starts with "use client" and renders {children} where the page goes

export default {
  visitor: null, // nobody signs in here, see Sign-In
  pages: [
    { path: "/", render: () => <Shell><Overview /></Shell> },
    { path: "/events/", render: () => <Shell><Events /></Shell> },
  ],
} satisfies Site;
```

The browser gets all of `children`, also when the layout doesn't show them, so [check who may see a page on the server](./security.md#data-given-to-browser-components).

### Sign-in and sign-out

An open page belongs to one visitor. When the browser is somebody else, it is loaded again, and nothing of the page before is kept. [`Site.visitor`](./sign-in.md#who-a-visitor-is) says who somebody is.

- **In the tab that signs in or out**, the next move or the answer to the form is a full load. Redirect after a sign-in or a sign-out. If the `action` answers with a page instead, that page isn't shown and its address is loaded.
- **All other tabs** load again by themselves, once, also those in the background, when a script of Bloodjet is there to notice it: with `Site.navigation` on every page made for a visitor, and without it only on a page with a live connection. Any other page keeps showing the person before until its next move or form, also one with a form, a `personal()` part or a late part. So turn `Site.navigation` on when several people use one browser. A tab that somebody is looking at waits half a second. Text typed there is lost. A tab that is itself on the way to another page only hides its own, so that the click isn't lost. After a download, which looks the same to a page, it loads again within about ten seconds.
- **A move or a form of a page that is still open for somebody else** runs nothing, whether it is for a page, an endpoint or another server. The server answers 409 and the browser loads the page again.
- **An answer that comes late** belongs to whoever sent for it. While a form, an action or an upload is on its way and its visitor is gone, the page hides and waits. Then it loads again for whoever is there now. They get nothing of the answer, also not an address that it leads to: a form shows the page it is on, and a move the page that was asked for. `callAction()`, `enhanceForm()` with `onResult` and uploads end with an error instead of what the answer says. What was sent has been done, as the one who sent it. An answer that signs its sender in or out still arrives, and its address is followed. That a form went well is kept in a cookie for the page it leads to, for a minute. If its sender is gone before that page is there, whoever opens the same page within that minute gets `ctx.result` as `{ ok: true }`, with the name of the action and nothing else. So let a page say "Saved", and take what was saved from your database for the visitor who asks.
- **Back** to a page of somebody else loads it again, so that the browser doesn't put back what they had typed. So does Back and reload where the browser gives the page no `sessionStorage`, because then nobody knows whose the text is. That needs `Site.navigation` or a live connection on the page. On any other page the browser puts the text back, for whoever is there. Turn `Site.navigation` on, or put `autocomplete="off"` on fields that nobody else may see. Safari fills a `<textarea>` all the same.

A page that is the same for everybody belongs to nobody until its visitor is known or it has shown them the answer to a form. So a guest can sign in and go on with what they typed there, but not see what the guest before them got. A page made for one visitor belongs to them, also when they were not signed in.

A renewed cookie changes nothing as long as `visitor` returns the same text. When only the browser can know who somebody is after an answer, such as with two cookies of one name, all open pages ask again. A site whose every page makes a new visitor would load its pages over and over, so after twenty times in a row a page stays. When a session ends only on the server, such as with "sign out everywhere" or when a login of your own leaves its cookie as it was, an open page learns of it at its next move, form or live connection.

Only moves, forms, uploads and live connections of Bloodjet check this. A `fetch()` or `navigator.sendBeacon()` in your own code runs as whoever the cookies name by then.

A page that answers 401, and a redirect from middleware or to another path while rendering, load in full too. A redirect returned by a page's own `action` keeps the layouts.

### Back and forward

Back and Forward show a page the visitor saw in the last three minutes at once and ask the server again at the same time. If the answer is the same, nothing moves. A new version, a redirect or an error replaces what is shown. Without a connection the page stays, and an address that has no kept page shows the browser's own message.

The copy is the HTML the server sent, never what was typed. It stays in the memory of this tab, for this step in its history: a link to the same page always waits for the server. The last ten pages are kept, except the one the visitor arrived on, which didn't come through `navigation`. All of them are dropped when a form is sent, when a cookie that scripts can read changes (except those that Google Analytics, Google Ads, Meta, Microsoft Clarity, Matomo, HubSpot and Contentsquare write for themselves) and when the tab goes to the background. A full load drops them too, so nothing is left for the next visitor.

The server says for each page in an `X-Bloodjet-Back` header whether it may be shown again. Back waits for the answer when a page:

- has `Cache-Control: no-store`, which you can set in middleware for a page that must never be shown twice,
- sets a cookie or answers with another status than 200,
- showed a flash message of a Bloodjet session, or was asked for with a session that is over.

So a page that shows a secret only once, such as a new API key, needs `no-store` unless it uses `session.flash()`.

One case remains in which Back shows an old page until the server's answer replaces it: a session ended only on the server. The visitor sees their own last page again, as with the browser's own Back button.

### After a deploy

A tab that was open before you deployed again keeps working. Its next request for a page tells the server which build it has. A server with another build answers with an empty response, before middleware, a page or an action runs, and the browser then loads the address in full. A form is sent again by the browser itself, with the pressed button and its files, so its action runs once. This also holds while two versions answer in turn. On a host that only serves files the browser compares the builds itself.

### Which answers load in full

Only a page that Bloodjet rendered goes into the open document. Everything else is a full page load, so the headers it was sent with hold:

- HTML from a `route.ts` or `api/` file, from middleware, from another server through `rewrites` or `fetch`, or from a file in `public/`.
- A page with a script of its own outside the layouts that stay. With `Site.csp` the same goes for a `<style nonce={getNonce()}>`, because the policy of the open page doesn't know that nonce. What the open page has in its `<head>` as well doesn't count, and styles from CSS files, fonts and islands always arrive.
- A form that is sent while a late part of its page is still on its way, in Safari and Firefox. Safari gives up the rest of such a page and never finishes it, so the browser itself loads the answer. In Chrome the form is answered in place. So is one that `enhanceForm()` sends, in every browser.
- A page whose security headers differ from those of the open page: `Content-Security-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`, `Permissions-Policy`, `Document-Policy`, `Referrer-Policy` or `X-Frame-Options`. `Site.csp` is the same for every page and doesn't count.

The server says so in the `X-Bloodjet-Page` header and overwrites the header on every answer. Middleware may change a page's body or headers and return a new `Response` with the headers it got from `next()`. A form whose answer is not a page loads the address of the answer with GET; add `data-bj-reload` to show the answer itself.

A host that only serves files sends no such header. Build with `--target static` for one, and the browser uses the build's list of pages instead. It can't see that one page has stricter headers in `public/_headers` than another. Link to such a page with `data-bj-reload`.

## Reference

| Feature | Behavior |
| --- | --- |
| Zero-JS defaults | `Site.prefetch` (default `true`; `"prerender"`, or `false` to disable) emits Speculation Rules on multi-page sites, excluding pages made for one visitor, `/api/*`, `route.ts`, `[download]`, and `[data-no-prefetch]`. No page names an address that middleware guards or a `route.ts`. With more than 30 places for pages, a rewrite within the site or a page such as `/[slug]/`, a link to one of those can look like a page: the browser asks for it once more when somebody points at it, and gets an empty `425` before anything of yours runs. `data-no-prefetch` on the link saves that request. `Site.viewTransitions` (default `true`; `false` to disable) emits cross-document transitions respecting `prefers-reduced-motion`. |
| `Site.navigation` | `true` or `{ prefetch: true \| "intent" \| "viewport" \| false, prefetchBudgetBytes: 200_000, staleTimeMs: 30_000, viewTransitions }`. Preserves shared layouts and cleans up leaving islands. |
| `bloodjet/navigation` | `<Link prefetch={false} replace scroll={false} reload>`, `<Form action method="post" replace scroll reload>`, `<IslandProvider>`, `useLinkStatus()`, `useFormStatus()`, `useRouter()`, `usePathname()`, `useSearchParams()`, `useParams()`, `useSelectedLayoutSegment()`. |
| Opt-outs & attributes | Add `data-bj-reload` to force a full load, `data-no-prefetch` to skip prefetch. While loading, `<html>` has `data-bj-loading aria-busy="true"` and active links/forms have `data-bj-pending`. |
| Cache & safety | Only public static pages cache up to `staleTimeMs`. The server may send them without the styles that the open page already has. That answer says `private, no-cache` and has an `ETag` of its own: the browser keeps it, but no CDN, because some would give it to visitors without the styles. Live pages, pages with a `personal()` part, middleware, and `private`/`no-store`/`Set-Cookie` replies never cache across navigations, except for Back. Call `router.invalidate()` or `router.refresh()` after client `fetch()` auth changes. Executable `<script>` tags and deploy skew fall back to full loads. So a form in such a page is sent by the browser itself. An action runs once for each press: if only the answer to a form that failed has a script, the page stays with what was typed, and the form says that it was not sent, or that it may have been received, with the title of that answer. |
| Events | `bloodjet:nav-start` (`event.preventDefault()` blocks), `bloodjet:nav`, `bloodjet:nav-error`, `bloodjet:nav-end`. |
