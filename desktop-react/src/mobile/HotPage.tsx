import { useEffect, useState } from "react";
import { applyPage, onUpdate, pageReady, readUpdate } from "./mobileBridge";

/** A conversation, a sheet or a field being typed in: not the moment to redraw everything. */
const busy = () => Boolean(document.querySelector(".m-screen, [role=dialog]")) || Boolean(document.activeElement?.matches("input, textarea"));

/** Says this page is up, and switches to a newer one as soon as nothing would be interrupted. */
export function HotPage() {
  const [waiting, setWaiting] = useState(() => Boolean(readUpdate()?.pageReady));
  useEffect(() => {
    pageReady();
    return onUpdate((update) => setWaiting(Boolean(update.pageReady)));
  }, []);
  useEffect(() => {
    if (!waiting) return;
    const attempt = () => { if (!document.hidden && !busy()) applyPage(); };
    attempt();
    const timer = window.setInterval(attempt, 2000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  return null;
}
