/* Where the finger is, from the app itself, once a frame. As soon as a page scrolls the web view tells it of the finger
   five times a second at most, also when the page has long come to its end: what follows the finger there stood still,
   leapt, and stood still again. MainActivity.kt sees every touch before the web view does and passes it on here. */

type Hear = (x: number, y: number) => void;
const hearers: Hear[] = [];
let heardAt = -Infinity;

/** In the page's own px, as in `Touch.clientX` and `clientY`. */
export function onFinger(hear: Hear): void {
  hearers.push(hear);
  (window as { __loomFinger?: Hear }).__loomFinger ??= (x, y) => {
    heardAt = performance.now();
    for (const each of hearers) each(x, y);
  };
}

/** The app is telling right now: then the web view's own reports say nothing new. In a browser it never is. */
export const fingerIsTold = (): boolean => performance.now() - heardAt < 100;
