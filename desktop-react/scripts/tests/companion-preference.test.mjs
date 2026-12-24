import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../../src/petPreferences.ts", import.meta.url), "utf8")
  .replace(/^import .*$/m, "const useSyncExternalStore = (subscribe, snapshot) => { globalThis.unsubscribe = subscribe(() => { globalThis.changes++; }); return snapshot(); };");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

const store = new Map();
globalThis.window = Object.assign(new EventTarget(), {
  localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
});
globalThis.changes = 0;
const { companionOf, applyCompanion, useCompanion, DESKTOP_SETTINGS_STORAGE_KEY } =
  await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

test("the pinwheel is there unless something else was chosen", () => {
  assert.equal(companionOf(undefined), "pinwheel");
  assert.equal(companionOf({}), "pinwheel");
  assert.equal(companionOf({ companion: "dragon" }), "pinwheel");
  for (const choice of ["pinwheel", "pet", "off"]) assert.equal(companionOf({ companion: choice }), choice);
});

test("a pet that was switched on before there was a choice stays, and the choice overrides it", () => {
  assert.equal(companionOf({ petEnabled: true }), "pet");
  assert.equal(companionOf({ petEnabled: false }), "pinwheel");
  assert.equal(companionOf({ petEnabled: true, companion: "off" }), "off");
});

test("the saved choice is read, and a change reaches whoever is showing it", () => {
  store.set(DESKTOP_SETTINGS_STORAGE_KEY, JSON.stringify({ appearance: { companion: "off" } }));
  assert.equal(useCompanion(), "off");
  applyCompanion("pet");
  assert.equal(globalThis.changes, 1);
  globalThis.unsubscribe();
  assert.equal(useCompanion(), "pet", "this window's choice holds even where storage does not");
  globalThis.unsubscribe();
  store.set(DESKTOP_SETTINGS_STORAGE_KEY, "{broken");
  const event = Object.assign(new Event("storage"), { key: DESKTOP_SETTINGS_STORAGE_KEY });
  useCompanion();
  window.dispatchEvent(event);
  globalThis.unsubscribe();
  assert.equal(useCompanion(), "pinwheel", "unreadable settings fall back to the default");
  globalThis.unsubscribe();
});
