import type { RelayKeyName, RelaySpan } from '@/lib/protocol'

export interface RelayOption {
  name: string
  detail: string
  number: number | null
  current: boolean
  checked: boolean | null
  pick: string
  line: number
}

export type RelayBlock = { kind: 'prose'; text: string } | { kind: 'mono'; start: number; end: number }

export interface RelayAction {
  key: RelayKeyName
  keyLabel: string
  label: string
  stays?: true
  verb?: string
}

export interface RelaySlider {
  levels: string[]
  current: number
  ends: [string, string] | null
}

export interface RelayAside {
  earlier: string[]
  question: string
  answer: string[]
}

export interface RelayTaskField {
  name: string
  at: number
  from: number
  rows: string[]
}

export interface RelayTask {
  titleLine: number
  indent: number
  fields: RelayTaskField[]
  labelled: boolean
  output: { start: number; end: number }
}

export interface ParsedRelay {
  task: RelayTask | null
  aside: RelayAside | null
  lines: string[]
  offset: number
  history: { start: number; end: number } | null
  title: string | null
  titleLine: number | null
  tabs: string[] | null
  before: RelayBlock[]
  options: RelayOption[]
  cursor: number
  cursorLine: number
  checkbox: boolean
  search: boolean
  entry: number
  slider: RelaySlider | null
  pressable: number[]
  scrolls: boolean
  above: number
  below: number
  moreAbove: boolean
  moreBelow: boolean
  after: RelayBlock[]
  adjust: { label: string } | null
  actions: RelayAction[]
  movement: string[]
  heading: boolean
  valued: boolean
}

const BOUNDARY = /^\s*▔{10,}/u
const DIALOG_RULE = /^\s*─{40,}\s*$/u
const SEPARATOR = /^\s*[─╌▔━]{10,}\s*$/u
const MORE = /^\s*([↑↓])\s+(\d+)\s+more(?:\s+lines?)?\s*$/u
const HIDDEN_IN_FOOTER = /[↑↓]\s*\d+\s+more(?:\s+lines?)?/gu
const CHORD = /^ctrl\+[a-z]\s+(?!to\s)/u
const NUMBERED = /^(\s*)(?:([❯›▶>*│↓↑])\s*)?((?:\d{1,2}[.)．）、:]|\[\d{1,2}\])\s+)(\S.*)$/u
const CURSOR = /^\s*[❯›▶]\s+\S/u
const TEXT_START = /^\s*(?:[❯›▶↓↑]\s+)?(?:✔\s+|\[[ ✔x×]\]\s+)?/u
const ADJUST = /^\s*(.*\S)\s+←\/→\s+to\s+adjust\s*$/u
const FOOTER_PART =
  /^(↑\/↓|←\/→|[↑↓←→]|esc|enter|space|tab\/arrow keys|shift\+tab|tab|backspace|delete|ctrl\+[a-z]|[a-z/?])\s+to(\s|$)/iu
const TAB_STRIP = /^←.*→$/u
const BOXED = /[│┃┌└├╭╰⌕▲▔█▌]/u
const TITLE_LIMIT = 70
const TRACK = /[─▲]{5,}/u
const SWITCH = /^(\S(?:.*?\S)?)\s{2,}(\S+)$/u
const COLUMNS = /\S {2,}\S/u
const CURSOR_PREFIX = /^\s*(?:[❯›▶]\s+)?/u
const INDENTED_CURSOR = /^\s+❯/u
const ENDING_VERBS = new Set(['confirm', 'save', 'select', 'resume', 'submit', 'apply'])
const HEADED = /^↓\s+to\s+navigate\b/iu
const ENTRY = /^\s*>(?:\s|$)/u
export const TASK_STATES = 'running|completed|done|failed|killed|stopped'
const TASK_STATUS = new RegExp(`^\\s*Status:\\s+(?:${TASK_STATES})\\b`, 'u')
const TASK_FIELD = /^(\s*)([^\s:][^:]{0,40}):\s+(\S.*)$/u
const TASK_OUTPUT = /^\s*(?:Output|No output yet)\s*$/u
const TASK_BACK = /(?:^|·)\s*←\s+to\s+go back\b/iu
const TASK_SECTION = /^\s*(?:Progress|Prompt)\s*$/u
const TASK_HEAD_LINES = 3
export const CHECKED = /^\[[✔x×]\]\s+/u
export const TASK_MARK = /^[●✔✘✗×]\s+/u
export const UNCHECKED = /^\[ \]\s+/u
const ROW_MARK = /^(?:\p{S}|\[(?:[ ✔x×]|[^\]\s][^\]]+)\])\s/u

