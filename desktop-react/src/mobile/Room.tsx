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
   where a finger is told of a frame late, and not where it lifts.
   Each way is worked out whole and handed to the compositor, with the time it began. Drawn frame by frame from here it was
   even in the page and uneven on the screen: a frame that is ready a little late is shown together with the next one. */

/** As far as the hardest pull takes the picture, and how much of the first px of a pull it follows. */
const MOST = 72, PULL_GAIN = 0.5;
/** A page that is thrown at its end: in px for each px/ms, and less than this is no throw. */
const THROW_GAIN = 22, THROW_LEAST = 0.2;
/** The spring under a finger, and on the way home (1/ms). It does not swing. */
const HELD = 0.075, HOME = 0.0145;
/** It makes for a place this far beyond home and stops on the way: the last dots of an endless way are crawled, one by one. */
const BEYOND = 1.6;
/** How closely a way is worked out, and no way is longer. */
const STEP_MS = 2, LONGEST_MS = 900;

/** A page that has stood for this long is no longer on the way it was thrown. */
const THROWN_MS = 120;
/** An end that is not there, in px: the app does not know the endless. */
const FAR = 1e6;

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

type Giving = {
  /** Scripts scroll this page too: only what a finger set going is thrown at an end. */
  steered?: boolean;
  /** There is more above its beginning, on its way here: that is no end to pull at. */
  moreAbove?(): boolean;
};

