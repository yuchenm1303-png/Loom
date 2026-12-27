import { useCallback, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DUR, DUR_OUT, RETAIN } from "../motion/tokens";
import { useMotionPresence } from "../motion/useMotionPresence";
import { playEntrance, useSheetDrag } from "./motion";

/** The open sheets, the one on top last. Back is for that one: a sheet may open another over itself. */
const stack: symbol[] = [];
const drop = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };

/** What it showed last, so a surface that is closing keeps its content for its exit. */
export function useLatchedWhile<T>(open: boolean, value: T): T {
  const latched = useRef(value);
  if (open) latched.current = value;
  return latched.current;
}

/**
 * A panel that rises from the bottom. It is laid over the whole app from outside the page that opens it: inside one it
 * would be placed by the page's own picture, which moves (Room.tsx), and scroll away with it.
 *
 * [tall]: what it shows arrives from the computer. It takes its full height at once instead of jumping when that comes.
 */
export function Sheet({ open, label, title, close = "完成", tall, onClose, children }: { open: boolean; label: string; title?: string; close?: string; tall?: boolean; onClose(): void; children: ReactNode }) {
  const { mounted, phase } = useMotionPresence(open, RETAIN.flow);
  const content = useLatchedWhile(open, children);
  const panel = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (mounted) playEntrance(host.current); }, [mounted]);
  // The page redraws while a task runs, and callers pass a new function each time. A drag in progress and the place in
  // the stack must not start over for that.
  const latest = useRef(onClose);
  latest.current = onClose;
  const dismiss = useCallback(() => latest.current(), []);
  useSheetDrag(panel, host, open && mounted, dismiss);
  useLayoutEffect(() => {
    if (!open || !mounted) return;
    const previous = document.activeElement as HTMLElement | null;
    const sheet = panel.current;
    sheet?.focus({ preventScroll: true });
    return () => {
      // What is leaving holds no focus, and so no keyboard.
      const held = document.activeElement;
      if (held instanceof HTMLElement && sheet?.contains(held)) held.blur();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, mounted]);
  useLayoutEffect(() => {
    if (!open) return;
    const own = Symbol();
    stack.push(own);
    if (stack.length === 1) window.LoomShell?.setShade?.(true, DUR.base);
    const back = (event: Event) => {
      if (stack[stack.length - 1] !== own) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    };
    window.addEventListener("loom:mobile-back", back, true);
    return () => {
      window.removeEventListener("loom:mobile-back", back, true);
      stack.splice(stack.indexOf(own), 1);
      if (!stack.length) window.LoomShell?.setShade?.(false, DUR_OUT.flow);
    };
  }, [open, dismiss]);
  if (!mounted) return null;
  return createPortal(
    // A sheet on its way out is not made `inert`, nor closed to the finger as a whole: both are inherited, and either had
    // the browser style everything in it again, so the fall began late. Its taps are dropped here, and the scrim alone
    // lets them through (mobile.css).
    <div ref={host} className="m-sheet-host" data-phase={phase} data-open={open || undefined} aria-hidden={open ? undefined : true} onClickCapture={open ? undefined : drop}>
      <button type="button" className="m-scrim" data-press="none" aria-label="关闭" onClick={onClose} />
      <section ref={panel} tabIndex={-1} className={tall ? "m-sheet is-tall" : "m-sheet"} role="dialog" aria-modal="true" aria-label={label} onKeyDown={(event) => {
        // A sheet opened from this one is its child to React, though not on screen: its keys are its own.
        event.stopPropagation();
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
        if (event.key === "Tab") {
          const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary') ?? []).filter((node) => node.getClientRects().length);
          const first = nodes[0], last = nodes[nodes.length - 1];
          if (!first) { event.preventDefault(); return; }
          if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }}>
        <header className="m-sheet-head">
          <span className="m-grip" aria-hidden="true" />
          <h2>{title ?? label}</h2>
          <button type="button" className="m-sheet-close" onClick={onClose} aria-label={`关闭${label}`}>{close}</button>
        </header>
        {content}
      </section>
    </div>,
    document.body,
  );
}
