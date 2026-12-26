import { useLayoutEffect, useRef, type ReactNode } from "react";
import { prefersReducedMotionNow } from "../motion/useReducedMotion";

/* A page that gives at its ends: there is empty room before and after what it holds (mobile.css). The finger, the momentum
   and how far a flick runs past the end are the browser's own scrolling, untouched. Only when all of that is over and the
   page has stopped in the empty room is it asked, once, to scroll back.

   Not by CSS scroll snapping: a web view gives a snapping page another momentum than its own (cc/input/snap_fling_curve.cc:
   40 times the first step, which let a gentle flick run up to seventeen times as far), and the one of Chrome 114 stopped
   dead on the way to the end of a long page, or took it from its end back to its beginning. */

/** Where nothing says that a scroll has ended (web views before Chrome 114), or no scroll was left to end. */
const QUIET_MS = 150;

/** The first and the last place of a page where nothing of the empty room is seen. */
export function endsOf(page: HTMLElement): [number, number] {
  const room = page.querySelector<HTMLElement>(":scope > .m-room")!;
  return [room.offsetTop, room.offsetTop + Math.max(0, room.offsetHeight - page.clientHeight)];
}

/** The one child of a page that scrolls. */
export function Room({ children }: { children: ReactNode }) {
  const room = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = room.current!.parentElement!;
    let held = false;
    let timer = 0;
    const comeBack = (behavior: ScrollBehavior) => {
      if (held || !page.clientHeight) return;
      const [first, last] = endsOf(page), now = page.scrollTop, to = Math.min(last, Math.max(first, now));
      if (Math.abs(to - now) >= 1) page.scrollTo({ top: to, behavior });
    };
    const glide = () => { window.clearTimeout(timer); comeBack(prefersReducedMotionNow() ? "instant" : "smooth"); };
    const wait = () => { window.clearTimeout(timer); timer = window.setTimeout(glide, QUIET_MS); };
    const touch = (event: TouchEvent) => { held = event.touches.length > 0; if (held) window.clearTimeout(timer); else wait(); };
    const ended = (event: Event) => { if (event.target === page) glide(); };
    const passive = { passive: true };
    for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.addEventListener(type, touch, passive);
    page.addEventListener("scroll", wait, passive);
    page.addEventListener("scrollend", ended, passive);
    // It opens at its beginning, and one that got shorter, or was hidden, is not left in the empty room.
    const size = new ResizeObserver(() => comeBack("instant"));
    size.observe(page);
    size.observe(room.current!);
    comeBack("instant");
    return () => {
      window.clearTimeout(timer);
      size.disconnect();
      for (const type of ["touchstart", "touchend", "touchcancel"] as const) page.removeEventListener(type, touch);
      page.removeEventListener("scroll", wait);
      page.removeEventListener("scrollend", ended);
    };
  }, []);
  return <div className="m-room" ref={room}>{children}</div>;
}
