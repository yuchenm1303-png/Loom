// What a person does all day on the phone: start a task, leave it half written, go back, answer an approval with the
// keyboard up. Each of these was broken once while the unit tests stayed green.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
async function open(query = "", viewport = { width: 360, height: 792 }) {
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, colorScheme: "dark" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/scripts/fixtures/mobile.html${query}`);
  await page.locator(".m-nav, .m-pair").first().waitFor();
  return page;
}
const calls = (page, method) => page.evaluate((name) => window.__shell.calls.filter((call) => call.operation === "call" && call.args[0] === name).map((call) => call.args[1]), method);
/** Android's Back key; true when the page took it. */
const back = (page) => page.evaluate(() => !window.dispatchEvent(new CustomEvent("loom:mobile-back", { cancelable: true })));
const tab = (page, name) => page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name }).click();
const row = (page, name) => page.locator('.m-body[data-side="0"]').getByRole("button", { name }).first();
const field = (page) => page.locator(`.m-screen:not([data-phase="exiting"]) .m-composer-input`);
/** The page has stopped moving: a click made while a tab still slides has the test tool scroll the list to catch it. */
const settled = (page) => page.evaluate(async () => {
  const busy = () => document.getAnimations().some((animation) => animation.playState === "running" && Number.isFinite(animation.effect.getComputedTiming().endTime));
  for (let still = 0, height = -1; still < 5;) {
    await new Promise(requestAnimationFrame);
    const now = document.querySelector('.m-body[data-side="0"]')?.clientHeight ?? 0;
    still = !busy() && now === height ? still + 1 : 0;
    height = now;
  }
});
const onList = (page) => page.locator(".m-shell:not([data-covered])").waitFor();

const checks = {
  async "a draft is kept per conversation, through Back and through the app being ended"() {
    const page = await open();
    await row(page, /升级 Electron 44/).click();
    await page.locator(".turn-final-answer").first().waitFor();
    await field(page).fill("晚点再发的话");
    assert.equal(await back(page), true); await onList(page);
    await row(page, /升级 Electron 44.*草稿/).click();
    assert.equal(await field(page).inputValue(), "晚点再发的话");
    await back(page); await onList(page);
    await row(page, /长对话滚动性能/).click();
    assert.equal(await field(page).inputValue(), "", "another conversation has its own");
    await page.reload(); await page.locator(".m-nav").waitFor();
    await row(page, /升级 Electron 44/).click();
    assert.equal(await field(page).inputValue(), "晚点再发的话", "it outlives the page");
    await page.locator(".turn-final-answer").first().waitFor();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "turn/start"));
    await back(page); await onList(page);
    await page.waitForFunction(() => !document.querySelector('.m-body[data-side="0"]').textContent.includes("草稿"));  // a sent draft is gone
    return page;
  },
  async "a new task is one tap from writing, in a project it names"() {
    const page = await open("?projects=many");
    await page.locator(".m-new button").click();
    await page.waitForFunction(() => document.activeElement?.classList.contains("m-composer-input"));
    await page.getByRole("button", { name: "返回", exact: true }).waitFor();
    await field(page).fill("新任务的内容");
    await page.getByRole("button", { name: "在Loom开始，点按更换" }).click();
    await page.getByRole("dialog", { name: "选择项目" }).getByRole("button", { name: /项目 3/ }).click();
    await page.getByRole("button", { name: "在项目 3开始，点按更换" }).waitFor();
    assert.equal(await field(page).inputValue(), "新任务的内容", "changing the project keeps what is written");
    await back(page); await onList(page);
    await page.locator(".m-new button").filter({ hasText: "草稿 · 新任务的内容" }).click();
    await page.getByRole("button", { name: "在项目 3开始，点按更换" }).waitFor();
    assert.equal(await field(page).inputValue(), "新任务的内容");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "turn/start"));
    assert.equal((await calls(page, "thread/start")).at(-1).projectId, "p3");
    assert.equal(await page.locator(".m-place").count(), 0, "a started conversation has its place");
    return page;
  },
  async "Back leaves a project for the list where it was, then the tab, then the app"() {
    const page = await open("?projects=many");
    await tab(page, "项目");
    const body = page.locator('.m-body[data-side="0"]');
    await row(page, /项目 15/).waitFor();
    await settled(page);
    // Where the list was is where it was under the finger: the click may scroll the row into view first.
    await body.evaluate((element) => { element.scrollTop = 400; element.addEventListener("click", () => { window.__tappedAt = element.scrollTop; }, { capture: true, once: true }); });
    await row(page, /项目 9/).click();
    const before = await page.evaluate(() => window.__tappedAt);
    assert.ok(before > 200, `tapped at ${before}`);
    await page.getByRole("heading", { name: "项目 9", exact: true }).waitFor();
    assert.equal(await body.evaluate((element) => element.scrollTop - element.firstElementChild.offsetTop), 0, "a project opens at its top");
    assert.equal(await back(page), true);
    await row(page, /项目 15/).waitFor();
    assert.equal(await body.evaluate((element) => element.scrollTop), before);
    assert.equal(await back(page), true);
    await page.locator('.m-nav button[aria-current="page"]').filter({ hasText: "现在" }).waitFor();
    assert.equal(await back(page), false, "from the first tab the system leaves the app");
    return page;
  },
  async "a conversation that failed does not look like one that finished"() {
    const page = await open("?ended=1");
    assert.match(await row(page, /整理发布说明/).innerText(), /未能完成/);
    assert.equal(await row(page, /整理发布说明/).locator(".m-dot.is-bad").count(), 1);
    assert.match(await row(page, /清理旧分支/).innerText(), /已停止/);
    assert.doesNotMatch(await row(page, /升级 Electron 44/).innerText(), /未能完成|已停止/);
    return page;
  },
  async "with the keyboard up an approval shows both answers and takes the first tap"() {
    const page = await open("");
    await tab(page, "建造");
    await row(page, /Loom 账号页重做/).click();
    const card = page.locator(".m-build-dock > .is-wait");
    await card.waitFor();
    await page.locator(".m-screen").evaluate((element) => Promise.allSettled(element.getAnimations().map((animation) => animation.finished)));
    await field(page).focus();
    await page.setViewportSize({ width: 360, height: 430 });
    await card.locator(".m-code").evaluate((element) => { element.textContent = "npm run build && ".repeat(40); });
    const allow = page.getByRole("button", { name: "仅允许这次", exact: true });
    const [box, frame] = [await allow.boundingBox(), await card.boundingBox()];
    assert.ok(box.y >= frame.y && box.y + box.height <= frame.y + frame.height + 1, "a long command does not push the answers off the card");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(() => window.__shell.calls.some((call) => call.args[0] === "projectRun/approval"));
    return page;
  },
  async "each build branch opens at its top"() {
    const page = await open("?goalcharter=1&reviewed=1&depth=1");
    await tab(page, "建造");
    await row(page, /Loom 账号页重做/).click();
    const ports = page.getByRole("navigation", { name: "建造支路" });
    const stage = page.locator(".m-build-stage");
    await ports.getByRole("button", { name: "运行", exact: true }).click();
    await page.getByRole("heading", { name: "长目标", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "等待建造方案" }).count(), 0, "a long goal is not a build waiting for its plan");
    assert.ok(await stage.evaluate((element) => { element.scrollTop = 9999; return element.scrollTop - element.firstElementChild.offsetTop; }) > 100);
    await ports.getByRole("button", { name: "记录", exact: true }).click();
    assert.equal(await stage.evaluate((element) => element.scrollTop - element.firstElementChild.offsetTop), 0);
    return page;
  },
  async "rows, the tab bar and the pairing steps keep their shape"() {
    const page = await open();
    await row(page, /升级 Electron 44/).waitFor();
    await settled(page);
    const list = await page.evaluate(() => {
      const nav = document.querySelector(".m-nav");
      const rows = [...document.querySelectorAll('.m-body[data-side="0"] .m-rows > .m-motion-row')];
      return { overflow: nav.scrollHeight - nav.clientHeight, gaps: rows.slice(1).map((element) => parseFloat(getComputedStyle(element).marginTop)),
               second: [...document.querySelectorAll('.m-body[data-side="0"] .m-row-text small')].map((element) => getComputedStyle(element).fontSize) };
    });
    assert.ok(list.overflow <= 0, "the tab bar holds its buttons");
    assert.ok(list.gaps.length && list.gaps.every((gap) => gap === 0), `rows of one card touch: ${list.gaps}`);
    assert.ok(list.second.length && list.second.every((size) => size === "13px"), `second lines are 13px: ${list.second}`);
    await page.context().close();
    const pairing = await open("?unpaired=1");
    const steps = await pairing.locator(".m-pair-steps li").evaluateAll((items) => items.map((item) => {
      const range = document.createRange(); range.selectNodeContents(item);
      const [text, box] = [range.getBoundingClientRect(), item.getBoundingClientRect()];
      return { left: text.left - box.left, middle: Math.abs((text.top + text.bottom) / 2 - (box.top + box.bottom) / 2) };
    }));
    assert.equal(steps.length, 3);
    for (const step of steps) assert.ok(step.left > 40 && step.left < 70 && step.middle < 3, JSON.stringify(step));
    return pairing;
  },
};

const failed = [];
const queue = Object.entries(checks);
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let next; (next = queue.shift());) {
    try { const page = await next[1](); await page.context().close(); console.log(`ok   ${next[0]}`); }
    catch (cause) { failed.push(next[0]); console.log(`FAIL ${next[0]}\n     ${cause.message.split("\n").slice(0, 6).join("\n     ")}`); }
  }
}));
await browser.close();
assert.deepEqual(errors, []);
if (failed.length) { console.log(`\n${failed.length} failed`); process.exit(1); }
