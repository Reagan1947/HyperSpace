import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import Vditor from "vditor";
import "vditor/dist/index.css";
import {
  APP_SETTINGS_CHANGED_EVENT,
  DEFAULT_APP_SETTINGS,
  getAppSettings,
  type AppSettings,
  type EditorSettings,
} from "./appSettings";
import {
  armImageDebug,
  describeEditorImages,
  describeMarkdownImages,
  describeSelection,
  imageDebugArmed,
  isHtmlImageBlock,
  isImagePath,
  logEditorImages,
  markdownImage,
  installEditorImageMenu,
  restoreImageMarkdown,
  rewriteEditorImages,
  selectionTouchesImage,
} from "./editorImages";
import {
  createHyperSpaceRenderer,
  insertHyperSpaceEmbed,
  refreshHyperSpaceEmbeds,
  type HyperSpaceEmbedContext,
} from "./hyperspaceEmbeds";
import {
  annotateHeadingElements,
  headingLabelFromElement,
  matchesHeadingAnchor,
  parseMarkdownHeadings,
} from "./markdownNavigation";
import { installCommentHighlight } from "./noteComments";
import { MARKDOWN_OPTIONS, readingAnchorTarget, renderReadingView } from "./readingView";
import { installTableToolbar } from "./tableToolbar";
import type { ContentNode, MarkdownBookmark } from "./types";
import { withOcticonsToolbarIcons } from "./vditorToolbarIcons";

export interface HyperSpaceVditorProps {
  pageId: string;
  value: string;
  projectPath?: string | null;
  notePath?: string | null;
  nodes: ContentNode[];
  bookmarks: MarkdownBookmark[];
  readOnly: boolean;
  theme?: "light" | "dark";
  onChange: (markdown: string) => void;
  onNavigateNode: (nodeId: string) => void;
  onToggleBookmark: (line: number, label: string) => void;
  onActiveHeadingChange?: (headingId: string | null) => void;
  onCursorChange?: (position: { line: number; column: number }) => void;
}

const REQUIRED_ASSETS = [
  "dist/index.css",
  "dist/js/lute/lute.min.js",
  "dist/js/i18n/zh_CN.js",
  "dist/js/icons/ant.js",
  "dist/js/highlight.js/highlight.min.js",
  "dist/js/katex/katex.min.js",
  "dist/js/katex/fonts/KaTeX_Main-Regular.woff2",
  "dist/js/mermaid/mermaid.min.js",
];

function vditorCdn() {
  return new URL("vendor/vditor", document.baseURI).href.replace(/\/$/, "");
}

async function assertVditorAssets(cdn: string) {
  const missing: string[] = [];
  await Promise.all(REQUIRED_ASSETS.map(async (asset) => {
    try {
      const url = `${cdn}/${asset}`;
      const head = await fetch(url, { method: "HEAD" });
      if (head.ok) return;
      const get = await fetch(url, { method: "GET" });
      if (!get.ok) missing.push(asset);
    } catch {
      missing.push(asset);
    }
  }));
  if (missing.length) {
    throw new Error(`缺少本地 Vditor 资源：${missing.join(", ")}`);
  }
}

/** Vditor writes shortcuts as "标题 <⌘H>"; this build also disables its own tooltips. */
const SHORTCUT_SUFFIX = /^(.*?)\s*<([^<>]+)>\s*$/;

function titleFromLabel(label: string) {
  const match = label.match(SHORTCUT_SUFFIX);
  return match ? `${match[1]} ${match[2]}` : label;
}

function decorateToolbar(root: HTMLElement) {
  for (const button of root.querySelectorAll<HTMLElement>(".vditor-toolbar button[aria-label]")) {
    button.title = titleFromLabel(button.getAttribute("aria-label") ?? "");
  }
  for (const button of root.querySelectorAll<HTMLElement>(".vditor-toolbar .vditor-hint > button")) {
    const match = button.textContent?.match(SHORTCUT_SUFFIX);
    if (!match || button.firstElementChild) continue;
    const name = document.createElement("span");
    name.textContent = match[1];
    const shortcut = document.createElement("kbd");
    shortcut.textContent = match[2];
    button.replaceChildren(name, shortcut);
  }
}

/** wysiwyg rebuilds the block popover on every caret move, so it is decorated
    from a mutation rather than once at startup. */
function decoratePopovers(root: HTMLElement) {
  for (const control of root.querySelectorAll<HTMLElement>(".vditor-panel [aria-label]")) {
    control.title = titleFromLabel(control.getAttribute("aria-label") ?? "");
  }
}

function headingIdFromCaret(root: HTMLElement): string | null {
  const selection = document.getSelection();
  if (!selection?.focusNode) return null;
  const focusElement = selection.focusNode instanceof Element
    ? selection.focusNode
    : selection.focusNode.parentElement;
  if (!focusElement || !root.contains(focusElement)) return null;

  const current = focusElement.closest<HTMLElement>("h1, h2, h3, h4, h5, h6");
  if (current?.dataset.hsHeadingId) return current.dataset.hsHeadingId;

  const headings = Array.from(root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"));
  const caretRange = document.createRange();
  caretRange.selectNodeContents(root);
  try {
    caretRange.setEnd(selection.focusNode, selection.focusOffset);
  } catch {
    return null;
  }

  let last: string | null = null;
  for (const heading of headings) {
    const headingRange = document.createRange();
    headingRange.selectNode(heading);
    if (caretRange.compareBoundaryPoints(Range.START_TO_START, headingRange) < 0) break;
    last = heading.dataset.hsHeadingId ?? last;
  }
  return last;
}

function cursorFromTextarea(textarea: HTMLTextAreaElement) {
  const beforeCursor = textarea.value.slice(0, textarea.selectionStart ?? 0);
  const lines = beforeCursor.split("\n");
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function cursorFromEditable(root: HTMLElement, selection: Selection) {
  if (!selection.focusNode) return null;
  const range = document.createRange();
  range.selectNodeContents(root);
  try {
    range.setEnd(selection.focusNode, selection.focusOffset);
  } catch {
    return null;
  }
  const lines = range.toString().replace(/\r\n?/g, "\n").split("\n");
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

const ZWSP = "\u200b";

function visibleText(value: string) {
  return value.replaceAll(ZWSP, "").replace(/\n+$/g, "").trim();
}

function markdownEquals(left: string, right: string) {
  return left === right || left.replace(/\n+$/, "") === right.replace(/\n+$/, "");
}

/** http(s) and protocol-relative URLs leave the note for another web page. */
const EXTERNAL_LINK = /^(?:https?:)?\/\//i;

function linkDestination(node: Element) {
  const raw = (node.querySelector(":scope > .vditor-ir__marker--link")?.textContent ?? "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .trim();
  return raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1).trim() : raw;
}

function markEditorLink(node: HTMLElement) {
  if (EXTERNAL_LINK.test(linkDestination(node))) node.dataset.linkKind = "external";
  else delete node.dataset.linkKind;
}

function markEditorLinks(root: ParentNode) {
  root.querySelectorAll<HTMLElement>(".vditor-ir__node[data-type='a']").forEach(markEditorLink);
}

function editorLinkFromEvent(event: Event, root: HTMLElement) {
  const target = event.target instanceof Element ? event.target : null;
  const link = target?.closest<HTMLElement>("[data-type='a']");
  if (!link || !root.contains(link) || !link.closest(".vditor-ir")) return null;
  return link;
}

function webLinkUrl(destination: string) {
  if (!EXTERNAL_LINK.test(destination)) return null;
  return destination.startsWith("//") ? `https:${destination}` : destination;
}

function unfoldHeading(surface: HTMLElement, heading: HTMLElement) {
  const collapsed = collapsedBySurface.get(surface);
  if (!collapsed?.size) return;
  let changed = false;
  for (const candidate of surface.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const id = candidate.dataset.hsHeadingId;
    if (!id || !collapsed.has(id) || candidate === heading) continue;
    if (headingSection(candidate).includes(heading)) {
      collapsed.delete(id);
      changed = true;
    }
  }
  if (changed) applyHeadingFolds(surface, collapsed);
}

function jumpToHeadingAnchor(link: HTMLElement, anchor: string) {
  const surface = link.closest<HTMLElement>("pre.vditor-reset");
  if (!surface) return false;
  const headings = [...surface.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")];
  const heading = headings.find((candidate) => matchesHeadingAnchor(
    candidate.dataset.hsHeadingId ?? "",
    headingLabelFromElement(candidate),
    anchor,
  ));
  if (!heading) return false;
  unfoldHeading(surface, heading);
  surface.focus();
  placeCaretAtStart(heading);
  heading.scrollIntoView({ block: "center", behavior: "smooth" });
  return true;
}

async function openWebLink(url: string) {
  if (isTauri()) {
    await invoke("open_external_url", { url });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function editorSurface(root: HTMLElement) {
  const ir = root.querySelector<HTMLElement>(".vditor-ir pre.vditor-reset");
  const wysiwyg = root.querySelector<HTMLElement>(".vditor-wysiwyg pre.vditor-reset");
  const irPane = ir?.closest<HTMLElement>(".vditor-ir");
  const wysiwygPane = wysiwyg?.closest<HTMLElement>(".vditor-wysiwyg");
  if (ir && irPane?.style.display !== "none") return ir;
  if (wysiwyg && wysiwygPane?.style.display !== "none") return wysiwyg;
  return ir ?? wysiwyg;
}

// Collapsed IR markers (`**`, `__`, `` ` ``) are 0×0 inline-blocks, but a range
// around their glyphs still reports a full em and sits on the baseline. A block
// that opens with one would pin its line number ~20px below the real text.
const LINE_NUMBER_SKIP = ".vditor-copy, .vditor-linenumber__rows";

function isCollapsedInlineMarker(element: Element) {
  const marker = element.closest(".vditor-ir__marker");
  // Expanded code fences reuse this class on `pre.vditor-ir__marker--pre`.
  // Their source is the line content, so only the inline markers (`**`, `*`) are skipped.
  if (!marker || marker.classList.contains("vditor-ir__marker--pre") || marker.closest(".vditor-ir__marker--pre")) {
    return false;
  }
  return true;
}

function isCollapsedImageNode(element: Element) {
  return element.getAttribute("data-type") === "img"
    && !element.classList.contains("vditor-ir__node--expand");
}

function skipIrLineSubtree(element: Element, allowPreview: boolean, reject: Element[] = []) {
  if (reject.some((node) => node === element || node.contains(element))) return true;
  if (element.closest(LINE_NUMBER_SKIP)) return true;
  const image = element.closest("[data-type='img']");
  if (image && image !== element && !image.classList.contains("vditor-ir__node--expand")) return true;
  if (isCollapsedInlineMarker(element)) return true;
  if (!allowPreview && element.closest(".vditor-ir__preview")) return true;
  return false;
}

function irLineFilter(allowPreview: boolean, reject: Element[] = []): NodeFilter {
  return {
    acceptNode(node) {
      if (node instanceof Element) {
        if (skipIrLineSubtree(node, allowPreview, reject)) return NodeFilter.FILTER_REJECT;
        if (isCollapsedImageNode(node) || node.tagName === "BR") return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      }
      const parent = node.parentElement;
      if (!parent || skipIrLineSubtree(parent, allowPreview, reject)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  };
}

function rectAtText(node: Text, offset: number) {
  const length = node.nodeValue?.length ?? 0;
  if (!length) return null;
  const start = Math.min(offset, length - 1);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, Math.min(start + 1, length));
  const rect = range.getBoundingClientRect();
  return rect.height < 1 && rect.width < 1 ? null : rect;
}

type LineBox = { top: number; height: number };

const FOLDED_SECTION_CLASS = "hyperspace-vditor__section-folded";
const COLLAPSED_HEADING_CLASS = "hyperspace-vditor__heading-collapsed";
const collapsedBySurface = new WeakMap<HTMLElement, Set<string>>();

function pushLineBox(lines: LineBox[], rect: { top: number; height: number; width?: number } | null, originTop: number) {
  if (!rect || (rect.height < 1 && (rect.width ?? 1) < 1)) return;
  const top = rect.top - originTop;
  const previous = lines.at(-1);
  if (previous && top < previous.top + previous.height * 0.5) return;
  lines.push({ top, height: Math.max(rect.height, 1) });
}

function cssContentFirstLine(element: HTMLElement) {
  const style = window.getComputedStyle(element);
  const box = element.getBoundingClientRect();
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  let lineHeight = Number.parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    const fontSize = Number.parseFloat(style.fontSize);
    lineHeight = Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.2 : 28;
  }
  return {
    top: box.top + paddingTop + borderTop,
    height: lineHeight,
  };
}

function headingVisualLineCount(element: HTMLElement) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(".vditor-ir__marker, wbr")) return NodeFilter.FILTER_REJECT;
      const value = (node.nodeValue ?? "").replaceAll(ZWSP, "");
      return value.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const tops: number[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (!(node instanceof Text)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.height < 1 || rect.width < 1) continue;
      if (!tops.some((top) => Math.abs(top - rect.top) < 1)) tops.push(rect.top);
    }
  }
  return Math.max(1, tops.length);
}

function lastContentLineBox(element: HTMLElement) {
  if (isIrHeading(element)) {
    const first = cssContentFirstLine(element);
    const count = headingVisualLineCount(element);
    return { top: first.top + (count - 1) * first.height, height: first.height };
  }
  const style = window.getComputedStyle(element);
  const box = element.getBoundingClientRect();
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;
  let lineHeight = Number.parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    const fontSize = Number.parseFloat(style.fontSize);
    lineHeight = Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.2 : 24;
  }
  const bottom = box.bottom - paddingBottom - borderBottom;
  const height = Math.min(lineHeight, Math.max(box.height - paddingBottom, 8));
  return { top: bottom - height, height };
}

function collectHeadingLineBoxes(element: HTMLElement, originTop: number, lines: LineBox[]) {
  const first = cssContentFirstLine(element);
  const count = headingVisualLineCount(element);
  for (let index = 0; index < count; index += 1) {
    pushLineBox(lines, {
      top: first.top + index * first.height,
      height: first.height,
    }, originTop);
  }
}

function editorLineHeight(element: HTMLElement) {
  const scope = element.closest(".vditor-reset") ?? element;
  const style = window.getComputedStyle(scope);
  const parsed = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const fontSize = Number.parseFloat(style.fontSize);
  return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.75 : 28;
}

function imageContentLine(node: HTMLElement) {
  const img = [...node.querySelectorAll("img")].find((item) => (
    !item.classList.contains("hs-image-missing") && item.getBoundingClientRect().height >= 1
  ));
  const rect = (img ?? node).getBoundingClientRect();
  const lineHeight = editorLineHeight(node);
  if (rect.height < 1) {
    return { top: node.getBoundingClientRect().top, height: lineHeight };
  }
  return { top: rect.top, height: Math.min(lineHeight, rect.height) };
}

function firstCollapsedImageLine(element: HTMLElement, reject: Element[] = []) {
  const nodes = isCollapsedImageNode(element)
    ? [element, ...element.querySelectorAll<HTMLElement>("[data-type='img']")]
    : [...element.querySelectorAll<HTMLElement>("[data-type='img']")];
  for (const node of nodes) {
    if (!isCollapsedImageNode(node)) continue;
    if (reject.some((blocked) => blocked === node || blocked.contains(node))) continue;
    if (node.closest(`.${FOLDED_SECTION_CLASS}`)) continue;
    return imageContentLine(node);
  }
  return null;
}

function soleCollapsedImage(element: HTMLElement) {
  if (isCollapsedImageNode(element)) return element;
  const images = [...element.querySelectorAll<HTMLElement>("[data-type='img']")]
    .filter((node) => isCollapsedImageNode(node));
  if (images.length !== 1) return null;
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest("[data-type='img'], .vditor-ir__marker")) return NodeFilter.FILTER_REJECT;
      const value = (node.nodeValue ?? "").replace(/[\u200b\u200c\u200d\ufeff\s]/g, "");
      return value ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  return walker.nextNode() ? null : images[0];
}

function firstLineBox(element: HTMLElement, reject: Element[] = []) {
  const image = firstCollapsedImageLine(element, reject);
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    irLineFilter(false, reject),
  );
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (!(node instanceof Text)) continue;
    const rect = rectAtText(node, 0);
    if (!rect) continue;
    if (!image || rect.top + 1 < image.top) return { top: rect.top, height: rect.height };
    break;
  }
  if (image) return image;
  const box = element.getBoundingClientRect();
  const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight);
  const height = Number.isFinite(lineHeight) && lineHeight > 0
    ? Math.min(lineHeight, Math.max(box.height, 1))
    : Math.max(box.height, 1);
  return { top: box.top, height };
}

