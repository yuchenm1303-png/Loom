#!/usr/bin/env node
// Builds the phone app and publishes it as the GitHub release the phones update from.
//
//   node scripts/publish-android.mjs --check      is there anything new for a phone since the last release?
//   node scripts/publish-android.mjs              build and publish the commit that is checked out
//   node scripts/publish-android.mjs --dry-run    build and write the release files, publish nothing
//
// --notes "text" says what changed; without it, the commit titles since the last release do.
//
// A phone installs an update only when it is signed with the key of the app it already has:
// LOOM_ANDROID_KEYSTORE names that keystore, by default this machine's ~/.android/debug.keystore.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** What a phone's app is made of; a change elsewhere is nothing new for it. */
const PHONE = [
  "android", "desktop-react/src", "desktop-react/public", "desktop-react/mobile.html",
  "desktop-react/vite.mobile.config.ts", "desktop-react/package.json", "desktop-react/package-lock.json",
];
const MIN_SDK = 29;

const windows = process.platform === "win32";
const capture = (command, args) => execFileSync(command, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: "inherit", ...options });

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] ?? "" : ""; };

/** The newest phone release, with the commit it was built from; null before the first one. */
function lastRelease() {
  const releases = JSON.parse(capture("gh", ["release", "list", "--limit", "100", "--json", "tagName,isDraft"]));
  const newest = releases
    .filter((release) => !release.isDraft && /^android-v\d+$/.test(release.tagName))
    .map((release) => ({ tag: release.tagName, code: Number(release.tagName.slice("android-v".length)) }))
    .sort((a, b) => b.code - a.code)[0];
  if (!newest) return null;
  const manifest = JSON.parse(capture("gh", ["release", "download", newest.tag, "--pattern", "android-update.json", "--output", "-"]));
  return { ...newest, sourceSha: String(manifest.sourceSha || "") };
}

function known(sha) {
  if (!sha) return false;
  try { capture("git", ["cat-file", "-e", `${sha}^{commit}`]); return true; } catch { return false; }
}

const sha = capture("git", ["rev-parse", "HEAD"]);
// From the commit, so that the same commit is the same version wherever it is built, and a later one is higher.
const versionCode = Math.floor((Number(capture("git", ["show", "-s", "--format=%ct", sha])) - 1_600_000_000) / 60);
const last = flag("--dry-run") ? null : lastRelease();
const changed = !last || (versionCode > last.code && (!known(last.sourceSha) || capture("git", ["diff", "--name-only", last.sourceSha, sha, "--", ...PHONE]) !== ""));

if (flag("--check")) {
  console.log(changed ? "The phone app has changed." : "Nothing new for a phone.");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `publish=${changed}\n`);
  process.exit(0);
}
if (!changed) {
  console.log(`Nothing new for a phone since ${last.tag}.`);
  process.exit(0);
}
if (!flag("--dry-run") && !flag("--allow-dirty") && capture("git", ["status", "--porcelain", "--", ...PHONE]) !== "") {
  console.error("There are uncommitted changes in what the phone app is built from. Commit them, or pass --allow-dirty.");
  process.exit(1);
}
const keystore = process.env.LOOM_ANDROID_KEYSTORE || path.join(os.homedir(), ".android", "debug.keystore");
if (!existsSync(keystore)) {
  console.error(`No signing keystore at ${keystore}.`);
  process.exit(1);
}

// The shell as git names its folder: phones already running this one take just the page.
const shell = capture("git", ["rev-parse", `${sha}:android`]);
run(windows ? "npm.cmd" : "npm", ["run", "build:mobile"], { cwd: path.join(root, "desktop-react"), shell: windows });
run(windows ? ".\\gradlew.bat" : "bash", [...(windows ? [] : ["gradlew"]), "--no-daemon", "--console=plain", ":app:assembleRelease"], {
  cwd: path.join(root, "android"),
  shell: windows,
  env: { ...process.env, LOOM_ANDROID_VERSION_CODE: String(versionCode), LOOM_ANDROID_SOURCE_SHA: sha, LOOM_ANDROID_SHELL: shell, LOOM_ANDROID_KEYSTORE: keystore },
});

const output = path.join(root, "android", "app", "build", "outputs", "apk", "release");
const built = JSON.parse(readFileSync(path.join(output, "output-metadata.json"), "utf8")).elements[0];
if (built.versionCode !== versionCode) throw new Error(`Gradle built version ${built.versionCode}, not ${versionCode}.`);

const name = `Loom-Android-${built.versionName}-${versionCode}.apk`;
const staging = path.join(root, "dist-apk", `android-v${versionCode}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
const apk = path.join(staging, name);
copyFileSync(path.join(output, built.outputFile), apk);

const bundle = path.join(staging, `Loom-web-${versionCode}.zip`);
const web = JSON.parse(execFileSync("java", ["scripts/WebBundle.java", "desktop-react/dist-mobile", path.relative(root, bundle).replaceAll("\\", "/"), String(versionCode), shell],
  { cwd: root, encoding: "utf8", env: { ...process.env, LOOM_ANDROID_KEYSTORE: keystore } }));

const since = last && known(last.sourceSha) ? [`${last.sourceSha}..${sha}`] : ["-1", sha];
// The phone shows these to the person, so they are written for them: an "Update-Note: …" line at the end of a commit.
const notes = option("--notes") || [...new Set(capture("git", ["log", "--format=%(trailers:key=Update-Note,valueonly)", ...since, "--", ...PHONE])
  .split("\n").map((line) => line.trim()).filter(Boolean))].slice(0, 8).join("\n") || "问题修复和体验改进";
const manifest = path.join(staging, "android-update.json");
writeFileSync(manifest, JSON.stringify({
  versionCode,
  versionName: built.versionName,
  sha256: createHash("sha256").update(readFileSync(apk)).digest("hex"),
  size: statSync(apk).size,
  apk: name,
  minSdk: MIN_SDK,
  notes,
  sourceSha: sha,
  web,
}, null, 2));
console.log(`Built ${apk}`);

if (flag("--dry-run")) {
  console.log("Dry run: nothing was published.");
} else {
  // Never "latest": the desktop app updates itself from that one.
  run("gh", ["release", "create", `android-v${versionCode}`, apk, bundle, manifest, "--target", sha, "--prerelease", "--latest=false",
    "--title", `Loom for Android ${built.versionName} (${versionCode})`, "--notes", notes || "Loom for Android"]);
}
