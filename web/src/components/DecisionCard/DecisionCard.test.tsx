import { act, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DecisionCard } from './DecisionCard'
import { DecisionPair, type DecisionCursor } from './DecisionPair'
import { refocusCard } from './refocus'

const CSS = readFileSync(resolve(process.cwd(), 'src/decisionCard.css'), 'utf8')

const touch = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/pointer', async (original) => ({
  ...(await original<typeof import('@/lib/pointer')>()),
  useCoarsePointer: () => touch.value,
}))

afterEach(() => {
  touch.value = false
  vi.restoreAllMocks()
})

function heights(scroll: number, client: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('decision-title') ? scroll : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('decision-title') ? client : 0
  })
}

const LONG = '長い質問の1行目\n2行目'

function card(extra: Partial<Parameters<typeof DecisionCard>[0]> = {}) {
  return (
    <DecisionCard testId="prompt-dock" label="確認" icon="question" kind="Claude からの質問" title={LONG} {...extra} />
  )
}

describe('切れた見出し', () => {
  it('切れている時だけ、中身の頭に全文を出して、見出しを2行に縮める。中身が無いカードでも出す', () => {
    heights(92, 69)
    render(card())
    expect(screen.getByTestId('decision-full').textContent).toBe(LONG)
    expect(screen.getByTestId('decision-full')).toHaveClass('decision-plane')
    expect(screen.getByTestId('prompt-title')).toHaveAttribute('data-cut', 'true')
  })

  it('全文は中身の先頭に置く', () => {
    heights(92, 69)
    render(card({ children: <p data-testid="inside">中身</p> }))
    const body = screen.getByTestId('decision-full').parentElement as HTMLElement
    expect(body).toHaveClass('decision-body')
    expect(body.firstElementChild).toBe(screen.getByTestId('decision-full'))
  })

  it('収まっていれば何も足さない', () => {
    heights(46, 46)
    render(card())
    expect(screen.queryByTestId('decision-full')).not.toBeInTheDocument()
    expect(screen.getByTestId('prompt-title')).not.toHaveAttribute('data-cut')
  })
})

describe('止めていることの見せ方', () => {
  it('arming と held を、カードの属性と決める段の上の1行にする', () => {
    render(card({ arming: true, held: 'もう一度押すと決まります', footer: <button type="button">許可</button> }))
    expect(screen.getByTestId('prompt-dock')).toHaveAttribute('data-arming', 'true')
    expect(screen.getByTestId('decision-held')).toHaveAttribute('role', 'status')
    expect(screen.getByTestId('decision-held')).toHaveTextContent('もう一度押すと決まります')
    expect(screen.getByTestId('decision-held').closest('.decision-foot')).toBeNull()
  })

  it('1行は、場所を取らずに、本文ではなく決めるボタンの下へ重ねる。弱い面と「動きを抑える」の光の決まりがある', () => {
    expect(CSS).toMatch(/\.decision-held \{[^}]*position: absolute/)
    expect(CSS).not.toMatch(/\.decision-held \{[^}]*bottom:/)
    expect(CSS).toMatch(/\.decision-card\[data-arming='true'\] \.decision-fill \{/)
    expect(CSS).toMatch(/\[data-quiet\] \.decision-card::after[^{]*\{[^}]*animation: none/)
    expect(CSS).not.toMatch(/:is\([^)]*::after[^)]*\)/)
  })

  it.each([
    ['決めるボタンがあれば、そのすぐ下', <button type="button" className="decision-send" key="send">送る</button>, '52px'],
    ['無ければ、決める段の下の端にそろえる', <button type="button" key="chip">閉じる</button>, '44px'],
  ])('1行は%sに置き、本文へは上げない', (_name, footer, top) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('decision-dock')) return new DOMRect(0, 100, 300, 80)
      if (this.classList.contains('decision-send')) return new DOMRect(0, 100, 300, 48)
      if (this.classList.contains('decision-held')) return new DOMRect(0, 0, 300, 36)
      return new DOMRect(0, 0, 0, 0)
    })
    render(card({ held: 'もう一度押すと決まります', footer }))
    expect(screen.getByTestId('decision-held').style.top).toBe(top)
  })

  it('答えのボタンは、押したその要素を渡す', () => {
    const decided = vi.fn()
    render(pair({ yes: { ...choose, subs: [{ icon: 'loop', label: 'a', testId: 'sub', onDecide: () => {} }, { icon: 'loop', label: 'b', testId: 'sub', onDecide: decided }] } }))
    const second = screen.getAllByTestId('sub')[1]
    fireEvent.click(second)
    expect(decided).toHaveBeenCalledWith(second)
  })

  it('指の端末では、コピーの札の高さぶん、命令の上の行を空ける', () => {
    expect(CSS).toMatch(/@media \(pointer: coarse\) \{\s*\.decision-code-spacer \{[^}]*height: 2\.5rem/)
  })
})

