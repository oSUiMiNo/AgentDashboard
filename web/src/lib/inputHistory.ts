export const MAX_HISTORY = 500

export interface HistoryState {
  index: number
  draft: string
  entries: readonly string[]
}

export type HistoryDirection = 'older' | 'newer'

export interface HistoryStep {
  state: HistoryState | null
  text: string
  caret: number
}

export interface HistoryContext {
  text: string
  attachments: number
  selectionStart: number
  selectionEnd: number
  loadEntries: () => readonly string[]
}

export function historyEntriesOf(promptsOldestFirst: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = promptsOldestFirst.length - 1; i >= 0; i -= 1) {
    const text = promptsOldestFirst[i]!
    if (text.trim() === '' || seen.has(text)) {
      continue
    }
    seen.add(text)
    result.push(text)
    if (result.length >= MAX_HISTORY) {
      break
    }
  }
  return result
}

export function caretOnFirstLine(text: string, selectionStart: number): boolean {
  return !text.slice(0, selectionStart).includes('\n')
}

export function caretOnLastLine(text: string, selectionEnd: number): boolean {
  return !text.slice(selectionEnd).includes('\n')
}

export function stepHistory(
  state: HistoryState | null,
  direction: HistoryDirection,
  context: HistoryContext,
): HistoryStep | null {
  const browsing =
    state !== null && context.text === state.entries[state.index] ? state : null

  if (browsing === null) {
    if (direction === 'newer') {
      return null
    }
    if (context.text !== '' || context.attachments > 0) {
      return null
    }
    const entries = context.loadEntries()
    if (entries.length === 0) {
      return null
    }
    return {
      state: { index: 0, draft: context.text, entries },
      text: entries[0]!,
      caret: 0,
    }
  }

  if (direction === 'older') {
    if (!caretOnFirstLine(context.text, context.selectionStart)) {
      return null
    }
    const index = browsing.index + 1
    if (index >= browsing.entries.length) {
      return null
    }
    return { state: { ...browsing, index }, text: browsing.entries[index]!, caret: 0 }
  }

  if (!caretOnLastLine(context.text, context.selectionEnd)) {
    return null
  }
  if (browsing.index === 0) {
    return { state: null, text: browsing.draft, caret: browsing.draft.length }
  }
  const index = browsing.index - 1
  const text = browsing.entries[index]!
  return { state: { ...browsing, index }, text, caret: text.length }
}
