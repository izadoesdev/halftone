import { importUserModule } from "../core/project-state";
import type { Client, ClientDep } from "../core/constants";
import { fwPath } from "../core/fw-path";
import { scanNonPunct } from "../core/jsx-precompile";
import { reloadPage } from "../core/leave-page";
import { ownGlobal } from "../core/own-global";
import { clientLateParts, clientPropsDecoder, clientPropsReviverV, clientVNodeKeyCollector } from "../core/props";

const FREE_PAGES_IMPORT = `import ${JSON.stringify(fwPath(import.meta.dir, "../client/free-pages.ts"))};`;
// Its text, because an import would make this one line a file of its own, which every page with navigation then loads.
const OWN_GLOBAL = `const $own=${ownGlobal};`;
// The <html> element. Page content can take any name on `document`, "documentElement" and "querySelector" too, but none here.
const PAGE = 'const $page=Reflect.get(Document.prototype,"documentElement",document);';
// Has to come first, because it tells the islands of the page from what the site's own code writes into it.
const ISLANDS_IMPORT = `import { ownGlobal as $own, page as $page, propsTexts as $t, islandsIn as $g, takeProps as $lb } from ${JSON.stringify(fwPath(import.meta.dir, "../client/islands.ts"))};`;
const START_IMPORT = `import { startImport as $start } from ${JSON.stringify(fwPath(import.meta.dir, "../core/start-import.ts"))};`;
const importCode = (path: string) => `$start(()=>import(${JSON.stringify(path)}))`;
const preactImports = (...names: string[]) =>
  `${FREE_PAGES_IMPORT}import { Component, ${names.join(", ")} } from "preact";import { jsx } from "preact/jsx-runtime";` +
  `import { runEffectsAfterUpdate as $fx } from ${JSON.stringify(fwPath(import.meta.dir, "../client/effects.ts"))};$fx();`;
const EARLY_INPUT_IMPORT = `import { keepEarlyInput as $ei } from ${JSON.stringify(fwPath(import.meta.dir, "../client/early-input.ts"))};$ei();`;
const EARLY_REPLAY_IMPORT = `import { repeatEarlyInput as $on } from ${JSON.stringify(fwPath(import.meta.dir, "../client/early-replay.ts"))};`;
const scopeClass = (canStartLate: boolean) =>
  (canStartLate ? EARLY_REPLAY_IMPORT : "") +
  `class $s extends Component{${canStartLate ? "componentDidMount(){$on(this.props.e)}" : ""}` +
  "render(){return(this.__m??=[this.props.p,0]),this.props.c}}";
const NAV_SCOPE_CLASS =
  EARLY_REPLAY_IMPORT +
  "class $s extends Component{" +
  'componentDidMount(){$on(this.props.e);const b=globalThis.__bjP=$own("__bjP")||{p:new Map(),s:new Set()};' +
  "this._sub={el:this.props.e,update:()=>this.forceUpdate()};b.s.add(this._sub)}" +
  "componentWillUnmount(){if(this._sub){__bjP.s.delete(this._sub);this._sub=null}}" +
  'render(){this.__m??=[this.props.p,0];let c=this.props.c;const b=$own("__bjP");' +
  "if(b)for(const v of b.p.values())if(v.host!==this.props.e)c=v.wrap(c);return c}}";
const NAV_MOUNT_HELPER =
  'const $cur=(el,fn)=>{const prev=$own("__bjCur");' +
  "globalThis.__bjCur=el;try{fn()}finally{globalThis.__bjCur=prev}};";
// Generated browser code: sessionStorage can throw SecurityError/QuotaExceededError in private browsing. A page that says
// what is wrong with a form stays, because a fresh one would have neither the errors nor what was typed.
const LAZY_ERR_NAV =
  'console.error(x);try{if(navigator.onLine!==false&&!(performance.getEntriesByType("navigation")[0]?.responseStatus>=400)' +
  '&&sessionStorage.getItem("bj:cr")!==location.href)' +
  `{sessionStorage.setItem("bj:cr",location.href);(${reloadPage})()}}catch{}`;

