/**
 * The page and the soft keyboard move as one.
 *
 * The shell resizes the page for the keyboard, and a resize has no in-between: the message box used to be at the bottom
 * on one frame and above a keyboard that had not arrived yet on the next. So the resize is kept for when nobody can see
 * it, and what is seen is a transform on the keyboard's own clock and curve, which the shell reads off the system:
 *
 *  - the keyboard rises: the page keeps its height, what sits at the bottom rides up with it, and the page is resized
 *    once it has arrived, on the frame that lets the ride go;
 *  - the keyboard leaves: the page gets its height back first, and what sits at the bottom rides down after it.
 *
 * An app or a system that says nothing beforehand only resizes the page; then things jump, as they always did, and the
 * rest of this file still knows that the keyboard is up.
 */

/** `height`: the page the keyboard will cover when it is done, in CSS px. `curve`: its way there, 0 to 1, evenly in time. */
export type KeyboardMove = { height: number; ms: number; curve: number[] };

/** A page this much shorter than it has been, with a field in use, is a page with a keyboard under it. */
const KEYBOARD_MIN_PX = 120;
/** How long the resize that belongs to a move may take before the page stops waiting for it. */
const RESIZE_WAIT_MS = 700;
/** Closer than this to its end, a conversation is read at its end and stays there. */
const AT_END_PX = 24;
/** What the page sets off is seen a frame later than the keyboard is (filmed on a phone), so it sets off a frame along. */
const LEAD_MS = 16;
/** A page that is late with its own resize still goes all the way: what is seen starts here at the latest, and never
 *  jumps after a keyboard that is long gone. */
const LATE_MS = 24;
const EDITABLE = 'textarea, select, input:not([type="checkbox"], [type="radio"], [type="range"])';

type Ride = { element: HTMLElement; animation: Animation };
let rides: Ride[] = [];
let pinned: HTMLElement | null = null;
/** `end`: the conversation that was read at its end. */
let expected: { move: KeyboardMove; at: number; marks: Marks; end: HTMLElement | null } | null = null;
let timer = 0;
let tallest = 0;
let widthOf = 0;
let field: HTMLElement | null = null;

const root = () => document.documentElement;
const say = (state: "rising" | "up" | null) => { if (state) root().dataset.keyboard = state; else delete root().dataset.keyboard; };
const covered = () => tallest - window.innerHeight;

/** Where the field in use lives: a sheet rides as one; a conversation has its box, its rail and what is read; of the
 *  lists only the companion is moved, whose place the keyboard covers. */
function place(): { sheet: HTMLElement | null; thread: HTMLElement | null; stand: HTMLElement | null } {
  const inside = field?.isConnected ? field : null;
  const sheet = inside?.closest<HTMLElement>('.m-sheet-host:not([data-phase="exiting"]) > .m-sheet') ?? null;
  if (sheet) return { sheet, thread: null, stand: null };
  return { sheet, thread: inside?.closest<HTMLElement>(".m-thread") ?? null, stand: inside?.closest(".m-shell")?.querySelector<HTMLElement>(":scope > .m-stand") ?? null };
}
const bottomOf = (thread: HTMLElement) => [...thread.querySelectorAll<HTMLElement>(":scope > .m-build-dock, :scope > .m-composer")];
/** The way back to the newest message: it hangs at the foot of what is read, which stays where it is while that is read further up. */
const jumpOf = (thread: HTMLElement) => thread.querySelector<HTMLElement>(":scope > .m-stage:not([hidden]) .transcript-jump-latest.is-visible");
const stageOf = (thread: HTMLElement) => thread.querySelector<HTMLElement>(":scope > .m-stage:not([hidden])");
const readerOf = (stage: HTMLElement | null) => stage?.querySelector<HTMLElement>(".transcript-scroll") ?? null;
const atEnd = (scroller: HTMLElement) => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= AT_END_PX;
/** The height of a conversation, which neither its scroller nor its page says while there is room to spare. */
function contentOf(scroller: HTMLElement): number {
  const page = scroller.querySelector<HTMLElement>(":scope > .transcript");
  const last = page?.lastElementChild;
  if (!page || !last || scroller.scrollHeight > scroller.clientHeight) return scroller.scrollHeight;
  return last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop + parseFloat(getComputedStyle(page).paddingBottom);
}

/** Moves `element` from `from` to `to` (px down) along the keyboard's curve, and holds it there. */
function ride(element: HTMLElement, from: number, to: number, move: KeyboardMove, elapsed = 0): void {
  if (Math.abs(from) < 0.5 && Math.abs(to) < 0.5) return;
  const steps = (move.curve.length > 1 ? move.curve : [0, 1]).map((share) => (from + (to - from) * share).toFixed(2));
  const animation = element.animate(
    // The jump button has a transform of its own.
    steps.map((down) => (element.matches(".transcript-jump-latest") ? { translate: `0 ${down}px` } : { transform: `translateY(${down}px)` })),
    { duration: Math.max(1, move.ms), fill: "both", easing: "linear" },
  );
  if (elapsed > 0) animation.currentTime = Math.min(elapsed, Math.max(1, move.ms));
  rides.push({ element, animation });
}
type Marks = Map<HTMLElement, number>;
/** Where everything that rides is seen now, on the screen. The rail leaves the dock and comes back within a ride, and the
 *  page is resized within one: whatever that does to the layout, each starts from where it was seen. */
