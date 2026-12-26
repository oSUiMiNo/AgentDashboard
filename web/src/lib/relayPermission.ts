import { languageOf } from '@/lib/highlight'
import type { ParsedRelay, RelayOption } from '@/lib/relayScreen'

export type RelayDiffMark = ' ' | '+' | '-'

export interface RelayDiffLine {
  mark: RelayDiffMark
  number: number | null
  text: string
}

export type RelayBody =
  | { kind: 'code'; text: string; lang: string | null }
  | { kind: 'diff'; lines: RelayDiffLine[] }
  | { kind: 'pairs'; pairs: [string, string][] }
  | { kind: 'args'; args: RelayArg[] }
  | { kind: 'text'; text: string }
  | null

export interface RelayArg {
  name: string
  value: string
  long: boolean
}

export interface RelayDecision {
  kind: 'command' | 'edit' | 'write' | 'fetch' | 'mcp' | 'search' | 'read' | 'skill' | 'other'
  about: string | null
  tool: string | null
  agentType: string | null
  heading: string | null
  server: string | null
  body: RelayBody
  hiddenLines: number
  reason: string[]
  autoDenySeconds: number | null
  yes: RelayOption
  yesSubs: RelayOption[]
  no: RelayOption
}

export interface SubChoice {
  icon: 'loop' | 'check'
  label: string
  code?: string
  tail?: string
}

const QUESTION = /^\s*Do you want\b/u
const HEAD_RULE = /^\s*─{40,}\s*$/u
const DASH = /^\s*╌{10,}\s*$/u
const WIDTH_RULE = /^\s*[─╌]{10,}\s*$/u
const PILLAR = /^\s{0,2}│ ?/u
const MARGIN = /^ /u
const MORE_LINES = /[↑↓]\s*(\d+)\s+more\s+lines?/gu
const HIDDEN_ROW = /^\s*[↑↓]\s*\d+\s+more\b.*$/u
const AUTO_DENY = /automatically\s+block\s+this\s+request\s+in\s+(?:(\d+):(\d{2})|(\d+)\s*s\b)/iu
const MCP = /^(.+?)\s+\u2014\s+(.+?)\s+Tool:\s*\(MCP\)$/u
const ABOUT = /^\s*About the .+ Tool:\s*$/u
const ARG = /^ ([A-Za-z_][\w.-]*):(?:\s+(.*))?$/u
const BARRED = /^\s*\u2502 ?/u
const SEARCH = /^Claude wants to search the web for:\s*(.+)$/u
const DOMAINS = /only allowing domains:\s*(.+?)\)\s*$/u
const SKILL = /^Use skill "(.+)"\?$/u
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u

export function widthOf(text: string): number {
  let width = 0
  for (const char of text) width += WIDE.test(char) ? 2 : 1
  return width
}

interface Row {
  raw: string
  text: string
}

export function rowOf(line: string): Row {
  return { raw: line.trimEnd(), text: (PILLAR.test(line) ? line.replace(PILLAR, '') : line.replace(MARGIN, '')).trimEnd() }
}

function joined(previous: Row, next: Row, width: number): string | null {
  if (previous.text === '' || next.text === '' || /^(\s{2}|\t)/u.test(next.text)) return null
  const spaced = next.text.startsWith(' ')
  const word = /\S+/u.exec(next.text)![0]
  const first = [...next.text.trimStart()][0]
  const need = WIDE.test(first) ? 2 : (spaced ? 0 : 1) + widthOf(word)
  const limit = width - 1
  if (widthOf(previous.raw) + need <= limit) return null
  const last = [...previous.text].at(-1)!
  return spaced || WIDE.test(first) || WIDE.test(last) || widthOf(previous.raw) >= limit ? '' : ' '
}

export function unwrapped(rows: Row[], width: number): string[] {
  const lines: string[] = []
  rows.forEach((row, at) => {
    const glue = at > 0 ? joined(rows[at - 1], row, width) : null
    if (glue === null) lines.push(row.text)
    else lines[lines.length - 1] += `${glue}${row.text}`
  })
  return lines
}

