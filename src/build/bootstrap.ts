import { importUserModule } from "../core/project-state";
import type { Client } from "../core/constants";
import { scanNonPunct } from "../core/jsx-precompile";
import { clientPropsDecoder } from "../core/props";

const PREACT_IMPORTS = 'import { Component, hydrate } from "preact";import { jsx } from "preact/jsx-runtime";';
const NAV_PREACT_IMPORTS =
  'import { Component, hydrate, render } from "preact";import { jsx } from "preact/jsx-runtime";';
const SCOPE_CLASS = "class $s extends Component{render(){return(this.__m??=[this.props.p,0]),this.props.c}}";
const NAV_SCOPE_CLASS =
  "class $s extends Component{" +
  "componentDidMount(){const b=globalThis.__bjP;" +
  "if(b){this._sub={el:this.props.e,update:()=>this.forceUpdate()};b.s.add(this._sub)}}" +
  "componentWillUnmount(){if(this._sub){globalThis.__bjP?.s.delete(this._sub);this._sub=null}}" +
  "render(){this.__m??=[this.props.p,0];let c=this.props.c;const b=globalThis.__bjP;" +
  "if(b)for(const v of b.p.values())if(v.host!==this.props.e)c=v.wrap(c);return c}}";
const NAV_MOUNT_HELPER =
  "const $w=(el,fn)=>{const prev=globalThis.__bjCur;" +
  "globalThis.__bjCur=el;try{fn()}finally{globalThis.__bjCur=prev}};";
// Generated browser code: sessionStorage can throw SecurityError/QuotaExceededError in private browsing.
const LAZY_ERR_NAV =
  'console.error(x);try{if(navigator.onLine!==false&&sessionStorage.getItem("bj:cr")!==location.href)' +
  '{sessionStorage.setItem("bj:cr",location.href);location.reload()}}catch{}';

// Preact 11 parentDom adapter that hydrates/renders strictly between two HTML comment markers.
const ISLAND_ROOT_HELPER =
  "const $f=(s,e)=>{const p=s.parentNode;return{" +
  "nodeType:1,namespaceURI:p.namespaceURI," +
  "get firstChild(){return s.nextSibling===e?null:s.nextSibling}," +
  "get childNodes(){const a=[];for(let n=s.nextSibling;n&&n!==e;n=n.nextSibling)a.push(n);return a}," +
  "insertBefore(n,r){return p.insertBefore(n,r?.parentNode===p?r:e)}}};";
const NAV_ISLAND_ROOT_HELPER = ISLAND_ROOT_HELPER.replace("}}};", "},removeChild(n){return p.removeChild(n)}}};");

// Walks comment markers <!--$i:id:propIdx:scope:bag-->...<!--/$i--> in one pass (islands never nest markers).
const findIslandsHelper = (live: boolean) =>
  `const $g=r=>{const o={},w=document.createTreeWalker(r,128);let n,c;while(n=w.nextNode()){const d=n.data;if(d[0]=="$"&&d[1]=="i")c=[n,...d.slice(3).split(":")];else if(d=="/$i"&&c){(o[c[1]]||=[]).push([c[0],n,+c[2],c[3]${live ? ',c[4]||""' : ""}]);c=0}}return o};`;

const clearBetween = (s: string, e: string) =>
  `while(${s}.nextSibling&&${s}.nextSibling!==${e})${s}.nextSibling.remove();`;
const unmountHook = (s: string) => `${s}._bjUnmount=()=>{${s}._bjUnmount=0;render(null,fr)}`;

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

