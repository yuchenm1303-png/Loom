import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { PinwheelCompanion } from "../components/pinwheel/PinwheelCompanion";

/* The pinwheel companion on the phone: on the new-task pill of the lists, on the message box of a conversation, on the
   branch rail of a build. There is no room beside the text here, so what she stands over ends above her (mobile.css) and
   she is only there while it is read to its end: whoever scrolls back has the whole page. */

const KEY = "loom.mobile.companion";
const listeners = new Set<() => void>();
let shown: boolean | undefined;
function read(): boolean {
  if (shown === undefined) { try { shown = window.localStorage.getItem(KEY) !== "off"; } catch { shown = true; } }
  return shown;
}
export function showCompanion(on: boolean): void {
  shown = on;
  try { window.localStorage.setItem(KEY, on ? "on" : "off"); } catch {}
  listeners.forEach((listener) => listener());
}
export function useCompanionShown(): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, read);
}

/** Closer than this to its end, a page counts as read to it. */
const NEAR = 24;
/** How long a conversation may take to follow what it grew by. */
const FOLLOW_MS = 600;

/** Tells whether `scroller` stands at its end. A page that `follows` is given time to catch up with what is written into
 *  it; a finger that pulls it back is answered at once. */
export function watchEnd(scroller: HTMLElement, follows: boolean, onEnd: (atEnd: boolean) => void): () => void {
  let atEnd: boolean | undefined;
  let last = scroller.scrollTop;
  let timer = 0;
  const near = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= NEAR;
  const settle = () => {
    window.clearTimeout(timer);
    timer = 0;
    const next = near();
    if (next !== atEnd) onEnd(atEnd = next);
  };
  const look = () => {
    const back = scroller.scrollTop < last - 1;
    last = scroller.scrollTop;
    if (!follows || back || near()) settle();
    else if (atEnd !== false && !timer) timer = window.setTimeout(settle, FOLLOW_MS);
  };
  const sizes = new ResizeObserver(look);
  const watch = () => { for (const child of scroller.children) sizes.observe(child); };
  const children = new MutationObserver(() => { watch(); look(); });
  scroller.addEventListener("scroll", look, { passive: true });
  sizes.observe(scroller);
  watch();
  children.observe(scroller, { childList: true });
  look();
  return () => { window.clearTimeout(timer); scroller.removeEventListener("scroll", look); sizes.disconnect(); children.disconnect(); };
}

/** `over`: the scroller she stands over, looked up again whenever `page` changes; without one there is nothing to cover.
 *  `holds`: she is one figure, and only one place at a time has her. */
export function PhoneCompanion({ over, page, follows = false, holds = true, away = false }: { over: string; page: string; follows?: boolean; holds?: boolean; away?: boolean }) {
  const companion = useCompanionShown();
  const [atEnd, setAtEnd] = useState(true);
  useLayoutEffect(() => {
    const scroller = companion ? document.querySelector<HTMLElement>(over) : null;
    if (!scroller) { setAtEnd(true); return; }
    return watchEnd(scroller, follows, setAtEnd);
  }, [companion, over, page, follows]);
  return companion ? <PinwheelCompanion place="phone" holds={holds} away={away || !atEnd} /> : null;
}

/** On the branch rail, unless a card that waits for an answer lies on it. */
export function DockCompanion({ dock, ...place }: { dock: HTMLElement | null } & Parameters<typeof PhoneCompanion>[0]) {
  const [taken, setTaken] = useState(false);
  useLayoutEffect(() => {
    if (!dock) return;
    const look = () => setTaken(Boolean(dock.querySelector(":scope > :is(.is-wait, .m-alert)")));
    const cards = new MutationObserver(look);
    cards.observe(dock, { childList: true });
    look();
    return () => cards.disconnect();
  }, [dock]);
  return <PhoneCompanion {...place} away={place.away || taken} />;
}
