import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const CSS = readFileSync(resolve(process.cwd(), 'src/promptDock.css'), 'utf8')
const INDEX = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

describe('応答の台の動き', () => {
  it('下から入る動きは 180ms', () => {
    expect(CSS).toMatch(/\.prompt-dock \{[^}]*animation: prompt-dock-in 180ms/)
  })

  it('動きを減らす設定では、動かさずに出す', () => {
    expect(CSS).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.prompt-dock \{\s*animation: none;/,
    )
  })

  it('面を薄めて重ねる opacity を使わない（DESIGN.md §47）', () => {
    expect(CSS).not.toMatch(/opacity\s*:/)
  })

  it('index.css から読み込まれている', () => {
    expect(INDEX).toContain("@import './promptDock.css';")
  })
})
