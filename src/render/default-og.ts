import { safeLocalPath } from "../core/ssrf";
import type { Site } from "../index";
import { asList, inferTextDir } from "../seo/head";
import type { OgContext } from "./og";

function iconPath(root: string, icons: Site["meta"]) {
  for (const icon of [...asList(icons?.icons?.icon), ...asList(icons?.icons?.apple)]) {
    const url = typeof icon === "string" ? icon : icon.url;
    if (!/^(?:\.\/|\/(?!\/)).+\.(?:png|jpe?g|webp)$/i.test(url)) continue;
    const path = url.startsWith("/") ? "./public" + url : url;
    try {
      safeLocalPath(path, root);
      return path;
    } catch {
      // A public URL can point to an asset supplied only at deploy time.
    }
  }
}

export function defaultOg(ctx: OgContext, site: Site, root: string, width: number, height: number) {
  const { meta } = ctx;
  const og = meta.openGraph || {};
  const siteTitle = site.meta?.title;
  const name =
    og.siteName ||
    (typeof siteTitle === "string" ? siteTitle : (siteTitle?.default ?? siteTitle?.absolute)) ||
    site.manifest?.name ||
    (site.origin && new URL(site.origin).hostname) ||
    "";
  let title = og.title || ctx.title || name;
  const template = typeof siteTitle === "object" && siteTitle.template;
  if (template && name && template.includes(name) && template.includes("%s")) {
    const [before, after] = template.split("%s");
    if (title.startsWith(before) && title.endsWith(after))
      title = title.slice(before.length, title.length - after.length) || title;
  }
  const icon = iconPath(root, meta);
  const rtl = (meta.dir ?? inferTextDir(meta.lang)) === "rtl";
  const unit = Math.min(width / 1200, height / 630);
  const px = (n: number) => Math.max(1, Math.round(n * unit)) + "px";
  const tall = /[\p{Mark}\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Thai}]/u.test((title + name).normalize("NFD"));
  const size = tall ? 68 : Bun.stringWidth(title) > 48 ? 64 : 90;
  const logo = icon
    ? `<img src="${Bun.escapeHTML(icon)}" style="width:${px(56)};height:${px(56)};object-fit:contain"/>`
    : "";
  const signature = name === title ? "" : Bun.escapeHTML(name);
  return `<div style="display:flex;flex-direction:column;width:100%;height:100%;background:#f4f4ef;color:#18221f;padding:${px(76)};direction:${rtl ? "rtl" : "ltr"};text-align:${rtl ? "right" : "left"};justify-content:${logo || signature ? "space-between" : "center"}">
<div style="font-size:${px(size)};font-weight:700;line-height:${tall ? 1.68 : 1.18};letter-spacing:${tall || rtl ? "0" : "-" + px(2)};overflow-wrap:anywhere;line-clamp:${size === 64 ? 4 : 3};text-overflow:ellipsis">${Bun.escapeHTML(title)}</div>
${logo || signature ? `<div style="display:flex;align-items:center;gap:${px(20)};border-top:2px solid #bcc4bd;padding-top:${px(22)};font-size:${px(36)};line-height:1.75;font-weight:600">${logo}<div style="line-clamp:1;overflow-wrap:anywhere;text-overflow:ellipsis">${signature}</div></div>` : ""}
</div>`;
}
