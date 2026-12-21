import { toDiffSource, type DiffSource } from '@/lib/diff'
import { permissionModeInfo, type PendingPrompt, type QuestionAnswer } from '@/lib/protocol'

export interface QuestionOption {
  label: string
  description: string
}

export interface QuestionItem {
  question: string
  header: string
  multiSelect: boolean
  options: QuestionOption[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

export function parseQuestions(input: unknown): QuestionItem[] {
  const list = asRecord(input)?.questions
  if (!Array.isArray(list)) {
    return []
  }
  const items: QuestionItem[] = []
  for (const entry of list) {
    const record = asRecord(entry)
    const question = asString(record?.question)
    if (record === null || question === null) {
      continue
    }
    const options: QuestionOption[] = []
    if (Array.isArray(record.options)) {
      for (const option of record.options) {
        const optionRecord = asRecord(option)
        const label = asString(optionRecord?.label)
        if (optionRecord !== null && label !== null) {
          options.push({ label, description: asString(optionRecord.description) ?? '' })
        }
      }
    }
    items.push({
      question,
      header: asString(record.header) ?? '',
      multiSelect: record.multiSelect === true,
      options,
    })
  }
  return items
}

export interface QuestionDraft {
  picked: string[]
  otherOn: boolean
  otherText: string
}

export const EMPTY_DRAFT: QuestionDraft = { picked: [], otherOn: false, otherText: '' }

export function draftValues(item: QuestionItem, draft: QuestionDraft): string[] {
  const values = item.options.map((option) => option.label).filter((label) => draft.picked.includes(label))
  const other = draft.otherText.trim()
  if (draft.otherOn && other !== '') {
    if (item.multiSelect) {
      values.push(other)
    } else {
      return [other]
    }
  }
  return values
}

export function isAnswered(item: QuestionItem, draft: QuestionDraft): boolean {
  return draftValues(item, draft).length > 0
}

export function buildQuestionAnswers(
  items: readonly QuestionItem[],
  drafts: readonly QuestionDraft[],
): QuestionAnswer[] {
  return items.map((item, index) => ({
    question: item.question,
    values: draftValues(item, drafts[index] ?? EMPTY_DRAFT),
  }))
}

export function displayToolName(toolName: string): string {
  if (!toolName.startsWith('mcp__')) {
    return toolName
  }
  const parts = toolName.split('__').filter((part) => part !== '')
  return parts.length >= 3 ? `${parts[1]} › ${parts.slice(2).join('__')}` : toolName
}

export function mcpToolParts(toolName: string): { provider: string; operation: string } | null {
  if (!toolName.startsWith('mcp__')) {
    return null
  }
  const parts = toolName.split('__').filter((part) => part !== '')
  return parts.length >= 3 ? { provider: parts[1], operation: parts.slice(2).join('__') } : null
}

export interface ArgEntry {
  name: string
  text: string
}

export interface DiffEdit {
  source: DiffSource
  replaceAll: boolean
}

export type PermissionBody =
  | { kind: 'command'; command: string; description: string | null; extras: ArgEntry[] }
  | { kind: 'diff'; edits: DiffEdit[]; extras: ArgEntry[] }
  | { kind: 'write'; filePath: string; content: string; extras: ArgEntry[] }
  | { kind: 'url'; url: string; prompt: string | null; extras: ArgEntry[] }
  | { kind: 'args'; entries: ArgEntry[] }
  | { kind: 'json'; text: string }

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit'])
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell'])
const URL_TOOLS = new Set(['WebFetch'])

function argText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  return JSON.stringify(value, null, 2) ?? String(value)
}

function entriesOf(input: Record<string, unknown>, skip: ReadonlySet<string> = new Set()): ArgEntry[] {
  return Object.entries(input)
    .filter(([name]) => !skip.has(name))
    .map(([name, value]) => ({ name, text: argText(value) }))
}

function linesOf(text: string): string[] {
  if (text === '') {
    return []
  }
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

function hunkOf(oldText: string, newText: string) {
  const oldLines = linesOf(oldText)
  const newLines = linesOf(newText)
  return {
    oldStart: 1,
    oldLines: oldLines.length,
    newStart: 1,
    newLines: newLines.length,
    lines: [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)],
  }
}

const DIFF_SHOWN = new Set([
  'file_path',
  'notebook_path',
  'old_string',
  'new_string',
  'edits',
  'replace_all',
])

interface EditPair {
  oldText: string
  newText: string
  replaceAll: boolean
}

function diffBody(toolName: string, input: Record<string, unknown>): PermissionBody | null {
  if (!EDIT_TOOLS.has(toolName)) {
    return null
  }
  const filePath = asString(input.file_path) ?? asString(input.notebook_path) ?? ''
  const pairs: EditPair[] = []
  if (Array.isArray(input.edits)) {
    for (const entry of input.edits) {
      const record = asRecord(entry)
      const oldText = asString(record?.old_string)
      const newText = asString(record?.new_string)
      if (oldText === null || newText === null) {
        return null
      }
      pairs.push({ oldText, newText, replaceAll: record?.replace_all === true })
    }
  } else {
    const oldText = asString(input.old_string)
    const newText = asString(input.new_string)
    if (oldText !== null && newText !== null) {
      pairs.push({ oldText, newText, replaceAll: input.replace_all === true })
    }
  }
  if (pairs.length === 0) {
    return null
  }
  const edits: DiffEdit[] = []
  for (const pair of pairs) {
    const source = toDiffSource({
      filePath,
      originalFile: 'edit',
      structuredPatch: [hunkOf(pair.oldText, pair.newText)],
    })
    if (source === null) {
      return null
    }
    edits.push({ source, replaceAll: pair.replaceAll })
  }
  return { kind: 'diff', edits, extras: entriesOf(input, DIFF_SHOWN) }
}

const WRITE_SHOWN = new Set(['file_path', 'content'])

export function permissionBody(toolName: string, toolInput: unknown): PermissionBody {
  const input = asRecord(toolInput)
  if (input !== null) {
    const command = asString(input.command)
    if (command !== null && COMMAND_TOOLS.has(toolName)) {
      return {
        kind: 'command',
        command,
        description: asString(input.description),
        extras: entriesOf(input, new Set(['command', 'description'])),
      }
    }
    if (toolName === 'Write') {
      const content = asString(input.content)
      const filePath = asString(input.file_path)
      if (content !== null && filePath !== null) {
        return { kind: 'write', filePath, content, extras: entriesOf(input, WRITE_SHOWN) }
      }
    }
    const diff = diffBody(toolName, input)
    if (diff !== null) {
      return diff
    }
    const url = asString(input.url)
    if (url !== null && URL_TOOLS.has(toolName)) {
      return {
        kind: 'url',
        url,
        prompt: asString(input.prompt),
        extras: entriesOf(input, new Set(['url', 'prompt'])),
      }
    }
    return { kind: 'args', entries: entriesOf(input) }
  }
  return { kind: 'json', text: JSON.stringify(toolInput ?? null, null, 2) }
}

const DESTINATIONS: Record<string, string> = {
  session: 'このセッションの間',
  localSettings: 'このプロジェクト（自分用の設定）',
  projectSettings: 'このプロジェクト（共有の設定）',
  userSettings: 'すべてのプロジェクト',
  cliArg: 'この起動の間',
}

export interface SuggestionView {
  label: string
  detail: string | null
}

function summarizeJson(value: unknown): string {
  const text = JSON.stringify(value) ?? ''
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

function ruleText(rule: unknown): string | null {
  const record = asRecord(rule)
  const toolName = asString(record?.toolName)
  if (record === null || toolName === null) {
    return null
  }
  const content = asString(record.ruleContent)
  return content === null || content === '' ? toolName : `${toolName}(${content})`
}

export function suggestionView(suggestion: unknown): SuggestionView {
  const record = asRecord(suggestion)
  const destinationKey = asString(record?.destination)
  const destination =
    destinationKey === null ? null : (DESTINATIONS[destinationKey] ?? destinationKey)
  const withDestination = (head: string) => (destination === null ? head : `${head}（${destination}）`)
  if (record === null) {
    return { label: '許可（候補）', detail: summarizeJson(suggestion) }
  }
  const type = asString(record.type)
  if (type === 'addRules' && record.behavior !== 'deny') {
    const rules = Array.isArray(record.rules)
      ? record.rules.map(ruleText).filter((text): text is string => text !== null)
      : []
    return { label: withDestination('許可'), detail: rules.length > 0 ? rules.join('、') : null }
  }
  if (type === 'setMode') {
    const mode = asString(record.mode)
    return {
      label: withDestination('許可して権限モードを変える'),
      detail: mode === null ? null : `権限モード：${permissionModeInfo(mode).label}`,
    }
  }
  if (type === 'addDirectories') {
    const directories = Array.isArray(record.directories)
      ? record.directories.filter((entry): entry is string => typeof entry === 'string')
      : []
    return {
      label: withDestination('許可して作業フォルダを足す'),
      detail: directories.length > 0 ? directories.join('、') : null,
    }
  }
  return { label: withDestination('許可'), detail: summarizeJson(suggestion) }
}

export function planTextOf(prompt: PendingPrompt): string {
  const plan = asRecord(prompt.tool_input)?.plan
  return typeof plan === 'string' ? plan : ''
}

export function suggestionsOf(prompt: PendingPrompt): unknown[] {
  return Array.isArray(prompt.suggestions) ? prompt.suggestions : []
}