const ACTION_LABELS: Record<string, string> = {
  navigate: '移動',
  adjust: '調整',
  switch: '切り替え',
  'switch tabs': 'タブを切り替え',
  save: '既定として保存',
  'use this session only': 'この会話だけで使う',
  cancel: 'やめる',
  close: '閉じる',
  select: '決める',
  confirm: '決める',
  continue: '進む',
  view: '開く',
  resume: '再開する',
  preview: '中身を見る',
  'go back': '戻る',
  search: '探す',
  'reject all': 'すべて断る',
  amend: '書き足す',
  'show all projects': '全部の案件を出す',
  'only show current branch': '今のブランチだけ',
  'show all worktrees': '全部の作業ツリー',
  rename: '名前を変える',
  archive: 'しまう',
  clear: '検索を消す',
  toggle: '切り替える',
  'switch tab': 'タブを切り替え',
  exit: '終わる',
  back: '戻る',
  change: '変える',
  open: '開く',
  expand: '開く',
  collapse: '畳む',
  edit: '直す',
  delete: '消す',
  submit: '送る',
  apply: '反映する',
  filter: '絞り込む',
  scroll: 'スクロール',
  sort: '並べ替える',
  add: '足す',
  copy: 'コピー',
  stop: '止める',
  fork: '会話を分ける',
  browse: '前の質問を見る',
  'clear history': '質問の履歴を消す',
}

const STAYING = new Set(['clear', 'go back', 'back'])

const KEY_LABELS: Record<string, string> = {
  esc: 'Esc',
  enter: 'Enter',
  space: 'Space',
  tab: 'Tab',
  'shift+tab': 'Shift+Tab',
  backspace: 'Backspace',
  delete: 'Delete',
}

export function pickOf(line: string): string {
  return line.trim().replace(/^[❯›▶↓↑>]\s*/u, '')
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length
}

function textColumn(line: string): number {
  return TEXT_START.exec(line)![0].length
}

interface Numbered {
  column: number
  cursor: boolean
  number: number
  rest: string
}

function numberedRow(line: string): Numbered | null {
  const match = NUMBERED.exec(line)
  if (!match) return null
  const [whole, indent, mark = '', head, rest] = match
  const strong = mark !== '' && '❯›▶'.includes(mark)
  const weak = mark !== '' && '>*│'.includes(mark) && indent !== ''
  if (mark !== '' && '>*│'.includes(mark) && indent === '') return null
  return {
    column: whole.length - head.length - rest.length,
    cursor: strong || weak,
    number: Number(head.replace(/\D/g, '')),
    rest,
  }
}

interface Range {
  lines: string[]
  end: number
  skip: ReadonlySet<number>
}

function isGap(range: Range, at: number): boolean {
  const line = range.lines[at]
  return line.trim() === '' || SEPARATOR.test(line) || range.skip.has(at)
}

function numberedMembers(range: Range, anchor: number, column: number): number[] {
  const sibling = (at: number) => {
    const row = numberedRow(range.lines[at])
    return row !== null && Math.abs(row.column - column) <= 1
  }
  const continuation = (at: number) => indentOf(range.lines[at]) > column && numberedRow(range.lines[at]) === null
  const members = [anchor]
  let held: number[] = []
  for (let at = anchor - 1; at >= 0; at -= 1) {
    if (isGap(range, at)) continue
    if (sibling(at)) {
      members.push(at, ...held)
      held = []
    } else if (continuation(at)) {
      held.push(at)
    } else {
      break
    }
  }
  let broken = false
  for (let at = anchor + 1; at < range.end; at += 1) {
    if (isGap(range, at)) {
      broken = true
    } else if (sibling(at)) {
      members.push(at)
      broken = false
    } else if (!broken && continuation(at)) {
      members.push(at)
    } else {
      break
    }
  }
  return members.sort((a, b) => a - b)
}

