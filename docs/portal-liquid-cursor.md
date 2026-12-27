# Homepage liquid cursor

The React portal and `artifacts/loom-site` use the same `PortalLiquidCursor`.
Rebuild the standalone script with `node desktop-react/scripts/build-portal-cursor.mjs`.

## The lens shader

`desktop-react/src/components/portalLiquidShader.ts` is our own GLSL, written to
a description of the wanted look and measurements of it; wg.smirel.com draws its
lens with the same. It is a glass pill over a copy of the page: the page looks
pulled in toward the rim, red and blue part company there, a thin white veil
lies over it all, and the outline is smooth. Extra samples are taken only where
the rim squeezes the page and along the outline. The standalone homepage bundle
has to be rebuilt when the shader changes; the release test checks it.

`portalLiquidOptics.ts` feeds it. The shader counts in pixels of the screen from
the top left of the captured region, so the lens looks the same on every screen
and in every region:

- `reach` says how far the rim reaches into the page, in CSS pixels. The free
  lens has 25.3.
- `fringe` (0.624) is how far red and blue come apart at the rim, in CSS pixels
  along the longer side of the captured region.

## What the lens frames

`portalLiquidMount.ts` decides on the box and on the reach:

- A control is framed as a whole, 10px larger on each side; a field with the
  `.loom-input-shell` that draws its box.
- A link or button that is nothing but words (no room beside them, background,
  border or picture) is framed around the line of words under the pointer, with
  17px beside and 14px above and below them, however wide its box is.
- A title that does not fit into the lens keeps the free lens.
- The coloured glints on the rim are the outermost pixels of what the lens frames.
  Over an icon or one line of text `rimReach` lets the rim reach as far as in the
  reference, but not past the middle of a low lens: there the words would show
  twice. Of a logo or several lines it takes only the outermost pixels, and it
  stays off a switch or checkbox.
- What a click would press comes first, also when a neighbour still holds the lens.

## Loom integration

Reading mounts use `portalLiquidMount.ts`: measure painted text one line at
a time, exclude timestamps and hidden labels, and trigger only within 5px
horizontally / 4px vertically of that text. Lines wider than 360px keep the
free lens instead of forming a ribbon. Short reading mounts reserve 24px
horizontal / 16px vertical whitespace and a 64px minimum height so the rim
does not pass through the glyphs. Layout-column whitespace never triggers a
reading mount. Explicit
`data-liquid-snap="false"` is honoured for non-actionable reading targets.
Every native button/link/input/select/textarea, summary, associated label,
actionable ARIA role, inline click handler and focusable custom control mounts
without extra markers. Disabled, inert and hidden controls are excluded.

- `portalLiquidCapture.ts` reconstructs visible DOM content into a texture.
- `portalLiquidFeel.ts` moves the lens: one position spring, stretch along the
  movement, overshoot, press, the reach of the rim, and the speed above which a
  control is passed by. The numbers are those of wg.smirel.com.
- `portalLiquidMotion.ts` handles the springs of the magnetic controls.
- The lens canvas is drawn at twice the screen density and scaled down, which
  smooths the rim; it falls back to 1x when frames stay slow.
- `PortalLiquidCursor.tsx` owns magnetic controls, click/input handling,
  capture region, uploads, lifecycle and idle sleep. Press feedback changes
  the lens geometry; it does not alter the optics.

A capture window that moves is captured again in the same frame: the canvas is
drawn at the new position, so a texture taken at the old one would show the
page from somewhere else, and the control under the cursor would read as
flickering while the lens travels. The window also follows the target's place
on the page: a page that reflows under the cursor (a font that finishes
loading, a header that grows) moves the target, and a window locked to the old
place samples the page from somewhere else.

The WebGL canvas, the capture canvas and the scratch canvas are resized
together, never one alone. The texture is made of the capture canvas, so a
capture left at a different size is painted with the wrong proportions and cut
short, and the lens then shows the control under it as a smear.

The free capture region is a 260px box. It expands
when needed to contain a large snapped control and stays allocated through
snap/release to avoid invalidating the texture every frame. The cursor is
80 × 54 CSS pixels, with 12px snap entry, 17px release and 10px target padding.
System/app reduced motion tears down the overlay and restores the native cursor.

## Validation

- `node --test desktop-react/scripts/tests/liquid-cursor-motion.test.mjs`
- `node --test desktop-react/scripts/tests/portal-release.test.mjs`
- With Vite running, `node desktop-react/scripts/tests/liquid-cursor-optics-browser.mjs`
  checks shader compilation, actual uniforms, ROI/DPR mapping and
  asymmetric texture orientation across small, wide and round lenses.
- `node desktop-react/scripts/tests/liquid-cursor-browser.mjs` checks motion,
  clicks, input, scroll, themes, reduced motion and idle sleep at 1×/2×.

Browser tests accept `LOOM_TEST_ORIGIN`, `LOOM_PLAYWRIGHT_MODULE` and
`LOOM_CHROMIUM_PATH`; set `LOOM_CURSOR_SCREENSHOT_DIR` to save visual evidence.
DOM capture remains a reconstruction, not a browser screenshot: arbitrary CSS
filters, masks and stacking contexts are not fully reproduced.
