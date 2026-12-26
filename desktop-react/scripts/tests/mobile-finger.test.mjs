import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

// Nothing breaks when the two do not meet: the page only goes in leaps again (rubberBand.ts).
test("the app passes the finger on under the name the page listens to", () => {
  assert.match(read("../../../android/app/src/main/java/com/smirel/loom/MainActivity.kt"), /window\.__loomFinger\(\$now\)/);
  assert.match(read("../../src/mobile/finger.ts"), /__loomFinger \?\?= \(x, y\)/);
});
