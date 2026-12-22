import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const compile = (name) => ts.transpileModule(readFileSync(new URL(`../../src/${name}.ts`, import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const stickers = compile("chatStickers").replaceAll("import.meta.env.BASE_URL", '"./"');
const markdown = compile("stickerMarkdown").replace(/^import .*$/m, "");
const { stickerAwareMarkdown } = await import(`data:text/javascript;base64,${Buffer.from(`${stickers}\n${markdown}`).toString("base64")}`);
const S = "[[AI_LEDGER_INLINE_STICKER:pout_no]]";
const write = (text) => stickerAwareMarkdown(text).replace(/!\[[^\]]*\]\([^)]*\)/g, "@");

test("a list item after a sticker stays a list item", () => {
  // The real report: this line became the tail of the paragraph above it.
  assert.equal(write(`- 理由落在第八节。${S}\n- **minor｜27 条**：先定位`), "- 理由落在第八节。@\n- **minor｜27 条**：先定位");
});

test("every block that starts its own line keeps it", () => {
  for (const next of ["1. 一", "## 标题", "> 引用", "| a | b |", "```js", "~~~", "---", "  - 内层", "+ 项"])
    assert.equal(write(`好。${S}\n${next}`), `好。@\n${next}`);
});

test("plain text around a sticker line still flows", () => {
  assert.equal(write(`第一句。\n${S}\n第二句。`), "第一句。 @ 第二句。");
  assert.equal(write(`- 一项\n${S}`), "- 一项 @");
  assert.equal(write(`-5 度也是文字？\n${S}\n-5 度`), "-5 度也是文字？ @ -5 度");
  assert.equal(write(`段落。\n\n${S}\n\n下一段。`), "段落。\n\n@\n\n下一段。");
});

test("a sticker never joins a line that ends with itself", () => {
  assert.equal(write(`\`\`\`js\nx\n\`\`\`\n${S}`), "```js\nx\n```\n\n@");
  assert.equal(write(`| a |\n| - |\n| 1 |\n${S}`), "| a |\n| - |\n| 1 |\n\n@");
  assert.equal(write(`## 标题\n${S}`), "## 标题\n\n@");
});
