import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
const bundle = buildSync({ entryPoints: [fileURLToPath(new URL("../../src/mobile/drafts.ts", import.meta.url))], bundle: true, write: false, format: "esm", platform: "node" });
const { Drafts, placeToStart, readLastPlace, writeLastPlace } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const storage = (values = {}) => ({ values, getItem: (key) => values[key] ?? null, setItem(key, value) { values[key] = value; }, removeItem(key) { delete values[key]; } });
const upload = async () => "C:/tmp/file";

test("a draft outlives the page, belongs to its own computer, and an emptied one leaves nothing behind", () => {
  const store = storage();
  const drafts = new Drafts("d1", upload, store);
  drafts.write("a", "写到一半"); drafts.write("b", "  \n");
  assert.equal(new Drafts("d1", upload, store).text("a"), "写到一半");
  assert.equal(new Drafts("d1", upload, store).text("b"), "", "blank is not a draft");
  assert.equal(new Drafts("d2", upload, store).text("a"), "");
  drafts.write("a", "");
  assert.deepEqual(store.values, {});
});
test("the longest untouched draft goes first, and broken or refused storage never stops the typing", () => {
  const store = storage();
  const drafts = new Drafts("d", upload, store);
  for (let index = 0; index < 40; index += 1) drafts.write(`t${index}`, "x");
  drafts.write("t0", "still being written"); drafts.write("new", "y");
  assert.equal(drafts.text("t0"), "still being written"); assert.equal(drafts.text("t1"), "");
  for (const saved of ["{", "null", '{"a":1}', '[["a",1],["b","ok"]]']) {
    const read = new Drafts("d", upload, storage({ "loom.mobile.drafts:d": saved }));
    assert.equal(read.text("a"), "");
  }
  const refusing = new Drafts("d", upload, { ...storage(), setItem() { throw new Error("quota"); } });
  refusing.write("a", "kept in memory");
  assert.equal(refusing.text("a"), "kept in memory");
});
test("attachments wait with their conversation, and follow a new one to its id", async () => {
  const drafts = new Drafts("d", upload, storage());
  const queue = drafts.queue("new:chat");
  queue.add([new File(["x"], "x.txt")]);
  assert.equal(drafts.queue("new:chat"), queue); assert.equal(drafts.has("new:chat"), true);
  drafts.settle("new:chat", "thread-1");
  assert.equal(drafts.queue("thread-1"), queue);
  assert.equal(drafts.queue("new:chat").snapshot().length, 0, "the next new conversation starts empty");
  drafts.dispose();
  assert.equal(queue.snapshot().length, 0);
});
test("a new task starts where the last one did, then where the last work was, and otherwise asks", () => {
  const projects = [{ id: "p1", root: "D:/a" }, { id: "p2", root: "D:/b" }];
  const threads = [{ id: "t1" }, { id: "t2", projectId: "gone" }, { id: "t3", projectId: "p2" }];
  assert.deepEqual(placeToStart(projects, threads, { projectId: "p1" }), { workspace: "D:/a", projectId: "p1" });
  assert.deepEqual(placeToStart(projects, threads, {}), {}, "the default folder is a choice too");
  assert.deepEqual(placeToStart(projects, threads, { projectId: "removed" }), { workspace: "D:/b", projectId: "p2" });
  assert.deepEqual(placeToStart(projects, [], null), null);
  assert.deepEqual(placeToStart([projects[0]], [], null), { workspace: "D:/a", projectId: "p1" });
  const store = storage();
  assert.equal(readLastPlace("d", store), null);
  writeLastPlace("d", { projectId: "p2", workspace: "D:/b" }, store);
  assert.equal(readLastPlace("d", store).projectId, "p2");
  writeLastPlace("d", {}, store);
  assert.deepEqual(placeToStart(projects, threads, readLastPlace("d", store)), {});
});
