// The phone's style layer: which desktop sheets reach it, and that its own sheet says each thing once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import postcss from "postcss";
import { fileURLToPath } from "node:url";
const at = (file) => fileURLToPath(new URL(`../../src/${file}`, import.meta.url));
const read = (file) => readFileSync(at(file), "utf8");
const sheets = (file, base) => [...read(file).matchAll(/^import "([^"]+\.css)";/gm)].map((match) => new URL(match[1], `file:///${base}`).pathname.slice(1));
const desktop = sheets("renderer-styles.ts", "");
const phone = sheets("mobile/shared-styles.ts", "mobile/");

/** Class names the phone's code can put on an element. One only ever written as ".name" is looked for, not drawn. */
async function drawn() {
  const result = await build({ entryPoints: [at("mobile/main.tsx")], bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic", logLevel: "silent",
    outdir: "out", loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty", ".woff2": "empty", ".mp4": "empty", ".gif": "empty" } });
  const code = result.outputFiles.map((file) => file.text).join("\n");
  const words = new Set(code.match(/(?<![.#\w-])[A-Za-z][\w-]*/g));
  const stems = new Set([...code.matchAll(/([A-Za-z][\w-]*-)\$\{/g)].map((match) => match[1]));  // `is-${tone}`
  return (name) => words.has(name) || [...name.matchAll(/-/g)].some((dash) => stems.has(name.slice(0, dash.index + 1)));
}
// In the phone's code but never on its screens: a page key, and the desktop's language page, which i18n brings along.
const NOT_DRAWN = new Set(["composer", "language-settings-dock", "language-settings-options"]);
const classes = (selector) => (selector.match(/[.#]-?[A-Za-z_][\w-]*/g) || []).map((name) => name.slice(1));
const NEGATED = /:not\((?:[^()]|\([^()]*\))*\)/g, CHOICE = /:(?:is|where|has)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g;
/** False only when some class the selector needs is never drawn. */
function reaches(selector, can) {
  const plain = selector.replace(NEGATED, "");
  if (!classes(plain.replace(CHOICE, "")).every(can)) return false;
  return [...plain.matchAll(CHOICE)].every((choice) => choice[1].split(",").some((option) => classes(option).every(can)));
}

test("the phone takes desktop sheets in the desktop's order", () => {
  assert.ok(phone.length > 5);
  assert.deepEqual(phone, desktop.filter((sheet) => phone.includes(sheet)));
});
test("no desktop sheet left out could dress anything the phone draws", async () => {
  const draws = await drawn();
  const can = (name) => !NOT_DRAWN.has(name) && draws(name);
  for (const name of ["m-composer", "transcript-scroll", "is-run"]) assert.ok(can(name), `the scan sees ${name}`);
  assert.equal(can("app-shell"), false);
  const missed = [];
  for (const sheet of desktop.filter((name) => !phone.includes(name))) {
    postcss.parse(read(sheet)).walkRules((rule) => {
      if (rule.parent?.type === "atrule" && /keyframes/.test(rule.parent.name)) return;
      for (const selector of rule.selectors) if (reaches(selector, can)) missed.push(`${sheet}: ${selector}`);
    });
  }
  assert.deepEqual(missed, [], "add the sheet to src/mobile/shared-styles.ts");
});
test("no keyboard carries the page across a height query", () => {
  // Crossing one makes the engine work out every style of the page anew: 200 ms on a phone, during which nothing moves.
  // What depends on the keyboard hangs on html[data-keyboard]; what is for a phone held sideways also asks for its width.
  const crossed = [];
  for (const sheet of [...phone, "mobile/mobile.css", "mobile/mobile-motion.css"]) postcss.parse(read(sheet)).walkAtRules("media", (rule) => {
    for (const query of rule.params.split(",")) if (/height|orientation|aspect-ratio/.test(query) && !(Number(/min-width:\s*(\d+)px/.exec(query)?.[1]) >= 560)) crossed.push(`${sheet}: ${query.trim()}`);
  });
  assert.deepEqual(crossed, []);
});
test("each thing on the phone is said once", () => {
  const seen = new Map(), twice = [];
  postcss.parse(read("mobile/mobile.css")).walkRules((rule) => {
    const scope = rule.parent.type === "atrule" ? `@${rule.parent.name} ${rule.parent.params} ` : "";
    for (const selector of rule.selectors) for (const node of rule.nodes) {
      if (node.type !== "decl") continue;
      const key = `${scope}${selector.replace(/\s+/g, " ").replace('html[data-loom-surface="mobile"] ', "")} { ${node.prop}`;
      if (seen.has(key)) twice.push(`${key} } lines ${seen.get(key)} and ${node.source.start.line}`);
      seen.set(key, node.source.start.line);
    }
  });
  assert.deepEqual(twice, [], "change the first one instead of adding a second below it");
});
test("corners and colours come from the phone's own scale", () => {
  const root = postcss.parse(read("mobile/mobile.css"));
  const tokens = root.nodes.find((node) => node.type === "rule");
  assert.equal(tokens.selector, 'html[data-loom-surface="mobile"]');
  const corner = /^(?:0|50%|999px|6px|inherit|var\(--m-radius(?:-mark|-control|-sheet)?\)|calc\(var\(--m-radius(?:-control)?\) - \d+px\))$/;
  const odd = [];
  root.walkDecls((decl) => {
    if (decl.parent === tokens) return;
    const at = `line ${decl.source.start.line} ${decl.prop}: ${decl.value.slice(0, 70)}`;
    if (/^border(-\w+){0,2}-radius$/.test(decl.prop) && !decl.value.split(/ (?![^(]*\))/).every((part) => corner.test(part))) odd.push(at);
    // Shadows and glows are light, not surfaces: they may be written where they fall.
    if (/^(color|background(-color)?|border(-\w+)*|fill|stroke|caret-color|accent-color)$/.test(decl.prop) && /#[0-9a-f]{3,8}\b|\brgba?\(\s*(?!0\b)/i.test(decl.value) && !/gradient|color-mix/.test(decl.value)) odd.push(at);
  });
  assert.deepEqual(odd, [], "name it in the token block of mobile.css, or use a size that is there");
});
test("the page is one tone, down to the system bars", () => {
  assert.match(read("mobile/mobile.css"), /--loom-workspace-canvas: var\(--loom-canvas\);\s+--loom-workspace-navigation: var\(--loom-canvas\);/);
  const page = /--loom-canvas:\s*(#[0-9a-f]{6})/i.exec(read("theme.css"))[1].toLowerCase();
  const bars = readFileSync(fileURLToPath(new URL("../../../android/app/src/main/res/values/themes.xml", import.meta.url)), "utf8");
  assert.equal(/<color name="canvas">(#[0-9a-f]{6})/i.exec(bars)[1].toLowerCase(), page);
});
