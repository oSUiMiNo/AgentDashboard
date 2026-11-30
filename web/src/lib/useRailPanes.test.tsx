import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRailPanes } from '@/lib/useRailPanes'
import { useSettingsStore } from '@/stores/settings'
import { settingsFixture } from '@/test/fixtures'

/**
 * レールの面の行き来（`useRailPanes`）。
 *
 * jsdom はレイアウトを持たないので、面とレールの左端は `getBoundingClientRect` を
 * 差し替えて作る（`lefts` が「いまのスクロール位置から見た各面の左端」）。
 */

function Rail({ titles }: { titles: string[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useRailPanes(ref)
  return (
    <div ref={ref} data-testid="rail">
      {titles.map((title, index) => (
        <div key={title} data-testid="pane" data-rail-pane="" data-rail-title={title}>
          {index === 1 && <input data-testid="field" />}
        </div>
      ))}
      <p data-testid="note">面ではない子</p>
    </div>
  )
}

function rect(left: number): DOMRect {
  return {
    left,
    right: left + 600,
    top: 0,
    bottom: 0,
    width: 600,
    height: 0,
    x: left,
    y: 0,
    toJSON: () => ({}),
  }
}

let lefts: number[]

function rail(): HTMLElement {
  return screen.getByTestId('rail')
}

function panes(): HTMLElement[] {
  return screen.getAllByTestId('pane')
}

function scrollTo() {
  return rail().scrollTo as unknown as ReturnType<typeof vi.fn>
}

function wire() {
  rail().scrollTo = vi.fn()
  vi.spyOn(rail(), 'getBoundingClientRect').mockReturnValue(rect(0))
  panes().forEach((pane, index) => {
    vi.spyOn(pane, 'getBoundingClientRect').mockImplementation(() => rect(lefts[index] ?? 0))
  })
}

const TITLES = ['ファイル', 'セッション', 'メモ']

function show(titles: string[] = TITLES) {
  const view = render(<Rail titles={titles} />)
  wire()
  return view
}

function tabStops(): string[] {
  return panes().map((pane) => pane.getAttribute('tabindex') ?? '-')
}

function press(el: Element, key: string, init: KeyboardEventInit = {}): boolean {
  return fireEvent.keyDown(el, { key, ...init })
}

const originalMatchMedia = window.matchMedia

beforeEach(() => {
  lefts = [0, 688, 1376]
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.matchMedia = originalMatchMedia
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
})

describe('属性', () => {
  it('面に「N面中のM面目：名前」と role・aria-roledescription が付く', () => {
    show()
    expect(panes().map((pane) => pane.getAttribute('aria-label'))).toEqual([
      '3面中の1面目：ファイル',
      '3面中の2面目：セッション',
      '3面中の3面目：メモ',
    ])
    for (const pane of panes()) {
      expect(pane).toHaveAttribute('role', 'group')
      expect(pane).toHaveAttribute('aria-roledescription', '面')
    }
  })

  it('面でない子には何も付けない', () => {
    show()
    const note = screen.getByTestId('note')
    expect(note).not.toHaveAttribute('role')
    expect(note).not.toHaveAttribute('aria-label')
    expect(note).not.toHaveAttribute('tabindex')
  })

  it('tabindex=0 は最初の面にだけ付く', () => {
    show()
    expect(tabStops()).toEqual(['0', '-', '-'])
  })

  it('名前の無い面は「：」以降を付けない', () => {
    render(
      <Rail titles={['']} />,
    )
    wire()
    expect(panes()[0]).toHaveAttribute('aria-label', '1面中の1面目')
  })

  it('面が増えると、ラベルの総数が直る', async () => {
    const view = show()
    view.rerender(<Rail titles={[...TITLES, '予備']} />)
    await waitFor(() => expect(panes()).toHaveLength(4))
    await waitFor(() =>
      expect(panes().map((pane) => pane.getAttribute('aria-label'))).toEqual([
        '4面中の1面目：ファイル',
        '4面中の2面目：セッション',
        '4面中の3面目：メモ',
        '4面中の4面目：予備',
      ]),
    )
    expect(tabStops()).toEqual(['0', '-', '-', '-'])
  })

  it('いまの面が消えたら、同じ位置の面（無ければ最後）へ移る', async () => {
    const view = show()
    press(panes()[0]!, 'End')
    expect(tabStops()).toEqual(['-', '-', '0'])
    view.rerender(<Rail titles={['ファイル', 'セッション']} />)
    await waitFor(() => expect(panes()).toHaveLength(2))
    await waitFor(() => expect(tabStops()).toEqual(['-', '0']))
    expect(panes()[1]).toHaveAttribute('aria-label', '2面中の2面目：セッション')
  })
})

describe('キー', () => {
  it('→ で次の面へ焦点が移り、その左端へレールが送られる', () => {
    show()
    panes()[0]!.focus()
    const passedThrough = press(panes()[0]!, 'ArrowRight')
    expect(passedThrough, '動かしたキーは preventDefault する').toBe(false)
    expect(document.activeElement).toBe(panes()[1])
    expect(tabStops()).toEqual(['-', '0', '-'])
    expect(scrollTo()).toHaveBeenCalledTimes(1)
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'smooth' })
  })

  it('← で前の面へ移る', () => {
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'End')
    expect(document.activeElement).toBe(panes()[2])
    scrollTo().mockClear()
    press(panes()[2]!, 'ArrowLeft')
    expect(document.activeElement).toBe(panes()[1])
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'smooth' })
  })

  it('Home は最初、End は最後の面へ移る', () => {
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'End')
    expect(document.activeElement).toBe(panes()[2])
    expect(scrollTo()).toHaveBeenLastCalledWith({ left: 1376, behavior: 'smooth' })
    press(panes()[2]!, 'Home')
    expect(document.activeElement).toBe(panes()[0])
    expect(scrollTo()).toHaveBeenLastCalledWith({ left: 0, behavior: 'smooth' })
    expect(tabStops()).toEqual(['0', '-', '-'])
  })

  it('送り先は、いまの送り位置とレールの左端を足し引きして決める', () => {
    show()
    rail().scrollLeft = 300
    lefts = [-300, 388, 1076]
    vi.spyOn(rail(), 'getBoundingClientRect').mockReturnValue(rect(12))
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).toHaveBeenCalledWith({ left: 388 - 12 + 300, behavior: 'smooth' })
  })

  it('端では何もしない（preventDefault もしない）', () => {
    show()
    panes()[0]!.focus()
    expect(press(panes()[0]!, 'ArrowLeft')).toBe(true)
    expect(press(panes()[0]!, 'Home')).toBe(true)
    press(panes()[0]!, 'End')
    scrollTo().mockClear()
    expect(press(panes()[2]!, 'ArrowRight')).toBe(true)
    expect(press(panes()[2]!, 'End')).toBe(true)
    expect(scrollTo()).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(panes()[2])
  })

  it('面の外のキー（↑ など）は何もしない', () => {
    show()
    panes()[0]!.focus()
    expect(press(panes()[0]!, 'ArrowUp')).toBe(true)
    expect(press(panes()[0]!, 'Enter')).toBe(true)
    expect(scrollTo()).not.toHaveBeenCalled()
  })

  it.each([
    ['ctrlKey'],
    ['altKey'],
    ['metaKey'],
    ['shiftKey'],
  ])('%s が付いていれば何もしない', (modifier) => {
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    scrollTo().mockClear()
    expect(document.activeElement).toBe(panes()[1])

    expect(press(panes()[1]!, 'ArrowRight', { [modifier]: true })).toBe(true)
    expect(press(panes()[1]!, 'ArrowLeft', { [modifier]: true })).toBe(true)
    expect(scrollTo()).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(panes()[1])
  })

  it('面の中の入力欄の ← → は奪わない', () => {
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    scrollTo().mockClear()
    const field = screen.getByTestId('field')
    field.focus()
    expect(document.activeElement).toBe(field)

    expect(press(field, 'ArrowRight')).toBe(true)
    expect(press(field, 'ArrowLeft')).toBe(true)
    expect(press(field, 'Home')).toBe(true)
    expect(press(field, 'End')).toBe(true)
    expect(scrollTo()).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field)
  })

  it('マウスで押して面へ焦点が入っただけなら、キーを奪わない（履歴を End で末尾へ送る使い方を潰さない）', () => {
    show()
    fireEvent.pointerDown(panes()[0]!)
    panes()[0]!.focus()
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
      expect(press(panes()[0]!, key)).toBe(true)
    }
    expect(scrollTo()).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(panes()[0])

    // すでに焦点のある面をもう一度マウスで押しても、同じ（焦点は動かないので focusin は出ない）
    fireEvent.pointerDown(panes()[0]!)
    expect(press(panes()[0]!, 'End')).toBe(true)
    expect(scrollTo()).not.toHaveBeenCalled()

    // Tab で入り直せば、面の移動として働く
    panes()[0]!.blur()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    panes()[0]!.focus()
    expect(press(panes()[0]!, 'ArrowRight')).toBe(false)
    expect(document.activeElement).toBe(panes()[1])
  })

  it('ほかの購読が先に preventDefault したキーは処理しない', () => {
    show()
    panes()[0]!.focus()
    panes()[0]!.addEventListener('keydown', (event) => event.preventDefault())
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(panes()[0])
  })

  it('移った直後、外れた面から tabindex が消える（焦点が離れた後）', () => {
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(panes()[0]).not.toHaveAttribute('tabindex')
    expect(panes()[1]).toHaveAttribute('tabindex', '0')
  })
})

