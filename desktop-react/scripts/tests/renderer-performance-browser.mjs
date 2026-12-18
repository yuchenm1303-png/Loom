// Real App, production styles and notification path; no live Host or model.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH, headless: true });
const origin = process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5173";
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${origin}/scripts/fixtures/workspace-visual.html?performance=1&navigation=1&motion=1`);
  try {
    await page.locator(".turn-final-answer").nth(19).waitFor({ timeout: 30000 });
  } catch (failure) {
    const initial = await page.evaluate(() => ({
      href: location.href,
      text: document.body.textContent?.slice(0, 700),
      allAnswers: document.querySelectorAll(".turn-final-answer").length,
      status: document.body.dataset,
      firstRows: [...document.querySelectorAll(".compact-thread-row")].slice(0, 3).map(el => el.outerHTML.slice(0, 220)),
    }));
    console.error("RENDERER_BOOT_DIAGNOSTIC", JSON.stringify({ initial, errors }));
    throw failure;
  }
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".runtime-event").count(), 0, "a closed inspector must not construct 2,000 invisible events");
  const beforeNodes = await page.evaluate(() => document.querySelectorAll("*").length);
  assert.ok(beforeNodes < 3000, `folded history created ${beforeNodes} live DOM elements`);
  const beforeReads = await page.evaluate(() => window.performanceFixture.historyReads());
  await page.evaluate(async () => {
    for (let index = 0; index < 40; index++) {
      window.performanceFixture.backgroundUpdate(index);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  });
  assert.equal(await page.evaluate(() => window.performanceFixture.historyReads()), beforeReads,
    "background thread updates must not scan or rebuild the active transcript");
  const backgroundStatusCount = await page.locator('.compact-thread-row[data-thread-id="visual-1"] .compact-thread-status-mark').count();
  if (!backgroundStatusCount) {
    const diagnostic = await page.evaluate(() => ({
      row: document.querySelector('.compact-thread-row[data-thread-id="visual-1"]')?.outerHTML?.slice(0, 1100) || null,
      sidebarRows: document.querySelectorAll('.compact-thread-row').length,
      projectGroups: document.querySelectorAll('.project-group').length,
      search: document.querySelector('input[placeholder*="搜索"]')?.value || '',
      sidebar: document.querySelector('.compact-thread-scroll')?.textContent?.slice(0, 300) || '',
      events: window.performanceFixture.listenerCount(),
    }));
    console.error('BACKGROUND_THREAD_DIAGNOSTIC', JSON.stringify(diagnostic));
  }
  assert.equal(backgroundStatusCount, 1, "background status still reaches the sidebar");
  // Visiting history used to retain 30,000 hidden elements after every fold.
  for (let index = 0; index < 20; index++) {
    const header = page.locator(".turn-process-header").nth(index);
    await header.evaluate(el => el.click());
    await page.waitForFunction(index => document.querySelectorAll(".turn-process")[index].querySelector(".wv-row"), index);
    await header.evaluate(el => el.click());
  }
  await page.waitForFunction(() => !document.querySelector(".wv-row"));
  const visitedNodes = await page.evaluate(() => document.querySelectorAll("*").length);
  assert.ok(visitedNodes <= beforeNodes + 50, `folded visited history retained DOM: ${beforeNodes} -> ${visitedNodes}`);
  const inspector = page.locator(".loom-tool-dock [data-tool-id=\"inspector\"]");
  await inspector.click();
  await page.locator(".runtime-event").first().waitFor();
  assert.ok(await page.locator(".runtime-event").count() < 64, "2,000 events must use a bounded viewport");
  await page.locator(".runtime-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator('[data-windowed-id="history-tool-19-99"]').waitFor();
  assert.ok(await page.locator(".runtime-event").count() < 64);
  await page.locator(".runtime-scroll").evaluate(el => { el.scrollTop = 0; });
  await page.locator('[data-windowed-id="history-tool-0-0"]').waitFor();
  await page.locator(".runtime-event-main").first().evaluate(el => el.click());
  assert.match(await page.locator(".runtime-event-detail.open pre").textContent(), /fixture output/);
  await inspector.click();
  await page.waitForTimeout(60);
  await inspector.click();
  assert.ok(await page.locator(".runtime-event").count() > 0, "reversing an exit preserves the panel until the new lifecycle settles");
  await inspector.click();
  await page.waitForFunction(() => !document.querySelector(".runtime-event"));
  assert.ok(await page.evaluate(() => document.querySelectorAll("*").length) < 3000);
  const client = await page.context().newCDPSession(page);
  const memory = async () => {
    await client.send("HeapProfiler.collectGarbage");
    return client.send("Memory.getDOMCounters");
  };
  // Compare the same small conversation before and after repeatedly opening long history.
  const select = id => page.locator(`.compact-thread-row[data-thread-id="${id}"] .compact-thread-main`).evaluate(el => el.click());
  await select("visual-2");
  await page.locator(".markdown-body").filter({ hasText: "Loaded visual-2" }).waitFor();
  await page.waitForTimeout(500);
  const baseline = await memory();
  // One subscription per owner: the active conversation (useLoomCore) and the conversations palette
  // (conversationActivity) for the life of the app, handoff navigation (useHandoffNavigation) for the life of
  // the app, and the visible handoff panel (ThreadHandoffPanel), which moves its one to the conversation shown.
  const listenersBefore = await page.evaluate(() => window.performanceFixture.listenerCount());
  assert.equal(listenersBefore, 4, "one subscription per owner");
  for (let index = 0; index < 12; index++) {
    await select("visual-0");
    await page.locator(".turn-final-answer").nth(19).waitFor();
    await select("visual-2");
    await page.locator(".markdown-body").filter({ hasText: "Loaded visual-2" }).waitFor();
  }
  await page.waitForTimeout(500);
  const final = await memory();
  assert.equal(await page.evaluate(() => window.performanceFixture.listenerCount()), listenersBefore,
    "switching conversations must not add notification listeners");
  assert.equal(final.jsEventListeners, baseline.jsEventListeners, "switching must release old listeners");
  assert.ok(final.nodes <= baseline.nodes + 100, `old DOM accumulated: ${baseline.nodes} -> ${final.nodes}`);
  assert.equal(final.documents, baseline.documents);
  await page.locator(".sidebar-new-conversation").click();
  await page.locator(".empty-state").waitFor();
  const emptyReads = await page.evaluate(() => window.performanceFixture.historyReads());
  await page.evaluate(async () => {
    for (let index = 0; index < 10; index++) {
      window.performanceFixture.backgroundUpdate(index);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  });
  assert.equal(await page.evaluate(() => window.performanceFixture.historyReads()), emptyReads,
    "background work must not revisit the previous history on the new-conversation screen");
  assert.equal(await page.locator(".runtime-event").count(), 0);
  assert.equal(await page.locator(".turn-block").count(), 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ beforeNodes, visitedNodes, baseline, final }));
  console.log("PASS: hidden inspector teardown, background update isolation, exit reversal, 12 long-history switches and new conversation");
} finally { await browser.close(); }
