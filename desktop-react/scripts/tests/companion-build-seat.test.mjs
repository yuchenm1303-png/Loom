import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../../src/components/pinwheel/buildSeat.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { chooseSeat } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

const box = (left, top, right, bottom) => ({ left, top, right, bottom });
const room = { width: 1004, height: 746 };
const hub = [box(63, 215, 245, 390), box(300, 242, 684, 441), box(300, 471, 600, 545)]; // the idle hub at 1280 x 800

test("an idle hub leaves her the corner at her usual size", () => {
  assert.deepEqual(chooseSeat(room, hub), { right: 12, bottom: 0, unit: .215 });
});

test("a card that needs the corner makes her smaller, then sends her away", () => {
  assert.deepEqual(chooseSeat(room, [...hub, box(300, 500, 740, 700)]), { right: 12, bottom: 0, unit: .172 });
  assert.equal(chooseSeat(room, [...hub, box(740, 560, 976, 690)]), null);
  assert.equal(chooseSeat({ width: 200, height: 746 }, []), null, "a stage narrower than she is");
});

test("room is asked for with the pinwheel open, which is taller than the folded picture", () => {
  const above = (gap) => box(768, 300, 976, 746 - gap);
  assert.equal(chooseSeat(room, [above(110)]), null, "folded she would have fitted under this card");
  assert.equal(chooseSeat(room, [above(125)]).unit, .172);
  assert.equal(chooseSeat(room, [above(155)]).unit, .215);
});

test("a timeline along the bottom carries her on its right end", () => {
  const timeline = box(28, 594, 976, 716);
  assert.deepEqual(chooseSeat(room, hub, timeline), { right: 1004 - 976 + 14, bottom: 746 - 594, unit: .172 });
  assert.equal(chooseSeat(room, [...hub, box(740, 400, 976, 580)], timeline), null, "with a card right above it there is no room");
});

test("beside a timeline that ends short of a wide stage she takes the corner instead", () => {
  const wide = { width: 1644, height: 1026 };
  const crowded = [box(1130, 780, 1364, 900)];
  assert.deepEqual(chooseSeat(wide, crowded, box(280, 930, 1364, 1000)), { right: 12, bottom: 0, unit: .172 });
  assert.equal(chooseSeat(wide, crowded, box(280, 930, 1450, 1000)), null);
});
