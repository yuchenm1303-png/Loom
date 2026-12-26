import assert from "node:assert/strict";
import test from "node:test";
import { LensFeel } from "../../src/components/portalLiquidFeel.ts";

/** Moves a pointer to the right at `pace` pixels a second, then lets it stop. */
function glide(fps, pace = 2000, moving = 0.4) {
  const feel = new LensFeel(0, 0, 80, 54, 25), seen = { behind: 0, longest: 0, shortest: 99, rested: 0 };
  let pointer = 0;
  for (let time = 0; time < 2.5; time += 1 / fps) {
    if (time < moving) pointer += pace / fps;
    feel.sense(pointer, 0, 1000 / fps);
    feel.step(1 / fps, { x: pointer, y: 0, width: 80, height: 54, reach: 25, shape: null, held: false, visible: true });
    const { width } = feel.drawn;
    // The pointer moves in steps, one a frame; the lens sees each step half a frame early.
    seen.behind = Math.max(seen.behind, pointer - feel.x.value + pace / fps / 2);
    if (time > 0.3) seen.longest = Math.max(seen.longest, width);
    if (time > moving) seen.shortest = Math.min(seen.shortest, width);
    // Movements of less than a pixel are not visible.
    if (Math.abs(pointer - feel.x.value) > 1 || Math.abs(width - 80) > 1) seen.rested = time - moving;
  }
  assert.ok(feel.settled, "the loop can sleep");
  return { ...seen, end: feel.x.value - pointer, width: feel.drawn.width };
}

test("the free lens trails, stretches, swings back and comes to rest", () => {
  const { behind, longest, shortest, rested, end, width } = glide(60);
  assert.ok(behind > 60 && behind < 150, `behind ${behind}`);
  assert.ok(longest > 95 && longest < 135, `longest ${longest}`);
  assert.ok(shortest > 58 && shortest < 78, `shortest ${shortest}`);
  assert.ok(rested > 0.2 && rested < 1, `rested ${rested}`);
  assert.ok(Math.abs(end) < 0.1 && Math.abs(width - 80) < 0.2);
});

test("it moves the same at 60 and 165 frames a second", () => {
  const a = glide(60), b = glide(165);
  for (const key of ["behind", "longest", "shortest"]) assert.ok(Math.abs(a[key] - b[key]) < 10, `${key} ${a[key]} ${b[key]}`);
});

test("a control catches a slow pointer, not one that passes by", () => {
  const feel = new LensFeel(0, 0, 80, 54, 25);
  feel.enter(0, 0);
  for (let i = 1; i <= 20; i++) feel.sense(i * 40, 0, 16);
  assert.ok(feel.passes(false) && feel.passes(true));
  for (let i = 0; i < 15; i++) feel.sense(800, 0, 16);
  assert.ok(!feel.passes(false));
});

test("it grows into a control with a small overshoot and arrives exactly", () => {
  const feel = new LensFeel(0, 0, 80, 54, 25);
  const free = { x: 0, y: 0, width: 80, height: 54, reach: 25, shape: null, held: false, visible: true };
  for (let i = 0; i < 120; i++) feel.step(1 / 60, free);
  let most = 0;
  for (let i = 0; i < 150; i++) {
    feel.step(1 / 60, { ...free, x: 100, width: 300, shape: "button", held: true });
    most = Math.max(most, feel.width.value);
  }
  assert.ok(most > 303 && most < 314, `most ${most}`);
  assert.ok(Math.abs(feel.x.value - 100) < 0.1 && Math.abs(feel.width.value - 300) < 0.1);
});

test("the rim reaches as far into the page as the control allows, and back again", () => {
  const feel = new LensFeel(0, 0, 80, 54, 25);
  const goal = { x: 0, y: 0, width: 80, height: 54, reach: 25, shape: null, held: false, visible: true };
  feel.step(1 / 60, goal);
  let least = 99;
  for (let i = 0; i < 60; i++) {
    feel.step(1 / 60, { ...goal, reach: 6, shape: "logo", held: true });
    least = Math.min(least, feel.reach.value);
  }
  assert.ok(Math.abs(feel.reach.value - 6) < 0.1 && least > 5.9, `it does not swing: ${least}`);
  for (let i = 0; i < 60; i++) feel.step(1 / 60, goal);
  assert.ok(Math.abs(feel.reach.value - 25) < 0.1);
});