function nameAndFlags(raw: string) {
  let name = raw
  const box = /^\[([ ✔x×])\]\s*/u.exec(name)
  if (box) name = name.slice(box[0].length)
  const current = name.includes('✔')
  name = name.replace(/\s*✔\s*/gu, ' ').trim()
  return { name, current, checked: box ? box[1] !== ' ' : null }
}

function numberedOptions(range: Range, members: number[]): RelayOption[] {
  const options: RelayOption[] = []
  for (const at of members) {
    const row = numberedRow(range.lines[at])
    if (row) {
      const [head, ...tail] = row.rest.split(/\s{2,}/u)
      options.push({ ...nameAndFlags(head), detail: tail.join(' '), number: row.number, pick: pickOf(range.lines[at]), line: at })
    } else if (options.length > 0) {
      const last = options[options.length - 1]
      last.detail = joinText(last.detail, range.lines[at].trim().replace(/\s{2,}/gu, ' '))
    }
  }
  return options
}

function joinText(left: string, right: string): string {
  if (left === '') return right
  return /[\u2e80-\u{10ffff}]$/u.test(left) ? `${left}${right}` : `${left} ${right}`
}

function plainOptions(range: Range, anchor: number): RelayOption[] {
  const column = textColumn(range.lines[anchor])
  const fits = (at: number) => textColumn(range.lines[at]) >= column
  const blocks: number[][] = []
  let block: number[] = []
  for (let at = 0; at <= range.end; at += 1) {
    if (at === range.end || isGap(range, at)) {
      if (block.length > 0) blocks.push(block)
      block = []
    } else {
      block.push(at)
    }
  }
  const home = blocks.findIndex((lines) => lines.includes(anchor))
  if (home < 0) return []
  const own = blocks[home]
  let top = own.indexOf(anchor)
  let bottom = top
  while (top > 0 && fits(own[top - 1])) top -= 1
  while (bottom + 1 < own.length && fits(own[bottom + 1])) bottom += 1
  const chosen = [own.slice(top, bottom + 1)]
  const whole = (lines: number[]) => lines.every(fits) && textColumn(range.lines[lines[0]]) === column
  if (top === 0) {
    for (let at = home - 1; at >= 0 && whole(blocks[at]); at -= 1) chosen.unshift(blocks[at])
  }
  if (bottom === own.length - 1) {
    for (let at = home + 1; at < blocks.length && whole(blocks[at]); at += 1) chosen.push(blocks[at])
  }
  const table = chosen.flat().some((at) => /\S\s{2,}\S/u.test(range.lines[at].slice(textColumn(range.lines[at]))))
  if (table) return []

  const grouped =
    chosen.length > 1 &&
    chosen.some((lines) => lines.length > 1) &&
    chosen.every((lines) => lines.length > 1 || pickOf(range.lines[lines[0]]) === '(current)')
  const options: RelayOption[] = []
  const start = (at: number) => {
    const line = range.lines[at]
    const raw = pickOf(line)
    options.push({ ...nameAndFlags(raw), detail: '', number: null, pick: raw, line: at })
  }
  for (const lines of chosen) {
    lines.forEach((at, index) => {
      const first = grouped ? index === 0 : textColumn(range.lines[at]) === column
      if (first) {
        start(at)
      } else if (options.length > 0) {
        const last = options[options.length - 1]
        last.detail = joinText(last.detail, range.lines[at].trim())
      }
    })
  }
  return options.length < 2 ? [] : options
}

function findOptions(range: Range): { options: RelayOption[]; cursorLine: number } {
  let cursorLine = -1
  let lastNumbered = -1
  for (let at = 0; at < range.end; at += 1) {
    if (range.skip.has(at)) continue
    const row = numberedRow(range.lines[at])
    if (row) lastNumbered = at
    if (row?.cursor || (!row && CURSOR.test(range.lines[at]))) cursorLine = at
  }
  const anchor = cursorLine >= 0 ? cursorLine : lastNumbered
  if (anchor < 0) return { options: [], cursorLine }
  const row = numberedRow(range.lines[anchor])
  if (!row) return { options: plainOptions(range, anchor), cursorLine }
  const options = numberedOptions(range, numberedMembers(range, anchor, row.column))
  return { options: cursorLine < 0 && options.length < 2 ? [] : options, cursorLine }
}

interface SliderRead {
  slider: RelaySlider
  from: number
  to: number
  toggle: RelayAction | null
}

