export interface SplitName {
  name: string
  note?: string
  recommended: boolean
}

const TRAILING = [/（([^（）]+)）$/u, /(?<=\s|[^\x20-\x7e])\(([^()]+)\)$/u]
const RECOMMENDED = /^(?:推奨|おすすめ|recommended)$/iu

export function splitName(name: string): SplitName {
  let rest = name.trim()
  let recommended = false
  const notes: string[] = []
  for (;;) {
    const found = TRAILING.map((pattern) => pattern.exec(rest)).find((match) => match !== null)
    if (!found) break
    const head = rest.slice(0, found.index).trim()
    if (head === '') break
    if (RECOMMENDED.test(found[1].trim())) recommended = true
    else notes.unshift(found[1].trim())
    rest = head
  }
  return notes.length === 0 ? { name: rest, recommended } : { name: rest, note: notes.join('・'), recommended }
}
