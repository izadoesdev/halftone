/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import type { Parts } from "../http/delivery";
import type { OptimizedAsset } from "../core/constants";
import { answerInTime } from "../core/http-utils";
import { PageContext } from "../core/page-context";
import { takesParts } from "../core/page-mark";
import { projectState } from "../core/project-state";
import {
  getNonce,
  getRequestScope,
  lastPart,
  personalFailed,
  runInPart,
  sessionReaders,
  TOO_LATE,
} from "../core/request-scope";
import type { Context, PersonalContext } from "../index";
import { hasPictures, localizeHtml } from "./document-assets";
import { createIslandScopes } from "./document-defer";
import type { RenderContext } from "./document";
import { markSentForm, type Refused } from "./field-errors";
import { withoutAgentOnly } from "./finish-page";
import { ForeignHtml, latePart, PlacedParts } from "./foreign-html";
import { deferredTail } from "./head";
import { isControlFlow, renderServer } from "./ssr";
import { isVisitorUnclear } from "../core/visitor";
import {
  errorForView,
  IdScope,
  Islands,
  noAssets,
  propsTag,
  reorderPropsBag,
  type LatePart,
  lateSlotStart,
  unguessable,
} from "../core/internal";

/** A `personal()` part on a page. `fallback` is the HTML that shows until it arrives. */
export type PersonalPlace = { name: string; props: object; fallback?: string };

/** A page without its personal parts. It has nothing of a visitor and no code, so any process can keep and send it. */
export type CutPage = {
  /** The HTML before the first part, between two parts, and after the last. */
  shared: string[];
  parts: PersonalPlace[];
  /** What follows when every part is there. */
  end: string;
  /** The files that the page already names. */
  urls: string[];
  /** The scripts that start its islands. They come after the page if a part can arrive late. */
  entries: string[];
};

/** Cuts a page at the comments that its parts left. Nobody can write such a comment, because `token` is random. */
export function cutPage(page: string, token: string, places: readonly PersonalPlace[]) {
  const [first = "", ...rest] = page.split(`<!--${token}:`);
  const shared = [first];
  const parts: PersonalPlace[] = [];
  for (const piece of rest) {
    const nameEnd = piece.indexOf("-->");
    const id = piece.slice(0, nameEnd);
    if (id.endsWith("/")) parts.at(-1)!.fallback = shared.pop();
    else parts.push({ ...places[Number(id)]! });
    shared.push(piece.slice(nameEnd + 3));
  }
  return { shared, parts };
}

const boxOf = (id: string, html: string) => `${lateSlotStart(id)}${html}</div>`;

/** What there is of the page without a visitor. */
export const withoutParts = ({ shared, parts }: Pick<CutPage, "shared" | "parts">): string =>
  parts.reduce(
    (html, { fallback }, i) => html + (fallback === undefined ? "" : boxOf(`p${i}`, fallback)) + shared[i + 1]!,
    shared[0]!,
  );

/** The page with what the site did not write, to be kept. Nothing may search or change it after this. */
export function restoreCut(cut: CutPage, foreign: ForeignHtml): CutPage {
  const restore = (html: string) => foreign.restore(html);
  const parts = cut.parts.map((part) =>
    part.fallback === undefined ? part : { ...part, fallback: restore(part.fallback) },
  );
  return { ...cut, shared: cut.shared.map(restore), parts };
}

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string");

/** Whether this process can send what a store holds. Another version of the site can have other parts. */
export function isCutPage(value: unknown): value is CutPage {
  const { shared, parts, end, urls, entries } = (value ?? {}) as CutPage;
  return (
    isTexts(shared) &&
    isTexts(urls) &&
    isTexts(entries) &&
    typeof end === "string" &&
    Array.isArray(parts) &&
    parts.length + 1 === shared.length &&
    parts.every(
      (part) => projectState().personalParts.has(part?.name) && !!part.props && typeof part.props === "object",
    )
  );
}

/** In the list of parts that are still to come: those of `<Defer>`. */
const OTHERS = -1;

class PartContext extends PageContext implements PersonalContext {
  readonly signal: AbortSignal;
  readonly #visitor: Context;

  constructor(request: Request, visitor: Context, signal: AbortSignal) {
    super({ request, params: visitor.params, searchParams: visitor.searchParams, result: visitor.result });
    if (visitor.draft !== undefined) this.draft = visitor.draft;
    this.#visitor = visitor;
    this.signal = signal;
  }

