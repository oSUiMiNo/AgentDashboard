import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  forgetSectionCollapse,
  SECTION_COLLAPSE_KEY,
  setSectionCollapsed,
  useSectionCollapse,
  type SectionScreen,
} from './sectionCollapse'

let got: Record<string, boolean> = {}
function Probe({ screen }: { screen: SectionScreen }) {
  got = useSectionCollapse(screen)
  return null
}

beforeEach(() => {
  localStorage.clear()
  forgetSectionCollapse()
})
afterEach(cleanup)

describe('区切りの畳みの覚え', () => {
  it('画面ごとに分けて覚え、読み込み直しても残る', () => {
    render(<Probe screen="home" />)
    act(() => setSectionCollapsed('home', 'g1', true))
    act(() => setSectionCollapsed('column', 'g1', false))
    expect(got).toEqual({ g1: true })
    act(() => forgetSectionCollapse())
    expect(got).toEqual({ g1: true })
    expect(JSON.parse(localStorage.getItem(SECTION_COLLAPSE_KEY) ?? '')).toEqual({
      home: { g1: true },
      column: { g1: false },
    })
  })

  it('ブラウザに覚えられなくても、この画面の畳みは2つとも残る', () => {
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    render(<Probe screen="home" />)
    act(() => setSectionCollapsed('home', 'g1', true))
    act(() => setSectionCollapsed('home', 'g2', true))
    refuse.mockRestore()
    expect(got).toEqual({ g1: true, g2: true })
  })

  it.each(['こわれた', 'null', '3', '{"home":5}', '{"home":{"g1":"yes"}}'])(
    '壊れた値・古い値（%s）でも落ちず、覚え無しになる',
    (raw) => {
      localStorage.setItem(SECTION_COLLAPSE_KEY, raw)
      forgetSectionCollapse()
      render(<Probe screen="home" />)
      expect(got).toEqual({})
    },
  )
})
