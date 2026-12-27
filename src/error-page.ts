// Stable, public error pages. Never interpolate an exception or a request URL.
export function errorPage(status: 404 | 500) {
  const title = status === 404 ? "Page not found" : "Server error";
  const help =
    status === 404
      ? "Check the address or return home."
      : "The server couldn't finish this request. Try again in a moment.";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${status} · ${title}</title><style>
 :root{color-scheme:light dark;--accent:light-dark(#a20025,#ff6983);background:light-dark(#fffaf1,#170d14);color:light-dark(#190a10,#fffaf3);font:17px/1.55 system-ui,sans-serif}
 body{display:grid;align-items:center;margin:0;min-height:100svh}
 main{margin:6vw auto;width:min(88%,44rem)}
 strong{display:block;color:var(--accent);font:850 clamp(6rem,24vw,16rem)/1 system-ui;letter-spacing:-.095em}
 strong:after{content:"";display:inline-block;width:.61em;height:.22em;background:currentColor;clip-path:polygon(0 35%,100% 0,95% 43%,30% 50%,95% 60%,90% 100%,0 65%,64% 54%);margin-inline-start:.1em}
 h1{font-size:clamp(2rem,6vw,4rem);letter-spacing:-.055em;margin:1rem 0 0;line-height:1.05}
 a{display:inline-block;background:#bd002c;color:white;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:4px;clip-path:polygon(0 0,100% 0,100% calc(100% - 10px),calc(100% - 12px) 100%,0 100%)}
 a:hover{background:#a20025}a:focus-visible{outline:2px solid;outline-offset:-5px}a:active{scale:.965}
 @media(prefers-reduced-motion:no-preference){a{transition:scale 140ms,background-color 140ms}}
 @media(forced-colors:active){a{clip-path:none;border:1px solid}}
 </style><main><strong>${status}</strong><h1>${title}</h1><p>${help}</p><a href="/">Back home</a></main></html>`;
}
