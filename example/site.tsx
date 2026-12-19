import type { Site } from "halftonejs";
import { version } from "../package.json";
import Install from "./copy";

const repo = "https://github.com/izadoesdev/halftone";

function Print({ flipped }: { flipped: boolean }) {
  return (
    <svg viewBox="0 0 480 120" fill="currentColor" aria-hidden="true">
      {Array.from({ length: 48 * 12 }, (_, i) => {
        const x = i % 48;
        const y = Math.floor(i / 48);
        const wave = Math.cos(x / 5 + (flipped ? Math.PI : 0)) * 3.6;
        const radius = Math.max(0.65, 5 - Math.abs(y - 5.5 - wave) * 0.8);
        return <circle key={i} cx={10 * x + 5} cy={10 * y + 5} r={radius.toFixed(1)} />;
      })}
    </svg>
  );
}

export default {
  style: "style.css",
  layout: ({ children, path }) => (
    <main>
      <header><a href="/">Halftone</a><a href={repo}>Source on GitHub ↗</a></header>
      <Print flipped={path !== "/"} />
      {children}
    </main>
  ),
  pages: [
    {
      path: "/",
      title: "Halftone",
      body: (
        <>
          <h1>Halftone</h1>
          <p>Bun renders this page to HTML with Preact. Only the copy button needs JavaScript in your browser.</p>
          <Install command={`bun add preact@11 github:izadoesdev/halftone#v${version}`} />
          <a href="/static/">See the static page →</a>
        </>
      ),
    },
    {
      path: "/static/",
      title: "Static HTML · Halftone",
      body: (
        <>
          <h1>Static HTML</h1>
          <p>The same layout, with the wave flipped at build time. This page loads zero JavaScript.</p>
          <a href="/">← Back to Halftone</a>
        </>
      ),
    },
    { path: "/404", title: "Page not found", body: <><h1>Page not found</h1><a href="/">← Back to Halftone</a></> },
  ],
} satisfies Site;
