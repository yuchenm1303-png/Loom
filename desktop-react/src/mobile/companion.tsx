import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { PinwheelCompanion } from "../components/pinwheel/PinwheelCompanion";

/* The pinwheel companion on the phone: on the new-task pill of the lists, on the message box of a conversation, on the
   branch rail of a build. She stays there while the page moves behind her. There is no room beside the text here, so what
   she stands over ends above her (mobile.css): whatever she hides can be scrolled clear of her. */

const KEY = "loom.mobile.companion";
const listeners = new Set<() => void>();
let shown: boolean | undefined;
function read(): boolean {
  if (shown === undefined) { try { shown = window.localStorage.getItem(KEY) !== "off"; } catch { shown = true; } }
  return shown;
}
export function showCompanion(on: boolean): void {
  shown = on;
  try { window.localStorage.setItem(KEY, on ? "on" : "off"); } catch {}
  listeners.forEach((listener) => listener());
}
export function useCompanionShown(): boolean {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, read);
}

/** `holds`: she is one figure, and only one place at a time has her. */
export function PhoneCompanion({ holds = true, away = false }: { holds?: boolean; away?: boolean }) {
  return useCompanionShown() ? <PinwheelCompanion place="phone" holds={holds} away={away} /> : null;
}

/** On the branch rail, unless a card that waits for an answer lies on it. */
export function DockCompanion({ dock, ...place }: { dock: HTMLElement | null } & Parameters<typeof PhoneCompanion>[0]) {
  const [taken, setTaken] = useState(false);
  useLayoutEffect(() => {
    if (!dock) return;
    const look = () => setTaken(Boolean(dock.querySelector(":scope > :is(.is-wait, .m-alert)")));
    const cards = new MutationObserver(look);
    cards.observe(dock, { childList: true });
    look();
    return () => cards.disconnect();
  }, [dock]);
  return <PhoneCompanion {...place} away={place.away || taken} />;
}
