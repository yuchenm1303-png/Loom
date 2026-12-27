// What may happen while a page moves under a finger: nothing that is not the page, and the page goes where the finger goes.
// The companion takes nothing from it, a finger that turns round at an end is followed at once, the lists wait with what is new, and
// the older turns that are built on the way leave the rest of the conversation alone.
// Counted, not timed, so that a slow machine reads the same.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5199";
const errors = [];
async function open(query = "", { height = 792, older = false, noThread = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 360, height }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, colorScheme: "dark" });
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
  if (noThread) await page.addInitScript(() => { delete window.Worker; });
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
/** The box a finger moves here: where it is scrolled to, how far it can go, and where its last piece is (what is put in
 *  above it does not count). `given` is how far its picture is past an end. */
const box = (page, selector) => ({
  to: (place) => page.locator(selector).last().evaluate((element, place) => { element.scrollTop = place === "end" ? element.scrollHeight : place; }, place),
  at: () => page.locator(selector).last().evaluate((element) => {
    const room = element.querySelector(":scope > .m-room, :scope > .transcript"), style = getComputedStyle(element);
    return { top: Math.round(element.scrollTop), given: room ? new DOMMatrixReadOnly(getComputedStyle(room).transform).m42 : 0, last: Math.round([...element.querySelectorAll("[data-thread], .turn-block")].at(-1)?.getBoundingClientRect().top ?? 0), end: element.scrollHeight - element.clientHeight, height: element.clientHeight,
      free: style.overflowY !== "hidden" && (style.translate ?? "none") === "none" && new DOMMatrixReadOnly(style.transform).m42 === 0 && !element.getAnimations().some((way) => way.playState === "running") };
  }),
});
/** What the computer says about a conversation while the page is open. */
const hear = (page, id, title, status) => page.evaluate(([id, title, status]) => {
  const now = new Date().toISOString();
  window.__loomShellEvent(JSON.stringify({ type: "notification", payload: { method: "thread/updated", params: { threadId: id, thread: { id, title, status, workspace: "D:/work/Loom", projectId: "p1", permissionMode: "approval", createdAt: now, updatedAt: now, currentTurnId: status === "running" ? "turn-x" : null, active: true, weave: false } } } }));
}, [id, title, status]);

