/* The pinwheel companion: a sticker set that sits on the composer's top edge. A tap on the disc throws the pinwheel open,
   another folds it. It is ornament: it stands for nothing in the app.

   The motion was measured frame by frame (pinwheelTracks.js, 30 samples a second) and is played back through springs;
   the figure is drawn as curves (pinwheelFigure.js), baked once into layers, and only her hair bends. Everything lands on
   one canvas. PinwheelCompanion.tsx decides where that canvas stands; pinwheel.css how large it is.

   createFigure() needs nothing of the page, so that on the phone she can have a thread of her own (pinwheelWorker.js).
   createPinwheel() is her on the page's thread. Both are put on the page by standOn(). */
import { LAYERS, TRACKS } from './pinwheelTracks.js';
import { paintGirl } from './pinwheelFigure.js';

const blank = () => typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
const picture = src => { if (typeof Image === 'undefined') return fetch(src).then(r => r.blob()).then(b => createImageBitmap(b)); const i = new Image(); i.src = src; return i.decode().then(() => i); };

/* Nothing is drawn before start(), and that needs a fit(). `awake` says whether anybody may be looking: asked while she is at
   rest. `onSpot` hears where her disc is, `onOpen` whether she is open, `onFade` how much of her is to be seen. */
export function createFigure({ canvas, art, calm = false, awake, onSpot, onOpen, onFade }) {
let shown = -1, spot = [0, 0, 0];
const mix = (a, b, t) => a + (b - a) * t, clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v)), ease = t => t * t * (3 - 2 * t);
const rnd = (a, b) => a + Math.random() * (b - a), pick = a => a[Math.random() * a.length | 0];
const IMG = {};
const load = (n, src) => picture(src).then(i => { IMG[n] = i; });
const ready = Promise.all([load('n56', art.n56), load('n59', art.n59)]);

/* ---------- measured motion ---------- */
// OPEN and IDLE clocks run on the recording's own seconds, then loop a steady stretch with a soft join.
const LOOP = { open: [6.6, 10.95], idle: [1.6, 4.35] }, JOIN = .5;
const cub = (a, b, c, d, f) => b + .5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
function raw(n, t) { const T = TRACKS[n].t, m = T.length - 1, x = clamp(t * 30 - TRACKS[n].a, 0, m), i = Math.min(m - 1, Math.floor(x)), f = x - i, a = T[Math.max(0, i - 1)], b = T[i], q = T[i + 1], d = T[Math.min(m, i + 2)];
  return b.map ? b.map((v, j) => cub(a[j], v, q[j], d[j], f)) : cub(a, b, q, d, f); }
function wrap(t, which) { const [a, b] = LOOP[which], P = b - a; if (t < b - JOIN) return [t, t, 0]; const u = (t - (b - JOIN)) % P; return u < JOIN ? [b - JOIN + u, a - JOIN + u, ease(u / JOIN)] : [a - JOIN + u, 0, 0]; }
function at(n, t, which) { const [x, y, f] = wrap(t, which), p = raw(n, x); if (!f) return p; const q = raw(n, y); return p.map((v, i) => mix(v, q[i], f)); }

class Spring { constructor(v, w, z) { this.v = this.to = v; this.s = 0; this.w = w; this.z = z; }
  step(dt) { this.s += (this.w * this.w * (this.to - this.v) - 2 * this.z * this.w * this.s) * dt; this.v += this.s * dt; }
  snap(v) { this.v = this.to = v; this.s = 0; } }
const S = { on: false, t: 0, lift: new Spring(0, 19, .72), petal: new Spring(0, 21, .58), jag: new Spring(1, 20, .7), lit: new Spring(0, 40, 1), tag: new Spring(0, 17, .62), pop: new Spring(0, 24, .32), flare: new Spring(0, 15, .42),
  spin: 0, burst: 0, wait: 0, n: 56, alpha: 1, alphaTo: 1, clock: 0 };
const PROPS = [['c1', .05, 60, 330], ['c2', .08, 120, 220], ['c3', .11, 150, 200], ['star', .06, 40, 420], ['ball1', .1, 80, 200], ['fan', .02, -30, 560], ['c4', .05, 170, 260], ['ball2', .09, 60, 220]];
const Q = {}; for (const [n, wait, dx, dy] of PROPS) Q[n] = { wait, dx, dy, q: new Spring(0, 27, .46), goal: 0, left: 0 };
const OPEN0 = 4.55, IDLE0 = .58;
function set(on) {
  if (S.on === on) return; if (!on) S.o0 = clockOpen(); S.on = on; S.t = 0; carry();
  S.lift.to = S.tag.to = +on; if (on) S.lit.to = 1; S.dim = on ? 0 : .2; S.jag.to = +!on; S.wait = .1; if (on) S.lit.snap(1);
  for (const p of Object.values(Q)) { p.goal = +on; p.left = on ? p.wait * .6 + .05 : p.wait * .3; }
  onOpen(on); wake();
  if (calm) settle(); else S.burst = on ? .13 : .16;
}
function settle() { S.lit.to = +S.on; S.dim = 0; for (const k of ['lift', 'tag', 'lit', 'jag']) S[k].snap(S[k].to); S.petal.snap(+S.on); S.flare.snap(0); S.pop.snap(0); S.wait = S.burst = 0; bits = []; REST.fill(0); PUSH.fill(0); LIVE = score(); J.on = false; for (const p of Object.values(Q)) { p.q.snap(p.goal); p.left = 0; } }
const clockOpen = () => calm ? 5.4 : OPEN0 + S.t, clockIdle = () => calm ? 2.6 : IDLE0 + S.t;
/* The recording already holds the whole performance: wind-up, whip, overshoot, squash. LIVE is what is shown:
   the recorded value plus REST, whatever was left over when a click cut in, which springs away. */
const N = { rig: 0, hub: 20, bubble: 25, petal: 30 };
const score = () => S.on ? [...at('rig', clockOpen(), 'open'), ...at('hub', clockOpen(), 'open'), ...at('bubble', clockOpen(), 'open'), ...at('petal', clockOpen(), 'open')]
  : [...at('rig0', clockIdle(), 'idle'), ...at('hub0', clockIdle(), 'idle'), ...at('bubble0', clockIdle(), 'idle'), ...at('petal0', clockIdle(), 'idle')];
const FEEL = Array.from({ length: 31 }, (_, i) => i < 3 ? [15, .5] : i < 5 ? [19, .3] : i < 7 ? [8, .28] : i < 13 ? [11, .28] : i < 16 ? [13, .45] : i < 20 ? [12, .3] : i < 25 ? [16, .5] : i < 30 ? [15, .5] : [22, .55]);
let LIVE = null, PACE = new Array(31).fill(0), REST = new Array(31).fill(0), PUSH = new Array(31).fill(0);
function carry() { if (!LIVE) return; if (calm) { REST.fill(0); PUSH.fill(0); LIVE = score(); return; } const a = score(); S.t = .008; const b = score(); S.t = 0; a.forEach((v, i) => { REST[i] = LIVE[i] - v; PUSH[i] = (PACE[i] - (b[i] - v) / .008) * .35; }); }
function perform(dt) { const a = score(); if (!LIVE) { LIVE = a; return; }
  for (let i = 0; i < 31; i++) { const [w, z] = FEEL[i]; PUSH[i] += (-w * w * REST[i] - 2 * z * w * PUSH[i]) * dt; REST[i] += PUSH[i] * dt; const v = a[i] + REST[i]; PACE[i] += ((v - LIVE[i]) / dt - PACE[i]) * Math.min(1, dt * 60); LIVE[i] = v; } }
function step(dt) {
  S.t += dt; S.clock += dt; S.flare.to = S.on && S.t > .04 && S.t < .42 ? 1 : 0;
  if (S.wait > 0 && (S.wait -= dt) <= 0) S.petal.to = +S.on;
  for (const k of ['lift', 'petal', 'jag', 'lit', 'tag', 'pop', 'flare']) S[k].step(dt);
  for (const p of Object.values(Q)) { if ((p.left -= dt) <= 0) p.q.to = p.goal; p.q.step(dt); }
  if (dt > 1e-5) { perform(dt); for (let k = 0; k < 3; k++) jelly(dt / 3); }
  if (S.dim > 0 && (S.dim -= dt) <= 0) S.lit.to = 0;
  if (S.burst > 0 && (S.burst -= dt) <= 0) burst(S.on ? 1 : .7);
  // blades: measured rate once settled, a fast launch before that
  if (S.on) { const o = clockOpen(), x = wrap(o, 'open')[0]; S.spin += o < 5.05 ? dt * mix(16, 8, clamp((o - 4.7) / .35)) : clamp((raw('wheel', x + .05) - raw('wheel', x - .05)) / .1, 1.5, 11) * dt; } else S.spin += dt * 7 * Math.exp(-S.t * 7);
  S.alpha += clamp(S.alphaTo - S.alpha, -dt / .1, dt / .1);
}

/* ---------- drawing ---------- */
let c = canvas.getContext('2d'); // swapped while a layer is being painted
let W = 1, H = 1, D = 1, K = .215, OX = 0, OY = 0;
const put = (n, k = 6) => c.drawImage(IMG[n], LAYERS[n][0], LAYERS[n][1], (IMG[n].naturalWidth || IMG[n].width) / k, (IMG[n].naturalHeight || IMG[n].height) / k);
const move = (p, ox, oy, dx = 0, dy = 0) => { c.translate(ox + p[0] + dx, oy + p[1] + dy); c.rotate(p[2]); c.scale(1 + p[3], 1 + p[3]); c.translate(-ox, -oy); };
// sticker corners are rounded
const round = (s, r) => { const n = s.split(' ').map(Number), P = []; for (let i = 0; i < n.length; i += 2) P.push([n[i], n[i + 1]]); const p = new Path2D(), m = P.length, a = P[m - 1], b = P[0]; p.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2); P.forEach((q, i) => { const k = P[(i + 1) % m]; p.arcTo(...q, ...k, Math.min(r, Math.hypot(k[0] - q[0], k[1] - q[1]) / 3)); }); p.closePath(); return p; };
const poly = (s, fill, line, w) => { const p = round(s, fill === CREAM ? 13 : 3); c.lineJoin = 'round'; if (line) { c.strokeStyle = line; c.lineWidth = w; c.stroke(p); } if (fill) { c.fillStyle = fill; c.fill(p); } };
const INK = '#17100f', CREAM = '#fdf3e8';
function dots(color, a, r) { const k = blank(); k.width = k.height = 26; const g = k.getContext('2d'); g.fillStyle = color; g.globalAlpha = a; for (const [x, y] of [[6, 6], [19, 19]]) { g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); } return c.createPattern(k, 'repeat'); }
const NAVYDOT = dots('#0d1238', .6, 3.4), REDDOT = dots('#1f1450', .55, 3.6);
/* ---------- every geometric piece is drawn as vectors, then kept at screen resolution ---------- */
let SPR = {};
const piece = n => { const [x, y, X, Y] = LAYERS[n], pad = 8; let s = SPR[n]; if (!s) { s = SPR[n] = blank(); const k = Math.min(6, K * D * 1.6); s.width = Math.ceil((X - x + pad * 2) * k); s.height = Math.ceil((Y - y + pad * 2) * k); const old = c; c = s.getContext('2d'); c.scale(k, k); c.translate(pad - x, pad - y); ART[n](); c = old; s.k = k; }
  c.drawImage(s, x - pad, y - pad, s.width / s.k, s.height / s.k); };
