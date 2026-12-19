/** Comments in a note: `// x` in the editor, `<!-- // x -->` in the stored Markdown.
    Reading mode leaves them out and `// TODO:` ones are listed in the todo tab. */

interface CommentSpan {
  start: number;
  end: number;
}

export interface NoteTodo {
  /** Position among all `// TODO:` marks of the note, empty ones included. */
  index: number;
  /** 1-based line in the Markdown source. */
  line: number;
  text: string;
}

/** Spans whose `//` is content: escapes, inline code, math, HTML and links. */
const OPAQUE_OR_COMMENT = /\\.|(`+)(?!`).*?[^`]\1(?!`)|\$\$.+?\$\$|\$(?!\s)[^$]*[^\s$]\$(?!\d)|<!--.*?-->|<[A-Za-z/][^>]*>|\[[^\]]*\]\([^)]*\)|\/\//g;
/** A protocol-relative address such as //cdn.example.com/a.js. */
const BARE_HOST = /^\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:[/:?#]|\s|$)/;
const TODO_MARK = /^\/\/\s*TODO\s*[:：]\s*/i;
/** Quote, list, task and heading markers that are empty without their text. */
const ONLY_MARKERS = /^(?:\s|>|[-*+](?=\s|$)|\d+[.)](?=\s|$)|\[[ xX]\](?=\s|$)|#{1,6}(?=\s|$))*$/;
const CONTAINER_PREFIX = /^(?:\s|>|[-*+]\s|\d+[.)]\s)*/;

/** Whether the `//` at `start` opens a comment rather than sitting in an address
    or path: after a space or CJK text always, after Latin text (`a// b`) only
    with a space behind it. */
function opensComment(line: string, start: number) {
  const before = line.slice(0, start).replace(/[\u200b\ufeff]+$/, "");
  if (BARE_HOST.test(line.slice(start))) return false;
  if (!before || /[\s\u0080-\uffff]$/.test(before)) return true;
  return !/[:/\\]$/.test(before) && /^\/\/\s/.test(line.slice(start));
}

/** The comments in one line of prose; `opensComment` decides what counts.
    Only a table row holds more than one: there a comment ends with its cell. */
function findComments(line: string): CommentSpan[] {
  const tableRow = line.trimStart().startsWith("|");
  const spans: CommentSpan[] = [];
  for (const match of line.matchAll(OPAQUE_OR_COMMENT)) {
    const start = match.index;
    if (match[0] !== "//" || start < (spans.at(-1)?.end ?? 0)) continue;
    if (!opensComment(line, start)) continue;
    let end = line.length;
    for (let index = start; tableRow && index < line.length; index += 1) {
      if (line[index] === "|" && line[index - 1] !== "\\") {
        end = index;
        break;
      }
    }
    spans.push({ start, end });
    if (!tableRow) break;
  }
  return spans;
}

function replaceComments(line: string, spans: CommentSpan[], replace: (comment: string) => string) {
  let result = "";
  let from = 0;
  for (const { start, end } of spans) {
    result += line.slice(from, start) + replace(line.slice(start, end).trimEnd());
    if (end < line.length && !/\s$/.test(result)) result += " ";
    from = end;
  }
  return result + line.slice(from);
}

function withoutComments(line: string, spans: CommentSpan[]) {
  return spans.length ? replaceComments(line, spans, () => "").trimEnd() : line;
}

/** `<!-- // x -->` closing a line or table cell, as `// x`; `<!-- TODO: x -->`
    counts too. Any other HTML comment (`<!-- toc -->`, image sizes) stays. */
function lineToEditor(line: string) {
  const tableRow = line.trimStart().startsWith("|");
  return line.replace(OPAQUE_OR_COMMENT, (token: string, _ticks: string | undefined, offset: number) => {
    const match = token.match(/^<!-- (?:\/\/\s*(.*\S)|(TODO\s*[:：].*)) -->$/i);
    const text = match?.[1] ?? match?.[2];
    if (!text || /[:/\\]$/.test(line.slice(0, offset))) return token;
    const after = line.slice(offset + token.length);
    if (after.trim() && !(tableRow && /^\s*\|/.test(after))) return token;
    return `// ${text.trim().replaceAll("--&gt;", "-->")}`;
  });
}

/** For a line already known to be prose, such as a heading. */
export function stripLineComment(line: string) {
  const shown = lineToEditor(line);
  return withoutComments(shown, findComments(shown));
}