function readSlider(lines: string[], end: number): SliderRead | null {
  for (let at = 0; at < end; at += 1) {
    const track = TRACK.exec(lines[at])
    if (!track || !track[0].includes('▲')) continue
    let below = at + 1
    while (below < end && lines[below].trim() === '') below += 1
    if (below >= end) return null
    const left = track.index
    const right = left + track[0].length
    const words = [...lines[below].matchAll(/\S+/gu)].filter((word) => word.index >= left - 1 && word.index < right)
    if (words.length < 2 || lines[below].slice(0, left).trim() !== '' || lines[at].slice(0, left).trim() !== '') {
      return null
    }
    const state = lines[at].slice(right).trim()
    const press = lines[below].slice(right).trim()
    const switched = SWITCH.exec(state)
    let toggle: RelayAction | null = null
    if (switched && press.toLowerCase() === 'tab to toggle') {
      toggle = { key: 'tab', keyLabel: 'Tab', label: `${switched[1]} を切り替える（いま ${switched[2]}）` }
    } else if (state !== '' || press !== '') {
      return null
    }
    const marker = left + track[0].indexOf('▲')
    const distance = (word: RegExpExecArray) => Math.abs(word.index + (word[0].length - 1) / 2 - marker)
    const current = words.reduce((best, word, index) => (distance(word) < distance(words[best]) ? index : best), 0)
    let above = at - 1
    while (above >= 0 && lines[above].trim() === '') above -= 1
    const ends = above >= 0 ? lines[above].trim().split(/\s{2,}/u) : []
    return {
      slider: {
        levels: words.map((word) => word[0]),
        current,
        ends: ends.length === 2 ? [ends[0], ends[1]] : null,
      },
      from: ends.length === 2 ? above : at,
      to: below + 1,
      toggle,
    }
  }
  return null
}

function pressableLines(range: Range, cursorLine: number): number[] {
  const { lines, end } = range
  const bare = (line: string) => CURSOR_PREFIX.exec(line)![0].length
  const start = bare(lines[cursorLine])
  if (ROW_MARK.test(lines[cursorLine].slice(start))) {
    return lines.flatMap((line, at) =>
      at < end && !range.skip.has(at) && bare(line) === start && ROW_MARK.test(line.slice(start)) ? [at] : [],
    )
  }
  const column = textColumn(lines[cursorLine])
  let top = cursorLine
  let bottom = cursorLine
  while (top > 0 && !isGap(range, top - 1)) top -= 1
  while (bottom + 1 < end && !isGap(range, bottom + 1)) bottom += 1
  const rows = new Set<number>()
  let warned = false
  for (let at = top; at <= bottom; at += 1) {
    if (textColumn(lines[at]) !== column || lines[at].includes('⌕')) continue
    const table = COLUMNS.test(lines[at].slice(column))
    if (lines[at].trimStart().startsWith('⚠')) {
      warned = true
      continue
    }
    if (warned && !table) continue
    warned = false
    rows.add(at)
  }
  for (let at = 0; at < end; at += 1) {
    if (!range.skip.has(at) && CURSOR.test(lines[at]) && !lines[at].includes('⌕')) rows.add(at)
  }
  return [...rows].sort((a, b) => a - b)
}

const ASIDE = /^ {2}\/btw (.+)$/u

function readAside(lines: string[], end: number): RelayAside | null {
  const asked: string[] = []
  while (asked.length < end) {
    const question = ASIDE.exec(lines[asked.length])
    if (!question) break
    asked.push(question[1].trim())
  }
  const body = lines.slice(asked.length, end)
  if (asked.length === 0 || !body.every((line) => line.trim() === '' || line.startsWith('    '))) return null
  while (body.length > 0 && body[0].trim() === '') body.shift()
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
  return { earlier: asked.slice(0, -1), question: asked[asked.length - 1], answer: body.map((line) => line.slice(4).trimEnd()) }
}

const LONE_FOOTER = /^\s*esc\s+to\s+(?:close|cancel|exit)\s*$/iu

function footerStart(lines: string[]): number {
  const footerLine = (line: string) => line.trim().split(/\s+·\s+/u).some((part) => FOOTER_PART.test(part))
  let start = lines.length
  while (start > 0 && lines[start - 1].trim() !== '' && footerLine(lines[start - 1])) start -= 1
  return start
}

