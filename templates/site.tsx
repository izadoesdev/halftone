import type { Site } from "bloodjet";
import Counter from "./counter";

export default {
  style: "style.css",
  meta: {
    title: { default: "Bloodjet Site", template: "%s · Bloodjet Site" },
    description: "Fast Bun pages built with Bloodjet.",
    icons: { icon: { url: "./mark.svg", type: "image/svg+xml" } },
  },
  layout: ({ children }) => <main>{children}</main>,
  pages: [
    {
      path: "/",
      meta: {
        title: { absolute: "Bloodjet Site" },
        description: "Welcome page for this Bloodjet starter site.",
      },
      body: (
        <>
          <h1>Hello from Bloodjet</h1>
          <p>
            Edit <code>site.tsx</code> to get started.
          </p>
          <Counter start={0} />
        </>
      ),
    },
    {
      path: "/404",
      meta: { title: "Page not found" },
      body: (
        <>
          <h1>Page not found</h1>
          <a href="/">Back home</a>
        </>
      ),
    },
  ],
} satisfies Site;
