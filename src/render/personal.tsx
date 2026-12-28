/** @jsxImportSource preact */
import type { ComponentChildren, VNode } from "preact";
import type { Parts } from "../http/delivery";
import { PageContext } from "../core/page-context";
import type { Context } from "../index";
import {
  IdScope,
  Islands,
  noAssets,
  propsTag,
  reorderPropsBag,
  type IslandRegister,
  type LatePart,
  type PersonalSlot,
} from "../core/internal";

class PersonalPageContext extends PageContext {
  #visitor: Context;
  #cookies?: Bun.CookieMap;

  constructor(request: Request, visitor: Context) {
    super({ request, params: visitor.params, searchParams: visitor.searchParams, result: visitor.result });
    if (visitor.draft !== undefined) this.draft = visitor.draft;
    this.#visitor = visitor;
  }

  override get cookies(): Bun.CookieMap {
    return (this.#cookies ??= createReadOnlyCookies(this.#visitor.cookies));
  }

  override get locals(): Record<string, unknown> {
    return this.#visitor.locals;
  }

  override get log() {
    return this.#visitor.log;
  }

  override get client() {
    return this.#visitor.client!;
  }
}

export type PersonalRenderer = (
  request: Request,
  context: Context,
) => { html: string; parts?: Parts } | Promise<{ html: string; parts?: Parts }>;

export interface PersonalScope {
  register: IslandRegister;
  propsBag: string[];
  takeAssets: (nonce?: string) => string;
}

export interface PersonalShellOptions {
  headBefore: string;
  headTagsHtml: string;
  shellAfterTags: string;
  personalSlots: PersonalSlot[];
  deferredTail: (nonce?: string) => string;
  createScope: (scope: string, seenUrls: Set<string>) => PersonalScope;
  shellUrls: readonly string[];
  renderNode: (vnode: VNode, context?: object) => string | Promise<string>;
  localize: (snippet: string, extraTags: string[]) => Promise<string>;
  stampFrameworkTags: (tagsHtml: string, nonce?: string) => string;
  extraParts?: Parts;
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

function splicePlaceholder(html: string, deferId: string, content: string): string {
  const open = `<div data-defer="${deferId}" style="display:contents">`;
  const start = html.indexOf(open);
  if (start === -1) return html;
  let depth = 1;
  let pos = start + open.length;
  while (depth > 0 && pos < html.length) {
    const nextOpen = html.indexOf("<div", pos);
    const nextClose = html.indexOf("</div>", pos);
    if (nextClose === -1) return html;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      pos = nextOpen + 4;
    } else {
      depth--;
      if (depth === 0) {
        return html.slice(0, start) + `<div style="display:contents">${content}</div>` + html.slice(nextClose + 6);
      }
      pos = nextClose + 6;
    }
  }
  return html;
}

/** Build a per-visitor renderer around a cached public shell for in-order/out-of-order Personal and Defer slots. */
export function makePersonalRenderer(options: PersonalShellOptions): PersonalRenderer {
  const {
    headBefore,
    headTagsHtml,
    shellAfterTags,
    personalSlots,
    deferredTail,
    createScope,
    shellUrls,
    renderNode,
    localize,
    stampFrameworkTags,
  } = options;
  const extraParts = options.extraParts;
  const inOrderRaw = personalSlots.filter((slot) => !slot.hasFallback);
  const outOfOrderSlots = personalSlots.filter((slot) => slot.hasFallback);
  const hasTail = outOfOrderSlots.length > 0 || Boolean(extraParts);

  const bodyEnd = shellAfterTags.lastIndexOf("</body>");
  const preTail = hasTail ? shellAfterTags.slice(0, bodyEnd) : shellAfterTags;
  const endTag = hasTail ? shellAfterTags.slice(bodyEnd) : "";
  const { orderedSlots, segments } = splitShellByPosition(preTail, inOrderRaw);

  return (request: Request, visitorCtx: Context) => {
    const abortController = new AbortController();
    if (request.signal.aborted) {
      abortController.abort();
    } else {
      request.signal.addEventListener("abort", () => abortController.abort(), { once: true });
    }
    const rawNonce = visitorCtx.locals?.nonce;
    const visitorNonce = typeof rawNonce === "string" ? rawNonce : undefined;
    const na = visitorNonce ? ` nonce="${visitorNonce}"` : "";
    const isSoftNav = request.headers.get("x-bloodjet-nav") === "1";
    const visitorSeen = new Set<string>(shellUrls);

    const safeContext: Context = new PersonalPageContext(request, visitorCtx);

    const runSlot = (slot: PersonalSlot): LatePart | Promise<LatePart> => {
      const bagId = `P${slot.id}`;
      const idPrefix = `PS${slot.id}`;
      const renderTree = (body: ComponentChildren): LatePart | Promise<LatePart> => {
        const scope = createScope(bagId, visitorSeen);
        const rendered = renderNode(
          <Islands.Provider value={scope.register}>
            <IdScope prefix={idPrefix}>{body}</IdScope>
          </Islands.Provider>,
          slot.context,
        );
        if (typeof rendered === "string") {
          return { html: rendered + propsTag(bagId, scope.propsBag), assets: () => scope.takeAssets(visitorNonce) };
        }
        return rendered.then((html) => ({
          html: reorderPropsBag(html, bagId, scope.propsBag) + propsTag(bagId, scope.propsBag),
          assets: () => scope.takeAssets(visitorNonce),
        }));
      };

      const handleFailure = (cause: unknown): LatePart | Promise<LatePart> => {
        console.error(cause);
        try {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          const fallback = typeof slot.error === "function" ? slot.error(error) : (slot.error ?? null);
          return renderTree(fallback);
        } catch (fallbackError) {
          console.error(fallbackError);
          return { html: "", assets: noAssets };
        }
      };

      try {
        const result = slot.load(request, safeContext, abortController.signal);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          return (result as Promise<ComponentChildren>).then(renderTree).catch(handleFailure);
        }
        const rendered = renderTree(result);
        return "then" in rendered ? rendered.catch(handleFailure) : rendered;
      } catch (cause) {
        return handleFailure(cause);
      }
    };

    // Start all personal slots concurrently for this visitor.
    const inOrderRuns = orderedSlots.map(runSlot);
    const outOfOrderRuns = outOfOrderSlots.map((slot) => ({ id: slot.id, result: runSlot(slot) }));

    const headPrefix = headBefore + stampFrameworkTags(headTagsHtml, visitorNonce);
    const tailScript = hasTail ? deferredTail(visitorNonce) : "";

    // Soft-navigation path: resolve all Personal slots inline so navigation.client.ts never sees $defer scripts.
    if (isSoftNav && !extraParts) {
      return (async () => {
        const resolvedIn = await Promise.all(inOrderRuns);
        const resolvedOut = await Promise.all(
          outOfOrderRuns.map(async ({ id, result }) => ({ id, res: await result })),
        );
        let html = headPrefix + segments[0];
        let lateAssets = "";
        for (let i = 0; i < resolvedIn.length; i++) {
          lateAssets += resolvedIn[i].assets();
          html += resolvedIn[i].html + segments[i + 1];
        }
        for (const { id, res } of resolvedOut) {
          lateAssets += res.assets();
          html = splicePlaceholder(html, `p${id}`, res.html);
        }
        const shellEntries = tailScript.replace(/<script\b[^>]*>function \$defer[\s\S]*?<\/script>/, "");
        html += shellEntries + lateAssets + endTag;
        if (html.includes("./")) html = await localize(html, []);
        return { html };
      })();
    }

    // Fast path: all slots are in-order, synchronous, and no Defer parts -> no ReadableStream, 0 B extra JS.
    if (!hasTail && inOrderRuns.every((run) => !("then" in run))) {
      let html = headPrefix + segments[0];
      for (let i = 0; i < inOrderRuns.length; i++) {
        const res = inOrderRuns[i] as LatePart;
        html += res.assets() + res.html + segments[i + 1];
      }
      if (!html.includes("./")) return { html };
      return localize(html, []).then((localized) => ({ html: localized }));
    }

    const headSegment = headPrefix + segments[0];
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
        const res = !("then" in run) ? run : await Promise.race([aborted, run]);
        if (res === null) return;
        const partHtml = res.html.includes("./") ? await localize(res.html, []) : res.html;
        yield res.assets() + partHtml + segments[i + 1];
      }

