import assert from "node:assert/strict";
const { chromium } = await import(process.env.LOOM_PLAYWRIGHT_MODULE || "playwright-core");
const browser = await chromium.launch({ executablePath: process.env.LOOM_CHROMIUM_PATH, headless: true });
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    await page.goto(`${process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5173"}/scripts/fixtures/liquid-cursor.html`);
    const result = await page.evaluate(async () => {
      const { readingMount, paddedMount } = await import("/src/components/portalLiquidMount.ts");
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;left:10px;top:10px;width:320px;background:#1f1e1d;font:24px Georgia;line-height:1.5";
      host.innerHTML = '<strong style="display:block;width:600px">Create.</strong><p style="width:300px">检查这段中文换行。<em>Read this carefully.</em> Another line of text.</p><div><time>09:14</time><span style="margin-left:30px">Ran the tests: 41 passed.</span></div><p style="width:900px;white-space:nowrap">Found the cause in release.py and fixed it. This is a very long timeline row.</p>';
      document.body.append(host);
      const rectOf = node => { const range = document.createRange(); range.selectNodeContents(node); return range.getClientRects()[0]; };
      const title = host.querySelector("strong"); const tr = rectOf(title);
      const titleMount = readingMount(title, tr.left + 10, tr.top + 10);
      title.dataset.liquidLens = "read";
      const titleFrame = paddedMount(title, titleMount);
      const titleBlank = readingMount(title, tr.left + 400, tr.top + 10);
      const row = host.querySelector("div"); const sr = rectOf(row.querySelector("span"));
      const time = rectOf(row.querySelector("time"));
      const rowMount = readingMount(row, sr.left + 20, sr.top + 10);
      const timeMount = readingMount(row, time.left + 5, time.top + 5);
      const para = host.querySelector("p"); const range = document.createRange(); range.selectNodeContents(para);
      const rects = Array.from(range.getClientRects()); const first = rects[0];
      const lineMount = readingMount(para, first.left + 10, first.top + 5);
      const last = host.querySelector("p:last-child"); const lr = rectOf(last);
      const longMount = readingMount(last, lr.left + 100, lr.top + 5);
      host.remove();
      return { frameWidth: titleFrame.width, frameHeight: titleFrame.height, titleWidth: titleMount?.width, titleBlank, rowWidth: rowMount?.width,
        rowLeft: rowMount?.left, textLeft: sr.left, timeMount, longMount,
        lineHeight: lineMount?.height, blockHeight: para.getBoundingClientRect().height };
    });
    assert.ok(result.titleWidth > 50 && result.titleWidth < 120, "short heading follows glyphs, not the 600px column");
    assert.ok(result.frameWidth < 180 && result.frameHeight >= 64, "short text has rim clearance without filling the column");
    assert.equal(result.titleBlank, null, "column whitespace is not a mount");
    assert.ok(result.rowWidth < 360 && Math.abs(result.rowLeft - result.textLeft) < 1);
    assert.equal(result.timeMount, null, "the timestamp must not mount the entire row");
    assert.equal(result.longMount, null, "long prose keeps the free lens instead of a ribbon");
    assert.ok(result.lineHeight > 10 && result.lineHeight < 40, "wrapped text mounts one painted line");
    console.log(`PASS ${viewport.width}px: heading, whitespace, timestamp, wrapped CJK and long rows`);
    await page.close();
  }

  // What the lens frames, and whether its text can be read there.
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`${process.env.LOOM_TEST_ORIGIN || "http://127.0.0.1:5173"}/scripts/fixtures/liquid-cursor.html`);
  await page.waitForFunction(() => document.documentElement.classList.contains("loom-liquid-cursor-active"));
  const kinds = await page.evaluate(async () => {
    const { bareWords, wordsMount, wholeMount, mountContent } = await import("/src/components/portalLiquidMount.ts");
    const host = document.createElement("div");
    host.id = "kinds";
    host.style.cssText = "position:fixed;inset:0;z-index:2;background:#1f1e1d;color:#eee;font:16px/1.4 Georgia";
    host.innerHTML = `<style>#kinds :is(a,button,h1,div){position:absolute;margin:0;padding:0;border:0;background:none;font:inherit;color:inherit}</style>
      <a id="link" href="#x" style="left:40px;top:40px;width:400px;height:36px">Read the notes <span aria-hidden="true">↗</span></a>
      <button id="quiet" style="left:40px;top:120px;padding:8px 14px">Shows its background under the pointer</button>
      <button id="filled" style="left:40px;top:200px;background:#444">Filled</button>
      <a id="logo" href="#x" style="left:40px;top:280px;width:104px;height:34px"><svg width="104" height="34"><path d="M0 0h104v34H0z" fill="#59f"/></svg></a>
      <div class="loom-input-shell" style="box-sizing:border-box;left:40px;top:360px;width:340px;height:50px;border:1px solid #777"><input id="field" style="position:absolute;left:40px;top:0;width:250px;height:48px;padding:0;border:0;background:none" value="name@example.com"></div>
      <h1 id="title" data-liquid-snap="true" style="left:40px;top:460px;width:420px;font-size:48px;line-height:1.1">A title that fills two whole lines</h1>
      <button id="left" style="left:700px;top:40px;width:160px;height:30px;padding:0 8px">Left</button><button id="right" style="left:866px;top:40px;width:30px;height:30px;padding:0 6px">R</button>`;
    document.querySelector("main").append(host);
    const get = id => host.querySelector("#" + id), size = rect => rect && [Math.round(rect.width), Math.round(rect.height)];
    return {
      bare: ["link", "quiet", "filled", "logo"].map(id => bareWords(get(id))),
      words: size(wordsMount(get("link"), 60, 60)), logo: size(mountContent(get("logo"))),
      field: size(wholeMount(get("field"))), typed: size(mountContent(get("field"))), title: size(wholeMount(get("title"))),
    };
  });
  assert.deepEqual(kinds.bare, [true, false, false, false], "only a link without room, background or picture is bare words");
  assert.ok(kinds.words[0] > 80 && kinds.words[0] < 200 && kinds.words[1] < 30, `the words, with the arrow, not the stretched link: ${kinds.words}`);
  assert.deepEqual(kinds.logo, [104, 34]);
  assert.deepEqual(kinds.field, [340, 50], "a field is framed with the shell that draws its box");
  assert.ok(kinds.typed[1] < 24, "its content is one line");
  assert.equal(kinds.title, null, "a title that does not fit into the lens keeps the free lens");
  const lens = async (x, y) => {
    await page.mouse.move(x, y, { steps: 4 });
    await page.waitForTimeout(1200);
    return page.evaluate(() => {
      const canvas = document.querySelector(".loom-liquid-cursor-canvas"), box = canvas.getBoundingClientRect();
      const gl = canvas.getContext("webgl"), program = gl.getParameter(gl.CURRENT_PROGRAM);
      const uniform = name => gl.getUniform(program, gl.getUniformLocation(program, name));
      return { x: box.left + uniform("u_positions[0]")[0] * box.width, width: uniform("u_lensSizes[0]")[0], reach: uniform("u_lensSettings[0]")[1] * 40 };
    });
  };
  const left = await lens(850, 55), right = await lens(872, 55);
  assert.ok(Math.abs(left.width - 180) < 1 && Math.abs(right.width - 50) < 1 && Math.abs(right.x - 881) < 8,
    `the lens goes to the control under the pointer, also when a neighbour is near: ${JSON.stringify([left, right])}`);
  const logo = await lens(92, 297), field = await lens(200, 385);
  assert.ok(logo.reach < 12 && Math.abs(logo.width - 124) < 1, `a logo stays recognisable: ${JSON.stringify(logo)}`);
  assert.ok(field.reach > 25 && Math.abs(field.width - 360) < 1, `a field is framed whole, at full depth: ${JSON.stringify(field)}`);
  console.log("PASS: bare words, whole buttons, field shells, logos, titles and neighbours");
  await page.close();
} finally { await browser.close(); }