function readFooter(footer: string, structured: boolean, checkbox: boolean, adjustRow: boolean) {
  const actions: RelayAction[] = []
  const movement: string[] = []
  let adjust: { label: string } | null = null
  for (const part of footer.replace(HIDDEN_IN_FOOTER, '').split(/\s+·\s+/u)) {
    if (CHORD.test(part.trim().toLowerCase())) continue
    const match = /^(.+?)\s+to\s+(.+)$/iu.exec(part.trim())
    if (!match) {
      if (part.trim() !== '') movement.push(part.trim())
      continue
    }
    const [, keys, does] = match
    const lower = keys.toLowerCase()
    if (lower === 'type') {
      movement.push('文字を打つと探せる')
      continue
    }
    const label = Object.hasOwn(ACTION_LABELS, does.toLowerCase()) ? ACTION_LABELS[does.toLowerCase()] : does
    if (lower === 'enter/space' && does === 'close') continue
    if (keys === '←' && does === 'go back') {
      actions.push({ key: 'left', keyLabel: '←', label, stays: true })
      continue
    }
    if (/^[↑↓←→/]+$/u.test(keys) || lower === 'tab/arrow keys') {
      if (keys === '←/→' && (does === 'adjust' || does.startsWith('switch')) && !adjustRow) {
        adjust = { label: does === 'adjust' ? '左右で調整' : 'タブを切り替え' }
        continue
      }
      if (keys === '/') {
        actions.push({ key: 'text:/', keyLabel: '/', label })
        continue
      }
      if (structured || (keys === '←/→' && adjustRow)) continue
      const shown = lower === 'tab/arrow keys' ? 'Tab・矢印' : keys.replace('/', '')
      movement.push(`${shown} で${label}`)
      continue
    }
    const control = /^ctrl\+([a-z])$/u.exec(lower)
    if (control) {
      if (!'cdz'.includes(control[1])) {
        actions.push({ key: `ctrl+${control[1]}`, keyLabel: `Ctrl+${control[1].toUpperCase()}`, label })
      }
      continue
    }
    if (Object.hasOwn(KEY_LABELS, lower)) {
      const shown = lower === 'space' && checkbox ? '選ぶ・外す' : label
      const stays = lower === 'esc' && STAYING.has(does.toLowerCase())
      actions.push({
        key: lower as RelayKeyName,
        keyLabel: KEY_LABELS[lower],
        label: shown,
        verb: does.toLowerCase(),
        ...(stays && { stays }),
      })
      continue
    }
    if ([...keys].length === 1) {
      actions.push({ key: `text:${keys}`, keyLabel: keys, label })
      continue
    }
    movement.push(part.trim())
  }
  const rank = (key: RelayKeyName) => (key === 'enter' ? 0 : key === 'esc' ? 2 : 1)
  actions.sort((a, b) => rank(a.key) - rank(b.key))
  return { actions, movement, adjust }
}

function markStaying(actions: RelayAction[], picking: boolean) {
  const back = actions.some((action) => action.key === 'esc' && action.verb === 'go back')
  for (const action of actions) {
    if (action.key === 'space') action.stays = true
    if (action.key !== 'enter') continue
    const verb = action.verb ?? ''
    const choosing = verb === 'confirm' || verb === 'select'
    if (!ENDING_VERBS.has(verb) || (choosing && picking) || (verb === 'select' && back)) action.stays = true
  }
}

function trimRange(lines: string[], start: number, end: number): [number, number] | null {
  let from = start
  let to = end
  while (from < to && (lines[from].trim() === '' || SEPARATOR.test(lines[from]))) from += 1
  while (to > from && (lines[to - 1].trim() === '' || SEPARATOR.test(lines[to - 1]))) to -= 1
  return from < to ? [from, to] : null
}

