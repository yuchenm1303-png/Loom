// The pinwheel companion in the real app: where it stands, what it answers to, and what it must leave alone.
// Needs a Vite server for this folder (LOOM_TEST_ORIGIN), playwright-core and a Chromium, like the other *-browser tests.
import assert from "node:assert/strict";

const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const origin = (process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5173").replace(/\/$/, "");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH, headless: true, args: ["--no-proxy-server"] });

const drawn = (page) => page.evaluate(() => window.pinwheelFrames);
const isOpen = (page) => page.locator(".pinwheel > button").getAttribute("aria-pressed");
async function disc(page) { // it moves with the pinwheel, so it is aimed at like a person does, not waited for to stand still
  const box = await page.locator(".pinwheel > button").boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
}
const tap = async (page) => page.mouse.click(...await disc(page));
const choose = (page, companion) => page.evaluate((value) => {
  const key = "loom.settings.desktop.v2";
  const saved = JSON.parse(localStorage.getItem(key) || "{}");
  saved.appearance = { ...saved.appearance, companion: value };
  localStorage.setItem(key, JSON.stringify(saved));
  window.dispatchEvent(new StorageEvent("storage", { key }));
}, companion);

async function open(query = "", viewport = { width: 1100, height: 731 }) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1.5 });
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  await page.addInitScript(() => {
    window.pinwheelFrames = 0;
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...box) {
      if (this.canvas.closest?.(".pinwheel")) window.pinwheelFrames += 1;
      return clear.apply(this, box);
    };
  });
  await page.goto(`${origin}/scripts/fixtures/live-app.html${query}`);
  await page.locator(".pinwheel > button[style]").waitFor({ timeout: 45000 });
  await page.waitForTimeout(500);
  return page;
}

