// Mount geometry only: what the lens frames, and how much room is left between
// its rim and the text in it. Keep the optical source in portalLiquidOptics.

// The controls a field is built from. A field is never one element: a label
// names it, a shell draws the box, an input takes the keystrokes. A checkbox is
// smaller than its label, which is pressed as well: there the label is framed.
const FIELD_CONTROL_SELECTOR = "input:not([type='hidden'], [type='checkbox'], [type='radio']), textarea, select";

type MountElement = {
  dataset: { liquidLens?: string; liquidSnapPad?: string; liquidSnapMinWidth?: string; liquidSnapMinHeight?: string };
  tagName?: string;
  /** Only a label has one: the control it names. */
  control?: unknown;
  querySelectorAll(selectors: string): ArrayLike<unknown>;
};

function isFieldControl(node: unknown): boolean {
  const { tagName, type } = (node ?? {}) as { tagName?: string; type?: string };
  return tagName === "TEXTAREA" || tagName === "SELECT" || tagName === "INPUT" && type !== "checkbox" && type !== "radio";
}

/**
 * The element a mount point stands for.
 *
 * The lens frames one box, and a field offers several: the title that names
 * it, the shell that draws it, the input that takes the keystrokes. Left to
 * itself the lens picked whichever of them the pointer was nearest, so the
 * same field answered with a small lens over its text and a wide one over
 * its title. The field is the control, so every part of it resolves to that
 * control and the field shows one lens.
 */
export function mountOwner<T extends MountElement>(element: T): T {
  // A reading stop is a piece of prose; it frames itself.
  if (element.dataset.liquidLens === "read") return element;
  const wrapped = Array.from(element.querySelectorAll(FIELD_CONTROL_SELECTOR)) as T[];
  if (wrapped.length === 1) return wrapped[0];
  // A label that names a control it does not wrap (a title with an id) still
  // points at that control.
  const labelled = element.control;
  if (isFieldControl(labelled)) return labelled as T;
  return element;
}

/** The painted lines of an element's text and pictures, without the empty room around them. */
function paintedLines(element: HTMLElement, { pictures = false, skip = "" } = {}): DOMRect[] {
  const lines: DOMRect[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT | (pictures ? NodeFilter.SHOW_ELEMENT : 0));
  const range = document.createRange();
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const picture = node instanceof SVGSVGElement || node instanceof HTMLImageElement;
    if (!picture && !(node instanceof Text && node.data.trim())) continue;
    if (skip && node.parentElement?.closest(skip)) continue;
    if (!picture) range.selectNodeContents(node);
    for (const rect of Array.from(picture ? (node as Element).getClientRects() : range.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const line = lines.find(line => Math.abs(line.top - rect.top) < Math.min(line.height, rect.height) * 0.45);
      if (line) {
        const right = Math.max(line.right, rect.right);
        const bottom = Math.max(line.bottom, rect.bottom);
        line.x = Math.min(line.left, rect.left); line.y = Math.min(line.top, rect.top);
        line.width = right - line.x; line.height = bottom - line.y;
      } else lines.push(new DOMRect(rect.x, rect.y, rect.width, rect.height));
    }
  }
  range.detach();
  return lines;
}

export function readingMount(element: HTMLElement, x: number, y: number): DOMRect | null {
  const line = paintedLines(element, { skip: "time, [aria-hidden='true']" })
    .find(line => x >= line.left - 5 && x <= line.right + 5 && y >= line.top - 4 && y <= line.bottom + 4);
  if (!line) return null;
  // Long prose keeps the free lens. A snapped crop would cut words at its
  // ends, while fitting the whole line recreates the oversized ribbon.
  if (line.width > 360 || line.height > 64) return null;
  return line;
}

/**
 * Whether a control is nothing but words: no room of its own beside them, no
 * background, border or picture. The lens frames the words of such a control;
 * every other control is framed as a whole. Many a button shows its background
 * only under the pointer, but the room beside its words tells before that.
 */
export function bareWords(element: HTMLElement): boolean {
  if (!element.matches("a, button, summary, [role='link'], [role='button']") || element.querySelector("svg, img")) return false;
  const style = getComputedStyle(element);
  if (parseFloat(style.paddingLeft) > 0 && parseFloat(style.paddingRight) > 0) return false;
  const seen = (color: string) => color !== "transparent" && !/, 0\)$|\/ 0\)$/.test(color);
  return !seen(style.backgroundColor) && style.backgroundImage === "none" && style.boxShadow === "none" &&
    !(["Top", "Right", "Bottom", "Left"] as const).some(side => parseFloat(style[`border${side}Width`]) > 0 && seen(style[`border${side}Color`])) &&
    Boolean(element.textContent?.trim());
}

/** The line of a control's words that is nearest to the pointer. */
export function wordsMount(element: HTMLElement, x: number, y: number): DOMRect | null {
  const away = (line: DOMRect) => Math.hypot(Math.max(line.left - x, 0, x - line.right), Math.max(line.top - y, 0, y - line.bottom));
  return paintedLines(element).reduce<DOMRect | null>((best, line) => best && away(best) <= away(line) ? best : line, null);
}

