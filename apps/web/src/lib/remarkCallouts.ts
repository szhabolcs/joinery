/**
 * GitHub's callouts: a top-level quote whose first line is only `[!NOTE]` (or
 * one of the other four). Drops that line and tags the quote with its kind,
 * which `Markdown` draws. Like on GitHub, a marker with more text on its line,
 * or with nothing under it, leaves an ordinary quote.
 */
export const CALLOUT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

/** The few mdast fields used here. */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, string> };
}

const MARKER = new RegExp(`^\\[!(${CALLOUT_KINDS.join('|')})\\][ \\t]*(?:\\n|$)`, 'i');

export function remarkCallouts(): (tree: MdNode) => void {
  return (tree) => {
    for (const quote of tree.children ?? []) {
      if (quote.type !== 'blockquote') continue;
      const [first, ...blocks] = quote.children ?? [];
      if (first?.type !== 'paragraph') continue;
      const [text, ...inline] = first.children ?? [];
      const match = text?.type === 'text' ? MARKER.exec(text.value ?? '') : null;
      if (!match) continue;

      const rest = (text?.value ?? '').slice(match[0].length);
      const endsLine = match[0].endsWith('\n');
      // The marker's line can also end in a hard break, which is a node of its own.
      if (!endsLine && inline.length > 0 && inline[0]?.type !== 'break') continue;
      const line = endsLine ? [{ type: 'text', value: rest }, ...inline] : inline.slice(1);
      if (line.length === 0 && blocks.length === 0) continue;

      quote.children = line.length > 0 ? [{ ...first, children: line }, ...blocks] : blocks;
      quote.data = { ...quote.data, hProperties: { dataCallout: match[1]!.toLowerCase() } };
    }
  };
}
