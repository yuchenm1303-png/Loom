/* How the last swipe over a page went on this very phone. A computer that imitates one does not stutter where a phone does,
   so the phone keeps the numbers itself and shows them under 更多. */

import { fingerIsTold, onFinger } from "./finger";

export type Swipe = { page: string; frames: number; longest: number; touches: number; scrolled: boolean };

const AFTER_MS = 600;
let last: Swipe | null = null;
export const lastSwipe = (): Swipe | null => last;

/** Times of what came one after another: how many a second, and the longest wait. */
export function paceOf(times: readonly number[]): { rate: number; longest: number } {
  if (times.length < 2) return { rate: 0, longest: 0 };
  let longest = 0;
  for (let i = 1; i < times.length; i += 1) longest = Math.max(longest, times[i] - times[i - 1]);
  return { rate: Math.round((times.length - 1) * 1000 / (times[times.length - 1] - times[0])), longest: Math.round(longest) };
}

export function installSwipeLog(): void {
  let frames: number[] = [];
  let touches: number[] = [];
  let page: HTMLElement | null = null;
  let from = 0;
  let until = Infinity;
  const look = (now: number) => {
    if (!page) return;
    frames.push(now);
    if (now < until) { requestAnimationFrame(look); return; }
    const seen = paceOf(frames);
    // Fewer are a tap.
    if (touches.length > 4) last = { page: page.getAttribute("aria-label") ?? "", frames: seen.rate, longest: seen.longest, touches: paceOf(touches).rate, scrolled: Math.abs(page.scrollTop - from) > 1 };
    page = null;
  };
  const options = { capture: true, passive: true };
  document.addEventListener("touchstart", (event) => {
    const under = event.target instanceof Element ? event.target.closest<HTMLElement>(".m-body") : null;
    // The page that shows the numbers would only show its own.
    if (!under || under.getAttribute("aria-label") === "更多") return;
    const running = page !== null;
    frames = []; touches = []; page = under; from = under.scrollTop; until = Infinity;
    if (!running) requestAnimationFrame(look);
  }, options);
  document.addEventListener("touchmove", () => { if (page && !fingerIsTold()) touches.push(performance.now()); }, options);
  onFinger(() => { if (page) touches.push(performance.now()); });
  const off = () => { until = performance.now() + AFTER_MS; };
  document.addEventListener("touchend", off, options);
  document.addEventListener("touchcancel", off, options);
}
