import { h } from "preact";
import { errorContent, errorPage } from "../core/error-page";
import type { Layout, Page, Site } from "../index";
import type { ResolvedConfig } from "../routing/rules";
import { resolveMetadata } from "../seo/head";

export function defaultErrors(site: Site, config: ResolvedConfig, layout?: Layout) {
  const { lang, dir, title } = resolveMetadata({ layers: [site.meta, site.layout?.meta, layout?.meta] });
  const home = config.basePath && !config.trailingSlash ? config.basePath : config.basePath + "/";
  const login = site.pages?.find((p) => /^\/(sign-in|signin|login)\/?$/.test(p.path));
  const appearance = { lang, dir, home, name: title, signIn: login && config.basePath + login.path };
  const pages = ([401, 403, 404] as const).map((code): Page => {
    const { title, content, css, language } = errorContent(code, appearance);
    const body = h("div", {
      id: "status-page",
      "data-default-status": "",
      lang: language,
      dangerouslySetInnerHTML: { __html: content },
    });
    return {
      path: "/" + code,
      meta: { title },
      layout,
      head: h("style", null, css),
      body: site.layout || layout ? body : h("main", null, body),
    };
  });
  return {
    pages,
    standalone: (code: 401 | 403 | 404 | 500) =>
      new Blob([errorPage(code, appearance, true)], { type: "text/html;charset=utf-8" }),
  };
}
