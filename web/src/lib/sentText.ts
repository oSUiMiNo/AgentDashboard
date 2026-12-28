import { hasSentMarks } from '@/lib/inlineImages'

const IMAGE_MARK = /\[Image #\d+\]/gu
const LEADING = /^(?:\s|\[Image #\d+\])*/u
const ONLY_EDGE = /^(?:\s|\[Image #\d+\])*$/u
const OMITTED = /…（\d+バイトを省略）$/u
const CUT_MARK = /\[(?:I(?:m(?:a(?:g(?:e(?: (?:#\d*)?)?)?)?)?)?)?$/u
const CUT_AT_BYTES = 63 * 1024

function matchesAroundMarks(recorded: string, sent: string, cut: boolean): boolean {
  const marks = new Map([...recorded.matchAll(IMAGE_MARK)].map((found) => [found.index, found[0]]))
  const leading = LEADING.exec(recorded)![0].length
  const seen = new Set<number>()
  const pending: [number, number][] = [[0, 0]]
  const visit = (at: number, from: number) => {
    const key = at * (sent.length + 1) + from
    if (seen.has(key)) return
    seen.add(key)
    pending.push([at, from])
  }
  while (pending.length > 0) {
    const [at, from] = pending.pop()!
    if (cut ? at === recorded.length : from === sent.length && ONLY_EDGE.test(recorded.slice(at))) return true
    const mark = marks.get(at)
    if (mark !== undefined) {
      const after = at + mark.length
      if (sent.startsWith(mark, from)) visit(after, from + mark.length)
      visit(after, from)
      if (recorded[after] === ' ') visit(after + 1, from)
      continue
    }
    if (from === 0 && at < leading) visit(at + 1, from)
    if (from < sent.length && recorded[at] === sent[from]) visit(at + 1, from + 1)
  }
  return false
}

const markCount = (text: string) => text.match(IMAGE_MARK)?.length ?? 0

export function mayBeCut(plain: string): boolean {
  return plain.length * 3 > CUT_AT_BYTES && new TextEncoder().encode(plain).length > CUT_AT_BYTES
}

export function sameSentText(recorded: string, sent: string, images?: number): boolean {
  const omitted = OMITTED.exec(recorded)
  if (images !== undefined) {
    if (images > 0 && omitted === null && markCount(recorded) === 0) return false
    if (images === 0 && markCount(recorded) > markCount(sent)) return false
  }
  if (recorded === sent) return true
  if (omitted !== null) {
    return matchesAroundMarks(recorded.slice(0, omitted.index).replace(CUT_MARK, ''), sent.trim(), true)
  }
  return hasSentMarks(recorded) && matchesAroundMarks(recorded, sent.trim(), false)
}
