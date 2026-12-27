// What a finger notices: the keyboard and the message box move as one, sending never takes the keyboard away, a choice
// stands the moment it is made, and a tap does not have the browser work the whole list out again before it answers.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
const [WIDTH, HEIGHT, KEYBOARD] = [360, 792, 300];
/** What the message box keeps below itself: clear of the gesture bar, and on the keyboard. */
const [CLEAR, SNUG] = [16, 8];
const DOWN = HEIGHT - CLEAR, UP = HEIGHT - KEYBOARD - SNUG;
async function open(query = "") {
  const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, hasTouch: true, isMobile: true, colorScheme: "dark" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/scripts/fixtures/mobile.html${query}`);
  await page.locator('.m-body[data-side="0"] .m-row').first().waitFor();
  return page;
}
const row = (page, name) => page.locator('.m-body[data-side="0"]').getByRole("button", { name }).first();
const tab = (page, name) => page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name }).click();
const field = (page) => page.locator(".m-composer-input");
async function read(page, name = /升级 Electron 44/) {
  await row(page, name).click();
  await page.locator(".turn-final-answer").first().waitFor();
  await page.locator(".m-screen").evaluate((element) => Promise.allSettled(element.getAnimations({ subtree: true }).filter((one) => Number.isFinite(one.effect.getComputedTiming().endTime)).map((one) => one.finished)));
}
/** What the Android shell says when the keyboard sets off; `height` is where it will end. */
// Slower than a keyboard is: a busy machine has to catch it on its way.
const RIDE_MS = 1500;
const keyboard = (page, height) => page.evaluate(({ to, ms }) => window.__loomShellEvent(JSON.stringify({ type: "keyboard", height: to, ms, curve: [0, 0.5, 0.8, 0.95, 1] })), { to: height, ms: RIDE_MS });
const resize = (page, height) => page.setViewportSize({ width: WIDTH, height });
/** Where the bottom of the page stands at a share of the ride, held still so that a slow machine reads the same. */
const at = (page, share) => page.evaluate(({ part, ms }) => {
  const rides = document.getAnimations().filter((one) => one.effect.getKeyframes().some((frame) => /translateY/.test(frame.transform ?? "")) && one.effect.target.matches(".m-composer, .m-build-dock, .m-stage, .m-sheet"));
  for (const one of rides) { one.pause(); one.currentTime = part * ms; }
  const last = [...document.querySelectorAll(".m-thread .turn-block")].at(-1);
  return { rides: rides.length, box: Math.round(document.querySelector(".m-composer-box").getBoundingClientRect().bottom), text: last ? Math.round(last.getBoundingClientRect().bottom) : null,
    head: Math.round(document.querySelector(".m-thread-head").getBoundingClientRect().top), state: document.documentElement.dataset.keyboard ?? "" };
}, { part: share, ms: RIDE_MS });
const release = (page) => page.evaluate(() => { for (const one of document.getAnimations()) if (one.playState === "paused") one.play(); });
const riding = (page) => page.evaluate(() => document.getAnimations().some((one) => one.effect.target?.matches?.(".m-composer") && one.effect.getKeyframes().some((frame) => /translateY/.test(frame.transform ?? ""))));
const near = (actual, expected, what, slack = 2) => assert.ok(Math.abs(actual - expected) <= slack, `${what}: ${actual}, expected ${expected}`);

const checks = {
  async "the message box and the last message ride up with the keyboard and stay there when the page is resized"() {
    const page = await open(); await read(page);
    await page.locator(".transcript-scroll").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await field(page).focus();
    const rest = await at(page, 0);
    await keyboard(page, KEYBOARD);
    const [start, half, end] = [await at(page, 0), await at(page, 0.5), await at(page, 1)];
    near(start.box, rest.box, "it starts from where it is"); near(half.box, DOWN + (UP - DOWN) * 0.8, "on the keyboard's own curve"); near(end.box, UP, "it ends on the keyboard");
    assert.ok(end.text - rest.text < -KEYBOARD / 2, "what was read at the end rides along, less the room it had to spare");
    assert.equal(end.head, 0, "the title stays");
    await resize(page, HEIGHT - KEYBOARD);
    await page.waitForFunction(() => document.documentElement.dataset.keyboard === "up");
    assert.equal(await riding(page), false, "the ride is let go on the resize");
    const settled = await at(page, 1);
    near(settled.box, end.box, "no jump"); near(settled.text, end.text, "nor in what is read");
    // And down again: the page is whole first, and the box comes down from where it was.
    await keyboard(page, 0); await resize(page, HEIGHT);
    await page.waitForFunction(() => document.getAnimations().some((one) => one.effect.target?.matches?.(".m-composer") && one.effect.getKeyframes().some((frame) => /translateY/.test(frame.transform ?? ""))));
    const [high, low] = [await at(page, 0), await at(page, 1)];
    near(high.box, UP, "it leaves from the keyboard"); near(high.text, settled.text, "and so does the text"); near(low.box, DOWN, "to the bottom"); assert.equal(low.state, "");
    await release(page); await page.waitForFunction(() => !document.getAnimations().some((one) => one.effect.target?.matches?.(".m-composer") && one.playState !== "finished" && one.effect.getKeyframes().some((frame) => /translateY/.test(frame.transform ?? ""))));
    return page;
  },
  // On a phone the page takes its height back a good moment after the keyboard has set off, sometimes when it is long down.
  async "a page that is late with its height still brings the box down from where it was"() {
    const page = await open(); await read(page); await field(page).focus();
    await keyboard(page, KEYBOARD); await resize(page, HEIGHT - KEYBOARD); await page.waitForFunction(() => document.documentElement.dataset.keyboard === "up");
    await keyboard(page, 0);
    await page.evaluate((late) => {
      // The clock runs on without the test having to wait; the page's own listener has been called by the time this one is.
      const now = performance.now.bind(performance); performance.now = () => now() + late;
      window.addEventListener("resize", () => {
        const ride = document.getAnimations().find((one) => one.effect.target?.matches?.(".m-composer") && one.effect.getKeyframes().some((frame) => /translateY/.test(frame.transform ?? "")));
        ride?.pause(); window.__first = ride ? { at: ride.currentTime, box: document.querySelector(".m-composer-box").getBoundingClientRect().bottom } : {};
      }, { once: true });
    }, RIDE_MS * 2);
    await resize(page, HEIGHT);
    const first = await (await page.waitForFunction(() => window.__first)).jsonValue();
    assert.ok(first.at <= 24, `it sets off with the page, not where the keyboard is by now: ${JSON.stringify(first)}`);
    near(first.box, UP, "from the keyboard's edge", 12);
    return page;
  },
  async "whoever is reading further up is not moved by the keyboard"() {
    const page = await open("?heavy=1"); await tab(page, "对话"); await read(page, /第 1 件事/);
    await field(page).focus();
    await page.locator(".transcript-scroll").evaluate((element) => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true })); element.scrollTop -= 400; });
    const before = await at(page, 0);
    // The way back to the newest message goes along with the box, or the box covers it and it turns up somewhere else.
    await page.locator(".transcript-jump-latest.is-visible").waitFor(); await page.waitForTimeout(400);
    assert.notEqual(await page.locator(".transcript-jump-latest").evaluate((jump) => getComputedStyle(jump).backgroundColor), "rgba(0, 0, 0, 0)", "it lies over the text, on a ground of its own");
    const seam = await page.evaluate(() => {
      const fade = (element, pseudo) => { const style = getComputedStyle(element, pseudo); return /gradient/.test(style.backgroundImage) ? parseFloat(style.height) : 0; };
      const stage = document.querySelector(".m-screen .m-stage"), jump = stage.querySelector(".transcript-jump-latest");
      return { room: getComputedStyle(stage).isolation, clear: stage.getBoundingClientRect().bottom - jump.getBoundingClientRect().bottom, thread: fade(document.querySelector(".m-screen .m-composer"), "::before"), list: fade(document.querySelector(".m-pages"), "::after") };
    });
    assert.ok(seam.thread > 0 && seam.list > 0, `what is read fades out above the box, a list above the pill: ${JSON.stringify(seam)}`);
    assert.ok(seam.room === "isolate" && seam.clear >= seam.thread, `the button is clear of the fade, and its shadow under it: ${JSON.stringify(seam)}`);
    const gap = () => page.evaluate(() => {
      const jump = document.querySelector(".transcript-jump-latest");
      for (const one of jump.getAnimations()) if ("translate" in one.effect.getKeyframes()[0]) { one.pause(); one.currentTime = one.effect.getTiming().duration / 2; }
      return Math.round(document.querySelector(".m-composer-box").getBoundingClientRect().top - jump.getBoundingClientRect().bottom);
    });
    const rest = await gap();
    await keyboard(page, KEYBOARD); await at(page, 0.5); near(await gap(), rest, "the jump button, halfway up", 9);
    const end = await at(page, 1);
    near(end.box, UP, "the box rides"); near(end.text, before.text, "the text does not");
    await resize(page, HEIGHT - KEYBOARD); await page.waitForFunction(() => document.documentElement.dataset.keyboard === "up");
    near((await at(page, 1)).text, before.text, "nor does the resize move it");
    return page;
  },
  async "older turns are built as they are read back to, down to the first, without the page moving under the thumb"() {
    const page = await open("?heavy=1"); await tab(page, "对话"); await read(page, /第 1 件事/);
    await page.waitForTimeout(2200);
    const built = () => page.locator(".m-screen .turn-block").count();
    const early = await built();
    assert.ok(early < 12, `only what is near is built: ${early} of 20`);
    // Which turn, counted from the newest, passes a fixed spot in every frame, and where it stands there.
    await page.evaluate(() => {
      window.__passed = []; const scroller = document.querySelector(".transcript-scroll");
      const tick = () => { const all = [...scroller.querySelectorAll(".turn-block")], line = scroller.getBoundingClientRect().top + 60, index = all.findIndex((one) => one.getBoundingClientRect().bottom > line); if (index >= 0) window.__passed.push(all.length - index); requestAnimationFrame(tick); };
      tick();
    });
    const cdp = await page.context().newCDPSession(page), flick = async () => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 180, y: 160 }] });
      for (let y = 220; y <= 640; y += 60) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 180, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await flick();
    const held = await page.evaluate(async () => {
      const scroller = document.querySelector(".transcript-scroll"), count = () => scroller.querySelectorAll(".turn-block").length, frame = () => new Promise(requestAnimationFrame);
      for (let at = -1, still = 0, since = performance.now(); scroller.dataset.following !== "false" || still < 12 || performance.now() - since < 400;) { await frame(); if (scroller.scrollTop === at) still += 1; else { still = 0; since = performance.now(); } at = scroller.scrollTop; }
      // A flick that ran ahead of the building stands at the very top, where the browser would not hold the page. Nor does
      // it further down when the box is on the move, by a flick just then or, as here, by a transform.
      const first = scroller.querySelector(".turn-block"), had = count(), drift = scroller.animate([{ transform: "translateY(0)" }, { transform: "translateY(9px)" }], { duration: 9000 });
      scroller.scrollTop = 0;
      const from = first.getBoundingClientRect().top; let moved = 0, most = 0;
      for (let last = had, end = performance.now() + 8000; count() < had + 3 && performance.now() < end; last = count()) { await frame(); moved = Math.max(moved, Math.abs(first.getBoundingClientRect().top - from)); most = Math.max(most, count() - last); }
      drift.cancel();
      return { moved, most, added: count() - had };
    });
    // A turn is more than a thousand pixels high.
    assert.ok(held.added >= 3 && held.most < 4 && held.moved < 300, `what was at the top stays there: ${JSON.stringify(held)}`);
    await page.evaluate(() => { window.__passed = []; });
    for (const far = Date.now() + 25000; await built() < 20 && Date.now() < far;) { await flick(); await page.waitForTimeout(350); }
    assert.equal(await built(), 20, "all of them are there in the end");
    const jump = await page.evaluate(() => Math.max(...window.__passed.map((turn, index, all) => index ? turn - all[index - 1] : 0)));
    assert.ok(jump <= 2, `no turn is jumped over: ${jump} in one frame`);
    return page;
  },
  async "a keyboard that turns round halfway takes everything back"() {
    const page = await open(); await read(page); await field(page).focus();
    await keyboard(page, KEYBOARD); const half = await at(page, 0.5);
    await keyboard(page, 0); const back = await at(page, 0);
    near(back.box, half.box, "from where it was"); near((await at(page, 1)).box, DOWN, "to the bottom");
    return page;
  },
  async "a system that says nothing only resizes the page, and a searched list keeps its room"() {
    const page = await open("?heavy=1"); await tab(page, "对话");
    const nav = page.locator(".m-nav");
    await page.locator('.m-body[data-side="0"] .m-search input').focus();
    // Past the edge of the page, and not taken down: putting it up again held up the frame on which the keyboard leaves.
    const past = () => nav.evaluate((bar) => bar.getBoundingClientRect().top - window.innerHeight);
    await resize(page, HEIGHT - KEYBOARD); await page.locator(".m-new").waitFor({ state: "hidden" });
    assert.ok(await past() > 12, "with its shadow"); assert.equal(await nav.evaluate((bar) => getComputedStyle(bar).display), "grid");
    await resize(page, HEIGHT); await page.locator(".m-new").waitFor({ state: "visible" });
    assert.ok(await past() < -60);
    return page;
  },
  async "sending keeps the field open, focused, and what is written meanwhile"() {
    const page = await open("?latency=500"); await read(page);
    await field(page).focus(); await keyboard(page, KEYBOARD); await resize(page, HEIGHT - KEYBOARD); await page.waitForFunction(() => document.documentElement.dataset.keyboard === "up");
    await page.keyboard.type("第一句");
    await page.evaluate(() => { window.__lost = 0; const input = document.querySelector(".m-composer-input"); input.addEventListener("blur", () => { window.__lost += 1; }); new MutationObserver(() => { if (input.disabled) window.__lost += 100; }).observe(input, { attributes: true }); });
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".m-composer-input").value === "");
    await page.keyboard.type("第二句");
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "turn/start"));
    await page.waitForTimeout(900);
    assert.equal(await field(page).inputValue(), "第二句");
    assert.equal(await page.evaluate(() => window.__lost), 0, "the keyboard never had a reason to leave");
    return page;
  },
  async "a sheet's tone is not a plain colour, which cost it its round corners on the phone at every tap"() {
    const page = await open(); await read(page);
    await page.locator(".m-chip").click(); await page.locator(".m-sheet .m-choice").first().waitFor();
    const sheet = await page.locator(".m-sheet").evaluate((element) => { const style = getComputedStyle(element); return { color: style.backgroundColor, image: style.backgroundImage, head: getComputedStyle(element.querySelector(".m-sheet-head")).backgroundColor }; });
    assert.equal(sheet.color, "rgba(0, 0, 0, 0)");
    assert.equal(sheet.image, `linear-gradient(${sheet.head}, ${sheet.head})`, "and it is the tone of its title row");
    return page;
  },
  async "a permission stands the moment it is chosen, goes back if refused, and is there before the next message"() {
    const page = await open("?latency=600"); await read(page);
    const sheet = page.getByRole("dialog"), choice = (name) => sheet.getByRole("radio", { name });
    await page.locator(".m-chip").click(); await choice(/工作区/).waitFor();
    await page.evaluate(() => { const call = window.loom.call; window.loom.call = (method, args) => method === "thread/set_permission_mode" ? new Promise((_, fail) => setTimeout(() => fail(new Error("电脑拒绝了这次更改")), 500)) : call(method, args); window.__restore = () => { window.loom.call = call; }; });
    const chosen = await choice(/工作区/).evaluate(async (element) => { element.click(); await new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0))); return { on: element.getAttribute("aria-checked"), off: document.querySelectorAll(".m-sheet [role=radio]:disabled").length }; });
    assert.deepEqual(chosen, { on: "true", off: 0 }, "at once, and nothing is greyed out while the computer answers");
    await sheet.getByText("电脑拒绝了这次更改").waitFor();
    assert.equal(await choice(/工作区/).getAttribute("aria-checked"), "false", "refused: the old one is back");
    await page.evaluate(() => window.__restore());
    await choice(/工作区/).click(); await sheet.getByRole("button", { name: /^关闭/ }).click();
    await field(page).fill("用新的权限跑"); await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "turn/start"));
    const order = await page.evaluate(() => window.__shell.calls.map((call) => call.args[0]).filter((name) => name === "thread/set_permission_mode" || name === "turn/start"));
    assert.deepEqual(order, ["thread/set_permission_mode", "turn/start"]);
    return page;
  },
  async "a conversation is read as the finger settles on it, not when the list is scrolled"() {
    const page = await open("?heavy=1&latency=400"); await tab(page, "对话");
    const cdp = await page.context().newCDPSession(page);
    const box = await row(page, /第 4 件事/).boundingBox(), point = { x: box.x + 120, y: box.y + box.height / 2 };
    const reads = () => page.evaluate(() => window.__shell.calls.filter((call) => call.args[0] === "thread/read" && call.args[1].threadId === "thread-heavy-4").length);
    // Sent together: a finger that stays for 40 ms before it moves is one that has settled, however slow the machine.
    await Promise.all([
      cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] }),
      cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...point, y: point.y - 30 }] }),
    ]);
    await page.waitForTimeout(150); assert.equal(await reads(), 0, "a scroll reads nothing");
    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    const again = await row(page, /第 4 件事/).boundingBox();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: again.x + 120, y: again.y + again.height / 2 }] });
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "thread/read" && call.args[1].threadId === "thread-heavy-4"));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.locator(".turn-final-answer").first().waitFor();
    assert.equal(await reads(), 1, "and the opening joins that read");
    return page;
  },
  async "a finger feels what it changed, and nothing else"() {
    const page = await open(); const felt = () => page.evaluate(() => window.__shell.haptics.splice(0));
    await tab(page, "对话"); assert.deepEqual(await felt(), ["tick"]);
    await tab(page, "对话"); assert.deepEqual(await felt(), [], "the tab one is on already");
    await read(page); assert.deepEqual(await felt(), [], "opening is seen, not felt");
    await field(page).fill("好"); await page.getByRole("button", { name: "发送", exact: true }).click(); assert.deepEqual(await felt(), ["confirm"]);
    return page;
  },
  async "opening and leaving a conversation restyles neither the list nor the conversation"() {
    const page = await open("?heavy=1"); await tab(page, "对话"); await read(page, /第 1 件事/);
    const cdp = await page.context().newCDPSession(page); const events = [];
    cdp.on("Tracing.dataCollected", (data) => events.push(...data.value));
    await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline"] } });
    await page.evaluate(() => { document.querySelector(".m-thread-head .m-icon-button").click(); void document.body.offsetHeight; });
    await page.waitForTimeout(120);
    const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve)); await cdp.send("Tracing.end"); await done;
    const most = Math.max(...events.filter((event) => event.name === "UpdateLayoutTree").map((event) => event.args?.elementCount ?? 0));
    const all = await page.evaluate(() => document.querySelectorAll(".m-shell *").length);
    assert.ok(all > 1000 && most < all / 4, `${most} elements were styled again; the list alone has ${all}`);
    return page;
  },
};

const failed = [];
const queue = Object.entries(checks).filter(([name]) => !process.argv[2] || name.includes(process.argv[2]));
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let next; (next = queue.shift());) {
    try { const page = await next[1](); await page.context().close(); console.log(`ok   ${next[0]}`); }
    catch (cause) { failed.push(next[0]); console.log(`FAIL ${next[0]}\n     ${cause.message.split("\n").slice(0, 6).join("\n     ")}`); }
  }
}));
await browser.close();
assert.deepEqual(errors, []);
if (failed.length) { console.log(`\n${failed.length} failed`); process.exit(1); }
