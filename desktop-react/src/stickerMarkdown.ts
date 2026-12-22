import { splitInlineStickerText, type ChatStickerSegment } from "./chatStickers";

/** A line whose meaning is its position: joined to the line before or after, it stops being what it was. */
const BLOCK_START = /^[\t ]*(?:[-*+][\t ]|\d{1,9}[.)][\t ]|#{1,6}[\t ]|>|\||```|~~~|(?:[-*_][\t ]*){3,}$)/;
/** Of those, the ones that also end with their line; a paragraph or a list item simply goes on. */
const WHOLE_LINE = /^[\t ]*(?:#{1,6}[\t ]|\||```|~~~|(?:[-*_][\t ]*){3,}$)/;

/**
 * Writes a reply's stickers into its Markdown. A sticker that sits on its own line flows with the sentence beside it,
 * so its line break becomes a space, but only between plain text: a list item, heading, table row or code fence next
 * to it keeps its own line. (A real report lost half its list: "…第八节。[sticker]\n- **minor" became one paragraph.)
 */
export function stickerMarkdown(segments: ChatStickerSegment[]): string {
  return segments
    .map((segment, index) => {
      if (segment.kind === "text") {
        let text = segment.text;
        if (segments[index - 1]?.kind === "sticker" && /^[\t ]*\n(?!\n)/.test(text)) {
          const next = text.slice(text.indexOf("\n") + 1).split("\n", 1)[0];
          if (!BLOCK_START.test(next)) text = text.replace(/^[\t ]*\n[\t ]*/, " ");
        }
        if (segments[index + 1]?.kind === "sticker" && /\n[\t ]*$/.test(text) && !/\n\n[\t ]*$/.test(text)) {
          const before = text.replace(/\n[\t ]*$/, "");
          const last = before.slice(before.lastIndexOf("\n") + 1);
          text = WHOLE_LINE.test(last) ? `${before}\n\n` : `${before} `;
        }
        return text;
      }
      const alt = segment.asset.alt.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
      return `![${alt}](${segment.asset.url})`;
    })
    .join("");
}

export function stickerAwareMarkdown(content: string): string {
  return stickerMarkdown(splitInlineStickerText(content));
}
