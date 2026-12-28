import { renderView } from "../core/page-context";
import type { Files } from "../core/constants";
import { errorPage } from "../core/error-page";
import type { Site } from "../index";
import { renderServer } from "../render/ssr";
import type { ResolvedConfig } from "../routing/rules";
import { resolveMetadata } from "../seo/head";

// Keep static structure and local links. Discard scripts, embeds, forms and resource loads.
async function layoutShell(layout: Site["layout"], path: string, locale: string) {
  if (!layout) return;
  try {
    const source = await renderServer(renderView({ component: layout, path, locale, children: "{{status}}" }));
    const shell = new HTMLRewriter()
      .on("*", {
        element(el) {
          if (
            !/^(header|footer|main|section|article|aside|nav|div|a|p|span|strong|b|em|i|small|ol|ul|li|br|hr|h[1-6])$/.test(
              el.tagName,
            )
          ) {
            el.remove();
            return;
          }
          for (const [name, value] of Array.from(el.attributes)) {
            if (/^(class|lang|dir|role|id|aria-label)$/.test(name)) continue;
            if (name === "href" && /^\/(?![\/\\])/.test(value)) continue;
            el.removeAttribute(name);
          }
        },
      })
      .transform(source);
    if (shell.split("{{status}}").length === 2) return shell;
  } catch {
    // A layout that needs request data or fails to render cannot be shared.
  }
}

export async function emitErrorPages(
  site: Site,
  config: ResolvedConfig,
  files: Files,
  styles: string[],
  toLocalKey: (url: string) => string,
  dev: boolean,
) {
  const { lang, dir, title } = resolveMetadata({ layers: [site.meta, site.layout?.meta] });
  const home = config.basePath && !config.trailingSlash ? config.basePath : config.basePath + "/";
  const login = site.pages?.find((p) => /^\/(sign-in|signin|login)\/?$/.test(p.path));
  let css = "";
  for (const url of styles) {
    const source = await files.get(toLocalKey(url))?.text();
    if (!source) continue;
    const text = source
      .replace(/@font-face\s*\{[^}]*\}/gi, "")
      .replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/g, "")
      .trimEnd();
    if (/url\s*\(|@import|image-set\s*\(|<\/style|\\/i.test(text)) continue;
    const marker = dev ? ` data-bloodjet-css="${Bun.escapeHTML(url)}"` : "";
    css += `<style${marker}>${text}</style>`;
  }
  for (const status of [401, 403, 404, 500] as const) {
    const key = "/" + status + ".html";
    if (files.has(key)) continue;
    const shell = status === 500 ? undefined : await layoutShell(site.layout, "/" + status, lang);
    const html = errorPage(
      status,
      {
        lang,
        dir,
        home,
        name: title,
        shell,
        css: status === 500 ? "" : css,
        signIn: login && config.basePath + login.path,
      },
      true,
    );
    files.set(key, new Blob([html], { type: "text/html;charset=utf-8" }));
  }
}
