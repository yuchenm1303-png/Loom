import { useEffect, useState, type ComponentType } from "react";

/**
 * A component whose code loads after the first paint. Not React.lazy: a lazy component suspends on its first render
 * even with its chunk in hand, and React then holds a new boundary's content back ~300 ms after its fallback. Once
 * loaded (preload it when the app is idle) this renders in the same pass as any other component.
 */
export function lazyReady<P extends object>(load: () => Promise<ComponentType<P>>) {
  let Loaded: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  const preload = () => pending ??= load().then(
    (component) => { Loaded = component; },
    (cause) => { pending = null; throw cause; },
  );
  function LazyReady(props: P) {
    const [, setArrivals] = useState(0);
    useEffect(() => {
      if (!Loaded) void preload().then(() => setArrivals((count) => count + 1), (cause) => console.error(cause));
    }, []);
    return Loaded ? <Loaded {...props} /> : null;
  }
  return Object.assign(LazyReady, { preload });
}

/** Run `work` when the main thread is next free. Returns the cancel. */
export function whenIdle(work: () => void): () => void {
  if (typeof window.requestIdleCallback !== "function") {
    const timer = window.setTimeout(work, 200);
    return () => window.clearTimeout(timer);
  }
  const handle = window.requestIdleCallback(work, { timeout: 2000 });
  return () => window.cancelIdleCallback(handle);
}