const checks = {
  async "stands on the composer's right end and answers on press"() {
    const page = await open();
    const place = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const [composer, disc, bar] = [box(".composer"), box(".pinwheel > button"), document.querySelector(".project-git-bar")];
      const last = [...bar.children].at(-1).getBoundingClientRect();
      return { above: composer.top - disc.bottom, fromRight: composer.right - disc.right, inside: disc.left - composer.left, clearOfBar: disc.left - last.right };
    });
    assert.ok(place.above > -30 && place.above < 60, `the disc rests at the composer's edge (${place.above})`);
    assert.ok(place.fromRight > 0 && place.fromRight < 200 && place.inside > 300, "on its right end");
    assert.ok(place.clearOfBar > 60, `the project line ends before her (${place.clearOfBar})`);

    assert.equal(await isOpen(page), "false");
    const [x, y] = await disc(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    assert.equal(await isOpen(page), "true", "a press is enough, the release is not waited for");
    await page.mouse.up();
    assert.equal(await isOpen(page), "true");
    await page.waitForTimeout(900);
    await tap(page);
    assert.equal(await isOpen(page), "false");
    for (let i = 0; i < 7; i += 1) { await tap(page); await page.waitForTimeout(60); }
    assert.equal(await isOpen(page), "true", "seven quick taps end open");
    await page.locator(".pinwheel > button").focus();
    await page.keyboard.press("Enter");
    assert.equal(await isOpen(page), "false");
    await page.locator(".composer textarea").click();
    await page.keyboard.type("a b");
    assert.equal(await isOpen(page), "false", "typing is not for her");
    assert.equal(await page.locator(".composer textarea").inputValue(), "a b");
    return page;
  },

  async "covers no text at the end of the conversation, and lets everything but the disc through"() {
    const page = await open("?changes=1");
    const room = await page.evaluate(() => {
      const scroll = document.querySelector(".transcript-scroll");
      scroll.scrollTop = scroll.scrollHeight;
      const words = [...document.querySelectorAll(".transcript .markdown-body")].at(-1).getBoundingClientRect();
      const composer = document.querySelector(".composer").getBoundingClientRect();
      const stage = document.querySelector(".pinwheel").getBoundingClientRect();
      const under = document.elementFromPoint(stage.right - 60, composer.top - 40);
      return { gap: composer.top - words.bottom, passes: !under.closest(".pinwheel") };
    });
    assert.ok(room.gap > 175, `the last words end above the open pinwheel (${room.gap})`);
    assert.ok(room.passes, "a click beside the disc reaches what is under it");
    return page;
  },

  async "stays behind the composer and the panels that open from it"() {
    const page = await open();
    const order = await page.evaluate(() => {
      const z = (selector) => Number(getComputedStyle(document.querySelector(selector)).zIndex);
      const fade = Number(getComputedStyle(document.querySelector(".conversation-stage"), "::before").zIndex) || 0;
      return [fade, z(".pinwheel-perch"), z(".composer-wrap")];
    });
    assert.ok(order[0] < order[1] && order[1] < order[2], `fade < her < composer: ${order}`);
    return page;
  },

  async "is the same figure after a visit to the build space"() {
    const page = await open();
    await tap(page);
    await page.evaluate(() => { document.querySelector(".pinwheel").dataset.mark = "same"; });
    const [talk, build] = [page.locator(".pf-toggle button").first(), page.locator(".pf-toggle button").last()];
    await build.click();
    await page.locator(".pinwheel").waitFor({ state: "detached", timeout: 8000 });
    await page.waitForTimeout(300);
    const away = await drawn(page);
    await page.waitForTimeout(500);
    assert.equal(await drawn(page), away, "off the page she draws nothing");
    await talk.click();
    await page.locator('.pinwheel[data-mark="same"]').waitFor({ timeout: 8000 });
    assert.equal(await isOpen(page), "true", "and is found as she was left");
    return page;
  },

  async "draws at a resting pace, and not at all when nobody is looking"() {
    const page = await open();
    await page.waitForTimeout(1500);
    const pace = async () => { const from = await drawn(page); await page.waitForTimeout(1500); return (await drawn(page) - from) / 1.5; };
    const folded = await pace();
    assert.ok(folded > 12 && folded < 36, `about 30 pictures a second at rest, not one per vsync (${folded})`);
    await page.evaluate(() => { document.hasFocus = () => false; });
    await page.waitForTimeout(2500); // a blink may have to finish first
    assert.equal(await pace(), 0, "another window is in use");
    await page.evaluate(() => { delete document.hasFocus; window.dispatchEvent(new Event("focus")); });
    assert.ok(await pace() > 12, "she goes on when this one is back");
    return page;
  },

  async "holds still with reduced motion"() {
    const page = await open("?reduced=1");
    const from = await drawn(page);
    await page.waitForTimeout(900);
    assert.equal(await drawn(page), from, "a still picture is drawn once");
    await tap(page);
    await page.waitForTimeout(400);
    assert.equal(await isOpen(page), "true");
    assert.ok(await drawn(page) - from <= 3, "a tap swaps the picture");
    return page;
  },

  async "leaves without a trace when switched off, and never shares the edge with the pet"() {
    const page = await open();
    const gap = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".transcript")).paddingBottom));
    const withHer = await gap();
    await choose(page, "off");
    await page.locator(".pinwheel-perch").waitFor({ state: "detached" });
    assert.ok(await gap() <= 28 && withHer > 150, "the conversation gets its room back");
    await choose(page, "pet");
    await page.locator(".loom-pet").waitFor();
    assert.equal(await page.locator(".pinwheel").count(), 0);
    await choose(page, "pinwheel");
    await page.locator(".pinwheel > button").waitFor();
    assert.equal(await page.locator(".loom-pet").count(), 0);
    return page;
  },

  async "steps aside where the column is too narrow for her"() {
    const page = await open("", { width: 760, height: 700 });
    await page.setViewportSize({ width: 560, height: 700 });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => ({ column: document.querySelector(".workspace").clientWidth, shown: document.querySelector(".pinwheel").offsetWidth }));
    assert.ok(narrow.column <= 460, `the test really made the column narrow (${narrow.column})`);
    assert.equal(narrow.shown, 0);
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.waitForTimeout(500);
    const from = await drawn(page);
    await page.waitForTimeout(600);
    assert.ok(await drawn(page) > from, "and comes back with the room");
    return page;
  },
};

try {
  const only = process.argv[2];
  const queue = Object.entries(checks).filter(([name]) => !only || name.includes(only));
  const failures = [];
  // Three pages at a time: more of them starve each other of frames.
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, check] = next;
      try {
        const page = await check();
        assert.deepEqual(page.errors, [], "no page errors");
        await page.close();
        console.log(`ok - ${name}`);
      } catch (error) {
        failures.push(name);
        console.error(`not ok - ${name}\n  ${error.message}`);
      }
    }
  }));
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
