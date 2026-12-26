/* The page's end of pinwheelWorker.js: the same controls as createPinwheel(). Null where she cannot have a thread of her own. */
import { discAt, standOn } from './pinwheelEngine.js';

const START_MS = 5000, WAKE_MS = 1000;

export async function createRemotePinwheel({ host, canvas, hit, art, calm = false, restsAfter }) {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || !canvas.transferControlToOffscreen) return null;
  let worker;
  try { worker = new Worker(new URL('./pinwheelWorker.js', import.meta.url), { type: 'module' }); } catch { return null; }
  const able = await new Promise(resolve => {
    worker.onmessage = ({ data }) => resolve(data.able === true); worker.onerror = () => resolve(false); setTimeout(resolve, START_MS, false);
  });
  if (!able) { worker.terminate(); return null; }

  let open = false, count = { frames: 0, ms: 0 }, ids = 0, wokenAt = -Infinity;
  const waiting = new Map(), say = (act, value, give) => worker.postMessage({ act, value }, give);
  const ask = (act, value) => new Promise((resolve, reject) => { waiting.set(++ids, { resolve, reject }); worker.postMessage({ act, value, id: ids }); });
  worker.onmessage = ({ data }) => {
    if (data.spot) discAt(hit, ...data.spot);
    if (data.fade !== undefined) canvas.style.opacity = data.fade;
    if (data.count) count = data.count;
    if (data.open !== undefined) { open = data.open; hit.setAttribute('aria-pressed', String(open)); }
    if (data.done) { const { resolve, reject } = waiting.get(data.done); waiting.delete(data.done); if (data.error) reject(new Error(data.error)); else resolve(); }
  };
  const offscreen = canvas.transferControlToOffscreen(), full = src => new URL(src, document.baseURI).href;
  say('make', { canvas: offscreen, art: { n56: full(art.n56), n59: full(art.n59) }, calm, restsAfter }, [offscreen]);
  return standOn({ host, hit }, {
    prepare: () => ask('prepare'),
    start: after => ask('start', after),
    fit: room => say('fit', room),
    wake() { const now = performance.now(); if (now - wokenAt > WAKE_MS) { wokenAt = now; say('wake'); } },
    hold() {}, // she is in nobody's way
    stop: () => say('stop'),
    setCalm: on => say('calm', on),
    toggle: () => say('toggle'),
    get open() { return open; },
    get count() { return count; },
  });
}
