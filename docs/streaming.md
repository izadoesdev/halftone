# Streaming

Stream slow async sections while sending the page shell immediately using `<Defer>`.

```tsx
import { Defer, type Site } from "bloodjet";

export default {
  visitor: null, // nobody signs in here, see Sign-In
  pages: [{
    path: "/",
    render: () => (
      <Defer fallback={<p>Loading…</p>} error={<p>Unavailable</p>}>
        {async (signal) => { await Bun.sleep(200); return signal.aborted ? null : <article>Amman</article>; }}
      </Defer>
    ),
  }],
} satisfies Site;
```

| Option | Behavior |
| --- | --- |
| `children` | Async function `(signal: AbortSignal) => ComponentChildren` (not a JSX element). Pass `signal` to `fetch()` to cancel on disconnect. |
| `fallback` / `error` | Shown while pending or if the loader throws. A page with `revalidate` is not kept while it shows an `error`: the next visitor gets a new try, or the page from before if there is one. A static page would show it until the next deploy, so `bloodjet build` stops. |
| Place | Anywhere a `<div>` may stand. Directly in a `<table>`, `<tbody>`, `<tr>` or `<svg>` browsers move that box out, so `bloodjet check` and dev show an error (`misplaced-defer`): put the whole table into `<Defer>`. The same goes for a `personal()` part with a `fallback`; without one it adds no box and can return rows. |
| No-JS visitors | A late part arrives as text in a `<template data-defer>`, and a small inline script has the browser parse it and puts it in its place. So visitors with JavaScript disabled, and programs that only read the HTML, stay on `fallback`, also in the answer to a form they sent. Keep primary content outside `<Defer>` (or use a `personal()` part without `fallback`, which needs no JavaScript) and reserve `<Defer>` for secondary sections. |
| `Site.navigation` | A click shows the page with its fallbacks, and each part when it arrives. Back, a form and a move within the same page wait for the whole page, so nothing that is on screen gives way to a fallback. A redirect from a part replaces the page with a full load. |
| Scope | Use on live pages outside `"use client"` components. Set `Page.loading`, or add `loading.tsx` to a folder in `routes/`, to stream a fallback while the page awaits. |
