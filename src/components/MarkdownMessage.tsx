import { externalLinkUrl, handleMarkdownLinkClick } from "../externalLinks.ts";
import { splitMarkdownBlocks } from "../markdownBlocks.ts";
import { remarkLineBreaks } from "../markdownLineBreaks.ts";
import { featureFlagStore } from "../featureFlags";
import { closedHtmlFence } from "../visualReply";
import { VisualReply } from "./VisualReply";
import { createContext, Fragment, lazy, memo, Suspense, useContext, useSyncExternalStore } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const CodeBlock = lazy(() =>
  import("./CodeBlock").then((module) => ({ default: module.CodeBlock })),
);

type MarkdownMessageProps = {
  content: string;
  className?: string;
  assistant?: boolean;
  /** Shows the line breaks of the text, which Markdown joins. */
  lineBreaks?: boolean;
};

const components: Components = {
  a({ href, children, ...props }) {
    return (
      <a
        href={href}
        onClick={(event) => handleMarkdownLinkClick(event, href)}
        rel={externalLinkUrl(href) ? "noreferrer" : undefined}
        {...props}
      >
        {children}
      </a>
    );
  },
  code({ className, children, ...props }) {
    const code = String(children).replace(/\n$/, "");
    const match = /language-([\w-]+)/.exec(className ?? "");
    const language = match?.[1] ?? "";
    const isBlock = Boolean(language) || code.includes("\n");

    if (!isBlock) {
      return (
        <code
          className="rounded bg-code-header px-1 py-0.5 font-mono text-[0.9em] text-content-primary"
          {...props}
        >
          {children}
        </code>
      );
    }

    return (
      <Suspense fallback={<PlainCodeBlock code={code} />}>
        <CodeBlock code={code} language={language} />
      </Suspense>
    );
  },
};

const VisualSource = createContext("");
const visualComponents: Components = {
  ...components,
  pre: function VisualPre({ node, children }) {
    const content = useContext(VisualSource);
    const code = node?.children[0];
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    if (
      code?.type === "element" && code.tagName === "code" &&
      code.children[0]?.type === "text" &&
      start !== undefined && end !== undefined &&
      closedHtmlFence(content.slice(start, end))
    ) {
      return <VisualReply html={code.children[0].value}>{children}</VisualReply>;
    }
    return <pre>{children}</pre>;
  },
};

const remarkPlugins = [remarkGfm];
const lineBreakPlugins = [remarkGfm, remarkLineBreaks];

// A finished block keeps its text while the reply grows, so it renders once.
const MarkdownBlock = memo(function MarkdownBlock({
  content,
  lineBreaks,
  visuals,
}: {
  visuals: boolean;
  content: string;
  lineBreaks: boolean;
}) {
  const markdown = (
    <ReactMarkdown
      components={visuals ? visualComponents : components}
      remarkPlugins={lineBreaks ? lineBreakPlugins : remarkPlugins}
    >
      {content}
    </ReactMarkdown>
  );
  return visuals ? <VisualSource.Provider value={content}>{markdown}</VisualSource.Provider> : markdown;
});

export const MarkdownMessage = memo(function MarkdownMessage({
  assistant = false,
  className = "",
  content,
  lineBreaks = false,
}: MarkdownMessageProps) {
  const visuals = useSyncExternalStore(
    featureFlagStore.subscribe,
    () => assistant && featureFlagStore.getSnapshot().visualReplies,
    () => false,
  );
  return (
    <div className={`markdown-body ${className}`}>
      {splitMarkdownBlocks(content).map((block, index) => (
        <Fragment key={index}>
          {index > 0 ? "\n" : null}
          <MarkdownBlock content={block} lineBreaks={lineBreaks} visuals={visuals} />
        </Fragment>
      ))}
    </div>
  );
});

function PlainCodeBlock({ code }: { code: string }) {
  return (
    <pre className="my-3 overflow-x-auto rounded-md border border-surface-border/30 bg-code-bg p-3 font-mono text-sm leading-6">
      <code className="block bg-transparent">{code}</code>
    </pre>
  );
}
