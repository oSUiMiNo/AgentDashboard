export type PromptReply =
  | { kind: 'delivered' }
  | { kind: 'refused'; message: string }
  | { kind: 'unconfirmed' }

type Watcher = (reply: PromptReply) => void

const watchers = new Map<string, Watcher>()

export function watchPromptReply(op: string, watcher: Watcher): () => void {
  watchers.set(op, watcher)
  return () => {
    if (watchers.get(op) === watcher) {
      watchers.delete(op)
    }
  }
}

export function applyPromptResult(op: string | undefined, ok: boolean, message: string | undefined) {
  if (op === undefined) return
  const watcher = watchers.get(op)
  if (!watcher) return
  watchers.delete(op)
  watcher(ok ? { kind: 'delivered' } : { kind: 'refused', message: message || '答えは受け取られませんでした' })
}

export function applyPromptConnectionLost() {
  const pending = [...watchers.values()]
  watchers.clear()
  for (const watcher of pending) {
    watcher({ kind: 'unconfirmed' })
  }
}

export function resetPromptReplies() {
  watchers.clear()
}
