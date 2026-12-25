import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import { onReducedMotionChange, prefersReducedMotionNow } from "../../motion/useReducedMotion";
import { keepSeat } from "./buildSeat";
import type { PinwheelControls } from "./pinwheelEngine";
import n56 from "./pinwheel-n56.webp";
import n59 from "./pinwheel-n59.webp";
import "./pinwheel.css";

type Figure = { host: HTMLElement; hit: HTMLButtonElement; controls: PinwheelControls };

// One figure for the life of the window. The two spaces (对话/建造) are never on the page together, and drawing her layers
// again for each would cost every switch a tenth of a second: she is lifted off one perch and put on the other.
let figure: Promise<Figure> | undefined;
let ready: Figure | undefined;

/** Her drawing is no part of starting up: it is fetched and baked in the first quiet moment. */
function quietMoment(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve(), { timeout: 4000 });
    else window.setTimeout(resolve, 600);
  });
}

function summon(): Promise<Figure> {
  figure ??= (async () => {
    await quietMoment();
    const { createPinwheel } = await import("./pinwheelEngine");
    const host = document.createElement("div");
    host.className = "pinwheel";
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    const hit = document.createElement("button");
    hit.type = "button";
    hit.setAttribute("aria-pressed", "false");
    host.append(canvas, hit);
    const controls = createPinwheel({ host, canvas, hit, art: { n56, n59 }, calm: prefersReducedMotionNow() });
    onReducedMotionChange(() => controls.setCalm(prefersReducedMotionNow()));
    ready = { host, hit, controls };
    return ready;
  })();
  // A failed load (an update replacing the files underneath) must not stay failed until the next start.
  figure.catch(() => { figure = undefined; });
  return figure;
}

/** On the composer: stands right above it in the page's flow, so she follows its edge by layout alone.
 *  In the build space: a corner the hub's cards leave free (buildSeat.ts). The switch between the two is a fade, by CSS. */
export const PinwheelCompanion = memo(function PinwheelCompanion({ place: space = "composer" }: { place?: "composer" | "build" }) {
  const { language } = useI18n();
  const perch = useRef<HTMLDivElement>(null);
  const label = language === "zh-CN" ? "风车" : "Pinwheel";

  useLayoutEffect(() => {
    const stand = perch.current!;
    let gone = false;
    let seated = true;
    let placed: Figure | undefined;
    const place = (next: Figure) => {
      if (gone) return;
      placed = next;
      stand.append(next.host);
      if (seated) void next.controls.start();
    };
    const leaveSeat = space === "build" ? keepSeat(stand, (seat) => {
      seated = seat;
      if (seat) void placed?.controls.start(); else placed?.controls.stop(); // away, she draws nothing
    }) : undefined;
    if (ready) place(ready);
    else void summon().then(place, () => undefined);
    return () => {
      gone = true;
      leaveSeat?.();
      if (placed?.host.parentElement !== stand) return; // the other space has her already
      placed.controls.stop();
      placed.host.remove();
    };
  }, [space]);

  useEffect(() => {
    let gone = false;
    void summon().then(({ hit }) => { if (!gone) hit.setAttribute("aria-label", label); }, () => undefined);
    return () => { gone = true; };
  }, [label]);

  return <div ref={perch} className="pinwheel-perch" data-place={space} />;
});
