import type { ImageLayout } from "../images/optimize";

export const IMAGE_LAYOUT_ATTR = "data-bj-image";
/** Names the style below in the head, for soft navigation too. */
export const IMAGE_LAYOUT_KEY = "image-layout";
/** Lets an image with a layout follow the width of its parent. In the first layer, so any style of the site wins. */
export const IMAGE_LAYOUT_CSS =
  `@layer bloodjet{[${IMAGE_LAYOUT_ATTR}]{max-width:100%;height:auto}` +
  `[${IMAGE_LAYOUT_ATTR}=full-width]{width:100%}}`;

/** Two layouts follow the width of their parent. A fixed one keeps its width. */
export function markImageLayout(el: HTMLRewriterTypes.Element, layout?: ImageLayout | null): void {
  if (layout && layout !== "fixed") el.setAttribute(IMAGE_LAYOUT_ATTR, layout);
}
