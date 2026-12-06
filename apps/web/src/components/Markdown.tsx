/**
 * Comment markdown rendering: `react-markdown` + `remark-gfm`, with
 * fenced code blocks highlighted through Pierre's shared highlighter (the
 * diff's own, see lib/workerPool.tsx) rather than pulling in a second one.
 */
import ReactMarkdown, { type Options } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { getHighlighterIfLoaded, getSharedHighlighter, type DiffsHighlighter } from '@pierre/diffs';
import { isValidElement, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Info, Lightbulb, MessageSquareWarning, OctagonAlert, TriangleAlert, type LucideIcon } from 'lucide-react';
import { CALLOUT_KINDS, remarkCallouts, type CalloutKind } from '../lib/remarkCallouts.ts';
import { PREFERRED_HIGHLIGHTER } from '../lib/workerPool.tsx';
import { useTheme } from '../state/ThemeContext.tsx';

/** Highlighted HTML, or null for a language the highlighter can't do. */
function toHtml(highlighter: DiffsHighlighter, code: string, lang: string, theme: string): string | null {
  try {
    return highlighter.codeToHtml(code, { lang, theme });
  } catch {
    return null;
  }
}

/**
 * Highlighted during render when the highlighter already has the theme and
 * language, so the block's first paint is its last (a hover card sizes to it
 * and would jump); only a cold start waits a frame or more on the plain one.
 */
function CodeBlock({
  className,
  children,
}: {
  className: string | undefined;
  children?: ReactNode;
}): React.JSX.Element {
  const lang = /language-(\w+)/.exec(className ?? '')?.[1] ?? 'text';
  const code = typeof children === 'string' ? children : String(children ?? '');
  const [late, setLate] = useState<string | null>(null);
  const { chromeMode, diffTheme } = useTheme();
  const theme = chromeMode === 'dark' ? diffTheme.dark : diffTheme.light;

  const loaded = getHighlighterIfLoaded({ theme, lang });
  // undefined: not loaded yet; null: loaded, but this language can't be highlighted.
  const now = useMemo(
    () => (loaded === undefined ? undefined : toHtml(loaded, code, lang, theme)),
    [loaded, code, lang, theme],
  );

  useEffect(() => {
    if (now !== undefined) return;
    let cancelled = false;
    getSharedHighlighter({ themes: [theme], langs: [lang], preferredHighlighter: PREFERRED_HIGHLIGHTER })
      .then((highlighter) => {
        if (!cancelled) setLate(toHtml(highlighter, code, lang, theme));
      })
      .catch(() => {
        if (!cancelled) setLate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [now, code, lang, theme]);

  const html = now ?? late;
  if (html !== null) {
    // eslint-disable-next-line react/no-danger -- highlighter output, not user HTML.
    return <div className="thread-code-block text-xs" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  // The same box as the highlighted block, so swapping one for the other only changes colours.
  return (
    <div className="thread-code-block text-xs">
      <pre className="bg-chrome-bg-sunken">
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * A `#target` link (a footnote and its way back) scrolls there itself: the
 * hash is the app's route, so following it would leave the review. Looked up
 * in its own text, since every comment numbers its footnotes from 1. An id in
 * a document carries a prefix its links don't (see DOCUMENT_HTML).
 */
function scrollToTarget(event: React.MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault();
  const link = event.currentTarget;
  const targets = link.closest('[data-markdown]')?.querySelectorAll('[id]') ?? [];
  const isTarget = (el: Element) => [el.id, el.id.replace(/^user-content-/, '')].some((id) => `#${encodeURI(id)}` === link.hash);
  [...targets].find(isTarget)?.scrollIntoView({ block: 'center' });
}

/**
 * HTML inside a document: parsed, then cut down to what GitHub allows. The text
 * is anyone's, so the sanitizer is what keeps a pull request from running code
 * in the app; it must stay last. It prefixes every id, so one can't pose as an
 * id of the app's, and footnotes leave their own prefix off to not get two.
 */
const DOCUMENT_HTML: Pick<Options, 'rehypePlugins' | 'remarkRehypeOptions'> = {
  rehypePlugins: [
    rehypeRaw,
    [
      rehypeSanitize,
      {
        ...defaultSchema,
        attributes: {
          ...defaultSchema.attributes,
          blockquote: [...(defaultSchema.attributes?.['blockquote'] ?? []), ['dataCallout', ...CALLOUT_KINDS]],
        },
      },
    ],
  ],
  remarkRehypeOptions: { clobberPrefix: '' },
};

const CALLOUTS: Record<CalloutKind, { label: string; Icon: LucideIcon }> = {
  note: { label: 'Note', Icon: Info },
  tip: { label: 'Tip', Icon: Lightbulb },
  important: { label: 'Important', Icon: MessageSquareWarning },
  warning: { label: 'Warning', Icon: TriangleAlert },
  caution: { label: 'Caution', Icon: OctagonAlert },
};

// Body-scale prose (13px) with secondary-scale (12px) inline/fenced code, per
// the shared type scale — this renders both in the narrow reading-order
// panel (as step explanations, sized down to `text-xs` by that caller) and
// in thread bodies, so it needs to look right at both its own default size
// and when a caller overrides it smaller. A whole document (a pull request's
// description, a previewed file) is a `document`: GitHub's type and its HTML.
export function Markdown({
  children,
  className = '',
  document = false,
}: {
  children: string;
  className?: string;
  document?: boolean;
}): React.JSX.Element {
  return (
    <div data-markdown className={`prose-sm max-w-none text-body leading-relaxed text-chrome-fg [&_a]:text-chrome-accent [&_code]:text-xs [&_p]:my-1 ${document ? 'markdown-document' : ''} ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCallouts]}
        {...(document ? DOCUMENT_HTML : {})}
        components={{
          // Every fenced block is a `pre` around one `code`, with or without a language; a `code` outside one is inline.
          // A `pre` written as HTML can hold anything, and is shown as it is.
          pre({ node, children: fenced }) {
            const [only, ...others] = node?.children ?? [];
            const isCode = others.length === 0 && only?.type === 'element' && only.tagName === 'code' && only.children.every((c) => c.type === 'text');
            if (!isCode || !isValidElement<{ className?: string; children?: ReactNode }>(fenced)) {
              return <div className="thread-code-block"><pre>{fenced}</pre></div>;
            }
            return <CodeBlock className={fenced.props.className}>{fenced.props.children}</CodeBlock>;
          },
          a({ node: _node, href, children: linked, ...props }) {
            if (href?.startsWith('#')) return <a {...props} href={href} onClick={scrollToTarget}>{linked}</a>;
            return <a {...props} href={href} target="_blank" rel="noreferrer">{linked}</a>;
          },
          blockquote({ node, children: quoted }) {
            const kind = node?.properties['dataCallout'] as CalloutKind | undefined;
            if (kind === undefined) return <blockquote>{quoted}</blockquote>;
            const { label, Icon } = CALLOUTS[kind];
            return (
              <div className="markdown-callout" data-callout={kind}>
                <p className="markdown-callout-title">
                  <Icon size={16} strokeWidth={2} aria-hidden />
                  {label}
                </p>
                {quoted}
              </div>
            );
          },
          code({ children: codeChildren }) {
            return <code className="rounded bg-chrome-bg-sunken px-1 py-0.5">{codeChildren}</code>;
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
