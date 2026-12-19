import { DomWalker, pangu } from "pangu/browser";
import Vditor from "vditor";
import { readImageSizeComment, rewriteEditorImages } from "./editorImages";
import { renderHyperSpaceEmbeds, type HyperSpaceEmbedContext } from "./hyperspaceEmbeds";
import { annotateHeadingElements, headingLabelFromElement, matchesHeadingAnchor } from "./markdownNavigation";
import { stripNoteComments } from "./noteComments";

/** Shared with the editor, so a note reads the way it was written. */
export const MARKDOWN_OPTIONS = { mark: true, sup: true, sub: true, sanitize: true, toc: false };

// Space the copy in one go before it is shown, rather than in idle callbacks
// that could land after the next render has replaced it.
pangu.taskScheduler.config.enabled = false;

export interface ReadingViewOptions {
  cdn: string;
  dark: boolean;
  projectPath: string | null;
  notePath: string;
  embeds: HyperSpaceEmbedContext;
  /** False once a newer render has started or reading mode was left. */
  isCurrent: () => boolean;
}

/** The HTML renderer keeps `<!--hs WxH-->` as a real comment. Restate it the way
    the editor does, so syncEditorImageSizes finds it. */
function exposeImageSizes(content: HTMLElement) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_COMMENT);
  const comments: Comment[] = [];
  while (walker.nextNode()) comments.push(walker.currentNode as Comment);
  for (const comment of comments) {
    const source = `<!--${comment.data}-->`;
    if (!readImageSizeComment(source)) continue;
    const marker = document.createElement("span");
    marker.dataset.type = "html-inline";
    marker.className = "no-pangu-spacing";
    marker.textContent = source;
    comment.replaceWith(marker);
  }
}

/** Marks whose full-width form carries its own gap, so the half-width one needs a space. */
const GAP_AFTER = /[，。；：！？]/;
/** Nothing goes between a mark and what closes or continues it. */
const TIGHT_BEFORE = /[\s，。、；：！？）］｝】〕」』》〉”’)\]},.;:!?…—～~]/;

function halfWidthMark(mark: string) {
  if (mark === "。") return ".";
  if (mark === "【") return "[";
  if (mark === "】") return "]";
  if (mark === "￥") return "¥";
  if (mark === "\u3000") return " ";
  // U+FF01–U+FF5E is ASCII shifted by a constant.
  return String.fromCharCode(mark.charCodeAt(0) - 0xfee0);
}

/** Marks with no ASCII counterpart (、《》「」) and curly quotes keep their
    character; styles.css draws those at half width. */
function toHalfWidth(content: HTMLElement) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  // Backwards, so the lookahead into the next node still sees it unconverted.
  let following = "";
  for (const node of texts.reverse()) {
    const source = node.data;
    if (!DomWalker.isIgnoredNode(node)) {
      node.data = source.replace(/[。【】￥\u3000\uff01-\uff5e]/g, (mark, index: number) => {
        const half = halfWidthMark(mark);
        if (!GAP_AFTER.test(mark)) return half;
        const next = source[index + 1] ?? following;
        if (!next || TIGHT_BEFORE.test(next)) return half;
        // 10：30 is a time, not a label.
        if (mark === "：" && /\d/.test(source[index - 1] ?? "") && /\d/.test(next)) return half;
        return `${half} `;
      });
    }
    if (source) following = source[0];
  }
}

/**
 * Renders `markdown` into `root` as a read-only copy without its `//` comments, turns its punctuation
 * half-width and lets pangu.js put real spaces between CJK and Latin text. Only
 * this copy is touched: nothing here reads from or writes to the editor, so
 * none of it reaches the note.
 */
export async function renderReadingView(root: HTMLElement, source: string, options: ReadingViewOptions) {
  const markdown = stripNoteComments(source);
  // Diagrams measure themselves, so the copy needs layout while it is prepared.
  const stage = document.createElement("div");
  stage.className = "hyperspace-vditor__reader-stage";
  const content = document.createElement("div");
  stage.append(content);
  root.append(stage);

  try {
    await Vditor.preview(content, markdown, {
      mode: options.dark ? "dark" : "light",
      cdn: options.cdn,
      lang: "zh_CN",
      hljs: { enable: true, lineNumber: true },
      math: { engine: "KaTeX" },
      markdown: MARKDOWN_OPTIONS,
      // Empty for the same reason as in the editor: styles.css owns the theme.
      theme: { current: "" },
      // Links stay links instead of turning into embedded players.
      render: { media: { enable: false } },
    });
    if (!options.isCurrent()) return;
    renderHyperSpaceEmbeds(content, options.embeds);
    annotateHeadingElements(content, markdown);
    exposeImageSizes(content);
    rewriteEditorImages(stage, options.projectPath, options.notePath);
    // Formulas and diagrams. pangu already skips <pre>, and highlight.js reads the
    // language from the whole class name, so code fences must not get the class.
    content.querySelectorAll("[class*='language-']:not(pre *)").forEach((element) => {
      element.classList.add("no-pangu-spacing");
    });
    const scrollTop = root.scrollTop;
    root.replaceChildren(content);
    // After the swap: pangu adds no space next to elements it finds hidden, as
    // everything on the stage is. Still the same task, so nothing flashes.
    toHalfWidth(content);
    pangu.spaceNode(content);
    root.scrollTop = scrollTop;
  } finally {
    stage.remove();
  }
}

/** Resolves a `#fragment` inside the reading copy: footnotes by id, then headings. */
export function readingAnchorTarget(root: HTMLElement, anchor: string) {
  let id = anchor.replace(/^#/, "");
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep the raw fragment when it is not valid percent-encoding */
  }
  if (!id) return null;
  return root.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
    ?? [...root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")].find((heading) => matchesHeadingAnchor(
      heading.dataset.hsHeadingId ?? "",
      headingLabelFromElement(heading),
      anchor,
    ))
    ?? null;
}
