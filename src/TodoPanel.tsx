import { ListTodo } from "lucide-react";
import { useMemo, useRef } from "react";
import { parseNoteTodos, type NoteTodo } from "./noteComments";
import type { ContentNode } from "./types";

/** Lists every `// TODO:` of the workspace, grouped by note. */
export function TodoPanel({ pages, noteMarkdown, onSelectTodo }: {
  pages: ContentNode[];
  noteMarkdown: Record<string, string>;
  onSelectTodo: (pageId: string, todo: NoteTodo) => void;
}) {
  // Typing changes one note at a time; the others keep their parsed list.
  const cacheRef = useRef(new Map<string, { markdown: string; todos: NoteTodo[] }>());
  const groups = useMemo(() => {
    const next = new Map<string, { markdown: string; todos: NoteTodo[] }>();
    const result = pages.flatMap((page) => {
      const markdown = noteMarkdown[page.id] ?? "";
      const cached = cacheRef.current.get(page.id);
      const entry = cached?.markdown === markdown ? cached : { markdown, todos: parseNoteTodos(markdown) };
      next.set(page.id, entry);
      return entry.todos.length ? [{ page, todos: entry.todos }] : [];
    });
    cacheRef.current = next;
    return result;
  }, [pages, noteMarkdown]);

  if (!groups.length) {
    return <><span><ListTodo size={26} /></span><span>暂无待办事项，在笔记中输入 // TODO: 内容 即可添加</span></>;
  }
  return (
    <div className="todo-list">
      {groups.map(({ page, todos }) => (
        <section key={page.id} aria-label={page.title}>
          <strong>{page.title} · {todos.length}</strong>
          {todos.map((todo) => (
            <button key={todo.index} type="button" title={todo.text} onClick={() => onSelectTodo(page.id, todo)}>
              <ListTodo size={14} />
              <span>{todo.text}</span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}
