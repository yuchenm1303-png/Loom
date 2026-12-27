import type { ReactNode } from "react";
import { createIcon } from "../components/icons/base";

/*
 * The tab bar's own five, each drawn twice on the same 24 grid: as a line, and as a solid. The tab you are on shows
 * the solid one (mobile.css), so where you are is told by the glyph's weight as well as by the capsule behind it.
 */
function tabGlyph(name: string, line: ReactNode, solid: ReactNode) {
  return createIcon(name, name, <><g className="tab-line">{line}</g><g className="tab-solid" fill="currentColor">{solid}</g></>);
}

const WAVE = "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2";
const BUBBLE = "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z";
const FOLDER = "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z";

/** 现在: a trace of what is going on. A line has no inside to fill, so the chosen one is drawn heavier. */
export const NowTab = tabGlyph("tab-now", <path d={WAVE} />, <path d={WAVE} fill="none" strokeWidth="2.6" />);

/** 对话: two bubbles. Solid, the back one stops short of the front one, so they stay two. */
export const ChatTab = tabGlyph("tab-chat",
  <><path d={BUBBLE} /><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" /></>,
  <><path d={BUBBLE} /><path d="M17 9h3a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-2h4a3 3 0 0 0 3-3z" /></>);

/** 建造: blocks being put together. */
export const BuildTab = tabGlyph("tab-build",
  <><rect x="14" y="3" width="7" height="7" rx="1" /><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3" /></>,
  <g stroke="none"><rect x="13.4" y="2.4" width="8.2" height="8.2" rx="1.8" /><rect x="2.1" y="6.1" width="7.3" height="7.3" rx="1.6" /><rect x="2.1" y="14.6" width="7.3" height="7.3" rx="1.6" /><rect x="10.6" y="14.6" width="7.3" height="7.3" rx="1.6" /></g>);

/** 项目: a folder. */
export const ProjectsTab = tabGlyph("tab-projects", <path d={FOLDER} />, <path d={FOLDER} />);

/** 更多: three dots in a ring, so that it weighs as much as its neighbours; solid, the dots are holes in the disc. */
export const MoreTab = tabGlyph("tab-more",
  <><circle cx="12" cy="12" r="9.5" /><path d="M7.6 12h.01M12 12h.01M16.4 12h.01" strokeWidth="2.4" /></>,
  <path stroke="none" fillRule="evenodd" d="M12 1.6a10.4 10.4 0 1 1 0 20.8 10.4 10.4 0 0 1 0-20.8zM7.6 10.55a1.45 1.45 0 1 0 0 2.9 1.45 1.45 0 0 0 0-2.9zm4.4 0a1.45 1.45 0 1 0 0 2.9 1.45 1.45 0 0 0 0-2.9zm4.4 0a1.45 1.45 0 1 0 0 2.9 1.45 1.45 0 0 0 0-2.9z" />);
