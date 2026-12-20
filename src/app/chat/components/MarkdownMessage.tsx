"use client";

import React, { memo, useMemo, useRef } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import tableStyles from "../Table.module.css";
import chatStyles from "../Messages.module.css";
import CopyButton from "./CopyButton";
import ImageFigure from "./ImageFigure";
import rehypeCommandChips from "./commandChips";
import rehypeImageGroups from "./imageGroups";
import { prepareMath } from "./mathText";
import { InlineImage } from "./ReplyImages";

const LANGUAGE_CLASS = /language-([a-z0-9+\-]+)/i;

/** Reads the language from a "language-xxx" class on the <code> child, or else on the <pre>. */
function getCodeLanguage(children: React.ReactNode, preClassName?: string): string {
  let lang = "";
  React.Children.forEach(children, (child) => {
    if (lang || !React.isValidElement<{ className?: string }>(child)) return;
    lang = child.props.className?.match(LANGUAGE_CLASS)?.[1] ?? "";
  });
  lang ||= preClassName?.match(LANGUAGE_CLASS)?.[1] ?? "";
  return lang.toLowerCase() || "text";
}

// Block code gets a top bar with the language and a copy action.
function PreWithCopy({ node, ...props }: React.ComponentProps<"pre"> & ExtraProps) {
  const preRef = useRef<HTMLPreElement | null>(null);

  return (
    <div className={chatStyles.codeBlockWrapper}>
      <div className={chatStyles.codeHeader}>
        <div className={chatStyles.codeHeaderLeft}>
          <span className={chatStyles.codeLanguage}>{getCodeLanguage(props.children, props.className)}</span>
        </div>
        <div className={chatStyles.codeHeaderRight}>
          <span className={chatStyles.copyLabel}>copy code</span>
          <CopyButton
            className={chatStyles.copyCodeBtn}
            label="Copy code"
            getText={() => preRef.current?.querySelector("code")?.textContent ?? ""}
          />
        </div>
      </div>
      <pre ref={preRef} {...props} />
    </div>
  );
}

// Defined once at module level: inline definitions would give React new
// component types on every render and remount every code block per token.
const COMPONENTS: Components = {
  a: ({ node, ...props }) => <a {...props} target="_blank" rel="nofollow noopener noreferrer" />,
  table: ({ node, ...props }) => (
    <div className={tableStyles.mdTableWrapper}>
      <table {...props} />
    </div>
  ),
  pre: PreWithCopy,
  // Images: those that stand alone are grouped into figures (see imageGroups.ts), the others show in their line
  img: InlineImage,
  figure: ImageFigure,
};

// Only $$…$$ is math: prepareMath() decides what a single $ means
const REMARK_PLUGINS: Options["remarkPlugins"] = [[remarkMath, { singleDollarTextMath: false }], remarkGfm, remarkBreaks];
const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [[rehypeKatex, { throwOnError: false }], rehypeHighlight, rehypeImageGroups];

/**
 * URLs as react-markdown keeps them, and also an image's source with the
 * scheme a model may put before a file name, such as sandbox:/mnt/data/a.png.
 * It names a file of the sandbox, never anything the browser fetches.
 */
const urlTransform: UrlTransform = (url, key, node) =>
  node.tagName === "img" && key === "src" && /^\s*(?:sandbox|file|attachment):/i.test(url) ? url : defaultUrlTransform(url);

/** The text of a message. The slash commands `commands` in it, in a message of the user, show as chips. */
function MarkdownMessage({ content, commands }: { content: string; commands?: string[] }) {
  const normalized = useMemo(() => prepareMath(content), [content]);
  const rehypePlugins = useMemo<Options["rehypePlugins"]>(
    () => (commands?.length ? [...REHYPE_PLUGINS, [rehypeCommandChips, { commands, className: chatStyles.commandTag }]] : REHYPE_PLUGINS),
    [commands]
  );

  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={rehypePlugins} components={COMPONENTS} urlTransform={urlTransform}>
      {normalized}
    </ReactMarkdown>
  );
}

// Memoized so that earlier messages are not re-parsed while a reply streams in.
export default memo(MarkdownMessage);
