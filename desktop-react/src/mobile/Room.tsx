import { useLayoutEffect, useRef, type ReactNode } from "react";
import { prefersReducedMotionNow } from "../motion/useReducedMotion";

/* A page that gives at its ends. Its scrolling is the browser's own from the first pixel to the last, and nothing here ever
   sets it: the finger always has the page, whatever its picture is doing. What gives is only the picture, by a transform,
   and only where the scrolling has come to its end and stands still. So the two never move it at once, and never have to
   hand over to each other, which is what made earlier ones leap and stick.

   A finger that goes on past the end: the app hears of it, since a web view reports a finger five times a second while it
   scrolls. The page says how far its ends are, and is told how far past one the finger is (Give.kt).
   A page that is thrown at its end: it runs on a little, by the speed it came with. So does one that is let go past its end
   and was not pulled that far yet: whether a flick meets the end just before or just after the finger lifts is chance, and
   the same flick has to look the same.
   All of it is one spring, which the finger holds tight and which is let go: so the picture never halts or starts anew, not
   where a finger is told of a frame late, and not where it lifts. */

/** As far as the hardest pull takes the picture, and how much of the first px of a pull it follows. */
const MOST = 72, PULL_GAIN = 0.5;
/** A page that is thrown at its end: in px for each px/ms, and less than this is no throw. */
const THROW_GAIN = 22, THROW_LEAST = 0.2;
/** The spring under a finger, and on the way home (1/ms). It does not swing. */
const HELD = 0.075, HOME = 0.0145;
/** It makes for a place this far beyond home and stops on the way: the last dots of an endless way are crawled, one by one. */
const BEYOND = 1.6;

const bend = (px: number) => px * MOST / (Math.abs(px) + MOST);
const unbend = (px: number) => px * MOST / Math.max(MOST - Math.abs(px), 1);

declare global { interface Window { __loomPull?(px: number | null, speed?: number): void } }
/** The page that the finger which is down has hold of. */
let pulled: ((px: number | null, speed: number) => void) | undefined;
window.__loomPull = (px, speed = 0) => pulled?.(px, speed);

/** Something under the finger that scrolls by itself: the page and its ends have no part in it. */
function innerScroller(target: EventTarget | null, page: HTMLElement): boolean {
  for (let at = target instanceof Element ? target : null; at && at !== page; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(at).overflowY)) return true;
  }
  return false;
}

/** The one child of a page that scrolls. */
export function Room({ children }: { children: ReactNode }) {
  const room = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const inside = room.current!;
    const page = inside.parentElement!;
    let held = false;
    /** Where the picture is, how fast it goes and where the finger wants it; on its way home, from which side. */
    let at = 0, speed = 0, aim = 0, side = 0;
    /** Where the picture was when the finger took hold of it, as a pull: one swipe after another goes on from there. */
    let hold: number | undefined;
    let frame = 0, drawn = 0;
    /** The last place of the page, when that was, and how fast it went there. */
    let seen = { at: 0, top: page.scrollTop, speed: 0 };

    /** On whole dots of the screen: between two of them the letters blur, and shiver on a slow way home. */
    const paint = () => { const dots = window.devicePixelRatio, px = Math.round(at * dots) / dots; inside.style.transform = px ? `translateY(${px}px)` : ""; };
    const step = (now: number) => {
      // A frame that came late does not skip a part of the way.
      const ms = drawn ? Math.min(34, now - drawn) : 11;
      drawn = now;
      const held = hold !== undefined, stiff = held ? HELD : HOME, to = held ? aim : -side * BEYOND;
      const drive = speed + stiff * (at - to), left = Math.exp(-stiff * ms);
      at = to + (at - to + drive * ms) * left;
      speed = (speed - stiff * drive * ms) * left;
      const there = held ? Math.abs(aim - at) < 0.05 && Math.abs(speed) < 0.002 : at * side <= 0 && speed * side <= 0;
      if (there) { at = held ? aim : 0; speed = 0; }
      frame = there ? 0 : requestAnimationFrame(step);
      paint();
    };
    const go = () => { if (!frame) { drawn = 0; frame = requestAnimationFrame(step); } };

    const toEnd = () => page.scrollHeight - page.clientHeight - page.scrollTop;
    const tell = (landed: boolean) => {
      // Only near an end: elsewhere the finger is nobody's business but the browser's.
      if (Math.min(page.scrollTop, toEnd()) < page.clientHeight) window.LoomShell?.ends?.(page.scrollTop, toEnd(), landed);
    };
    /** Home, but first as far past the end as this speed takes a page (px/ms, down is more than 0), or to `least`. */
    const letGo = (thrown: number, least = 0) => {
      const by = Math.abs(thrown) < THROW_LEAST ? 0 : bend(thrown * THROW_GAIN);
      const far = Math.abs(by) > Math.abs(least) ? by : least;
      hold = undefined;
      side = Math.sign(far || at);
      if (far * side > at * side) speed = (far - at) * HOME * Math.E;
      go();
    };
    const onPull = (px: number | null, lifted: number) => {
      if (px === null) { if (hold !== undefined) letGo(lifted * aim > 0 ? lifted : 0, aim); return; }
      // The finger is back at the end, and scrolls.
      if (!px) { if (hold !== undefined) letGo(0); return; }
      // Not at the end yet: it was farther than the page had said.
      if ((px > 0 ? page.scrollTop : toEnd()) > 1) tell(false);
      hold ??= unbend(at);
      aim = bend(hold + px * PULL_GAIN);
      go();
    };

    const touch = (event: TouchEvent) => {
      held = event.touches.length > 0;
      if (event.type !== "touchstart" || event.touches.length !== 1) return;
      const follows = !prefersReducedMotionNow() && !innerScroller(event.target, page);
      pulled = follows ? onPull : undefined;
      if (follows) tell(true);
    };
    const moved = () => {
      if (held && pulled === onPull) tell(false);
      // By the frame's own time: a scroll is heard of now early, now late in its frame, which made some throws twice as hard.
      const now = Number(document.timeline.currentTime), top = page.scrollTop, ms = now - seen.at;
      if (ms < 4) return;
      const went = ms < 50 ? (top - seen.top) / ms : 0;
      const arrives = went > 0 ? toEnd() < 1 : top < 1;
      // The last step is cut short by the end: the one before it tells how fast it came.
      const came = Math.abs(seen.speed) > Math.abs(went) && seen.speed * went > 0 && ms < 50 ? seen.speed : went;
      seen = { at: now, top, speed: arrives ? 0 : went };
      if (arrives && !held && !prefersReducedMotionNow()) letGo(-came);
    };
    const passive = { passive: true };
    for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.addEventListener(type, touch, passive);
    page.addEventListener("scroll", moved, passive);
    return () => {
      if (pulled === onPull) pulled = undefined;
      cancelAnimationFrame(frame);
      for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.removeEventListener(type, touch);
      page.removeEventListener("scroll", moved);
    };
  }, []);
  return <div className="m-room" ref={room}>{children}</div>;
}
