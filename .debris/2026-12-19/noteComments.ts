/** `// …` comments in a note. They stay in the Markdown and in the editor;
    reading mode leaves them out and `// TODO:` ones are listed in the todo tab. */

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

/** The comment in one line of prose. It opens the line or follows a space. */
function findComment(line: string): CommentSpan | null {
  for (const match of line.matchAll(OPAQUE_OR_COMMENT)) {
    if (match[0] !== "//") continue;
    const start = match.index;
    if (start > 0 && !/\s/.test(line[start - 1])) continue;
    if (BARE_HOST.test(line.slice(start))) continue;
    let end = line.length;
    if (line.trimStart().startsWith("|")) {
      // In a table row the comment ends with its cell.
      for (let index = start; index < line.length; index += 1) {
        if (line[index] === "|" && line[index - 1] !== "\\") {
          end = index;
          break;
        }
      }
    }
    return { start, end };
  }
  return null;
}

function withoutComment(line: string, span: CommentSpan) {
  const before = line.slice(0, span.start).trimEnd();
  const after = line.slice(span.end);
  return after ? `${before} ${after}` : before;
}

/** For a line already known to be prose, such as a heading. */
export function stripLineComment(line: string) {
  const span = findComment(line);
  return span ? withoutComment(line, span) : line;
}

/** Calls `visit` per line, with a null span inside code, math, front matter and HTML comments. */
function scanLines(markdown: string, visit: (line: string, span: CommentSpan | null, index: number) => void) {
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
    visit(line, findComment(line), index);
  });
}

/** The note as a reader sees it. A line holding nothing but a comment goes entirely. */
export function stripNoteComments(markdown: string) {
  const kept: string[] = [];
  scanLines(markdown, (line, span) => {
    if (!span) {
      kept.push(line);
      return;
    }
    const rest = withoutComment(line, span);
    if (!ONLY_MARKERS.test(rest)) kept.push(rest);
  });
  return kept.join("\n");
}

export function parseNoteTodos(markdown: string): NoteTodo[] {
  if (!/\/\/\s*TODO/i.test(markdown)) return [];
  const todos: NoteTodo[] = [];
  let count = 0;
  scanLines(markdown, (line, span, index) => {
    if (!span) return;
    const comment = line.slice(span.start, span.end);
    const mark = comment.match(TODO_MARK);
    if (!mark) return;
    const text = comment.slice(mark[0].length).trim();
    if (text) todos.push({ index: count, line: index + 1, text });
    count += 1;
  });
  return todos;
}

/** Finds the `index`-th `// TODO:` in the rendered editing surface. */
export function findTodoRange(surface: HTMLElement, index: number) {
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
  let seen = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement?.closest("code, .vditor-ir__preview, .vditor-wysiwyg__preview")) continue;
    for (const match of node.data.matchAll(/(^|\s)\/\/\s*TODO\s*[:：][^\n]*/gi)) {
      if (seen === index) {
        const range = document.createRange();
        range.setStart(node, match.index + match[1].length);
        range.setEnd(node, match.index + match[0].length);
        return range;
      }
      seen += 1;
    }
  }
  return null;
}
