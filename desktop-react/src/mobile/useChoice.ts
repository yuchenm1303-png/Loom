import { useCallback, useRef, useState } from "react";

/**
 * One choice out of several, kept on the computer. It shows the moment it is made; the computer's answer confirms it or
 * puts the old one back with a reason. Choices made one after another are sent one after another and the last one
 * stands, so an early answer can never undo a later choice.
 */
export function useChoice(actual: string, commit: (next: string) => Promise<unknown>, fail: (cause: unknown) => void) {
  const [wanted, setWanted] = useState<string | null>(null);
  const version = useRef(0);
  const last = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef({ commit, fail });
  latest.current = { commit, fail };
  const shown = wanted ?? actual;
  const choose = useCallback((next: string) => {
    const mine = ++version.current;
    setWanted(next);
    last.current = last.current.then(async () => {
      if (mine !== version.current) return;  // changed again before it was sent
      try { await latest.current.commit(next); }
      catch (cause) { if (mine === version.current) latest.current.fail(cause); }
      finally { if (mine === version.current) setWanted(null); }
    });
  }, []);
  /** Resolves when the computer has everything chosen so far. What is sent next then runs under what is shown. */
  const settled = useCallback(() => last.current, []);
  return { value: shown, pending: wanted !== null, choose, settled };
}