// Preact 11 parentDom adapter that hydrates/renders strictly between two HTML comment markers.
const islandRootHelper = (moreMethods: string) =>
  "const $f=(s,e)=>{const p=s.parentNode;return{" +
  "nodeType:1,namespaceURI:p.namespaceURI," +
  "get firstChild(){return s.nextSibling===e?null:s.nextSibling}," +
  "get childNodes(){const a=[];for(let n=s.nextSibling;n&&n!==e;n=n.nextSibling)a.push(n);return a}," +
  "insertBefore(n,r){return p.insertBefore(n,r?.parentNode===p?r:e)}," +
  // Where the browser has it, Preact moves with this: a field keeps its focus, a video, frame or animation goes on.
  `moveBefore:p.moveBefore&&((n,r)=>p.moveBefore(n,r?.parentNode===p?r:e))${moreMethods}}};`;
const ISLAND_ROOT_HELPER = islandRootHelper("");
const NAV_ISLAND_ROOT_HELPER = islandRootHelper(",removeChild(n){return p.removeChild(n)}");
// Soft navigation moves an island to the props of the next page by rewriting its marker, so props are read from the
// marker when they are used. $bjT keeps the bags as text: it tells whether an island's props changed, and each script of
// a page reads them its own way, because only some come with the code for JSX and dates. `finish` turns raw props into
// what the component gets. Something may have to load first; if the visitor is on another page by then, its props count.
const navPropsReader = (name: string) =>
  `const ${name}=(s,f,finish)=>{const at=s.data,d=at.split(':'),t=$t[d[4]],` +
  "then=(v,f)=>v instanceof Promise?v.then(f).catch(console.error):f(v);" +
  "then($b(d[4]),a=>{const p=a?a[d[2]]:{};then(finish?finish(p):p,v=>{" +
  "if(s.data!==at||$t[d[4]]!==t)return(finish?$bjRead:$q)(s,f);" +
  "try{f(v,a?.$go)}catch(x){console.error(x)}})})};";
// An island in a layout can get props its first page had no code for. The page on screen has it, so islands ask that one.
const ASK_PAGE_ON_SCREEN = "const $q=(s,f)=>$bjRead(s,f);";
// Mounts one island. `make` turns raw props into the vnode of the component, or a promise of it. `go` loads the parts
// that may arrive late. The server's HTML stands in for them meanwhile; without it (`isNew`) they come first. If the
// visitor goes on before they are here, only the newest props are drawn, whichever parts arrive last.
const NAV_ISLAND_MOUNT_HELPER =
  "const $n=(s,e,scope,readProps,make,props,go,fresh)=>{" +
  "const fr=$f(s,e);let newest=0,isDrawn;" +
  "const put=(v,isNew)=>{" +
  "if(isDrawn)return s._bjRestore&&s._bjRestore(),render(v,fr);" +
  "isDrawn=1;" +
  "s._bjUnmount=()=>{s._bjUnmount=s._bjUpdate=0;render(null,fr)};" +
  "if(isNew){while(s.nextSibling&&s.nextSibling!==e)s.nextSibling.remove();render(v,fr)}else hydrate(v,fr)};" +
  "const draw=(raw,go,isNew)=>{" +
  "const turn=++newest," +
  "show=c=>turn===newest&&s._bjUpdate&&s.isConnected&&$cur(s,()=>put(jsx($s,{e:s,p:scope,c}),isNew))," +
  "build=()=>{const c=make(raw,isNew);c?.then?c.then(show).catch(console.error):show(c)};" +
  "isNew&&go?go().then(build):(build(),go?.())};" +
  "s._bjUpdate=()=>readProps(s,(p,go)=>draw(p,go,true));" +
  "draw(props,go,fresh||s._bjStale)};";

const clearBetween = (s: string, e: string) =>
  `while(${s}.nextSibling&&${s}.nextSibling!==${e})${s}.nextSibling.remove();`;

/** Browser code for a function from raw props to the island's vnode; reviving props may load components first. */
const navIslandVNode = (component: string, props: string, async: boolean) =>
  async
    ? `(p,isNew)=>{const v=${props};return v instanceof Promise?v.then(v=>jsx(${component},v)):jsx(${component},v)}`
    : `p=>jsx(${component},${props})`;