const fillp = (s, f, r = 3) => { c.fillStyle = f; c.fill(round(s, r)); };
const rimmed = (s, r = 12, w = 7) => { const p = round(s, r); c.lineJoin = 'round'; c.strokeStyle = INK; c.lineWidth = w; c.stroke(p); c.fillStyle = CREAM; c.fill(p); };
const speck = (path, color, x0, y0, x1, y1, step, r0) => { c.save(); c.clip(path); c.fillStyle = color; const n = Math.hypot(x1 - x0, y1 - y0); for (let y = -300, j = 0; y < 760; y += step, j++) for (let x = (j % 2) * step - 300; x < 1200; x += step * 2) { const u = ((x - x0) * (x1 - x0) + (y - y0) * (y1 - y0)) / n / n; if (u <= 0) continue; c.beginPath(); c.arc(x, y, r0 * Math.min(1, u), 0, 7); c.fill(); } c.restore(); };
const lin = (x0, y0, x1, y1, a, b) => { const g = c.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, a); g.addColorStop(1, b); return g; };
function star2(s, ow, mw) { const p = round(s, 5); c.lineJoin = 'round'; c.strokeStyle = '#a84f26'; c.lineWidth = 5; c.stroke(p); c.fillStyle = '#ffd98c'; c.fill(p); c.save(); c.clip(p); c.strokeStyle = '#ffba45'; c.lineWidth = (ow + mw) * 2; c.stroke(p); c.strokeStyle = '#e8885a'; c.lineWidth = ow * 2; c.stroke(p); c.restore(); }
function tri(p, w, fill, line, lw) { c.lineJoin = 'round'; const q = new Path2D('M' + p + 'Z'); c.strokeStyle = line; c.lineWidth = w + lw; c.stroke(q); c.strokeStyle = c.fillStyle = fill; c.lineWidth = w; c.stroke(q); c.fill(q); }
const disc = (r, f) => { c.fillStyle = f; c.beginPath(); c.arc(0, 0, r, 0, 7); c.fill(); };
const ART = {
  c1() { rimmed('335 268 345 261 360 266 424 404 427 430 411 512 402 525 383 529 273 494 190 372 191 356 214 343 240 339 287 336 308 305');
    fillp('213 369 232 358 262 353 299 354 313 325 333 296 342 291 352 295 409 405 411 425 395 508 384 515 292 490', '#5a1015', 8);
    fillp('224 373 247 363 280 360 302 363 313 375 378 507 297 485', lin(250, 360, 340, 500, '#c5181c', '#a91319')); fillp('308 358 320 329 342 298 402 406 404 425 388 504', lin(340, 300, 390, 500, '#54101a', '#470b0e'));
    fillp('277 387 322 424 299 420 289 446', '#7d1014', 2); fillp('333 349 371 381 352 378 345 411', '#35080b', 2);
    speck(round('224 373 302 363 378 507 297 485', 3), 'rgba(232,62,58,.55)', 300, 420, 340, 500, 6.5, 3); speck(round('308 358 342 298 402 406 404 425 388 504', 3), 'rgba(140,34,38,.6)', 365, 400, 395, 500, 6.5, 3); },
  c4() { rimmed('929 112 936 101 982 100 998 107 1013 121 1037 98 1056 90 1090 81 1102 89 1102 106 1088 258 1033 318 1014 318 951 254 944 236'); c.save(); c.clip(round('929 112 936 101 982 100 998 107 1013 121 1037 98 1056 90 1090 81 1102 89 1102 106', 12)); c.fillStyle = '#ddd6d0'; c.fill(new Path2D('M929 100L982 100L1013 121L1037 98L1102 80L1102 92L1040 112L1013 134L982 112L929 112Z')); c.restore();
    fillp('949 124 957 117 985 121 1003 130 1014 145 1030 126 1050 112 1075 104 1086 107 1074 245 1032 291 1026 295 1018 293 970 245 963 215', '#4c0d10', 7);
    fillp('957 126 985 128 1003 138 1012 151 1022 288 976 243 968 207', lin(980, 125, 1000, 285, '#a81409', '#9a0f08')); fillp('1018 151 1033 133 1056 118 1079 111 1068 242 1027 287', lin(1050, 110, 1040, 285, '#4d0d09', '#3d0906'));
    fillp('991 160 1009 208 990 197 976 209', '#780c06', 2); fillp('1045 155 1059 203 1043 193 1030 204', '#2c0705', 2);
    speck(round('957 126 1003 138 1012 151 1022 288 976 243 968 207', 3), 'rgba(222,48,30,.55)', 985, 215, 1005, 285, 6.5, 3); speck(round('1018 151 1079 111 1068 242 1027 287', 3), 'rgba(120,24,18,.7)', 1050, 190, 1040, 280, 6.5, 3); },
  c2() { rimmed('172 568 178 555 196 543 216 538 250 537 258 520 278 493 297 487 320 494 348 509 387 588 354 690 272 690 206 620');
    fillp('191 573 201 562 230 556 262 556 275 530 302 498 313 500 362 590 367 612 347 678 316 681 282 678', '#5a1220', 8);
    fillp('201 575 232 565 263 564 273 570 340 672 312 675 286 672', lin(230, 565, 310, 675, '#1d2661', '#171d4e')); fillp('271 560 282 534 305 508 354 595 359 614 341 670', lin(300, 510, 340, 670, '#131a48', '#0e1338')); speck(round('201 575 273 570 340 672 286 672', 3), 'rgba(70,86,170,.35)', 260, 610, 300, 670, 6.5, 2.8); },
  c3() { rimmed('69 612 70 602 85 589 103 584 109 570 122 552 130 548 156 548 170 565 203 607 200 625 198 662 187 674 122 676 113 668 72 631');
    fillp('86 613 95 605 118 599 124 578 137 566 146 567 182 606 185 620 181 655 175 660 138 660 88 621', '#561016', 6); fillp('93 613 112 607 125 607 170 654 141 653', '#371311'); fillp('126 601 131 581 141 573 176 612 178 638 174 652', lin(140, 570, 175, 650, '#742020', '#5f1718')); speck(round('126 601 141 573 176 612 178 638 174 652', 3), 'rgba(160,60,56,.5)', 145, 600, 170, 650, 5.5, 2.4); },
  star() { star2('503 346 516 347 572 461 655 478 604 548 622 645 530 596 440 640 468 566 414 552 450 534 495 499', 17, 13); star2('423 478 430 478 455 539 527 579 480 614 449 686 431 660 358 677 419 617', 12, 10);
    speck(round('423 478 430 478 455 539 527 579 480 614 449 686 431 660 358 677 419 617', 5), 'rgba(255,236,176,.8)', 440, 600, 400, 660, 6, 2.2); },
  hub() { disc(102, '#74401a'); disc(98.6, '#f8c37e'); disc(88, '#ab3136'); disc(82.5, '#8f1b20'); tri('-44 -37L-4 0L-38 45', 14, '#fde39c', '#c9772d', 10); tri('15 -42L58 -1L21 46', 14, '#fde39c', '#c9772d', 10); },
  hub0() { disc(102, '#352d33'); disc(98.2, '#f9f3f2'); disc(89, '#bd3437'); disc(84, '#a42528'); tri('-45 -23L-9 0L-35 38', 12, '#d2d2d3', '#43333a', 8); tri('3 -41L49 -9L15 38', 12, '#d2d2d3', '#43333a', 8); },
  rod() { const p = new Path2D(); p.roundRect(-12.5, 60, 25.5, 260, 5); c.strokeStyle = '#26110c'; c.lineWidth = 6; c.stroke(p); c.fillStyle = '#8d2f17'; c.fill(p); c.save(); c.clip(p); c.fillStyle = '#ab4d27'; c.fill(new Path2D('M-20 60H20V192L-20 209Z')); c.fillStyle = 'rgba(255,190,130,.16)'; c.fillRect(5, 60, 5, 135); c.restore(); },
  blades() { c.lineJoin = 'round'; const q = new Path2D('M21 -246L129 -116L86 12L0 12Z'), each = f => { for (let i = 0; i < 4; i++) { c.save(); c.rotate(i * Math.PI / 2); f(i); c.restore(); } };
    each(() => { c.strokeStyle = INK; c.lineWidth = 43; c.stroke(q); }); each(() => { c.strokeStyle = c.fillStyle = '#fff'; c.lineWidth = 36; c.stroke(q); c.fill(q); });
    each(i => { const [m, d, l] = [['#2546a6', '#1b2f7c', '#325bd0'], ['#a91c2b', '#701019', '#de2538'], ['#e79c3b', '#b97529', '#f8c163'], ['#51b05a', '#358840', '#88d57c']][i]; c.fillStyle = m; c.fill(q); c.save(); c.clip(q); c.fillStyle = l; c.fill(new Path2D('M129 -116L72 -84L40 0L90 20Z')); speck(q, l + '88', 60, -150, 40, -70, 7, 2.6); c.strokeStyle = d; c.lineWidth = 13; c.stroke(q); c.restore(); }); },
  bubble() { rimmed('250 134 254 121 303 98 432 99 480 121 485 131 476 181 468 193 446 203 439 215 437 231 428 239 417 236 398 217 295 214 288 208', 9); fillp('398 200 437 200 431 230 424 228', '#d22b20', 3); } };
