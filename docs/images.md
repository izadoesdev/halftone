# Images

Plain `<img>` tags optimize local images using Bun's built-in `Bun.Image` with no extra packages required.

```tsx
import type { Site } from "bloodjet";
import show from "./show.jpg";

export default {
  pages: [{
    path: "/",
    meta: { title: "Shows" },
    body: <img src={show} alt="Show in Amman" fetchpriority="high" />,
  }],
} satisfies Site;
```

| Usage | Behavior |
| --- | --- |
| `import photo from "./photo.png"` | Gives the public address of the picture, for `<img>`, `<Image>`, a prop, a style, a feed or metadata. `<img src="./photo.png">` is an error that shows the import to write. The file can also be in another package of your workspace, such as `ui/logo.png`. |
| `<img src={photo}>` | Emits responsive WebP `srcset`, `sizes`, EXIF-oriented `width`/`height` (including SVG `viewBox`), and preloads `fetchpriority="high"` automatically. |
| Video, sound and fonts | An import gives their public address too: `<video src={intro} />`. A PDF or an archive goes in `public/`, where its address stays the same. |
| What is public | Every picture, video, sound or font that a page names, or that server code of a site with pages rendered per request imports, as in Vite and Next.js. Its address asks no middleware. In code for the server, an import with a `type` publishes nothing and gives what it gives in Bun: `with { type: "file" }` the path on disk, `"bytes"` and `"text"` what is in the file, such as a font for `og`. In code for the browser, `"text"`, `"bytes"` and `"dataurl"` put what is in the file into the public script, where every visitor can read it, like `?raw` in Vite. The same goes for data that Bun reads without a `type`, such as JSON, YAML, TOML and `.txt`. The build leaves out what no browser code uses; `bloodjet dev` doesn't. An `import()` whose options the build can't read, because they are in a variable, counts as `"file"`. A browser bundle publishes no other file of your site as it is: if code for the browser imports a `.pem`, `.csv`, `.wasm` or `.glb`, or anything with `type: "file"`, the build stops and names both files, also when the browser only uses something else of that module. Put the file in `public/` if everybody may read it, or move what the browser needs to a file without that import. An installed package may bring files of its own. A `page.mdx` can't import with a `type`, and one source file can't import the same file both with and without one. If a file has both `import("./x.png")` and `import.meta.resolve("./x.png")`, take `require.resolve` for the path. |
| `public/` images (`src="/..."`) | Auto-fills missing raster `width` and `height` at build time. `<Image src="/..." />` resolves assets in `public/`. |
| `<Image>` component | Adds opt-in AVIF `<picture>`, `placeholder="blur"`, `layout` (`"constrained" \| "full-width" \| "fixed"`), `priority`, `widths`, and remote `/_bloodjet/image` (`Site.images.remoteOrigins: ["https://cdn.example.com"]`, exact origins, 3xx refused) or `Site.images.loader` (remote URLs require `width` and `height`). |
| Images from `remoteOrigins` | WebP, JPEG, PNG or GIF. An AVIF is refused with `415`: only its compressed data says how large it is, so its size can't be checked before it is decoded. For a server that has only AVIF use a plain `<img>`, which loads the file from there. The build and `bloodjet check` name each `<Image>` whose address ends in `.avif`, and the server says once for each host when an AVIF was refused. With `images: { formats: ["avif"] }` one address gives AVIF or WebP, whichever the browser takes. A CDN that ignores `Vary` would give AVIF to all of them, so leave it out behind one. |
| `layout` | `"constrained"` shrinks with its parent, `"full-width"` always fills it, `"fixed"` keeps its width. The height follows. Any style of yours wins over these, also one in a cascade layer. |
| Images in `dangerouslySetInnerHTML` | Stay as they are: Bloodjet doesn't edit this HTML ([why](security.md#html-from-somebody-else)). Images in Markdown are optimized like your own. |
| `quality` | 1 to 100, for local images too. Without it WebP and AVIF each use their own default. |
| `widths` and `quality` of remote images | Rounded up to the next one that `/_bloodjet/image` takes, or down to its largest, so that nobody can make your server encode every size there is. It takes the widths 320, 480, 640, 750, 828, 1080, 1200, 1920, 2048 and 3840 and the qualities 50, 75 and 85, unless you set `Site.images.widths` and `Site.images.qualities`. With `Site.images.secret` addresses are signed and nothing is rounded. A `loader` gets what you ask for. A width or quality that no picture can have is left out with a warning, since it can come from data. |
| What a `loader` returns | An address that starts with `/`, `http://` or `https://`. For anything else the image is shown without its picture, with a warning. |
| `placeholder="blur"` | Shown behind the image until it has loaded. An image that is see-through anywhere gets none, because it would stay visible. |
| `<Image>` added by an island in the browser | A plain image, without widths, layout, quality or placeholder. The browser asks for the address it gets, whatever `remoteOrigins` says: if visitors or other writers give you addresses, check them in your own code there. |
| Optional `sharp` | Bun 1.5 encodes WebP/JPEG/PNG everywhere. Install `sharp` only for AVIF encoding on Linux or pre-M3 macOS. What `--target docker`, `binary` and `vercel` write has no `sharp` in it: your own pictures still have AVIF, because the build makes it, but those from `remoteOrigins` are WebP there. With `bloodjet start` both can be AVIF. |
| `<ImagePreload>` / `alt` | `<ImagePreload>` preloads a local image in `<head>`. `alt` is required (`alt=""` if decorative). |
