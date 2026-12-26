import { useState } from "react";
import { CheckCircle2 } from "../components/icons";
import { readUpdate } from "./mobileBridge";

const SEEN = "loom.page.seen";

/** The page swapped in without an install says so, once: otherwise nothing shows that anything happened. */
function freshPage(): number {
  const update = readUpdate();
  if (!update?.page || update.page === update.current.versionCode) return 0;
  try { return window.localStorage.getItem(SEEN) === String(update.page) ? 0 : update.page; } catch { return 0; }
}

export function PageNotice() {
  const [page, setPage] = useState(freshPage);
  if (!page) return null;
  const dismiss = () => {
    try { window.localStorage.setItem(SEEN, String(page)); } catch { /* told again next time */ }
    setPage(0);
  };
  return (
    <button type="button" className="m-page-notice" onClick={dismiss}>
      <CheckCircle2 size={18} strokeWidth={2} />
      <span>已热更新到构建 {page}，不用安装 · 点按关闭</span>
    </button>
  );
}
