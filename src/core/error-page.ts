import { getNonce } from "./request-scope";
const english = {
  400: ["Invalid request", "Check the address and try again."],
  401: ["Sign in required", "You need to sign in to view this page."],
  403: ["Access denied", "You don’t have permission to view this page."],
  404: ["Page not found", "The link may be out of date. Check the address and try again."],
  405: ["Action unavailable", "This page doesn’t support that action."],
  500: ["Something went wrong", "This page couldn’t load. Try again in a moment."],
  503: ["Server busy", "Go back in your browser: what you typed is still there. Send it again in a moment."],
};
const arabic = {
  400: ["طلب غير صالح", "تحقق من العنوان وحاول مرة أخرى."],
  401: ["سجّل الدخول", "تحتاج إلى تسجيل الدخول لعرض هذه الصفحة."],
  403: ["الدخول مرفوض", "ليس لديك إذن لعرض هذه الصفحة."],
  404: ["الصفحة غير موجودة", "قد يكون الرابط قديمًا. تحقق من العنوان وحاول مرة أخرى."],
  405: ["إجراء غير متاح", "هذه الصفحة لا تدعم هذا الإجراء."],
  500: ["حدث خطأ", "تعذّر تحميل هذه الصفحة. حاول مرة أخرى بعد قليل."],
  503: ["الخادم مشغول", "ارجع في متصفحك: ما كتبته لا يزال موجودًا. أرسله مرة أخرى بعد قليل."],
};

/** A browser sends a page a POST only from a form. An island's form that is pressed before its code runs ends here. */
const formNotSent = {
  english: ["Form not sent", "The page may still have been loading. Go back to it and send the form again."],
  arabic: ["النموذج لم يُرسل", "ربما كانت الصفحة لا تزال قيد التحميل. ارجع إليها وأرسل النموذج مرة أخرى."],
};

/** The way back that keeps what was typed is the browser's own. A link would open an empty form. */
const tooLarge = (limit: string) => ({
  english: [
    `Too large (max. ${limit})`,
    `Go back in your browser: what you typed is still there. You can send up to ${limit} at once.`,
  ],
  arabic: [
    `الحجم كبير (${limit} كحد أقصى)`,
    `ارجع في متصفحك: ما كتبته لا يزال موجودًا. يمكنك إرسال ما يصل إلى ${limit} في المرة الواحدة.`,
  ],
});

/** What a page can be shown for. A 503 is only for a form. */
export type ErrorStatus = Exclude<keyof typeof english, 503>;
/** For a request that was too large. `fix` is for the developer. */
export type SizeLimit = { limit: string; fix?: string };
/** For an address that a rule of the site can read in two ways. `fix` is for the developer. */
export type UnclearAddress = { status: 400; fix: string };
/** Everything an error page can be for. */
export type ErrorReason = ErrorStatus | 503 | SizeLimit | UnclearAddress;
/** What the error pages take over from the site, so they read like a part of it. */
export type ErrorLook = {
  lang?: string;
  dir?: string;
  name?: string;
  home?: string;
  signIn?: string;
};

const arrow =
  '<svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M17 10H3m6-6-6 6 6 6"/></svg>';
const escape = Bun.escapeHTML;

