import { useSyncExternalStore } from "react";

export const DESKTOP_SETTINGS_STORAGE_KEY = "loom.settings.desktop.v2";

/** Who keeps the message box company: one at a time, they share its top edge. */
export type Companion = "pinwheel" | "pet" | "off";
export const DEFAULT_COMPANION: Companion = "pinwheel";
const COMPANION_CHANGED_EVENT = "loom:companion-changed";
let sessionPreference: Companion | undefined;

/** Reads the saved appearance. Before there was a choice the pet had a switch of its own: whoever turned it on keeps it. */
export function companionOf(appearance: { companion?: unknown; petEnabled?: unknown } | null | undefined): Companion {
  const saved = appearance?.companion;
  if (saved === "pinwheel" || saved === "pet" || saved === "off") return saved;
  return appearance?.petEnabled === true ? "pet" : DEFAULT_COMPANION;
}

function readPersistedPreference(): Companion {
  try {
    return companionOf(JSON.parse(window.localStorage.getItem(DESKTOP_SETTINGS_STORAGE_KEY) || "{}")?.appearance);
  } catch {
    return DEFAULT_COMPANION;
  }
}

function snapshot(): Companion {
  return sessionPreference ?? readPersistedPreference();
}

/** Settings owns persistence; this also works when local storage is unavailable. */
export function applyCompanion(companion: Companion): void {
  sessionPreference = companion;
  window.dispatchEvent(new Event(COMPANION_CHANGED_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== DESKTOP_SETTINGS_STORAGE_KEY && event.key !== null) return;
    sessionPreference = readPersistedPreference();
    onChange();
  };
  window.addEventListener(COMPANION_CHANGED_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(COMPANION_CHANGED_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useCompanion(): Companion {
  return useSyncExternalStore(subscribe, snapshot, () => DEFAULT_COMPANION);
}