/** Calls `visit` per line, with null spans inside code, math, front matter and HTML comments. */
function scanLines(markdown: string, visit: (line: string, spans: CommentSpan[] | null, index: number) => void) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fence: { marker: string; length: number; quoted: boolean } | null = null;
  let closing: RegExp | null = null;
  let inList = false;
  let afterGap = true;

  if (/^---\s*$/.test(lines[0]) && lines.slice(1).some((line) => /^---\s*$/.test(line))) {
    closing = /^---\s*$/;
  }

  lines.forEach((line, index) => {
    if (closing) {
      if (index > 0 && closing.test(line)) closing = null;
      visit(line, null, index);
      return;
    }

    const prefix = line.match(CONTAINER_PREFIX)![0];
    const body = line.slice(prefix.length);
    if (fence?.quoted && !prefix.includes(">")) fence = null;
    if (fence) {
      const run = body.match(/^(`{3,}|~{3,}|\$\$)\s*$/)?.[1];
      if (run && run[0] === fence.marker && run.length >= fence.length) fence = null;
      visit(line, null, index);
      return;
    }
    const opener = body.match(/^(`{3,})[^`]*$|^(~{3,})|^(\$\$)(?!.*\$\$)/);
    if (opener) {
      const run = opener[1] ?? opener[2] ?? opener[3];
      fence = { marker: run[0], length: run.length, quoted: prefix.includes(">") };
      afterGap = false;
      visit(line, null, index);
      return;
    }
    if (body.startsWith("<!--") && !body.includes("-->")) {
      closing = /-->/;
      visit(line, null, index);
      return;
    }

    if (!line.trim()) {
      afterGap = true;
      visit(line, null, index);
      return;
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line) && (inList || !/^(?: {4}|\t)/.test(line))) inList = true;
    else if (!/^\s/.test(line) && afterGap) inList = false;
    // Indented code; inside a list the same indent is a nested paragraph.
    if (afterGap && !inList && /^(?: {4}|\t)/.test(line)) {
      visit(line, null, index);
      return;
    }
    afterGap = false;
    visit(line, findComments(line), index);
  });
}

/** Stored Markdown, where comments are `<!-- // x -->`, as the editor shows it. */
export function commentsToEditor(markdown: string) {
  if (!markdown.includes("<!-- ")) return markdown;
  const lines: string[] = [];
  scanLines(markdown, (line, spans) => lines.push(spans ? lineToEditor(line) : line));
  return lines.join("\n");
}

/** The editor's Markdown with each `// x` written as `<!-- // x -->`. */
export function commentsToStorage(markdown: string) {
  if (!markdown.includes("//")) return markdown;
  const lines: string[] = [];
  scanLines(markdown, (line, spans) => {
    lines.push(spans?.length ? replaceComments(line, spans, (comment) => {
      const todo = comment.match(TODO_MARK);
      const text = (todo ? `TODO: ${comment.slice(todo[0].length)}` : comment.slice(2))
        .trim().replaceAll("-->", "--&gt;");
      return text ? `<!-- // ${text} -->` : comment;
    }) : line);
  });
  return lines.join("\n");
}

/** The editor's Markdown as a reader sees it. A line holding nothing but a comment goes entirely. */
export function stripNoteComments(markdown: string) {
  const kept: string[] = [];
  scanLines(markdown, (line, spans) => {
    const rest = spans?.length ? withoutComments(line, spans) : line;
    if (!spans?.length || !ONLY_MARKERS.test(rest)) kept.push(rest);
  });
  return kept.join("\n");
}

/** Reads stored or editor Markdown; both have the same lines. */
export function parseNoteTodos(markdown: string): NoteTodo[] {
  if (!/TODO/i.test(markdown)) return [];
  const todos: NoteTodo[] = [];
  let count = 0;
  scanLines(commentsToEditor(markdown), (line, spans, index) => {
    for (const span of spans ?? []) {
      const comment = line.slice(span.start, span.end);
      const mark = comment.match(TODO_MARK);
      if (!mark) continue;
      const text = comment.slice(mark[0].length).trim();
      if (text) todos.push({ index: count, line: index + 1, text });
      count += 1;
    }
  });
  return todos;
}

const BLOCK = "p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, div";
const NOT_PROSE = [
  "[data-type='code-block']", "[data-type='math-block']", "[data-type='html-block']",
  "[data-type='yaml-front-matter']", ".vditor-ir__preview", ".vditor-wysiwyg__preview",
].join(", ");

interface SurfaceText {
  text: string;
  parts: { node: Text; start: number }[];
}

/** The surface's text per block, with the text nodes it came from. */
function surfaceTexts(surface: HTMLElement): SurfaceText[] {
  const source = surface.matches(".vditor-sv");
  const wysiwyg = Boolean(surface.closest(".vditor-wysiwyg"));
  const result: SurfaceText[] = [];
  let block: Element | null | undefined;
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (node) => (
    !source && node instanceof Element && node.matches(NOT_PROSE) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  ));
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node instanceof Element) {
      if (!source && node.tagName === "BR" && result.length) result[result.length - 1].text += "\n";
      continue;
    }
    const parent = node.parentElement;
    const owner = source ? surface : parent?.closest(BLOCK) ?? null;
    if (!result.length || owner !== block) result.push({ text: "", parts: [] });
    block = owner;
    const current = result[result.length - 1];
    const data = (node as Text).data;
    current.parts.push({ node: node as Text, start: current.text.length });
    // WYSIWYG shows inline code without its backticks, so hide its content here.
    current.text += wysiwyg && parent?.closest("code") ? "\0".repeat(data.length) : data;
  }
  return result;
}

/** Every comment in the rendered editing surface, `//` included. For a todo,
    `label` is the part from `TODO` on. */
export function findCommentRanges(surface: HTMLElement) {
  const found: { range: Range; label: Range | null; text: string }[] = [];
  for (const { text, parts } of surfaceTexts(surface)) {
    if (!text.includes("//")) continue;
    const boundary = (offset: number, end: boolean) => {
      const part = [...parts].reverse().find(({ start }) => (end ? start < offset : start <= offset)) ?? parts[0];
      return [part.node, Math.min(offset - part.start, part.node.length)] as const;
    };
    const collect = (line: string, spans: CommentSpan[], from: number) => {
      for (const span of spans) {
        const comment = line.slice(span.start, span.end).trimEnd();
        const rangeFrom = (offset: number) => {
          const range = document.createRange();
          range.setStart(...boundary(from + span.start + offset, false));
          range.setEnd(...boundary(from + span.start + comment.length, true));
          return range;
        };
        const label = TODO_MARK.test(comment) ? rangeFrom(comment.search(/TODO/i)) : null;
        found.push({ range: rangeFrom(0), label, text: comment });
      }
    };
    let from = 0;
    if (surface.matches(".vditor-sv")) {
      scanLines(text, (line, spans) => {
        collect(line, spans ?? [], from);
        from += line.length + 1;
      });
    } else {
      for (const line of text.split("\n")) {
        collect(line, findComments(line), from);
        from += line.length + 1;
      }
    }
  }
  return found;
}

/** Finds the `index`-th `// TODO:` in the rendered editing surface. */
export function findTodoRange(surface: HTMLElement, index: number) {
  return findCommentRanges(surface).filter(({ label }) => label)[index]?.range ?? null;
}

const COMMENT_HIGHLIGHT = "hs-comment";
const TODO_HIGHLIGHT = "hs-todo";

/** Keeps comments coloured while the note is edited. It paints through the CSS
    highlight registry: extra elements would end up in the editor's Markdown. */
export function installCommentHighlight(mount: HTMLElement) {
  if (typeof Highlight === "undefined" || !CSS.highlights) return () => {};
  const highlight = new Highlight();
  const todoHighlight = new Highlight();
  // Laid over the comment colour, so only the slashes of a todo stay grey.
  todoHighlight.priority = 1;
  CSS.highlights.set(COMMENT_HIGHLIGHT, highlight);
  CSS.highlights.set(TODO_HIGHLIGHT, todoHighlight);
  let frame = 0;
  const paint = () => {
    frame = 0;
    highlight.clear();
    todoHighlight.clear();
    mount.querySelectorAll<HTMLElement>(".vditor-ir > .vditor-reset, .vditor-wysiwyg > .vditor-reset, .vditor-sv").forEach((surface) => {
      // Reading mode only hides the editor with `visibility` and makes it inert.
      // Ranges left in it make WebKit colour the reading copy's last paragraph.
      if (surface.offsetParent === null || surface.closest("[inert]")) return;
      for (const { range, label } of findCommentRanges(surface)) {
        highlight.add(range);
        if (label) todoHighlight.add(label);
      }
    });
  };
  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(paint);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(mount, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["style", "inert"] });
  schedule();
  return () => {
    observer.disconnect();
    window.cancelAnimationFrame(frame);
    if (CSS.highlights.get(COMMENT_HIGHLIGHT) === highlight) CSS.highlights.delete(COMMENT_HIGHLIGHT);
    if (CSS.highlights.get(TODO_HIGHLIGHT) === todoHighlight) CSS.highlights.delete(TODO_HIGHLIGHT);
  };
}
