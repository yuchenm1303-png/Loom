/* The pinwheel companion on a thread of her own (pinwheelRemote.js talks to it): there she may take the time a picture takes,
   and the page goes on under the finger meanwhile. */
import { createFigure } from './pinwheelEngine.js';

const SPOT_PX = 2, COUNT_EVERY = 10;
let figure, rests = 0, wokenAt = 0, shown, spot = [-99, 0, 0];

function make({ canvas, art, calm, restsAfter }) {
  rests = restsAfter;
  wokenAt = performance.now();
  figure = createFigure({ canvas, art, calm, awake: () => performance.now() - wokenAt < rests,
    // The disc is only there to be tapped: the page need not follow every breath of hers.
    onSpot(x, y, r) { if (Math.max(Math.abs(x - spot[0]), Math.abs(y - spot[1]), Math.abs(r - spot[2])) > SPOT_PX) postMessage({ spot: spot = [x, y, r] }); },
    onOpen(on) { postMessage({ open: on }); },
    onFade(alpha) { if (alpha !== shown) postMessage({ fade: shown = alpha }); } });
  let told = 0;
  setInterval(() => { if (figure.count.frames - told >= COUNT_EVERY) postMessage({ count: { frames: told = figure.count.frames, ms: figure.count.ms } }); }, 200);
}
const acts = {
  make,
  fit: room => figure.fit(room),
  wake() { wokenAt = performance.now(); figure.wake(); },
  stop: () => figure.stop(),
  calm: on => figure.setCalm(on),
  toggle() { wokenAt = performance.now(); figure.toggle(); },
};
self.onmessage = async ({ data: { act, value, id } }) => {
  if (!id) { acts[act](value); return; }
  try { await figure[act](value); postMessage({ done: id }); } catch (error) { postMessage({ done: id, error: String(error) }); }
};
// Up to here it runs. Whether it can draw is asked before the page gives its canvas away for good.
postMessage({ able: Boolean(new OffscreenCanvas(1, 1).getContext('webgl2')) && typeof requestAnimationFrame === 'function' });
