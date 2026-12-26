import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { RETAIN } from "../motion/tokens";
import { useMotionPresence } from "../motion/useMotionPresence";
import { playEntrance, useSheetDrag } from "./motion";

/** What it showed last, so a surface that is closing keeps its content for its exit. */
export function useLatchedWhile<T>(open: boolean, value: T): T {
  const latched = useRef(value);
  if (open) latched.current = value;
  return latched.current;
}

/**
 * A panel that rises from the bottom. It is laid over the whole app from outside the page that opens it: inside one it
 * would be placed by the page's own picture, which moves (Room.tsx), and scroll away with it.
 */
export function Sheet({ open, label, title, close = "完成", onClose, children }: { open: boolean; label: string; title?: string; close?: string; onClose(): void; children: ReactNode }) {
  const { mounted, phase } = useMotionPresence(open, RETAIN.flow);
  const content = useLatchedWhile(open, children);
  const panel = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (mounted) playEntrance(host.current); }, [mounted]);
  useSheetDrag(panel, host, open && mounted, onClose);
  useLayoutEffect(() => {
    if (!open || !mounted) return;
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, [open, mounted]);
  useLayoutEffect(() => {
    if (!open) return;
    const back = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); onClose(); };
    window.addEventListener("loom:mobile-back", back, true);
    return () => window.removeEventListener("loom:mobile-back", back, true);
  }, [open, onClose]);
  if (!mounted) return null;
  return createPortal(
    <div ref={host} className="m-sheet-host" data-phase={phase} inert={!open}>
      <button type="button" className="m-scrim" data-press="none" aria-label="关闭" onClick={onClose} />
      <section ref={panel} tabIndex={-1} className="m-sheet" role="dialog" aria-modal="true" aria-label={label} onKeyDown={(event) => {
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
