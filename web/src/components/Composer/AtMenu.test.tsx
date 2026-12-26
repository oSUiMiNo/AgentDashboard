import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AtCandidate } from '@/lib/atCandidates'
import { AtMenu, visibleStart } from './AtMenu'
import { MAX_VISIBLE } from './SlashMenu'
import { moveMouse } from '@/test/mouse'

const 候補 = (path: string, isDir = false): AtCandidate => {
  const clean = path.replace(/\/$/, '')
  const slash = clean.lastIndexOf('/')
  return {
    path,
    name: clean.slice(slash + 1),
    dir: slash < 0 ? '' : clean.slice(0, slash + 1),
    isDir,
  }
}

function 描く(over: Partial<Parameters<typeof AtMenu>[0]> = {}) {
  const props = {
    candidates: [候補('web/', true), 候補('web/src/main.ts'), 候補('README.md')],
    selected: null,
    partial: false,
    onPick: vi.fn(),
    onHover: vi.fn(),
    ...over,
  }
  render(<AtMenu {...props} />)
  return props
}

describe('@ の候補の一覧', () => {
  it('名前を出し、フォルダには末尾の / と種類を添える', () => {
    描く()
    expect(screen.getByText('web/')).toBeInTheDocument()
    expect(screen.getByText('フォルダ')).toBeInTheDocument()
    expect(screen.getAllByText('ファイル')).toHaveLength(2)
  })

  it('入れる先のフォルダを2行目に出す。直下なら出さない', () => {
    描く()
    expect(screen.getByText('web/')).toBeInTheDocument()
    const rows = screen.getAllByRole('option')
    expect(rows[1]!.textContent).toContain('main.ts')
    expect(rows[1]!.textContent).toContain('web/src/')
    expect(rows[2]!.textContent).toBe('README.mdファイル')
  })

  it('選ばれている行にだけ印が付く（肯定と否定を対で）', () => {
    描く({ selected: 1 })
    const rows = screen.getAllByRole('option')
    expect(rows[1]).toHaveAttribute('data-selected', 'true')
    expect(rows[0]).not.toHaveAttribute('data-selected')
    expect(rows[2]).not.toHaveAttribute('data-selected')
  })

  it('どれも選ばれていなければ、印はどこにも付かない', () => {
    描く({ selected: null })
    expect(screen.getAllByRole('option').some((row) => row.hasAttribute('data-selected'))).toBe(false)
  })

  it('押すと、その候補で onPick が呼ばれる（焦点を奪わない mousedown）', () => {
    const props = 描く()
    const row = screen.getAllByRole('option')[1]!
    const notPrevented = fireEvent.mouseDown(row)
    expect(notPrevented, 'mousedown の既定（焦点移動）を止めている').toBe(false)
    expect(props.onPick).toHaveBeenCalledWith(props.candidates[1])
  })

  it('載せた行で onHover が呼ばれる', () => {
    const props = 描く()
    moveMouse(screen.getAllByRole('option')[2]!, 4)
    expect(props.onHover).toHaveBeenCalledWith(2)
  })

  it('8行までしか出さず、溢れたぶんの数を言う', () => {
    const many = Array.from({ length: MAX_VISIBLE + 3 }, (_, i) => 候補(`f${i}.ts`))
    描く({ candidates: many })
    expect(screen.getAllByRole('option')).toHaveLength(MAX_VISIBLE)
    expect(screen.getByTestId('at-menu-more')).toHaveTextContent('ほか 3 件')
  })

  it('溢れず探し切っていれば、足元の注記は出ない', () => {
    描く()
    expect(screen.queryByTestId('at-menu-more')).toBeNull()
    expect(screen.queryByTestId('at-menu-partial')).toBeNull()
  })

  it('探しきれていないときは、そう言う', () => {
    描く({ partial: true })
    expect(screen.getByTestId('at-menu-partial')).toBeInTheDocument()
  })

  it('行は指で押せる床（48px）を持つクラスで描く', () => {
    描く()
    for (const row of screen.getAllByRole('option')) {
      expect(row.className).toContain('min-h-12')
    }
  })

  it('裏の文字が透けないよう、地は不透明に塗る（opacity を使わない）', () => {
    描く()
    const menu = screen.getByTestId('at-menu')
    expect(menu.style.background).toContain('--color-popover')
    expect(menu.className).not.toMatch(/opacity/)
  })
})

describe('低い画面（レビュー対応 C7）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('入力欄の上に残った高さに合わせて一覧の高さを抑え、一覧の中でスクロールできる', () => {
    const anchor = document.createElement('div')
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({ top: 220, bottom: 260, left: 0, right: 0, width: 0, height: 40, x: 0, y: 220, toJSON: () => ({}) })
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(anchor)
    描く({ candidates: Array.from({ length: 12 }, (_, i) => 候補(`f${i}.md`)) })
    const menu = screen.getByTestId('at-menu')
    expect(menu.style.maxHeight).toBe('216px')
    expect(screen.getByRole('listbox').className).toContain('overflow-y-auto')
  })

  it('キーで選んだ行を見える所へ運ぶ', () => {
    const scroll = vi.fn()
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(scroll)
    描く({ candidates: Array.from({ length: 12 }, (_, i) => 候補(`f${i}.md`)), selected: 5 })
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
  })
})

describe('選んでいるパスは必ず見える（レビュー2回目 C3）', () => {
  const 十一 = Array.from({ length: 11 }, (_, i) => 候補(`f${i}.ts`))

  it('表示の外にある行を選んでいても、その行が見える範囲へ動き、その行に選択の印が付く', () => {
    描く({ candidates: 十一, selected: 9 })
    const rows = screen.getAllByRole('option')
    expect(rows).toHaveLength(MAX_VISIBLE)
    const marked = rows.filter((row) => row.hasAttribute('data-selected'))
    expect(marked).toHaveLength(1)
    expect(marked[0]).toHaveAttribute('data-value', 'f9.ts')
  })

  it('範囲が動いても、行を指す onHover の番号は候補全体の中の番号', () => {
    const props = 描く({ candidates: 十一, selected: 10 })
    const rows = screen.getAllByRole('option')
    moveMouse(rows[rows.length - 1]!, 4)
    expect(props.onHover).toHaveBeenCalledWith(10)
  })

  it('選びが無ければ先頭から。範囲の計算は端を越えない', () => {
    expect(visibleStart(3, null, 11)).toBe(0)
    expect(visibleStart(0, 8, 11)).toBe(1)
    expect(visibleStart(3, 4, 11)).toBe(3)
    expect(visibleStart(3, 1, 11)).toBe(1)
    expect(visibleStart(9, 10, 11)).toBe(3)
  })
})

describe('入力欄が伸びたら高さを測り直す（レビュー2回目 C5）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('入力欄の器の大きさが変わったら、候補の上限の高さを残りの高さに合わせ直す。残りが96pxより小さいときも、残りを超えない', () => {
    let top = 220
    const anchor = document.createElement('div')
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(
      () => ({ top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) }),
    )
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(anchor)
    const callbacks: ResizeObserverCallback[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    描く({ candidates: Array.from({ length: 12 }, (_, i) => 候補(`f${i}.md`)) })
    const menu = screen.getByTestId('at-menu')
    expect(menu.style.maxHeight).toBe('216px')
    top = 60
    act(() => {
      for (const callback of callbacks) callback([], {} as ResizeObserver)
    })
    expect(menu.style.maxHeight).toBe('56px')
    top = -62
    act(() => {
      for (const callback of callbacks) callback([], {} as ResizeObserver)
    })
    expect(menu.style.maxHeight).toBe('0px')
  })
})
