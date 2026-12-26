// Formula typesetting (KaTeX) and code highlighting (highlight.js) are the two largest things a message can need,
// so they load after the first paint. A message drawn before they arrive shows its source text and redraws once.
import { useEffect, useState } from "react";
import type { Options } from "react-markdown";

type RehypePlugins = NonNullable<Options["rehypePlugins"]>;

const NONE: RehypePlugins = [];
let loaded: RehypePlugins | null = null;
let pending: Promise<void> | null = null;

export function loadMarkdownPlugins(): Promise<void> {
  return pending ??= Promise.all([import("rehype-katex"), import("./markdownHighlight")]).then(
    ([katex, highlight]) => { loaded = [katex.default, highlight.rehypeHighlightOnce]; },
    (cause) => { pending = null; throw cause; },
  );
}

export function useMarkdownPlugins(): RehypePlugins {
  const [, setArrived] = useState(false);
  useEffect(() => {
    if (!loaded) void loadMarkdownPlugins().then(() => setArrived(true), (cause) => console.error(cause));
  }, []);
  return loaded ?? NONE;
}
