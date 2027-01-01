import { useEffect, useRef, useState } from 'react'
import { RunningRing } from '@/components/ui/RunningRing'
import { isMovingSession, type CardId } from '@/lib/protocol'
import { currentLabel, type TodoStatus } from '@/lib/todos'
import { useSessionCard } from '@/stores/sessions'
import { useTodos } from '@/stores/transcript'

const STATUS_WORD: Record<TodoStatus, string> = {
  pending: '未着手',
  in_progress: '作業中',
  completed: '完了',
}

const wordOf = (status: TodoStatus, ended: boolean) =>
  ended && status === 'in_progress' ? '途中' : STATUS_WORD[status]

const STATUS_DOT: Record<TodoStatus, string> = {
  pending: 'bg-foreground/25',
  in_progress: 'bg-amber-300',
  completed: 'bg-emerald-400',
}

export function TodoPanel({ cardId }: { cardId: CardId }) {
  const todos = useTodos(cardId)
  const session = useSessionCard(cardId)
  const moving = isMovingSession(session)
  const ended = session?.status.kind === 'ended'
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) {
      return
    }
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  if (todos.items.length === 0) {
    return null
  }

  const label = !ended
    ? currentLabel(todos)
    : todos.current
      ? `途中：${todos.current.content}`
      : todos.updating > 0
        ? '更新の途中で止まりました'
        : currentLabel(todos)
  const complete = todos.done === todos.items.length && todos.updating === 0

  return (
    <div ref={rootRef} data-testid="todo-panel" className="todo-panel relative mb-1.5 flex w-fit max-w-full justify-start">
      {open && (
        <div
          data-testid="todo-list"
          className="bg-popover absolute bottom-full left-0 z-[4] mb-1 flex max-h-[min(24rem,45vh)] w-[min(26rem,calc(100vw-1.5rem))] flex-col gap-0.5 overflow-y-auto rounded-lg p-2 shadow-lg"
        >
          {todos.items.map((item) => (
            <div
              key={item.key}
              data-testid="todo-item"
              data-status={item.status}
              data-updating={item.updating ? 'true' : undefined}
              className="flex min-w-0 items-start gap-2 rounded px-1 py-1 text-sm"
            >
              <span
                role="img"
                aria-label={wordOf(item.status, ended)}
                data-tip={wordOf(item.status, ended)}
                className={`todo-state mt-1 size-3 shrink-0 rounded-full ${moving && item.status === 'in_progress' ? 'text-amber-300' : STATUS_DOT[item.status]}`}
              >
                {item.status === 'completed' && <span aria-hidden className="operation-done" />}
                {moving && item.status === 'in_progress' && <RunningRing className="ring-inherit" />}
              </span>
              <span
                className={`min-w-0 flex-1 break-words ${
                  item.status === 'completed'
                    ? 'text-muted-foreground line-through'
                    : item.status === 'in_progress'
                      ? 'font-medium'
                      : 'text-foreground/80'
                }`}
              >
                {item.content}
              </span>
              {item.updating && (
                <span data-testid="todo-updating" className="text-muted-foreground shrink-0 text-xs">
                  {ended ? '更新の途中' : '更新中'}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        data-testid="todo-toggle"
        aria-expanded={open}
        onClick={() => setOpen((前) => !前)}
        className="todo-toggle prompt-face focus-visible:ring-ring flex max-w-full min-w-0 items-center gap-2 rounded-full px-3 py-1.5 text-xs outline-none focus-visible:ring-2"
      >
        <span
          aria-hidden
          className={`todo-state size-3 shrink-0 rounded-full ${
            complete ? STATUS_DOT.completed : !todos.current ? STATUS_DOT.pending : moving ? 'text-amber-300' : STATUS_DOT.in_progress
          }`}
        >
          {complete && <span className="operation-done" />}
          {moving && !complete && todos.current && <RunningRing className="ring-inherit" />}
        </span>
        <span key={label} data-testid="todo-current" data-tip-cut={label} className="todo-current min-w-0 truncate">
          {label}
        </span>
        <span
          data-testid="todo-count"
          className="text-muted-foreground relative shrink-0 tabular-nums"
        >
          {todos.done}/{todos.items.length} 完了
          <span aria-hidden className="todo-progress" style={{ scale: `${todos.done / todos.items.length} 1` }} />
        </span>
      </button>
    </div>
  )
}
