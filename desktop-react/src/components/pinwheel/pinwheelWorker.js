/* The pinwheel companion on a thread of her own (pinwheelRemote.js talks to it): there she may take the time a picture takes,
   and the page goes on under the finger meanwhile. */
import { createFigure } from './pinwheelEngine.js';

const SPOT_PX = 2, COUNT_EVERY = 10;
// Each picture has the phone put its whole screen together again: at rest she takes no more of them than her slow breath
// needs, and open no more than the recording she was measured from has.
const PACE = { open: 30, folded: 20 };
let figure, shown, spot = [-99, 0, 0];

function make({ canvas, art, calm }) {
  figure = createFigure({ canvas, art, calm, pace: PACE, awake: () => true,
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
  stop: () => figure.stop(),
  calm: on => figure.setCalm(on),
  toggle: () => figure.toggle(),
};
self.onmessage = async ({ data: { act, value, id } }) => {
  if (!id) { acts[act](value); return; }
  try { await figure[act](value); postMessage({ done: id }); } catch (error) { postMessage({ done: id, error: String(error) }); }
};
// Up to here it runs. Whether it can draw is asked before the page gives its canvas away for good.
postMessage({ able: Boolean(new OffscreenCanvas(1, 1).getContext('webgl2')) && typeof requestAnimationFrame === 'function' });