function collectTextLineBoxes(
  element: HTMLElement,
  originTop: number,
  lines: LineBox[],
  allowPreview: boolean,
  reject: Element[] = [],
) {
  const before = lines.length;
  pushLineBox(lines, firstLineBox(element, reject), originTop);
  let pending = false;
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    irLineFilter(allowPreview, reject),
  );
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node instanceof HTMLElement && isCollapsedImageNode(node)) {
      pushLineBox(lines, imageContentLine(node), originTop);
      pending = false;
      continue;
    }
    if (node instanceof Element) {
      pending = true;
      continue;
    }
    if (!(node instanceof Text)) continue;
    const value = node.nodeValue ?? "";
    let start = 0;
    while (start <= value.length) {
      if (pending) {
        if (start < value.length && value[start] !== "\n") {
          pushLineBox(lines, rectAtText(node, start), originTop);
          pending = false;
        } else if (start < value.length) {
          pending = true;
          start += 1;
          continue;
        } else {
          break;
        }
      }
      const newline = value.indexOf("\n", start);
      if (newline === -1) break;
      pending = true;
      start = newline + 1;
    }
  }
  if (lines.length === before) pushLineBox(lines, element.getBoundingClientRect(), originTop);
}

function isIrNestedBlock(element: HTMLElement) {
  const type = element.getAttribute("data-type");
  return element.tagName === "UL"
    || element.tagName === "OL"
    || element.tagName === "BLOCKQUOTE"
    || element.tagName === "TABLE"
    || element.tagName === "HR"
    || type === "code-block"
    || type === "yaml-front-matter"
    || type === "math-block"
    || type === "html-block"
    || type === "table";
}

function collectIrBlockLines(element: HTMLElement, originTop: number, lines: LineBox[]) {
  if (element.classList.contains(FOLDED_SECTION_CLASS)) return;
  if (isIrHeading(element)) {
    collectHeadingLineBoxes(element, originTop, lines);
    return;
  }
  const type = element.getAttribute("data-type");
  if (element.tagName === "UL" || element.tagName === "OL") {
    for (const item of element.children) {
      if (item instanceof HTMLElement && item.tagName === "LI") {
        collectIrBlockLines(item, originTop, lines);
      }
    }
    return;
  }
  if (element.tagName === "BLOCKQUOTE") {
    for (const child of element.children) {
      if (child instanceof HTMLElement) collectIrBlockLines(child, originTop, lines);
    }
    return;
  }
  if (element.tagName === "HR") {
    pushLineBox(lines, element.getBoundingClientRect(), originTop);
    return;
  }
  if (element.tagName === "TABLE" || type === "table") {
    for (const row of element.querySelectorAll("tr")) {
      if (row instanceof HTMLElement) pushLineBox(lines, row.getBoundingClientRect(), originTop);
    }
    return;
  }

  if (type === "html-block" && isHtmlImageBlock(element) && !element.classList.contains("vditor-ir__node--expand")) {
    pushLineBox(lines, imageContentLine(element), originTop);
    return;
  }

  const fenced = type === "code-block"
    || type === "yaml-front-matter"
    || type === "math-block"
    || type === "html-block";
  if (fenced) {
    const expanded = element.classList.contains("vditor-ir__node--expand");
    if (!expanded) {
      const embed = element.querySelector<HTMLElement>(".hs-embed-host");
      if (embed) {
        pushLineBox(lines, embed.getBoundingClientRect(), originTop);
        return;
      }
    }
    const target = expanded
      ? element.querySelector<HTMLElement>("pre.vditor-ir__marker--pre code")
        ?? element.querySelector<HTMLElement>("pre.vditor-ir__marker--pre")
        ?? element
      : element.querySelector<HTMLElement>(".vditor-ir__preview code")
        ?? element.querySelector<HTMLElement>(".vditor-ir__preview")
        ?? element;
    collectTextLineBoxes(target, originTop, lines, !expanded);
    return;
  }

  const imageOnly = soleCollapsedImage(element);
  if (imageOnly) {
    pushLineBox(lines, imageContentLine(imageOnly), originTop);
    return;
  }

  const nested = element.tagName === "LI"
    ? [...element.children].filter((child): child is HTMLElement => (
      child instanceof HTMLElement && isIrNestedBlock(child)
    ))
    : [];
  collectTextLineBoxes(element, originTop, lines, false, nested);
  for (const child of nested) collectIrBlockLines(child, originTop, lines);
}

function collectIrLineBoxes(surface: HTMLElement) {
  const originTop = surface.getBoundingClientRect().top;
  const lines: LineBox[] = [];
  for (const child of surface.children) {
    if (!(child instanceof HTMLElement) || child.classList.contains(FOLDED_SECTION_CLASS)) continue;
    collectIrBlockLines(child, originTop, lines);
  }
  if (!lines.length) {
    const style = window.getComputedStyle(surface);
    const paddingTop = Number.parseFloat(style.paddingTop);
    const lineHeight = Number.parseFloat(style.lineHeight);
    lines.push({
      top: Number.isFinite(paddingTop) ? paddingTop : 0,
      height: Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 28,
    });
  }
  return lines;
}

