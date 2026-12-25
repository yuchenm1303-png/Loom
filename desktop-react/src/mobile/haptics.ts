/** What a finger feels. The phone's own setting decides whether it feels anything at all (MainActivity.kt). */
export type Haptic = "tick" | "confirm" | "reject";

export function haptic(kind: Haptic): void {
  try { window.LoomShell?.haptic?.(kind); } catch { /* A page newer than its app has no motor to ask. */ }
}

/** Moving a selection ticks; what is sent, allowed or refused is confirmed. Opening and closing things stays silent. */
const SELECTS = '.m-nav button:not([aria-current]), .m-branch-ports button, [role="radio"]:not([aria-checked="true"]), [role="switch"]';
const COMMITS = ".m-round, .m-new button, .m-button.is-primary, .m-button.is-danger, .m-approval-item .m-button, .approval-card button";

export function hapticFor(control: Element): Haptic | null {
  if ((control as HTMLButtonElement).disabled || control.getAttribute("aria-disabled") === "true") return null;
  return control.matches(SELECTS) ? "tick" : control.matches(COMMITS) ? "confirm" : null;
}

export function installHaptics(root: Document = document): () => void {
  // Capturing: the attribute that says a tab is the chosen one is still the old one here.
  const onClick = (event: Event) => {
    const control = (event.target as Element | null)?.closest?.('button, [role="radio"]');
    const kind = control ? hapticFor(control) : null;
    if (kind) haptic(kind);
  };
  root.addEventListener("click", onClick, true);
  return () => root.removeEventListener("click", onClick, true);
}
