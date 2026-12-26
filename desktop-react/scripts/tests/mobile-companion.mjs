// The pinwheel companion on the phone (src/mobile/companion.tsx): where she stands, that the end of every page is clear of her,
// that the page scrolls behind her and under a finger that starts on her,
// that a conversation slides in and out with her, and that she costs nothing when nobody looks.
// Usage: node scripts/tests/mobile-companion.mjs [part of a check's name]
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
const PHONE = { width: 390, height: 844 }, KEYBOARD_UP = { width: 390, height: 520 };
async function open({ query = "", viewport = PHONE, reducedMotion = "no-preference", summoned = true, noThread = false } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, colorScheme: "dark", reducedMotion });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  // The page's clock can be put forward: half a minute without a touch is not waited for.
  // Her pictures can only be counted, and her clock put forward, where she is drawn by the page itself.
  if (noThread) await page.addInitScript(() => { delete window.Worker; });
  await page.addInitScript(() => { const now = performance.now.bind(performance); window.ahead = 0; performance.now = () => now() + window.ahead; });
  await page.goto(`${origin}/scripts/fixtures/mobile.html${query}`);
  await page.locator(".m-nav").waitFor();
  if (summoned) await page.waitForFunction(() => document.querySelector(".pinwheel > button")?.style.width);
  return page;
}
const LIVE = ".pinwheel:not([data-still])";
const back = (page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("loom:mobile-back", { cancelable: true })));
const tab = (page, name) => page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name }).click();
const row = (page, name) => page.locator('.m-body[data-side="0"]').getByRole("button", { name }).first();
const disc = (page) => page.locator(`${LIVE} > button`);
/** The disc lets touches through to the page, so for the browser it is never what is touched. */
const tapDisc = (page) => disc(page).tap({ force: true });
/** A finger that goes from `from` by `dy`, and lifts. */
async function drag(page, from, dy) {
  const session = await page.context().newCDPSession(page);
  const touch = (type, y) => session.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: from.x, y }] });
  await touch("touchStart", from.y);
  for (let i = 1; i <= 10; i += 1) { await touch("touchMove", from.y + dy * i / 10); await page.waitForTimeout(12); }
  await page.waitForTimeout(80);
  await touch("touchEnd");
  await session.detach();
}
const middle = async (locator) => { const box = await locator.boundingBox(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; };
/** Where she is and how much of her shows, what covers her foot, and what she would lie on. */
const look = (page) => page.evaluate((live) => {
  const her = document.querySelector(live);
  if (!her) return { place: null, seen: 0, moving: false };
  let seen = her.offsetWidth ? 1 : 0;
  for (let node = her; node; node = node.parentElement) { const css = getComputedStyle(node); seen *= css.visibility === "hidden" ? 0 : Number(css.opacity); }
  const perch = her.parentElement, box = her.getBoundingClientRect();
  const place = perch.closest(".m-branches") ? "rail" : perch.closest(".m-composer") ? "box" : "pill";
  const under = document.querySelector({ rail: ".m-branch-track", box: ".m-screen .m-composer-box", pill: ".m-new button" }[place])?.getBoundingClientRect() ?? { top: NaN, right: NaN };  // the pill leaves with its page
  const unit = parseFloat(getComputedStyle(her).getPropertyValue("--pinwheel-unit"));
  const foot = box.bottom - parseFloat(getComputedStyle(her).getPropertyValue("--pinwheel-under"));
  // Measured from the picture: open, she reaches 1340 by 660 drawing units left of and above the end of her set.
  const end = box.right - parseFloat(getComputedStyle(her).getPropertyValue("--pinwheel-past"));
  const reach = { left: end - 1340 * unit, right: end, top: foot - 660 * unit, bottom: foot };
  const covered = [...document.querySelectorAll('.m-body[data-side="0"] .m-row, .m-body[data-side="0"] .m-wait-card, .m-screen .transcript-scroll :is(p, li, pre, button), .m-build-summary .tick-slot, .m-place > span')]
    .filter((node) => (place === "pill") === Boolean(node.closest(".m-body")))
    .filter((node) => { const text = node.getBoundingClientRect(); return text.width && text.right > reach.left && text.left < reach.right && text.bottom > reach.top && text.top < reach.bottom; })
    .map((node) => node.textContent.slice(0, 30));
  const moving = document.querySelector(".m-screen")?.getAnimations().some((animation) => animation.playState === "running") ?? false;
  return { place, seen, moving, reach, open: her.querySelector("button").getAttribute("aria-pressed") === "true", foot: Math.round((foot - under.top) * 10) / 10, inside: reach.left >= 0 && end <= under.right - 14, covered };
}, LIVE);
const until = async (page, wanted, what) => {
  let now;
  for (let i = 0; i < 60; i += 1) { now = await look(page); if (wanted(now)) { await page.waitForTimeout(60); return look(page); } await page.waitForTimeout(50); }
  assert.fail(`${what}: ${JSON.stringify(now)}`);
};
const standing = (place) => (now) => now.place === place && now.seen === 1 && !now.moving;
const gone = (now) => now.seen === 0;
const stands = (now, what) => { assert.equal(now.foot, 0, `${what}: on the edge`); assert.ok(now.inside, `${what}: on its straight part`); assert.deepEqual(now.covered, [], `${what}: covers nothing, even open`); };
/** One frame after another while something happens. */
const watch = (page) => page.evaluate((live) => {
  window.seen = [];
  const frame = () => {
    const her = document.querySelector(live), box = her?.getBoundingClientRect();
    let shown = her ? 1 : 0;
    for (let node = her?.closest(".pinwheel-perch"); node && !node.matches(".m-shell, .m-screen"); node = node.parentElement) shown *= Number(getComputedStyle(node).opacity);
    const screen = document.querySelector(".m-screen")?.getBoundingClientRect().left;
    window.seen.push({ shown, lives: document.querySelectorAll(live).length, home: document.querySelectorAll(".m-shell .pinwheel").length, onScreen: Boolean(her?.closest(".m-screen")), off: box && her.closest(".m-screen") ? Math.round(box.right - screen) : null });
    window.watching = requestAnimationFrame(frame);
  };
  cancelAnimationFrame(window.watching);
  frame();
}, LIVE);
const frames = (page) => page.evaluate(() => window.seen);
/** A changing number while she moves, the same one while she does not. */
const drawn = (page) => page.evaluate((live) => { const canvas = document.querySelector(`${live} > canvas`); return canvas.toDataURL().length + canvas.toDataURL().slice(-4000); }, LIVE);
const toEnd = (page, end) => page.locator(".m-screen .transcript-scroll").evaluate((node, last) => { node.scrollTop = last ? 1e6 : node.scrollTop - 200; }, end);

const checks = {
  async "stands on the pill, the message box and the rail, and covers nothing there"() {
    const page = await open();
    stands(await until(page, standing("pill"), "on the first page"), "pill");
    await row(page, /升级 Electron 44/).click();
    stands(await until(page, standing("box"), "in a conversation"), "message box");
    await back(page);
    await until(page, standing("pill"), "back on the list");
    await tab(page, "建造");
    await page.waitForTimeout(400);
    await page.locator(".m-new button").click();
    const rail = await until(page, standing("rail"), "in a build");
    stands(rail, "rail");
    await tapDisc(page);
    await page.waitForTimeout(700);
    const opened = await until(page, standing("rail"), "open on the rail");
    assert.equal(opened.open, true);
    stands(opened, "open");
    await page.setViewportSize({ width: 320, height: 640 });
    await page.waitForTimeout(300);
    stands(await until(page, standing("rail"), "on a narrow phone"), "beside the words of a narrow phone");
    return page;
  },

  async "slides in and out with the conversation, one figure that leaves her picture behind"() {
    const page = await open({ noThread: true });
    await until(page, standing("pill"), "on the first page");
    await tapDisc(page);
    await page.evaluate((live) => { document.querySelector(live).dataset.mark = "same"; }, LIVE);
    await page.waitForTimeout(500);
    for (const way of ["in", "out"]) {
      await watch(page);
      // Counted in the page: on a busy computer a look from outside comes too late.
      await page.evaluate((live) => {
        const canvas = document.querySelector(`${live} > canvas`), pen = canvas.getContext("2d"), clear = CanvasRenderingContext2D.prototype.clearRect;
        window.drew = []; window.sizes = 0; window.taken = 0;
        pen.clearRect = function (...box) { window.drew.push(performance.now()); return clear.apply(this, box); };
        window.moves?.disconnect(); window.moves = new MutationObserver((changes) => { for (const change of changes) if (change.type === "attributes") window.sizes += 1; else if ([...change.addedNodes].includes(canvas.parentElement)) window.taken ||= performance.now(); });
        window.moves.observe(document.body, { childList: true, subtree: true });
        window.moves.observe(canvas, { attributes: true, attributeFilter: ["width"] });
      }, LIVE);
      if (way === "in") await row(page, /升级 Electron 44/).click(); else await back(page);
      await page.waitForFunction(() => window.taken && window.drew.at(-1) > window.taken + 600);
      const { first, sizes } = await page.evaluate(() => ({ first: window.drew.find((at) => at > window.taken) - window.taken, sizes: window.sizes }));
      assert.ok(first > 400, `${way}: the slide has the phone to itself (she drew after ${Math.round(first)} ms)`);
      assert.equal(sizes, 0, `${way}: the same size is not made again`);
      const film = await frames(page);
      assert.ok(film.every((frame) => frame.lives === 1), `${way}: there is one of her`);
      assert.ok(film.every((frame) => frame.home >= 1), `${way}: the list is never without her`);
      assert.ok(film.every((frame) => frame.shown === 1), `${way}: she does not blink`);
      const offsets = new Set(film.filter((frame) => frame.onScreen).map((frame) => frame.off));
      assert.ok(offsets.size <= 1, `${way}: she keeps her place on the screen that slides (${[...offsets]})`);
      const now = await look(page);
      assert.equal(now.place, way === "in" ? "box" : "pill");
      assert.equal(now.open, true, `${way}: as she was left`);
      assert.equal(await page.locator(`${LIVE}[data-mark="same"]`).count(), 1, `${way}: the same figure`);
    }
    assert.equal(await page.locator("[data-still]").count(), 0, "no picture is left over");
    return page;
  },

  async "stays where she is while the page is written and while it is scrolled back"() {
    const page = await open();
    await row(page, /升级 Electron 44/).click();
    await until(page, standing("box"), "in a conversation");
    await page.locator(".m-screen .m-composer-input").fill("再跑一遍测试，把慢的列出来");
    await watch(page);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.locator(".m-screen .approval-card").waitFor();
    await page.waitForTimeout(900);
    stands(await look(page), "below an approval");
    await toEnd(page, false);
    await page.waitForTimeout(700);
    const back = await look(page);
    assert.deepEqual([back.place, back.seen, back.foot], ["box", 1, 0], "scrolled back, she is still there");
    await toEnd(page, true);
    await page.waitForTimeout(300);
    const film = await frames(page);
    assert.ok(film.length > 60 && film.every((frame) => frame.shown === 1), "she never blinks");
    assert.equal(new Set(film.map((frame) => frame.off)).size, 1, "nor moves");
    stands(await look(page), "at the end");
    return page;
  },

  async "the way back to the newest is beside her"() {
    for (const width of [320, 390]) {
      const page = await open({ query: "?heavy=1", viewport: { width, height: 700 } });
      await tab(page, "对话");
      await page.waitForTimeout(400);
      await row(page, /第 4 件事/).click();
      await until(page, standing("box"), "in a long conversation");
      const jump = page.locator(".m-screen .transcript-jump-latest");
      const list = page.locator(".m-screen .transcript-scroll");
      await page.waitForTimeout(700);
      await drag(page, { x: 40, y: 300 }, 300);
      await page.locator(".m-screen .transcript-jump-latest.is-visible").waitFor();
      await tapDisc(page);  // open, she is widest
      await page.waitForTimeout(900);
      const [button, reach] = [await jump.boundingBox(), (await look(page)).reach];
      assert.ok(button.x >= 8 && button.x + button.width <= reach.left, `${width}: ${Math.round(button.x)}..${Math.round(button.x + button.width)}, she begins at ${Math.round(reach.left)}`);
      await jump.tap();
      await page.waitForTimeout(900);
      assert.ok(await list.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop < 4), `${width}: and leads there`);
      if (width === 390) return page;
      await page.context().close();
    }
  },

  async "a list longer than the page scrolls behind her, and ends clear of her"() {
    const page = await open({ query: "?heavy=1", viewport: { width: 360, height: 640 } });
    const list = page.locator('.m-body[data-side="0"]');
    assert.ok(await list.evaluate((node) => node.scrollHeight - node.clientHeight > 150), "the list is long enough to test");
    await until(page, standing("pill"), "at the top of a long list");
    // A thumb that sets off on her disc scrolls the page as it does beside her; it neither opens her nor what lies below.
    await drag(page, await middle(disc(page)), -90);
    await page.waitForTimeout(500);
    const moved = await list.evaluate((node) => node.scrollTop - node.firstElementChild.offsetTop);
    assert.ok(moved > 40, `the page went with the finger (${moved})`);
    let now = await look(page);
    assert.deepEqual([now.place, now.seen, now.open], ["pill", 1, false]);
    await tapDisc(page);
    await page.waitForTimeout(700);
    now = await look(page);
    assert.equal(now.open, true, "a tap is hers");
    assert.equal(await page.locator(".m-screen").count(), 0, "and not the row's below her");
    await list.evaluate((node) => { node.scrollTop = 1e6; });
    await page.waitForTimeout(400);
    stands(await look(page), "end of the list");
    await tab(page, "项目");
    await until(page, gone, "without a pill there is no place for her");
    await tab(page, "对话");
    await until(page, standing("pill"), "on another list");
    return page;
  },

  async "a tap on what lies over her is not hers"() {
    const page = await open();
    await row(page, /升级 Electron 44/).click();
    await until(page, standing("box"), "in a conversation");
    const spot = await middle(disc(page));
    await page.evaluate(({ x, y }) => {
      const cover = document.createElement("button");
      cover.style.cssText = `position:fixed;z-index:9999;left:${x - 60}px;top:${y - 60}px;width:120px;height:120px`;
      cover.onclick = () => { window.covered = (window.covered ?? 0) + 1; };
      cover.id = "cover";
      document.body.append(cover);
    }, spot);
    await page.touchscreen.tap(spot.x, spot.y);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.covered), 1, "it is the sheet's");
    assert.equal((await look(page)).open, false);
    await page.evaluate(() => document.getElementById("cover").remove());
    await page.touchscreen.tap(spot.x, spot.y);
    await page.waitForTimeout(150);
    assert.equal((await look(page)).open, true, "and hers again once it is gone");
    return page;
  },

  async "makes way for what waits for an answer, for files and for a branch"() {
    const page = await open();
    await tab(page, "建造");
    await page.waitForTimeout(400);
    await row(page, /Loom 账号页重做/).click();
    await page.locator(".m-build-dock > .is-wait").waitFor();
    await until(page, gone, "an approval lies on the rail");
    await back(page);
    await page.locator(".m-shell:not([inert])").waitFor();
    await page.locator(".m-new button").click();
    await until(page, standing("rail"), "in a new build");
    await page.getByRole("button", { name: "任务", exact: true }).click();
    await until(page, gone, "a branch is open");
    await page.getByRole("button", { name: "任务", exact: true }).click();
    await until(page, standing("rail"), "and closed");
    await back(page);
    await page.locator(".m-shell:not([inert])").waitFor();
    await tab(page, "对话");
    await page.waitForTimeout(400);
    await page.locator(".m-new button").click();
    await until(page, standing("box"), "in a new task");
    await page.locator(".m-screen .m-composer-input").evaluate((field) => {
      const data = new DataTransfer();
      data.items.add(new File(["x"], "说明.txt", { type: "text/plain" }));
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.locator(".m-attachment").waitFor();
    await until(page, gone, "files lie on the message box");
    return page;
  },

  async "gives the keyboard its room"() {
    const page = await open();
    await row(page, /升级 Electron 44/).click();
    await until(page, standing("box"), "in a conversation");
    const foot = () => page.locator(".m-screen .transcript").evaluate((node) => getComputedStyle(node).paddingBottom);
    assert.equal(await foot(), "108px");
    await page.setViewportSize(KEYBOARD_UP);
    await until(page, gone, "with the keyboard up");
    assert.equal(await foot(), "26px", "and the text gets her room");
    await page.setViewportSize(PHONE);
    await until(page, standing("box"), "with the keyboard down");
    await back(page);
    await page.locator(".m-shell:not([inert])").waitFor();
    await page.locator(".m-new button").click();
    await page.setViewportSize(KEYBOARD_UP);
    await page.waitForTimeout(400);
    stands(await until(page, standing("box"), "a new task has nothing to cover yet"), "a new task");
    return page;
  },

  async "answers a tap, not a finger that scrolls, and leaves the keyboard up"() {
    const page = await open();
    await page.locator(".m-new button").click();
    await until(page, standing("box"), "in a new task");
    const field = page.locator(".m-screen .m-composer-input");
    await field.focus();
    const box = await disc(page).boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const session = await page.context().newCDPSession(page);
    const touch = (type, dy = 0) => session.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy }] });
    await touch("touchStart");
    await page.waitForTimeout(60);
    assert.equal((await look(page)).open, false, "a finger that came down may be about to scroll");
    for (let i = 1; i <= 8; i += 1) await touch("touchMove", -8 * i);
    await touch("touchEnd");
    await page.waitForTimeout(150);
    assert.equal((await look(page)).open, false, "it did");
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(150);
    assert.equal((await look(page)).open, true, "a tap opens her");
    assert.equal(await field.evaluate((node) => document.activeElement === node), true, "and the keyboard stays");
    let up = await disc(page).boundingBox();  // it goes up with the pinwheel, and swings before it holds still
    for (let calm = 0; calm < 4;) { await page.waitForTimeout(100); const now = await disc(page).boundingBox(); calm = Math.hypot(now.x - up.x, now.y - up.y) < .5 ? calm + 1 : 0; up = now; }
    await page.touchscreen.tap(up.x - 4, up.y + up.height / 2);
    await page.waitForTimeout(150);
    assert.equal((await look(page)).open, false, "a thumb need not hit the disc itself");
    return page;
  },

  async "rests when nobody has touched the phone for a while"() {
    const page = await open({ noThread: true });
    await until(page, standing("pill"), "on the first page");
    await page.waitForTimeout(2600);
    const moves = async () => { const before = await drawn(page); await page.waitForTimeout(500); return await drawn(page) !== before; };
    assert.equal(await moves(), true, "she breathes while the phone is in use");
    await page.evaluate(() => { window.ahead = 31_000; });
    await page.waitForTimeout(600);
    assert.equal(await moves(), false, "half a minute later she holds still");
    await page.locator(".m-head h1").tap();
    assert.equal(await moves(), true, "and goes on at the next touch");
    return page;
  },

  async "holds still with reduced motion"() {
    const page = await open({ reducedMotion: "reduce" });
    await until(page, standing("pill"), "on the first page");
    const still = await drawn(page);
    await page.waitForTimeout(400);
    assert.equal(await drawn(page), still);
    await tapDisc(page);
    await page.waitForTimeout(200);
    assert.equal((await look(page)).open, true);
    assert.notEqual(await drawn(page), still, "open is another picture");
    return page;
  },

  async "can be sent away in 更多, and stays away"() {
    const page = await open();
    await tab(page, "更多");
    const choice = page.getByRole("switch", { name: /风车挂件/ });
    assert.equal(await choice.getAttribute("aria-checked"), "true");
    await choice.click();
    assert.equal(await choice.getAttribute("aria-checked"), "false");
    const nothing = async (what) => {
      assert.equal(await page.locator(".pinwheel-perch, .pinwheel").count(), 0, what);
      assert.equal(await page.locator("[data-companion]").count(), 0, `${what}: nor her room`);
    };
    await tab(page, "现在");
    await nothing("off");
    await page.reload();
    await page.locator(".m-nav").waitFor();
    await page.waitForTimeout(700);
    await nothing("after the app was ended");
    await row(page, /升级 Electron 44/).click();
    await page.locator(".m-screen .transcript").waitFor();
    await nothing("in a conversation");
    await back(page);
    await page.locator(".m-shell:not([inert])").waitFor();
    await tab(page, "更多");
    await choice.click();
    await tab(page, "现在");
    await until(page, standing("pill"), "called back");
    return page;
  },
};

const only = process.argv[2];
const failed = [];
const run = async ([name, check]) => {
  try { await (await check()).context().close(); console.log(`ok - ${name}`); }
  catch (error) { failed.push(name); console.log(`not ok - ${name}\n  ${error.message}`); }
};
const chosen = Object.entries(checks).filter(([name]) => !only || name.includes(only));
if (process.env.CI) for (const entry of chosen) await run(entry);  // a shared runner has two cores
else await Promise.all(chosen.map(run));
await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, []);
