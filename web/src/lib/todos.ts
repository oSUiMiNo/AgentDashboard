import type { Node, TreeNode } from '@/lib/protocol'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  key: string
  content: string
  activeForm: string | null
  status: TodoStatus
  updating: boolean
}

export interface TodoSummary {
  items: TodoItem[]
  done: number
  updating: number
  current: TodoItem | null
}

type ToolCall = Extract<Node, { kind: 'tool_call' }>

function asStatus(value: unknown): TodoStatus | null {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
    ? value
    : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function createdTaskId(result: unknown): string | null {
  if (typeof result === 'string') {
    return taskIdInText(result)
  }
  if (Array.isArray(result)) {
    for (const part of result) {
      const found = createdTaskId(asRecord(part)?.text ?? null)
      if (found !== null) {
        return found
      }
    }
    return null
  }
  const record = asRecord(result)
  if (record === null) {
    return null
  }
  const task = asRecord(record.task)
  for (const candidate of [task?.id, record.taskId, record.id]) {
    if (typeof candidate === 'string' && candidate !== '') {
      return candidate
    }
    if (typeof candidate === 'number') {
      return String(candidate)
    }
  }
  return createdTaskId(record.content ?? record.text ?? null)
}

function taskIdInText(value: string): string | null {
  const match = /#(\d+)/.exec(value)
  return match ? match[1] : null
}

interface Fold {
  items: TodoItem[]
  created: number
}

function foldCall(state: Fold, call: ToolCall): Fold {
  const input = asRecord(call.input)
  let { items, created } = state
  if (call.name === 'TodoWrite') {
    const todos = input?.todos
    if (!Array.isArray(todos)) {
      return state
    }
    items = todos.flatMap((raw, index): TodoItem[] => {
      const record = asRecord(raw)
      const content = text(record?.content) ?? text(record?.activeForm)
      const status = asStatus(record?.status)
      if (content === null || status === null) {
        return []
      }
      return [
        {
          key: `todo:${index}`,
          content,
          activeForm: text(record?.activeForm),
          status,
          updating: false,
        },
      ]
    })
    return { items, created: 0 }
  }
  if (call.name === 'TaskCreate') {
    const subject = text(input?.subject) ?? text(input?.description)
    if (subject === null) {
      return state
    }
    created += 1
    const taskId = createdTaskId(call.result) ?? String(created)
    items = [
      ...items.filter((item) => item.key !== `task:${taskId}`),
      {
        key: `task:${taskId}`,
        content: subject,
        activeForm: text(input?.activeForm),
        status: 'pending',
        updating: false,
      },
    ]
    return { items, created }
  }
  if (call.name === 'TaskUpdate') {
    const taskId = input?.taskId === undefined ? null : String(input.taskId)
    if (taskId === null) {
      return state
    }
    const key = `task:${taskId}`
    if (input?.status === 'deleted') {
      return { items: items.filter((item) => item.key !== key), created }
    }
    const status = asStatus(input?.status)
    const subject = text(input?.subject)
    const activeForm = text(input?.activeForm)
    items = items.map((item) =>
      item.key === key
        ? {
            ...item,
            status: status ?? item.status,
            content: subject ?? item.content,
            activeForm: activeForm ?? item.activeForm,
          }
        : item,
    )
    return { items, created }
  }
  return state
}

function sameItem(a: TodoItem, b: TodoItem): boolean {
  return a.status === b.status && a.content === b.content && a.activeForm === b.activeForm
}

function overlayPending(confirmed: readonly TodoItem[], tentative: readonly TodoItem[]): TodoItem[] {
  const byKey = new Map(confirmed.map((item) => [item.key, item]))
  const keys = new Set(tentative.map((item) => item.key))
  const out: TodoItem[] = confirmed.map((item) => {
    const next = tentative.find((one) => one.key === item.key)
    return next === undefined || sameItem(item, next) ? item : { ...item, updating: true }
  })
  for (const item of out) {
    if (!keys.has(item.key)) {
      Object.assign(item, { updating: true })
    }
  }
  for (const item of tentative) {
    if (!byKey.has(item.key)) {
      out.push({ ...item, status: 'pending', updating: true })
    }
  }
  return out
}

export function summarizeTodos(calls: readonly ToolCall[]): TodoSummary {
  let confirmed: Fold = { items: [], created: 0 }
  let tentative: Fold | null = null
  for (const call of calls) {
    if (call.status === 'error') {
      continue
    }
    if (call.status === 'pending') {
      tentative = foldCall(tentative ?? confirmed, call)
      continue
    }
    confirmed = foldCall(confirmed, call)
    if (tentative !== null) {
      tentative = foldCall(tentative, call)
    }
  }
  const items =
    tentative === null ? confirmed.items : overlayPending(confirmed.items, tentative.items)
  return {
    items,
    done: items.filter((item) => item.status === 'completed').length,
    updating: items.filter((item) => item.updating).length,
    current: items.find((item) => item.status === 'in_progress') ?? null,
  }
}

export function currentLabel(summary: TodoSummary): string {
  const current = summary.current
  if (current !== null) {
    return current.activeForm ?? current.content
  }
  if (summary.updating > 0) {
    return '更新を反映しています'
  }
  if (summary.items.length > 0 && summary.done === summary.items.length) {
    return 'すべて完了しました'
  }
  const next = summary.items.find((item) => item.status === 'pending')
  return next === undefined ? '' : `次：${next.content}`
}

export const TODO_TOOL_NAMES: ReadonlySet<string> = new Set([
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
])

export function isTodoCall(node: TreeNode['node']): node is ToolCall {
  return node.kind === 'tool_call' && TODO_TOOL_NAMES.has(node.name)
}