/** Lets `page` give at its ends, where `inside`, the one thing that scrolls in it, is its picture. */
export function giveAtEnds(page: HTMLElement, inside: HTMLElement, { steered = false, moreAbove }: Giving = {}): () => void {
  let held = false;
  /** Where the finger landed, and whether the page still goes the way it was thrown. */
  let landedAt = 0, flung = !steered;
  /** How long the page was when it was last looked at: one that grows is moved by that, not by a finger. */
  let tall = 0;
  /** The way the picture is on: from where, how fast, to where, how tight the spring, since when and for how long. */
  let way = { from: 0, speed: 0, to: 0, stiff: HOME, since: 0, ms: 0 };
  let drawn: Animation | undefined;
  let aim = 0;
  /** Where the picture was when the finger took hold of it, as a pull: one swipe after another goes on from there. */
  let hold: number | undefined;
  /** The last place of the page, when that was, and how fast it went there. */
  let seen = { at: 0, top: page.scrollTop, speed: 0 };

  const clock = () => Number(document.timeline.currentTime);
  const placeOn = ({ from, speed, to, stiff }: typeof way, ms: number): [px: number, speed: number] => {
    const drive = speed + stiff * (from - to), left = Math.exp(-stiff * ms);
    return [to + (from - to + drive * ms) * left, (speed - stiff * drive * ms) * left];
  };
  /** Where the picture is now, and how fast it goes. */
  const place = (): [number, number] => {
    const ms = clock() - way.since;
    return ms < way.ms ? placeOn(way, Math.max(0, ms)) : [hold === undefined ? 0 : aim, 0];
  };
  /** Under the finger to where it wants the picture; or home, over from `side`. */
  const go = (from: number, speed: number, side = 0) => {
    const held = hold !== undefined, dots = window.devicePixelRatio;
    way = { from, speed, to: held ? aim : -side * BEYOND, stiff: held ? HELD : HOME, since: clock(), ms: 0 };
    // On whole dots of the screen: between two of them the letters blur, and shiver on a slow way home.
    const whole = (px: number) => Math.round(px * dots) / dots, steps: { ms: number; px: number }[] = [];
    for (; way.ms < LONGEST_MS; way.ms += STEP_MS) {
      const [at, pace] = placeOn(way, way.ms);
      if (held ? Math.abs(aim - at) < 0.05 && Math.abs(pace) < 0.002 : at * side <= 0 && pace * side <= 0) break;
      if (whole(at) !== steps.at(-1)?.px) steps.push({ ms: way.ms, px: whole(at) });
    }
    const end = held ? whole(aim) : 0, move = (px: number) => `translateY(${px}px)`;
    drawn?.cancel();
    drawn = undefined;
    inside.style.transform = end ? move(end) : "";
    if (!way.ms) return;
    const keys = [...steps.map(({ ms, px }) => ({ offset: ms / way.ms, transform: move(px), easing: "step-end" })), { offset: 1, transform: move(end) }];
    drawn = inside.animate(keys, { duration: way.ms });
    drawn.startTime = way.since;
  };

  /** It is longer now than when the finger went past its end: where the finger is now is nowhere on it, and it is not to
   *  leap there. The finger comes back to the end first. */
  const grown = () => steered && hold !== undefined && page.scrollHeight !== tall;
  const toEnd = () => page.scrollHeight - page.clientHeight - page.scrollTop;
  const tell = (landed: boolean) => {
    // Only near an end: elsewhere the finger is nobody's business but the browser's.
    if (Math.min(page.scrollTop, toEnd()) < page.clientHeight) window.LoomShell?.ends?.(moreAbove?.() ? FAR : page.scrollTop, toEnd(), landed);
  };
  /** Home, but first as far past the end as this speed takes a page (px/ms, down is more than 0), or to `least`. */
  const letGo = (thrown: number, least = 0) => {
    const by = Math.abs(thrown) < THROW_LEAST ? 0 : bend(thrown * THROW_GAIN);
    const far = Math.abs(by) > Math.abs(least) ? by : least;
    const [at, speed] = place(), side = Math.sign(far || at);
    hold = undefined;
    go(at, far * side > at * side ? (far - at) * HOME * Math.E : speed, side);
  };
  const onPull = (px: number | null, lifted: number) => {
    if (px === null) { if (hold !== undefined) letGo(lifted * aim > 0 ? lifted : 0, aim); return; }
    // The finger is back at the end, and scrolls.
    if (!px) { if (hold !== undefined) letGo(0); return; }
    // Not at the end yet: it was farther than the page had said.
    if (hold === undefined) tall = page.scrollHeight;
    if ((px > 0 ? page.scrollTop : toEnd()) > 1 && !grown()) tell(false);
    const [at, speed] = place();
    hold ??= unbend(at);
    aim = bend(hold + px * PULL_GAIN);
    go(at, speed);
  };

  const touch = (event: TouchEvent) => {
    held = event.touches.length > 0;
    if (steered && event.type === "touchstart") { landedAt = event.touches[0].clientY; flung = false; }
    else if (steered && !held) flung = clock() - seen.at < THROWN_MS && Math.abs(event.changedTouches[0].clientY - landedAt) > 10;
    if (event.type !== "touchstart" || event.touches.length !== 1) return;
    const follows = !prefersReducedMotionNow() && !innerScroller(event.target, page);
    pulled = follows ? onPull : undefined;
    if (follows) tell(true);
  };
  const moved = () => {
    const now = clock();
    if (steered && !held) {
      // A script's own steps: nothing is read off the page for them, which would have it laid out early.
      flung &&= now - seen.at < THROWN_MS;
      if (!flung) return;
    }
    if (held && pulled === onPull && !grown()) tell(false);
    const top = page.scrollTop, ms = now - seen.at;
    if (ms < 4) return;
    if (steered && hold === undefined && page.scrollHeight !== tall) {
      tall = page.scrollHeight;
      seen = { at: now, top, speed: seen.speed };
      return;
    }
    const went = ms < 50 ? (top - seen.top) / ms : 0;
    const arrives = went > 0 ? toEnd() < 1 : top < 1;
    // The last step is cut short by the end: the one before it tells how fast it came.
    const came = Math.abs(seen.speed) > Math.abs(went) && seen.speed * went > 0 && ms < 50 ? seen.speed : went;
    seen = { at: now, top, speed: arrives ? 0 : went };
    if (!arrives || held) return;
    flung = !steered;
    if (!prefersReducedMotionNow()) letGo(-came);
  };
  const passive = { passive: true };
  for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.addEventListener(type, touch, passive);
  page.addEventListener("scroll", moved, passive);
  return () => {
    if (pulled === onPull) pulled = undefined;
    drawn?.cancel();
    for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.removeEventListener(type, touch);
    page.removeEventListener("scroll", moved);
  };
}

/** The one child of a page that scrolls. */
export function Room({ children }: { children: ReactNode }) {
  const room = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => giveAtEnds(room.current!.parentElement!, room.current!), []);
  return <div className="m-room" ref={room}>{children}</div>;
}

/** The ref of the stage a conversation is read on. It is written to and followed down while it is read, and older turns
 *  come in at its top. */
export function conversationGives(stage: HTMLElement | null): (() => void) | undefined {
  const page = stage?.querySelector<HTMLElement>(":scope > .transcript-scroll"), inside = page?.querySelector<HTMLElement>(":scope > .transcript");
  if (!stage || !page || !inside) return;
  return giveAtEnds(page, inside, { steered: true, moreAbove: () => inside.hasAttribute("data-older-pending") || stage.hasAttribute("data-more-above") });
}