function trimmed(lines: string[]): string[] {
  let from = 0
  let to = lines.length
  while (from < to && lines[from].trim() === '') from += 1
  while (to > from && lines[to - 1].trim() === '') to -= 1
  return lines.slice(from, to)
}

function codeBody(rows: Row[], width: number, lang: string | null): RelayBody {
  const lines = trimmed(unwrapped(rows, width))
  return lines.length === 0 ? null : { kind: 'code', text: lines.join('\n'), lang }
}

function numberedBody(rows: Row[], width: number, kind: 'edit' | 'write', lang: string | null): RelayBody {
  const pattern = kind === 'edit' ? /^\s*(\d+)(?:\s([ +-])(.*))?$/u : /^\s*(\d+)(?:\s(.*))?$/u
  const lines: RelayDiffLine[] = []
  for (const row of rows) {
    if (row.text.trim() === '') continue
    const match = pattern.exec(row.text)
    if (match) {
      lines.push(
        kind === 'edit'
          ? { number: Number(match[1]), mark: (match[2] ?? ' ') as RelayDiffMark, text: match[3] ?? '' }
          : { number: Number(match[1]), mark: ' ', text: match[2] ?? '' },
      )
    } else if (lines.length > 0 && row.text.trim() !== '...') {
      const last = lines[lines.length - 1]
      last.text += row.text.trim()
    } else {
      lines.push({ number: null, mark: ' ', text: row.text.trim() })
    }
  }
  if (lines.every((line) => line.number === null)) return codeBody(rows, width, lang)
  return kind === 'edit' ? { kind: 'diff', lines } : { kind: 'code', text: lines.map((line) => line.text).join('\n'), lang }
}

function pairsBody(rows: Row[], width: number): RelayBody {
  const pairs: [string, string][] = []
  for (const line of trimmed(unwrapped(rows, width))) {
    const match = /^([A-Za-z_][\w-]*):\s+(.*)$/u.exec(line)
    if (match) pairs.push([match[1], match[2]])
    else if (pairs.length > 0) pairs[pairs.length - 1][1] += ` ${line.trim()}`
    else return codeBody(rows, width, null)
  }
  return pairs.length === 0 ? null : { kind: 'pairs', pairs }
}

function argsOf(lines: string[], width: number): RelayBody {
  const found: { name: string; value: string; rows: Row[] }[] = []
  for (const line of lines) {
    const arg = ARG.exec(line)
    const last = found[found.length - 1]
    if (arg) found.push({ name: arg[1], value: (arg[2] ?? '').trim(), rows: [] })
    else if (last && BARRED.test(line)) last.rows.push({ raw: line.trimEnd(), text: line.replace(BARRED, '').trimEnd() })
    else if (last && line.trim() !== '') last.value = `${last.value} ${line.trim()}`
  }
  if (found.length === 0) return codeBody(lines.map(rowOf), width, null)
  const args = found.map(({ name, value, rows }) =>
    rows.length > 0
      ? { name, value: trimmed(unwrapped(rows, width - 4)).join('\n'), long: true }
      : { name, value: /^".*"$/u.test(value) ? value.slice(1, -1) : value, long: false },
  )
  return { kind: 'args', args }
}

function kindOf(tool: string | null, question: string, description: string): RelayDecision['kind'] {
  if (MCP.test(description)) return 'mcp'
  if (SEARCH.test(description)) return 'search'
  if (tool !== null && /^Read file\b/u.test(tool)) return 'read'
  if (tool !== null && SKILL.test(tool)) return 'skill'
  if (tool !== null) {
    if (/^(Bash|PowerShell) command/u.test(tool)) return 'command'
    if (/^(Edit (file|notebook)|Update file)/u.test(tool)) return 'edit'
    if (/^(Create|Write|Overwrite) file/u.test(tool)) return 'write'
    if (/^(Fetch|Web ?Fetch)/u.test(tool)) return 'fetch'
    return 'other'
  }
  if (/make this edit to/u.test(question)) return 'edit'
  if (/want to (create|overwrite)\b/u.test(question)) return 'write'
  if (/fetch this content/u.test(question)) return 'fetch'
  return 'other'
}

function hostOf(text: string): string | null {
  try {
    return new URL(text).host || null
  } catch {
    return null
  }
}

