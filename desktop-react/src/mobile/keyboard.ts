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
/** A page this low gives the companion's place to what is read: the media rule in mobile.css. */
const LOW_PAGE_PX = 600;
const EDITABLE = 'textarea, select, input:not([type="checkbox"], [type="radio"], [type="range"])';

type Ride = { element: HTMLElement; animation: Animation; by: number };
let rides: Ride[] = [];
let pinned: HTMLElement | null = null;
let expected: { move: KeyboardMove; at: number; scroller: HTMLElement | null; top: number } | null = null;
let timer = 0;
let tallest = 0;
let widthOf = 0;
let field: HTMLElement | null = null;

const root = () => document.documentElement;
const say = (state: "rising" | "up" | null) => { if (state) root().dataset.keyboard = state; else delete root().dataset.keyboard; };
const covered = () => tallest - window.innerHeight;

/** Where the field in use lives: a sheet rides as one; a conversation has its box, its rail and what is read. */
function place(): { sheet: HTMLElement | null; thread: HTMLElement | null } {
  const inside = field?.isConnected ? field : null;
  const sheet = inside?.closest<HTMLElement>('.m-sheet-host:not([data-phase="exiting"]) > .m-sheet') ?? null;
  return { sheet, thread: sheet ? null : inside?.closest<HTMLElement>(".m-thread") ?? null };
}
const bottomOf = (thread: HTMLElement) => [...thread.querySelectorAll<HTMLElement>(":scope > .m-build-dock, :scope > .m-composer")];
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

/** What a conversation keeps free at its end now and will not when `by` px of the page are gone. */
function givenBack(scroller: HTMLElement, by: number): number {
  const page = scroller.querySelector(":scope > .transcript");
  if (!page || window.innerHeight <= LOW_PAGE_PX || window.innerHeight - by > LOW_PAGE_PX) return 0;
  const style = getComputedStyle(page);
  return Math.max(0, parseFloat(style.paddingBottom) - (parseFloat(style.getPropertyValue("--m-read-end")) || parseFloat(style.paddingBottom)));
}

/** Moves `element` from `from` to `to` (px down) along the keyboard's curve, and holds it there. */
function ride(element: HTMLElement, from: number, to: number, move: KeyboardMove, elapsed = 0): void {
  if (Math.abs(from) < 0.5 && Math.abs(to) < 0.5) return;
  const steps = move.curve.length > 1 ? move.curve : [0, 1];
  const animation = element.animate(
    steps.map((share) => ({ transform: `translateY(${(from + (to - from) * share).toFixed(2)}px)` })),
    { duration: Math.max(1, move.ms), fill: "both", easing: "linear" },
  );
  if (elapsed > 0) animation.currentTime = Math.min(elapsed, Math.max(1, move.ms));
  rides.push({ element, animation, by: to });
}
/** How far down each element stands right now. */
function lifts(): Map<HTMLElement, number> {
  return new Map(rides.map(({ element }) => [element, new DOMMatrixReadOnly(getComputedStyle(element).transform).m42]));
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
  const from = lifts();
  letGo();
  const { sheet, thread } = place();
  say("rising");
  if (sheet) {
    // One too tall for what will be left is made to fit by the resize; riding it would take its head off the screen.
    if (sheet.getBoundingClientRect().top - (from.get(sheet) ?? 0) - by > 0) ride(sheet, from.get(sheet) ?? 0, -by, move);
  } else if (thread) {
    for (const element of bottomOf(thread)) ride(element, from.get(element) ?? 0, -by, move);
    const stage = stageOf(thread);
    const reader = readerOf(stage);
    if (stage && reader && atEnd(reader)) {
      const pull = Math.max(0, contentOf(reader) - givenBack(reader, by) - (reader.clientHeight - by)) - reader.scrollTop;
      if (pull > 0) { ride(stage, from.get(stage) ?? 0, -pull, move); pinned = reader; }
    } else if (stage?.classList.contains("is-blank")) ride(stage, from.get(stage) ?? 0, -by / 2, move);
  }
  waitForResize(move.ms);
}

function fall({ move, at, scroller, top }: NonNullable<typeof expected>, by: number): void {
  const elapsed = performance.now() - at;
  const { sheet, thread } = place();
  if (sheet) { if (sheet.getBoundingClientRect().top - by > 0) ride(sheet, -by, 0, move, elapsed); }
  else if (thread) {
    for (const element of bottomOf(thread)) ride(element, -by, 0, move, elapsed);
    const stage = stageOf(thread);
    // The browser has already moved a conversation that was at its end down to its new end.
    if (stage && scroller && readerOf(stage) === scroller) ride(stage, scroller.scrollTop - top, 0, move, elapsed);
    else if (stage?.classList.contains("is-blank")) ride(stage, -by / 2, 0, move, elapsed);
  }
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
    const from = lifts();
    letGo();
    for (const [element, offset] of from) ride(element, offset, 0, move);
    say(covered() > KEYBOARD_MIN_PX ? "up" : null);
    waitForResize(move.ms);
    return;
  }
  letGo();
  const { thread } = place();
  const scroller = thread ? readerOf(stageOf(thread)) : null;
  expected = { move, at: performance.now(), scroller, top: scroller?.scrollTop ?? 0 };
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
    if (leaving && grown > 1) fall(leaving, grown);
  };
  document.addEventListener("focusin", focus, true);
  window.addEventListener("resize", resize);
  return () => {
    document.removeEventListener("focusin", focus, true);
    window.removeEventListener("resize", resize);
    expected = null; letGo(); say(null);
  };
}
