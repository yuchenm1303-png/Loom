import assert from "node:assert/strict";
import { test } from "node:test";
import { MOBILE_OPERATIONS, MOBILE_RPC_METHODS, forPhone, mobileInvokeAllowed } from "../../dist-electron/mobileAccess.js";

test("a phone reaches the conversation features", () => {
  for (const method of ["thread/read", "turn/start", "turn/steer", "turn/interrupt", "approval/respond", "thread/set_permission_mode"]) {
    assert.equal(mobileInvokeAllowed("call", [method, {}]), true, method);
  }
  assert.equal(mobileInvokeAllowed("listModels", []), true);
  assert.equal(mobileInvokeAllowed("switchCurrentModel", ["model"]), true);
});

test("a phone reaches project settings and the complete build control path", () => {
  for (const method of ["project/list", "project/create", "project/rename", "project/set_instructions", "thread/compact",
    "projectRun/overview", "projectRun/prepareWorkspace", "projectRun/commitWorkspace", "projectRun/pause",
    "projectRun/resume", "projectRun/cancel", "projectRun/recover", "projectRun/steer", "projectRun/approval",
    "projectWeave/start", "projectWeave/dismiss", "projectWeave/goal", "projectProgram/attach", "projectAgent/peek", "projectAgent/history"]) {
    assert.equal(mobileInvokeAllowed("call", [method, {}]), true, method);
  }
});

test("keys, clipboard and account features stay on the computer", () => {
  for (const operation of [
    "setModelProviderKey", "addModel", "updateModel", "deleteModel", "discoverModels",
    "readClipboardText", "writeClipboardText", "exportComputerLogs", "exportBrowserLogs",
    "openExternal", "revealPath", "pickDirectory", "setupBrowserExtension", "bootstrapUpdateEnsure",
  ]) {
    assert.equal(mobileInvokeAllowed(operation, []), false, operation);
  }
});

test("call is filtered by method, not waved through", () => {
  for (const method of ["settings/set", "mcp/manage", "plugin/manage", "terminal/session/write", "project/remove", "", undefined]) {
    assert.equal(mobileInvokeAllowed("call", [method, {}]), false, String(method));
  }
  assert.equal(mobileInvokeAllowed("call", []), false);
});

test("the lists hold no wildcard or empty entry", () => {
  for (const entry of [...MOBILE_OPERATIONS, ...MOBILE_RPC_METHODS]) assert.match(entry, /^[a-zA-Z_/]+$/);
});

test("a phone reads a project's files, never writes them, and never its keys", () => {
  const files = (action, path) => mobileInvokeAllowed("call", ["project/files", { projectId: "p", action, path }]);
  assert.equal(files("list", ""), true);
  assert.equal(files("read", "src/app.ts"), true);
  assert.equal(files("read", "docs/environment.md"), true);
  for (const action of ["write", "delete", "mkdir", "rename", undefined]) assert.equal(files(action, "a.ts"), false, String(action));
  for (const path of [".env", "a/.ENV.local", ".env.", ".env::$DATA", "keys\\server.pem", "id_ed25519", "release.keystore", "credentials.json"]) assert.equal(files("read", path), false, path);
});

test("a phone turns extensions on and off but installs nothing and is told no command lines", () => {
  const may = (method, params) => mobileInvokeAllowed("call", [method, params]);
  assert.equal(may("plugin/manage", { name: "p", action: "disable" }), true);
  assert.equal(may("mcp/manage", { name: "s", action: "toggle" }), true);
  for (const action of ["install", "remove", "configure"]) assert.equal(may("plugin/manage", { name: "p", action }), false, action);
  for (const action of ["save", "delete"]) assert.equal(may("mcp/manage", { name: "s", action }), false, action);
  assert.equal(may("plugin/manage", { name: "p", action: "enable", credentials: { KEY: "x" } }), false);
  const seen = forPhone("mcp/list", { servers: [{ name: "s", enabled: true, args: ["--key=1"], url: "https://x", env_from: {} }], config_path: "C:/x" });
  assert.deepEqual(seen, { servers: [{ name: "s", enabled: true }] });
  assert.deepEqual(forPhone("mcp/manage", { servers: [] }), {});
  assert.deepEqual(forPhone("thread/list", { threads: [1] }), { threads: [1] });
});