const shape = d => new Path2D('M' + d + 'Z');
const dotted = (d, base, pat, y0, y1) => { const p = shape(d); c.fillStyle = base; c.fill(p); c.save(); c.clip(p); const g = c.globalAlpha; c.globalAlpha = g * .75; c.fillStyle = pat; c.fillRect(0, y0, 1400, y1 - y0); c.restore(); };
function fan() { // blue shard behind the sticker, red shard in front of it, both ending on the stage
  poly('850 300 893 225 888 178 905 166 942 180 1010 245 1074 306 1132 276 1150 282 1184 470 1230 1000 850 1000', CREAM, INK, 5);
  poly('872 300 907 246 921 300 950 440 880 480', '#6b1116');
  dotted('912 193 1000 268 1070 336 1132 306 1160 476 1204 1000 975 1000 935 300', '#17225c', NAVYDOT, 300, 1000);
}
function shard(p) { // the last step down on the right, the mirror of the red one on the left. Its foot stays behind the composer: it only leans when the pinwheel moves
  const lean = calm ? 0 : clamp(S.lift.s * .011, -.1, .1) + .01 * Math.sin(S.clock * 1.3);
  c.save(); c.translate(1180, 860 + mix(26, 0, p)); c.rotate(lean); c.translate(-1180, -860);
  poly('1066 1000 1106 610 1130 508 1148 498 1186 548 1226 532 1242 542 1290 1000', CREAM, INK, 5);
  poly('1092 1000 1130 614 1149 537 1184 584 1198 1000', '#c3161b'); poly('1184 584 1224 566 1264 1000 1196 1000', '#7a1015');
  dotted('1112 800 1130 614 1149 537 1184 584 1192 800', 'transparent', REDDOT, 640, 800); c.restore();
}
function ball(x, y, tilt, t) { // beach ball that rolls a little
  c.save(); c.translate(x, y); c.rotate(tilt + Math.sin(t * 1.4) * .12); const r = 47, off = .35 + Math.sin(t * 1.1) * .16;
  c.fillStyle = '#f6e6d2'; c.beginPath(); c.arc(0, 0, r, 0, 7); c.fill(); c.save(); c.clip(); c.fillStyle = '#9c140f';
  const side = l => { const s = Math.sin(clamp(l, -Math.PI / 2, Math.PI / 2)); return s * r; };
  for (let k = -3; k < 4; k++) { const a = side(k * .785 + off), b = side(k * .785 + off + .39); if (a === b) continue; c.beginPath(); c.ellipse(0, 0, Math.abs(a), r, 0, -Math.PI / 2, Math.PI / 2, a < 0); c.ellipse(0, 0, Math.abs(b), r, 0, Math.PI / 2, -Math.PI / 2, b >= 0); c.fill(); }
  c.restore(); c.strokeStyle = INK; c.lineWidth = 3.5; c.beginPath(); c.arc(0, 0, r, 0, 7); c.stroke(); c.restore();
}
/* The figure is a stack of stiff drawings, back to front. Only the two hair layers bend, and they bend from the root like a strip,
   so the face, the chin, the bow and the ornaments always keep their drawn shape. Boxes are quarter-pixels. */
const PIECE = { // each ornament and the points that carry it
  crown: { box: [1560, 160, 2180, 740], at: [[1800, 510], [1640, 480], [1960, 590], [1786, 300], [2010, 330], [2090, 560]] },
  wingR: { box: [2060, 690, 2470, 1200], at: [[2130, 1000], [2230, 760], [2420, 920], [2330, 1070], [2180, 900]] }, petR1: { box: [2080, 1050, 2510, 1350], at: [[2160, 1290], [2430, 1110], [2460, 1260], [2300, 1220]] }, petR2: { box: [2160, 1310, 2520, 1530], at: [[2220, 1390], [2460, 1370], [2430, 1480], [2330, 1420]] },
  wingL: { box: [990, 280, 1330, 800], at: [[1250, 330], [1040, 370], [1060, 560], [1150, 720], [1160, 480]] }, petL1: { box: [740, 540, 1090, 940], at: [[1010, 870], [910, 600], [800, 710], [940, 740]] }, petL2: { box: [660, 760, 1000, 1010], at: [[930, 950], [720, 800], [700, 910], [820, 890]] } };
const FLAT = { torso: [1030, 1160, 1820, 2100], arm: [940, 860, 1260, 1520], face: [1240, 720, 1940, 1470], blush: [1320, 1040, 1830, 1390], bow: [1310, 1320, 1620, 1660] }, HAIR = { back: [410, 480, 1900, 2100], front: [960, 480, 2190, 2100] };
const RIMMED = [...Object.keys(PIECE), 'back', 'front'], STACK = [...Object.keys(PIECE), 'back', 'torso', 'arm', 'face', 'blush', 'bow', 'front'], WHITE = 94, BLACK = 109, BOX = {};
for (const [n, b] of [...Object.entries(PIECE).map(([n, p]) => [n, p.box]), ...Object.entries(FLAT), ...Object.entries(HAIR)]) { const m = RIMMED.includes(n) ? BLACK + 8 : 0; BOX[n] = [b[0] - m, b[1] - m, b[2] + m, b[3] + (HAIR[n] ? 0 : m)]; }
for (const p of Object.values(PIECE)) { p.at = p.at.map(q => [q[0] / 4, q[1] / 4]); p.c = [0, 1].map(d => p.at.reduce((a, q) => a + q[d], 0) / p.at.length); }
let painted = 0;
// Baked for the larger of her usual sizes, whichever comes first, so that changing between them never bakes again.
const sharp = () => clamp(Math.max(K, .215) * D * 2.4, 1.4, 6);
function paintParts() { painted = sharp(); const make = (id, n, s, rim) => { const [x0, y0, x1, y1] = BOX[n], k = IMG[id] = blank(); k.width = Math.round((x1 - x0) * s); k.height = Math.round((y1 - y0) * s); const q = k.getContext('2d'); q.scale(k.width / (x1 - x0), k.height / (y1 - y0)); q.translate(-x0, -y0); paintGirl(q, n, rim); };
  for (const n of STACK) make(n, n, painted / 4); for (const n of RIMMED) { const s = painted / 4; make(n + '+', n, s, { w: BLACK, col: '#1b1418' }); make(n + '-', n, s, { w: WHITE, col: '#ffffff' }); } }
function stiff(n) { // the stiff move closest to how the recording carried those points: [a, b, c, d, e, f]
  const p = PIECE[n], to = p.at.map(q => bend(RIG.girl, q[0], q[1])), m = [0, 1].map(d => to.reduce((a, q) => a + q[d], 0) / to.length); let s = 0, k = 0; to.forEach((q, i) => { const x = p.at[i][0] - p.c[0], y = p.at[i][1] - p.c[1], X = q[0] - m[0], Y = q[1] - m[1]; k += x * X + y * Y; s += x * Y - y * X; });
  const h = Math.hypot(s, k) || 1, a = k / h, b = s / h; return [a, b, -b, a, m[0] - a * p.c[0] + b * p.c[1], m[1] - b * p.c[0] - a * p.c[1]]; }
/* ---------- how things trail behind the head ---------- */
// at = root, to = tip, both in layer pixels; a = half-angle it covers, w/z = spring, max = largest swing, air = idle flutter
const RIG = {
  girl: { neck: [414, 314], face: [412, 266], parts: [
    { n: 'tail', at: [326, 240], to: [69, 376], a: .5, r: [30, 260], w: 8.5, z: .3, max: .2, air: .035, ph: 2.2 },
    { n: 'tip', at: [219, 304], to: [44, 389], a: .75, r: [15, 170], w: 6.5, z: .26, max: .22, air: .05, ph: 3.1, by: 'tail' },
    { n: 'wingL', big: 0.34, at: [306, 219], to: [189, 206], a: .42, r: [25, 115], w: 13, z: .24, max: .2, air: -.07, ph: .3 },
    { n: 'earL', big: 0.22, at: [320, 182], to: [276, 112], a: .5, r: [12, 75], w: 16, z: .24, max: .16, air: -.045, ph: .7 },
    { n: 'crown', big: 0.16, at: [452, 142], to: [519, 44], a: .8, r: [14, 115], w: 17, z: .26, max: .11, air: .02, ph: 1.1 },
    { n: 'wingR', big: 0.34, at: [522, 236], to: [604, 282], a: .85, r: [14, 95], w: 12, z: .24, max: .2, air: .075, ph: 0 },
    { n: 'lock', at: [506, 214], to: [502, 410], a: .22, r: [40, 190], w: 8, z: .3, max: .1, air: .022, ph: 1.7 },
    { n: 'body', at: [409, 304], to: [404, 410], a: .75, r: [25, 120], w: 10, z: .5, max: .13, air: .012, ph: 1.4 }] } };
