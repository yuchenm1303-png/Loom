/* How the lens moves: a drop that trails the pointer, swings into place and
 * wobbles. The numbers are those of wg.smirel.com, so that the lens feels the
 * same on both sites. No DOM here. */

export type FeelSpring = { value: number; velocity: number; target: number };

const spring = (value = 0): FeelSpring => ({ value, velocity: 0, target: value });
const jump = (s: FeelSpring, value: number) => { s.value = s.target = value; s.velocity = 0; };
const resting = (s: FeelSpring, near = 0.08) => Math.abs(s.target - s.value) < near && Math.abs(s.velocity) < near;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** Exact damped spring, the same at 60 and 165 frames a second. `speed` is how
 *  fast it answers; with a `damping` below 1 it swings beyond its target. */
export function stepFeel(s: FeelSpring, dt: number, speed: number, damping: number) {
  const away = s.value - s.target;
  if (away === 0 && s.velocity === 0) return;
  if (damping < 1) {
    const fade = damping * speed, turn = speed * Math.sqrt(1 - damping * damping);
    const side = (s.velocity + fade * away) / turn, e = Math.exp(-fade * dt);
    const cos = Math.cos(turn * dt), sin = Math.sin(turn * dt);
    s.value = s.target + e * (away * cos + side * sin);
    s.velocity = e * ((side * turn - fade * away) * cos - (away * turn + fade * side) * sin);
  } else {
    const side = s.velocity + speed * away, e = Math.exp(-speed * dt);
    s.value = s.target + e * (away + side * dt);
    s.velocity = e * (side - speed * (away + side * dt));
  }
}

const FOLLOW = 28, FOLLOW_SWING = 0.62, HOLD = 22, HOLD_SWING = 0.6, SHAPE = 17, WOBBLE = 21, WOBBLE_SWING = 0.3;
const STRETCH = 27; // pixels at most
const GONE = 0.3; // so small after the pointer has left that it can go
/** Pixels per millisecond. A faster pointer only passes by; from one control to the next it may be faster. */
const PASSING = 1.1, SLIDING = 2.2;
const SLOW = 34, SLOW_FRAMES = 10; // this many frames of more than this many milliseconds

/** The damping for a change of size: it swings on, but never by more than a few pixels. */
function swing(change: number) {
  const part = Math.log(Math.min(0.2, 9 / Math.max(Math.abs(change), 1)));
  return -part / Math.hypot(Math.PI, part);
}

export type FeelGoal = {
  /** Where the lens wants to be, and its size there. */
  x: number; y: number; width: number; height: number;
  /** How far its rim reaches into the page. */
  reach: number;
  /** The control it is held by, or what else gives it its size. */
  shape: unknown;
  held: boolean;
  visible: boolean;
};

export class LensFeel {
  readonly x: FeelSpring; readonly y: FeelSpring;
  readonly width: FeelSpring; readonly height: FeelSpring;
  readonly reach: FeelSpring;
  /** 0 to 1: held by a control, there at all, pressed. */
  readonly held = spring(); readonly grown = spring(); readonly pressure = spring();
  private longer = spring(); private taller = spring();
  private swingX = 1; private swingY = 1;
  private shape: unknown = undefined;
  private shown = false;
  private pressed = false;
  private slowFrames = 0;
  private seenX = 0; private seenY = 0;
  /** Of the pointer, in pixels per millisecond, smoothed. */
  speed = 0;

  constructor(x: number, y: number, width: number, height: number, reach: number) {
    this.x = spring(x); this.y = spring(y); this.width = spring(width); this.height = spring(height); this.reach = spring(reach);
  }

  /** The pointer comes in; it is likely on its way somewhere. */
  enter(x: number, y: number) { this.seenX = x; this.seenY = y; this.speed = 2; }

  /** Once a frame: how fast the pointer is. A start shows at once, a stop within some frames. */
  sense(x: number, y: number, elapsedMs: number) {
    const took = Math.max(elapsedMs, 1), pace = Math.hypot(x - this.seenX, y - this.seenY) / took;
    this.speed += (pace - this.speed) * (1 - Math.exp(-took / (pace > this.speed ? 8 : 25)));
    this.seenX = x; this.seenY = y;
    this.slowFrames = Math.max(0, this.slowFrames + (elapsedMs > SLOW ? 1 : -1));
  }

