import { Component, useEffect, useReducer, useRef, type ReactNode } from "react";
import { restsIn, whenAtRest } from "./still";

/* The lists follow the computer: a task that begins, ends or hears something changes its place in them. Two things keep that
   from moving what is being read: nothing changes while a list is on the move, and what changes later leaves it where it is. */

/** The newest value, except while a list is being scrolled: then the one that was there when it set off. */
export function useAtRest<T>(value: T): T {
  const shown = useRef(value);
  const [, look] = useReducer((count: number) => count + 1, 0);
  if (!restsIn()) shown.current = value;
  useEffect(() => (shown.current === value ? undefined : whenAtRest(look)));
  return shown.current;
}

/** Where a page begins: before it lies the room it gives (mobile.css). */
export const beginningOf = (page: HTMLElement) => page.querySelector<HTMLElement>(":scope > .m-room")!.offsetTop;

type Seen = { page: HTMLElement; places: Map<string, number> };
const rowsOf = (page: HTMLElement) => page.querySelectorAll<HTMLElement>("[data-thread]");

/** Around a page's rows. When `list` changes on a page that is scrolled away from its beginning, the change is simply there
 *  (nothing folds or glides, mobile-motion.css) and the page is moved by as much as most of the rows on the screen were.
 *  The browser is kept out of it for that frame: it holds on to one row, and went along when that one moved to the front. */
export class SteadyPage extends Component<{ list: unknown; page: () => HTMLElement | undefined; children: ReactNode }> {
  getSnapshotBeforeUpdate(before: Readonly<{ list: unknown }>): Seen | null {
    const page = this.props.page();
    if (before.list === this.props.list || !page || page.scrollTop <= beginningOf(page)) return null;
    const { top, bottom } = page.getBoundingClientRect();
    const places = new Map<string, number>();
    for (const row of rowsOf(page)) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top && box.top < bottom) places.set(row.dataset.thread!, box.top);
    }
    page.dataset.quiet = "";
    page.style.overflowAnchor = "none";
    return { page, places };
  }

  componentDidUpdate(_props: unknown, _state: unknown, seen: Seen | null): void {
    if (!seen) return;
    const { page, places } = seen; // asked for again it would be missing: its ref is only put back after this
    const votes = new Map<number, number>();
    for (const row of rowsOf(page)) {
      const was = places.get(row.dataset.thread!);
      // A row on its way out has a double in its new group, or is gone.
      if (was === undefined || row.closest("[inert]")) continue;
      const shift = Math.round(row.getBoundingClientRect().top - was);
      votes.set(shift, (votes.get(shift) ?? 0) + 1);
    }
    const [shift = 0] = [...votes].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))[0] ?? [];
    if (shift) page.scrollTop += shift;
    delete page.dataset.quiet;
    requestAnimationFrame(() => { page.style.overflowAnchor = ""; });
  }

  render(): ReactNode { return this.props.children; }
}