const smooth = (a, b, v) => ease(clamp((v - a) / (b - a)));
for (const r of Object.values(RIG)) for (const q of r.parts) { const x = q.to[0] - q.at[0], y = q.to[1] - q.at[1]; q.len = Math.hypot(x, y); q.dir = Math.atan2(y, x); q.x = q.y = q.g = q.vx = q.vy = q.vg = q.th = 0; }
const reach = (q, x, y) => { x -= q.at[0]; y -= q.at[1]; const d = Math.hypot(x, y), f = Math.atan2(Math.sin(Math.atan2(y, x) - q.dir), Math.cos(Math.atan2(y, x) - q.dir)) / q.a; return smooth(q.r[0], q.r[1], d) * Math.exp(-f * f); };
function bend(rig, x, y) { // where the recording carried a point at the head's edge, in layer pixels: only the ornaments ask
  const q = LIVE, t = calm ? 0 : S.clock; let ox = 0, oy = 0, R = 0, L = 0;
  rig.parts.forEach((p, i) => { const w = reach(p, x, y); if (w < .002) return; if (i === 5) R = w; else if (i === 2 || i === 3) L += w;
    const a = q[5 + i] * 1.35 + (t ? p.air * .4 * Math.sin(t * 3.1 + p.ph) : 0), s = Math.sin(a), k = 1 - Math.cos(a), X = x - p.at[0], Y = y - p.at[1]; ox += w * (-Y * s - X * k); oy += w * (X * s - Y * k); });
  L = Math.min(L, 1); const Y1 = calm ? 0 : J.yaw.v, N1 = calm ? 0 : J.nod.v; ox -= Y1 * (R + L) * 5; oy += (R - L) * Y1 * 4 - N1 * (R + L) * 3; // far things slide against the turn of the face
  return head(x + ox + R * q[16] + L * q[18], y + oy + R * q[17] + L * q[19]);
}
const head = (x, y) => [x + (x - 414) * LIVE[3], y - (410 - y) * LIVE[4]]; // the whole head breathes as one, a few percent at most
const mul = ([a, b, c, d, e, f], x, y) => [a * x + c * y + e, b * x + d * y + f];
// a lock of hair: still at the root, curving more and more towards the tip, never stretched. root, unit direction, length
const cap = (v, m) => m * Math.tanh(v / m), LOCKS = { tail: [330, 200, -.829, .559, 342], left: [298, 238, -.1, .995, 270], right: [500, 232, 0, 1, 274] };
const HANG = { tail: 0, tip: 0, left: 0, right: 0 };
function hang() { const q = LIVE, t = S.clock, w = calm ? 0 : 1; HANG.tail = cap(q[5] * 1.7, .3) + w * .022 * Math.sin(t * 2.3 + 2.2); HANG.tip = cap(q[6] * 1.5, .26) + w * .04 * Math.sin(t * 2.3 + 1.1);
  HANG.left = cap(J.lock.v, .2) + w * .018 * Math.sin(t * 2.1 + .6); HANG.right = cap(q[11] * 3, .22) + w * .016 * Math.sin(t * 2.1 + 1.7); }
function curl([rx, ry, dx, dy, len], A, B, x, y) { const X = x - rx, Y = y - ry, s = X * dx + Y * dy; if (s <= 0) return [x, y]; const e = -X * dy + Y * dx, u = Math.max(0, s - len * .4), l = len * .6, th = A * s / len + B * u / l, n = A * s * s / (2 * len) + B * u * u / (2 * l), back = 2 / 3 * n * n / s, cs = Math.cos(th), sn = Math.sin(th);
  const p = s - back - e * sn, r = n + e * cs; return [rx + dx * p - dy * r, ry + dy * p + dx * r]; }
const FALL = { back: (x, y) => head(...curl(LOCKS.tail, HANG.tail, HANG.tip, x, y)), front: (x, y) => { const w = smooth(335, 400, x), a = w < 1 ? curl(LOCKS.left, HANG.left, 0, x, y) : [0, 0], b = w > 0 ? curl(LOCKS.right, HANG.right, 0, x, y) : [0, 0]; return head(a[0] * (1 - w) + b[0] * w, a[1] * (1 - w) + b[1] * w); } };
const SLIDE = [0, 0]; // eyes, mouth and blush glide over the face as it turns
function poses() { // one stiff move per layer
  const q = LIVE, w = calm ? 0 : 1, H = [1 + q[3], 0, 0, 1 + q[4], -414 * q[3], -410 * q[4]], a = q[12] + w * .008 * Math.sin(S.clock * 2 + 1.4), cs = Math.cos(a), sn = Math.sin(a), nx = 402, ny = 338, T = [cs * H[0], sn * H[3], -sn * H[0], cs * H[3], 0, 0], o = head(nx, ny);
  T[4] = o[0] - T[0] * nx - T[2] * ny; T[5] = o[1] - T[1] * nx - T[3] * ny; SLIDE[0] = w * (J.yaw.v * 3.4 + q[14] * .6); SLIDE[1] = w * (J.nod.v * 2.6 + q[15] * .6);
  const M = { torso: T, bow: T, arm: H, face: H, blush: [H[0], 0, 0, H[3], H[4] + SLIDE[0], H[5] + SLIDE[1]], back: H, front: H }; for (const n in PIECE) M[n] = stiff(n); hang(); return M;
}
const soft = (() => { // all layers go through one WebGL canvas and land on the page as one picture
  const cv = blank(), g = cv.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true }); if (!g) return null;
  const sh = (t, s) => { const k = g.createShader(t); g.shaderSource(k, s); g.compileShader(k); return k; }, P = g.createProgram();
  g.attachShader(P, sh(g.VERTEX_SHADER, '#version 300 es\nin vec2 p;in vec2 u;uniform vec3 a;uniform vec3 b;out vec2 v;void main(){v=u;vec3 q=vec3(p,1.);gl_Position=vec4(dot(a,q),dot(b,q),0.,1.);}'));
  g.attachShader(P, sh(g.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;in vec2 v;uniform sampler2D t;out vec4 o;void main(){o=texture(t,v,-.4);}'));
  g.linkProgram(P); if (!g.getProgramParameter(P, g.LINK_STATUS)) return null; g.useProgram(P);
  const TEX = {}, pos = g.createBuffer(), A = g.getAttribLocation(P, 'p'), U = g.getAttribLocation(P, 'u'), ua = g.getUniformLocation(P, 'a'), ub = g.getUniformLocation(P, 'b');
  const net = (nx, ny) => { const uv = [], idx = []; for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) { uv.push(i / nx, j / ny); if (i < nx && j < ny) { const k = j * (nx + 1) + i; idx.push(k, k + 1, k + nx + 1, k + 1, k + nx + 2, k + nx + 1); } }
    const u = g.createBuffer(), x = g.createBuffer(); g.bindBuffer(g.ARRAY_BUFFER, u); g.bufferData(g.ARRAY_BUFFER, new Float32Array(uv), g.STATIC_DRAW); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, x); g.bufferData(g.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), g.STATIC_DRAW); return { uv, u, x, n: idx.length }; };
  const CARD = net(1, 1), STRIP = net(16, 22), OUT = {};
  g.enableVertexAttribArray(A); g.enableVertexAttribArray(U); g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA); g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); g.uniform1i(g.getUniformLocation(P, 't'), 0);
  const bake = k => { const t = g.createTexture(); g.bindTexture(g.TEXTURE_2D, t); g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, k); g.generateMipmap(g.TEXTURE_2D); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE); return t; };
  const names = [...RIMMED.map(n => n + '+'), ...RIMMED.map(n => n + '-'), ...STACK];
  return { warm() { for (const n of names) { if (TEX[n]) g.deleteTexture(TEX[n]); TEX[n] = bake(IMG[n]); IMG[n].width = IMG[n].height = 1; } },
    draw(M) { if (g.isContextLost() || !TEX.face) return false; const m = c.getTransform(), w = canvas.width, h = canvas.height, [lx, ly] = LAYERS.girl; if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } g.viewport(0, 0, w, h);
      for (const n of STACK) { const N = HAIR[n] ? STRIP : CARD, b = BOX[n], uv = N.uv, o = OUT[n] ??= new Float32Array(uv.length); for (let i = 0; i < uv.length; i += 2) { const x = (b[0] + uv[i] * (b[2] - b[0])) / 4, y = (b[1] + uv[i + 1] * (b[3] - b[1])) / 4, q = FALL[n] ? FALL[n](x, y) : mul(M[n], x, y); o[i] = q[0] + lx; o[i + 1] = q[1] + ly; } }
      g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT); g.uniform3f(ua, m.a * 2 / w, m.c * 2 / w, m.e * 2 / w - 1); g.uniform3f(ub, -m.b * 2 / h, -m.d * 2 / h, 1 - m.f * 2 / h);
      for (const id of names) { const n = id.replace(/[+-]$/, ''), N = HAIR[n] ? STRIP : CARD; g.bindBuffer(g.ARRAY_BUFFER, pos); g.bufferData(g.ARRAY_BUFFER, OUT[n], g.DYNAMIC_DRAW); g.vertexAttribPointer(A, 2, g.FLOAT, false, 0, 0); g.bindBuffer(g.ARRAY_BUFFER, N.u); g.vertexAttribPointer(U, 2, g.FLOAT, false, 0, 0); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, N.x); g.bindTexture(g.TEXTURE_2D, TEX[id]); g.drawElements(g.TRIANGLES, N.n, g.UNSIGNED_SHORT, 0); }
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.drawImage(cv, 0, 0); c.restore(); return true; } };
})();
function figure() { const M = poses(); if (soft && soft.draw(M)) return; if (IMG.face.width < 2) paintParts(); const [lx, ly] = LAYERS.girl; // without WebGL the hair stays stiff too
  for (const id of [...RIMMED.map(n => n + '+'), ...RIMMED.map(n => n + '-'), ...STACK]) { const n = id.replace(/[+-]$/, ''), [x0, y0, x1, y1] = BOX[n]; c.save(); c.translate(lx, ly); c.transform(...M[n]); c.drawImage(IMG[id], x0 / 4, y0 / 4, (x1 - x0) / 4, (y1 - y0) / 4); c.restore(); } }
