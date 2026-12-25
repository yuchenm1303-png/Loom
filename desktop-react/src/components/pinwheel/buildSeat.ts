/* Where the pinwheel companion sits in the build space (对话's seat is plain layout, pinwheel.css).
 *
 * The hub's cards come, go and grow, and she must never stand on one. So her seat is chosen from what is there: the
 * stage's bottom right corner, or the right end of the timeline while that lies along the bottom, there a size smaller.
 * Room is always asked for as if she were open, so that a tap never pushes her into a card. Without room she is away.
 * She never slides: she fades out, changes seats unseen, and fades in. Only a stage being resized takes her along. */

export type Box = { left: number; top: number; right: number; bottom: number };
/** Offsets from the stage's right and bottom edges, and the drawing unit in CSS pixels. */
export type Seat = { right: number; bottom: number; unit: number };

const UNIT = .215;
const SMALL = .172;
/** How far she reaches when open, left of and above her seat, in drawing units (measured from the picture). */
const REACH = { width: 1340, height: 660 };
const GAP = 8;
/** From the stage's right edge, and inside the timeline's round corner. */
const EDGE = 12;
const CORNER = 14;

export function chooseSeat(room: { width: number; height: number }, cards: Box[], timeline?: Box): Seat | null {
  const corner = { end: room.width - EDGE, line: room.height, others: timeline ? [...cards, timeline] : cards };
  const tries = [
    ...(timeline ? [{ end: timeline.right - CORNER, line: timeline.top, others: cards, unit: SMALL }] : []),
    { ...corner, unit: UNIT },
    { ...corner, unit: SMALL }, // beside a timeline that ends short of a wide stage, too
  ];
  const seat = tries.find(({ end, line, others, unit }) => {
    const left = end - REACH.width * unit - GAP;
    const top = line - REACH.height * unit - GAP;
    return left >= 0 && top >= 0 && !others.some((card) => card.right > left && card.left < end && card.bottom > top && card.top < line);
  });
  return seat ? { right: Math.round(room.width - seat.end), bottom: Math.round(room.height - seat.line), unit: seat.unit } : null;
}

const HUB = ".pf-stage";
const CARDS = ".pf-card, .pf-composer, .pf-thread, .pf-empty";
const TIMELINE = ".pf-loom:not([data-leaving])";
/** The boxes cards are added to and taken from; what changes inside a card shows in its size. */
const HOLDERS = ".project-mode-stage, .pf-stage, .pf-col, .pf-slot, .pf-below";
const LOOK_MS = 100;
/** Looks without a change before she stops looking: longer than the hub takes to rearrange itself. */
const LOOKS = 7;

function cardsOf(stage: HTMLElement): HTMLElement[] {
  return [...stage.querySelectorAll<HTMLElement>(CARDS)].filter((card) => !card.closest(".pf-loom, [data-leaving]"));
}

/** Undefined while the hub is still being read from the Host. */
function readSeat(stage: HTMLElement): Seat | null | undefined {
  const hub = stage.querySelector(HUB);
  if (!hub || !stage.offsetWidth) return undefined;
  const area = stage.getBoundingClientRect();
  const scale = area.width / stage.offsetWidth || 1; // Settings can zoom the whole interface
  const box = (node: Element): Box => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return { left: (left - area.left) / scale, top: (top - area.top) / scale, right: (right - area.left) / scale, bottom: (bottom - area.top) / scale };
  };
  const timeline = hub.querySelector(TIMELINE);
  return chooseSeat({ width: area.width / scale, height: area.height / scale },
                    cardsOf(stage).map(box).filter((card) => card.right > card.left && card.bottom > card.top), timeline ? box(timeline) : undefined);
}

/** Keeps `perch` (a child of the stage) on the seat the hub leaves her; `onSeat` says whether she has one. Returns its end. */
export function keepSeat(perch: HTMLElement, onSeat: (seated: boolean) => void): () => void {
  const stage = perch.parentElement!;
  let current: string | undefined;
  let last = "";
  let size = "";
  let quiet = 0;
  let timer = 0;

  const sit = (seat: Seat | null | undefined, key: string) => {
    current = key;
    if (seat) {
      perch.style.setProperty("--seat-right", `${seat.right}px`);
      perch.style.setProperty("--seat-bottom", `${seat.bottom}px`);
      perch.style.setProperty("--seat-unit", String(seat.unit));
      delete perch.dataset.aside;
    } else perch.dataset.aside = "";
    onSeat(Boolean(seat));
  };
  const look = () => {
    timer = 0;
    const seat = readSeat(stage);
    if (seat === undefined && current === undefined) { perch.dataset.aside = ""; return; } // the hub's coming wakes her
    const key = seat ? `${seat.right} ${seat.bottom} ${seat.unit}` : "";
    const nowSize = `${stage.offsetWidth} ${stage.offsetHeight}`;
    const resized = nowSize !== size;
    size = nowSize;
    quiet = key === last ? quiet + 1 : 0;
    last = key;
    if (key === current) { if (seat) delete perch.dataset.aside; }
    else if (current === undefined || (resized && seat && current)) sit(seat, key);
    // On a busy machine a fade ends later than any timer says: she moves when she really cannot be seen.
    else if (Number(getComputedStyle(perch).opacity) > .01) perch.dataset.aside = "";
    else if (!seat || quiet) sit(seat, key); // and sits down once the cards have stopped moving
    if (quiet < LOOKS || key !== current) timer = window.setTimeout(look, LOOK_MS);
  };
  // The first look comes at once: a card may be opening right where she stands.
  const wake = () => { quiet = 0; if (!timer) timer = window.setTimeout(look, 0); };

  const sizes = new ResizeObserver(wake);
  const watched = new WeakSet<Element>();
  const watch = () => {
    for (const node of [stage, ...cardsOf(stage), ...stage.querySelectorAll(TIMELINE)]) {
      if (!watched.has(node)) { watched.add(node); sizes.observe(node); }
    }
  };
  const cards = new MutationObserver((records) => {
    if (!records.some((record) => (record.target as Element).matches(HOLDERS))) return; // text streaming into a card
    watch();
    wake();
  });
  cards.observe(stage, { childList: true, subtree: true });
  watch();
  look();
  return () => { window.clearTimeout(timer); sizes.disconnect(); cards.disconnect(); };
}
