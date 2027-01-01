import {
  claimDocument,
  fitsLive,
  isFromBefore,
  keepForOneVisitor,
  liveAddress,
  loadAfterRevoke,
  visitorChanged,
} from "../client/visitor";
import { documentMark, visitorInCookie } from "../core/document-mark";
import { compareIds, type LiveProps, showText } from "./realtime-text.client";

/** A stream can die without a word. After this long without a message, it is opened again when the page is shown. */
const QUIET_MS = 30_000;
/** Everybody who was refused comes back at a random time within this. */
const MAX_RETRY_MS = 30_000;
/** The same after a connection that was lost. */
const MAX_RETURN_MS = 5000;

export default function mount(el: HTMLElement, props: LiveProps) {
  const { u, c, w } = props;
  const { onMessage, onResync } = showText(el, props);
  const listeners = new AbortController();
  let source: EventSource;
  let lastId = "";
  let lastSeen: number;
  let ofPage: string | undefined;

  const open = () => {
    source?.close();
    lastSeen = Date.now();
    const start = lastId ? `&since=${lastId}` : w ? `&rewind=${w}` : "";
    ofPage = documentMark();
    const askedFor = ofPage ?? visitorInCookie();
    source = new EventSource(liveAddress(`${u}?channel=${encodeURIComponent(c)}${start}`));
    for (const type of ["message", "ok", "resync", "revoked", "visitor"]) source.addEventListener(type, onEvent);
    // A browser would connect again by itself after a lost connection, but with the same address. When the server refuses, as a
    // full one does, it gives up, and a page that nobody looks at waits.
    source.onerror = () => {
      const isLost = source.readyState < 2;
      source.close();
      // A refusal doesn't say whom the server refused. The page is theirs with it, so whoever signs in then gets a fresh one.
      if (!isLost) claimDocument(askedFor);
      // Somebody signed in before the refusal was here, and it isn't about them.
      const isForAnother = documentMark() !== askedFor;
      const wait = isLost ? MAX_RETURN_MS : isForAnother ? 0 : MAX_RETRY_MS;
      setTimeout(openIfNeeded, Math.random() * wait, isLost || isForAnother);
    };
  };
  const onEvent = ({ type, data, lastEventId: id }: MessageEvent<string>) => {
    lastSeen = Date.now();
    if (type === "visitor" && isFromBefore(ofPage, data)) return open();
    if (type === "visitor" && fitsLive(data)) return;
    if (type === "revoked") loadAfterRevoke();
    if (type === "revoked" || type === "visitor") return stop();
    const isMessage = type === "message";
    // It is for whoever was here. The next connection says whether they still are, and brings what was missed.
    if (isMessage && visitorChanged()) return open();
    if (isMessage && id && lastId && compareIds(id, lastId) <= 0) return;
    lastId = id;
    if (isMessage) onMessage(JSON.parse(data));
    if (type === "resync") setTimeout(onResync, data as unknown as number);
  };
  const stop = () => {
    listeners.abort();
    source.close();
  };
  const openIfNeeded = (evenHidden?: unknown) => {
    if (
      (evenHidden || !document.hidden) &&
      !listeners.signal.aborted &&
      (source.readyState > 1 || Date.now() - lastSeen > QUIET_MS)
    )
      open();
  };

  keepForOneVisitor();
  open();
  addEventListener("online", open, listeners);
  addEventListener("visibilitychange", () => openIfNeeded(), listeners);
  // Back can show this page again as it was left. It is visible then, which opens the stream again.
  addEventListener("pagehide", () => source.close(), listeners);
  return stop;
}
