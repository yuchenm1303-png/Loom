// What may happen while a page moves under a finger: nothing that is not the page. The companion stands still, a pull past
// an end moves a finished layer, and the older turns that are built on the way leave the rest of the conversation alone.
// Counted, not timed, so that a slow machine reads the same.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
async function open(query = "", { height = 792, older = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 360, height }, hasTouch: true, isMobile: true, colorScheme: "dark" });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    // Every picture of the companion begins by clearing her canvas.
    window.__drawn = 0;
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) { if (this.canvas.isConnected) window.__drawn += 1; return clear.apply(this, args); };
  });
  if (older) await page.route(/\.css(\?|$)/, async (route) => { const response = await route.fetch(); await route.fulfill({ response, body: (await response.text()).replace(/scrollbar-(?=width|color)/g, "--unknown-") }); });
  await page.goto(`${origin}/scripts/fixtures/mobile.html${query}`);
  await page.locator('.m-body[data-side="0"] .m-row').first().waitFor();
  const touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 180, y }] });
  const move = async (from, to, steps = 12) => { for (let step = 1; step <= steps; step += 1) { await touch("touchMove", from + (to - from) * step / steps); await page.waitForTimeout(16); } };
  /** The trace events of `name` while `act` runs. */
  const during = async (name, act) => {
    const events = [], keep = (data) => events.push(...data.value);
    cdp.on("Tracing.dataCollected", keep);
    await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] } });
    await act();
    const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end"); await done;
    cdp.off("Tracing.dataCollected", keep);
    return events.filter((event) => event.name === name && event.ph !== "E");
  };
  return { page, touch, move, during };
}
async function read(page, name) {
  await page.locator('.m-body[data-side="0"]').getByRole("button", { name }).first().click();
  await page.locator(".turn-final-answer").first().waitFor();
  await page.waitForTimeout(700);
}
const drawn = (page) => page.evaluate(() => window.__drawn);
const pulled = (page) => page.locator(".m-screen .transcript-scroll").evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m42);
const own = (page) => page.locator(".m-screen .transcript-scroll").evaluate((element) => element.style.overflowY);