const choose = { label: '許可', testId: 'yes', onDecide: () => {}, subs: [{ icon: 'loop' as const, label: '次から聞かない', testId: 'yes-sub', onDecide: () => {} }] }
const refuse = { label: '拒否', testId: 'no', tone: 'deny' as const, onDecide: () => {} }

function pair(props: Partial<Parameters<typeof DecisionPair>[0]> & { cursor?: DecisionCursor }, limit?: string) {
  const cursor = props.cursor === undefined ? 'yes' : props.cursor
  return (
    <DecisionCard
      testId="prompt-dock"
      label="確認"
      icon="question"
      kind="コマンドの実行"
      title="t"
      sectionProps={limit ? { style: { maxHeight: limit } } : undefined}
      footer={<DecisionPair yes={choose} no={refuse} {...props} cursor={cursor} />}
    />
  )
}

describe('低い画面の決める段', () => {
  const contentHeight = (px: number) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0)
    return vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(px)
  }
  afterEach(() => vi.restoreAllMocks())

  it('高さの上限が 420px 未満で中身が入り切らないとき、子の候補を「ほかの答え方」にたたみ、押すと開く', () => {
    contentHeight(500)
    render(pair({}, '296px'))
    expect(screen.queryByTestId('yes-sub')).not.toBeInTheDocument()
    const more = screen.getByTestId('decision-more')
    expect(more).toHaveTextContent('ほかの答え方')
    expect(more).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    expect(screen.getByTestId('yes-sub')).toBeInTheDocument()
    expect(more).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(more)
    expect(screen.queryByTestId('yes-sub')).not.toBeInTheDocument()
  })

  it('高さの上限が 420px 未満でも、中身が全部入り切るなら、たたまない', () => {
    contentHeight(120)
    render(pair({}, '296px'))
    expect(screen.getByTestId('yes-sub')).toBeInTheDocument()
    expect(screen.queryByTestId('decision-more')).not.toBeInTheDocument()
  })

  it('たたんだ後に中身が短くなったら、子の候補を出す', () => {
    const height = contentHeight(500)
    const view = render(pair({}, '296px'))
    expect(screen.queryByTestId('yes-sub')).not.toBeInTheDocument()
    height.mockReturnValue(120)
    view.rerender(pair({}, '296px'))
    expect(screen.getByTestId('yes-sub')).toBeInTheDocument()
  })

  it('たたむとスクロールバーが消えて幅が少し変わっても、たたむ・開くを繰り返さない', () => {
    contentHeight(500)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() =>
      document.querySelector('.decision-more') ? 880 : 865,
    )
    render(pair({}, '296px'))
    expect(screen.getByTestId('decision-more')).toBeInTheDocument()
  })

  it('キーで印が子へ入ったら開き、戻っても開いたまま', () => {
    contentHeight(500)
    const view = render(pair({}, '296px'))
    view.rerender(pair({ cursor: { side: 'yes', sub: 0 } }, '296px'))
    expect(screen.getByTestId('yes-sub')).toHaveAttribute('data-on', 'true')
    view.rerender(pair({ cursor: 'yes' }, '296px'))
    expect(screen.getByTestId('yes-sub')).toBeInTheDocument()
  })

  it('上限が 420px 以上なら、たたまない', () => {
    contentHeight(900)
    render(pair({}, '544px'))
    expect(screen.getByTestId('yes-sub')).toBeInTheDocument()
    expect(screen.queryByTestId('decision-more')).not.toBeInTheDocument()
  })

  it('子が1つも無ければ、「ほかの答え方」を出さない', () => {
    contentHeight(500)
    render(pair({ yes: { ...choose, subs: [] } }, '296px'))
    expect(screen.queryByTestId('decision-more')).not.toBeInTheDocument()
  })
})