export function detectEnhanceWantsProps(src: string): boolean {
  // Replace comments, strings, templates, and regexes with spaces so only real code tokens remain.
  let clean = "";
  let prevTok = "";
  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    const step = scanNonPunct(src, i, src.length, prevTok);
    if (step) {
      const [nextI, nextTok] = step;
      const isCodeWord = ch !== '"' && ch !== "\x27" && ch !== "`" && ch !== "/";
      clean += isCodeWord ? src.slice(i, nextI) : " ".repeat(nextI - i);
      prevTok = nextTok;
      i = nextI;
      continue;
    }
    clean += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") prevTok = ch;
    i++;
  }
  if (/\barguments\b/.test(clean)) return true;
  const defaults = [...clean.matchAll(/\bexport\s+default\b/g)];
  if (defaults.length !== 1) return true;
  let pos = defaults[0].index! + defaults[0][0].length;
  pos += /^\s*(?:async\s+)?/.exec(clean.slice(pos))![0].length;

  const checkParenParams = (openIdx: number): number | null => {
    const closeIdx = clean.indexOf(")", openIdx + 1);
    if (closeIdx === -1) return null;
    const raw = src.slice(openIdx + 1, closeIdx);
    const cleaned = clean.slice(openIdx + 1, closeIdx);
    if (raw.includes("//") || raw.includes("/*") || /[({[\],]|\.\.\./.test(cleaned)) return null;
    return closeIdx;
  };

  const afterAsync = clean.slice(pos);
  const fnHead = /^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/.exec(afterAsync);
  if (fnHead) return checkParenParams(pos + fnHead[0].length - 1) === null;
  if (afterAsync[0] === "(") {
    const closeIdx = checkParenParams(pos);
    return closeIdx === null || !/^\s*(?::[^(=>{}]+)?=>/.test(clean.slice(closeIdx + 1));
  }
  return !/^[A-Za-z_$][\w$]*\s*=>/.test(afterAsync);
}

export function bootstrap(
  entry: string,
  clients: Client[],
  live = false,
  ids?: (number | string)[],
  nav = false,
  liveRefs?: readonly ClientDep[],
) {
  const modules: Record<string, string> = {};
  const multi = live || nav;
  const hasPreact = clients.some((c) => c.mode !== "enhance");
  const hasLoad = clients.some((c) => c.mode === "load");
  const hasOnly = clients.some((c) => c.mode === "only");
  const hasEnhanceProps = clients.some((c) => c.mode === "enhance" && c.wantsProps !== false);
  const hasEagerPreact = hasLoad || hasOnly;
  const hasAnyVNodes = clients.some((c) => c.deps !== undefined);
  const hasLazyPreact = clients.some((c) => c.mode !== "enhance" && c.mode !== "load" && c.mode !== "only");
  // Client components that islands here may receive as JSX, with an import of their own. An author's own static import
  // (`deps` without `late`) comes with the island.
  const parts = new Map<string, ClientDep>();
  if (multi) for (const ref of liveRefs ?? []) parts.set(ref.key, ref);
  for (const client of clients) for (const dep of client.deps ?? []) if (dep.late) parts.set(dep.key, dep);
  const usePartLoader = parts.size > 0;
  const eagerDecode = !hasAnyVNodes && clients.some((c) => c.typed && (c.mode !== "enhance" || c.wantsProps !== false));
  const lazyDecode = !hasAnyVNodes && live && (hasPreact || hasEnhanceProps) && !eagerDecode;
  const hasEagerVNodes = clients.some((c) => c.deps !== undefined && (c.mode === "load" || c.mode === "only"));
  const preactFns = [
    ...(hasLoad || (nav && hasOnly) ? ["hydrate"] : []),
    ...(hasOnly || (nav && hasLoad) ? ["render"] : []),
    ...(hasEagerVNodes && !usePartLoader && !hasLazyPreact ? ["Fragment"] : []),
  ];

  let imports = preactFns.length ? preactImports(...preactFns) : "";

  const partImports = () =>
    `const $L={${[...parts.values()]
      .map(
        (r) =>
          `${JSON.stringify(r.key)}:()=>${importCode(r.path)}.then(m=>m[${JSON.stringify(r.exportName || "default")}])`,
      )
      .join(",")}};`;
  // `$rv(raw, comps, wait, hold)`: the props, or a promise of them when an island needs a part before it can start. Late
  // parts start loading here, by when the island's own code is in. With `hold` it is not, so `$go` on the result starts
  // them. With `wait` (content that is not on screen yet) they come first like the rest.
  const partLoader = () =>
    'import { Component, Fragment, options } from "preact";import { useId } from "preact/hooks";import { jsx } from "preact/jsx-runtime";' +
    partImports() +
    EARLY_REPLAY_IMPORT +
    clientLateParts(nav ? LAZY_ERR_NAV : "console.error(x)") +
    clientPropsReviverV +
    clientVNodeKeyCollector +
    "const $rv=(raw,c={},wait,hold)=>{const m=new Set(),l=new Set();$k(raw,c,m,l);" +
    "const w=[...m].map(k=>$L[k]?.().then(f=>{c[k]=f})),go=()=>Promise.all([...l].map(k=>$n(k).catch(()=>{})));" +
    "if(wait)w.push(...[...l].map($n));else if(!hold)go();" +
    "const out=()=>{const v=$w(raw,c);if(hold&&l.size)v.$go=go;return v};" +
    "return w.length?Promise.all(w).then(out):out()};";

  const vnodeRevFile = `${entry}.props.js`;
  let decodeDecl = "";
  if (hasAnyVNodes) {
    // Single-pass $t codec with stable keyed client component refs (no positional indices).
    if (usePartLoader) {
      modules[vnodeRevFile] = partLoader() + "export default $rv;";
      if (hasEagerPreact || hasEnhanceProps) {
        imports += `import $rv from ${JSON.stringify(vnodeRevFile)};`;
      }
    } else if (hasLazyPreact) {
      modules[vnodeRevFile] =
        'import { Fragment } from "preact";import { jsx } from "preact/jsx-runtime";' +
        clientPropsReviverV +
        "export default $w;";
      if (hasEagerPreact || hasEnhanceProps) {
        imports += `import $rv from ${JSON.stringify(vnodeRevFile)};`;
      }
    } else {
      if (!preactFns.length) imports += 'import { Fragment } from "preact";import { jsx } from "preact/jsx-runtime";';
      decodeDecl = clientPropsReviverV.replace(",$w=", ",$rv=").replaceAll("$w(", "$rv(");
    }
  } else if (eagerDecode) {
    decodeDecl = clientPropsDecoder;
  } else if (lazyDecode) {
    const decFile = `${entry}.props.js`;
    // On live pages, the lazy props chunk (only loaded if a response sends "$t") can also revive dynamic VNodes!
    if (usePartLoader) {
      modules[decFile] = partLoader() + "export default s=>$rv(JSON.parse(s),{},0,1);";
    } else {
      modules[decFile] = `${clientPropsDecoder}export default $d;`;
    }
    decodeDecl = `const $d=s=>s.includes('"$t"')?${importCode(decFile)}.then(m=>m.default(s)):JSON.parse(s);`;
  }

  const parseFn = eagerDecode || lazyDecode ? "$d" : "JSON.parse";
  const readerDecl = !nav ? "" : hasAnyVNodes ? navPropsReader("$q") : navPropsReader("$here") + ASK_PAGE_ON_SCREEN;
  const bagsHelper = !hasPreact
    ? ""
    : multi
      ? `const $c={},$b=i=>{const t=$t[i],h=$c[i];return t&&(h?.[0]===t?h:$c[i]=[t,${parseFn}(t)])[1]};${readerDecl}`
      : `const $p=${parseFn}($t[""]||"[]");`;

  // What has started. A layout stays when the page changes, so with navigation the scripts of all pages share this.
  const seen = nav ? 'globalThis.$bjOn=$own("$bjOn")||new WeakSet' : "new WeakSet";
  const seenHelper = multi && (hasPreact || nav) ? `const $h=${seen};` : "";
  const idleHelper = clients.some((c) => c.mode === "idle" || c.mode === "visible")
    ? // Safari lacks it, and then an element of the page with that id takes the name.
      "const $i=f=>(window.requestIdleCallback instanceof Function?requestIdleCallback:setTimeout)(f,{timeout:1500});"
    : "";
  const runHelper =
    !hasPreact || (!multi && !hasLazyPreact)
      ? ""
      : nav
        ? "const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);$q(m[0],(p,go)=>f(m,p,go))};"
        : lazyDecode
          ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);const g=a=>{if(!m[0].isConnected)return;try{f(m,a?a[m[2]]:{},a?.$go)}catch(x){console.error(x)}},b=$b(m[4]);b?.then?b.then(g,console.error):g(b)};`
          : multi
            ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);try{const b=$b(m[4]);f(m,b?b[m[2]]:{})}catch(x){console.error(x)}};`
            : `const $r=(m,f)=>{try{f(m,$p[m[2]])}catch(x){console.error(x)}};`;
  const asyncReviveHelper =
    hasAnyVNodes && usePartLoader && hasEagerPreact && !nav
      ? "const $mv=(p,c,f)=>{const v=$rv(p,c);v instanceof Promise?v.then(f,console.error):f(v)};"
      : "";

  const enhCall = (fn: string, arg: string) =>
    nav
      ? `const c=${fn}(e${arg});if(typeof c==="function"){e.setAttribute("data-bj-e","");e._bjUnmount=()=>{e._bjUnmount=0;c()}}`
      : `${fn}(e${arg})`;
  const enhGuard = nav ? "if($h.has(t))return;$h.add(t);" : "";
  const enhRm = nav ? "" : "t.remove();";
  const enhTarget = "const e=t.nextElementSibling||t.parentElement";
  const enhDecodeExpr = hasAnyVNodes ? "$rv(JSON.parse(s))" : `${parseFn}(s)`;
  const enhancePropsHelper = !hasEnhanceProps
    ? ""
    : lazyDecode || (hasAnyVNodes && usePartLoader)
      ? `const $e=(t,f)=>{${enhGuard}${enhTarget},s=t.dataset.props||"{}";${enhRm}const g=v=>{try{${enhCall("f", ",v")}}catch(x){console.error(x)}},p=${enhDecodeExpr};p instanceof Promise?p.then(g,console.error):g(p)};`
      : `const $e=(t,f)=>{${enhGuard}${enhTarget},s=t.dataset.props||"{}";${enhRm}try{${enhCall("f", `,${enhDecodeExpr}`)}}catch(x){console.error(x)}};`;

  // Islands that start with the page's first script leave no time to act on them before, unless a part of them comes later.
  const canStartLate = hasLazyPreact || usePartLoader;
  const preactHelpers = nav
    ? NAV_SCOPE_CLASS + NAV_MOUNT_HELPER + NAV_ISLAND_ROOT_HELPER + NAV_ISLAND_MOUNT_HELPER
    : scopeClass(canStartLate) + ISLAND_ROOT_HELPER;
  const hasVisible = clients.some((c) => c.mode === "visible");
  const visibleHelper = hasVisible
    ? `const $v=(l,m)=>{if(!l)return;if(typeof IntersectionObserver>"u")return l.forEach(m);let p=200,H=innerHeight+p,W=innerWidth+p;for(let a of l){let t=[],b=0,v=0,r;for(let n=a[0];(n=n.nextSibling)&&n!=a[1];)n.nodeType==1&&(t.push(n),r=n.getBoundingClientRect(),(r.width||r.height)&&(b=1,r.bottom>-p&&r.top<H&&r.right>-p&&r.left<W&&(v=1)));if(!b||v){v?m(a):$i(()=>m(a));continue}let o=new IntersectionObserver(e=>{e.some(x=>x.isIntersecting)&&(o.disconnect(),m(a))},{rootMargin:p+"px"});${nav ? "a[0]._bjUnmount=()=>{a[0]._bjUnmount=0;o.disconnect()};" : ""}t.forEach(x=>o.observe(x))}};`
    : "";
  // An island's late parts download right behind its own code, before that code runs and keeps the browser busy.
  const preloadHelper =
    hasVisible && usePartLoader
      ? 'const $pre=async i=>{const n=$page.querySelectorAll(`link[data-bj-next="${i}"]`);' +
        'if(!n[0]||!n[0].relList.supports("modulepreload"))return;' +
        'await Promise.all([...$page.querySelectorAll(`link[data-bj-lead="${i}"]`)].map(l=>new Promise(f=>{' +
        'const k=l.cloneNode();k.rel="modulepreload";k.onload=k.onerror=f;$page.firstElementChild.append(k)})));' +
        'for(const l of n)l.rel="modulepreload"};'
      : "";
  const preamble =
    (hasEagerPreact ? preactHelpers : "") +
    decodeDecl +
    bagsHelper +
    seenHelper +
    runHelper +
    asyncReviveHelper +
    idleHelper +
    visibleHelper +
    preloadHelper +
    enhancePropsHelper;

  const navProps = (ownParts: string) => {
    if (!hasAnyVNodes) return "p";
    return usePartLoader ? `$rv(p,${ownParts || "{}"},isNew)` : `$rv(p${ownParts && `,${ownParts}`})`;
  };
  const rootArg = multi ? "root" : "$page";
  const lazyHelper = !hasLazyPreact
    ? ""
    : nav
      ? "const $l=(m,f)=>{const s=m[0];if($h.has(s))return;$h.add(s);" +
        `f().then(x=>$q(s,(p,go)=>x.default(s,m[1],m[3],$q,p,go)),x=>{${LAZY_ERR_NAV}})};`
      : "const $l=(m,f)=>$r(m,async(m,p,go)=>{try{const d=(await f()).default;m[0].isConnected&&d(m[0],m[1],m[3],p);go?.()}catch(x){console.error(x)}});";
  const firstLazy = clients.findIndex((c) => c.mode !== "enhance" && c.mode !== "load" && c.mode !== "only");
  const revive =
    hasEagerPreact || hasEnhanceProps || !hasLazyPreact
      ? "$rv(p,{},1)"
      : `${importCode(`${entry}.${firstLazy}.js`)}.then(m=>m.$rv(p,{},1))`;
  const register =
    nav && hasPreact ? `globalThis.$bjRead=${hasAnyVNodes ? `(s,f)=>$q(s,f,p=>${revive})` : "$here"};` : "";
  let body = register + (hasPreact ? `const $m=$g(${multi ? "root,$h" : "$page"});` : "") + lazyHelper;
  const importSpec = (exp: string | undefined, alias: string, spec: string) =>
    exp && exp !== "default" ? `import {${exp} as ${alias}} from ${spec};` : `import ${alias} from ${spec};`;
  const clearM = clearBetween("m[0]", "m[1]");
  for (const [idx, { path, mode, exportName, wantsProps, deps }] of clients.entries()) {
    const hasVNodes = deps !== undefined;
    const domId = ids ? ids[idx] : idx;
    const spec = JSON.stringify(path);
    if (mode === "enhance") {
      imports += importSpec(exportName, `C${idx}`, spec);
      const sel = `${rootArg}.querySelectorAll('script[data-e="${domId}"]')`;
      if (wantsProps === false) {
        const enhLoopGuard = nav ? "if($h.has(t))continue;$h.add(t);" : "";
        body += `for(const t of ${sel}){${enhLoopGuard}${enhTarget};${enhRm}try{${enhCall(`C${idx}`, "")}}catch(x){console.error(x)}}`;
      } else {
        body += `for(const t of ${sel})$e(t,C${idx});`;
      }
      continue;
    }
    const keyLit = JSON.stringify(domId);
    if (mode === "load" || mode === "only") {
      imports += importSpec(exportName, `C${idx}`, spec);
      if (hasVNodes) {
        const entries: string[] = [];
        for (const [di, dep] of deps.entries()) {
          if (dep.late) continue;
          const alias = `$r${idx}_${di}`;
          imports += importSpec(dep.exportName, alias, JSON.stringify(dep.path));
          entries.push(`${JSON.stringify(dep.key)}:${alias}`);
        }
        body = `const $C${idx}={${entries.join(",")}};` + body;
      }
      if (nav) {
        const make = navIslandVNode(`C${idx}`, navProps(hasVNodes ? `$C${idx}` : ""), hasAnyVNodes && usePartLoader);
        const args = `m[0],m[1],m[3],$q,${make},p,go${mode === "only" ? ",true" : ""}`;
        body += `for(const m of $m[${keyLit}]||[])$r(m,(m,p,go)=>$n(${args}));`;
        continue;
      }
      const rawP = multi || hasLazyPreact ? "p" : "$p[m[2]]";
      const start = canStartLate ? "e:m[0]," : "";
      const renderWith = (propsVar: string) =>
        mode === "only"
          ? `(()=>{${clearM}render(jsx($s,{${start}p:m[3],c:jsx(C${idx},${propsVar})}),$f(m[0],m[1]))})()`
          : `hydrate(jsx($s,{${start}p:m[3],c:jsx(C${idx},${propsVar})}),$f(m[0],m[1]))`;
      if (hasAnyVNodes && usePartLoader) {
        const cmap = hasVNodes ? `$C${idx}` : "{}";
        const mount = `$mv(${rawP},${cmap},rp=>{${renderWith("rp")}})`;
        body +=
          multi || hasLazyPreact
            ? `for(const m of $m[${keyLit}]||[])$r(m,(m,p)=>${mount});`
            : `for(const m of $m[${keyLit}]||[])try{${mount}}catch(x){console.error(x)}`;
      } else {
        const pExpr = hasVNodes ? `$rv(${rawP},$C${idx})` : hasAnyVNodes ? `$rv(${rawP})` : rawP;
        const mount = renderWith(pExpr);
        body +=
          multi || hasLazyPreact
            ? `for(const m of $m[${keyLit}]||[])$r(m,(m,p)=>${mount});`
            : `for(const m of $m[${keyLit}]||[])try{${mount}}catch(x){console.error(x)}`;
      }
      continue;
    }

    const lazy = `${entry}.${idx}.js`;
    let lazyDepImports = "";
    let lazyVNode = "";
    if (hasAnyVNodes) {
      lazyDepImports += `import $rv from ${JSON.stringify(vnodeRevFile)};${nav ? "export{$rv};" : ""}`;
    }
    if (hasVNodes) {
      const entries: string[] = [];
      for (const [di, dep] of deps.entries()) {
        if (dep.late) continue;
        const alias = `$r${di}`;
        lazyDepImports += importSpec(dep.exportName, alias, JSON.stringify(dep.path));
        entries.push(`${JSON.stringify(dep.key)}:${alias}`);
      }
      lazyVNode = `const $C={${entries.join(",")}};`;
    }
    let lazyFn: string;
    if (nav) {
      const make = navIslandVNode("C", navProps(hasVNodes ? "$C" : ""), hasAnyVNodes && usePartLoader);
      lazyFn = `export default (s,e,sc,q,p,go)=>{if(!s.isConnected)return;$n(s,e,sc,q,${make},p,go)};`;
    } else if (hasAnyVNodes && usePartLoader) {
      const cmap = hasVNodes ? "$C" : "{}";
      lazyFn = `export default async(s,e,sc,p)=>{if(!s.isConnected)return;const rp=await $rv(p,${cmap});if(!s.isConnected)return;hydrate(jsx($s,{e:s,p:sc,c:jsx(C,rp)}),$f(s,e))};`;
    } else {
      const lazyP = hasVNodes ? "$rv(p,$C)" : hasAnyVNodes ? "$rv(p)" : "p";
      lazyFn = `export default (s,e,sc,p)=>{if(!s.isConnected)return;hydrate(jsx($s,{e:s,p:sc,c:jsx(C,${lazyP})}),$f(s,e))};`;
    }
    modules[lazy] = [
      nav ? preactImports("hydrate", "render") : preactImports("hydrate"),
      importSpec(exportName, "C", spec),
      lazyDepImports,
      lazyVNode,
      nav ? NAV_SCOPE_CLASS + NAV_MOUNT_HELPER : scopeClass(true),
      nav ? NAV_ISLAND_ROOT_HELPER + NAV_ISLAND_MOUNT_HELPER : ISLAND_ROOT_HELPER,
      lazyFn,
    ].join("");

    if (mode === "visible") {
      const load = usePartLoader
        ? `async()=>{await $pre(${keyLit});return ${importCode(lazy)}}`
        : `()=>${importCode(lazy)}`;
      body += `$v($m[${keyLit}],m=>$l(m,${load}));`;
    } else if (mode === "idle") {
      const run = `$m[${keyLit}]&&$m[${keyLit}].forEach(m=>$l(m,()=>${importCode(lazy)}))`;
      body += nav ? `if(root!==$page)${run};else $i(()=>${run});` : `$i(()=>${run});`;
    } else {
      body += `{const list=$m[${keyLit}]||[];if(list.length){const mount=m=>$l(m,()=>${importCode(lazy)});const all=()=>list.forEach(mount);`;
      // An island that stays on the next page can still wait there. That starts anew, so the earlier wait ends.
      body += nav
        ? `const mq=matchMedia(${JSON.stringify(mode.slice(6))});if(mq.matches)all();else{const off=()=>mq.removeEventListener("change",on),on=e=>{if(e.matches){off();all()}};mq.addEventListener("change",on);const s=list[0][0];s._bjUnmount&&s._bjUnmount();s._bjUnmount=()=>{s._bjUnmount=0;off()};}}}`
        : `const mq=matchMedia(${JSON.stringify(mode.slice(6))});if(mq.matches)all();else{const on=e=>{if(e.matches){mq.removeEventListener("change",on);all()}};mq.addEventListener("change",on);}}}`;
    }
  }

  // A streamed part calls $mount once its islands are in the document.
  const chain = 'const $pm=$own("$mount");globalThis.$mount=r=>{$pm&&$pm(r);$run(r)};';
  // A site without islands has none that its enhance() scripts could take HTML from elsewhere for.
  const needsIslands = hasPreact || (multi && !!liveRefs?.length);
  const mountTail = nav
    ? `const $run=root=>{${body}};${live ? chain : ""}if(!$own("$bjSoft"))$run($page);export default ${needsIslands ? "root=>{$lb(root);$run(root)}" : "$run"};`
    : live
      ? `const $run=root=>{${body}};${chain}$run($page);`
      : body;
  // With navigation on, the script that every page starts with keeps early input.
  const code = preamble + mountTail;
  const page = code.includes("$page") && !needsIslands ? PAGE : "";
  modules[entry] = (canStartLate && !nav ? EARLY_INPUT_IMPORT : "") + imports + page + code;
  for (const [name, code] of Object.entries(modules)) {
    const hasIslands = needsIslands && name === entry;
    const needed =
      (hasIslands ? ISLANDS_IMPORT : code.includes("$own(") ? OWN_GLOBAL : "") +
      (code.includes("$start(") ? START_IMPORT : "");
    modules[name] = needed + code;
  }
  return modules;
}

