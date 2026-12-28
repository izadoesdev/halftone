# Streaming

Stream slow async sections while sending the page shell immediately using `<Defer>`.

```tsx
import { Defer, type Site } from "bloodjet";

export default {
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
| `fallback` / `error` | Shown while pending or if the loader throws. |
| Scope | Use on live pages outside `island()`. Set `Page.loading`, or add `loading.tsx` to a folder in `routes/`, to stream a fallback while the page awaits. |
