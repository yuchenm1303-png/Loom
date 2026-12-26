/* What a page does at its ends. A web view stops the boxes inside it dead there, which feels like hitting a wall. Here a
   finger that goes on takes the page a little further, harder and harder, and it springs home when let go; a page that
   arrives at speed runs a little over and settles.

   Only `translate` moves. The scrolling itself is never touched, above all not `overflow`: a browser that loses a touch in
   mid-gesture does not take it back, and the page stands still when the finger turns round. So the way back is the
   browser's own from the first pixel, and the give goes as the page goes. While a page scrolls the browser reports a finger
   only now and then, but the scrolling every frame: that is why the way back is read from the scrolling. */

import { prefersReducedMotionNow } from "../motion/useReducedMotion";
import { fingerIsTold, onFinger } from "./finger";

const PAGES = ".m-body, .transcript-scroll, .m-build-stage";
const SHEET = ".m-sheet";
/** The furthest a page gives, as a share of its height and in px. A sheet has 64 px of itself below the screen (mobile.css). */
const REACH_SHARE = 0.22;
const REACH_MAX = 130;
const REACH_SHEET = 56;
/** How fast it follows at first; 1 is the finger's own speed. */
const GAIN = 0.55;
/** What a finger may travel before the browser calls it a scroll. */
const SLOP = 15;
/** Home again: a little under critical damping, one soft arrival and no wobble. */
const STIFFNESS = 190;
const DAMPING = 2 * 0.82 * Math.sqrt(STIFFNESS);
const STEP_MS = 1000 / 60;
/** A page that arrives faster than this (px/ms) runs over, with this share of its speed, and no more than this (px/s). */
const ARRIVE_MIN = 0.25;
const ARRIVE_SHARE = 0.5;
const ARRIVE_MAX = 1800;
const TRAIL_MS = 120;
/** Let go this soon after it came to the end, it still runs over. */
const ARRIVED_MS = 50;
/* Both movements fill backwards: one that has not begun yet would show the page at its end for a frame, and then go back. */
/** Reports of a finger further apart than this are seen as steps; and no glide lags further behind than that. */
const SPARSE_MS = 20;
const GLIDE_MAX_MS = 240;
/** The first report of a pull may come late, and find the finger far on already (px): the page catches up in this time. */
const CATCH_UP_MS = 120;
const FAR = 8;
/** Between two scroll events of one run. Longer, and the next one is somebody else's. */
const RUN_GAP_MS = 150;

/** 1: past the end, the page is moved up. -1: past the beginning, it is moved down. */
type Way = 1 | -1;
interface Grip { el: HTMLElement; id: number; x: number; y: number; top: number; slop: number; way: Way; past: number }

const reach = (el: HTMLElement) => (el.matches(SHEET) ? REACH_SHEET : Math.min(REACH_MAX, el.clientHeight * REACH_SHARE));
const giveOf = (past: number, el: HTMLElement) => { const most = reach(el); return most * (1 - 1 / (past * GAIN / most + 1)); };
const pastOf = (give: number, el: HTMLElement) => { const most = reach(el); return (most / GAIN) * (1 / (1 - Math.min(give, most * 0.98) / most) - 1); };
/** Web views before Chrome 104 have no `translate`. Their pages take a transform; their sheets, which have one, stay as they are. */
const OWN = CSS.supports("translate", "0 1px");
const styleOf = (y: number): { translate?: string; transform?: string } => (OWN ? { translate: `0 ${y.toFixed(2)}px` } : { transform: `translateY(${y.toFixed(2)}px)` });
const place = (el: HTMLElement, y: number) => {
  el.style.removeProperty(OWN ? "translate" : "transform");
  if (y) Object.assign(el.style, styleOf(y));
};
const placeNow = (el: HTMLElement) => {
  const style = getComputedStyle(el);
  return OWN ? parseFloat(style.translate.split(" ")[1] ?? "0") || 0 : new DOMMatrixReadOnly(style.transform).m42;
};
const scrolls = (el: HTMLElement) => el.scrollHeight > el.clientHeight + 1;
/** Where older turns are still to be built (progressiveTurns.ts) the top is not the beginning. */
const atEnd = (el: HTMLElement, way: Way) =>
  way === 1 ? el.scrollTop >= el.scrollHeight - el.clientHeight - 1 : el.scrollTop <= 0 && el.dataset.moreAbove === undefined;

