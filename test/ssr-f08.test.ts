import { expect, test } from "bun:test";
import { h } from "preact";
import { renderServer } from "../src/render/ssr";

test("F-08: SSR renderElement strips event-handler attributes case-insensitively", () => {
  const html = renderServer(
    h("img", {
      src: "x",
      alt: "safe",
      onerror: "alert(0)",
      ONERROR: "alert(1)",
      OnLoad: "alert(2)",
      oNcLiCk: "alert(3)",
      onMouseOver: "alert(4)",
    } as never),
  );
  expect(html).toBe('<img src="x" alt="safe"/>');
});