function domainsBody(rows: Row[], width: number): RelayBody {
  const domains = DOMAINS.exec(trimmed(unwrapped(rows, width)).join(' '))?.[1]
  return domains === undefined ? null : { kind: 'pairs', pairs: [['探す先', domains]] }
}

export function readPermissionDialog(screen: ParsedRelay): RelayDecision | null {
  const { lines, options } = screen
  if (options.length < 2) return null
  const yes = options.find((option) => /^Yes\b/u.test(option.name))
  const no = options.find((option) => /^No\b/u.test(option.name))
  if (!yes || !no) return null
  const question = lines.slice(0, options[0].line).findLastIndex((line) => QUESTION.test(line))
  if (question < 0) return null
  const head = lines.slice(0, question).findLastIndex((line) => HEAD_RULE.test(line))
  const rules = lines.filter((line) => WIDTH_RULE.test(line)).map((line) => widthOf(line.trimEnd()))
  const width = rules.length > 0 ? Math.max(...rules) : Infinity
  const dashes = lines.flatMap((line, at) => (at > head && at < question && DASH.test(line) ? [at] : []))

  const header = head >= 0 ? (lines[head + 1] ?? '').trim() : ''
  const tool = header === '' ? null : header.split(/\s{2,}|\s+·\s+/u)[0]
  const agentType = /·\s*from\s+(?:the\s+)?(.+?)\s+agent\b/u.exec(header)?.[1] ?? null
  const afterHeader = head >= 0 ? head + 2 : 0
  let described = afterHeader
  while (described < question && lines[described].trim() !== '' && !DASH.test(lines[described])) described += 1
  const description =
    head >= 0 ? trimmed(unwrapped(lines.slice(afterHeader, described).map(rowOf), width)).join(' ').trim() : ''

  let body: [number, number]
  let tail: [number, number] = [question, question]
  if (dashes.length >= 2) {
    body = [dashes[dashes.length - 2] + 1, dashes[dashes.length - 1]]
    tail = [dashes[dashes.length - 1] + 1, question]
  } else if (dashes.length === 1 && head < 0) {
    body = [0, dashes[0]]
    tail = [dashes[0] + 1, question]
  } else {
    body = [dashes.length === 1 ? dashes[0] + 1 : head >= 0 ? described : 0, question]
  }
  const about = lines.findIndex((line, at) => at > head && at < question && ABOUT.test(line))
  const server = MCP.exec(description)
  if (server && about >= 0) {
    if (dashes.length < 2) body = [body[0], about]
    tail = [dashes.length < 2 ? question : tail[0], about]
  }
  const rowsIn = ([from, to]: [number, number]) =>
    lines
      .slice(from, to)
      .filter((line) => !HIDDEN_ROW.test(line) && !DASH.test(line))
      .map(rowOf)

  const hiddenLines = lines
    .flatMap((line) => [...line.matchAll(MORE_LINES)])
    .reduce((sum, match) => sum + Number(match[1]), 0)

  const tailRows = rowsIn(tail)
  const warned = tailRows.findIndex((row) => row.text.trimStart().startsWith('\u26A0') || AUTO_DENY.test(row.text))
  const reasonRows = warned < 0 ? tailRows : tailRows.slice(0, warned)
  const reason = unwrapped(server ? reasonRows.filter((row) => row.text.trim() !== '') : reasonRows, width)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const denied = AUTO_DENY.exec(lines.slice(head + 1, question).join(' '))
  const autoDenySeconds = denied
    ? denied[3] !== undefined
      ? Number(denied[3])
      : Number(denied[1]) * 60 + Number(denied[2])
    : null

  const asked = lines[question].trim()
  const kind = kindOf(tool, asked, description)
  const rows = rowsIn(body)
  const file =
    description !== ''
      ? description
      : (/(?:make this edit to|want to (?:create|overwrite))\s+(.+?)\?\s*$/u.exec(asked)?.[1] ?? '')
  const lang = kind === 'edit' || kind === 'write' ? languageOf(file) : null

  let content: RelayBody
  if (kind === 'command') content = codeBody(rows, width, 'shell')
  else if (kind === 'edit' || kind === 'write') content = numberedBody(rows, width, kind, lang)
  else if (kind === 'fetch') content = pairsBody(rows, width)
  else if (kind === 'mcp') content = dashes.length >= 2 ? argsOf(lines.slice(...body), width) : null
  else if (kind === 'search') content = domainsBody(rows, width)
  else if (kind === 'read') content = null
  else if (kind === 'skill') {
    const text = trimmed(unwrapped(rows, width)).join('\n').trim()
    content = text === '' ? null : { kind: 'text', text }
  } else content = codeBody(rows, width, null)

  let heading: string | null = description === '' ? null : description
  if (kind === 'edit' || kind === 'write') heading = file === '' ? null : file
  if (kind === 'fetch') {
    const url = content?.kind === 'pairs' ? content.pairs.find(([key]) => key === 'url')?.[1] : undefined
    heading = /fetch content from (\S+)/u.exec(description)?.[1] ?? (url ? hostOf(url) : null) ?? heading
  }

  if (kind === 'mcp') heading = server![2]
  if (kind === 'search') heading = SEARCH.exec(description)![1]
  if (kind === 'skill') heading = SKILL.exec(tool!)![1]
  if (kind === 'read') {
    const read = trimmed(unwrapped(rows, width)).join('').trim()
    heading = /^Read\((.+)\)$/u.exec(read)?.[1] ?? (read || null)
  }
  const aboutText =
    server && about >= 0
      ? trimmed(unwrapped(lines.slice(about + 1, question).map(rowOf), width)).join('\n').trim() || null
      : null

  return {
    kind,
    about: aboutText,
    tool,
    agentType,
    heading,
    server: kind === 'mcp' ? server![1] : null,
    body: content,
    hiddenLines,
    reason,
    autoDenySeconds,
    yes,
    yesSubs: options.filter((option) => option !== yes && option !== no),
    no,
  }
}