      if (hasTail && !abortController.signal.aborted) {
        if (inOrderRuns.length > 0 && tailScript) yield tailScript;

        type StreamEvent =
          { kind: "personal"; id: number; res: LatePart } | { kind: "defer"; done: boolean; value?: string };

        const waiting = new Map<string, Promise<StreamEvent>>();
        for (const { id, result } of outOfOrderRuns) {
          waiting.set(
            `p${id}`,
            Promise.resolve(result).then((res) => ({ kind: "personal" as const, id, res })),
          );
        }
        const deferIter = extraParts?.[Symbol.asyncIterator]();
        const pollDefer = () => {
          if (!deferIter) return;
          waiting.set(
            "defer",
            deferIter.next().then(
              (r) => ({ kind: "defer" as const, done: !!r.done, value: r.value }),
              () => ({ kind: "defer" as const, done: true }),
            ),
          );
        };
        pollDefer();

        while (waiting.size > 0 && !abortController.signal.aborted) {
          const next = await Promise.race([aborted, ...waiting.values()]);
          if (!next) return;
          if (next.kind === "defer") {
            waiting.delete("defer");
            if (!next.done) {
              if (next.value) yield next.value;
              pollDefer();
            }
            continue;
          }
          const { id, res } = next;
          waiting.delete(`p${id}`);
          if (!res.html.includes("./")) {
            yield `${res.assets()}<template data-defer="p${id}">${res.html}</template>` +
              `<script${na}>$defer("p${id}")</script>`;
          } else {
            const preloads: string[] = [];
            const localized = await localize(res.html, preloads);
            yield `${res.assets()}${preloads.join("")}<template data-defer="p${id}">${localized}</template>` +
              `<script${na}>$defer("p${id}")</script>`;
          }
        }
        if (!abortController.signal.aborted) yield endTag;
      }
    }

    const firstChunk = inOrderRuns.length === 0 && hasTail ? headSegment + tailScript : headSegment;
    return {
      html: firstChunk,
      parts: Object.assign(streamParts(), {
        cancel: () => {
          abortController.abort();
          extraParts?.cancel?.();
        },
      }),
    };
  };
}
