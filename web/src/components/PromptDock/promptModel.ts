import type { DecisionIcon } from '@/components/DecisionCard/DecisionCard'
import { commandName } from '@/lib/commandRisk'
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
  localSettings: 'この PJT でずっと',
  projectSettings: 'この PJT でずっと',
  userSettings: 'この PC でずっと',
  cliArg: 'この起動の間',
}

const RULE_LABELS: Record<string, string> = {
  session: 'このセッションの間は聞かない',
  localSettings: 'この PJT ではもう聞かない',
  projectSettings: 'この PJT ではもう聞かない',
  userSettings: 'この PC ではもう聞かない',
  cliArg: 'この起動の間は聞かない',
}

const ASK_LABELS: Record<string, string> = {
  session: 'このセッションの間は毎回聞く',
  localSettings: 'この PJT では毎回聞く',
  projectSettings: 'この PJT では毎回聞く',
  userSettings: 'この PC では毎回聞く',
  cliArg: 'この起動の間は毎回聞く',
}

export interface SuggestionView {
  label: string
  code: string | null
  tail: string | null
}

function summarizeJson(value: unknown): string {
  const text = JSON.stringify(value) ?? ''
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

interface Rule {
  toolName: string
  content: string
}

function ruleOf(rule: unknown): Rule | null {
  const record = asRecord(rule)
  const toolName = asString(record?.toolName)
  if (record === null || toolName === null) {
    return null
  }
  return { toolName, content: asString(record.ruleContent) ?? '' }
}

function rulesView(rules: Rule[]): { code: string | null; tail: string | null } {
  if (rules.length === 0) {
    return { code: null, tail: null }
  }
  if (rules.length > 1) {
    return { code: rules.map(({ toolName, content }) => (content === '' ? toolName : `${toolName} ${content}`)).join('、'), tail: null }
  }
  const [{ toolName, content }] = rules
  if (content === '') {
    return { code: displayToolName(toolName), tail: 'の全部' }
  }
  if (COMMAND_TOOLS.has(toolName)) {
    return content.endsWith(':*')
      ? { code: content.slice(0, -2), tail: 'で始まる命令' }
      : { code: content, tail: 'という命令' }
  }
  if (toolName === 'WebFetch' && content.startsWith('domain:')) {
    return { code: content.slice('domain:'.length), tail: 'の読み取り' }
  }
  if (toolName === 'Skill') {
    return { code: content, tail: 'というスキル' }
  }
  return { code: `${toolName} ${content}`, tail: null }
}

export function suggestionView(suggestion: unknown): SuggestionView {
  const record = asRecord(suggestion)
  const destination = asString(record?.destination)
  const scope = destination === null ? null : (Object.hasOwn(DESTINATIONS, destination) ? DESTINATIONS[destination] : destination)
  if (record === null) {
    return { label: '候補のとおりに許可', code: summarizeJson(suggestion), tail: scope }
  }
  const type = asString(record.type)
  if (type === 'addRules' && record.behavior !== 'deny') {
    const rules = Array.isArray(record.rules)
      ? record.rules.map(ruleOf).filter((rule): rule is Rule => rule !== null)
      : []
    const [labels, fallback] =
      record.behavior === 'ask' ? [ASK_LABELS, '次から毎回聞く'] : [RULE_LABELS, '次から聞かない']
    const label = (destination === null ? undefined : labels[destination]) ?? fallback
    return { label, ...rulesView(rules) }
  }
  if (type === 'setMode') {
    const mode = asString(record.mode)
    const label = mode === null
      ? '権限モードを変えて許可'
      : mode === 'acceptEdits'
        ? '書き換えを自動で許可'
        : `権限モードを「${permissionModeInfo(mode).label}」にして許可`
    return { label, code: null, tail: scope }
  }
  const tail = scope === null ? null : `・${scope}`
  if (type === 'addDirectories') {
    const directories = Array.isArray(record.directories)
      ? record.directories.filter((entry): entry is string => typeof entry === 'string')
      : []
    return directories.length > 0
      ? { label: '作業フォルダを足して許可', code: directories.join('、'), tail }
      : { label: '作業フォルダを足して許可', code: null, tail: scope }
  }
  return { label: '候補のとおりに許可', code: summarizeJson(suggestion), tail }
}

export interface DiffLine {
  mark: ' ' | '+' | '-'
  number: number | null
  text: string
}

export function diffLinesOf(edit: DiffEdit): DiffLine[] {
  const changes = edit.source.hunks.flatMap((hunk) => hunk.changes)
  const before = changes.filter((change) => change.type !== 'insert').map((change) => change.content)
  const after = changes.filter((change) => change.type !== 'delete').map((change) => change.content)
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
  const row = (mark: DiffLine['mark']) => (text: string): DiffLine => ({ mark, number: null, text })
  return [
    ...before.slice(0, head).map(row(' ')),
    ...before.slice(head, before.length - tail).map(row('-')),
    ...after.slice(head, after.length - tail).map(row('+')),
    ...before.slice(before.length - tail).map(row(' ')),
  ]
}

export interface CardHead {
  icon: DecisionIcon
  kind: string
  detail: string[]
  title: string
  path: string | null
  shown: string | null
}

interface KnownTool {
  icon: DecisionIcon
  kind: string
  title: string
  detail?: string
  names?: Record<string, string>
}

const KNOWN_TOOLS: Record<string, KnownTool> = {
  Skill: { icon: 'list', kind: 'スキルの実行', title: 'skill', names: { args: '渡す言葉' } },
  Agent: { icon: 'tool', kind: 'サブエージェントの起動', title: 'description', detail: 'subagent_type', names: { prompt: '頼む内容', model: 'モデル' } },
  Task: { icon: 'tool', kind: 'サブエージェントの起動', title: 'description', detail: 'subagent_type', names: { prompt: '頼む内容', model: 'モデル' } },
  Grep: { icon: 'search', kind: 'ファイルの中身の検索', title: 'pattern', names: { path: '場所', glob: '対象' } },
  Glob: { icon: 'search', kind: 'ファイルの検索', title: 'pattern', names: { path: '場所' } },
  SendMessage: { icon: 'tool', kind: 'メッセージの送信', title: 'summary', names: { to: '宛先', message: '本文' } },
}

export function argsWithoutHead(prompt: PendingPrompt, head: CardHead, entries: readonly ArgEntry[]): ArgEntry[] {
  const known = Object.hasOwn(KNOWN_TOOLS, prompt.tool_name) ? KNOWN_TOOLS[prompt.tool_name] : undefined
  return entries
    .filter(({ name }) => name !== head.shown && (head.shown === null || name !== known?.detail))
    .map((entry) => ({ ...entry, name: known?.names && Object.hasOwn(known.names, entry.name) ? known.names[entry.name] : entry.name }))
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter((part) => part !== '').pop() ?? path
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

export function cardHead(prompt: PendingPrompt): CardHead {
  const input = asRecord(prompt.tool_input)
  const name = prompt.tool_name
  const detail: string[] = []
  const done = (icon: DecisionIcon, kind: string, title: string, path: string | null = null, shown: string | null = null): CardHead => {
    if (prompt.subagent) {
      detail.push('サブエージェント')
      if (prompt.agent_type && prompt.agent_type !== 'general-purpose') detail.push(prompt.agent_type)
    }
    return { icon, kind, detail, title, path, shown }
  }
  if (COMMAND_TOOLS.has(name)) {
    const description = asString(input?.description)
    const head = commandName(asString(input?.command) ?? '')
    return done('command', 'コマンドの実行', description || (head ? `${head} を実行する` : 'コマンドを実行する'))
  }
  const filePath = asString(input?.file_path) ?? asString(input?.notebook_path)
  if (EDIT_TOOLS.has(name) && filePath !== null) {
    detail.push(`${Array.isArray(input?.edits) ? input.edits.length : 1}か所`)
    return done('file', 'ファイルの書き換え', baseName(filePath), filePath)
  }
  if (name === 'Write' && filePath !== null) {
    return done('file', 'ファイルの書き込み', baseName(filePath), filePath)
  }
  if (name === 'Read' && filePath !== null) {
    return done('file', 'ファイルの読み取り', baseName(filePath), filePath, 'file_path')
  }
  const url = asString(input?.url)
  if (URL_TOOLS.has(name) && url !== null) {
    return done('web', 'ウェブページの読み取り', hostOf(url))
  }
  const query = asString(input?.query)
  if (name === 'WebSearch' && query !== null) {
    return done('search', 'ウェブ検索', query, null, 'query')
  }
  const known = Object.hasOwn(KNOWN_TOOLS, name) ? KNOWN_TOOLS[name] : undefined
  const title = known && asString(input?.[known.title])
  if (known && title) {
    const extra = known.detail ? asString(input?.[known.detail]) : null
    if (extra) detail.push(extra)
    return done(known.icon, known.kind, title, null, known.title)
  }
  const mcp = mcpToolParts(name)
  if (mcp) {
    detail.push(mcp.provider)
    return done('plug', '外部の道具', mcp.operation)
  }
  return done('tool', '道具の実行', name)
}

export function planTextOf(prompt: PendingPrompt): string {
  const plan = asRecord(prompt.tool_input)?.plan
  return typeof plan === 'string' ? plan : ''
}

export function suggestionsOf(prompt: PendingPrompt): unknown[] {
  return Array.isArray(prompt.suggestions) ? prompt.suggestions : []
}