function isIrHeading(element: Element) {
  return /^H[1-6]$/.test(element.tagName);
}

function headingLevelFromTag(element: HTMLElement) {
  const match = element.tagName.match(/^H([1-6])$/);
  return match ? Number(match[1]) : 0;
}

function headingSection(heading: HTMLElement) {
  const level = headingLevelFromTag(heading);
  const blocks: HTMLElement[] = [];
  let sibling = heading.nextElementSibling;
  while (sibling instanceof HTMLElement) {
    if (isIrHeading(sibling) && headingLevelFromTag(sibling) <= level) break;
    blocks.push(sibling);
    sibling = sibling.nextElementSibling;
  }
  return blocks;
}

function applyHeadingFolds(surface: HTMLElement, collapsed: Set<string>) {
  const liveIds = new Set<string>();
  const shouldFold = new Set<HTMLElement>();
  const shouldCollapse = new Set<HTMLElement>();
  for (const heading of surface.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const id = heading.dataset.hsHeadingId;
    if (id) liveIds.add(id);
    if (!id || !collapsed.has(id)) continue;
    const section = headingSection(heading);
    if (!section.length) continue;
    shouldCollapse.add(heading);
    for (const block of section) shouldFold.add(block);
  }
  for (const id of [...collapsed]) {
    if (!liveIds.has(id)) collapsed.delete(id);
  }
  for (const node of surface.querySelectorAll(`.${FOLDED_SECTION_CLASS}`)) {
    if (node instanceof HTMLElement && !shouldFold.has(node)) node.classList.remove(FOLDED_SECTION_CLASS);
  }
  for (const node of surface.querySelectorAll(`.${COLLAPSED_HEADING_CLASS}`)) {
    if (node instanceof HTMLElement && !shouldCollapse.has(node)) node.classList.remove(COLLAPSED_HEADING_CLASS);
  }
  for (const node of shouldFold) {
    if (!node.classList.contains(FOLDED_SECTION_CLASS)) node.classList.add(FOLDED_SECTION_CLASS);
  }
  for (const node of shouldCollapse) {
    if (!node.classList.contains(COLLAPSED_HEADING_CLASS)) node.classList.add(COLLAPSED_HEADING_CLASS);
  }
}

function gutterLayer(gutter: HTMLDivElement, className: string) {
  for (const child of gutter.children) {
    if (child instanceof HTMLDivElement && child.className === className) return child;
  }
  const layer = document.createElement("div");
  layer.className = className;
  gutter.append(layer);
  return layer;
}

type StructureRange = {
  id: string;
  level: number;
  text: string;
  foldable: boolean;
  collapsed: boolean;
  hasEnd: boolean;
  top: number;
  height: number;
  startHeight: number;
  endHeight: number;
};

function visibleStructureHeadings(surface: HTMLElement) {
  return [...surface.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")]
    .filter((heading) => (
      !heading.classList.contains(FOLDED_SECTION_CLASS)
      && !heading.closest(`.${FOLDED_SECTION_CLASS}`)
    ));
}

function collectStructureRanges(surface: HTMLElement, collapsed: Set<string>): StructureRange[] {
  const originTop = surface.getBoundingClientRect().top;
  return visibleStructureHeadings(surface).flatMap((heading) => {
    const id = heading.dataset.hsHeadingId;
    if (!id) return [];
    const start = cssContentFirstLine(heading);
    const section = headingSection(heading);
    const foldable = section.length > 0;
    const isCollapsed = collapsed.has(id);
    const end = !isCollapsed && foldable
      ? lastContentLineBox(section.at(-1) ?? heading)
      : start;
    const top = start.top - originTop;
    const bottom = end.top + end.height - originTop;
    const hasEnd = !isCollapsed && foldable && bottom - top > 18;
    return [{
      id,
      level: headingLevelFromTag(heading),
      text: headingLabelFromElement(heading),
      foldable,
      collapsed: isCollapsed,
      hasEnd,
      top,
      height: Math.max(start.height, hasEnd ? bottom - top : start.height),
      startHeight: start.height,
      endHeight: end.height,
    } satisfies StructureRange];
  });
}

function structureAnchorButton(kind: "start" | "end") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `hyperspace-vditor__structure-anchor is-${kind}`;
  return button;
}

function syncStructureAnchor(
  button: HTMLButtonElement,
  range: StructureRange,
  kind: "start" | "end",
) {
  button.dataset.headingId = range.id;
  button.dataset.level = String(range.level);
  button.disabled = !range.foldable;
  const label = kind === "end"
    ? `「${range.text}」结束`
    : !range.foldable
      ? range.text
      : range.collapsed ? `展开「${range.text}」` : `收拢「${range.text}」`;
  button.title = label;
  button.setAttribute("aria-label", label);
  if (kind === "start") {
    button.style.top = `${Math.max(0, (range.startHeight - 20) / 2)}px`;
    button.style.bottom = "auto";
  } else {
    button.style.top = "auto";
    button.style.bottom = `${Math.max(0, (range.endHeight - 20) / 2)}px`;
  }
}

function syncStructureRange(element: HTMLDivElement, range: StructureRange) {
  element.dataset.headingId = range.id;
  element.dataset.level = String(range.level);
  element.dataset.foldable = range.foldable ? "1" : "0";
  element.classList.toggle("is-collapsed", range.collapsed);
  element.classList.toggle("has-end", range.hasEnd);
  element.style.top = `${range.top}px`;
  element.style.height = `${range.height}px`;
  element.style.zIndex = String(range.level);
  element.setAttribute("aria-expanded", range.collapsed ? "false" : "true");

  let start = element.querySelector<HTMLButtonElement>(":scope > .is-start");
  if (!start) {
    start = structureAnchorButton("start");
    element.prepend(start);
  }
  syncStructureAnchor(start, range, "start");

  let end = element.querySelector<HTMLButtonElement>(":scope > .is-end");
  if (range.hasEnd) {
    if (!end) {
      end = structureAnchorButton("end");
      element.append(end);
    }
    syncStructureAnchor(end, range, "end");
  } else {
    end?.remove();
  }
}

function renderStructureAnchors(layer: HTMLDivElement, surface: HTMLElement, collapsed: Set<string>) {
  const ranges = collectStructureRanges(surface, collapsed);
  if (layer.childElementCount === ranges.length) {
    const same = ranges.every((range, index) => {
      const child = layer.children[index];
      return child instanceof HTMLElement && child.dataset.headingId === range.id;
    });
    if (same) {
      for (let index = 0; index < ranges.length; index += 1) {
        const child = layer.children[index];
        if (child instanceof HTMLDivElement) syncStructureRange(child, ranges[index]);
      }
      return;
    }
  }

  layer.replaceChildren(...ranges.map((range) => {
    const element = document.createElement("div");
    element.className = "hyperspace-vditor__structure-range";
    syncStructureRange(element, range);
    return element;
  }));
}

function isLineNumberNode(node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement;
  return Boolean(element?.closest(".hyperspace-vditor__line-numbers, .hyperspace-vditor__structure"));
}

function ensureLineGutter(anchor: Element, className: string) {
  const next = anchor.nextElementSibling;
  if (next instanceof HTMLDivElement && next.className === className) return next;
  if (next instanceof HTMLElement && next.classList.contains("hyperspace-vditor__line-numbers")) next.remove();
  const gutter = document.createElement("div");
  gutter.className = className;
  gutter.setAttribute("aria-hidden", "true");
  anchor.insertAdjacentElement("afterend", gutter);
  return gutter;
}

