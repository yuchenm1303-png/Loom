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

/** A phone has no other window to be in use instead, but it has a battery: there she rests once nobody has touched the
 *  screen for a while, and goes on at the next touch. */
const PHONE_RESTS_MS = 30_000;
/** Where she cannot have a thread of her own (pinwheelRemote.js) every picture of her is drawn by the one that also has to
 *  keep up with the finger, and takes a phone longer than a frame. So there she stands still while the page moves, under
 *  the finger or by its own momentum. */
const PAGE_MOVES_MS = 400;
/** A finger that has moved the page has it until it lifts; and should nobody hear of that, no longer than this. */
const FINGER_MS = 5000;
/** The longest a page runs on by itself; what scrolls later follows new text, not a finger. */
const MOMENTUM_MS = 4000;
let touchedAt = 0;
function wakeOnTouch(controls: PinwheelControls): void {
  const wake = () => { touchedAt = performance.now(); controls.wake(); };
  wake();
  let movedAt = -Infinity;
  let until = 0;
  let dragged = false;
  const hold = () => { const ms = dragged ? FINGER_MS : PAGE_MOVES_MS; until = performance.now() + ms; controls.hold(ms); };
  const moved = () => { movedAt = performance.now(); dragged = true; hold(); };
  const lifted = () => { if (dragged) { dragged = false; hold(); } };
  // A finger that comes down may be about to scroll: she waits to see, and is not drawn on the frame it sets off.
  window.addEventListener("pointerdown", () => { hold(); wake(); }, { capture: true, passive: true });
  window.addEventListener("touchmove", moved, { capture: true, passive: true });
  for (const type of ["touchend", "touchcancel"]) window.addEventListener(type, lifted, { capture: true, passive: true });
  document.addEventListener("scroll", () => { const now = performance.now(); if (now < until && now - movedAt < MOMENTUM_MS) hold(); }, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
}

/** She stands where a thumb begins to scroll, and is no part of the page that would move: a touch that landed on her disc
 *  moved nothing. So the disc lets touches through to the page (mobile.css), and the taps among them are picked out here. */
const TAP_SLOP_PX = 24;
function tapThrough(hit: HTMLButtonElement): void {
  let from: { x: number; y: number } | undefined;
  /** Whether the disc would be what is touched there: seen, and under nothing else. */
  const onDisc = (x: number, y: number) => {
    const box = hit.getBoundingClientRect();
    if (!box.width || x < box.left - 12 || x > box.right + 12 || y < box.top - 12 || y > box.bottom + 12) return false;
    hit.style.pointerEvents = "auto";
    const touched = document.elementFromPoint(x, y) === hit;
    hit.style.pointerEvents = "";
    return touched;
  };
  const mine = (event: MouseEvent) => event.target !== hit && from !== undefined && Math.hypot(event.clientX - from.x, event.clientY - from.y) < TAP_SLOP_PX;
  // On the window and on the way down: what lies below her neither lights up nor hears of it.
  window.addEventListener("pointerdown", (event) => {
    from = event.isPrimary && onDisc(event.clientX, event.clientY) ? { x: event.clientX, y: event.clientY } : undefined;
    if (from) event.stopPropagation();
  }, { capture: true, passive: true });
  window.addEventListener("pointercancel", () => { from = undefined; }, { capture: true, passive: true }); // it scrolls
  window.addEventListener("mousedown", (event) => { if (mine(event)) { event.preventDefault(); event.stopPropagation(); } }, true); // the keyboard stays
  window.addEventListener("click", (event) => {
    if (!mine(event)) return;
    from = undefined;
    event.preventDefault();
    event.stopPropagation();
    hit.click();
  }, true);
}

function summon(): Promise<Figure> {
  figure ??= (async () => {
    await quietMoment();
    const host = document.createElement("div");
    host.className = "pinwheel";
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    const hit = document.createElement("button");
    hit.type = "button";
    hit.setAttribute("aria-pressed", "false");
    host.append(canvas, hit);
    const phone = document.documentElement.dataset.loomSurface === "mobile";
    const parts = { host, canvas, hit, art: { n56, n59 }, calm: prefersReducedMotionNow() };
    // On a phone a picture of her takes longer than a frame: there she has a thread of her own, and need not stop for anything.
    const remote = phone ? await (await import("./pinwheelRemote")).createRemotePinwheel({ ...parts, restsAfter: PHONE_RESTS_MS }) : null;
    const controls = remote ?? (await import("./pinwheelEngine")).createPinwheel({ ...parts,
      awake: phone ? () => performance.now() - touchedAt < PHONE_RESTS_MS : undefined });
    if (phone) { wakeOnTouch(controls); tapThrough(hit); }
    onReducedMotionChange(() => controls.setCalm(prefersReducedMotionNow()));
    ready = { host, hit, controls };
    return ready;
  })();
  // A failed load (an update replacing the files underneath) must not stay failed until the next start.
  figure.catch(() => { figure = undefined; });
  return figure;
}

/** A conversation that slides in or out has the phone to itself; she moves on once it is there. */
const SLIDE_MS = 480;

/** On the phone a conversation slides over the list, and both have a perch for her. The one she leaves keeps her picture. */
function leaveStill(stand: HTMLElement, { host }: Figure): void {
  const from = host.querySelector("canvas")!;
  if (!from.width || !from.height) return;
  const still = host.cloneNode(false) as HTMLElement;
  still.dataset.still = "";
  const picture = document.createElement("canvas");
  picture.width = from.width;
  picture.height = from.height;
  picture.setAttribute("aria-hidden", "true");
  picture.getContext("2d")?.drawImage(from, 0, 0);
  still.append(picture);
  stand.append(still);
}

/** On the composer: stands right above it in the page's flow, so she follows its edge by layout alone.
 *  In the build space: a corner the hub's cards leave free (buildSeat.ts). The switch between the two is a fade, by CSS.
 *  On the phone (mobile/companion.tsx): `holds` says which of its perches has her, `away` that she should not be seen. */
export const PinwheelCompanion = memo(function PinwheelCompanion({ place: space = "composer", holds = true, away = false }: {
  place?: "composer" | "build" | "phone"; holds?: boolean; away?: boolean;
}) {
  const { language } = useI18n();
  const perch = useRef<HTMLDivElement>(null);
  const placed = useRef<Figure | undefined>(undefined);
  const seated = useRef(true);
  const label = language === "zh-CN" ? "风车" : "Pinwheel";

  const seat = (next: boolean) => {
    seated.current = next;
    if (next) void placed.current?.controls.start(); else placed.current?.controls.stop(); // away, she draws nothing
  };

  useLayoutEffect(() => {
    if (!holds) return;
    const stand = perch.current!;
    let gone = false;
    const take = (next: Figure, moved = false) => {
      if (gone) return;
      placed.current = next;
      stand.replaceChildren(next.host);
      if (seated.current) void next.controls.start(moved && space === "phone" ? SLIDE_MS : 0);
      else if (space === "phone") void next.controls.prepare(); // baked while nothing moves, not on the way to where she is seen first
    };
    const leaveSeat = space === "build" ? keepSeat(stand, seat) : undefined;
    if (ready) take(ready, true);
    else void summon().then((next) => take(next), () => undefined);
    return () => {
      gone = true;
      leaveSeat?.();
      const had = placed.current;
      placed.current = undefined;
      if (had?.host.parentElement !== stand) return; // the other space has her already
      had.controls.stop();
      had.host.remove();
      if (space === "phone") leaveStill(stand, had);
    };
  }, [space, holds]);

  useLayoutEffect(() => { if (space === "phone") seat(!away); }, [space, away]);

  useEffect(() => {
    let gone = false;
    void summon().then(({ hit }) => { if (!gone) hit.setAttribute("aria-label", label); }, () => undefined);
    return () => { gone = true; };
  }, [label]);

  return <div ref={perch} className="pinwheel-perch" data-place={space} data-aside={space === "phone" && away ? "" : undefined} />;
});
