# Images

Plain `<img>` tags work out of the box with Bun's built-in `Bun.Image` — zero extra packages required.

## Run an example

Put a photograph named `show.jpg` beside `site.tsx` in a fresh starter, replace `site.tsx`, and run `bun run build`:

```tsx
export default {
  pages: [{
    path: "/",
    body: <img src="./show.jpg" alt="Show in Amman" fetchpriority="high" />,
  }],
};
```

Look for `srcset`, `sizes`, `width`, and `height` in `dist/index.html`. Bloodjet encodes responsive WebP variants, fills intrinsic dimensions, and preloads `fetchpriority="high"` images automatically.

## Local, `public/`, and remote images

- **Local `./` images** (`<img>` or `<Image>`): optimized at build time into responsive WebP variants with `srcset`, `sizes`, and EXIF-oriented `width`/`height` (including SVG `viewBox` dimensions).
- **`public/` raster images** (`<img src="/photo.jpg">`): missing `width` and `height` are filled at build time without overwriting explicit attributes.
- **`<Image>` component**: adds opt-in AVIF `<picture>` wrapping, `placeholder="blur"`, `layout` (`constrained` | `full-width` | `fixed`), `priority`, `widths`, and remote `/_bloodjet/image` or CDN `Site.images.loader` rewriting (remote URLs require `width` and `height`).
- **AVIF note**: Bun 1.5.0 encodes WebP/JPEG/PNG everywhere natively. On Linux and pre-M3 macOS, `Bun.Image` lacks an OS AV1 encoder; install optional `sharp` only if you want AVIF on those platforms.
