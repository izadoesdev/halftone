import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Generates a public synthetic React-compat dashboard fixture (~200 components
 * inside one large root island: KPI widgets, memoized charts, forwardRef dialogs,
 * data tables, and a shared React createContext provider).
 */
export function createDashboardFixture(dir: string, repoRoot = resolve(import.meta.dir, "../..")) {
  const src = resolve(dir, "src");
  const comps = resolve(src, "components");
  mkdirSync(comps, { recursive: true });
  mkdirSync(resolve(dir, "node_modules/@types"), { recursive: true });

  const linkIfMissing = (target: string, dest: string) => {
    try {
      symlinkSync(target, dest);
    } catch {}
  };
  linkIfMissing(repoRoot, resolve(dir, "node_modules/bloodjet"));
  linkIfMissing(resolve(repoRoot, "node_modules/preact"), resolve(dir, "node_modules/preact"));
  linkIfMissing(resolve(repoRoot, "node_modules/preact/compat"), resolve(dir, "node_modules/react"));
  linkIfMissing(resolve(repoRoot, "node_modules/preact/compat"), resolve(dir, "node_modules/react-dom"));

  writeFileSync(
    resolve(dir, "package.json"),
    JSON.stringify(
      {
        name: "synthetic-dashboard-200",
        private: true,
        type: "module",
        dependencies: { bloodjet: "workspace:*", preact: "^10.29.0" },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    resolve(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          jsx: "react-jsx",
          jsxImportSource: "preact",
          moduleResolution: "bundler",
          target: "ESNext",
          module: "ESNext",
          strict: true,
          paths: {
            react: ["./node_modules/preact/compat/src/index.d.ts"],
            "react-dom": ["./node_modules/preact/compat/src/index.d.ts"],
          },
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    resolve(dir, "style.css"),
    [
      ":root { --bg: #0f172a; --card: #1e293b; --accent: #38bdf8; --text: #f8fafc; }",
      "body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); }",
      ".dash-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; padding: 12px; }",
      ".card { background: var(--card); border-radius: 6px; padding: 8px; font-size: 12px; }",
    ].join("\n") + "\n",
  );

  writeFileSync(
    resolve(src, "context.tsx"),
    [
      'import { createContext, useContext, useState } from "react";',
      'import type { ComponentChildren } from "preact";',
      "",
      "export interface DashState {",
      "  filter: string;",
      "  setFilter: (v: string) => void;",
      "  range: string;",
      "  setRange: (v: string) => void;",
      "}",
      "",
      "const DashContext = createContext<DashState>({",
      '  filter: "",',
      "  setFilter: () => {},",
      '  range: "24h",',
      "  setRange: () => {},",
      "});",
      "",
      "export function DashProvider({ children }: { children: ComponentChildren }) {",
      '  const [filter, setFilter] = useState("");',
      '  const [range, setRange] = useState("24h");',
      "  return (",
      "    <DashContext.Provider value={{ filter, setFilter, range, setRange }}>",
      '      <div data-testid="dash-provider" data-range={range}>',
      '        <header class="dash-bar">',
      '          <strong data-testid="provider-title">Ops Telemetry</strong>',
      "          <input",
      '            data-testid="global-filter"',
      "            value={filter}",
      '            placeholder="Filter services..."',
      "            onInput={(e) => setFilter((e.currentTarget as HTMLInputElement).value)}",
      "          />",
      "        </header>",
      "        {children}",
      "      </div>",
      "    </DashContext.Provider>",
      "  );",
      "}",
      "",
      "export const useDash = () => useContext(DashContext);",
    ].join("\n") + "\n",
  );

  const imports: string[] = [];
  const renders: string[] = [];

  // 100 KPI widgets using React useState + shared useDash context
  for (let i = 1; i <= 100; i++) {
    const name = `KpiWidget${i}`;
    writeFileSync(
      resolve(comps, `${name}.tsx`),
      [
        'import { useState } from "react";',
        'import { useDash } from "../context";',
        "",
        `export function ${name}() {`,
        `  const [count, setCount] = useState(${i * 10});`,
        "  const { filter } = useDash();",
        "  return (",
        `    <section class="card" data-testid="kpi-${i}">`,
        `      <h4 data-testid="kpi-title-${i}">KPI Metric ${i}</h4>`,
        `      <span data-testid="kpi-val-${i}">{count}</span>`,
        `      <small>{filter || "all"}</small>`,
        `      <button type="button" data-testid="kpi-btn-${i}" onClick={() => setCount((c) => c + 1)}>+</button>`,
        "    </section>",
        "  );",
        "}",
      ].join("\n") + "\n",
    );
    imports.push(`import { ${name} } from "./components/${name}";`);
    renders.push(`<${name} />`);
  }

  // 40 chart panels wrapped in React.memo with local zoom state
  for (let i = 1; i <= 40; i++) {
    const name = `ChartPanel${i}`;
    writeFileSync(
      resolve(comps, `${name}.tsx`),
      [
        'import { memo, useState } from "react";',
        'import { useDash } from "../context";',
        "",
        `export const ${name} = memo(function ${name}Inner() {`,
        "  const [zoom, setZoom] = useState(1);",
        "  const { range } = useDash();",
        `  const points = [12, 28, 19, 41, 33, 52].map((v, idx) => \`\${idx * 20},\${60 - v}\`).join(" ");`,
        "  return (",
        `    <figure class="card" data-testid="chart-${i}">`,
        `      <figcaption data-testid="chart-title-${i}">Chart Series ${i} ({range})</figcaption>`,
        '      <svg viewBox="0 0 100 60" width="100" height="40">',
        '        <polyline fill="none" stroke="var(--accent)" strokeWidth="2" points={points} />',
        "      </svg>",
        `      <button type="button" data-testid="chart-zoom-${i}" onClick={() => setZoom((z) => z + 1)}>`,
        "        Zoom {zoom}x",
        "      </button>",
        "    </figure>",
        "  );",
        "});",
      ].join("\n") + "\n",
    );
    imports.push(`import { ${name} } from "./components/${name}";`);
    renders.push(`<${name} />`);
  }

  // 20 modal dialogs using React.forwardRef with local draft state
  for (let i = 1; i <= 20; i++) {
    const name = `DialogBody${i}`;
    writeFileSync(
      resolve(comps, `${name}.tsx`),
      [
        'import { forwardRef, useState } from "react";',
        "",
        `export const ${name} = forwardRef<HTMLDivElement, { label?: string }>(function ${name}Inner(props, ref) {`,
        '  const [draft, setDraft] = useState("");',
        "  return (",
        `    <div ref={ref} class="card" data-testid="dlg-${i}">`,
        `      <strong data-testid="dlg-title-${i}">{props.label ?? "Dialog ${i}"}</strong>`,
        "      <input",
        `        data-testid="dlg-input-${i}"`,
        "        value={draft}",
        `        placeholder="Notes ${i}..."`,
        "        onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}",
        "      />",
        "    </div>",
        "  );",
        "});",
      ].join("\n") + "\n",
    );
    imports.push(`import { ${name} } from "./components/${name}";`);
    renders.push(`<${name} />`);
  }

  // 40 compact data tables
  for (let i = 1; i <= 40; i++) {
    const name = `DataTable${i}`;
    writeFileSync(
      resolve(comps, `${name}.tsx`),
      [
        'import { useState } from "react";',
        "",
        `export function ${name}() {`,
        "  const [asc, setAsc] = useState(true);",
        "  const rows = asc ? [1, 2, 3] : [3, 2, 1];",
        "  return (",
        `    <div class="card" data-testid="tbl-${i}">`,
        `      <button type="button" onClick={() => setAsc((v) => !v)}>Table ${i} ({asc ? "asc" : "desc"})</button>`,
        "      <ul>{rows.map((r) => <li key={r}>row-{r}</li>)}</ul>",
        "    </div>",
        "  );",
        "}",
      ].join("\n") + "\n",
    );
    imports.push(`import { ${name} } from "./components/${name}";`);
    renders.push(`<${name} />`);
  }

  // Hook-free anonymous arrow root island wrapping all 200 components in DashProvider
  writeFileSync(
    resolve(src, "DashboardApp.tsx"),
    [
      'import { island } from "bloodjet";',
      'import { DashProvider } from "./context";',
      ...imports,
      "",
      "function DashboardApp() {",
      "  return (",
      "    <DashProvider>",
      '      <main class="dash-grid" data-testid="dash-root">',
      '        <p data-testid="root-banner">Synthetic 200-Component Dashboard</p>',
      ...renders.map((r) => `        ${r}`),
      "      </main>",
      "    </DashProvider>",
      "  );",
      "}",
      "",
      'export default island(import.meta, () => <DashboardApp />, "load");',
    ].join("\n") + "\n",
  );

  writeFileSync(
    resolve(dir, "site.tsx"),
    [
      'import type { Site } from "bloodjet";',
      'import DashboardIsland from "./src/DashboardApp";',
      "",
      "const site: Site = {",
      '  style: "./style.css",',
      "  pages: [",
      "    {",
      '      path: "/",',
      '      meta: { title: "Synthetic Dashboard (200 Components)" },',
      "      body: <DashboardIsland />,",
      "    },",
      "  ],",
      "};",
      "",
      "export default site;",
    ].join("\n") + "\n",
  );

  return {
    root: dir,
    style: resolve(dir, "style.css"),
    context: resolve(src, "context.tsx"),
    dashboardApp: resolve(src, "DashboardApp.tsx"),
    kpi1: resolve(comps, "KpiWidget1.tsx"),
    chart3: resolve(comps, "ChartPanel3.tsx"),
    dialog1: resolve(comps, "DialogBody1.tsx"),
  };
}

if (import.meta.main) {
  const outDir = resolve(process.argv[2] || "/tmp/bloodjet-dashboard-200");
  const paths = createDashboardFixture(outDir);
  console.log("Generated 200-component dashboard fixture at:", paths.root);
}