  /** Whether the pointer is too fast to be caught by a control. */
  passes(fromControl: boolean) {
    return this.speed > (fromControl ? SLIDING : PASSING);
  }

  /** The computer does not keep up; the lens should be drawn less finely. */
  get slow() { return this.slowFrames >= SLOW_FRAMES; }

  press() { this.pressed = true; this.pressure.target = 1; this.pressure.velocity = Math.max(this.pressure.velocity, 8); }
  release() {
    if (!this.pressed) return;
    this.pressed = false;
    this.pressure.target = 0;
    this.pressure.value = Math.max(this.pressure.value, 0.22);
    this.pressure.velocity = Math.min(this.pressure.velocity, -3.5);
  }

  step(dt: number, goal: FeelGoal) {
    if (goal.visible && !this.shown) { // it forms where the pointer is, not where it was last
      jump(this.x, goal.x); jump(this.y, goal.y); jump(this.width, goal.width); jump(this.height, goal.height); jump(this.reach, goal.reach);
      for (const s of [this.held, this.grown, this.longer, this.taller]) jump(s, 0);
      this.shape = goal.shape;
      this.shown = true;
    }
    if (goal.visible) { this.x.target = goal.x; this.y.target = goal.y; }
    if (goal.shape !== this.shape) {
      this.swingX = swing(goal.width - this.width.value);
      this.swingY = swing(goal.height - this.height.value);
      this.shape = goal.shape;
    }
    this.width.target = goal.width;
    this.height.target = goal.height;
    this.reach.target = goal.reach;

    this.held.target = goal.held ? 1 : 0;
    for (const s of [this.held, this.reach]) stepFeel(s, dt, 18, 1);
    // Held it moves softly; let go it still clings for a moment, then keeps up with the pointer.
    const soft = goal.held ? 1 : clamp(this.held.value, 0, 1);
    for (const s of [this.x, this.y]) stepFeel(s, dt, FOLLOW + (HOLD - FOLLOW) * soft, FOLLOW_SWING + (HOLD_SWING - FOLLOW_SWING) * soft);
    stepFeel(this.width, dt, SHAPE, this.swingX);
    stepFeel(this.height, dt, SHAPE, this.swingY);
    this.grown.target = goal.visible ? 1 : 0;
    stepFeel(this.grown, dt, goal.visible ? 17 : 24, goal.visible ? 0.48 : 1);
    stepFeel(this.pressure, dt, this.pressed ? 24 : 18, this.pressed ? 0.7 : 0.34);
    // It stretches the way it moves; when it stops, it swings back past its shape.
    const pull = (velocity: number) => STRETCH * Math.tanh(Math.abs(velocity) / 1500) * (1 - 0.5 * soft);
    this.longer.target = pull(this.x.velocity);
    this.taller.target = pull(this.y.velocity);
    for (const s of [this.longer, this.taller]) stepFeel(s, dt, WOBBLE, WOBBLE_SWING);
    if (!goal.visible && this.grown.value < GONE) this.shown = false;
  }

  /** Still to be drawn: also while it shrinks after the pointer has left. */
  get visible() { return this.shown; }

  /** The size to draw: stretched along the movement, thinner across, wider when pressed. */
  get drawn() {
    const along = this.longer.value, up = this.taller.value, squeeze = clamp(this.pressure.value, -0.5, 1.1);
    const size = 0.45 + 0.55 * this.grown.value, width = this.width.value, height = this.height.value;
    return {
      width: Math.max(4, (width + along - up * 0.35 + Math.min(width * 0.04, 6) * squeeze) * size),
      height: Math.max(4, (height + up - along * 0.35 - height * 0.09 * squeeze) * size),
    };
  }

  get settled() {
    return this.speed < 0.01 &&
      [this.x, this.y, this.width, this.height, this.reach, this.longer, this.taller].every(s => resting(s)) &&
      [this.held, this.grown, this.pressure].every(s => resting(s, 0.004));
  }
}
