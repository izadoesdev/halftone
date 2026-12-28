# Bloodjet (v{{VERSION}})

Commands: `bun run dev` (`127.0.0.1:4381`, MCP `POST /_bloodjet/mcp`), `bun run build`, `bun run start`, `bun run check` (`bloodjet check --json`: builds, type-checks, audits).

## Signatures
- Entry: `site.tsx` (`{ pages } satisfies Site`), `routes/` (`page.tsx`, `layout.tsx`, `route.ts`), `api/*.ts` (`GET`, `POST`).
- Pages: static `{ path: "/about/", meta: { title: "About" }, body: <h1>About</h1> }`; live adds `render(req, ctx)` and `action(req, ctx)`. Return or throw `redirect("/...")`, `notFound`, `unauthorized`, `forbidden`. Private: `meta: { robots: { index: false } }`.
- Streaming: `<Defer fallback={<p>…</p>}>{async (signal) => <div />}</Defer>` (function child, not element).
- Forms (`bloodjet/forms`): `<Form>`, `formAction(schema?, fn)`, `fail({ field: "msg" })`, `actions({ a, b })`.
- Islands (`bloodjet`): own `.tsx` file, `export default island(import.meta, Comp)` (hooks in islands only).
- Images: `<img src="./a.jpg" alt="" />` or `<Image src="./a.jpg" alt="" widths={[320, 640]} />`.
- Sessions (`bloodjet/session`): `createSession({ secrets, store: "./sessions.sqlite" })`.
- Realtime (`bloodjet/realtime`): `createRealtime().channel("room:[id]")`, `<Live channel={ch} params={{ id }} />`.
- Uploads (`bloodjet/uploads`): `createUploader({ storage, maxBytes, accept, secret })`.
- Env (`bloodjet/env`): `defineEnv({ server: { KEY: e.secret() }, public: { PUBLIC_X: e.string() } })`.

Docs: `node_modules/bloodjet/docs/index.md`