function blocksOf(range: Range, start: number, end: number, structured: boolean, titleIndent = Infinity): RelayBlock[] {
  const blocks: RelayBlock[] = []
  const push = (from: number, to: number) => {
    const trimmed = trimRange(range.lines, from, to)
    if (!trimmed) return
    const rows = range.lines.slice(...trimmed)
    const code =
      !structured ||
      rows.every((row) => indentOf(row) > titleIndent) ||
      rows.some((row) => /\S {2,}\S/u.test(row.trim()) || /^\d+\s/u.test(row.trim()) || BOXED.test(row))
    blocks.push(
      code
        ? { kind: 'mono', start: trimmed[0], end: trimmed[1] }
        : { kind: 'prose', text: rows.reduce((text, row) => joinText(text, row.trim()), '') },
    )
  }
  let from = start
  for (let at = start; at < end; at += 1) {
    const cut = SEPARATOR.test(range.lines[at]) || range.skip.has(at) || (structured && range.lines[at].trim() === '')
    if (cut) {
      push(from, at)
      from = at + 1
    }
  }
  push(from, end)
  return blocks
}

function isGrey(color: string | null | undefined): boolean {
  const index = Number(color ?? NaN)
  return index === 8 || (index >= 232 && index <= 255)
}

function idleCursors(lines: string[], styled: RelaySpan[][] | null | undefined, offset: number): number[] {
  const rows = lines.flatMap((line, at) => (INDENTED_CURSOR.test(line) ? [at] : []))
  if (rows.length < 2) return []
  const idle = rows.filter((at) => {
    const mark = styled?.[offset + at]?.find((span) => span.t.includes('❯'))
    return mark !== undefined && (mark.d === true || isGrey(mark.fg))
  })
  return idle.length === rows.length - 1 ? idle : []
}

function windowUnderEcho(lines: string[]): number {
  const rule = lines.findLastIndex((line) => DIALOG_RULE.test(line))
  if (rule < 0 || lines.some((line) => INDENTED_CURSOR.test(line))) return 0
  const echoed = lines.slice(0, rule).some((line) => CURSOR.test(line))
  const below = lines.slice(rule + 1)
  if (!echoed || below.some((line) => CURSOR.test(line) || numberedRow(line))) return 0
  return trimRange(below, 0, footerStart(below)) ? rule + 1 : 0
}

function taskAt(lines: string[], end: number): RelayTask | null {
  const blank = (at: number) => at < end && lines[at].trim() === ''
  let at = 0
  while (blank(at)) at += 1
  const titleLine = at
  while (at < end && at - titleLine < TASK_HEAD_LINES && !blank(at) && !TASK_STATUS.test(lines[at])) at += 1
  if (at === titleLine || !blank(at)) return null
  const agent = at - titleLine > 1 && lines[at - 1].includes(' · ')
  while (blank(at)) at += 1
  let stop = end
  while (stop > at && lines[stop - 1].trim() === '') stop -= 1
  if (at >= end) return null
  const indent = indentOf(lines[at])
  if (agent && TASK_SECTION.test(lines[at])) {
    return { titleLine, indent, fields: [], labelled: false, output: { start: at, end: stop } }
  }
  if (!TASK_STATUS.test(lines[at])) return null
  const status = at
  const heading = lines.findIndex(
    (line, row) =>
      row > status && row < end && lines[row - 1].trim() === '' && indentOf(line) === indent && TASK_OUTPUT.test(line),
  )
  const fields: RelayTaskField[] = []
  for (let row = status; row < (heading < 0 ? end : heading); row += 1) {
    const found = TASK_FIELD.exec(lines[row])
    if (found && found[1].length === indent) {
      fields.push({ name: found[2], at: row, from: lines[row].length - found[3].length, rows: [found[3]] })
      continue
    }
    const last = fields[fields.length - 1]
    last.rows.push(lines[row].slice(Math.min(indentOf(lines[row]), last.from)))
  }
  const labelled = heading >= 0 && lines[heading].trim() === 'Output'
  let start = heading < 0 ? stop : labelled ? heading + 1 : heading
  while (start < stop && lines[start].trim() === '') start += 1
  return { titleLine, indent, fields, labelled, output: { start, end: stop } }
}

