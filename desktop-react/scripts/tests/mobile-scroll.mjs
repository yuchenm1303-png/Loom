// What may happen while a page moves under a finger: nothing that is not the page, and the page goes where the finger goes.
// The companion stands still, a finger that turns round at an end is followed at once, the lists wait with what is new, and
// the older turns that are built on the way leave the rest of the conversation alone.
// Counted, not timed, so that a slow machine reads the same.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
async function open(query = "", { height = 792, older = false, noTranslate = false } = {}) {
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
  if (noTranslate) await page.addInitScript(() => { const has = CSS.supports.bind(CSS); CSS.supports = (...args) => args[0] !== "translate" && has(...args); });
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
  return { page, touch, move, during, cdp };
}
async function read(page, name) {
  await page.locator('.m-body[data-side="0"]').getByRole("button", { name }).first().click();
  await page.locator(".turn-final-answer").first().waitFor();
  await page.waitForTimeout(700);
}
const drawn = (page) => page.evaluate(() => window.__drawn);
/** The box a finger moves here, how far it can go, and where its last piece is: what is put in above it does not count. */
const box = (page, selector) => ({
  to: (place) => page.locator(selector).last().evaluate((element, place) => { element.scrollTop = place === "end" ? element.scrollHeight : place; }, place),
  at: () => page.locator(selector).last().evaluate((element) => ({ top: Math.round(element.scrollTop), last: Math.round([...element.querySelectorAll("[data-thread], .turn-block")].at(-1)?.getBoundingClientRect().top ?? 0), end: element.scrollHeight - element.clientHeight, height: element.clientHeight, free: getComputedStyle(element).overflowY !== "hidden" && !element.style.translate && !element.style.transform, give: Math.round(new DOMMatrixReadOnly(getComputedStyle(element).transform).m42 + (parseFloat(getComputedStyle(element).translate.split(" ")[1] ?? "0") || 0)) })),
});
/** What the computer says about a conversation while the page is open. */
const hear = (page, id, title, status) => page.evaluate(([id, title, status]) => {
  const now = new Date().toISOString();
  window.__loomShellEvent(JSON.stringify({ type: "notification", payload: { method: "thread/updated", params: { threadId: id, thread: { id, title, status, workspace: "D:/work/Loom", projectId: "p1", permissionMode: "approval", createdAt: now, updatedAt: now, currentTurnId: status === "running" ? "turn-x" : null, active: true, weave: false } } } }));
}, [id, title, status]);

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
  async "a finger that turns round at an end is followed at once"() {
    const tried = async ({ page, touch, move }, where, selector) => {
      const its = box(page, selector);
      for (const end of ["end", 0]) {
        const way = end === "end" ? 1 : -1, sign = (y) => 320 + way * y;
        await its.to(end); await page.waitForTimeout(250);
        // One finger: 140 px past the end, then 200 px back, or as far as a short page goes (how long one is depends on
        // the letters of the machine). A page that still grew when it came has its end by then.
        await touch("touchStart", sign(100)); await move(sign(100), sign(-40)); await page.waitForTimeout(80);
        const from = await its.at();
        const far = Math.min(200, from.end - 20), back = sign(far - 40);
        assert.ok(far >= 100, `${where} scrolls: ${from.end}`);
        await move(sign(-40), back);
        await page.waitForTimeout(80); // measured with the finger down: let go, the page would run on
        const now = await its.at(), one = Math.abs(now.last - from.last);
        await touch("touchEnd");
        assert.ok(now.free, `${where}: it stays a page that scrolls`);
        assert.ok(one >= far - 10, `${where}: ${far} px back moved the page ${one} px`);
        // Two fingers' turns: past the end, off, and at once the other way. The browser keeps the first 15 px to itself.
        await its.to(end); await page.waitForTimeout(250);
        await touch("touchStart", sign(100)); await move(sign(100), sign(-40), 6); const again = await its.at(); await touch("touchEnd");
        await touch("touchStart", sign(-40)); await move(sign(-40), back); await page.waitForTimeout(80);
        const two = Math.abs((await its.at()).last - again.last);
        await touch("touchEnd");
        assert.ok(two >= far - 40, `${where}: the next finger moved the page ${two} px of ${far}`);
      }
    };
    const lists = await open("?heavy=1", { height: 640 });
    await tried(lists, "the start page", '.m-body[data-side="0"]');
    await lists.page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话" }).click(); await lists.page.waitForTimeout(400);
    await tried(lists, "a list", '.m-body[data-side="0"]');
    await lists.page.context().close();
    // One that is all there: where older turns are still to come, the top is not the end.
    const talk = await open("", { height: 640 });
    await read(talk.page, /升级 Electron 44/);
    await tried(talk, "a conversation", ".m-screen .transcript-scroll");
    return talk.page;
  },
  async "a page gives at its ends: under the finger, and when it arrives at speed"() {
   for (const older of [false, true]) {
    const { page, touch, move } = await open("?heavy=1", { height: 640, noTranslate: older });
    await page.waitForTimeout(1200); // it still grows in its first moments
    const its = box(page, '.m-body[data-side="0"]');
    for (const end of ["end", 0]) {
      const way = end === "end" ? 1 : -1, sign = (y) => 320 + way * y;
      await its.to(end); await page.waitForTimeout(500);
      await touch("touchStart", sign(60)); await move(sign(60), sign(0)); await move(sign(0), sign(-20)); await page.waitForTimeout(60);
      const some = -way * (await its.at()).give;
      await move(sign(-20), sign(-140)); await page.waitForTimeout(60);
      const more = -way * (await its.at()).give;
      assert.ok(some > 8 && more > some + 8 && more < 130, `it goes on under the finger, ever harder: ${some}, ${more}`);
      await touch("touchEnd"); await page.waitForTimeout(900);
      assert.equal((await its.at()).give, 0, "and is home again");
      // It runs on after the finger and comes to the end at speed. Moved here frame by frame: on a busy machine a finger
      // made of messages lifts too late to throw anything.
      const { end: length } = await its.at();
      await its.to(end === "end" ? length - 200 : 200); await page.waitForTimeout(700);
      await page.locator('.m-body[data-side="0"]').evaluate((element, way) => new Promise((done) => {
        const finger = new Touch({ identifier: 7, target: element, clientX: 180, clientY: 300 });
        const say = (type, touches) => element.dispatchEvent(new TouchEvent(type, { bubbles: true, touches, changedTouches: [finger] }));
        window.__give = [];
        let frame = 0;
        const step = () => {
          const style = getComputedStyle(element);
          window.__give.push(new DOMMatrixReadOnly(style.transform).m42 + (parseFloat((style.translate ?? "").split(" ")[1] ?? "0") || 0));
          if (frame === 0) say("touchstart", [finger]);
          if (frame === 2) say("touchend", []);
          if (frame < 8) element.scrollTop += way * 40;
          frame += 1;
          if (frame < 120) requestAnimationFrame(step); else done();
        };
        requestAnimationFrame(step);
      }), way);
      const most = await page.evaluate((way) => Math.max(...window.__give.map((give) => -way * give)), way);
      assert.ok(most > 4 && most < 70, `it runs over by a little: ${most} px`);
      assert.equal((await its.at()).give, 0, "and is home again");
    }
    if (older) return page;
    await page.context().close();
   }
  },
  async "a page that is pulled past its end goes under the title, and never a step back"() {
    const { page, touch, cdp } = await open("?heavy=1", { height: 760 });
    await page.waitForTimeout(1500);
    const body = page.locator('.m-body[data-side="0"]');
    await body.evaluate((element) => {
      window.__at = [];
      window.addEventListener("touchend", () => { window.__up = window.__at.length; }, true);
      const look = () => { window.__at.push(element.scrollTop - (parseFloat((getComputedStyle(element).translate ?? "").split(" ")[1] ?? "0") || 0)); requestAnimationFrame(look); };
      look();
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 }); // at a phone's pace a movement begins later than it is asked for
    for (let pull = 0; pull < 6; pull += 1) {
      await body.evaluate((element) => { element.scrollTop = element.scrollHeight - element.clientHeight - 90; });
      await page.waitForTimeout(400);
      await page.evaluate(() => { window.__at.length = 0; });
      // The finger does not wait until the page has heard of it.
      const said = [touch("touchStart", 620)];
      for (let step = 1; step <= 40; step += 1) { await new Promise((next) => setTimeout(next, 14)); said.push(touch("touchMove", 620 - step * 8)); }
      await Promise.all(said);
      const title = await page.evaluate(() => { const box = document.querySelector(".m-head h1").getBoundingClientRect(); return Boolean(document.elementFromPoint(box.left + 10, box.bottom - 4)?.closest(".m-head")); });
      assert.ok(title, "the title is not covered");
      await touch("touchEnd"); await page.waitForTimeout(800);
      const { at, up, end } = await body.evaluate((element) => ({ at: window.__at, up: window.__up, end: element.scrollHeight - element.clientHeight }));
      const near = (index) => at.slice(Math.max(0, index - 3), index + 3).map(Math.round);
      assert.ok(at[up - 1] > end + 5, `it gave ${at[up - 1] - end}`);
      at.forEach((place, index) => {
        if (index && index < up) assert.ok(place >= at[index - 1] - 1, `a step back under the finger: ${near(index)}`);
        if (index > up) assert.ok(place <= at[index - 1] + 1, `home, and away again: ${near(index)}`);
      });
    }
    return page;
  },
  async "a finger that is heard of only now and then moves the page smoothly, and 更多 says how it went"() {
    const { page, touch } = await open("", { height: 800 });
    await page.waitForTimeout(1500);
    await page.locator('.m-body[data-side="0"]').evaluate((element) => { window.__give = []; const look = () => { window.__give.push(parseFloat((getComputedStyle(element).translate ?? "").split(" ")[1] ?? "0") || 0); requestAnimationFrame(look); }; look(); });
    await touch("touchStart", 300);
    for (let step = 1; step <= 8; step += 1) { await touch("touchMove", 300 + step * 24); await page.waitForTimeout(85); }
    const places = await page.evaluate(() => new Set(window.__give.map((give) => give.toFixed(1))).size);
    await touch("touchEnd"); await page.waitForTimeout(1000);
    assert.ok(places > 20, `8 reports were drawn as ${places} places`);
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "更多" }).click();
    await page.getByText(/^上次滑动 · 现在（回弹）$/).waitFor();
    await page.getByText(/^每秒 \d+ 帧 · 最长停顿 \d+ 毫秒 · 触点每秒 \d+ 次$/).waitFor();
    return page;
  },
  async "past the end the page goes with the finger, though the web view tells of it five times a second"() {
    // As on the phone: the app tells of every frame (MainActivity.kt), the web view of every twelfth.
    for (const told of [true, false]) {
      const { page } = await open("?heavy=1", { height: 760 });
      await page.waitForTimeout(1500);
      const gives = await page.locator('.m-body[data-side="0"]').evaluate((element, told) => new Promise((done) => {
        const say = (type, y) => { const finger = new Touch({ identifier: 7, target: element, clientX: 180, clientY: y }); element.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [finger], changedTouches: [finger] })); };
        element.scrollTop = element.scrollHeight;
        const gives = [];
        let frame = 0;
        const step = () => {
          gives.push(-(parseFloat((getComputedStyle(element).translate ?? "").split(" ")[1] ?? "0") || 0));
          const y = 600 - frame * 5;
          if (frame === 0) say("touchstart", y);
          else if (told) window.__loomFinger(180, y);
          if (frame && frame % 12 === 0) say("touchmove", y);
          frame += 1;
          if (frame < 60) requestAnimationFrame(step); else { say("touchend", y); done(gives); }
        };
        setTimeout(() => requestAnimationFrame(step), 400);
      }), told);
      const steps = gives.slice(1).map((give, index) => give - gives[index]);
      assert.ok(gives.at(-1) > 50, `it gave ${gives.at(-1)}`);
      assert.ok(Math.min(...steps) > -0.5, "never a step back");
      if (told) {
        const begun = gives.findIndex((give) => give > 1);
        assert.ok(begun < 12, `it began on frame ${begun}`);
        assert.ok(steps.slice(begun).filter((step) => step < 0.05).length < 6, `it stood still: ${gives.map(Math.round)}`);
      }
      assert.ok(Math.max(...steps) < 14, `it leapt: ${gives.map(Math.round)}`);
      if (told) await page.context().close(); else return page;
    }
  },
  async "a sheet that was pulled down a little can be scrolled on by the same finger"() {
    const { page, touch, move } = await open("", { height: 520 });
    await page.locator('.m-body[data-side="0"]').getByRole("button", { name: /修复 Host git/ }).first().click();
    await page.locator(".m-chip").click(); await page.locator(".m-sheet").waitFor(); await page.waitForTimeout(700);
    const its = box(page, ".m-sheet");
    assert.ok((await its.at()).end > 140, "it scrolls");
    await touch("touchStart", 300); await move(300, 330, 4); await move(330, 170);
    const { top } = await its.at();
    await touch("touchEnd"); await page.waitForTimeout(500);
    assert.ok(top >= 125, `130 px above where it began, the sheet had gone ${top} px`);
    assert.equal(await page.locator(".m-sheet").count(), 1, "and it stays open");
    return page;
  },
  async "what is new waits until the list is at rest, and then leaves what is read where it is"() {
    const { page, touch, move } = await open("?heavy=1");
    const rows = () => page.evaluate(() => [...document.querySelectorAll('.m-body[data-side="0"] .m-motion-row[data-open="true"] [data-thread]')].map((row) => [row.dataset.thread, Math.round(row.getBoundingClientRect().top)]));
    const order = async () => (await rows()).map(([id]) => id).join();
    const news = [["thread-run", "长对话滚动性能", "completed"], ["thread-heavy-5", "第 5 件事", "running"], ["thread-heavy-4", "第 4 件事", "completed"]];
    for (const news1 of news) {
      const before = await order();
      await box(page, '.m-body[data-side="0"]').to(260); await page.waitForTimeout(700);
      await touch("touchStart", 420); await move(420, 380, 6);
      await hear(page, ...news1);
      await move(380, 440, 12); await page.waitForTimeout(300);
      assert.equal(await order(), before, "under the finger the list is the one that was there");
      const were = new Map((await rows()).filter(([, top]) => top > 80 && top < 640));
      await touch("touchEnd");
      await page.waitForFunction((before) => [...document.querySelectorAll('.m-body[data-side="0"] .m-motion-row[data-open="true"] [data-thread]')].map((row) => row.dataset.thread).join() !== before, before);
      const moved = (await rows()).filter(([id]) => were.has(id)).map(([id, top]) => Math.abs(top - were.get(id)));
      await page.waitForTimeout(450);
      const later = (await rows()).filter(([id]) => were.has(id)).map(([id, top]) => Math.abs(top - were.get(id)));
      for (const [when, far] of [["at once", moved], ["and later", later]]) assert.ok(far.filter((px) => px <= 2).length > far.length / 2, `${news1[0]}, ${when}: the rows on the screen moved ${far}`);
    }
    return page;
  },
  async "news is heard once the finger is off the list, in its order, and before an answer that knows of it"() {
    const { page, touch, move } = await open();
    await page.evaluate(() => { window.__heard = []; window.loom.onNotification((message) => window.__heard.push(message.params?.step)); });
    const heard = () => page.evaluate(() => window.__heard.filter((step) => step !== undefined).join(""));
    const tell = (step) => page.evaluate((step) => window.__loomShellEvent(JSON.stringify({ type: "notification", payload: { method: "test/news", params: { step } } })), step);
    await page.waitForTimeout(700); await tell(1);
    assert.equal(await heard(), "1", "at rest it is heard at once");
    await touch("touchStart", 600); await move(600, 560, 3); await tell(2); await move(560, 480, 6); await tell(3); await tell(4);
    assert.equal(await heard(), "1", "not under the finger");
    await touch("touchEnd"); await page.waitForFunction(() => window.__heard.length >= 4);
    assert.equal(await heard(), "1234");
    await page.waitForTimeout(700); await touch("touchStart", 600); await move(600, 560, 3); await tell(5);
    await page.evaluate(() => window.__loomShellEvent(JSON.stringify({ type: "invoke_result", id: -1 })));
    assert.equal(await heard(), "12345", "an answer lets it through");
    await touch("touchEnd");
    return page;
  },
  async "a connection that blinks leaves the page its size"() {
    const { page } = await open("?heavy=1");
    const its = box(page, '.m-body[data-side="0"]');
    await its.to("end"); await page.waitForTimeout(300);
    const { top, height } = await its.at();
    await page.evaluate(() => window.__shell.state({ socket: "connecting", online: false })); await page.waitForTimeout(900);
    const during = await its.at();
    await page.evaluate(() => window.__shell.state({ socket: "open", online: true })); await page.waitForTimeout(500);
    const after = await its.at();
    assert.deepEqual([during.top, during.height, after.top, after.height], [top, height, top, height]);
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