const checks = {
  async "the other tabs are made ready once the finger is off the page, not under it"() {
    const { page, touch, move } = await open();
    const ready = () => page.locator(".m-body").evaluateAll((bodies) => bodies.filter((body) => body.querySelector(".m-room > *")).length);
    await touch("touchStart", 600); await move(600, 590, 2);
    const from = await ready();
    assert.ok(from < 5, "the page has only just appeared");
    for (let turn = 0; turn < 4; turn += 1) await move(turn % 2 ? 300 : 590, turn % 2 ? 590 : 300, 24);
    await page.waitForTimeout(500);
    assert.ok(await ready() - from <= 1, `${await ready() - from} tabs were built under the finger`);
    await touch("touchEnd");
    await page.waitForFunction(() => [...document.querySelectorAll(".m-body")].filter((body) => body.querySelector(".m-room > *")).length === 5);
    return page;
  },
  async "the companion goes on while the page moves, and not one picture of her is drawn by the page's own thread"() {
    const { page, touch, move } = await open();
    await page.waitForFunction(() => document.querySelector(".m-shell .pinwheel > canvas"));
    assert.equal(page.workers().length, 1);
    const looks = () => page.locator(".m-shell .pinwheel > canvas").evaluate((canvas) => { const copy = document.createElement("canvas"); copy.width = canvas.width; copy.height = canvas.height; const pen = copy.getContext("2d"); pen.drawImage(canvas, 0, 0); let sum = 0; pen.getImageData(0, 0, copy.width, copy.height).data.forEach((value, index) => { sum = (sum * 31 + value * (index % 7 + 1)) % 1000000007; }); return sum; });
    await page.waitForFunction(() => document.querySelector(".m-shell .pinwheel > canvas").style.opacity === "1");
    await touch("touchStart", 600); await move(600, 500, 6);
    const seen = new Set();
    for (let step = 0; step < 6; step += 1) { seen.add(await looks()); await move(500 - step * 20, 480 - step * 20, 6); }
    await touch("touchEnd");
    assert.ok(seen.size >= 4 && !seen.has(0), `${seen.size} different pictures under the finger`);
    assert.equal(await drawn(page), 0);
    return page;
  },
  async "without a thread of her own she stands still while the page moves, and goes on when it has come to rest"() {
    const { page, touch, move } = await open("", { noThread: true });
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
    const { page } = await open("", { noThread: true });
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
  async "past an end the picture goes with the finger, less and less, and its scrolling stays where it is"() {
    const { page, touch, move } = await open("?heavy=1", { height: 640 });
    await page.waitForTimeout(1200); // it still grows in its first moments
    const its = box(page, '.m-body[data-side="0"]');
    // The app's part (Give.kt): it hears where the ends are, and tells how far the finger is past one.
    await page.evaluate(() => { window.__ends = []; window.LoomShell.ends = (...told) => window.__ends.push(told); });
    /** And the picture has gone there: it stands still for some frames. */
    const pull = (px) => page.evaluate(async (px) => {
      const room = document.querySelector('.m-body[data-side="0"] .m-room'); window.__loomPull(px);
      for (let still = 0, was = ""; still < 6;) { await new Promise(requestAnimationFrame); const now = getComputedStyle(room).transform; still = now === was ? still + 1 : 0; was = now; }
    }, px);
    for (const end of ["end", 0]) {
      const way = end === "end" ? -1 : 1;
      await its.to(end); await page.waitForTimeout(400);
      const { top } = await its.at();
      await page.evaluate(() => { window.__ends.length = 0; });
      await touch("touchStart", 320); await page.waitForTimeout(40);
      const [[toFirst, toLast, landed]] = await page.evaluate(() => window.__ends);
      assert.deepEqual([Math.round(toFirst), Math.round(toLast), landed], [top, (await its.at()).end - top, true]);
      await move(320, 320 + way * 30, 4); // no tap
      let was = 0, step = Infinity;
      for (const px of [40, 80, 120, 160, 200]) {
        await pull(way * px);
        const now = await its.at(), given = way * now.given;
        assert.equal(now.top, top, "its scrolling is left alone");
        assert.ok(given > was && given - was < step && given < px * 0.55, `${px} px past the end: ${given}`);
        step = given - was; was = given;
      }
      assert.ok(was > 34 && was < 52, `a long pull goes ${was} px`);
      await pull(way * 40); assert.ok(way * (await its.at()).given < 20, "it goes back with the finger");
      // Let go in a flick that had only just met the end, it goes as far as one that met it a moment later would.
      const farthest = (px, speed) => page.evaluate(async ([px, speed]) => {
        const room = document.querySelector('.m-body[data-side="0"] .m-room'); let most = 0;
        window.__loomPull(px); await new Promise((done) => setTimeout(done, 120)); window.__loomPull(null, speed);
        for (const until = performance.now() + 700; performance.now() < until;) {
          await new Promise(requestAnimationFrame);
          const px = Math.abs(new DOMMatrixReadOnly(getComputedStyle(room).transform).m42), dots = px * devicePixelRatio;
          if (Math.abs(dots - Math.round(dots)) > 0.01) throw new Error(`between two dots of the screen: ${px}`);
          most = Math.max(most, px);
        }
        return most;
      }, [way * px, way * speed]);
      const [still, just, later] = [await farthest(10, 0), await farthest(10, 3), await farthest(120, 3)];
      assert.ok(still < 8 && just > 28 && later < 46 && later - just < 12, `let go at rest ${still}, just past the end ${just}, farther on ${later}`);
      assert.ok(await farthest(10, -3) < 8, "a finger on its way back throws nothing");
      // One quick swipe after another does not add up.
      const most = await page.evaluate(async (way) => {
        const room = document.querySelector('.m-body[data-side="0"] .m-room'); let most = 0;
        for (let swipe = 0; swipe < 6; swipe += 1) { for (const px of [60, 120, 180, 240]) { window.__loomPull(way * px); await new Promise(requestAnimationFrame); most = Math.max(most, Math.abs(new DOMMatrixReadOnly(getComputedStyle(room).transform).m42)); } window.__loomPull(null, way * 3); await new Promise(requestAnimationFrame); }
        return most;
      }, way);
      assert.ok(most > 40 && most < 68, `six quick swipes: ${most} px`);
      // The way home is handed over whole, with the time it began: drawn frame by frame from the page it came to the screen unevenly.
      const handed = await page.evaluate(async (way) => {
        const room = document.querySelector('.m-body[data-side="0"] .m-room'), before = Number(document.timeline.currentTime);
        window.__loomPull(way * 200); await new Promise((done) => setTimeout(done, 120)); window.__loomPull(null, 0);
        const [home, ...more] = room.getAnimations(), told = { more: more.length, since: home.startTime - before, ms: home.effect.getTiming().duration, steps: home.effect.getKeyframes().length, left: room.style.transform };
        let written = 0; const watch = new MutationObserver((all) => { written += all.length; }); watch.observe(room, { attributes: true, attributeFilter: ["style"] });
        await home.finished; await new Promise(requestAnimationFrame); watch.disconnect();
        return { ...told, written };
      }, way);
      assert.ok(handed.more === 0 && handed.since > 0 && handed.ms > 200 && handed.steps > 40, JSON.stringify(handed));
      assert.deepEqual([handed.left, handed.written], ["", 0], "nothing is left to do for the page on the way");
      await pull(way * 200); await pull(null); await touch("touchEnd");
      // The way home does not hold the next finger up: the page scrolls while its picture is still coming.
      await its.to(end === "end" ? top - 100 : 100);
      const now = await its.at();
      assert.equal(Math.abs(now.top - top), 100);
      await page.waitForTimeout(900);
      assert.deepEqual([(await its.at()).given, (await its.at()).top], [0, now.top], "it is home, and nothing but the page was scrolled");
    }
    const title = await page.evaluate(() => { const box = document.querySelector(".m-head h1").getBoundingClientRect(); return Boolean(document.elementFromPoint(box.left + 10, box.bottom - 4)?.closest(".m-head")); });
    assert.ok(title, "the title is not covered");
    return page;
  },
  async "thrown at its end a page runs on a little and comes home, and no script ever scrolls it"() {
    const { page, touch, move } = await open("?heavy=1", { height: 640 });
    await page.waitForTimeout(1200);
    const its = box(page, '.m-body[data-side="0"]');
    for (const end of ["end", 0]) {
      const way = end === "end" ? 1 : -1, sign = (y) => 320 + way * y;
      await its.to(end); await page.waitForTimeout(300);
      const { top } = await its.at();
      await its.to(top - way * 160); await page.waitForTimeout(300);
      await page.evaluate(() => {
        const element = document.querySelector('.m-body[data-side="0"]'), room = element.querySelector(".m-room"), native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
        window.__set = 0; window.__given = []; window.__watch = true;
        Object.defineProperty(element, "scrollTop", { configurable: true, get() { return native.get.call(this); }, set(value) { window.__set += 1; native.set.call(this, value); } });
        for (const name of ["scrollTo", "scrollBy", "scroll"]) element[name] = (...way) => { window.__set += 1; Element.prototype[name].apply(element, way); };
        const look = () => { if (!window.__watch) return; window.__given.push(new DOMMatrixReadOnly(getComputedStyle(room).transform).m42); requestAnimationFrame(look); }; look();
      });
      await touch("touchStart", sign(120)); await move(sign(120), sign(0), 5); await touch("touchEnd"); await page.waitForTimeout(500);
      for (let was; was !== (was = JSON.stringify(await its.at()));) await page.waitForTimeout(400);
      const { set, given } = await page.evaluate(() => { window.__watch = false; const element = document.querySelector('.m-body[data-side="0"]'); for (const name of ["scrollTop", "scrollTo", "scrollBy", "scroll"]) delete element[name]; return { set: window.__set, given: window.__given }; });
      assert.equal(set, 0);
      const most = Math.max(...given.map((px) => -way * px)), least = Math.min(...given.map((px) => -way * px));
      assert.ok(most < 40 && least > -1, `it ran on ${most} px, and ${least} the other way`);
      // How far it runs on goes by the speed, and a slow machine shows a flick in too few frames to tell one: so here the
      // frames and their times are given, 16 ms apart, 30 px each, and the last cut short by the end.
      await its.to(top - way * 130); await page.waitForTimeout(500);
      const ran = await page.evaluate(async ([way, top]) => {
        const element = document.querySelector('.m-body[data-side="0"]'), room = element.querySelector(".m-room"), from = Number(document.timeline.currentTime) - 100;
        for (const [step, left] of [100, 70, 40, 10, 0].entries()) {
          Object.defineProperty(document.timeline, "currentTime", { configurable: true, get: () => from + step * 16 });
          element.scrollTop = top - way * left; element.dispatchEvent(new Event("scroll"));
        }
        delete document.timeline.currentTime;
        const home = room.getAnimations()[0]; if (!home) return null;
        const { duration } = home.effect.getTiming(), places = home.effect.getKeyframes().map((key) => -way * new DOMMatrixReadOnly(key.transform).m42);
        for (let more = 0; room.getAnimations().length && more < 400; more += 1) await new Promise(requestAnimationFrame);
        return { duration, most: Math.max(...places), least: Math.min(...places), first: places[0], last: places.at(-1), rest: getComputedStyle(room).transform };
      }, [way, top]);
      assert.ok(ran && ran.most > 20 && ran.most < 32 && ran.least > -1 && ran.duration > 200 && ran.duration < 700, JSON.stringify(ran));
      assert.deepEqual([Math.abs(ran.first), Math.abs(ran.last), ran.rest, (await its.at()).top], [0, 0, "none", top]);
    }
    return page;
  },
  async "a conversation gives at its ends too, to a finger and never to what scrolls it by itself"() {
    const { page } = await open("", { height: 640 });
    await read(page, /升级 Electron 44/);
    const told = await page.evaluate(async () => {
      const element = document.querySelector(".m-screen .transcript-scroll"), text = element.querySelector(":scope > .transcript"), out = { layer: getComputedStyle(text).willChange };
      const frames = (count) => new Promise((done) => { const next = () => count-- > 0 ? requestAnimationFrame(next) : done(); next(); });
      const given = () => new DOMMatrixReadOnly(getComputedStyle(text).transform).m42;
      const home = async () => { for (let more = 0; (text.getAnimations().length || given()) && more < 400; more += 1) await frames(1); await new Promise((done) => setTimeout(done, 150)); };
      const finger = (type, y) => { const one = new Touch({ identifier: 1, target: text, clientX: 100, clientY: y }); element.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchend" ? [] : [one], changedTouches: [one] })); };
      let ends = []; window.LoomShell.ends = (...one) => ends.push(one.map(Number));
      const last = element.scrollHeight - element.clientHeight;
      for (const [name, way, top] of [["end", 1, last], ["beginning", -1, 0]]) {
        const it = out[name] = {};
        element.scrollTop = top; await frames(3); ends = [];
        finger("touchstart", 300); it.ends = ends[0]; it.told = [top, last - top, 1];
        window.__loomPull(-way * 200); await new Promise((done) => setTimeout(done, 250)); it.pulled = -way * given(); it.still = element.scrollTop === top;
        window.__loomPull(null, 0); finger("touchend", 300); await home(); it.after = [given(), element.scrollTop === top];
        // Frames 16 ms apart, 24 px each and the last cut short: under a finger that then lets go, and with none there at all.
        const go = (hand) => {
          const from = Number(document.timeline.currentTime) - 100;
          let step = 0; Object.defineProperty(document.timeline, "currentTime", { configurable: true, get: () => from + step * 16 });
          if (hand === "tap") { finger("touchstart", 300); finger("touchend", 300); }
          if (hand === "flick") finger("touchstart", 300);
          for (const left of [120, 96, 72, 48, 24, 4, 0]) { step += 1; element.scrollTop = top - way * left; element.dispatchEvent(new Event("scroll")); if (step === 3 && hand === "flick") finger("touchend", 300 - way * 60); }
          delete document.timeline.currentTime;
          return Math.max(0, ...text.getAnimations().flatMap((one) => one.effect.getKeyframes().map((key) => -way * new DOMMatrixReadOnly(key.transform).m42)));
        };
        for (const hand of ["script", "tap", "flick"]) { it[hand] = go(hand); await home(); }
      }
      // Older turns are still to come: the finger is not stopped at a beginning that is none.
      element.scrollTop = 0; await frames(3); text.dataset.olderPending = "true"; ends = []; finger("touchstart", 300); out.older = ends[0][0]; finger("touchend", 300); delete text.dataset.olderPending;
      return out;
    });
    assert.equal(told.layer, "transform");
    for (const name of ["end", "beginning"]) {
      const it = told[name], all = JSON.stringify(it);
      assert.deepEqual(it.ends.map(Math.round), it.told.map(Math.round), all);
      assert.ok(it.pulled > 34 && it.pulled < 52 && it.still, `${name}: the picture goes along, the scrolling stays: ${all}`);
      assert.deepEqual(it.after, [0, true], `${name}: it comes home`);
      assert.deepEqual([it.script, it.tap], [0, 0], `${name}: what a script scrolls stops at the end: ${all}`);
      assert.ok(it.flick > 15 && it.flick < 32, `${name}: what a finger threw runs on: ${all}`);
    }
    assert.ok(told.older > 1e5, `no end where more is to come: ${told.older}`);
    return page;
  },
  async "a list has the browser's own momentum, and nothing before its beginning or after its end"() {
    const { page } = await open("?heavy=1", { height: 640 });
    const list = page.locator('.m-body[data-side="0"]');
    // Snapping gives a page another momentum, far too long, and Chrome 114 loses the end of a long one.
    assert.deepEqual(await page.locator(".m-body, .m-body *").evaluateAll((all) => [...new Set(all.map((one) => getComputedStyle(one).scrollSnapType + " " + getComputedStyle(one).scrollSnapAlign))]), ["none none"]);
    assert.deepEqual(await list.evaluate((element) => { const room = element.querySelector(".m-room"); return [room.offsetTop, element.scrollHeight - room.offsetHeight]; }), [0, 0]);
    return page;
  },
  async "a page that has nothing to scroll gives and comes home, and one that is short fills the screen"() {
    const { page, touch, move } = await open("", { height: 1200 });
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "建造" }).click(); await page.waitForTimeout(600);
    const its = box(page, '.m-body[data-side="0"]');
    assert.deepEqual([(await its.at()).top, (await its.at()).end], [0, 0]);
    await touch("touchStart", 300); await move(300, 330, 4);
    await page.evaluate(() => window.__loomPull(100)); await page.waitForTimeout(200);
    assert.ok((await its.at()).given > 20, "it goes along");
    await page.evaluate(() => window.__loomPull(null)); await touch("touchEnd"); await page.waitForTimeout(900);
    assert.equal((await its.at()).given, 0);
    return page;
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
    assert.equal(await heard(), "1234", "nor an answer, while the list is dragged");
    await touch("touchEnd"); await page.waitForFunction(() => window.__heard.filter((step) => step !== undefined).length >= 5);
    // A finger that only lies there is a tap, and that wants its answer.
    await page.waitForTimeout(700); await touch("touchStart", 600); await tell(6);
    assert.equal(await heard(), "12345");
    await page.evaluate(() => window.__loomShellEvent(JSON.stringify({ type: "invoke_result", id: -1 })));
    assert.equal(await heard(), "123456", "an answer lets it through");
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
