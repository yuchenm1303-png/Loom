// A sleeping computer cannot be reached from the phone. This keeps the system (not the screen) awake while the
// person has asked for it. Held by the Host process, which is what the phone talks to and what outlives the window.
import { app, powerSaveBlocker } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { handleHostChannel, isHostProcess } from "./hostProcess.js";

const file = () => path.join(app.getPath("userData"), "keep-awake.json");
let blocker: number | null = null;

function wanted(): boolean {
  try { return JSON.parse(readFileSync(file(), "utf8")).on === true; } catch { return false; }
}

function apply(on: boolean): void {
  if (on && blocker === null) blocker = powerSaveBlocker.start("prevent-app-suspension");
  else if (!on && blocker !== null) {
    powerSaveBlocker.stop(blocker);
    blocker = null;
  }
}

handleHostChannel("loom:keep-awake", () => wanted());
handleHostChannel("loom:keep-awake-set", (_event, on: boolean) => {
  writeFileSync(file(), JSON.stringify({ on: on === true }));
  apply(on === true);
  return on === true;
});

if (isHostProcess) void app.whenReady().then(() => apply(wanted()));