  override get cookies(): Bun.CookieMap {
    return this.#visitor.cookies;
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

type FilledPage = { html: string; parts?: Parts };

export type FillOptions = {
  request: Request;
  context: Context;
  /** What the site did not write, if the page still has the stand-ins for it. */
  foreign?: ForeignHtml;
  /** The parts of `<Defer>`, which arrive between those of the visitor. */
  deferred?: Parts;
  /** For the answer to a form with wrong fields: how it went, the parts of `<Defer>`, and the forms around all parts. */
  refused?: Refused;
  placed?: PlacedParts;
  formTokens?: ReadonlySet<string>;
  /** In dev: throws if the HTML of a part has what nobody may see. */
  check?: (page: { html: string }) => void;
};

/** A part can't renew the session it reads, because the cookie has to go out before it. */
function renewSessions(gone: AbortSignal): Promise<void> | undefined {
  const scope = getRequestScope();
  const cookies = sessionReaders.size && scope?.cookies;
  if (!cookies || isVisitorUnclear(scope)) return undefined;
  const readers = [...sessionReaders.values()].filter(({ keyOf }) => keyOf(cookies));
  if (!readers.length) return undefined;
  const left = new AbortController();
  const renewed = Promise.all(readers.map(({ renew }) => renew(cookies, left.signal)));
  // Without its store the page still goes out, and a part that needs the session waits or fails on its own.
  return answerInTime(renewed, "The session store", ", so no session was renewed").then(
    () => {},
    (error) => {
      left.abort();
      personalFailed(error, gone);
    },
  );
}

/** Runs the parts of a page for one visitor and puts them in. */
export function fillPage(ctx: RenderContext, cut: CutPage, options: FillOptions): FilledPage | Promise<FilledPage> {
  const renewed = cut.parts.length ? renewSessions(options.request.signal) : undefined;
  return renewed ? renewed.then(() => putParts(ctx, cut, options)) : putParts(ctx, cut, options);
}

function putParts(ctx: RenderContext, cut: CutPage, options: FillOptions): FilledPage | Promise<FilledPage> {
  const { request, context, deferred, refused, placed } = options;
  const gone = new AbortController();
  if (request.signal.aborted) gone.abort();
  else request.signal.addEventListener("abort", () => gone.abort(), { once: true });
  const { signal } = gone;

  const nonce = getNonce();
  const scope = getRequestScope();
  const foreign = new ForeignHtml(options.foreign ?? ctx.config.publicAssetPrefix);
  const token = deferred?.mark ?? unguessable();
  const hasTail =
    deferred !== undefined || placed !== undefined || cut.parts.some(({ fallback }) => fallback !== undefined);
  const mark = hasTail && takesParts(request) ? token : undefined;
  const sentUrls = new Set(cut.urls);
  const scopes = createIslandScopes(ctx, [], { violation: null });
  const partContext = new PartContext(request, context, signal);
  const refs = new Map<string, OptimizedAsset>();
  const localize = (html: string, tags: string[]) =>
    hasPictures(html, ctx.config) ? localizeHtml(ctx, html, tags, refs) : html;

  const runPart = ({ name, props }: PersonalPlace, i: number): LatePart | Promise<LatePart> => {
    const { load, error } = projectState().personalParts.get(name)!;
    const bagId = `P${i}_${token}`;
    const render = (body: ComponentChildren): LatePart | Promise<LatePart> => {
      if (isControlFlow(body)) throw body;
      const { register, propsBag, takeAssets } = scopes.createScope(
        `P${i}`,
        { bagId, propsBag: [] },
        [],
        sentUrls,
        new Set(),
      );
      const rendered = renderServer(
        <Islands.Provider value={register}>
          <IdScope prefix={`PS${i}`}>{body}</IdScope>
        </Islands.Provider>,
        undefined,
        false,
        foreign,
      );
      const finish = (own: string) => {
        const html = withoutAgentOnly(own) + propsTag(bagId, propsBag);
        options.check?.({ html: foreign.restore(html) });
        return { html, assets: () => takeAssets(nonce) };
      };
      return typeof rendered === "string"
        ? finish(rendered)
        : rendered.then((html) => finish(reorderPropsBag(html, bagId, propsBag)));
    };
    const fail = (thrown: unknown): LatePart | Promise<LatePart> => {
      const cause = isControlFlow(thrown)
        ? new Error(`The personal part "${name}" can't redirect or answer with a status. ${TOO_LATE}`)
        : thrown;
      personalFailed(cause, signal);
      try {
        return render(typeof error === "function" ? error(errorForView(cause)) : error);
      } catch (failedToo) {
        return giveUp(failedToo);
      }
    };
    const giveUp = (cause: unknown): LatePart => {
      personalFailed(cause, signal);
      return { html: "", assets: noAssets };
    };
    try {
      const body = load(props as never, partContext);
      const part = body instanceof Promise ? body.then(render) : render(body);
      return "then" in part ? part.catch(fail).catch(giveUp) : part;
    } catch (cause) {
      const instead = fail(cause);
      return "then" in instead ? instead.catch(giveUp) : instead;
    }
  };
  const runs = runInPart(() => cut.parts.map(runPart));

  const placeOf = (i: number) => `p${i}_${token}`;
  const sent = { nonceAttr: nonce ? ` nonce="${nonce}"` : "", hasStrictDynamic: scope?.hasStrictDynamic, mark };
  const send = async (id: string, { html, assets, leadsTo }: LatePart) => {
    const preloads: string[] = [];
    const part = foreign.restore(await localize(html, preloads));
    return latePart(id, part, { ...sent, leadsTo, tags: assets() + preloads.join("") });
  };
  const tail = hasTail ? deferredTail(cut.entries, nonce, mark) : cut.end;
  const cancel = () => {
    gone.abort();
    deferred?.cancel?.();
  };

  /** The form that was sent can be in a part or around them, so its fields are marked before any of them goes out. */
  const answerForm = async (form: Refused): Promise<FilledPage> => {
    const inPage = placed ?? new PlacedParts();
    let whole = cut.shared[0]!;
    for (const [i, part] of (await Promise.all(runs)).entries()) {
      const { fallback } = cut.parts[i]!;
      if (fallback === undefined) whole += part.assets() + (await localize(part.html, []));
      else whole += boxOf(placeOf(i), inPage.put(placeOf(i), part, fallback));
      whole += cut.shared[i + 1]!;
    }
    const tokens = new Set([...(options.formTokens ?? []), ...(scope?.formTokens ?? [])]);
    const { page, parts } = inPage.takeOut(markSentForm(whole, form, tokens));
    const html = foreign.restore(page + tail);
    if (!hasTail) return { html };
    async function* sendAll() {
      for (const [id, part] of parts) yield await send(id, part);
      yield mark ? lastPart(scope) : cut.end;
    }
    return { html, parts: Object.assign(sendAll(), { mark, cancel }) };
  };
  if (refused) return answerForm(refused);

  /** What the page waits for, and the HTML before each of them and after the last. */
  const waited: (LatePart | Promise<LatePart>)[] = [];
  const pieces = [cut.shared[0]!];
  const late = new Map<number, Promise<LatePart>>();
  for (const [i, { fallback }] of cut.parts.entries()) {
    const after = cut.shared[i + 1]!;
    if (fallback === undefined) {
      waited.push(runs[i]!);
      pieces.push(after);
    } else {
      late.set(i, Promise.resolve(runs[i]!));
      pieces.push(pieces.pop()! + boxOf(placeOf(i), fallback) + after);
    }
  }
  pieces.push(pieces.pop()! + tail);

  if (!hasTail && !waited.some((run) => "then" in run || hasPictures(run.html, ctx.config))) {
    let html = pieces[0]!;
    for (const [i, run] of (waited as LatePart[]).entries()) html += run.assets() + run.html + pieces[i + 1]!;
    return { html: foreign.restore(html) };
  }

  const aborted = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });

  async function* stream(): AsyncGenerator<string> {
    for (const [i, run] of waited.entries()) {
      const part = await Promise.race([aborted, run]);
      if (!part || signal.aborted) return;
      const html = await localize(part.html, []);
      yield foreign.restore(part.assets() + html + pieces[i + 1]!);
    }
    if (!hasTail) return;

    type Arrived = { from: number; part?: string; isDone: boolean };
    const waiting = new Map<number, Promise<Arrived>>();
    for (const [from, run] of late) {
      const arrive = async (): Promise<Arrived> => ({ from, part: await send(placeOf(from), await run), isDone: true });
      waiting.set(from, arrive());
    }
    const others = deferred?.[Symbol.asyncIterator]();
    const nextOther = () =>
      others!.next().then(
        ({ value, done }) => ({ from: OTHERS, part: value, isDone: Boolean(done) }),
        () => ({ from: OTHERS, isDone: true }),
      );
    if (others) waiting.set(OTHERS, nextOther());
    while (waiting.size) {
      const arrived = await Promise.race([aborted, ...waiting.values()]);
      if (!arrived || signal.aborted) return;
      if (arrived.isDone) waiting.delete(arrived.from);
      else waiting.set(OTHERS, nextOther());
      if (arrived.part) yield arrived.part;
    }
    yield mark ? lastPart(scope) : cut.end;
  }

  return {
    html: foreign.restore(pieces[0]!),
    parts: Object.assign(stream(), { mark, cancel }),
  };
}