function marks(): Marks {
  const { sheet, thread, stand } = place();
  const seen: Marks = new Map();
  for (const element of [sheet, stand, ...(thread ? [...bottomOf(thread), jumpOf(thread)] : [])]) if (element?.getClientRects().length) seen.set(element, element.getBoundingClientRect().top);
  const stage = thread && stageOf(thread);
  if (stage) {
    const box = stage.getBoundingClientRect(), reader = readerOf(stage);
    if (reader) seen.set(stage, box.top - reader.scrollTop);
    else if (stage.classList.contains("is-blank")) seen.set(stage, box.top + box.height / 2);
  }
  return seen;
}
function letGo(): void {
  window.clearTimeout(timer);
  for (const { animation } of rides) animation.cancel();
  rides = [];
  pinned = null;
}
function waitForResize(ms: number): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { expected = null; letGo(); say(covered() > KEYBOARD_MIN_PX ? "up" : null); }, ms + RESIZE_WAIT_MS);
}

function rise(move: KeyboardMove, by: number): void {
  const before = marks();
  letGo();
  say("rising");
  const { sheet, thread, stand } = place();
  const now = marks();
  const go = (element: HTMLElement, to: number) => ride(element, (before.get(element) ?? 0) - (now.get(element) ?? 0), to, move, LEAD_MS);
  if (sheet) {
    // One too tall for what will be left is made to fit by the resize; riding it would take its head off the screen.
    if (now.get(sheet)! - by > 0) go(sheet, -by);
  } else if (thread) {
    for (const element of bottomOf(thread)) go(element, -by);
    const stage = stageOf(thread);
    const reader = readerOf(stage);
    if (stage && reader && atEnd(reader)) {
      const pull = Math.max(0, contentOf(reader) - (reader.clientHeight - by)) - reader.scrollTop;
      if (pull > 0) { go(stage, -pull); pinned = reader; }
    } else if (stage?.classList.contains("is-blank")) go(stage, -by / 2);
    else { const jump = jumpOf(thread); if (jump) go(jump, -by); }
  } else if (stand) go(stand, window.innerHeight - by - now.get(stand)!); // the bar and the pill are gone with the keyboard up: she stands on its edge
  waitForResize(move.ms);
}

/** Everything goes from where it was seen to where it now belongs. */
function settle(before: Marks, move: KeyboardMove, elapsed = 0): void {
  for (const [element, at] of marks()) {
    if (!before.has(element) || (element.matches(".m-sheet") && before.get(element)! <= 0)) continue;
    ride(element, before.get(element)! - at, 0, move, elapsed);
  }
}
function fall({ move, at, marks: before, end }: NonNullable<typeof expected>): void {
  // The box takes a little more room again: the last line is brought above it now, not on the next frame.
  if (end) end.scrollTop = end.scrollHeight;
  settle(before, move, Math.min(LATE_MS, performance.now() - at));
  const mine = rides;
  void Promise.allSettled(mine.map(({ animation }) => animation.finished)).then(() => { if (rides === mine) letGo(); });
}

/** The shell says where the keyboard is going, before the page is resized for it. */
export function followKeyboard(move: KeyboardMove): void {
  measure();
  const by = move.height - covered();
  if (by > 1) { expected = null; rise(move, by); return; }
  if (by > -1) {
    // It turned round before the page was resized: everything goes back from where it is.
    const before = marks();
    letGo();
    say(covered() > KEYBOARD_MIN_PX ? "up" : null);
    settle(before, move);
    waitForResize(move.ms);
    return;
  }
  letGo();
  const { thread } = place();
  const reader = thread && readerOf(stageOf(thread));
  expected = { move, at: performance.now(), marks: marks(), end: reader && atEnd(reader) ? reader : null };
  waitForResize(move.ms);
}

function measure(): void {
  if (window.innerWidth !== widthOf) { widthOf = window.innerWidth; tallest = window.innerHeight; }
  else tallest = Math.max(tallest, window.innerHeight);
}

export function installKeyboard(): () => void {
  measure();
  let height = window.innerHeight;
  const focus = (event: Event) => { const target = event.target as Element | null; if (target?.matches?.(EDITABLE)) field = target as HTMLElement; };
  const resize = () => {
    const grown = window.innerHeight - height;
    height = window.innerHeight;
    measure();
    const reader = pinned;
    const leaving = expected;
    expected = null;
    letGo();
    if (reader) reader.scrollTop = reader.scrollHeight;
    say(covered() > KEYBOARD_MIN_PX && document.activeElement?.matches(EDITABLE) ? "up" : null);
    if (leaving && grown > 1) fall(leaving);
  };
  document.addEventListener("focusin", focus, true);
  window.addEventListener("resize", resize);
  return () => {
    document.removeEventListener("focusin", focus, true);
    window.removeEventListener("resize", resize);
    expected = null; letGo(); say(null);
  };
}