// Only build-time information belongs here. `retry` adds a link to the current address: after a 500 to try it again,
// and after a form that a page did not take (405) to get back to the page.
export function errorContent(reason: ErrorReason, look: ErrorLook = {}, retry = false) {
  const { lang = "en", dir, home = "/", signIn } = look;
  const status = typeof reason === "object" && "status" in reason ? reason.status : reason;
  const ar = /^ar(?:-|$)/i.test(lang);
  const isForm = status === 405 && retry;
  const language = ar ? "arabic" : "english";
  const [title, help] = isForm
    ? formNotSent[language]
    : typeof status === "object"
      ? tooLarge(status.limit)[language]
      : (ar ? arabic : english)[status];
  const login = status === 401 && signIn;
  const label = login ? (ar ? "تسجيل الدخول" : "Sign in") : ar ? "العودة إلى الرئيسية" : "Back to home";
  const tryAgain = ar ? "حاول مرة أخرى" : "Try again";
  const backToPage = ar ? "العودة إلى الصفحة" : "Back to the page";
  const again =
    retry && (isForm || status === 500) ? `<a data-retry href="">${isForm ? backToPage : tryAgain}</a>` : "";
  const code = typeof status === "object" ? 413 : status;
  const fix = typeof reason === "object" && reason.fix ? `<br>${escape(reason.fix)}` : "";
  const split = !ar && status === 401 ? title.lastIndexOf(" ") : title.indexOf(" ");
  const content = `<h1>${title.slice(0, split)}<br>${title.slice(split + 1)}<sup dir="ltr">${code}</sup></h1><div><p>${help}${fix}</p><div>${again}<a href="${escape(login || home)}">${again || login ? "" : arrow}${label}</a></div></div>`;
  const css = `
:where(html){color-scheme:light dark;color:light-dark(#202423,#f0f1ed);background:light-dark(#fafaf8,#151818);font:18px/1.55 system-ui,sans-serif}
:where(body){margin:0;min-height:100svh;display:flex;flex-direction:column;overflow-wrap:anywhere}
body>main:only-child{margin-block:auto}
#status-page{width:min(84vw,100%,1000px);box-sizing:border-box;margin:clamp(1rem,7vh,7rem) auto;text-align:start}
#status-page h1{margin:0;font-size:clamp(2rem,9vw,136px);line-height:${ar ? "1.2" : "1"};letter-spacing:${ar ? "normal" : "-.04em"};font-weight:500}
#status-page sup{display:inline-block;vertical-align:top;font:500 max(.18em,14px)/1.2 system-ui;letter-spacing:0;opacity:.75;margin:.6em}
#status-page>div{display:flex;justify-content:space-between;align-items:center;gap:1.4em;flex-wrap:wrap;border-top:1px solid #8888;margin-top:clamp(1.5rem,4vh,2.3rem);padding-top:clamp(.8rem,3vh,1.5rem)}
#status-page p{margin:0;max-width:22em;text-wrap:pretty;opacity:.83}
#status-page div div{display:flex;flex-wrap:wrap;gap:1.5em}
#status-page a{display:inline-flex;align-items:center;gap:.55em;min-height:44px;white-space:nowrap;border-bottom:1px solid;color:inherit;text-decoration:none;font-weight:600}
#status-page svg{width:1em;height:1em}
#status-page a:focus-visible{outline:2px solid;outline-offset:5px}
#status-page a:hover{opacity:.76}
${dir === "rtl" ? "#status-page svg{transform:scaleX(-1)}" : ""}
@media(max-width:760px){#status-page h1{font-size:${code === 405 || code === 500 || code === 413 ? "11vw" : "14vw"}}#status-page>div{align-items:start;flex-direction:column}}
@media(min-width:600px) and (max-height:540px){#status-page{margin-block:1rem}#status-page h1{font-size:12vh}#status-page>div{flex-direction:row;align-items:center;gap:.5em}#status-page p{max-width:55%}}
@media(prefers-reduced-motion:no-preference){#status-page a{transition:opacity .2s}}
`;
  return { title, content, css, language: ar ? "ar" : "en" };
}

export function errorPage(status: ErrorReason, look: ErrorLook = {}, retry = false) {
  const { lang = "en", dir, name } = look;
  const { title, content, css, language } = errorContent(status, look, retry);
  const nonce = getNonce();
  const na = nonce ? ` nonce="${nonce}"` : "";
  return `<!doctype html><html lang="${escape(lang)}"${dir ? ` dir="${escape(dir)}"` : ""}><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><link rel="icon" href="data:,"><title>${title}${name ? " · " + escape(name) : ""}</title><style${na}>${css}</style><body><main><div id="status-page" data-default-status="" lang="${language}">${content}</div></main></body></html>`;
}