function readTaskDetail(all: string[]): ParsedRelay | null {
  let size = all.length
  while (size > 0 && all[size - 1].trim() === '') size -= 1
  const whole = all.slice(0, size)
  const footAt = footerStart(whole)
  const foot = whole.slice(footAt).map((line) => line.trim()).join(' ')
  if (!TASK_BACK.test(foot)) return null
  const heads = whole.flatMap((line, at) => (DIALOG_RULE.test(line) || BOUNDARY.test(line) ? [at + 1] : []))
  for (const offset of [0, ...heads]) {
    if (offset >= footAt) break
    const lines = whole.slice(offset)
    const task = taskAt(lines, footAt - offset)
    if (!task) continue
    const named = lines[task.titleLine].trim()
    const titled = named.length <= TITLE_LIMIT
    const footer = readFooter(foot, false, false, false)
    markStaying(footer.actions, false)
    return {
      task,
      aside: null,
      lines,
      offset,
      history: null,
      title: titled ? named.replace(/[:：]$/u, '') : null,
      titleLine: titled ? task.titleLine : null,
      tabs: null,
      before: [],
      options: [],
      cursor: -1,
      cursorLine: -1,
      checkbox: false,
      search: false,
      entry: -1,
      slider: null,
      pressable: [],
      scrolls: !/[↑↓]|arrow keys/iu.test(foot),
      above: 0,
      below: 0,
      moreAbove: false,
      moreBelow: false,
      after: [],
      adjust: footer.adjust,
      actions: footer.actions,
      movement: footer.movement,
      heading: false,
      valued: false,
    }
  }
  return null
}

function startsAside(all: string[]): boolean {
  let size = all.length
  while (size > 0 && all[size - 1].trim() === '') size -= 1
  const whole = all.slice(0, size)
  return readAside(whole, footerStart(whole)) !== null
}