describe('決める段の札と焦点', () => {
  it('hideEsc なら「Esc」の札も読み上げの近道も出さない', () => {
    render(pair({ hideEsc: true }))
    expect(screen.getByTestId('no')).not.toHaveTextContent('Esc')
    expect(screen.getByTestId('no')).not.toHaveAttribute('aria-keyshortcuts')
    expect(screen.getByTestId('yes')).toHaveTextContent('Enter')
  })

  it('note はボタンの名前の下に出す', () => {
    render(pair({ yes: { ...choose, note: '以後の確認は自動' } }))
    expect(screen.getByTestId('yes')).toHaveTextContent('以後の確認は自動')
  })

  it('キーで焦点が来た時だけ onFocusSide を呼ぶ', () => {
    const seen = vi.fn()
    render(pair({ onFocusSide: seen }))
    const matches = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (selector: string) {
      return selector === ':focus-visible'
    })
    act(() => screen.getByTestId('no').focus())
    act(() => screen.getByTestId('yes-sub').focus())
    expect(seen.mock.calls).toEqual([['no'], [{ side: 'yes', sub: 0 }]])
    matches.mockReturnValue(false)
    act(() => screen.getByTestId('yes').focus())
    expect(seen).toHaveBeenCalledTimes(2)
  })

  it('指の端末では、矢印を押すまで印も「Enter」も出さない', () => {
    touch.value = true
    render(pair({}))
    expect(screen.getByTestId('yes')).toHaveAttribute('data-on', 'false')
    expect(screen.getByTestId('yes')).not.toHaveTextContent('Enter')
  })

  it('決める段の外のボタンに焦点がある間は、「Enter」の札を薄くする', () => {
    expect(CSS).toMatch(/:has\([^{]*:focus-visible[^{]*\) \.decision-kbd/)
  })
})

describe('refocusCard', () => {
  function withButton(vanishes = false) {
    render(
      <DecisionCard testId="prompt-dock" label="確認" icon="question" kind="k" title="t">
        <button type="button" onClick={(event) => refocusCard(event, vanishes)}>コピー</button>
      </DecisionCard>,
    )
    const button = screen.getByRole('button', { name: 'コピー' })
    button.focus()
    return button
  }

  it('指やマウスで押した後は、焦点をカードへ戻す', () => {
    const button = withButton()
    fireEvent.click(button, { detail: 1 })
    expect(screen.getByTestId('prompt-dock')).toHaveFocus()
  })

  it('キーで押した時は何もしない', () => {
    const button = withButton()
    fireEvent.click(button, { detail: 0 })
    expect(button).toHaveFocus()
  })

  it('押すと消えるボタンは、キーで押した時も焦点をカードへ戻す', () => {
    const button = withButton(true)
    fireEvent.click(button, { detail: 0 })
    expect(screen.getByTestId('prompt-dock')).toHaveFocus()
  })

  it('パスのボタンに使う', () => {
    const open = vi.fn()
    render(<DecisionCard testId="prompt-dock" label="確認" icon="question" kind="k" title="t" path="/a/b" onOpenPath={open} />)
    const path = screen.getByTestId('diff-open-file')
    path.focus()
    fireEvent.click(path, { detail: 1 })
    expect(screen.getByTestId('prompt-dock')).toHaveFocus()
    expect(open).toHaveBeenCalledTimes(1)
  })
})