export function optionWords(option: RelayOption): string {
  return [option.name, option.detail]
    .filter((part) => part !== '')
    .join(' ')
    .replace(/\s*\(shift\+tab\)/giu, '')
    .trim()
}

export function subChoiceOf(option: RelayOption, command: string | null): SubChoice {
  const words = optionWords(option)
  const forever = /don(?:'|’)t ask again for:?\s*(.+)$/iu.exec(words)
  if (forever) {
    let target = forever[1].trim()
    let scope = ''
    if (/\s+for this session$/iu.test(target)) {
      target = target.replace(/\s+for this session$/iu, '')
      scope = 'このセッションの間'
    }
    const folder = /^(.*?)\s+(?:commands?\s+)?in\s+((?:~|\/)\S.*|~)$/u.exec(target)
    if (folder) {
      target = folder[1]
      scope = 'このフォルダの中'
    }
    const cut = /(?::\*|\s\*|\*|…|\.{3})$/u
    const prefixed =
      command !== null &&
      (cut.test(target) ||
        /\s-$/u.test(target) ||
        (command.trim() !== target && command.split('\n').some((line) => line.trim().startsWith(`${target} `))))
    target = target.replace(cut, '')
    return {
      icon: 'loop',
      label: scope === 'このセッションの間' ? 'このセッションの間は聞かない' : scope === 'このフォルダの中' ? 'このフォルダではもう聞かない' : '次から聞かない',
      code: target,
      ...(prefixed ? { tail: 'で始まる命令' } : {}),
    }
  }
  const reading = /allow reading from\s+(.+?)\s+(during this session|from this project)$/iu.exec(words)
  if (reading) {
    const session = reading[2].toLowerCase() === 'during this session'
    return { icon: 'loop', label: session ? 'このセッションの間は許可' : 'この PJT では許可', code: reading[1], tail: 'の読み取り' }
  }
  if (/switch to auto mode/iu.test(words)) return { icon: 'check', label: '自動モードに切り替えて許可' }
  if (/switch to accept edits|allow all edits/iu.test(words)) {
    return { icon: 'loop', label: '書き換えを自動で許可', tail: 'このセッションの間' }
  }
  return { icon: 'check', label: words.replace(/^Yes,\s*(?:and\s+)?/iu, '') }
}