describe('動きの強さ', () => {
  it('OS が「動きを減らす」と言えば、瞬間で送る', () => {
    window.matchMedia = ((query: string) =>
      ({ matches: query.includes('reduce'), media: query }) as MediaQueryList) as typeof window.matchMedia
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'auto' })
  })

  it('設定の動きの量が「静止」なら、瞬間で送る', () => {
    useSettingsStore.setState({ settings: settingsFixture({ motion_quiet: 'still' }) })
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'auto' })
  })

  it('「落ち着き」では滑らかに送る（静止だけが瞬間）', () => {
    useSettingsStore.setState({ settings: settingsFixture({ motion_quiet: 'calm' }) })
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'smooth' })
  })

  it('matchMedia が無い環境は「減らさない」と読む', () => {
    ;(window as { matchMedia?: unknown }).matchMedia = undefined
    show()
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(scrollTo()).toHaveBeenCalledWith({ left: 688, behavior: 'smooth' })
  })
})

describe('「いまの面」を実際の位置に合わせる', () => {
  it('焦点が別の面の中へ移ると、タブ停止が付け替わる', () => {
    show()
    expect(tabStops()).toEqual(['0', '-', '-'])
    screen.getByTestId('field').focus()
    expect(tabStops()).toEqual(['-', '0', '-'])
    expect(scrollTo()).not.toHaveBeenCalled()
  })

  it('払って見ている面が変わり、150ms 静かになったら、いちばん近い面がタブ停止になる', () => {
    show()
    vi.useFakeTimers()
    lefts = [-688, 0, 688]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(149)
    expect(tabStops()).toEqual(['0', '-', '-'])
    vi.advanceTimersByTime(1)
    expect(tabStops()).toEqual(['-', '0', '-'])
    expect(scrollTo()).not.toHaveBeenCalled()
  })

  it('面が先頭へ差し込まれて見えている面が変わったら、払わなくても静まったあとに付け替わる', async () => {
    const view = show(['セッション', 'メモ'])
    expect(tabStops()).toEqual(['0', '-'])
    vi.useFakeTimers()
    // ファイルの面が先頭へ入る。位置（scrollLeft）はそのままなので scroll の合図は出ない
    view.rerender(<Rail titles={['ファイル', 'セッション', 'メモ']} />)
    lefts = [0, 688, 1376]
    wire()
    await Promise.resolve()
    await Promise.resolve()
    expect(panes()).toHaveLength(3)
    vi.advanceTimersByTime(149)
    expect(tabStops()).toEqual(['-', '0', '-'])
    vi.advanceTimersByTime(1)
    expect(tabStops()).toEqual(['0', '-', '-'])
  })

  it('払っている最中は待つ（スクロールのたびに待ち直す）', () => {
    show()
    vi.useFakeTimers()
    lefts = [-688, 0, 688]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(100)
    lefts = [-1376, -688, 0]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(100)
    expect(tabStops()).toEqual(['0', '-', '-'])
    vi.advanceTimersByTime(50)
    expect(tabStops()).toEqual(['-', '-', '0'])
  })

  it('端まで払ったときは、最後の面を見ていることにする（面が狭くて左端へ届かない場合）', () => {
    show()
    vi.useFakeTimers()
    Object.defineProperty(rail(), 'scrollWidth', { value: 1976, configurable: true })
    Object.defineProperty(rail(), 'clientWidth', { value: 1000, configurable: true })
    rail().scrollLeft = 976
    lefts = [-976, -288, 400]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(150)
    expect(tabStops()).toEqual(['-', '-', '0'])
  })

  it('広い窓で → で移った面が、送り切れず左端に届かなくても、焦点のある面のまま', () => {
    show()
    vi.spyOn(rail(), 'getBoundingClientRect').mockReturnValue({
      ...rect(0),
      right: 1900,
      width: 1900,
    })
    panes()[0]!.focus()
    press(panes()[0]!, 'ArrowRight')
    expect(document.activeElement).toBe(panes()[1])
    vi.useFakeTimers()
    Object.defineProperty(rail(), 'scrollWidth', { value: 2048, configurable: true })
    Object.defineProperty(rail(), 'clientWidth', { value: 1900, configurable: true })
    rail().scrollLeft = 148
    lefts = [-148, 540, 1228]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(150)
    expect(tabStops()).toEqual(['-', '0', '-'])
    expect(document.activeElement).toBe(panes()[1])
  })

  it('焦点のある面の左端が見えている範囲の外なら、位置で決める', () => {
    show()
    vi.spyOn(rail(), 'getBoundingClientRect').mockReturnValue({
      ...rect(0),
      right: 1900,
      width: 1900,
    })
    panes()[0]!.focus()
    vi.useFakeTimers()
    lefts = [-1900, -1212, -524]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(150)
    expect(tabStops()).toEqual(['-1', '-', '0'])
  })

  it('同じ面のままなら、DOM を触らない', () => {
    show()
    vi.useFakeTimers()
    const spy = vi.spyOn(panes()[0]!, 'setAttribute')
    const remove = vi.spyOn(panes()[0]!, 'removeAttribute')
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(150)
    expect(spy).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('払っても、焦点のある面は焦点を失わない（-1 に落とし、焦点が離れたら外す）', () => {
    show()
    vi.useFakeTimers()
    panes()[0]!.focus()
    lefts = [-1376, -688, 0]
    fireEvent.scroll(rail())
    vi.advanceTimersByTime(150)
    expect(document.activeElement).toBe(panes()[0])
    expect(tabStops()).toEqual(['-1', '-', '0'])

    screen.getByTestId('field').focus()
    expect(tabStops()).toEqual(['-', '0', '-'])
  })
})

describe('後始末', () => {
  it('アンマウントのあとは、キーにも払いにも反応しない', () => {
    const view = show()
    const railEl = rail()
    const first = panes()[0]!
    const second = panes()[1]!
    const calls = scrollTo()
    first.focus()
    view.unmount()
    vi.useFakeTimers()
    lefts = [-688, 0, 688]
    expect(press(first, 'ArrowRight')).toBe(true)
    fireEvent.scroll(railEl)
    vi.advanceTimersByTime(300)
    expect(calls).not.toHaveBeenCalled()
    expect(first).toHaveAttribute('tabindex', '0')
    expect(second).not.toHaveAttribute('tabindex')
  })

  it('待っている最中にアンマウントしても、タイマは残らない', () => {
    const view = show()
    vi.useFakeTimers()
    fireEvent.scroll(rail())
    expect(vi.getTimerCount()).toBe(1)
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