export function parseRelayScreen(text: string, styled?: RelaySpan[][] | null): ParsedRelay {
  const all = text.replace(/\r/g, '').split('\n')
  const detail = readTaskDetail(all)
  if (detail) return detail
  const offset = startsAside(all) ? 0 : Math.max(all.findLastIndex((line) => BOUNDARY.test(line)) + 1, windowUnderEcho(all))
  const shown = all.slice(offset)
  while (shown.length > 0 && shown[shown.length - 1].trim() === '') shown.pop()
  const idle = idleCursors(shown, styled, offset)
  const lines = shown.map((line, at) => (idle.includes(at) ? line.replace('❯', ' ') : line))

  const end = footerStart(lines)
  const skip = new Set<number>()
  const lone = end === lines.length ? lines.findIndex((line) => LONE_FOOTER.test(line)) : -1
  if (lone >= 0) skip.add(lone)
  let above = 0
  let below = 0
  let adjustLabel: string | null = null
  for (let at = 0; at < end; at += 1) {
    const more = MORE.exec(lines[at])
    if (more) {
      skip.add(at)
      if (more[1] === '↑') above = Number(more[2])
      else below = Number(more[2])
      continue
    }
    const adjust = ADJUST.exec(lines[at])
    if (adjust) {
      skip.add(at)
      adjustLabel = adjust[1]
    }
  }

  const range: Range = { lines, end, skip }
  const aside = readAside(lines, lone >= 0 ? lone : end)
  const found = aside ? null : readSlider(lines, end)
  const { options, cursorLine } = found || aside ? { options: [], cursorLine: -1 } : findOptions(range)
  const listStart = found ? found.from : options.length > 0 ? options[0].line : end
  let listEnd = found ? found.to : listStart
  if (options.length > 0) {
    const { line: last, number, detail } = options[options.length - 1]
    const column = indentOf(lines[last])
    const described = number === null && detail !== ''
    const belongs = (at: number) =>
      indentOf(lines[at]) > column || (described && textColumn(lines[at]) >= textColumn(lines[last]))
    listEnd = last + 1
    while (listEnd < end && !isGap(range, listEnd) && belongs(listEnd)) listEnd += 1
  }

  const rule = offset > 0 || options.length === 0 || found
    ? -1
    : lines.slice(0, listStart).findLastIndex((line) => DIALOG_RULE.test(line))
  const top = rule + 1
  const history = rule > 0 && trimRange(lines, 0, rule) ? { start: 0, end: rule } : null

  let titleLine: number | null = null
  let title: string | null = null
  let tabs: string[] | null = null
  for (let at = top; at < listStart; at += 1) {
    const line = lines[at].trim()
    if (isGap(range, at) || TAB_STRIP.test(line)) continue
    const parts = line.split(/\s{2,}/u)
    if (CURSOR.test(lines[at]) || numberedRow(lines[at]) || (parts.length < 3 && line.length > TITLE_LIMIT)) break
    titleLine = at
    if (parts.length >= 3) {
      title = parts[0]
      tabs = parts.slice(1)
    } else {
      title = line.replace(/[:：]$/u, '')
    }
    break
  }

  const structured = options.length > 0 || found !== null
  let before: RelayBlock[]
  if (titleLine === null) {
    before = blocksOf(range, top, listStart, structured)
  } else {
    before = [...blocksOf(range, top, titleLine, structured), ...blocksOf(range, titleLine + 1, listStart, structured, indentOf(lines[titleLine]))]
  }
  const after = blocksOf(range, listEnd, end, structured)

  const checkbox = options.length > 0 && options.every((option) => option.checked !== null)
  const foot = (lone >= 0 ? [lines[lone]] : lines.slice(end)).map((line) => line.trim()).join(' ')
  const footer = readFooter(foot, structured, checkbox, adjustLabel !== null)
  if (found) {
    footer.adjust = null
    if (found.toggle) {
      const escape = footer.actions.findIndex((action) => action.key === 'esc')
      footer.actions.splice(escape < 0 ? footer.actions.length : escape, 0, found.toggle)
    }
  }
  const twoCursors = lines.filter((line) => INDENTED_CURSOR.test(line)).length > 1
  const pressable =
    structured || cursorLine < 0 || twoCursors
      ? []
      : [...new Set([...pressableLines(range, cursorLine), ...idle])]
          .filter((at) => at !== titleLine)
          .sort((a, b) => a - b)
  const cursor = options.findIndex((option) => option.line === cursorLine)
  const entries = lines.slice(top, end).flatMap((line, at) => (ENTRY.test(line) ? [top + at] : []))
  const entry =
    !structured && entries.length === 1 && footer.actions.some((action) => action.key === 'enter') ? entries[0] : -1
  const valued =
    !structured &&
    lines.slice(0, end).some((line, at) => (pressable.includes(at) || CURSOR.test(line)) && COLUMNS.test(line.replace(CURSOR_PREFIX, '').trim()))
  markStaying(footer.actions, valued || tabs !== null)

  return {
    task: null,
    aside,
    lines: shown,
    offset,
    history,
    title,
    titleLine,
    tabs,
    before,
    options,
    cursor,
    cursorLine,
    checkbox,
    search: lines.slice(0, listStart).some((line) => line.includes('⌕')),
    entry,
    slider: found?.slider ?? null,
    pressable,
    scrolls:
      options.length === 0 &&
      found === null &&
      cursorLine < 0 &&
      !/[↑↓]|arrow keys/iu.test(lines.slice(end).join(' ')),
    above,
    below,
    moreAbove: above > 0 || options.some((option) => /^\s*↑/u.test(lines[option.line])),
    moreBelow: below > 0 || options.some((option) => /^\s*↓/u.test(lines[option.line])),
    after,
    adjust: adjustLabel !== null ? { label: adjustLabel } : footer.adjust,
    actions: footer.actions,
    movement: footer.movement,
    heading: HEADED.test(foot) && !foot.includes('↑/↓'),
    valued,
  }
}

export function enterEnds(screen: ParsedRelay): boolean {
  return screen.actions.some((action) => action.key === 'enter' && action.stays !== true)
}

export function closesWindow(
  screen: ParsedRelay,
  key: RelayKeyName,
  { whole, searching, byNumber }: { whole: boolean; searching: boolean; byNumber: boolean },
): boolean {
  const ends = whole || enterEnds(screen)
  if (key === 'enter' || key.startsWith('decide@')) return ends
  if (key === 'esc') return !screen.actions.some((action) => action.key === 'esc' && action.stays)
  if (key === 'text:s' || key.startsWith('session@')) return !searching && screen.actions.some((action) => action.key === 'text:s')
  return byNumber && ends && /^[1-9]$/u.test(key)
}

export function hasNumberedOptions(text: string): boolean {
  return parseRelayScreen(text).options.some((option) => option.number !== null)
}

export function spansOfLine(
  screen: ParsedRelay,
  styled: RelaySpan[][] | null | undefined,
  at: number,
): RelaySpan[] | null {
  const spans = styled?.[screen.offset + at]
  if (!spans) return null
  return spans.map((span) => span.t).join('').trimEnd() === screen.lines[at].trimEnd() ? spans : null
}
