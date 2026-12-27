import { useEffect, useState } from "react";
import { CheckCircle2 } from "../components/icons";
import { RETAIN } from "../motion/tokens";
import { useMotionPresence } from "../motion/useMotionPresence";
import { readUpdate } from "./mobileBridge";

const SEEN = "loom.page.seen";
/** Long enough to read one line; it lies over the title and the way back. */
const SHOWN_MS = 5000;

/** The page swapped in without an install says so, once: otherwise nothing shows that anything happened. */
function freshPage(): number {
  const update = readUpdate();
  if (!update?.page || update.page === update.current.versionCode) return 0;
  try { return window.localStorage.getItem(SEEN) === String(update.page) ? 0 : update.page; } catch { return 0; }
}

export function PageNotice() {
  const [page] = useState(freshPage);
  const [open, setOpen] = useState(page > 0);
  const { mounted, phase } = useMotionPresence(open, RETAIN.fast);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setOpen(false), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [open]);
  useEffect(() => {
    if (open || !page) return;
    try { window.localStorage.setItem(SEEN, String(page)); } catch { /* told again next time */ }
  }, [open, page]);
  if (!mounted) return null;
  return (
    <button type="button" className="m-page-notice" data-phase={phase} onClick={() => setOpen(false)}>
      <CheckCircle2 size={18} strokeWidth={2} />
      <span>界面已更新到 {page}，不用安装</span>
    </button>
  );
}
