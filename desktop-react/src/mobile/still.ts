/** Work that can wait does: it is done once the screen has been left alone for this long, not under a finger or while a page
 *  still runs on. One tab made ready ahead of its first visit is a tenth of a second on a phone, and right after the start,
 *  when they all are, is when people begin to scroll. */
const STILL_MS = 350;

let movedAt = -Infinity;
let held = false;

export function installStillness(): void {
  const moved = () => { movedAt = performance.now(); };
  const fingers = (event: TouchEvent) => { held = event.touches.length > 0; moved(); };
  const options = { passive: true, capture: true };
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) window.addEventListener(type, fingers, options);
  window.addEventListener("scroll", moved, options);
}

/** How much longer the screen has to be left alone; 0 when it is still. */
export function stillIn(): number {
  return held ? STILL_MS : Math.max(0, STILL_MS - (performance.now() - movedAt));
}

/** `run`, at the first still moment after `after` ms. Returns what calls it off. */
export function whenStill(run: () => void, after: number): () => void {
  const look = () => {
    const wait = stillIn();
    if (wait) timer = window.setTimeout(look, Math.ceil(wait)); else run();
  };
  let timer = window.setTimeout(look, after);
  return () => window.clearTimeout(timer);
}