const exportByRef = new WeakMap<Function, { exportName: string; wantsProps?: boolean }>();

export async function resolveClientExports(root: string, clients: Client[], useCache = false): Promise<void> {
  const todo: Client[] = [];
  for (const c of clients) {
    if (c.exportName && (useCache || c.mode !== "enhance")) continue;
    if (useCache) {
      const hit = c.ref ? exportByRef.get(c.ref as Function) : undefined;
      if (hit) {
        c.exportName = hit.exportName;
        if (hit.wantsProps !== undefined) c.wantsProps = hit.wantsProps;
        continue;
      }
    }
    todo.push(c);
  }
  if (!todo.length) return;
  const normRoot = root.replaceAll("\\", "/");
  for (const client of todo) {
    const normPath = client.path.replaceAll("\\", "/");
    const rel = normPath.startsWith(normRoot + "/") ? normPath.slice(normRoot.length + 1) : normPath;
    if (client.mode === "enhance") {
      const src = await Bun.file(client.path).text();
      const ext = client.path.slice(client.path.lastIndexOf(".") + 1);
      const loader = ext === "tsx" || ext === "ts" || ext === "jsx" ? ext : "js";
      const tr = new Bun.Transpiler({
        loader,
        target: "browser",
        ...(loader === "tsx" || loader === "jsx"
          ? { tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__bj_h", jsxFragmentFactory: "__bj_f" } } }
          : {}),
      });
      if (!tr.scan(src).exports.includes("default")) {
        throw new Error(`Enhance client "${rel}" must have a default export function (element, props) => void.`);
      }
      client.exportName = "default";
      client.wantsProps = detectEnhanceWantsProps(loader === "tsx" || loader === "jsx" ? tr.transformSync(src) : src);
    } else {
      const mod = await importUserModule<Record<string, unknown>>(client.path);
      const named =
        mod.default === client.ref
          ? ["default"]
          : Object.entries(mod).find(([k, v]) => k !== "default" && v === client.ref);
      if (!named) {
        const cname = client.name || "Component";
        throw new Error(
          `Client component "${cname}" in ${rel} is not exported. Add "use client" at the top and export it as default or by name.`,
        );
      }
      client.exportName = named[0];
    }
    if (useCache && client.ref && client.exportName) {
      exportByRef.set(client.ref as Function, { exportName: client.exportName, wantsProps: client.wantsProps });
    }
  }
}