const flex = (n, x, y) => { const [a, b] = LAYERS[n], o = head(x - a, y - b); return [o[0] + a, o[1] + b]; }; // whatever sits on the head
/* ---------- eyes and mouth: drawn shapes that squash and spring, not swapped pictures ---------- */
// units: quarter-pixels of the drawing; every outline has an open, a half and a closed pose
const pp = s => s.split(' ').map(p => p.split(',').map(Number));
const EYE = {
  L: { at: [157, 290], floor: [373, 344, 336], slant: [0, .36, .52], b: 373,
    top: ['56,216 72,192 100,180 140,162 186,144 218,172 248,197 271,231 286,266 283,304', '30,222 62,212 98,211 130,219 164,248 200,267 232,296 250,330 260,356 263,376', '30,248 62,236 94,243 122,250 150,262 178,292 206,314 228,342 240,368 247,390'],
    low: ['283,304 266,279 247,254 239,230 223,208 196,195 165,189 136,191 114,185 86,189 56,216', '263,376 246,352 214,330 184,316 156,303 128,290 104,279 84,266 66,250 46,240 30,222', '247,390 230,380 204,360 176,342 148,326 122,311 96,297 72,284 50,276 36,268 30,248'],
    tick: ['146,164 162,116 170,107 178,120 190,152', '128,222 142,200 153,195 158,206 166,252', '118,252 130,230 139,223 142,234 152,268'], fold: ['236,168 260,182 276,204', '212,246 234,262 252,290', '184,282 212,294 238,320'],
    shade: ['27,131 64,147 104,145 154,152 122,172 82,187 58,212 43,188 33,156', '14,196 40,192 66,196 84,212 70,230 50,244 34,240 22,226 14,212', '18,228 34,226 50,228 62,238 56,252 48,264 38,268 26,258 18,244'] },
  R: { at: [505, 484], floor: [573, 552, 536], slant: [0, .36, .44], b: 573,
    top: ['427,405 450,388 476,375 506,369 535,374 562,383 584,393 598,408 602,428 598,450', '387,463 412,447 450,440 490,447 526,460 552,474 574,484 590,486 600,484 608,486', '374,483 402,470 446,467 488,474 526,487 554,502 572,511 582,510 590,505 597,508'],
    low: ['598,450 590,474 581,456 567,432 546,413 520,403 494,400 474,402 460,405 446,405 427,405', '608,486 598,500 588,520 572,546 542,531 510,512 480,498 452,488 436,474 410,464 387,463', '597,508 590,520 580,538 564,556 534,542 504,526 476,514 448,504 420,497 396,491 374,483'],
    tick: ['572,396 580,390 586,391 592,398 598,412', '566,482 580,478 592,476 600,480 600,490', '566,508 578,506 588,502 594,506 592,514'], fold: ['494,360 512,358 532,364', '462,425 484,427 506,441', '446,450 468,452 491,466'],
    shade: ['592,402 644,418 628,440 644,468 672,532 628,546 590,562 616,512 592,462', '588,486 608,494 622,512 634,536 648,572 622,562 600,548 584,528 582,506', '574,508 594,518 612,534 628,556 644,586 616,576 592,562 574,548 566,528'] } };
for (const e of Object.values(EYE)) for (const k of ['top', 'low', 'tick', 'fold', 'shade']) e[k] = e[k].map(pp);
const three = (a, o) => { const n = .44, [i, f] = o > n ? [0, (1 - o) / (1 - n)] : [1, (n - o) / n]; return a[0].map ? a[i].map((p, j) => p.map((v, d) => mix(v, a[i + 1][j][d], f))) : mix(a[i], a[i + 1], f); };
const run = (p, P, first) => { if (first) P.moveTo(p[0][0], p[0][1]); for (let i = 0; i < p.length - 1; i++) { const a = p[i - 1] || p[i], b = p[i], q = p[i + 1], d = p[i + 2] || q; P.bezierCurveTo(b[0] + (q[0] - a[0]) / 6, b[1] + (q[1] - a[1]) / 6, q[0] - (d[0] - b[0]) / 6, q[1] - (d[1] - b[1]) / 6, q[0], q[1]); } return P; };
const zone = s => { const p = pp(s); return run([...p, p[0]], new Path2D(), true); };
const IRIS = {
  L: { eye: [158, 275, 14, 17], ball: zone('120,184 94,215 82,245 76,276 80,310 92,333 124,356 158,374 190,361 213,344 233,314 243,280 245,246 236,214 214,190 165,174'), white: ['64,204 82,188 118,183 94,214 82,246 70,246', '246,256 268,286 264,310 242,308'],
    glow: [206, 236, 46, 62], pupil: '126,262 150,251 172,232 184,234 188,266 186,298 164,302 146,308 134,322 130,300', light: '78,264 100,257 121,262 133,279 134,321 152,306 172,301 194,307 206,326 207,348 186,362 158,374 124,356 92,333 80,310', lav: ['77,264 100,257 121,262 132,278 134,296 108,295 92,305 82,316', '164,302 180,301 196,308 207,328 207,348 186,362 164,370 170,336'],
    rim: ['122,182 96,212 83,244 77,276', '246,240 243,282 230,318 206,347'], under: '78,302 90,331 124,356 158,374 188,362', top: 176, foot: 374 },
  R: { eye: [500, 472, 14.5, 15.5], ball: zone('462,402 446,425 434,455 430,484 433,512 438,527 470,551 505,572 530,562 552,547 568,524 582,496 592,462 592,430 562,402 510,392'), white: ['594,474 610,492 614,514 600,542 578,534', '440,410 460,406 444,428'],
    glow: [546, 448, 40, 56], pupil: '476,452 498,446 514,430 524,436 524,468 520,492 502,500 490,510 480,520 476,490', light: '432,474 446,466 464,467 474,476 478,498 480,520 498,502 518,494 533,501 544,524 549,549 526,563 505,572 470,551 438,527', lav: ['431,474 446,466 464,467 474,476 478,498 458,502 444,512 436,526', '504,498 518,494 533,501 544,524 549,549 526,563 510,569 514,532'],
    rim: ['464,402 446,426 434,456 431,480', '594,440 590,470 576,508 551,547'], under: '424,520 450,537 478,555 506,574', top: 394, foot: 573 } };
for (const v of Object.values(IRIS)) for (const k of ['pupil', 'light', 'lav', 'white']) v[k] = Array.isArray(v[k]) ? v[k].map(zone) : zone(v[k]);
const inkline = (s, a, b, col) => { const p = pp(s), P = run(p, new Path2D(), true); c.strokeStyle = col; c.lineWidth = b; c.stroke(P); };
function eye(k, o, jx, jy, st) { // o: 1 open … 0 shut, above 1 = popped wide; jx, jy: where the iris is looking; st: jelly stretch
  const e = EYE[k], u = clamp(o), wide = Math.max(0, o - 1), top = three(e.top, u), low = three(e.low, u), floor = three(e.floor, u), sl = three(e.slant, u);
  c.save(); const [cx, cy] = e.at, sy = 1 + wide * .9 + st, sx = 1 + wide * .3 - st * .7; c.translate(cx, floor); c.scale(sx, sy); c.translate(-cx, -floor);
  c.lineCap = c.lineJoin = 'round'; c.globalAlpha = .88; c.fillStyle = '#74637a'; const sh = three(e.shade, u); c.fill(run([...sh, sh[0]], new Path2D(), true)); c.globalAlpha = 1;
  if (u > .06) { const s = .05 + .95 * (u > .44 ? mix(.52, 1, (u - .44) / .56) : mix(.06, .52, u / .44));
    const lid = new Path2D(); run([...low].reverse(), lid, true); lid.lineTo(700, 900); lid.lineTo(-60, 900); lid.closePath(); // nothing shows above the upper lid
    const v = IRIS[k], [ex, ey, ew, eh] = v.eye;
    c.save(); c.clip(lid); c.transform(1, sl, 0, s, 0, floor - v.foot * s - sl * cx);
    c.fillStyle = '#e9dfeb'; for (const w of v.white) c.fill(w);
    c.save(); c.clip(v.ball); const H = v.foot - v.top, g = c.createLinearGradient(0, v.top, 0, v.foot); g.addColorStop(0, '#3f173f'); g.addColorStop(.12, '#6a2659'); g.addColorStop(.36, '#8a3474'); g.addColorStop(.7, '#74285f'); g.addColorStop(1, '#4e1d4a'); c.fillStyle = g; c.fillRect(ex - 120, v.top - 20, 240, H + 40);
    c.translate(jx * .55, jy * .55); const [gx, gy, gw, gh] = v.glow; c.save(); c.translate(gx, gy); c.scale(gw, gh); const q = c.createRadialGradient(0, 0, 0, 0, 0, 1); q.addColorStop(0, 'rgba(172,72,152,.85)'); q.addColorStop(1, 'rgba(172,72,152,0)'); c.fillStyle = q; c.fillRect(-1, -1, 2, 2); c.restore();
    c.save(); c.translate(jx * .3, jy * .3); c.fillStyle = '#34132f'; c.strokeStyle = 'rgba(70,24,62,.45)'; c.lineWidth = 9; c.stroke(v.pupil); c.fill(v.pupil); c.restore();
    const f = c.createLinearGradient(0, v.foot - 110, 0, v.foot); f.addColorStop(0, '#efd6fb'); f.addColorStop(1, '#ffe4ff'); c.fillStyle = f; c.fill(v.light); const m = c.createLinearGradient(0, v.foot - 110, 0, v.foot); m.addColorStop(0, '#bcb4f3'); m.addColorStop(1, '#cbc6fc'); c.fillStyle = m; for (const w of v.lav) c.fill(w); c.restore();
    inkline(v.under, 0, 6.5, '#c08bb6'); inkline(v.rim[0], 0, 6, '#48193f'); inkline(v.rim[1], 0, 8, '#48193f');
    c.save(); c.translate(ex + jx * 1.35, ey + jy * 1.35); c.transform(1, 0, 0, Math.min(1.5, .75 / s + .25), 0, 0); c.fillStyle = 'rgba(255,214,255,.3)'; c.beginPath(); c.ellipse(0, 0, ew * (.55 + .45 * s) + 4, eh * (.4 + .6 * s) + 4, 0, 0, 7); c.fill(); c.fillStyle = '#fff'; c.beginPath(); c.ellipse(0, 0, ew * (.55 + .45 * s), eh * (.4 + .6 * s), 0, 0, 7); c.fill(); c.restore();
    c.restore(); }
  c.fillStyle = '#6f5c72'; c.fill(run(three(e.tick, u), new Path2D(), true)); const lash = run(low, run(top, new Path2D(), true)); lash.closePath(); const lg = c.createLinearGradient(0, top[4][1] - 10, 0, top[4][1] + 90); lg.addColorStop(0, '#2b1430'); lg.addColorStop(1, '#46193f'); c.fillStyle = lg; c.fill(lash);
  c.strokeStyle = 'rgba(112,74,72,.68)'; c.lineWidth = 8; c.stroke(run(three(e.fold, u), new Path2D(), true)); c.restore(); }
