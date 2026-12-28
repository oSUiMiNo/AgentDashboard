import { hasSentMarks } from '@/lib/inlineImages'

const IMAGE_MARK = /\[Image #\d+\]/gu
const LEADING = /^(?:\s|\[Image #\d+\])*/u
const ONLY_EDGE = /^(?:\s|\[Image #\d+\])*$/u

function matchesAroundMarks(recorded: string, sent: string): boolean {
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
    if (from === sent.length && ONLY_EDGE.test(recorded.slice(at))) return true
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

export function sameSentText(recorded: string, sent: string): boolean {
  if (recorded === sent) return true
  return hasSentMarks(recorded) && matchesAroundMarks(recorded, sent.trim())
}