/** The page under the finger; none when a box of its own is there, or the head of a sheet, which drags it. */
function pageAt(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || target.closest(".m-sheet-head, textarea, input")) return null;
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.matches(PAGES)) return el;
    if (el.matches(SHEET)) return OWN && scrolls(el) ? el : null;
    if (scrolls(el) && /auto|scroll/.test(getComputedStyle(el).overflowY)) return null;
  }
  return null;
}

export function installRubberBand(): void {
  let grip: Grip | null = null;
  const homing = new Map<HTMLElement, Animation>();
  let glide: Animation | null = null;
  let toldAt = 0;
  let glideEnds = 0;
  /** Where the finger has it. A phone may report a finger less often than it draws: then the way from one report to the
   *  next is given to the compositor, over the time a report takes, and the page glides where it would step. */
  const follow = (el: HTMLElement, y: number) => {
    const now = performance.now(), took = now - toldAt;
    toldAt = now;
    const first = took > RUN_GAP_MS * 2;
    // One that is still catching up goes on to the new place, and is there when it would have been.
    const ms = first ? CATCH_UP_MS : took > SPARSE_MS ? Math.min(took, GLIDE_MAX_MS) : glideEnds - now;
    const from = ms > 4 ? placeNow(el) : y;
    glide?.cancel();
    glide = null;
    place(el, y);
    if (Math.abs(from - y) <= (first ? FAR : 0.5)) return;
    glideEnds = now + ms;
    glide = el.animate([styleOf(from), styleOf(y)], { duration: ms, fill: "backwards" });
  };
  /** The page that runs on after the finger. */
  let run: HTMLElement | null = null;
  /** Where the page was in its last moments, for how fast it comes to an end. */
  let trail: { at: number; top: number }[] = [];
  const mark = (el: HTMLElement) => {
    const at = performance.now();
    trail = trail.filter((step) => at - step.at < TRAIL_MS);
    trail.push({ at, top: el.scrollTop });
  };
  /** px/ms, over the whole trail: two events may lie so close together that the way between them says nothing. */
  const speed = () => {
    const first = trail[0], last = trail[trail.length - 1];
    return trail.length < 2 ? 0 : (last.top - first.top) / Math.max(STEP_MS, last.at - first.at);
  };
  /** At an end, it has come there just now: this much of its speed goes on (px/s, the way it is moved). */
  const over = (el: HTMLElement) => {
    const came = speed(), way: Way = came > 0 ? 1 : -1;
    return Math.abs(came) > ARRIVE_MIN && atEnd(el, way) ? -way * Math.min(ARRIVE_MAX, Math.abs(came) * 1000 * ARRIVE_SHARE) : 0;
  };

  const settle = (el: HTMLElement, from: number, speed: number) => {
    homing.get(el)?.cancel();
    const steps = [from];
    for (let y = from, v = speed; steps.length < 120 && (steps.length === 1 || Math.abs(y) > 0.25 || Math.abs(v) > 6);) {
      for (let part = 0; part < 4; part += 1) {
        v += (-STIFFNESS * y - DAMPING * v) * (STEP_MS / 4000);
        y += v * (STEP_MS / 4000);
      }
      steps.push(y);
    }
    steps[steps.length - 1] = 0;
    // Worked out once and given away: it stays smooth whatever the page is busy with.
    const way = el.animate(steps.map(styleOf), { duration: (steps.length - 1) * STEP_MS, fill: "backwards" });
    place(el, 0);
    homing.set(el, way);
    way.onfinish = () => { if (homing.get(el) === way) homing.delete(el); };
  };

  const start = (event: TouchEvent) => {
    run = null;
    if (grip || event.touches.length > 1 || prefersReducedMotionNow()) return;
    const el = pageAt(event.target);
    if (!el) return;
    const touch = event.touches[0];
    trail = [];
    mark(el);
    grip = { el, id: touch.identifier, x: touch.clientX, y: touch.clientY, top: el.scrollTop, slop: SLOP, way: 1, past: 0 };
    // One that is still on its way home is taken hold of where it is.
    const way = homing.get(el);
    if (!way) return;
    const y = placeNow(el);
    if (Math.abs(y) < 1) return;
    place(el, y);
    homing.delete(el);
    way.cancel();
    grip.way = y > 0 ? -1 : 1;
    grip.past = pastOf(Math.abs(y), el);
  };

  const move = (event: TouchEvent) => {
    const touch = !fingerIsTold() && grip && Array.from(event.touches).find((entry) => entry.identifier === grip!.id);
    if (touch) go(touch.clientX, touch.clientY);
  };

  const go = (x: number, y: number) => {
    if (!grip) return;
    const { el } = grip;
    let up = grip.y - y;
    const scrolled = el.scrollTop - grip.top;
    if (grip.slop) {
      // Sideways is something else's: a row of tabs, a wide table.
      const across = Math.abs(x - grip.x);
      if (across > SLOP && across > Math.abs(up)) { end(); return; }
      if (Math.abs(up) <= grip.slop && !scrolled) return;
      up -= Math.sign(up) * grip.slop;
      grip.slop = 0;
    }
    grip.y = y;
    grip.top = el.scrollTop;
    const way: Way = grip.past ? grip.way : up > 0 ? 1 : -1;
    const on = up * way;
    // A sheet's beginning belongs to the drag that closes it (motion.ts).
    if (on > 0 && atEnd(el, way) && !(way === -1 && el.matches(SHEET))) grip.past += Math.max(0, on - Math.max(0, scrolled * way));
    // Back again: the scrolling tells, unless the page has none, or none left on that side.
    else if (on < 0 && (!scrolls(el) || (grip.past && atEnd(el, way === 1 ? -1 : 1)))) grip.past = Math.max(0, grip.past + on);
    else return;
    grip.way = way;
    follow(el, -way * giveOf(grip.past, el));
  };

  function end(): void {
    const had = grip;
    grip = null;
    if (!had) return;
    const { el, past, way } = had;
    trail = trail.filter((step) => performance.now() - step.at < TRAIL_MS);
    const on = performance.now() - (trail[trail.length - 1]?.at ?? 0) > ARRIVED_MS ? 0 : over(el);
    const y = past ? (glide ? placeNow(el) : -way * giveOf(past, el)) : 0;
    glide?.cancel();
    glide = null;
    if (past || on) settle(el, y, on);
    else { run = el; mark(el); }
  }
  const lift = (event: TouchEvent) => { if (grip && !Array.from(event.touches).some((touch) => touch.identifier === grip!.id)) end(); };

  const scroll = (event: Event) => {
    const el = event.target;
    if (!(el instanceof HTMLElement) || (grip?.el !== el && run !== el)) return;
    const before = trail[trail.length - 1];
    if (run && performance.now() - (before?.at ?? 0) > RUN_GAP_MS) { run = null; return; }
    mark(el);
    if (grip) {
      const back = (before ? before.top - el.scrollTop : 0) * grip.way;
      if (!grip.past || back <= 0) return;
      grip.past = Math.max(0, grip.past - back);
      follow(el, -grip.way * giveOf(grip.past, el));
      return;
    }
    const on = over(el);
    if (!on && !(el.scrollTop <= 0 || atEnd(el, 1))) return;
    run = null;
    if (on && !homing.has(el)) settle(el, 0, on);
  };

  onFinger(go);
  const options = { capture: true, passive: true };
  document.addEventListener("touchstart", start, options);
  document.addEventListener("touchmove", move, options);
  document.addEventListener("touchend", lift, options);
  document.addEventListener("touchcancel", lift, options);
  document.addEventListener("scroll", scroll, options);
}
