import { DESKTOP_SETTINGS_STORAGE_KEY } from "../petPreferences";
import { applyThemePreference } from "../theme";
import { setLightBars } from "./mobileBridge";

/** Kept where the renderer's own theme code reads it at start, beside whatever else is stored there. */
export function chooseTheme(theme: "light" | "dark"): void {
  let stored: { appearance?: Record<string, unknown> } & Record<string, unknown> = {};
  try { stored = JSON.parse(window.localStorage.getItem(DESKTOP_SETTINGS_STORAGE_KEY) || "{}"); } catch { /* start over */ }
  window.localStorage.setItem(DESKTOP_SETTINGS_STORAGE_KEY, JSON.stringify({ ...stored, appearance: { ...stored.appearance, theme } }));
  setLightBars(applyThemePreference(theme, { animate: false, syncNative: false }) === "light");
}
