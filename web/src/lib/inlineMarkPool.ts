import { FIRST_MARK, LAST_MARK } from '@/lib/inlineImages'

const 印の数 = LAST_MARK - FIRST_MARK + 1
const 使用中 = new Set<string>()
let 次の番 = 0

export const 頁の名 = [...crypto.getRandomValues(new Uint32Array(4))].map((part) => part.toString(36)).join('-')

export function takeInlineMark(avoid: string): string | null {
  for (let step = 0; step < 印の数; step += 1) {
    const 番 = (次の番 + step) % 印の数
    const mark = String.fromCodePoint(FIRST_MARK + 番)
    if (使用中.has(mark) || avoid.includes(mark)) continue
    使用中.add(mark)
    次の番 = (番 + 1) % 印の数
    return mark
  }
  return null
}

export function freeInlineMark(mark: string): void {
  使用中.delete(mark)
}