const checks = {
  async "the other tabs are made ready once the finger is off the page, not under it"() {
    const { page, touch, move } = await open();
    const ready = () => page.locator(".m-body").evaluateAll((bodies) => bodies.filter((body) => body.childElementCount).length);
    await touch("touchStart", 600); await move(600, 590, 2);
    const from = await ready();
    assert.ok(from < 5, "the page has only just appeared");
    for (let turn = 0; turn < 4; turn += 1) await move(turn % 2 ? 300 : 590, turn % 2 ? 590 : 300, 24);
    await page.waitForTimeout(500);
    assert.ok(await ready() - from <= 1, `${await ready() - from} tabs were built under the finger`);
    await touch("touchEnd");
    await page.waitForFunction(() => [...document.querySelectorAll(".m-body")].filter((body) => body.childElementCount).length === 5);
    return page;
  },
  async "the companion stands still while the page moves, and goes on when it has come to rest"() {
    const { page, touch, move } = await open();
    await page.waitForFunction(() => window.__drawn > 20);
    await touch("touchStart", 600); await move(600, 560, 3);
    const from = await drawn(page);
    await move(560, 300, 24);
    // Every move is a picture if she does not; a machine that is held up between two of them may let one through.
    assert.ok(await drawn(page) - from <= 6, `drawn ${await drawn(page) - from} times under the finger`);
    await touch("touchEnd");
    const rest = await drawn(page);
    await page.waitForFunction((count) => window.__drawn > count + 5, rest);
    return page;
  },
  async "a tap on the companion is answered at once all the same"() {
    const { page } = await open();
    await page.waitForFunction(() => window.__drawn > 20);
    // Counted in frames: the finger that comes down holds her for 0.4 s, and the tap has to end that.
    await page.evaluate(() => {
      window.__answered = 0;
      document.addEventListener("click", () => { const before = window.__drawn; let frames = 0; const look = () => { frames += 1; if (window.__drawn > before) window.__answered = frames; else requestAnimationFrame(look); }; requestAnimationFrame(look); }, { capture: true, once: true });
    });
    await page.locator(".m-shell .pinwheel > button").tap({ force: true });  // it lets touches through to the page
    await page.waitForFunction(() => window.__answered);
    const frames = await page.evaluate(() => window.__answered);
    assert.ok(frames <= 3, `answered after ${frames} frames`);
    assert.equal(await page.locator(".m-shell .pinwheel > button").getAttribute("aria-pressed"), "true");
    return page;
  },
  async "a pull past the end draws nothing again, springs home, and can be caught on the way"() {
    const { page, touch, move, during } = await open();
    await read(page, /升级 Electron 44/);
    let furthest = 0;
    const raster = await during("RasterTask", async () => {
      await touch("touchStart", 600); await move(600, 330, 24); furthest = await pulled(page);
      await touch("touchEnd"); await page.waitForFunction(() => getComputedStyle(document.querySelector(".m-screen .transcript-scroll")).transform === "matrix(1, 0, 0, 1, 0, 0)" || getComputedStyle(document.querySelector(".m-screen .transcript-scroll")).transform === "none");
    });
    assert.ok(furthest < -40, `the page gives: ${furthest}`);
    assert.ok(raster.length < 170, `${raster.length} tiles were drawn again; a layer of its own needs a few when it starts and ends`);
    assert.equal(await own(page), "", "and scrolls by itself again");
    // Caught halfway: it stays under the finger instead of jumping home.
    await touch("touchStart", 600); await move(600, 330); await touch("touchEnd");
    await page.evaluate(() => new Promise((done) => { const element = document.querySelector(".m-screen .transcript-scroll"); const look = () => { const [way] = element.getAnimations(); if (!way) return requestAnimationFrame(look); way.pause(); way.currentTime = 80; done(); }; look(); }));
    const halfway = await pulled(page);
    await touch("touchStart", 500);
    const caught = await pulled(page);
    assert.ok(halfway < -10 && Math.abs(caught - halfway) < 1, `caught at ${caught}, was at ${halfway}`);
    await touch("touchEnd");
    await page.waitForFunction(() => !document.querySelector(".m-screen .transcript-scroll").getAnimations().length);
    assert.equal(Math.round(await pulled(page)), 0); assert.equal(await own(page), "");
    return page;
  },
  async "the page gives at the beginning of a conversation, not where its older turns are still to come"() {
    const { page, touch, move } = await open("?heavy=1");
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话" }).click();
    await read(page, /第 1 件事/);
    const pull = async (more) => {
      await page.locator(".m-screen .transcript-scroll").evaluate((element, more) => { if (more) element.dataset.moreAbove = ""; else delete element.dataset.moreAbove; element.scrollTop = 0; }, more);
      await touch("touchStart", 300); await move(300, 500, 6); const far = await pulled(page); await touch("touchEnd"); return far;
    };
    assert.equal(await page.locator(".m-screen .transcript-scroll").getAttribute("data-more-above"), "", "it says that there is more");
    assert.equal(await pull(true), 0);
    for (const far = Date.now() + 20000; await page.locator(".m-screen .turn-block").count() < 20 && Date.now() < far;) { await page.locator(".m-screen .transcript-scroll").evaluate((element) => { element.scrollTop = 0; }); await page.waitForTimeout(120); }
    await page.waitForFunction(() => document.querySelector(".m-screen .transcript-scroll").dataset.moreAbove === undefined);
    assert.ok(await pull(false) > 40, "at the beginning it gives");
    return page;
  },
  async "an older turn that is built on the way restyles itself, not the conversation"() {
    const { page, touch, move, during } = await open("?heavy=1");
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话" }).click();
    await read(page, /第 1 件事/);
    const built = () => page.locator(".m-screen .turn-block").count(), before = await built();
    const styles = await during("UpdateLayoutTree", async () => {
      for (const far = Date.now() + 15000; await built() < before + 8 && Date.now() < far;) { await touch("touchStart", 200); await move(200, 640, 8); await touch("touchEnd"); await page.waitForTimeout(350); }
    });
    assert.ok(await built() >= before + 8, "the way back is built");
    const one = await page.evaluate(() => Math.max(...[...document.querySelectorAll(".m-screen .turn-block")].map((block) => block.querySelectorAll("*").length)));
    const all = await page.evaluate(() => document.querySelectorAll(".m-screen .transcript *").length);
    const most = Math.max(...styles.map((event) => event.args?.elementCount ?? 0));
    assert.ok(all > one * 5 && most < one * 2.5, `${most} elements were styled at once; a turn has ${one}, the conversation ${all}`);
    return page;
  },
  async "no scrollbar anywhere: not over the text, and no room taken from it"() {
    // A web view older than Chrome 121 knows only ::-webkit-scrollbar; a newer one goes by scrollbar-width and -color where they are set. Both are looked at.
    for (const older of [false, true]) {
      const { page } = await open("?changes=many", { height: 520, older });
      const seen = new Set(), bars = new Set();
      const look = async (place) => {
        const found = await page.evaluate(() => [...document.querySelectorAll("*")].flatMap((element) => {
          const style = getComputedStyle(element), told = style.scrollbarWidth !== "auto" || style.scrollbarColor !== "auto", px = (name) => parseFloat(style[name]) || 0;
          if (!element.getClientRects().length || !/auto|scroll/.test(style.overflowX + style.overflowY)) return [];
          if (element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1) return [];
          const taken = Math.max(element.offsetWidth - element.clientWidth - px("borderLeftWidth") - px("borderRightWidth"), element.offsetHeight - element.clientHeight - px("borderTopWidth") - px("borderBottomWidth"));
          return [{ name: element.tagName.toLowerCase() + "." + (element.classList[0] ?? ""), shown: told ? style.scrollbarWidth !== "none" : getComputedStyle(element, "::-webkit-scrollbar").display !== "none", taken: Math.round(taken) }];
        }));
        for (const { name, shown, taken } of found) { seen.add(name); if (shown || taken > 0) bars.add(`${place}: ${name} takes ${taken} px`); }
      };
      await look("now");
      for (const tab of [1, 2, 3, 4]) { await page.locator(".m-nav button").nth(tab).click(); await page.waitForTimeout(350); await look(`tab ${tab}`); }
      await page.locator(".m-nav button").nth(1).click(); await page.waitForTimeout(350);
      await page.locator(".m-body[data-side=\"0\"]").getByRole("button", { name: /修复 Host git/ }).first().click();
      await page.locator(".m-screen .transcript-scroll pre").first().waitFor(); await page.waitForTimeout(700);
      await page.locator(".m-composer textarea").fill("一行\n".repeat(30)); await look("conversation");
      await page.locator(".m-chip").click(); await page.locator(".m-sheet").waitFor(); await page.waitForTimeout(350); await look("sheet");
      for (const name of ["section.m-body", "div.transcript-scroll", "pre.", "table.", "textarea.m-composer-input", "section.m-sheet"]) assert.ok(seen.has(name), `${name} scrolls, so it was looked at (${[...seen]})`);
      assert.deepEqual([...bars], [], older ? "in an older web view" : "in a new one");
      if (older) return page;
      await page.context().close();
    }
  },
};

const failed = [];
for (const [name, check] of Object.entries(checks)) {
  if (process.argv[2] && !name.includes(process.argv[2])) continue;
  try { const page = await check(); await page.context().close(); console.log(`ok   ${name}`); }
  catch (cause) { failed.push(name); console.log(`FAIL ${name}\n     ${cause.message.split("\n").slice(0, 5).join("\n     ")}`); }
}
await browser.close();
assert.deepEqual(errors, []);
if (failed.length) { console.log(`\n${failed.length} failed`); process.exit(1); }
