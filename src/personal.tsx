/** @jsxImportSource preact */
import type { ComponentChildren, VNode } from "preact";
import type { Parts } from "./delivery";
import type { Context } from "./index";
import { IdScope, Islands, propsTag, reorderPropsBag, type IslandRegister, type PersonalSlot } from "./internal";

export type PersonalRenderer = (
  request: Request,
  context: Context,
) => { html: string; parts?: Parts } | Promise<{ html: string; parts?: Parts }>;

export interface PersonalShellOptions {
  shellHtml: string;
  personalSlots: PersonalSlot[];
  deferredTailHtml: string;
  createScope: (scope: string) => { register: IslandRegister; propsBag: string[] };
  renderNode: (vnode: VNode, context?: object) => string | Promise<string>;
  localize: (snippet: string, extraTags: string[]) => Promise<string>;
}

function createReadOnlyCookies(cookies: Bun.CookieMap): Bun.CookieMap {
  return new Proxy(cookies, {
    get(target, prop) {
      if (prop === "set" || prop === "delete") {
        return () => {
          throw new Error(
            "Personal cannot modify cookies while streaming; set cookies in middleware, action, or an API route",
          );
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function splitShellByPosition(
  preTail: string,
  inOrderSlots: PersonalSlot[],
): { orderedSlots: PersonalSlot[]; segments: string[] } {
  // Match in-order slots by actual HTML byte offset so async components that register late never drop output.
  const positioned = inOrderSlots
    .map((slot) => {
      const marker = `<!--${slot.marker}-->`;
      return { slot, marker, pos: preTail.indexOf(marker) };
    })
    .filter((entry) => entry.pos !== -1)
    .sort((a, b) => a.pos - b.pos);

  const orderedSlots: PersonalSlot[] = [];
  const segments: string[] = [];
  let cursor = 0;
  for (const { slot, marker, pos } of positioned) {
    segments.push(preTail.slice(cursor, pos));
    cursor = pos + marker.length;
    orderedSlots.push(slot);
  }
  segments.push(preTail.slice(cursor));
  return { orderedSlots, segments };
}

/** Build a per-visitor renderer around a cached public HTML shell with in-order and out-of-order Personal slots. */
export function makePersonalRenderer(options: PersonalShellOptions): PersonalRenderer {
  const { shellHtml, personalSlots, deferredTailHtml, createScope, renderNode, localize } = options;
  const inOrderRaw = personalSlots.filter((slot) => !slot.hasFallback);
  const outOfOrderSlots = personalSlots.filter((slot) => slot.hasFallback);

  const bodyEnd = shellHtml.lastIndexOf("</body>");
  const preTail = outOfOrderSlots.length > 0 ? shellHtml.slice(0, bodyEnd) : shellHtml;
  const endTag = outOfOrderSlots.length > 0 ? shellHtml.slice(bodyEnd) : "";
  const { orderedSlots, segments } = splitShellByPosition(preTail, inOrderRaw);
  const tailScript = outOfOrderSlots.length > 0 ? deferredTailHtml : "";

  return (request: Request, visitorCtx: Context) => {
    const abortController = new AbortController();
    if (request.signal.aborted) {
      abortController.abort();
    } else {
      request.signal.addEventListener("abort", () => abortController.abort(), { once: true });
    }

    const safeContext: Context = {
      params: visitorCtx.params,
      locals: visitorCtx.locals,
      result: visitorCtx.result,
      log: visitorCtx.log,
      get cookies() {
        return createReadOnlyCookies(visitorCtx.cookies);
      },
    };

    const runSlot = (slot: PersonalSlot): string | Promise<string> => {
      const bagId = `P${slot.id}`;
      const idPrefix = `PS${slot.id}`;
      const renderTree = (body: ComponentChildren): string | Promise<string> => {
        const { register, propsBag } = createScope(bagId);
        const rendered = renderNode(
          <Islands.Provider value={register}>
            <IdScope prefix={idPrefix}>{body}</IdScope>
          </Islands.Provider>,
          slot.context,
        );
        if (typeof rendered === "string") return rendered + propsTag(bagId, propsBag);
        return rendered.then((html) => reorderPropsBag(html, bagId, propsBag) + propsTag(bagId, propsBag));
      };

      const handleFailure = (cause: unknown): string | Promise<string> => {
        console.error(cause);
        try {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          const fallback = typeof slot.error === "function" ? slot.error(error) : (slot.error ?? null);
          return renderTree(fallback);
        } catch (fallbackError) {
          console.error(fallbackError);
          return "";
        }
      };

      try {
        const result = slot.load(request, safeContext, abortController.signal);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          return (result as Promise<ComponentChildren>).then(renderTree).catch(handleFailure);
        }
        const rendered = renderTree(result);
        return typeof rendered === "string" ? rendered : rendered.catch(handleFailure);
      } catch (cause) {
        return handleFailure(cause);
      }
    };

    // Start all personal slots concurrently for this visitor.
    const inOrderRuns = orderedSlots.map(runSlot);
    const outOfOrderRuns = outOfOrderSlots.map((slot) => ({ id: slot.id, result: runSlot(slot) }));

    // Fast path: all slots are in-order and resolved synchronously -> no ReadableStream, 0 B browser JS.
    if (outOfOrderRuns.length === 0 && inOrderRuns.every((run) => typeof run === "string")) {
      let html = segments[0];
      for (let i = 0; i < inOrderRuns.length; i++) {
        html += (inOrderRuns[i] as string) + segments[i + 1];
      }
      if (!html.includes("./")) return { html };
      return localize(html, []).then((localized) => ({ html: localized }));
    }

    const aborted = new Promise<null>((resolve) => {
      if (abortController.signal.aborted) {
        resolve(null);
      } else {
        abortController.signal.addEventListener("abort", () => resolve(null), { once: true });
      }
    });

    async function* streamParts(): AsyncGenerator<string> {
      for (let i = 0; i < inOrderRuns.length; i++) {
        if (abortController.signal.aborted) return;
        const run = inOrderRuns[i];
        const raw = typeof run === "string" ? run : await Promise.race([aborted, run]);
        if (raw === null) return;
        const partHtml = raw.includes("./") ? await localize(raw, []) : raw;
        yield partHtml + segments[i + 1];
      }

      if (outOfOrderRuns.length > 0 && !abortController.signal.aborted) {
        if (inOrderRuns.length > 0) yield tailScript;
        const waiting = new Map<number, Promise<[number, string]>>();
        for (const { id, result } of outOfOrderRuns) {
          waiting.set(
            id,
            Promise.resolve(result).then((html) => [id, html]),
          );
        }
        while (waiting.size > 0 && !abortController.signal.aborted) {
          const next = await Promise.race([aborted, ...waiting.values()]);
          if (!next) return;
          const [id, raw] = next;
          waiting.delete(id);
          if (!raw.includes("./")) {
            yield `<template data-defer="p${id}">${raw}</template><script>$defer("p${id}")</script>`;
          } else {
            const preloads: string[] = [];
            const localized = await localize(raw, preloads);
            yield `${preloads.join("")}<template data-defer="p${id}">${localized}</template>` +
              `<script>$defer("p${id}")</script>`;
          }
        }
        if (!abortController.signal.aborted) yield endTag;
      }
    }

    const firstChunk = inOrderRuns.length === 0 && outOfOrderRuns.length > 0 ? segments[0] + tailScript : segments[0];
    return { html: firstChunk, parts: Object.assign(streamParts(), { cancel: () => abortController.abort() }) };
  };
}
