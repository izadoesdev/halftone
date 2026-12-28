# Bloodjet (v{{VERSION}})

Commands: `bun run dev` (`127.0.0.1:4381`, MCP `/_bloodjet/mcp`), `bun run build` (writes `dist/`), `bun run start`, `bun run check` (`bloodjet check --json`: type-checks/audits; doesn't write `dist/`).

## Signatures
- Entry: `site.tsx` (`{ pages } satisfies Site`), `routes/` (`page.tsx`, `layout.tsx`, `route.ts`), `api/*.ts` (`GET`, `POST`).
- Pages: pages, layouts, meta functions and error views receive one object `({ params, searchParams, request, cookies, locals, result })`. API handlers and actions receive `(request, ctx)`.
- Routes: static `{ path, meta: { title }, body }`; live adds `render`/`action`. Return/throw `redirect("/...")`, `notFound`, `unauthorized`, `forbidden`. Private: `meta: { robots: { index: false } }`.
- Streaming: `<Defer fallback={<p>…</p>}>{async (signal) => <div />}</Defer>` (function, not element).
- Forms (`bloodjet/forms`): `<Form>`, `formAction(schema?, fn)`, `fail({ field: "msg" })`, `actions({ a, b })`.
- Islands (`bloodjet`): own `.tsx`, `export default island(import.meta, Comp)` (hooks here only); `enhance(import.meta, Comp, "./file.client.ts")` for DOM behaviour, no runtime.
- Images & theme: `<img src="./a.jpg" alt="" />`, `<Image src="./a.jpg" alt="" widths={[320, 640]} />`; `darkMode: true` + `<button data-theme-toggle>` (0 JS, no flash).
- Batteries: `createSession({ secrets, store: "./sessions.sqlite" })` (`bloodjet/session`); `createRealtime().channel("room:[id]")` + `<Live>` (`bloodjet/realtime`); `createUploader({ storage, maxBytes, accept, secret })` (`bloodjet/uploads`); `defineEnv({ server: { K: e.secret() }, public: { PUBLIC_X: e.string() } })` (`bloodjet/env`).

Docs: `node_modules/bloodjet/docs/index.md`
