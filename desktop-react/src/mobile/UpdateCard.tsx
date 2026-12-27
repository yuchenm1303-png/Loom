import { useEffect, useState } from "react";
import { Download } from "../components/icons";
import { installUpdate } from "./mobileBridge";
import { useUpdate } from "./PhoneSettings";
import { Sheet } from "./Sheet";

/** Put off, it comes back after this long, or the next time the app is started. */
const SNOOZE_MS = 4 * 60 * 60 * 1000;
const snoozed = new Map<number, number>();

/** Another sheet, or a field being typed in: not the moment to put something over it. */
const busy = () => Boolean(document.querySelector("[role=dialog]")) || Boolean(document.activeElement?.matches("input, textarea"));

/**
 * A downloaded update says what it brings and waits to be asked: the system's installer comes up only from its button.
 * Nothing is shown while it downloads, and it waits for a moment when nothing would be covered.
 */
export function UpdateCard() {
  const update = useUpdate();
  const [open, setOpen] = useState(false);
  const latest = update?.phase === "ready" ? update.latest : null;
  const code = latest && latest.versionCode > update!.current.versionCode ? latest.versionCode : 0;
  useEffect(() => {
    if (!code) { setOpen(false); return; }
    if (open) return;
    const attempt = () => {
      if (!document.hidden && !busy() && Date.now() - (snoozed.get(code) ?? -SNOOZE_MS) >= SNOOZE_MS) setOpen(true);
    };
    // A beat after the app comes up, so it does not land on a page still arriving.
    const first = window.setTimeout(attempt, 900);
    const timer = window.setInterval(attempt, 2000);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [code, open]);
  if (!update?.latest) return null;
  const { versionName, size, notes } = update.latest;
  const later = () => { snoozed.set(code, Date.now()); setOpen(false); };
  return (
    <Sheet open={open} label="发现新版本" close="稍后" onClose={later}>
      <div className="m-update-head">
        <span className="m-update-mark" aria-hidden="true"><Download size={24} strokeWidth={1.75} /></span>
        <span><strong>Loom v{versionName}</strong><small>已下载好 · {(size / 1048576).toFixed(1)} MB</small></span>
      </div>
      {notes ? <ul className="m-update-notes">{notes.split("\n").filter(Boolean).map((line, index) => <li key={index}>{line}</li>)}</ul> : null}
      {update.message ? <p className="m-alert" role="alert">{update.message}</p> : null}
      <button type="button" className="m-button is-primary is-block" onClick={installUpdate}>立即安装</button>
      <p className="m-note">安装时由系统确认，对话和配对都会保留。</p>
    </Sheet>
  );
}
