/** Work that can wait does: it is done once the screen has been left alone for this long, not under a finger or while a page
 *  still runs on. One tab made ready ahead of its first visit is a tenth of a second on a phone, and right after the start,
 *  when they all are, is when people begin to scroll. */
const STILL_MS = 350;

/** A list is at rest this long after it last moved. */
const REST_MS = 500;
/** A finger that has not stirred for this long may be gone: when what it lay on was taken away, nobody hears it lift. */
const FINGER_MS = 5000;

let movedAt = -Infinity;
let held = false;
let listAt = -Infinity;
let liftedAt = -Infinity;
/** A finger is on a list: about to move it, or to tap the row that is there now. */
let touched = false;
/** It has moved the list, and was no tap. */
let dragged = false;
let draggedAt = -Infinity;
/** The next swipe often follows within this. */
const DRAGGED_MS = 300;

export function installStillness(): void {
  const moved = () => { movedAt = performance.now(); };
  const inList = (target: EventTarget | null) => target instanceof Element && target.closest(".m-body") !== null;
  const fingers = (event: TouchEvent) => {
    held = event.touches.length > 0;
    if (!held) liftedAt = performance.now();
    touched = held && (touched || inList(event.target));
    if (event.type === "touchstart" && event.touches.length === 1) dragged = false;
    moved();
    if (event.type === "touchmove" && touched) dragged = true;
    if (dragged) draggedAt = movedAt;
  };
  const options = { passive: true, capture: true };
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) window.addEventListener(type, fingers, options);
  window.addEventListener("scroll", (event) => {
    moved();
    if (event.target instanceof Element && event.target.classList.contains("m-body")) listAt = movedAt;
  }, options);
}

/** How much longer the screen has to be left alone; 0 when it is still. */
export function stillIn(): number {
  return held && performance.now() - movedAt < FINGER_MS ? STILL_MS : Math.max(0, STILL_MS - (performance.now() - movedAt));
}

/** How long until the lists are at rest: neither under a finger nor running on, nor is a tap just being answered. */
export function restsIn(): number {
  const now = performance.now();
  return touched && now - movedAt < FINGER_MS ? REST_MS : Math.max(0, REST_MS - (now - listAt), STILL_MS - (now - liftedAt));
}

/** How much longer a list is being dragged. Sooner over than a rest: what was asked for by a tap does not wait. */
export function dragsIn(): number {
  const now = performance.now();
  return touched && dragged && now - movedAt < FINGER_MS ? DRAGGED_MS : dragged ? Math.max(0, DRAGGED_MS - (now - Math.max(draggedAt, listAt))) : 0;
}

function whenDone(left: () => number, run: () => void, after: number): () => void {
  const look = () => {
    const wait = left();
    if (wait) timer = window.setTimeout(look, Math.ceil(wait)); else run();
  };
  let timer = window.setTimeout(look, after);
  return () => window.clearTimeout(timer);
}
/** `run`, at the first still moment after `after` ms. Returns what calls it off. */
export const whenStill = (run: () => void, after: number) => whenDone(stillIn, run, after);
/** `run`, once the lists are at rest. */
export const whenAtRest = (run: () => void) => whenDone(restsIn, run, 0);
/** `run`, once no list is being dragged. */
export const whenDragged = (run: () => void) => whenDone(dragsIn, run, 0);
