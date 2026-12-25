import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const CARD = readFileSync(resolve(process.cwd(), 'src/decisionCard.css'), 'utf8')
const DOCK = readFileSync(resolve(process.cwd(), 'src/promptDock.css'), 'utf8')
const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

describe('確認のカードの動き', () => {
  it('下から入る動きは 180ms で、動かすのは transform と clip-path だけ', () => {
    expect(CARD).toMatch(/\.decision-card \{[^}]*animation: decision-in 180ms/)
    const frames = /@keyframes decision-in \{([\s\S]*?)\n\}/.exec(CARD)?.[1] ?? ''
    expect(frames).toContain('clip-path')
    expect(frames).not.toContain('opacity')
  })

  it('動きを減らす設定では、動かさずに出す', () => {
    expect(CARD).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none;/)
  })

  it('面を薄めて重ねる opacity を使わない（DESIGN.md §47）', () => {
    expect(CARD).not.toMatch(/opacity\s*:/)
    expect(DOCK).not.toMatch(/opacity\s*:/)
  })

  it('index.css から読み込まれている', () => {
    expect(INDEX).toContain("@import './decisionCard.css';")
    expect(INDEX).toContain("@import './promptDock.css';")
  })
})