const LIP = [pp('204,464 228,488 254,506 280,524 303,537 303,537 283,527 262,513 240,499 220,481 204,464'), pp('197,467 226,470 262,480 300,501 323,531 317,543 292,574 258,592 215,588 191,556 197,467')];
function mouth(m, st) { const p = LIP[0].map((a, i) => a.map((v, d) => mix(v, LIP[1][i][d], Math.max(0, m)))), P = run(p.slice(5), run(p.slice(0, 6), new Path2D(), true)); c.save(); c.translate(255, 520); c.scale(1 - st * .6, 1 + st); c.translate(-255, -520); c.lineJoin = c.lineCap = 'round'; if (m > .03) { const g = c.createLinearGradient(0, 460, 0, 595); g.addColorStop(0, '#ea7a74'); g.addColorStop(.35, '#f58f87'); g.addColorStop(1, '#f9a199'); c.fillStyle = g; c.fill(P); } c.strokeStyle = m > .3 ? '#5f2b2a' : '#8f4f49'; c.lineWidth = 7.5; c.stroke(P); c.restore(); }
// springs that hang off the head: the eyes arrive late, overshoot and settle
const J = { x: 0, y: 0, vx: 0, vy: 0, on: false, oL: new Spring(1, 62, .4), oR: new Spring(1, 58, .4), m: new Spring(0, 60, .4), yaw: new Spring(0, 13, .42), nod: new Spring(0, 14, .4), lock: new Spring(0, 9, .3) };
const mood = () => S.on ? at('face', clockOpen() + (calm ? 0 : .012), 'open') : at('face0', clockIdle() + (calm ? 0 : .012), 'idle');
function jelly(dt) { const [x, y, r] = LIVE, [a, b, m] = mood(), px = x, py = y; if (!J.on || calm) { J.on = true; J.x = px; J.y = py; J.vx = J.vy = 0; for (const [k, v] of [['oL', a], ['oR', b], ['m', m], ['yaw', 0], ['nod', 0], ['lock', 0]]) J[k].snap(v); return; }
  const w = 27, z = .2; J.vx += (w * w * (px - J.x) - 2 * z * w * J.vx) * dt; J.vy += (w * w * (py - J.y) - 2 * z * w * J.vy) * dt; J.x += J.vx * dt; J.y += J.vy * dt;
  J.oL.to = a; J.oR.to = b; J.m.to = m; J.yaw.to = Math.tanh(PACE[0] / 520) + .22 * Math.sin(S.clock * 1.35); J.nod.to = Math.tanh(PACE[1] / 520) + .16 * Math.sin(S.clock * 1.9 + .7); J.lock.to = LIVE[11] * 1.6 + LIVE[5] * .7; for (const k of ['oL', 'oR', 'm', 'yaw', 'nod', 'lock']) J[k].step(dt); }
// her other arm: a black sleeve and a small hand that wave up from behind the lock, then sink (frame, x, y, turn, width)
const WAVE = [[138, 1915, 1900, 0, 1], [140, 1930, 1700, 0, 1], [142, 1945, 1603, 0, 1], [144, 1967, 1603, 0, 1], [146, 1993, 1587, 0, 1], [148, 2024, 1543, 0, 1], [150, 2040, 1512, -.06, .96], [153, 2045, 1482, -.24, .8], [156, 2044, 1500, -.26, .74], [160, 2026, 1565, -.28, .68], [164, 1988, 1630, -.2, .7], [168, 1966, 1712, -.1, .8], [171, 1955, 1750, -.04, .86], [176, 1940, 1762, 0, .9], [260, 1915, 1745, 0, .9], [400, 1915, 1745, 0, .9]];
const SLEEVE = run(pp('1875,1582 1912,1566 1950,1556 1978,1564 1993,1587'), new Path2D(), true); run(pp('1993,1587 1988,1624 1995,1632 1984,1682 1956,1738 1926,1763'), SLEEVE); run(pp('1926,1763 1882,1754 1850,1722 1815,1702'), SLEEVE); SLEEVE.closePath();
const PALM = zone('1985,1587 2008,1588 2030,1606 2036,1632 2026,1658 2004,1676 1970,1682 1962,1630');
function wave() {
  if (S.lift.v < .05 || calm) return; const f = Math.min(399, clockOpen() * 30), i = Math.max(0, WAVE.findIndex(k => k[0] > f) - 1), P = WAVE[Math.max(0, i - 1)], A = WAVE[i], B = WAVE[i + 1], N = WAVE[Math.min(WAVE.length - 1, i + 2)], t = clamp((f - A[0]) / (B[0] - A[0])), d = B[0] - A[0];
  const [x, y, turn, w] = [1, 2, 3, 4].map(n => { const a = (B[n] - P[n]) / ((B[0] - P[0]) || 1) * d, b = (N[n] - A[n]) / ((N[0] - A[0]) || 1) * d, q = t * t, k = q * t; return (2 * k - 3 * q + 1) * A[n] + (k - 2 * q + t) * a + (3 * q - 2 * k) * B[n] + (k - q) * b; });
  const [lx, ly] = LAYERS.girl, o = flex('girl', lx + x / 4, ly + y / 4), wag = 0.05 * Math.sin(S.clock * 2.3); if (y > 1880) return;
  c.save(); c.translate(o[0], o[1] + (1 - clamp(S.lift.v)) * 110); c.rotate(turn + wag); c.scale(.25 * w, .25); c.translate(-1993, -1587); c.lineJoin = c.lineCap = 'round'; c.strokeStyle = '#1b1418'; c.fillStyle = SKIN; c.fill(PALM); c.lineWidth = 9; c.stroke(PALM);
  const g = c.createLinearGradient(1840, 1660, 1990, 1700); g.addColorStop(0, '#2a2327'); g.addColorStop(.6, '#453a42'); g.addColorStop(1, '#30282d'); c.fillStyle = g; c.fill(SLEEVE); c.lineWidth = 11; c.stroke(SLEEVE); c.strokeStyle = 'rgba(150,134,150,.55)'; c.lineWidth = 5; c.beginPath(); c.moveTo(1890, 1592); c.quadraticCurveTo(1945, 1566, 1974, 1584); c.stroke(); c.restore(); }
function features(go) { // each one rides the bent drawing at its own spot
  const r = go[2], lx = J.x - go[0], ly = J.y - go[1], cs = Math.cos(r), sn = Math.sin(r), gx = 13 * Math.tanh((lx * cs + ly * sn) / 22) + J.yaw.v * 5, gy = 11 * Math.tanh((-lx * sn + ly * cs) / 22) + J.nod.v * 4, st = clamp(-.13 * Math.tanh(ly / 20) + .05 * Math.tanh(lx / 30), -.13, .13), t = S.clock;
  const pin = (px, py, f) => { const X = 755 + px / 4, Y = 490 + py / 4, h = 8, o = flex('girl', X, Y), a = flex('girl', X + h, Y), b = flex('girl', X, Y + h); c.save(); c.transform((a[0] - o[0]) / h, (a[1] - o[1]) / h, (b[0] - o[0]) / h, (b[1] - o[1]) / h, o[0], o[1]); c.scale(.25, .25); c.translate(-px, -py); f(); c.restore(); };
  const drift = calm ? 0 : 1, hx = gx * .28 + SLIDE[0] * 4, hy = gy * .28 + SLIDE[1] * 4;
  pin(157, 290, () => { c.translate(hx, hy); eye('L', J.oL.v, gx + drift * 2 * Math.sin(t * 1.1), gy + drift * 1.6 * Math.sin(t * 1.7), st + drift * .012 * Math.sin(t * 3.9)); });
  pin(505, 484, () => { c.translate(hx, hy); eye('R', J.oR.v, gx + drift * 2 * Math.sin(t * 1.1), gy + drift * 1.6 * Math.sin(t * 1.7), st + drift * .012 * Math.sin(t * 3.9 + .5)); });
  pin(255, 520, () => { c.translate(hx * 1.2, hy * 1.2); mouth(J.m.v + drift * (J.m.v > .6 ? .05 * Math.sin(t * 5.2) : 0), st * .9); });
}
function base(p) { // the round stage, now round at both ends
  const dx = mix(125, 0, p), R = 1252 - dx; c.save(); c.translate(dx, mix(62, 0, p));
  let q = new Path2D(`M10 730C60 655 150 625 260 622C420 612 700 612 ${R - 250} 622C${R - 140} 625 ${R - 50} 655 ${R} 730L${R} 900L0 900Z`); c.strokeStyle = INK; c.lineWidth = 5; c.stroke(q); c.fillStyle = CREAM; c.fill(q);
  q = new Path2D(`M50 740C90 678 170 645 262 641C420 632 700 632 ${R - 252} 641C${R - 160} 645 ${R - 80} 678 ${R - 40} 740L${R - 40} 900L40 900Z`); c.fillStyle = '#7b0f12'; c.fill(q); c.save(); c.clip(q); c.globalAlpha *= .3; c.fillStyle = REDDOT; c.fillRect(0, 600, 1300, 200); c.restore(); c.restore();
}
function redPanel() { poly('405 560 455 515 520 455 562 418 584 430 600 480 640 720 400 740', CREAM, INK, 5); poly('352 532 420 540 470 500 640 480 640 740 390 740', '#bd141a'); }
function jags(v) {
  c.save(); c.translate((1 - v) * 60, (1 - v) * 420);
  const t = at('jag2', clockIdle(), 'idle'); c.translate(t[0], t[1]);
  poly('635 412 655 398 712 390 817 442 850 440 943 236 958 228 1052 336 1114 312 1132 318 1174 500 1206 800 670 800', CREAM, INK, 5);
  poly('668 418 706 424 780 452 830 520 800 800 700 800', '#6f1114'); poly('830 480 956 319 966 330 980 400 960 800 830 800', '#6b1116');
  dotted('968 268 1048 366 1114 342 1150 506 1180 800 1000 800 982 380', '#17225c', NAVYDOT, 400, 800);
  c.restore();
}
function jagRed(v) {
  c.save(); c.translate((1 - v) * 60, (1 - v) * 400);
  poly('360 580 369 556 389 548 492 591 590 483 616 484 631 511 700 800 420 800 385 674', CREAM, INK, 5); poly('388 588 498 630 602 527 660 800 440 800 412 700', '#c3161b', '#8e1218', 5);
  c.restore();
}
const INNER = shape('260 131 307 106 432 106 477 133 468 185 443 200 435 207 296 207');
function bubble(b) {
  c.save(); const [X, Y] = TRACKS.bubble.c, z = 1 + S.pop.v * .4, j = clamp(S.pop.s * .012, -.1, .1); c.translate(X + b[0], Y + b[1]); c.rotate(b[2]); c.scale((1 + b[3]) * z * (1 - j), (1 + b[4]) * z * (1 + j)); c.translate(-X, -Y); piece('bubble');
  c.save(); c.clip(INNER); c.fillStyle = '#b81d15'; c.fillRect(250, 95, 240, 120); c.fillStyle = '#651108';
  const oy = 136 - (S.clock * 48) % 68.3; // diamonds climb 48 px a second
  for (let r = -1; r < 4; r++) for (let i = -1; i < 4; i++) for (const [hx, hy] of [[0, 0], [27.1, 34.15]]) { const x = 315 + i * 54.2 + hx, y = oy + r * 68.3 + hy; c.beginPath(); c.moveTo(x - 27.1, y); c.lineTo(x, y - 34.15); c.lineTo(x + 27.1, y); c.lineTo(x, y + 34.15); if (!hx) c.fill(); }
  c.strokeStyle = 'rgba(90,14,16,.35)'; c.lineWidth = 6; c.stroke(INNER); c.restore();
  put(S.n === 59 ? 'n59' : 'n56', 6); c.restore();
}
const HC = [689.4, 298.3], HC0 = [752.8, 587.8], HAND = [712, 578];
// the fist around the pole, traced from the recording: back of the hand, one knuckle notch, thumb side hooking under
const SKIN = '#fcebe0', LINE = '#33211f', FIST = new Path2D('M322 420C312 360 314 300 328 255C342 208 366 190 402 192C448 196 486 214 512 246C540 268 556 292 553 322C551 336 544 342 534 345C550 362 556 392 555 424C554 474 540 508 512 522C486 534 456 538 428 532'),
  WRIST = new Path2D('M322 400L545 400L505 540L446 640L395 590L345 500Z'), CUFF = new Path2D('M322 415C326 470 350 520 395 584L440 640'), CREASE = new Path2D('M474 316C484 308 496 312 506 322');
