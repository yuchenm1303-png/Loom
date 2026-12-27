import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { PinwheelCompanion } from "../components/pinwheel/PinwheelCompanion";

/* The pinwheel companion on the phone: on the new-task pill of the lists or on the tab bar, on the message box of a
   conversation, on the branch rail of a build. She stays there while the page moves behind her, and is never hidden. There is no room beside the text here, so what
   she stands over ends above her (mobile.css): whatever she hides can be scrolled clear of her. */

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

/** How far above `stand`'s own column the edge is that she stands on, in px (negative: below its top). */
function edgeOver(stand: HTMLElement, dock: HTMLElement): number {
  if (!dock.childElementCount) return RAIL_PX + stand.offsetTop; // the rail is on its way
  const foot = dock.getBoundingClientRect().bottom;
  let up = 0;
  for (const child of dock.children) {
    // A card that waits for an answer lies on the rail: she stands on the card. The rail steps aside for the keyboard.
    const surface = child.matches(".m-branches") ? child.querySelector(":scope > .m-branch-track") : child;
    if (surface && getComputedStyle(surface).position !== "absolute") up = Math.max(up, foot - surface.getBoundingClientRect().top);
  }
  return up ? up + stand.offsetTop : -GAP_PX;
}
/** The gap of the composer's column (mobile.css), which its first surface lies below. */
const GAP_PX = 4;
/** The rail and what lies between it and the composer. */
const RAIL_PX = 54;

/** She always shows, on the top edge of whatever is lowest on the page, and glides there when that changes: the message box
 *  and all that comes to lie on it by layout alone, the rail and the cards of a build (`dock`) by what is measured here.
 *  `holds`: she is one figure, and only one place at a time has her. `low`: on the lists, no pill lies on the tab bar. */
export function PhoneCompanion({ holds = true, dock = null, low = false }: { holds?: boolean; dock?: HTMLElement | null; low?: boolean }) {
  const shown = useCompanionShown();
  const stand = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = stand.current;
    if (!element || !dock) return;
    let at: number | undefined;
    let frame = 0;
    const follow = () => {
      const next = Math.round(-edgeOver(element, dock) * 10) / 10;
      if (next === at) return;
      element.style.translate = `0 ${next}px`;
      // Where she is seen first is where she stands; only from there does she glide.
      if (at === undefined) frame = requestAnimationFrame(() => { element.dataset.glides = ""; });
      at = next;
    };
    const watch = new ResizeObserver(follow);
    watch.observe(dock);
    follow();
    return () => { watch.disconnect(); cancelAnimationFrame(frame); };
  }, [dock, shown]);
  return shown ? <div ref={stand} className="m-stand" data-low={low ? "" : undefined}><PinwheelCompanion place="phone" holds={holds} /></div> : null;
}
