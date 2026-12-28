# Streaming

Send the first part of a page while the server prepares a slower section. Use streaming when a reader can start reading before a query finishes.

## Run an example

Replace `site.tsx` in a fresh starter and run `bun run dev`.

```tsx
import { Defer } from "bloodjet";

async function loadShows() {
  await Bun.sleep(300);
  return <article>Amman</article>;
}
export default {
  pages: [{
    path: "/",
    render: () => <Defer fallback={<p>Loading…</p>}>
      {loadShows}
    </Defer>,
  }],
};
```

Open `/` to see the loading message while the server waits. The article arrives later in the same response.

## When the request ends

`Defer` takes a function that receives an abort signal. Pass it to `fetch` to stop work if the reader leaves. Use `Defer` inside a page, outside islands.
