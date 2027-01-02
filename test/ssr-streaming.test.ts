import { expect, test } from "bun:test";
import { Fragment, h } from "preact";
import { renderServer } from "../src/render/ssr";

test("SSR renderElement strips event-handler attributes case-insensitively", () => {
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

test("props from data can't make a fragment write HTML or a comment that the browser script acts on", () => {
  const Box = (props: object) => h(Fragment, props);
  for (const json of [
    '{ "tpl": ["<img src=x onerror=alert(1)>"], "children": "text" }',
    '{ "tpl": ["", ""], "exprs": ["<img src=x onerror=alert(1)>"], "children": "text" }',
    '{ "UNSTABLE_comment": "$s", "children": "text" }',
  ]) {
    expect(renderServer(h(Box, JSON.parse(json)))).toBe("text");
    expect(renderServer(h(Fragment, JSON.parse(json)))).toBe("text");
  }
});
