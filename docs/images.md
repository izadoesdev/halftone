# Images

Generate several sizes of a local image so the browser can choose one that fits. Use a responsive image when a photograph fills different amounts of space on a phone and a desktop.

## Run an example

Run `bun add sharp` and put a photograph named `show.jpg` beside `site.tsx` in a fresh starter. Replace `site.tsx` with the following code and run `bun run build`.

```tsx
import { Image } from "bloodjet";

export default {
  pages: [{
    path: "/",
    body: <Image src="./show.jpg" alt="Show in Amman"
      widths={[320, 640]} sizes="100vw" priority />,
  }],
};
```

Look for `srcset` in `dist/index.html`. The build generates the local image sizes.

## Local and remote images

Local paths begin with `./`. Set `widths` to the pixel widths to generate and `sizes` to the display width. Remote URLs require both `width` and `height`. Give each image meaningful alternative text.

Use `priority` for the main image above the fold. Use `ImagePreload` to preload a local image.