export function bootstrap(entry: string, clients: Client[], live = false, ids?: (number | string)[], nav = false) {
  const modules: Record<string, string> = {};
  const multi = live || nav;
  const hasPreact = clients.some((c) => c.mode !== "enhance");
  const hasLoad = clients.some((c) => c.mode === "load");
  const hasOnly = clients.some((c) => c.mode === "only");
  const hasEnhanceProps = clients.some((c) => c.mode === "enhance" && c.wantsProps !== false);
  const hasEagerPreact = hasLoad || hasOnly;
  const eagerDecode = clients.some((c) => c.typed && (c.mode !== "enhance" || c.wantsProps !== false));
  const lazyDecode = live && (hasPreact || hasEnhanceProps) && !eagerDecode;
  const preactFns = [...(hasLoad ? ["hydrate"] : []), ...(hasOnly || (nav && hasLoad) ? ["render"] : [])];

  let imports = preactFns.length
    ? `import { Component, ${preactFns.join(", ")} } from "preact";import { jsx } from "preact/jsx-runtime";`
    : "";

  let decodeDecl = "";
  if (eagerDecode) {
    decodeDecl = clientPropsDecoder;
  } else if (lazyDecode) {
    const decFile = `${entry}.props.js`;
    modules[decFile] = `${clientPropsDecoder}export default $d;`;
    decodeDecl = `const $d=s=>s.includes('"$t"')?import(${JSON.stringify(decFile)}).then(m=>m.default(s)):JSON.parse(s);`;
  }

  const parseFn = eagerDecode || lazyDecode ? "$d" : "JSON.parse";
  const bagsHelper = !hasPreact
    ? ""
    : multi
      ? `const $b=(globalThis.$bjP||={}),$lb=r=>{for(const s of r.querySelectorAll("template[data-bj-p]")){$b[s.dataset.bjP]=${parseFn}(s.dataset.props);s.remove()}};`
      : `let $t=document.querySelector("template[data-bj-p]"),$p=$t?${parseFn}($t.dataset.props):[];$t&&$t.remove();`;

  const seenHelper = multi && (hasPreact || nav) ? "const $h=new WeakSet();" : "";
  const hasLazyPreact = clients.some((c) => c.mode !== "enhance" && c.mode !== "load" && c.mode !== "only");
  const idleHelper = clients.some((c) => c.mode === "idle" || c.mode === "visible")
    ? "const $i=f=>window.requestIdleCallback?requestIdleCallback(f,{timeout:1500}):setTimeout(f);"
    : "";
  const runHelper =
    !hasPreact || (!multi && !hasLazyPreact)
      ? ""
      : lazyDecode
        ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);const g=a=>{try{f(m,a?a[m[2]]:{})}catch(x){console.error(x)}},b=$b[m[4]];b?.then?b.then(g,console.error):g(b)};`
        : multi
          ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);try{const b=$b[m[4]];f(m,b?b[m[2]]:{})}catch(x){console.error(x)}};`
          : `const $r=(m,f)=>{try{f(m,$p[m[2]])}catch(x){console.error(x)}};`;

  const enhCall = (fn: string, arg: string) =>
    nav
      ? `const c=${fn}(e${arg});if(typeof c==="function"){e.setAttribute("data-bj-e","");e._bjUnmount=()=>{e._bjUnmount=0;c()}}`
      : `${fn}(e${arg})`;
  const enhGuard = nav ? "if($h.has(t))return;$h.add(t);" : "";
  const enhRm = nav ? "" : "t.remove();";
  const enhTarget = "const e=t.nextElementSibling||t.parentElement";
  const enhancePropsHelper = !hasEnhanceProps
    ? ""
    : lazyDecode
      ? `const $e=(t,f)=>{${enhGuard}${enhTarget},s=t.dataset.props||"{}";${enhRm}const g=v=>{try{${enhCall("f", ",v")}}catch(x){console.error(x)}},p=${parseFn}(s);p?.then?p.then(g,console.error):g(p)};`
      : `const $e=(t,f)=>{${enhGuard}${enhTarget},s=t.dataset.props||"{}";${enhRm}try{${enhCall("f", `,${parseFn}(s)`)}}catch(x){console.error(x)}};`;

  const preactHelpers = nav
    ? NAV_SCOPE_CLASS + NAV_MOUNT_HELPER + NAV_ISLAND_ROOT_HELPER
    : SCOPE_CLASS + ISLAND_ROOT_HELPER;
  const preamble =
    (hasEagerPreact ? preactHelpers : "") +
    (hasPreact ? findIslandsHelper(multi) : "") +
    decodeDecl +
    bagsHelper +
    seenHelper +
    runHelper +
    idleHelper +
    enhancePropsHelper;

  const rootArg = multi ? "root" : "document";
  let body = hasPreact ? (multi ? `$lb(${rootArg});` : "") + `const $m=$g(${rootArg});` : "";
  const importSpec = (exp: string | undefined, alias: string, spec: string) =>
    exp && exp !== "default" ? `import {${exp} as ${alias}} from ${spec};` : `import ${alias} from ${spec};`;
  const clearM = clearBetween("m[0]", "m[1]");
  const unmountM = unmountHook("m[0]");
  for (const [idx, { path, mode, exportName, wantsProps }] of clients.entries()) {
    const domId = ids ? ids[idx] : idx;
    const spec = JSON.stringify(path);
    if (mode === "enhance") {
      imports += importSpec(exportName, `C${idx}`, spec);
      const sel = `${rootArg}.querySelectorAll('template[data-e="${domId}"]')`;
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
      const pExpr = multi || hasLazyPreact ? "p" : "$p[m[2]]";
      const mount = !nav
        ? mode === "only"
          ? `(()=>{${clearM}render(jsx($s,{p:m[3],c:jsx(C${idx},${pExpr})}),$f(m[0],m[1]))})()`
          : `hydrate(jsx($s,{p:m[3],c:jsx(C${idx},${pExpr})}),$f(m[0],m[1]))`
        : mode === "only"
          ? `{const fr=$f(m[0],m[1]);${clearM}$w(m[0],()=>render(jsx($s,{e:m[0],p:m[3],c:jsx(C${idx},p)}),fr));${unmountM}}`
          : `{const fr=$f(m[0],m[1]);const v=jsx($s,{e:m[0],p:m[3],c:jsx(C${idx},p)});$w(m[0],()=>{if(root!==document){${clearM}render(v,fr)}else hydrate(v,fr)});${unmountM}}`;
      body +=
        multi || hasLazyPreact
          ? `for(const m of $m[${keyLit}]||[])$r(m,(m,p)=>${mount});`
          : `for(const m of $m[${keyLit}]||[])try{${mount}}catch(x){console.error(x)}`;
      continue;
    }

    const lazy = `${entry}.${idx}.js`;
    const lazyFn = nav
      ? `export default (s,e,sc,p,soft)=>{const fr=$f(s,e);const v=jsx($s,{e:s,p:sc,c:jsx(C,p)});$w(s,()=>{if(soft){${clearBetween("s", "e")}render(v,fr)}else hydrate(v,fr)});${unmountHook("s")}};`
      : "export default (s,e,sc,p)=>hydrate(jsx($s,{p:sc,c:jsx(C,p)}),$f(s,e));";
    modules[lazy] = [
      nav ? NAV_PREACT_IMPORTS : PREACT_IMPORTS,
      importSpec(exportName, "C", spec),
      nav ? NAV_SCOPE_CLASS + NAV_MOUNT_HELPER : SCOPE_CLASS,
      nav ? NAV_ISLAND_ROOT_HELPER : ISLAND_ROOT_HELPER,
      lazyFn,
    ].join("");

    const lazyArgs = nav ? "m[0],m[1],m[3],p,root!==document" : "m[0],m[1],m[3],p";
    const lazyErr = nav ? LAZY_ERR_NAV : "console.error(x)";
    body += `{const list=$m[${keyLit}]||[];if(list.length){const mount=m=>$r(m,async(m,p)=>{try{(await import(${JSON.stringify(lazy)})).default(${lazyArgs})}catch(x){${lazyErr}}});const all=()=>list.forEach(mount);`;
    if (mode === "idle") {
      body += (nav ? "if(root!==document)all();else " : "") + "$i(all);}}";
    } else if (mode.startsWith("media:")) {
      body += `const mq=matchMedia(${JSON.stringify(mode.slice(6))});if(mq.matches)all();else{const on=e=>{if(e.matches){mq.removeEventListener("change",on);all()}};mq.addEventListener("change",on);}}}`;
    } else {
      body +=
        'if("IntersectionObserver"in window){for(const m of list){const t=[];' +
        "for(let n=m[0].nextSibling;n&&n!==m[1];n=n.nextSibling)if(n.nodeType===1)t.push(n);" +
        "if(!t.some(x=>(x=x.getBoundingClientRect(),x.width||x.height))){$i(()=>mount(m));continue}" +
        'const io=new IntersectionObserver(es=>{if(es.some(e=>e.isIntersecting)){io.disconnect();mount(m)}},{rootMargin:"200px"});t.forEach(x=>io.observe(x))}}else all();}}';
    }
  }

  // A streamed part calls $mount once its islands are in the document.
  const chain = "const $pm=globalThis.$mount;globalThis.$mount=r=>{$pm&&$pm(r);$run(r)};";
  const mountTail = nav
    ? `const $run=root=>{${body}};${live ? chain : ""}if(!globalThis.$bjSoft)$run(document);export default $run;`
    : live
      ? `const $run=root=>{${body}};${chain}$run(document);`
      : body;
  modules[entry] = imports + preamble + mountTail;
  return modules;
}

const exportByRef = new WeakMap<Function, { exportName: string; wantsProps?: boolean }>();

export async function resolveClientExports(root: string, clients: Client[], useCache = false): Promise<void> {
  const todo: Client[] = [];
  for (const c of clients) {
    if (useCache) {
      if (c.exportName) continue;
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
          `Island "${cname}" in ${rel} is not exported. Export it as default (export default island(import.meta, ${cname})) or by name (export const ${cname} = island(import.meta, ${cname})).`,
        );
      }
      client.exportName = named[0];
    }
    if (useCache && client.ref && client.exportName) {
      exportByRef.set(client.ref as Function, { exportName: client.exportName, wantsProps: client.wantsProps });
    }
  }
}