export function mountPadding(element: HTMLElement): number {
  const requested = Number.parseFloat(element.dataset.liquidSnapPad ?? "");
  return Number.isFinite(requested) ? Math.max(4, Math.min(12, requested)) : 10;
}

export function paddedMount(element: HTMLElement, rect: DOMRect, words = false): DOMRect {
  const reading = element.dataset.liquidLens === "read";
  // Leave actual whitespace between glyphs and the original shader's rim.
  // A 34px-tall reading capsule cuts through the letterforms themselves.
  // Bare words have no room of their own; the lens brings it along.
  const padX = reading ? 24 : words ? 17 : mountPadding(element);
  const padY = reading ? 16 : words ? 14 : mountPadding(element);
  // Short links need a real optical safe area: a tightly cropped capsule
  // squeezes its lettering against the refractive rim and makes it illegible.
  // Opt-in minimums affect lens geometry only, never the DOM hit box or layout.
  const requestedWidth = Number.parseFloat(element.dataset.liquidSnapMinWidth ?? "");
  const requestedHeight = Number.parseFloat(element.dataset.liquidSnapMinHeight ?? "");
  const minimumWidth = Number.isFinite(requestedWidth) ? Math.max(38, Math.min(280, requestedWidth)) : 38;
  const minimumHeight = Number.isFinite(requestedHeight) ? Math.max(34, Math.min(120, requestedHeight)) : (reading ? 64 : 34);
  const height = Math.max(reading ? 64 : words ? 52 : 34, minimumHeight, rect.height + padY * 2);
  const width = Math.max(minimumWidth, rect.width + padX * 2, words ? height : 0);
  return new DOMRect(rect.left + (rect.width - width) / 2, rect.top + (rect.height - height) / 2,
    width, height);
}

/** Over a text that must stay readable the rim reaches so far. */
const OVER_TEXT = 6;
/** These characters fill their line; most letters of the others are only half as high. */
const CHINESE = /[\u2e80-\u9fff\uff00-\uffef]/;
/** An icon is not higher than this; of larger things the rim takes so many pixels. */
const ICON = 48, OUTERMOST = 5;
/** Higher things whose text does not fit into the lens keep the free lens. */
const TALL = 84;

type Box = { left: number; top: number; width: number; height: number };
/** Where a control's text and pictures are; `line` is false when it has none and is a picture itself. */
type Content = Box & { line?: boolean };

/** The room between the lens's edge and what is in it. */
function rimRoom(frame: Box, content: Box): number {
  const midX = frame.left + frame.width / 2, midY = frame.top + frame.height / 2;
  const half = Math.min(frame.width, frame.height) / 2;
  let room = half;
  for (const x of [content.left, content.left + content.width]) {
    for (const y of [content.top, content.top + content.height]) {
      room = Math.min(room, half - Math.hypot(
        Math.max(0, Math.abs(x - midX) - frame.width / 2 + half),
        Math.max(0, Math.abs(y - midY) - frame.height / 2 + half),
      ));
    }
  }
  return room;
}

/**
 * How far the rim bends the page, at most `most`. Its coloured glints are the
 * outermost pixels of what the lens frames, spread along it. Over an icon it
 * reaches as far as in the reference, over one line of text too, but never past
 * the middle, where the text could be read twice. A wide logo or several lines
 * come too close to the rim and would be bent as a whole: the rim takes only
 * their outermost pixels. A switch, which has to show its state, is left alone.
 */
export function rimReach(frame: Box, content: Content, most: number, text = ""): number {
  const half = Math.min(frame.width, frame.height) / 2;
  let reach: number;
  if (content.line === false) reach = rimRoom(frame, content);
  else if (content.height < ICON && content.width <= content.height * 1.1) reach = half;
  else if (content.height < frame.height * 0.56) reach = half - Math.max(4, Math.min(10, content.height * (CHINESE.test(text) ? 0.44 : 0.36)));
  else reach = rimRoom(frame, content) + OUTERMOST;
  return Math.max(OVER_TEXT, Math.min(most, reach));
}

/** Where a control's text and pictures are. */
export function mountContent(element: HTMLElement): Content {
  const { left, top, width, height } = element.getBoundingClientRect();
  if (isFieldControl(element)) {
    const style = getComputedStyle(element);
    const start = parseFloat(style.paddingLeft), line = Math.min(height, parseFloat(style.fontSize) * 1.35);
    return {
      left: left + start, top: top + (height - line) / 2,
      width: Math.max(0, width - start - parseFloat(style.paddingRight)), height: line,
    };
  }
  const lines = paintedLines(element, { pictures: true });
  if (!lines.length) return { left, top, width, height, line: false };
  const x = Math.min(...lines.map(line => line.left)), y = Math.min(...lines.map(line => line.top));
  return {
    left: x, top: y,
    width: Math.max(...lines.map(line => line.right)) - x, height: Math.max(...lines.map(line => line.bottom)) - y,
  };
}

/** The box of a control that is framed as a whole. The box of a field is drawn by the shell around it. */
export function wholeMount(element: HTMLElement): DOMRect | null {
  const box = isFieldControl(element) ? element.closest<HTMLElement>(".loom-input-shell") ?? element : element;
  const rect = box.getBoundingClientRect();
  return rect.height > TALL && rimRoom(paddedMount(element, rect), mountContent(element)) < 0 ? null : rect;
}
