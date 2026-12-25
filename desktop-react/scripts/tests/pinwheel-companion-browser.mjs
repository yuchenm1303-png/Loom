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
/** The update notice of the test page lies over the window's corner; people wait for it to go or close it. */
const clearCorner = (page) => page.addStyleTag({ content: ".ui-update-notice { display: none; }" });
/** Presses the 对话/建造 switch and tells, frame by frame, where she is and how much of her can be seen. */
const crossing = (page, space) => page.evaluate(async (index) => {
  const frames = [];
  document.querySelectorAll(".thread-header-actions .pf-toggle [role=radio]")[index].click();
  const t0 = performance.now();
  for (let quiet = 0; quiet < 30 && performance.now() - t0 < 9000;) {
    await new Promise(requestAnimationFrame);
    const her = document.querySelector(".pinwheel");
    let seen = her ? 1 : 0;
    for (let node = her; node; node = node.parentElement) seen *= getComputedStyle(node).visibility === "hidden" ? 0 : Number(getComputedStyle(node).opacity);
    const box = her?.getBoundingClientRect();
    const morphing = document.querySelector("[data-morph], [data-mode-morph], .mode-shell") !== null;
    frames.push({ t: performance.now() - t0, seen, at: box ? `${Math.round(box.right)},${Math.round(box.bottom)}` : "", shell: document.querySelector(".mode-shell") !== null });
    quiet = !morphing && performance.now() - t0 > 900 ? quiet + 1 : 0;
  }
  return frames;
}, space === "build" ? 1 : 0);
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
    // The disc swings meanwhile, and a pointer sent to where it was a moment ago may miss it: what landed counts.
    await page.evaluate(() => { window.landed = 0; document.querySelector(".pinwheel > button").addEventListener("pointerdown", () => { window.landed += 1; }); });
    for (let i = 0; i < 7; i += 1) { await tap(page); await page.waitForTimeout(60); }
    const landed = await page.evaluate(() => window.landed);
    assert.ok(landed >= 5, `${landed} of seven quick taps found the disc`);
    assert.equal(await isOpen(page), String(landed % 2 === 1), "every quick tap counts");
    if (landed % 2 === 0) await tap(page);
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
    assert.ok(room.gap > 150, `the last words end above the open pinwheel (${room.gap})`);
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

  async "goes along to the build space and back, and is never seen on the way"() {
    const page = await open("?project=live", { width: 1280, height: 800 });
    await clearCorner(page);
    await tap(page);
    await page.evaluate(() => { document.querySelector(".pinwheel").dataset.mark = "same"; });
    for (const [space, place] of [["build", "build"], ["talk", "composer"], ["build", "build"], ["talk", "composer"]]) {
      const frames = await crossing(page, space);
      const name = `to ${space}`;
      assert.ok(frames.some((frame) => !frame.seen), `${name}: she fades out`);
      const jump = frames.find((frame, index) => index && frame.at !== frames[index - 1].at && (frame.seen > .03 || frames[index - 1].seen > .03));
      assert.equal(jump, undefined, `${name}: she changes places unseen`);
      const flies = frames.find((frame) => frame.shell)?.t ?? 0;  // the last of her fade may still show in its first frames
      assert.ok(!frames.some((frame) => frame.shell && frame.seen > .5 && frame.t > flies + 60), `${name}: nor stands about while the message box flies`);
      assert.equal(frames.at(-1).seen, 1, `${name}: she is back at the end`);
      assert.equal(await page.locator(`.pinwheel-perch[data-place="${place}"] > .pinwheel[data-mark="same"]`).count(), 1, `${name}: the same figure`);
      assert.equal(await isOpen(page), "true", `${name}: as she was left`);
    }
    await crossing(page, "build");
    const corner = await page.evaluate(() => {
      const [stage, disc] = [".project-mode-stage", ".pinwheel > button"].map((selector) => document.querySelector(selector).getBoundingClientRect());
      return { below: stage.bottom - disc.bottom, right: stage.right - disc.right };
    });
    assert.ok(corner.below > 0 && corner.below < 90 && corner.right > 40 && corner.right < 220, `in the bottom right corner: ${JSON.stringify(corner)}`);
    await tap(page);
    assert.equal(await isOpen(page), "false", "and she answers there too");
    return page;
  },

  async "gives the corner up to the hub's cards, and sits on the timeline"() {
    const page = await open("?project=live", { width: 1280, height: 800 });
    await clearCorner(page);
    // The Host's answer, with as many agents as the test wants and a timeline when it wants one.
    await page.evaluate(() => {
      window.hub = { agents: 1, timeline: false };
      const base = window.loom;
      window.loom = new Proxy(base, { get: (target, key) => key !== "call" ? target[key] : async (method, args) => {
        const result = await target.call(method, args);
        if (method !== "projectRun/overview" || !result.run) return result;
        result.agents = Array.from({ length: window.hub.agents }, (_, index) => ({ ...result.agents[0], id: `agent-${index}`, runId: `child-${index + 4}` }));
        const now = Date.now() / 1000;
        if (window.hub.timeline) result.timeline = [{ id: "span", runId: "child-1", taskId: "task-1", phase: "working", start: now - 900, end: now - 60, tokens: 1000, state: "ok" }];
        return result;
      } });
    });
    await crossing(page, "build");
    const perch = page.locator('.pinwheel-perch[data-place="build"]');
    const seated = () => perch.evaluate((node) => node.dataset.aside === undefined && getComputedStyle(node).opacity === "1");
    const until = async (wanted, what) => {
      for (let i = 0; i < 90; i += 1) { if (await seated() === wanted) return; await page.waitForTimeout(100); }
      assert.fail(what);
    };
    const onCard = () => page.evaluate(() => {
      const her = document.querySelector(".pinwheel > button").getBoundingClientRect();
      return [...document.querySelectorAll(".pf-stage .pf-card, .pf-stage .pf-loom")].some((card) => {
        const box = card.getBoundingClientRect();
        return box.right > her.left && box.left < her.right && box.bottom > her.top + 2 && box.top < her.bottom - 2;
      });
    });
    await until(true, "with one agent the corner is hers");
    assert.equal(await onCard(), false);

    await page.evaluate(() => { window.hub.agents = 5; });
    await until(false, "five agents need the column down to its foot");
    await page.waitForTimeout(400);
    const away = await drawn(page);
    await page.waitForTimeout(500);
    assert.equal(await drawn(page), away, "away she draws nothing");
    assert.equal(await page.evaluate(() => { const hit = document.querySelector(".pinwheel > button"); hit.focus(); return document.activeElement === hit; }), false, "and cannot be reached by keyboard");

    await page.evaluate(() => { window.hub.agents = 1; });
    await until(true, "she comes back when there is room");
    await page.evaluate(() => {
      window.hub.timeline = true;
      window.hops = 0;
      const perch = document.querySelector('.pinwheel-perch[data-place="build"]');
      let last;
      const look = () => {
        const { right, bottom } = perch.firstElementChild.getBoundingClientRect();
        const now = { at: `${right},${bottom}`, seen: Number(getComputedStyle(perch).opacity) };
        if (last && last.at !== now.at && Math.max(last.seen, now.seen) > .03) window.hops += 1;
        last = now;
        requestAnimationFrame(look);
      };
      look();
    });
    await page.locator(".pf-loom").waitFor();
    await page.waitForFunction(() => document.querySelector(".pinwheel-perch").style.getPropertyValue("--seat-bottom") !== "0px");
    await until(true, "she sits down again");
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => window.hops), 0, "she changes seats unseen");
    const edge = await page.evaluate(() => document.querySelector(".pf-loom").getBoundingClientRect().top - document.querySelector(".pinwheel").getBoundingClientRect().bottom);
    assert.ok(Math.abs(edge) <= 1.5, `on the timeline's upper edge (${edge})`);
    assert.equal(await onCard(), false);
    return page;
  },

  async "steps aside in a build space too narrow for columns"() {
    const page = await open("", { width: 900, height: 700 });
    await crossing(page, "build");
    await page.waitForTimeout(400);
    assert.equal(await page.locator('.pinwheel-perch[data-place="build"][data-aside]').count(), 1);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(1600);
    assert.equal(await page.locator('.pinwheel-perch[data-place="build"][data-aside]').count(), 0, "and comes back with the room");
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
    await crossing(page, "build");
    await page.locator('.pinwheel-perch[data-place="build"] > .pinwheel').waitFor();
    await choose(page, "off");
    await page.locator(".pinwheel-perch").waitFor({ state: "detached" });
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
