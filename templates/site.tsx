import { enhance, type Site } from "bloodjet";
import mark from "./mark.png";

const engine = await Bun.file(import.meta.dir + "/engine.svg").text().catch(() => "");
const docs = "https://bloodjet.databuddy.cc/docs/";
const Boost = enhance(import.meta, () => (
  <button type="button" disabled>Boost rotor <output>00</output></button>
), "./boost.ts");

export default {
  style: "style.css",
  visitor: null, // Nobody signs in here. With sessions: visitor: sessions
  meta: {
    title: { default: "Bloodjet Site", template: "%s · Bloodjet Site" },
    icons: { icon: mark },
  },
  pages: [{
    path: "/",
    meta: { title: "Your first page", description: "Edit site.tsx to get started with Bloodjet." },
    body: (
      <main class="welcome">
        <header>
          <b><img src={mark} width="32" height="32" alt="" />Bloodjet</b>
          <a href="/index.md">View Markdown ↗</a>
        </header>
        <article>
          <section>
            <h1>Your first page</h1>
            <p>Edit <code>site.tsx</code> and save. The page updates and your count stays.</p>
            <Boost />
            <small data-bloodjet-stats />
          </section>
          <figure dangerouslySetInnerHTML={{ __html: engine }} />
        </article>
        <nav>
          <a href={docs}>Documentation</a>
          <a href={docs + "routing/"}>Add a page</a>
          <a href={docs + "deploy/"}>Deploy</a>
        </nav>
      </main>
    ),
  }],
} satisfies Site;
