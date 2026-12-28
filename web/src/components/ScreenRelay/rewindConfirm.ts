import { rowOf, unwrapped, widthOf } from '@/lib/relayPermission'
import type { ParsedRelay } from '@/lib/relayScreen'

export interface RewindOutcomeLine {
  text: string
  files?: string[]
  stat?: string
}

export interface RewindConfirm {
  quote: string
  when: string | null
  ago: { seconds: number; unit: number } | null
  outcomes: RewindOutcomeLine[]
  warning: { title: string; detail?: string } | null
}

const INTRO = /Restore to the point (?:before|after) you sent/u
const QUOTED = /^\s*\u2502 ?/u
const WHEN = /^\((\d+)([smhdw]) ago\)$/u
const UNITS: Record<string, string> = { s: '秒', m: '分', h: '時間', d: '日', w: '週間' }
const SECONDS: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 }
const SENTENCE = /(?<=\.)\s+(?=[A-Z])/u

function joinedParagraph(lines: string[], width: number): string[] {
  return unwrapped(lines.filter((line) => line.trim() !== '').map(rowOf), width)
    .join(' ')
    .split(SENTENCE)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '')
}

function filesOf(said: string): { files: string[] } | { count: string } {
  const counted = /^(\d+) files$/u.exec(said)
  if (counted) return { count: counted[1] }
  return {
    files: said
      .split(/,\s*(?:and\s+)?|\s+and\s+/u)
      .map((name) => name.replace(/^(\d+) other files?$/u, 'ほか$1個'))
      .filter((name) => name !== ''),
  }
}

function outcomeOf(sentence: string): RewindOutcomeLine {
  const conversation = /^The conversation goes back to (before|after) this message\.$/u.exec(sentence)
  if (conversation) return { text: `会話は、この発言の${conversation[1] === 'before' ? '前' : '後'}に戻ります` }
  if (sentence === 'The code will be unchanged.') return { text: 'ファイルは変わりません' }
  const restored = /^The code will be restored \+(\d+) -(\d+) in (.+?)\.$/u.exec(sentence)
  if (restored) {
    const [, added, removed, said] = restored
    const found = filesOf(said)
    const stat = `+${added} \u2212${removed}`
    return 'files' in found ? { text: 'ファイルを戻します', files: found.files, stat } : { text: `${found.count}個のファイルを戻します`, stat }
  }
  const summarized = /^Messages (after|before) this point will be summarized\.$/u.exec(sentence)
  if (summarized) return { text: `この${summarized[1] === 'after' ? '後' : '前'}のやり取りを、要約に置き換えます` }
  return { text: sentence }
}

function warningOf(sentences: string[]): RewindConfirm['warning'] {
  if (sentences.length === 0) return null
  const said = sentences.join(' ').replace(/^\u26A0\s*/u, '')
  if (/^Restored files go back whole/u.test(said)) {
    return { title: 'ファイルは丸ごと戻ります。後からの変更も消えます', detail: 'コマンドで変えたほかのファイルは戻りません' }
  }
  if (/^Rewinding does not affect files edited manually or via bash/u.test(said)) {
    return { title: 'コマンドや手で変えたファイルは戻りません' }
  }
  return { title: said }
}

export function readRewindConfirm(screen: ParsedRelay, text: string): RewindConfirm | null {
  if (screen.title !== 'Rewind') return null
  const { lines, options } = screen
  const intro = lines.findIndex((line) => INTRO.test(line))
  if (intro < 0) return null
  const width = Math.max(...text.split('\n').map((line) => widthOf(line.trimEnd())))
  let at = intro + 1
  while (at < lines.length && lines[at].trim() === '') at += 1
  const quoted: string[] = []
  while (at < lines.length && QUOTED.test(lines[at])) quoted.push(lines[at++])
  const rows = quoted.map((line) => ({ raw: line.trimEnd(), text: line.replace(QUOTED, '').trimEnd() }))
  const age = rows.length > 0 ? WHEN.exec(rows[rows.length - 1].text.trim()) : null
  if (age) rows.pop()
  const body = lines.slice(at, options.length > 0 ? options[0].line : lines.length).filter((line) => !/Summarizing\u2026|esc to cancel/u.test(line))
  const foot = lines.findIndex((line, index) => index > (options.at(-1)?.line ?? lines.length) && /\besc to\b/u.test(line))
  const after = options.length > 0 ? lines.slice(options[options.length - 1].line + 1, foot < 0 ? lines.length : foot) : []
  return {
    quote: unwrapped(rows, width - 4).join('\n').trim(),
    when: age ? `${age[1]}${UNITS[age[2]]}前` : null,
    ago: age ? { seconds: Number(age[1]) * SECONDS[age[2]], unit: SECONDS[age[2]] } : null,
    outcomes: joinedParagraph(body, width).map(outcomeOf),
    warning: warningOf(joinedParagraph(after, width)),
  }
}