const through = (p, C, x, y) => { const a = Math.cos(p[2]) * (1 + p[3]), b = Math.sin(p[2]) * (1 + p[3]); x -= C[0]; y -= C[1]; return [x * a - y * b + C[0] + p[0], x * b + y * a + C[1] + p[1]]; };
const HUB = { x: 0, y: 0 };
function prop(n, t) { const { q, dx, dy } = Q[n], v = n === 'fan' && q.v > 1 ? 1 + (q.v - 1) * .25 : q.v; if (v < .01 && !S.on) return; c.save();
  const L = LAYERS[n], C = L ? [L[4] ?? 1000, L[5] ?? 400] : [1000, 400]; c.translate(C[0] + dx * (1 - v), C[1] + dy * (1 - v)); c.rotate((1 - v) * .28); { const z = mix(.55, 1, v), j = clamp(q.s * .012, -.12, .12); c.scale(z * (1 - j), z * (1 + j)); } c.translate(-C[0], -C[1]);
  if (n === 'fan') { const q = at(n, t, 'open'); q[2] *= .3; move(q, ...TRACKS[n].c); } else if (TRACKS[n]) move(at(n, t, 'open'), ...TRACKS[n].c); else if (n === 'ball1' || n === 'ball2') move([0, Math.sin(t * 2.1) * 3, Math.sin(t * 1.4 + 1) * .09, 0], ...C); 
  if (n === 'fan') fan(); else if (n === 'ball1') ball(354, 644.5, 1.25, t); else if (n === 'ball2') ball(1004.5, 443.5, -.6, t); else piece(n);
  c.restore(); }
function draw() {
  c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, W * D, H * D); c.setTransform(D * K, 0, 0, D * K, D * OX, D * OY);
  c.imageSmoothingQuality = 'high';
  const p = S.lift.v, o = clockOpen(), i = clockIdle(), to = S.on ? o : (S.o0 ?? 11) + S.t;
  const go = [LIVE[0], LIVE[1], LIVE[2], 0], hb = LIVE.slice(20, 25); HUB.x = hb[0]; HUB.y = hb[1];
  prop('fan', to); if (S.jag.v > .01) jags(S.jag.v); shard(clamp(p, -.1, 1.1)); base(clamp(p, -.1, 1.1)); if (Q.star.q.v > .3) { c.save(); c.translate(0, (1 - Q.star.q.v) * 400); redPanel(); c.restore(); }
  if (S.jag.v > .01) jagRed(S.jag.v);
  prop('c3', to); prop('c2', to); prop('c1', to); prop('ball1', to); prop('star', to); prop('ball2', to); prop('c4', to);
  const lit = clamp(S.lit.v), base0 = c.globalAlpha;
  c.save(); move(go, ...TRACKS.girl.c); figure(); wave(); features(go); c.restore();
  if (go[1] > 22) { const y = 718 + (go[1] - 52) + clamp((50 - go[1]) / 28) * 60; c.fillStyle = SKIN; c.strokeStyle = LINE; c.lineWidth = 3.2; c.beginPath(); c.ellipse(846 + go[0], y, 23, 19, 0, 0, 7); c.fill(); c.stroke(); } // the other hand, tucked under her chin
  const held = flex('girl', ...HAND); // the pole moves with the hand that holds it
  // the pole runs from the hub through the fist, 280 units down; folded, it just hangs below the hub
  const e = through(go, TRACKS.girl.c, held[0] + 10.5, held[1]), w = smooth(50, 165, Math.hypot(e[0] - HUB.x, e[1] - HUB.y)), a0 = Math.atan2(322, 68) - Math.PI / 2, a = mix(a0, Math.atan2(e[1] - HUB.y, e[0] - HUB.x) - Math.PI / 2, w), ex = mix(HUB.x - Math.sin(a0) * 280, e[0], w), ey = mix(HUB.y + Math.cos(a0) * 280, e[1], w);
  const wrist = flex('girl', HAND[0], HAND[1] + 30), grip = (f, r = 0) => { c.save(); move(go, ...TRACKS.girl.c); c.translate(...held); c.rotate(Math.atan2(held[0] - wrist[0], wrist[1] - held[1]) + r); c.scale(.125, .125); c.translate(-496, -464); c.lineCap = c.lineJoin = 'round'; f(); c.restore(); };
  grip(() => { c.fillStyle = SKIN; c.fill(WRIST); c.strokeStyle = LINE; c.lineWidth = 25; c.stroke(CUFF); });
  c.save(); c.translate(ex, ey); c.rotate(a); c.translate(0, -280); piece('rod'); c.restore();
  grip(() => { c.fillStyle = SKIN; c.fill(FIST); c.strokeStyle = LINE; c.lineWidth = 25; c.stroke(FIST); c.strokeStyle = '#d9b8a2'; c.lineWidth = 13; c.stroke(CREASE); }, clamp(a, -.7, .7) * .45 * w);
  const pv = LIVE[30]; if (pv > .02) { c.save(); c.translate(HUB.x, HUB.y); c.scale(hb[3], hb[4]); c.rotate(S.spin); c.scale(pv, pv); piece('blades'); c.restore(); }
  for (const [n, k] of [['hub0', 1], ['hub', lit]]) if (k > .01) { c.save(); c.globalAlpha = base0 * k; c.translate(HUB.x, HUB.y); c.scale(hb[3], hb[4]); c.rotate(hb[2]); piece(n); c.restore(); }
  bubble(LIVE.slice(25, 30));
  drawBits(); if (S.on && !calm && o > 5.66 && o < 6.35) twinkle(Math.sin(Math.PI * (o - 5.66) / .69), go);
  if (S.alpha !== shown) onFade(String(shown = S.alpha));
  // The button keeps up with the disc, but only once it is a few pixels off: writing a place on every frame would lay the page out on every frame.
  const r = 102 * K, x = OX + HUB.x * K - r, y = OY + HUB.y * K - r;
  if (Math.abs(x - spot[0]) > 3 || Math.abs(y - spot[1]) > 3 || r !== spot[2]) { spot = [x, y, r]; onSpot(x, y, r); }
}

/* ---------- sparkles, confetti, candy ribbons ---------- */
let bits = [], ambient = 0;
const star4 = (g, r, k) => { g.beginPath(); for (let i = 0; i < 8; i++) { const q = i % 2 ? r * k : r * (i % 4 ? .7 : 1), a = i * Math.PI / 4; g.lineTo(Math.sin(a) * q, -Math.cos(a) * q); } g.closePath(); };
const SPARK = (() => { const k = blank(); k.width = k.height = 256; const g = k.getContext('2d'); g.translate(128, 128);
  g.shadowColor = '#ff3a55'; g.shadowBlur = 22; g.fillStyle = '#ffb9c0'; star4(g, 106, .27); g.fill(); g.fill(); g.shadowBlur = 0; g.fillStyle = '#fff'; star4(g, 106, .27); g.fill();
  const c4 = ['#f4545a', '#d9262f', '#ef6a6c', '#ffb3ae']; for (let i = 0; i < 4; i++) for (const s of [0, 1]) { const a = i * Math.PI / 2, r = i % 2 ? 62 : 92, d = a + (s ? 1 : -1) * Math.PI / 4; g.fillStyle = c4[(i + s * 2) % 4]; g.beginPath(); g.moveTo(0, 0); g.lineTo(Math.sin(a) * r, -Math.cos(a) * r); g.lineTo(Math.sin(d) * 21, -Math.cos(d) * 21); g.fill(); } return k; })();