function installSourceLineNumbers(
  root: HTMLElement,
  getMarkdown: () => string,
  getBookmarks: () => MarkdownBookmark[],
  onToggleBookmark: (line: number, label: string) => void,
) {
  let svGutter: HTMLDivElement | null = null;
  let irGutter: HTMLDivElement | null = null;
  let frame = 0;
  let contextMenu: HTMLDivElement | null = null;
  const collapsedHeadings = new Set<string>();

  const syncLineNumber = (span: HTMLElement, line: number) => {
    span.textContent = String(line);
    span.dataset.line = String(line);
    span.classList.toggle("has-bookmark", getBookmarks().some((bookmark) => bookmark.line === line));
  };

  const closeContextMenu = () => {
    contextMenu?.remove();
    contextMenu = null;
  };

  const onLineContextMenu = (event: MouseEvent) => {
    const lineElement = event.target instanceof Element
      ? event.target.closest<HTMLElement>(".hyperspace-vditor__line-numbers-list > span")
      : null;
    const line = Number(lineElement?.dataset.line ?? 0);
    if (!line) return;
    event.preventDefault();
    event.stopPropagation();
    closeContextMenu();
    const existing = getBookmarks().some((bookmark) => bookmark.line === line);
    const menu = document.createElement("div");
    menu.className = "markdown-context-menu";
    menu.setAttribute("role", "menu");
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = existing ? "移除 Bookmark" : "添加 Bookmark";
    button.addEventListener("click", () => {
      const label = getMarkdown().split("\n")[line - 1]?.trim() || `第 ${line} 行`;
      onToggleBookmark(line, label);
      lineElement?.classList.toggle("has-bookmark", !existing);
      closeContextMenu();
    });
    menu.append(button);
    document.body.append(menu);
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - bounds.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - bounds.height - 8))}px`;
    contextMenu = menu;
  };

  const onDismissContextMenu = (event: Event) => {
    if (contextMenu?.contains(event.target as Node)) return;
    closeContextMenu();
  };

  document.addEventListener("pointerdown", onDismissContextMenu);
  window.addEventListener("blur", closeContextMenu);

  const renderSv = () => {
    const textarea = root.querySelector<HTMLTextAreaElement>("textarea.vditor-sv");
    if (!textarea) {
      svGutter?.remove();
      svGutter = null;
      return;
    }

    svGutter = ensureLineGutter(textarea, "hyperspace-vditor__line-numbers");
    const hidden = window.getComputedStyle(textarea).display === "none";
    svGutter.hidden = hidden;
    if (hidden) return;

    const lineCount = textarea.value.split("\n").length;
    if (Number(svGutter.dataset.lineCount ?? 0) !== lineCount) {
      svGutter.textContent = Array.from({ length: lineCount }, (_, index) => String(index + 1)).join("\n");
      svGutter.dataset.lineCount = String(lineCount);
    }

    const textareaStyle = window.getComputedStyle(textarea);
    const parentRect = textarea.parentElement?.getBoundingClientRect();
    const textareaRect = textarea.getBoundingClientRect();
    if (!parentRect) return;
    svGutter.style.left = `${textareaRect.left - parentRect.left}px`;
    svGutter.style.top = `${textareaRect.top - parentRect.top + Number.parseFloat(textareaStyle.paddingTop)}px`;
    svGutter.style.width = textareaStyle.paddingLeft;
    svGutter.style.fontFamily = textareaStyle.fontFamily;
    svGutter.style.fontSize = textareaStyle.fontSize;
    svGutter.style.lineHeight = textareaStyle.lineHeight;
  };

  const onStructureClick = (event: Event) => {
    const range = event.target instanceof Element
      ? event.target.closest<HTMLElement>(".hyperspace-vditor__structure-range")
      : null;
    if (!range || range.dataset.foldable !== "1") return;
    event.preventDefault();
    event.stopPropagation();
    const id = range.dataset.headingId;
    if (!id) return;
    if (collapsedHeadings.has(id)) collapsedHeadings.delete(id);
    else collapsedHeadings.add(id);
    schedule();
  };

  const onStructureMouseDown = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest(".hyperspace-vditor__structure-range")) {
      event.preventDefault();
    }
  };

  const renderIr = () => {
    const surface = root.querySelector<HTMLElement>(".vditor-ir pre.vditor-reset");
    const pane = surface?.parentElement;
    if (!surface || !pane || window.getComputedStyle(pane).display === "none") {
      irGutter?.remove();
      irGutter = null;
      return;
    }

    annotateHeadingElements(root, getMarkdown());
    collapsedBySurface.set(surface, collapsedHeadings);
    applyHeadingFolds(surface, collapsedHeadings);

    irGutter = ensureLineGutter(surface, "hyperspace-vditor__line-numbers hyperspace-vditor__line-numbers--ir");
    irGutter.removeAttribute("aria-hidden");
    const scroller = pane.parentElement;
    if (scroller instanceof HTMLElement) {
      pane.style.minHeight = `${scroller.clientHeight}px`;
    }
    const paneRect = pane.getBoundingClientRect();
    const surfaceRect = surface.getBoundingClientRect();
    const surfaceOffset = Math.max(0, surfaceRect.top - paneRect.top);
    irGutter.hidden = false;
    irGutter.style.left = "0";
    irGutter.style.removeProperty("width");
    irGutter.style.top = `${surfaceOffset}px`;
    irGutter.style.height = `${Math.max(surface.offsetHeight, pane.clientHeight - surfaceOffset)}px`;
    if (!irGutter.dataset.structureBound) {
      irGutter.dataset.structureBound = "1";
      irGutter.addEventListener("click", onStructureClick);
      irGutter.addEventListener("mousedown", onStructureMouseDown);
      irGutter.addEventListener("contextmenu", onLineContextMenu);
    }

    const numberLayer = gutterLayer(irGutter, "hyperspace-vditor__line-numbers-list");
    const structureLayer = gutterLayer(irGutter, "hyperspace-vditor__structure");
    const lines = collectIrLineBoxes(surface);
    if (Number(irGutter.dataset.lineCount ?? 0) !== lines.length || numberLayer.childElementCount !== lines.length) {
      numberLayer.replaceChildren(...lines.map((line, index) => {
        const span = document.createElement("span");
        syncLineNumber(span, index + 1);
        span.style.top = `${line.top}px`;
        span.style.height = `${line.height}px`;
        return span;
      }));
      irGutter.dataset.lineCount = String(lines.length);
    } else {
      for (let index = 0; index < lines.length; index += 1) {
        const span = numberLayer.children[index];
        if (!(span instanceof HTMLElement)) continue;
        syncLineNumber(span, index + 1);
        span.style.top = `${lines[index].top}px`;
        span.style.height = `${lines[index].height}px`;
      }
    }

    renderStructureAnchors(structureLayer, surface, collapsedHeadings);
  };

  const render = () => {
    renderSv();
    renderIr();
  };

  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  };

  root.addEventListener("input", schedule);
  const mutations = new MutationObserver((records) => {
    if (records.some((record) => !isLineNumberNode(record.target))) schedule();
  });
  mutations.observe(root, {
    attributes: true,
    attributeFilter: ["class", "style"],
    childList: true,
    subtree: true,
  });
  const resize = new ResizeObserver(schedule);
  resize.observe(root);
  schedule();

  return () => {
    window.cancelAnimationFrame(frame);
    root.removeEventListener("input", schedule);
    mutations.disconnect();
    resize.disconnect();
    irGutter?.removeEventListener("click", onStructureClick);
    irGutter?.removeEventListener("mousedown", onStructureMouseDown);
    irGutter?.removeEventListener("contextmenu", onLineContextMenu);
    document.removeEventListener("pointerdown", onDismissContextMenu);
    window.removeEventListener("blur", closeContextMenu);
    closeContextMenu();
    svGutter?.remove();
    irGutter?.remove();
    const surface = root.querySelector<HTMLElement>(".vditor-ir pre.vditor-reset");
    if (surface) collapsedBySurface.delete(surface);
  };
}

function isEmptyParagraph(element: Element | null): element is HTMLElement {
  return Boolean(element && element.tagName === "P" && visibleText(element.textContent ?? "") === "");
}

function isEmptyListItem(element: HTMLElement) {
  return visibleText(element.textContent ?? "") === ""
    && !element.querySelector("pre, table, ul, ol, img, hr");
}

function lastContentBlock(surface: HTMLElement) {
  let element = surface.lastElementChild;
  while (element && isEmptyParagraph(element)) element = element.previousElementSibling;
  return element;
}

function createEmptyParagraph() {
  const paragraph = document.createElement("p");
  paragraph.setAttribute("data-block", "0");
  paragraph.textContent = ZWSP;
  return paragraph;
}

function taskCheckbox(item: HTMLElement) {
  const child = [...item.childNodes].find((node) => (
    node instanceof HTMLInputElement && node.type === "checkbox"
  ));
  return child instanceof HTMLInputElement
    ? child
    : item.querySelector<HTMLInputElement>(":scope > input[type='checkbox']");
}

function caretIsBefore(range: Range, node: Node) {
  const after = document.createRange();
  try {
    after.setStartAfter(node);
    after.collapse(true);
    return range.compareBoundaryPoints(Range.START_TO_START, after) < 0;
  } catch {
    return false;
  }
}

function applyCaret(range: Range) {
  const selection = document.getSelection();
  if (!selection) return;
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretAtStart(element: HTMLElement) {
  const node = element.firstChild ?? element;
  const range = document.createRange();
  if (node.nodeType === Node.TEXT_NODE) {
    range.setStart(node, Math.min(1, node.textContent?.length ?? 0));
  } else {
    range.selectNodeContents(element);
  }
  applyCaret(range);
}

/** Land after the checkbox so typing does not insert text in front of it. */
function placeCaretAfterTaskCheckbox(item: HTMLElement) {
  const checkbox = taskCheckbox(item);
  if (!checkbox) {
    placeCaretAtStart(item);
    return;
  }
  const next = checkbox.nextSibling;
  if (next instanceof HTMLElement && next.tagName === "P") {
    placeCaretAtStart(next);
    return;
  }
  let text = next;
  if (!text || text.nodeType !== Node.TEXT_NODE) {
    text = document.createTextNode(` ${ZWSP}`);
    checkbox.after(text);
  } else if ((text.textContent ?? "").length === 0) {
    text.textContent = ` ${ZWSP}`;
  }
  const range = document.createRange();
  range.setStart(text, Math.min(1, text.textContent?.length ?? 0));
  applyCaret(range);
}

function placeCaretIn(element: HTMLElement) {
  if (element.classList.contains("vditor-task") || taskCheckbox(element)) {
    placeCaretAfterTaskCheckbox(element);
    return;
  }
  placeCaretAtStart(element);
}

function restoreTaskCaret(root: HTMLElement) {
  const selection = document.getSelection();
  if (!selection?.rangeCount) return;
  const node = selection.focusNode;
  if (!node || !root.contains(node)) return;
  const item = closestElement(node, "li.vditor-task");
  if (!item) return;
  const checkbox = taskCheckbox(item);
  if (!checkbox) return;
  if (caretIsBefore(selection.getRangeAt(0), checkbox)) {
    placeCaretAfterTaskCheckbox(item);
  }
}

function closestElement(node: Node, selector: string) {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>(selector) ?? null;
}

function caretAtEndOf(block: Element, range: Range) {
  const after = document.createRange();
  try {
    after.selectNodeContents(block);
    after.setStart(range.endContainer, range.endOffset);
  } catch {
    return false;
  }
  const leftover = after.cloneContents();
  leftover.querySelectorAll(".vditor-ir__marker, wbr").forEach((node) => node.remove());
  return visibleText(leftover.textContent ?? "") === "";
}

function caretAtStartOf(block: Element, range: Range) {
  const before = document.createRange();
  try {
    before.selectNodeContents(block);
    before.setEnd(range.startContainer, range.startOffset);
  } catch {
    return false;
  }
  const leftover = before.cloneContents();
  leftover.querySelectorAll(".vditor-ir__marker, wbr").forEach((node) => node.remove());
  return visibleText(leftover.textContent ?? "") === "";
}

function nextListMarker(list: HTMLElement, item: HTMLElement) {
  const current = item.getAttribute("data-marker") ?? list.getAttribute("data-marker") ?? "";
  const numbered = current.match(/^(\d+)([.)])$/);
  if (numbered) return `${Number(numbered[1]) + 1}${numbered[2]}`;
  if (list.tagName === "OL") return `${list.children.length + 1}.`;
  return current || "*";
}

function insertListItemAfter(listItem: HTMLElement) {
  const list = listItem.parentElement;
  if (!list) return null;
  const item = document.createElement("li");
  item.setAttribute("data-marker", nextListMarker(list, listItem));
  if (listItem.classList.contains("vditor-task")) {
    item.classList.add("vditor-task");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    item.append(checkbox, document.createTextNode(" "));
  }
  const paragraph = createEmptyParagraph();
  item.append(paragraph);
  listItem.after(item);
  placeCaretIn(paragraph);
  return item;
}

function exitEmptyListItem(listItem: HTMLElement, surface: HTMLElement) {
  const list = listItem.parentElement;
  if (!list) return;
  const parentItem = list.parentElement?.closest("li");
  if (list.childElementCount === 1) list.remove();
  else listItem.remove();
  if (parentItem instanceof HTMLElement) {
    const paragraph = createEmptyParagraph();
    parentItem.append(paragraph);
    placeCaretIn(paragraph);
    return;
  }
  const paragraph = isEmptyParagraph(surface.lastElementChild)
    ? surface.lastElementChild
    : surface.appendChild(createEmptyParagraph());
  placeCaretIn(paragraph);
}

function ensureTrailingParagraph(root: HTMLElement) {
  const surface = editorSurface(root);
  if (!surface || surface.childElementCount === 0) return;
  const last = surface.lastElementChild;
  const content = lastContentBlock(surface);
  if (content?.matches("ul, ol")) {
    if (isEmptyParagraph(last) && last !== content) last.remove();
    return;
  }
  if (isEmptyParagraph(last)) return;
  surface.append(createEmptyParagraph());
}

function isProtectedEnterTarget(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return Boolean(element?.closest(
    '[data-type="code-block"], [data-type="yaml-front-matter"], [data-type="math-block"], [data-type="html-block"], td, th, .vditor-ir__marker--pre',
  ));
}

function consumeEnter(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

const THEMATIC_BREAK_MARKERS = /^(?:-{3,}|\*{3,}|_{3,})$/;

function isThematicBreakText(text: string) {
  return THEMATIC_BREAK_MARKERS.test(visibleText(text).replace(/\s+/g, ""));
}

function isThematicBreakProtected(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return Boolean(element?.closest(
    '[data-type="code-block"], [data-type="math-block"], [data-type="html-block"], td, th',
  ));
}

function yamlFrontMatterHost(element: Element) {
  return element.closest<HTMLElement>('[data-type="yaml-front-matter"]');
}

function isEmptyYamlFence(host: HTMLElement) {
  const body = host.querySelector("code")?.textContent ?? "";
  if (/(?:^|\n)\s*id\s*:/.test(body) || /(?:^|\n)\s*schemaVersion\s*:/.test(body)) return false;
  return visibleText(body) === "";
}

function thematicBreakBlock(node: Node, surface: HTMLElement) {
  const element = node instanceof Element ? node : node.parentElement;
  if (!element || !surface.contains(element) || isThematicBreakProtected(element)) return null;
  const yaml = yamlFrontMatterHost(element);
  if (yaml && surface.contains(yaml) && isEmptyYamlFence(yaml)) return yaml;
  const item = element.closest<HTMLElement>("li");
  if (item && surface.contains(item) && isThematicBreakText(item.textContent ?? "")) return item;
  const paragraph = element.closest<HTMLElement>("p");
  if (paragraph && surface.contains(paragraph) && isThematicBreakText(paragraph.textContent ?? "")) return paragraph;
  return null;
}

function replaceBlockWithHr(block: HTMLElement) {
  const item = block.tagName === "LI" ? block : null;
  const list = item?.parentElement;
  const hr = document.createElement("hr");
  hr.setAttribute("data-block", "0");

  if (item && list?.matches("ul, ol")) {
    const following = document.createDocumentFragment();
    while (item.nextElementSibling) following.append(item.nextElementSibling);
    const rest = following.childElementCount === 0 ? null : list.cloneNode(false) as HTMLElement;
    rest?.append(following);
    item.remove();
    if (list.childElementCount === 0) list.replaceWith(hr, ...rest ? [rest] : []);
    else list.after(hr, ...rest ? [rest] : []);
  } else {
    block.replaceWith(hr);
  }

  const next = hr.nextElementSibling;
  if (next instanceof HTMLElement) {
    if (isEmptyParagraph(next)) placeCaretIn(next);
    else placeCaretAtStart(next);
    return;
  }
  const paragraph = createEmptyParagraph();
  hr.after(paragraph);
  placeCaretIn(paragraph);
}

function hrAroundCaret(surface: HTMLElement, range: Range, key: string) {
  const start = range.startContainer;
  const offset = range.startOffset;
  const asElement = start instanceof Element ? start : start.parentElement;
  if (asElement?.tagName === "HR") return asElement;

  if (!range.collapsed) {
    for (const node of surface.querySelectorAll("hr")) {
      if (range.intersectsNode(node)) return node as HTMLElement;
    }
  }

  if (key === "Backspace") {
    if ((start === surface || asElement === surface) && offset > 0) {
      const previous = (start === surface ? start : surface).childNodes[offset - 1];
      if (previous instanceof HTMLElement && previous.tagName === "HR") return previous;
    }
    const block = closestElement(start, "p, h1, h2, h3, h4, h5, h6, blockquote, li, pre");
    if (block && surface.contains(block) && caretAtStartOf(block, range)) {
      const previous = block.previousElementSibling;
      if (previous?.tagName === "HR") return previous;
    }
  }

  if (key === "Delete") {
    if (start === surface || asElement === surface) {
      const at = surface.childNodes[offset];
      if (at instanceof HTMLElement && at.tagName === "HR") return at;
    }
    const block = closestElement(start, "p, h1, h2, h3, h4, h5, h6, blockquote, li, pre");
    if (block && surface.contains(block) && caretAtEndOf(block, range)) {
      const next = block.nextElementSibling;
      if (next?.tagName === "HR") return next;
    }
  }
  return null;
}

function removeHr(hr: Element, surface: HTMLElement) {
  const previous = hr.previousElementSibling;
  const next = hr.nextElementSibling;
  hr.remove();
  if (next instanceof HTMLElement) {
    if (isEmptyParagraph(next)) placeCaretIn(next);
    else placeCaretAtStart(next);
    return;
  }
  if (previous instanceof HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(previous);
    range.collapse(false);
    applyCaret(range);
    return;
  }
  const paragraph = createEmptyParagraph();
  surface.append(paragraph);
  placeCaretIn(paragraph);
}

function handleHrKeydown(event: KeyboardEvent, root: HTMLElement) {
  if (event.key !== "Backspace" && event.key !== "Delete") return false;
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
  const surface = editorSurface(root);
  if (!surface) return false;
  const selection = document.getSelection();
  if (!selection?.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!surface.contains(range.startContainer) && range.startContainer !== surface) return false;
  const hr = hrAroundCaret(surface, range, event.key);
  if (!hr) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  removeHr(hr, surface);
  return true;
}

/** Vditor only turns --- into an <hr> after Enter. Convert as soon as the line is a break. */
function handleImmediateThematicBreak(root: HTMLElement) {
  const surface = editorSurface(root);
  if (!surface) return false;
  const selection = document.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!surface.contains(range.startContainer)) return false;
  const block = thematicBreakBlock(range.startContainer, surface);
  if (!block) return false;
  replaceBlockWithHr(block);
  return true;
}

/** Lute drops trailing empty blocks, so Enter at the document end is a no-op. */
function handleEnterAtDocumentEnd(event: KeyboardEvent, root: HTMLElement) {
  if (event.key !== "Enter" || event.isComposing || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
    return false;
  }
  const surface = editorSurface(root);
  if (!surface) return false;
  const selection = document.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!surface.contains(range.startContainer) || isProtectedEnterTarget(range.startContainer)) return false;

  const trailing = surface.lastElementChild;
  const listItem = closestElement(range.startContainer, "li");
  const paragraph = closestElement(range.startContainer, "p");

  if (!listItem && isEmptyParagraph(trailing) && trailing.contains(range.startContainer)) {
    const previous = trailing.previousElementSibling;
    if (previous?.matches("ul, ol") && previous.lastElementChild instanceof HTMLElement) {
      consumeEnter(event);
      insertListItemAfter(previous.lastElementChild);
      trailing.remove();
      return true;
    }
  }

  if (listItem?.parentElement?.matches("ul, ol")) {
    if (isEmptyListItem(listItem) && !listItem.nextElementSibling) {
      consumeEnter(event);
      exitEmptyListItem(listItem, surface);
      return true;
    }
    const atEndOfParagraph = Boolean(paragraph && listItem.contains(paragraph) && caretAtEndOf(paragraph, range));
    const atEndOfItem = caretAtEndOf(listItem, range);
    if (paragraph?.nextElementSibling && !atEndOfItem) return false;
    if (atEndOfParagraph || atEndOfItem) {
      consumeEnter(event);
      insertListItemAfter(listItem);
      return true;
    }
    return false;
  }

  const content = lastContentBlock(surface);
  if (content?.tagName === "HR" && (content.contains(range.startContainer) || caretAtEndOf(surface, range))) {
    consumeEnter(event);
    const paragraph = isEmptyParagraph(content.nextElementSibling)
      ? content.nextElementSibling
      : createEmptyParagraph();
    if (paragraph !== content.nextElementSibling) content.after(paragraph);
    placeCaretIn(paragraph);
    return true;
  }
  if (!content || !content.contains(range.endContainer) || !caretAtEndOf(content, range)) return false;

  consumeEnter(event);
  const next = isEmptyParagraph(surface.lastElementChild)
    ? surface.lastElementChild
    : surface.appendChild(createEmptyParagraph());
  placeCaretIn(next);
  return true;
}

type ImportedEditorImage = { markdownPath: string; absolutePath: string };

/** Vditor keeps every mode's surface in the DOM and hides the inactive ones. */
function editableSurface(mount: HTMLElement) {
  const surfaces = mount.querySelectorAll<HTMLElement>(".vditor-ir > .vditor-reset, .vditor-wysiwyg > .vditor-reset, .vditor-sv");
  return [...surfaces].find((surface) => surface.getClientRects().length > 0) ?? null;
}

function caretRangeAt(x: number, y: number) {
  const ranged = document.caretRangeFromPoint?.(x, y);
  if (ranged) return ranged;
  const position = document.caretPositionFromPoint?.(x, y);
  if (!position?.offsetNode) return null;
  const range = document.createRange();
  range.setStart(position.offsetNode, position.offset);
  range.collapse(true);
  return range;
}

function rangeInSurface(surface: HTMLElement, x: number, y: number) {
  const hit = caretRangeAt(x, y);
  if (hit && (hit.startContainer === surface || surface.contains(hit.startContainer))) return hit;

  const target = document.elementFromPoint(x, y);
  const rect = surface.getBoundingClientRect();
  const overSurface = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  if (!(target instanceof Element) || !surface.contains(target)) {
    if (!overSurface) return null;
    const range = document.createRange();
    range.selectNodeContents(surface);
    range.collapse(false);
    return range;
  }

  const block = target.closest<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, table, hr");
  const anchor = block && surface.contains(block) ? block : null;
  const range = document.createRange();
  if (!anchor) {
    range.selectNodeContents(surface);
    range.collapse(false);
    return range;
  }
  const blockRect = anchor.getBoundingClientRect();
  if (y >= blockRect.top + blockRect.height / 2) range.setStartAfter(anchor);
  else range.setStartBefore(anchor);
  range.collapse(true);
  return range;
}

function locateDrop(position: { x: number; y: number }, mount: HTMLElement) {
  const surface = editableSurface(mount);
  if (!surface) return null;
  const scale = window.devicePixelRatio || 1;
  // macOS hands back CSS points. Windows hands back physical pixels.
  const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);
  const points = mac
    ? [position, { x: position.x / scale, y: position.y / scale }]
    : [{ x: position.x / scale, y: position.y / scale }, position];
  for (const point of points) {
    const range = rangeInSurface(surface, point.x, point.y);
    if (range) return { range, y: point.y };
  }
  return null;
}

const DROP_CARET_HEIGHT = 28;

function fitCaret(left: number, top: number, height: number, y: number) {
  const nextHeight = Math.min(Math.max(height, 16), DROP_CARET_HEIGHT);
  const nextTop = height <= DROP_CARET_HEIGHT
    ? top
    : Math.min(Math.max(y - nextHeight / 2, top), top + height - nextHeight);
  return { left, top: nextTop, height: nextHeight };
}

function caretElement(node: Node, offset: number) {
  if (node instanceof Element) {
    const next = node.childNodes[offset];
    const previous = node.childNodes[offset - 1];
    if (next instanceof Element) return next;
    if (previous instanceof Element) return previous;
    return node;
  }
  return node.parentElement;
}

/** Box for the caret a native file drag cannot move. Tall targets (an image,
 *  a table) keep a one-line caret near the pointer instead of spanning the block. */
function caretBox(range: Range, y: number) {
  const collapsed = range.cloneRange();
  collapsed.collapse(true);
  const node = collapsed.startContainer;
  const offset = collapsed.startOffset;

  if (node instanceof Text) {
    const length = node.nodeValue?.length ?? 0;
    if (length > 0) {
      const atEnd = offset >= length;
      const rect = rectAtText(node, atEnd ? length - 1 : offset);
      if (rect) return fitCaret(atEnd ? rect.right : rect.left, rect.top, rect.height, y);
    }
  }

  for (const rect of collapsed.getClientRects()) {
    if (rect.height >= 1) return fitCaret(rect.left, rect.top, rect.height, y);
  }

  const element = caretElement(node, offset);
  if (!element) return null;
  const block = element.closest<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th, hr") ?? element;
  const box = block.getBoundingClientRect();
  if (box.height < 1 && box.width < 1) return null;
  const style = window.getComputedStyle(block);
  const padLeft = Number.parseFloat(style.paddingLeft) || 0;
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  let lineHeight = Number.parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) lineHeight = DROP_CARET_HEIGHT;
  const atEnd = node instanceof Element && offset >= node.childNodes.length;
  const top = atEnd ? Math.max(box.top, box.bottom - lineHeight) : box.top + padTop;
  return fitCaret(box.left + padLeft, top, lineHeight, y);
}

function placeEditorCaret(instance: Vditor | null, range: Range) {
  if (!range.startContainer.isConnected) return;
  const ir = (instance as Vditor & {
    vditor?: { ir?: { range?: Range; element?: HTMLElement } };
  }).vditor?.ir;
  const stored = range.cloneRange();
  if (ir) ir.range = stored;
  const owner = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const surface = ir?.element ?? owner?.closest<HTMLElement>(".vditor-reset");
  surface?.focus({ preventScroll: true });
  const selection = document.getSelection();
  if (!selection) return;
  const next = stored.cloneRange();
  next.collapse(true);
  selection.removeAllRanges();
  try {
    selection.addRange(next);
  } catch {
    /* Vditor falls back to the range stored above. */
  }
  const anchor = selection.anchorNode;
  if (surface && (!anchor || (anchor !== surface && !surface.contains(anchor)))) {
    selection.collapse(next.startContainer, next.startOffset);
  }
}

function isTauri() {
  return "__TAURI_INTERNALS__" in window;
}

let lastNativeImageDrop = 0;

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取图片"));
    reader.readAsDataURL(file);
  });
}

/* The editor remounts per note, so the last known settings are kept to avoid
   flashing the defaults on every switch. */
let lastEditorSettings: EditorSettings = DEFAULT_APP_SETTINGS.editor;

function useEditorSettings() {
  const [settings, setSettings] = useState(lastEditorSettings);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let stopListening: (() => void) | undefined;
    const apply = (next: AppSettings) => {
      if (disposed) return;
      lastEditorSettings = { ...DEFAULT_APP_SETTINGS.editor, ...next.editor };
      setSettings(lastEditorSettings);
    };

    void getAppSettings().then(apply).catch((cause) => {
      console.warn("Failed to load editor settings", cause);
    });
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<AppSettings>(APP_SETTINGS_CHANGED_EVENT, (event) => apply(event.payload)))
      .then((stop) => {
        if (disposed) stop();
        else stopListening = stop;
      });

    return () => {
      disposed = true;
      stopListening?.();
    };
  }, []);

  return settings;
}

/** Every note mounts its own editor; reading mode carries over between them. */
let readingModeOn = false;

export function HyperSpaceVditor({
  pageId,
  value,
  projectPath = null,
  notePath = null,
  nodes,
  bookmarks,
  readOnly,
  theme = "light",
  onChange,
  onNavigateNode,
  onToggleBookmark,
  onActiveHeadingChange,
  onCursorChange,
}: HyperSpaceVditorProps) {
  const editorSettings = useEditorSettings();
  const hostRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<Vditor | null>(null);
  const tableToolbarRef = useRef<ReturnType<typeof installTableToolbar> | null>(null);
  const readyRef = useRef(false);
  const valueRef = useRef(value);
  const projectPathRef = useRef(projectPath);
  const notePathRef = useRef(notePath ?? "");
  const nodesRef = useRef(nodes);
  const bookmarksRef = useRef(bookmarks);
  const readOnlyRef = useRef(readOnly);
  const themeRef = useRef(theme);
  const onChangeRef = useRef(onChange);
  const onNavigateRef = useRef(onNavigateNode);
  const onToggleBookmarkRef = useRef(onToggleBookmark);
  const onHeadingRef = useRef(onActiveHeadingChange);
  const onCursorRef = useRef(onCursorChange);
  const applyingExternalRef = useRef(false);
  const echoedMarkdownRef = useRef<string | null>(null);
  const rebuildOnceRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [rebuildKey, setRebuildKey] = useState(0);
  const [ready, setReady] = useState(false);
  const [reading, setReading] = useState(readingModeOn);
  const [readingError, setReadingError] = useState<string | null>(null);
  const readingRef = useRef(reading);

  readingRef.current = reading;
  valueRef.current = value;
  projectPathRef.current = projectPath;
  notePathRef.current = notePath ?? "";
  nodesRef.current = nodes;
  bookmarksRef.current = bookmarks;
  readOnlyRef.current = readOnly;
  themeRef.current = theme;
  onChangeRef.current = onChange;
  onNavigateRef.current = onNavigateNode;
  onToggleBookmarkRef.current = onToggleBookmark;
  onHeadingRef.current = onActiveHeadingChange;
  onCursorRef.current = onCursorChange;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let instance: Vditor | null = null;
    echoedMarkdownRef.current = null;
    const cdn = vditorCdn();
    const mount = document.createElement("div");
    mount.className = "hyperspace-vditor__mount";
    host.replaceChildren(mount);
    setReady(false);

    const context: HyperSpaceEmbedContext = {
      getNodes: () => nodesRef.current,
      onNavigateNode: (nodeId) => onNavigateRef.current(nodeId),
    };

    const destroyMount = (target?: Vditor | null) => {
      readyRef.current = false;
      try { target?.destroy(); } catch { /* already destroyed */ }
      if (instanceRef.current === target) instanceRef.current = null;
      mount.remove();
    };

    const refreshDerived = () => {
      if (disposed) return;
      refreshHyperSpaceEmbeds(mount, context);
      annotateHeadingElements(mount, valueRef.current);
      rewriteEditorImages(mount, projectPathRef.current, notePathRef.current);
      markEditorLinks(mount);
      ensureTrailingParagraph(mount);
    };

    const showEditorTip = (message: string) => {
      const tip = instanceRef.current?.vditor.tip as { show?: (html: string) => void } | undefined;
      tip?.show?.(message);
    };

    const insertImageMarkdown = (label: string, markdownPath: string, at?: Range) => {
      const instance = instanceRef.current;
      if (!instance || readOnlyRef.current) return;
      if (at) placeEditorCaret(instance, at);
      instance.insertValue(`${markdownImage(label, markdownPath)}\n`);
      mount.querySelectorAll(".vditor-ir__node--expand[data-type='img']").forEach((node) => {
        node.classList.remove("vditor-ir__node--expand");
      });
      rewriteEditorImages(mount, projectPathRef.current, notePathRef.current);
    };

    const importImageFile = async (file: File) => {
      if (!isTauri() || !projectPathRef.current) {
        const dataUrl = await readFileAsDataUrl(file);
        if (!dataUrl.startsWith("data:image/")) throw new Error("只能插入图片");
        return { label: file.name, markdownPath: dataUrl };
      }
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const saved = await invoke<ImportedEditorImage>("import_editor_image", {
        fileName: file.name,
        bytes,
        noteRelativePath: notePathRef.current,
      });
      return { label: file.name, markdownPath: saved.markdownPath };
    };

    const importImagePath = async (sourcePath: string) => {
      const saved = await invoke<ImportedEditorImage>("import_editor_image", {
        sourcePath,
        noteRelativePath: notePathRef.current,
      });
      const label = sourcePath.split(/[/\\]/).pop() ?? "image";
      return { label, markdownPath: saved.markdownPath };
    };

    const reportCaret = () => {
      if (disposed) return;
      onHeadingRef.current?.(headingIdFromCaret(mount));
      const selection = document.getSelection();
      const textarea = mount.querySelector<HTMLTextAreaElement>("textarea");
      if (textarea && document.activeElement === textarea) {
        onCursorRef.current?.(cursorFromTextarea(textarea));
        return;
      }
      if (selection?.rangeCount && selection.focusNode && mount.contains(selection.focusNode)) {
        const editable = (selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode.parentElement)
          ?.closest<HTMLElement>("[contenteditable='true'], .vditor-ir, .vditor-wysiwyg, .vditor-sv");
        const position = editable ? cursorFromEditable(editable, selection) : null;
        if (position) onCursorRef.current?.(position);
      }
    };

    const recordHistory = () => {
      const internal = (instanceRef.current as {
        vditor?: { undo?: { addToUndoStack?: (vditor: unknown) => void } };
      } | null)?.vditor;
      internal?.undo?.addToUndoStack?.(internal);
    };

    const boot = async () => {
      try {
        await assertVditorAssets(cdn);
        if (disposed) return;
        instance = new Vditor(mount, {
          value: valueRef.current,
          mode: "ir",
          lang: "zh_CN",
          height: "auto",
          minHeight: 320,
          placeholder: "开始记录…",
          theme: themeRef.current === "dark" ? "dark" : "classic",
          cache: { enable: false },
          cdn,
          toolbarConfig: { pin: true, hide: false },
          toolbar: withOcticonsToolbarIcons([
            "headings", "bold", "italic", "strike", "|",
            "list", "ordered-list", "check", "quote", "|",
            "code", "inline-code", "link",
            // ⌘M is macOS Minimize. ⇧⌘T keeps insert-table off that chord.
            { name: "table", hotkey: "⇧⌘T" },
            {
              name: "hyperspace-file",
              tip: "嵌入文件",
              click: () => {
                if (instanceRef.current) insertHyperSpaceEmbed(instanceRef.current, "file", nodesRef.current);
              },
            },
            {
              name: "hyperspace-folder",
              tip: "嵌入文件夹",
              click: () => {
                if (instanceRef.current) insertHyperSpaceEmbed(instanceRef.current, "folder", nodesRef.current);
              },
            },
            "|", "undo", "redo", "edit-mode", "both",
            {
              name: "reading-mode",
              tip: "阅读模式",
              click: () => {
                readingModeOn = !readingRef.current;
                setReading(readingModeOn);
              },
            },
          ]),
          preview: {
            delay: 300,
            maxWidth: 825,
            hljs: { enable: true, lineNumber: true },
            math: { engine: "KaTeX" },
            markdown: MARKDOWN_OPTIONS,
            // An empty content theme stops Vditor from appending its GitHub
            // stylesheets to <head>, where they would outrank styles.css.
            theme: { current: "" },
            parse: () => refreshDerived(),
          },
          hint: { emojiPath: `${cdn}/dist/images/emoji` },
          upload: {
            accept: "image/*",
            multiple: true,
            handler: async (files) => {
              if (Date.now() - lastNativeImageDrop < 1000) return null;
              const images = files.filter((file) => file.type.startsWith("image/") || isImagePath(file.name));
              if (!images.length) {
                showEditorTip("只能插入图片");
                return null;
              }
              let inserted = 0;
              let failure = "";
              for (const file of images) {
                try {
                  const image = await importImageFile(file);
                  insertImageMarkdown(image.label, image.markdownPath);
                  inserted += 1;
                } catch (cause) {
                  failure = cause instanceof Error ? cause.message : String(cause);
                }
              }
              if (!inserted && failure) showEditorTip(failure);
              return null;
            },
          },
          link: { isOpen: false },
          image: { isPreview: false },
          customRenders: [createHyperSpaceRenderer(context)],
          after: () => {
            if (disposed) {
              destroyMount(instance);
              return;
            }
            instanceRef.current = instance;
            if (readOnlyRef.current) instance?.disabled();
            else instance?.enable();
            // Only the chrome theme; passing a content or code theme would
            // re-inject the stylesheets suppressed above.
            instance?.setTheme(themeRef.current === "dark" ? "dark" : "classic");
            applyingExternalRef.current = true;
            try {
              instance?.setValue(valueRef.current, true);
            } catch {
              /* setValue can throw before lute is fully ready */
            }
            refreshDerived();
            decorateToolbar(mount);
            tableToolbarRef.current = installTableToolbar(mount, {
              readOnly: () => readOnlyRef.current,
              recordHistory,
              persist: persistEditor,
            });
            readyRef.current = true;
            setReady(true);
            setError(null);
            window.setTimeout(() => {
              if (!disposed) applyingExternalRef.current = false;
            }, 80);
          },
          input: (markdown) => {
            if (disposed || !readyRef.current || applyingExternalRef.current) return;
            const rawMarkdown = markdown;
            markdown = restoreImageMarkdown(markdown);
            if (imageDebugArmed()) {
              logEditorImages("vditor-input", {
                rawImages: describeMarkdownImages(rawMarkdown),
                restoredImages: describeMarkdownImages(markdown),
                restoredChanged: rawMarkdown !== markdown,
                equalsSaved: markdownEquals(markdown, valueRef.current),
                dom: describeEditorImages(mount),
              });
            }
            const logAfterRefresh = () => {
              if (!imageDebugArmed()) return;
              logEditorImages("after-refresh", { dom: describeEditorImages(mount) });
            };
            if (markdownEquals(markdown, valueRef.current)) {
              window.requestAnimationFrame(() => {
                refreshDerived();
                logAfterRefresh();
              });
              return;
            }
            valueRef.current = markdown;
            echoedMarkdownRef.current = markdown;
            onChangeRef.current(markdown);
            window.requestAnimationFrame(() => {
              refreshDerived();
              logAfterRefresh();
              reportCaret();
            });
          },
          select: () => reportCaret(),
        });
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };

    void boot();
    const failTimer = window.setTimeout(() => {
      if (!disposed && !readyRef.current) {
        setError("编辑器未能完成渲染，已切换为纯文本模式");
      }
    }, 6000);

    const onPointer = () => reportCaret();
    const onKey = () => reportCaret();
    const persistEditor = () => {
      try {
        let markdown = instanceRef.current?.getValue();
        if (markdown != null) markdown = restoreImageMarkdown(markdown);
        if (markdown != null && /^---\s*\n+---\s*$/.test(markdown.replaceAll(ZWSP, "").trim())) {
          markdown = "---\n";
        }
        if (markdown != null && !markdownEquals(markdown, valueRef.current)) {
          valueRef.current = markdown;
          echoedMarkdownRef.current = markdown;
          onChangeRef.current(markdown);
        }
      } catch {
        /* lute can throw if the editor is mid-rebuild */
      }
      window.requestAnimationFrame(() => {
        refreshDerived();
        reportCaret();
      });
    };
    const onEditorKeydown = (event: KeyboardEvent) => {
      if (readOnlyRef.current) return;
      if (handleHrKeydown(event, mount)) {
        persistEditor();
        return;
      }
      if (handleEnterAtDocumentEnd(event, mount)) reportCaret();
    };
    const syncThematicBreak = () => {
      if (disposed || readOnlyRef.current) return;
      if (!handleImmediateThematicBreak(mount)) return;
      persistEditor();
    };
    const onThematicBreak = (event: Event) => {
      if (readOnlyRef.current) return;
      if (event instanceof InputEvent) {
        if (event.isComposing) return;
        if (event.inputType && !event.inputType.startsWith("insert")) return;
      }
      // After Vditor: a leading --- becomes empty yaml-front-matter, not <hr>.
      queueMicrotask(syncThematicBreak);
    };
    const onThematicBreakKey = (event: KeyboardEvent) => {
      onKey();
      if (readOnlyRef.current || event.isComposing) return;
      if (event.key !== "-" && event.key !== "*" && event.key !== "_") return;
      queueMicrotask(syncThematicBreak);
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('button[data-type="check"]')) {
        window.requestAnimationFrame(() => {
          if (disposed || readOnlyRef.current) return;
          restoreTaskCaret(mount);
          reportCaret();
        });
      }
      const hr = target?.closest("hr");
      if (hr instanceof HTMLElement && mount.contains(hr) && !readOnlyRef.current) {
        const next = hr.nextElementSibling;
        if (next instanceof HTMLElement) {
          if (isEmptyParagraph(next)) placeCaretIn(next);
          else placeCaretAtStart(next);
        }
      }
    };
    const onBeforeImageDelete = (event: Event) => {
      if (!(event instanceof InputEvent) || event.isComposing) return;
      const deleting = event.inputType.startsWith("delete");
      const replacing = event.inputType.startsWith("insert");
      if (!deleting && !replacing) return;
      const selection = document.getSelection();
      if (!selection?.rangeCount || !selection.anchorNode || !mount.contains(selection.anchorNode)) return;
      const range = selection.getRangeAt(0);
      if (replacing && range.collapsed) return;
      if (!selectionTouchesImage(mount, range)) return;
      armImageDebug();
      logEditorImages("before-delete", {
        inputType: event.inputType,
        selection: describeSelection(range),
        dom: describeEditorImages(mount),
      });
    };
    const onAfterImageDelete = (event: Event) => {
      if (!(event instanceof InputEvent) || !imageDebugArmed()) return;
      logEditorImages("after-spin", {
        inputType: event.inputType,
        dom: describeEditorImages(mount),
      });
    };
    mount.addEventListener("beforeinput", onBeforeImageDelete, true);
    mount.addEventListener("keydown", onEditorKeydown, true);
    mount.addEventListener("input", onAfterImageDelete);
    mount.addEventListener("input", onThematicBreak);
    mount.addEventListener("keyup", onThematicBreakKey);
    mount.addEventListener("mouseup", onPointer);
    mount.addEventListener("click", onClick);
    const syncLinkFollowCursor = (event: KeyboardEvent) => {
      mount.classList.toggle("is-link-follow", event.metaKey);
    };
    const clearLinkFollowCursor = () => mount.classList.remove("is-link-follow");
    window.addEventListener("keydown", syncLinkFollowCursor);
    window.addEventListener("keyup", syncLinkFollowCursor);
    window.addEventListener("blur", clearLinkFollowCursor);
    const onLinkFollowMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || !event.metaKey) return;
      if (!editorLinkFromEvent(event, mount)) return;
      event.preventDefault();
    };
    // Vditor returns before expandMarker on a collapsed link, so the `[text](url)`
    // never opens for editing. Mark it expanded before that handler runs, and
    // put it back if expandMarker clears the class when the caret is still inside.
    // Command-click follows the link instead: web pages open in the browser,
    // and `#anchors` scroll to the matching heading.
    const expandEditorLink = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const link = editorLinkFromEvent(event, mount);
      if (!link) return;
      if (event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        const destination = linkDestination(link);
        const url = webLinkUrl(destination);
        if (url) {
          void openWebLink(url).catch((cause: unknown) => {
            showEditorTip(cause instanceof Error ? cause.message : "无法在浏览器中打开");
          });
          return;
        }
        if (destination.startsWith("#") && jumpToHeadingAnchor(link, destination)) reportCaret();
        return;
      }
      if (event.target instanceof Element && event.target.closest("[data-type='img']")) return;
      markEditorLink(link);
      const selection = document.getSelection();
      if (!selection?.focusNode || !link.contains(selection.focusNode)) {
        const label = link.querySelector(".vditor-ir__link");
        const text = label?.firstChild;
        const range = document.createRange();
        if (text) range.setStart(text, text.textContent?.length ?? 0);
        else range.selectNodeContents(link);
        range.collapse(true);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      link.classList.add("vditor-ir__node--expand");
      window.setTimeout(() => {
        if (!link.isConnected) {
          markEditorLinks(mount);
          return;
        }
        link.classList.add("vditor-ir__node--expand");
        markEditorLink(link);
      }, 0);
    };
    mount.addEventListener("mousedown", onLinkFollowMouseDown, true);
    mount.addEventListener("click", expandEditorLink, true);
    const removeImageMenu = installEditorImageMenu(mount, {
      readOnly: () => readOnlyRef.current,
      projectPath: () => projectPathRef.current,
      notePath: () => notePathRef.current,
      tip: showEditorTip,
      recordHistory,
      persist: persistEditor,
    });
    const removeCommentHighlight = installCommentHighlight(mount);
    const removeSourceLineNumbers = installSourceLineNumbers(
      mount,
      () => valueRef.current,
      () => bookmarksRef.current,
      (line, label) => onToggleBookmarkRef.current(line, label),
    );

    const popovers = new MutationObserver((mutations) => {
      const rebuilt = mutations.some((mutation) => mutation.target instanceof Element
        && mutation.target.classList.contains("vditor-panel"));
      if (rebuilt) decoratePopovers(mount);
    });
    popovers.observe(mount, { childList: true, subtree: true });

    let unlistenDrop: (() => void) | undefined;
    const dropCaret = document.createElement("div");
    dropCaret.className = "hyperspace-image-drop-caret";
    dropCaret.setAttribute("aria-hidden", "true");
    let imageDrag = false;
    let caretFrame = 0;
    let caretPoint: { x: number; y: number } | null = null;
    const hideDropCaret = () => {
      caretPoint = null;
      if (caretFrame) cancelAnimationFrame(caretFrame);
      caretFrame = 0;
      dropCaret.classList.remove("is-on");
    };
    const paintDropCaret = () => {
      caretFrame = 0;
      const point = caretPoint;
      if (!point || !imageDrag || readOnlyRef.current) {
        dropCaret.classList.remove("is-on");
        return;
      }
      const located = locateDrop(point, mount);
      const box = located ? caretBox(located.range, located.y) : null;
      if (!box || box.left < -2 || box.left > window.innerWidth || box.top > window.innerHeight || box.top + box.height < 0) {
        dropCaret.classList.remove("is-on");
        return;
      }
      dropCaret.classList.add("is-on");
      dropCaret.style.left = `${Math.round(box.left) - 1}px`;
      dropCaret.style.top = `${Math.round(box.top)}px`;
      dropCaret.style.height = `${Math.round(box.height)}px`;
    };
    const scheduleDropCaret = (position: { x: number; y: number }) => {
      caretPoint = position;
      if (caretFrame) return;
      caretFrame = window.requestAnimationFrame(paintDropCaret);
    };
    if (isTauri()) {
      document.body.append(dropCaret);
      void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) => {
        if (disposed) return;
        return getCurrentWebview().onDragDropEvent((event) => {
          if (disposed) return;
          const payload = event.payload;
          if (payload.type === "leave") {
            imageDrag = false;
            hideDropCaret();
            return;
          }
          if (readOnlyRef.current || readingRef.current) {
            imageDrag = false;
            hideDropCaret();
            return;
          }
          if (payload.type === "enter") {
            imageDrag = payload.paths.some(isImagePath);
            if (imageDrag) scheduleDropCaret(payload.position);
            else hideDropCaret();
            return;
          }
          if (payload.type === "over") {
            if (imageDrag) scheduleDropCaret(payload.position);
            return;
          }
          if (payload.type !== "drop") return;
          imageDrag = false;
          hideDropCaret();
          const located = locateDrop(payload.position, mount);
          if (!located) return;
          const images = payload.paths.filter(isImagePath);
          if (!images.length) return;
          lastNativeImageDrop = Date.now();
          void (async () => {
            let failure = "";
            let inserted = 0;
            let at: Range | undefined = located.range;
            for (const path of images) {
              try {
                const image = await importImagePath(path);
                insertImageMarkdown(image.label, image.markdownPath, at);
                at = undefined;
                inserted += 1;
              } catch (cause) {
                failure = cause instanceof Error ? cause.message : String(cause);
              }
            }
            if (!inserted && failure) showEditorTip(failure);
          })();
        }).then((stop) => {
          if (disposed) stop();
          else unlistenDrop = stop;
        });
      });
    }

    return () => {
      disposed = true;
      unlistenDrop?.();
      hideDropCaret();
      dropCaret.remove();
      window.clearTimeout(failTimer);
      popovers.disconnect();
      mount.removeEventListener("beforeinput", onBeforeImageDelete, true);
      mount.removeEventListener("keydown", onEditorKeydown, true);
      mount.removeEventListener("input", onAfterImageDelete);
      mount.removeEventListener("input", onThematicBreak);
      mount.removeEventListener("keyup", onThematicBreakKey);
      mount.removeEventListener("mouseup", onPointer);
      mount.removeEventListener("click", onClick);
      mount.removeEventListener("mousedown", onLinkFollowMouseDown, true);
      mount.removeEventListener("click", expandEditorLink, true);
      window.removeEventListener("keydown", syncLinkFollowCursor);
      window.removeEventListener("keyup", syncLinkFollowCursor);
      window.removeEventListener("blur", clearLinkFollowCursor);
      tableToolbarRef.current?.remove();
      tableToolbarRef.current = null;
      removeImageMenu();
      removeSourceLineNumbers();
      removeCommentHighlight();
      destroyMount(instance ?? instanceRef.current);
    };
  }, [pageId, rebuildKey]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!readyRef.current || !instance) return;
    // Undo/redo and typing already updated the IR DOM. getValue() is a full
    // Lute pass, and setValue(..., true) re-parses the document and clears
    // the undo stack — that round-trip is the hitch after undo.
    if (echoedMarkdownRef.current !== null && markdownEquals(echoedMarkdownRef.current, value)) {
      return;
    }
    if (markdownEquals(restoreImageMarkdown(instance.getValue()), value)) return;
    applyingExternalRef.current = true;
    try {
      instance.setValue(value, true);
      valueRef.current = value;
      rebuildOnceRef.current = false;
    } catch {
      applyingExternalRef.current = false;
      if (!rebuildOnceRef.current) {
        rebuildOnceRef.current = true;
        setRebuildKey((current) => current + 1);
        return;
      }
    }
    const timer = window.setTimeout(() => {
      applyingExternalRef.current = false;
      const host = hostRef.current;
      if (host) {
        rewriteEditorImages(host, projectPathRef.current, notePathRef.current);
        markEditorLinks(host);
        ensureTrailingParagraph(host);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [value]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!readyRef.current || !instance) return;
    if (readOnly) {
      valueRef.current = instance.getValue();
      echoedMarkdownRef.current = valueRef.current;
      onChangeRef.current(valueRef.current);
      instance.disabled();
      tableToolbarRef.current?.refresh();
      return;
    }
    instance.enable();
    tableToolbarRef.current?.refresh();
  }, [readOnly]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!readyRef.current || !instance) return;
    instance.setTheme(theme === "dark" ? "dark" : "classic");
  }, [theme]);

  // The editor stays mounted under the reading copy, with its undo stack, but
  // nothing in it can take focus or a click until reading mode is switched off.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !ready) return;
    const content = host.querySelector<HTMLElement>(".vditor-content");
    if (content) content.inert = reading;
    for (const item of host.querySelectorAll<HTMLElement>(".vditor-toolbar > *")) {
      const toggle = item.querySelector<HTMLElement>(':scope > button[data-type="reading-mode"]');
      if (!toggle) {
        item.inert = reading;
        continue;
      }
      toggle.classList.toggle("vditor-menu--current", reading);
      toggle.setAttribute("aria-pressed", String(reading));
    }
    if (reading) readerRef.current?.focus({ preventScroll: true });
  }, [reading, ready]);

  useEffect(() => {
    const reader = readerRef.current;
    if (!reader || !reading || !ready) return;
    let current = true;
    setReadingError(null);
    renderReadingView(reader, value, {
      cdn: vditorCdn(),
      dark: theme === "dark",
      projectPath,
      notePath: notePath ?? "",
      embeds: {
        getNodes: () => nodesRef.current,
        onNavigateNode: (nodeId) => onNavigateRef.current(nodeId),
      },
      isCurrent: () => current,
    }).catch((cause: unknown) => {
      if (current) setReadingError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { current = false; };
  }, [reading, ready, value, theme, projectPath, notePath, nodes]);

  // An empty reader keeps heading lookups from finding a stale copy.
  useEffect(() => {
    if (!reading) readerRef.current?.replaceChildren();
  }, [reading]);

  // A plain <a> would navigate the app window itself away.
  const onReaderLink = (event: ReactMouseEvent<HTMLDivElement>) => {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    if (!link) return;
    event.preventDefault();
    if (event.button !== 0) return;
    const href = link.getAttribute("href") ?? link.getAttribute("xlink:href") ?? "";
    const url = webLinkUrl(href);
    if (url) {
      void openWebLink(url).catch((cause: unknown) => {
        const tip = instanceRef.current?.vditor.tip as { show?: (html: string) => void } | undefined;
        tip?.show?.(cause instanceof Error ? cause.message : "无法在浏览器中打开");
      });
      return;
    }
    if (href.startsWith("#")) {
      readingAnchorTarget(event.currentTarget, href)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    refreshHyperSpaceEmbeds(host, {
      getNodes: () => nodesRef.current,
      onNavigateNode: (nodeId) => onNavigateRef.current(nodeId),
    });
    annotateHeadingElements(host, valueRef.current);
    ensureTrailingParagraph(host);
  }, [nodes]);

  if (error) {
    return (
      <div className="vditor-fallback">
        <strong>编辑器初始化失败，已切换为纯文本模式</strong>
        <small>{error}</small>
        <textarea
          value={value}
          readOnly={readOnly}
          onChange={(event) => onChange(event.currentTarget.value)}
          onSelect={(event) => {
            const textarea = event.currentTarget;
            onCursorChange?.(cursorFromTextarea(textarea));
            const headings = parseMarkdownHeadings(textarea.value);
            const line = textarea.value.slice(0, textarea.selectionStart).split("\n").length;
            const heading = [...headings].reverse().find((item) => item.line <= line);
            onActiveHeadingChange?.(heading?.id ?? null);
          }}
        />
      </div>
    );
  }

  const className = [
    "hyperspace-vditor",
    !editorSettings.inlineCodeHighlight && "is-inline-code-plain",
    !editorSettings.codeBlockLineNumbers && "is-code-line-numbers-hidden",
    reading && ready && "is-reading",
  ].filter(Boolean).join(" ");

  return (
    <div className={className}>
      {!ready && (
        <div className="hyperspace-vditor__pending">
          {value.trim()
            ? <pre className="hyperspace-vditor__boot">{value}</pre>
            : <p className="hyperspace-vditor__placeholder">开始记录…</p>}
        </div>
      )}
      {/* Ahead of the editor in the DOM, so outline jumps reach the visible copy first. */}
      {reading && ready && readingError && (
        <p className="hyperspace-vditor__reader-error">阅读模式渲染失败：{readingError}</p>
      )}
      <div
        className="hyperspace-vditor__reader"
        ref={readerRef}
        hidden={!reading || !ready}
        tabIndex={0}
        aria-label="阅读模式"
        onClick={onReaderLink}
        onAuxClick={onReaderLink}
      />
      <div className={`hyperspace-vditor__host${ready ? " is-ready" : ""}`} ref={hostRef} />
    </div>
  );
}
