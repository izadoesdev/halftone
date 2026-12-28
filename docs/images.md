# Images

Plain `<img>` tags optimize local images natively with Bun's built-in `Bun.Image` — zero extra packages required.

```tsx
import type { Site } from "bloodjet";

export default {
  pages: [{
    path: "/",
    meta: { title: "Shows" },
    body: <img src="./show.jpg" alt="Show in Amman" fetchpriority="high" />,
  }],
} satisfies Site;
```

| Usage | Behavior |
| --- | --- |
| Local `<img src="./...">` | Emits responsive WebP `srcset`, `sizes`, EXIF-oriented `width`/`height` (including SVG `viewBox`), and preloads `fetchpriority="high"` automatically. |
| `public/` images (`src="/..."`) | Auto-fills missing raster `width` and `height` at build time. `<Image src="/..." />` resolves assets in `public/`. |
| `<Image>` component | Adds opt-in AVIF `<picture>`, `placeholder="blur"`, `layout` (`"constrained" \| "full-width" \| "fixed"`), `priority`, `widths`, and remote `/_bloodjet/image` or `Site.images.loader` (remote URLs require `width` and `height`). |
| Optional `sharp` | Bun 1.5 encodes WebP/JPEG/PNG everywhere. Install `sharp` only for AVIF encoding on Linux or pre-M3 macOS. |
| `<ImagePreload>` / `alt` | `<ImagePreload>` preloads a local image in `<head>`. `alt` is required (`alt=""` if decorative). |
