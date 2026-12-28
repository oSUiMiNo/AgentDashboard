import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { StateMark } from './StateMark'
import { STATE_WORD, type PjtTabState } from './tabState'

const css = readFileSync(resolve(process.cwd(), 'src/stateMark.css'), 'utf8')
const states = Object.keys(STATE_WORD) as PjtTabState[]

afterEach(cleanup)

describe('PJT の状態の印', () => {
  it.each(states)('%s：字は読み上げだけに残し、画面には絵を出す', (state) => {
    const { container } = render(<StateMark state={state} />)
    expect(screen.getByText(STATE_WORD[state])).toHaveClass('sr-only')
    const art = container.querySelector('.mark-art')
    expect(art).toHaveAttribute('aria-hidden', 'true')
    expect(art?.textContent).toBe('')
    expect(art?.querySelector('svg, .mark-ring')).not.toBeNull()
  })

  it('動く部品には、全部に動きの決まりがある', () => {
    for (const state of states) {
      const { container, unmount } = render(<StateMark state={state} />)
      for (const part of container.querySelectorAll('.mark-art > span')) {
        const rule = new RegExp(`\\.${part.className} \\{[^}]*animation: `)
        expect(css, part.className).toMatch(rule)
      }
      unmount()
    }
  })

  it('動かすのは、描き直しの要らない transform と opacity だけ', () => {
    const frames = [...css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)].map((one) => one[1])
    expect(frames.length).toBeGreaterThanOrEqual(8)
    const used = new Set(frames.flatMap((body) => [...body.matchAll(/^\s+([\w-]+):/gm)].map((one) => one[1])))
    expect([...used].sort()).toEqual(['animation-timing-function', 'opacity', 'transform'])
  })

  it('静けさの設定と、OS の「動きを減らす」で止まる', () => {
    expect(css).toMatch(/\[data-quiet\] \.mark-art \* \{\s*animation: none;/)
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.mark-art \* \{\s*animation: none;/)
  })
})