const bit = (x, y, vx, vy) => ({ k: Math.random() < .3 ? 'curl' : 'bit', x, y, vx, vy, d: 3, g: 120, r: rnd(0, 6), w: rnd(-6, 6), s: rnd(9, 26), t: 0, L: rnd(.8, 2), c: pick(['#22d9f2', '#ffd21f', '#a06bff', '#ffd21f', '#efe4ff', '#22d9f2']) });
function burst(k) {
  for (let i = 0; i < 24 * k; i++) { const a = rnd(-Math.PI, 0), v = rnd(300, 1500), q = rnd(60, 170); bits.push({ k: 'star', x: HUB.x + Math.cos(a) * q, y: HUB.y + Math.sin(a) * q, vx: Math.cos(a) * v, vy: Math.sin(a) * v, d: 5, g: 60, r: 0, w: 0, s: rnd(20, 60), t: 0, L: rnd(.4, .85) }); }
  for (let i = 0; i < 9 * k; i++) { const a = rnd(-Math.PI * 1.02, -.3), v = rnd(900, 1900); bits.push({ k: i % 3 ? 'candy' : 'check', x: HUB.x + Math.cos(a) * 110, y: HUB.y + Math.sin(a) * 110, vx: Math.cos(a) * v, vy: Math.sin(a) * v, d: 4.2, g: 0, r: a, w: 0, s: rnd(70, 130), t: 0, L: rnd(.4, .62) }); }
  for (let i = 0; i < 34 * k; i++) { const a = rnd(-Math.PI, 0), v = rnd(300, 1900); bits.push(bit(HUB.x, HUB.y, Math.cos(a) * v, Math.sin(a) * v)); }
}
function moveBits(dt) {
  if (!calm && S.alphaTo && (ambient -= dt) < 0) { ambient = S.on ? .07 : .13; const x = rnd(380, 1100), y = rnd(180, 700);
    bits.push(Math.random() < .4 ? { k: 'star', x, y, vx: 0, vy: -10, d: 0, g: 0, r: 0, w: 0, s: rnd(14, 62), t: 0, L: rnd(.5, 1) } : bit(x, y, rnd(-50, 50), rnd(-60, 20))); }
  for (const b of bits) { b.t += dt; const f = Math.exp(-b.d * dt); b.vx *= f; b.vy = b.vy * f + b.g * dt; b.x += b.vx * dt; b.y += b.vy * dt; b.r += b.w * dt; }
  bits = bits.filter(b => b.t < b.L);
}
function drawBits() {
  for (const b of bits) { const u = b.t / b.L; c.save(); c.translate(b.x, b.y);
    if (b.k === 'star') { const s = b.s * Math.sin(Math.PI * Math.pow(u, .6)) * 128 / 104; c.drawImage(SPARK, -s, -s, s * 2, s * 2); }
    else if (b.k === 'bit' || b.k === 'curl') { c.globalAlpha = Math.min(1, (1 - u) * 3); c.rotate(b.r); c.scale(1, .4 + .6 * Math.abs(Math.cos(b.t * 6)));
      for (const [w, a] of [[16, .22], [7, 1]]) { c.globalAlpha = Math.min(1, (1 - u) * 3) * a; c.strokeStyle = b.c; c.lineWidth = w; c.lineCap = 'butt'; c.beginPath(); if (b.k === 'curl') c.arc(0, -b.s * .6, b.s * .8, .5, 2.4); else { c.moveTo(-b.s / 2, 0); c.lineTo(b.s / 2, 0); } c.stroke(); } }
    else { c.rotate(b.r); const w = 15 * (1 - u), n = b.k === 'candy' ? 6 : 5, q = b.s * (1 - u * .4) / n; for (let i = 0; i < n; i++) { c.fillStyle = i % 2 ? '#fff' : b.k === 'candy' ? '#e5202b' : '#17121a'; c.beginPath(); c.moveTo(i * q, -w / 2); c.lineTo((i + 1) * q, -w / 2); c.lineTo((i + 1) * q - 6, w / 2); c.lineTo(i * q - 6, w / 2); c.fill(); } }
    c.restore(); }
}
function twinkle(s, g) { for (const [x, y, r] of [[985, 545, 60], [925, 568, 24]]) { c.save(); c.translate(x, y); c.fillStyle = '#d0762f'; star4(c, r * s, .2); c.fill(); c.fillStyle = '#ffd48a'; star4(c, r * s * .8, .17); c.fill(); c.restore(); } }

// --pinwheel-unit: CSS pixels per drawing unit; --pinwheel-under: how far the box reaches down behind the composer; --pinwheel-past: how far past its right edge
let fitted = '';
let room = null; // what measure() says
function size() {
  if (!room) return; const { w, h, density, unit, past, under } = room; if (!w || !h) { hidden = true; return; } // a column too narrow for her
  if (hidden) { hidden = false; S.alpha = 0; } // back, she fades in
  D = density;
  // The same size in another place: her picture and everything baked for it still hold.
  const fit = [w, h, D, unit, past, under].join(); if (LIVE && fit === fitted) { wake(); return; } fitted = fit;
  W = w; H = h; K = unit || .255; OX = W - past - 1336 * K; // the set ends just before the composer's round corner
  OY = H - under - 720 * K; canvas.width = Math.round(W * D); canvas.height = Math.round(H * D); SPR = {};
  if (painted && sharp() > painted * 1.1) { paintParts(); soft?.warm(); }
  if (LIVE) { draw(); wake(); }
}

const number = n => { if (S.n !== n) { S.n = n; S.pop.s = 9; } };
function reset() { S.on = false; S.t = 4; for (const k of ['lift', 'petal', 'lit', 'tag', 'pop', 'flare']) S[k].snap(0); S.jag.snap(1); for (const p of Object.values(Q)) { p.q.snap(0); p.goal = p.left = 0; } S.alpha = S.burst = 0; LIVE = null; J.on = false; REST.fill(0); PUSH.fill(0); PACE.fill(0); bits = []; S.n = 56; }
function tap() { quiet = held = 0; if (!S.on) number(S.n === 56 ? 59 : 56); set(!S.on); }

/* ---------- the clock ---------- */
// A frame per vsync only while something is being thrown about. At rest she breathes at a fraction of that, while another
// window is in use not at all, and a still picture (reduced motion) is drawn once. `rest` is the pause between two frames at rest, in milliseconds.
const REST_MS = { open: 1000 / 60, folded: 1000 / 30 }, LIVELY = 2.4;
const count = { frames: 0, ms: 0 };
let playing = false, loaded = false, hidden = false, raf = 0, timer = 0, last = 0, due = 0, quiet = 0, held = 0;
const lively = () => S.t < LIVELY || S.alpha !== S.alphaTo;
function wake() {
  if (!playing || !loaded || hidden || raf) return;
  clearTimeout(timer); timer = 0;
  const now = performance.now(), wait = Math.max(held - now, S.alpha === S.alphaTo ? quiet - now : 0); if (wait > 0) { timer = setTimeout(wake, Math.ceil(wait)); return; }
  raf = requestAnimationFrame(frame);
}
function frame(now) {
  raf = 0; if (!playing || hidden) { last = 0; return; }
  if (held > performance.now()) { last = 0; wake(); return; }
  const dt = last ? Math.min(.05, Math.max(0, now - last) / 1000) : 0, t0 = performance.now(); last = now;
  if (calm) S.alpha = S.alphaTo; else for (let left = dt; left > 1e-6; left -= 1 / 240) step(Math.min(left, 1 / 240));
  moveBits(dt); draw(); count.frames++; count.ms += performance.now() - t0;
  if (calm) { last = 0; return; }
  if (lively()) { due = now; raf = requestAnimationFrame(frame); return; }
  // Another window is in use, or the phone lies there untouched: she stops, eyes open, and picks up where she was at the next wake().
  if (!awake() && J.oL.v > .8) { last = 0; return; }
  // Aim at the next beat rather than a fixed pause from here, or every frame would slip by a vsync.
  const beat = S.on ? REST_MS.open : REST_MS.folded; due = Math.max(due + beat, now + 1);
  timer = setTimeout(() => { timer = 0; raf = requestAnimationFrame(frame); }, Math.max(0, due - now - 5));
}
function pause() { playing = false; cancelAnimationFrame(raf); clearTimeout(timer); raf = timer = last = 0; }

/* Bakes the layers, once. */
async function prepare() {
  if (!loaded) await ready;
  if (!loaded) { size(); paintParts(); soft?.warm(); if (calm) settle(); LIVE = score(); jelly(0); loaded = true; }
}
reset();
return {
  prepare,
  /* Draws her, baked or not; the promise settles when she is on screen. `after`: for so long she keeps the picture she has. */
  async start(after = 0) { if (after) quiet = performance.now() + after; playing = true; await prepare(); wake(); },
  fit(next) { room = next; size(); },
  /* Something happened after `awake` had said no. */
  wake,
  /* She keeps the picture she has for so long, whatever she was in the middle of; a tap on her ends it. */
  hold(ms) { held = performance.now() + ms; },
  /* Off the page: keeps the picture and its place in the performance, spends nothing. */
  stop: pause,
  setCalm(on) { if (calm === on) return; calm = on; if (LIVE) { if (on) settle(); else carry(); } wake(); },
  toggle: tap,
  get open() { return S.on; },
  count,
};
}

function measure(host) {
  const css = getComputedStyle(host), v = n => parseFloat(css.getPropertyValue(n)) || 0, w = host.offsetWidth, h = host.offsetHeight;
  const scale = host.getBoundingClientRect().width / w || 1; // Settings can zoom the whole interface
  return { w, h, density: Math.min(3, Math.max(1, (window.devicePixelRatio || 1) * scale)), unit: v('--pinwheel-unit'), past: v('--pinwheel-past'), under: v('--pinwheel-under') };
}
export const discAt = (hit, x, y, r) => { Object.assign(hit.style, { left: `${x}px`, top: `${y}px`, width: `${r * 2}px`, height: `${r * 2}px` }); };

/* Puts a figure on the page, wherever she is drawn: host > canvas + button. */
export function standOn({ host, hit }, figure) {
  // Answers a mouse on press, not on release. A finger that comes down may be about to scroll: it counts when it lifts, as a click.
  let answered = false;
  hit.addEventListener('pointerdown', e => { if (answered = e.button === 0 && e.pointerType !== 'touch') figure.toggle(); });
  hit.addEventListener('click', () => { if (!answered) figure.toggle(); answered = false; });
  hit.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); figure.toggle(); } });
  window.addEventListener('focus', () => figure.wake());
  const look = () => figure.fit(measure(host)), watch = new ResizeObserver(look);
  return Object.assign(Object.create(figure), {
    prepare() { look(); return figure.prepare(); },
    start(after) { watch.observe(host); look(); return figure.start(after); },
    stop() { figure.stop(); watch.disconnect(); },
  });
}

export function createPinwheel({ host, canvas, hit, art, calm, awake = () => document.hasFocus() }) {
  return standOn({ host, hit }, createFigure({ canvas, art, calm, awake, onSpot: (x, y, r) => discAt(hit, x, y, r), onOpen: on => hit.setAttribute('aria-pressed', String(on)), onFade: alpha => { canvas.style.opacity = alpha; } }));
}
