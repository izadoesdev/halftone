import { h } from "preact";
import { errorContent, errorPage, type ErrorLook } from "../core/error-page";
import { pageSources } from "../core/internal";
import type { Layout, Page, Site } from "../index";
import { cspSha256 } from "../render/head";
import type { ResolvedConfig } from "../routing/rules";
import { resolveMetadata } from "../seo/head";

export function defaultErrors(site: Site, config: ResolvedConfig, root?: { component: Layout; file: string }) {
  const layout = root?.component;
  const { lang, dir, title } = resolveMetadata({ layers: [site.meta, site.layout?.meta, layout?.meta] });
  const home = config.basePath && !config.trailingSlash ? config.basePath : config.basePath + "/";
  const login = site.pages?.find((p) => /^\/(sign-in|signin|login)\/?$/.test(p.path));
  const look: ErrorLook = { lang, dir, home, name: title, signIn: login && config.basePath + login.path };
  const styleHashes = new Map<string, string>();
  const pages = ([401, 403, 404] as const).map((code): Page => {
    const { title, content, css, language } = errorContent(code, look);
    styleHashes.set(`/${code}.html`, cspSha256(css));
    const body = h("div", {
      id: "status-page",
      "data-default-status": "",
      lang: language,
      dangerouslySetInnerHTML: { __html: content },
    });
    const page: Page = {
      path: "/" + code,
      meta: { title },
      layout,
      head: h("style", null, css),
      body: site.layout || layout ? body : h("main", null, body),
    };
    // The layout brings its own stylesheets.
    if (root) pageSources.set(page, [root.file]);
    return page;
  });
  return {
    look,
    pages,
    styleHashes,
    standalone: (code: 401 | 403 | 404 | 500) => {
      const { css } = errorContent(code, look, true);
      styleHashes.set(`/${code}.html`, cspSha256(css));
      return new Blob([errorPage(code, look, true)], { type: "text/html;charset=utf-8" });
    },
  };
}
