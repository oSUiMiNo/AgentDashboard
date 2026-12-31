import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FileEditor, PAINT_LIMIT } from './FileEditor'

/** 中身は本物。呼ばれたかを数え、1件だけ差し替えられるようにする */
const 色付け = vi.hoisted(() => vi.fn())
vi.mock('@/lib/highlight', async (importOriginal) => {
  const 本物 = await importOriginal<typeof import('@/lib/highlight')>()
  色付け.mockImplementation(本物.createLinePainter)
  return { ...本物, createLinePainter: 色付け }
})

function 出す(上書き: Partial<Parameters<typeof FileEditor>[0]> = {}) {
  const props = {
    value: 'あ\nい\nう',
    onChange: vi.fn(),
    onSave: vi.fn(),
    保存できる: true,
    path: '/dev/app/計画.ts',
    ラベル: '計画.ts を編集',
    ...上書き,
  }
  render(<FileEditor {...props} />)
  return props
}

beforeEach(() => {
  色付け.mockClear()
})

describe('器から大きさを取る', () => {
  it('打つ層は印を持ち、大きさを直書きしていない', () => {
    出す()
    const 欄 = screen.getByTestId('file-editor')
    expect(欄.className).toContain('file-editor')
    for (const 綴り of ['text-sm', 'text-xs', 'leading-relaxed', 'max-w-full', 'h-auto']) {
      expect(欄.className).not.toContain(綴り)
    }
  })

  it('3層が1つの器の中に在る', () => {
    // **器へ1回だけ組版を書き、3層は継承で受け取る**（設計§6-2）。
    // 層が器の外に出ると継承が切れ、ずれがカーソル位置に出る
    出す()
    const 器 = screen.getByTestId('file-editor').parentElement
    expect(器?.className).toContain('file-editor-stack')
    expect(器?.querySelector('.file-editor-gutter')).not.toBeNull()
    expect(器?.querySelector('.file-editor-paint')).not.toBeNull()
  })

  it('3層のどれも、自分で大きさを持たない', () => {
    // **ここが要点。** 1層でも自前の大きさを持つと、器の変数を変えたときに
    // その層だけ動かず、**ずれがカーソル位置に出る**（設計§6-2）。
    // クラスの有無だけを見ていると、直書きされても緑のままになる
    出す()
    const 器 = screen.getByTestId('file-editor').parentElement as HTMLElement
    for (const 綴り of ['.file-editor', '.file-editor-paint', '.file-editor-gutter']) {
      const 層 = 器.querySelector(綴り) as HTMLElement
      expect(層, `${綴り} が器の中に無い`).not.toBeNull()
      expect(層.style.fontSize, `${綴り} が自分で大きさを持っている`).toBe('')
      expect(層.style.lineHeight, `${綴り} が自分で行送りを持っている`).toBe('')
      expect(層.className, `${綴り} に大きさが直書きされている`).not.toMatch(/\btext-(xs|sm|base|lg)\b/)
    }
  })
})

describe('行番号', () => {
  it('行の数だけ出る', () => {
    出す({ value: 'あ\nい\nう' })
    const 番号 = document.querySelector('.file-editor-gutter')
    expect(番号?.textContent).toBe('123')
  })

  it('桁は総行数から決まるので、途中の行で幅が動かない', () => {
    // 999 → 1000 で本文が横へずれないこと（設計§6-5）
    出す({ value: Array.from({ length: 1000 }, (_, i) => String(i)).join('\n') })
    const 番号 = document.querySelector('.file-editor-gutter') as HTMLElement
    expect(番号.style.width).toBe('6ch')
  })

  it('読み上げの対象にしない', () => {
    出す()
    expect(document.querySelector('.file-editor-gutter')?.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('Ctrl+S', () => {
  it('保存できるときは保存し、ブラウザの保存ダイアログを止める', () => {
    const props = 出す({ 保存できる: true })
    const 出来事 = fireEvent.keyDown(screen.getByTestId('file-editor'), { key: 's', ctrlKey: true })
    expect(props.onSave).toHaveBeenCalledTimes(1)
    // 止め忘れるとページの保存が始まる
    expect(出来事).toBe(false)
  })

  it('Mac の Cmd+S でも効く', () => {
    const props = 出す({ 保存できる: true })
    fireEvent.keyDown(screen.getByTestId('file-editor'), { key: 's', metaKey: true })
    expect(props.onSave).toHaveBeenCalledTimes(1)
  })

  it('保存できないときは呼ばない。ボタンと同じ述語を読んでいる', () => {
    // **別々に書くと「ボタンは押せないのに鍵盤では保存できる」が起こる**（設計§6-7）
    const props = 出す({ 保存できる: false })
    fireEvent.keyDown(screen.getByTestId('file-editor'), { key: 's', ctrlKey: true })
    expect(props.onSave).not.toHaveBeenCalled()
  })
})

describe('Tab で字下げ', () => {
  it('選択が無ければ、カーソル位置へ足す', () => {
    const props = 出す({ value: 'abc' })
    const 欄 = screen.getByTestId('file-editor') as HTMLTextAreaElement
    欄.setSelectionRange(1, 1)
    fireEvent.keyDown(欄, { key: 'Tab' })
    expect(props.onChange).toHaveBeenCalledWith('a  bc')
  })

  it('Shift+Tab は在れば落とす', () => {
    const props = 出す({ value: '  abc' })
    const 欄 = screen.getByTestId('file-editor') as HTMLTextAreaElement
    欄.setSelectionRange(2, 2)
    fireEvent.keyDown(欄, { key: 'Tab', shiftKey: true })
    expect(props.onChange).toHaveBeenCalledWith('abc')
  })

  it('Tab を奪うので、ブラウザの既定は止まる', () => {
    出す()
    const 欄 = screen.getByTestId('file-editor') as HTMLTextAreaElement
    欄.setSelectionRange(0, 0)
    expect(fireEvent.keyDown(欄, { key: 'Tab' })).toBe(false)
  })
})

describe('Escape の逃げ道', () => {
  it('Escape のあとの Tab は焦点移動に譲る', () => {
    // **奪ったままだと鍵盤だけで画面から出られなくなる**（設計§6-6）
    const props = 出す()
    const 欄 = screen.getByTestId('file-editor') as HTMLTextAreaElement
    欄.setSelectionRange(0, 0)
    fireEvent.keyDown(欄, { key: 'Escape' })
    // 止めない＝ブラウザが次の要素へ移す
    expect(fireEvent.keyDown(欄, { key: 'Tab' })).toBe(true)
    expect(props.onChange).not.toHaveBeenCalled()
  })

  it('譲るのは1回だけ。次の Tab はまた字下げになる', () => {
    const props = 出す({ value: 'あ' })
    const 欄 = screen.getByTestId('file-editor') as HTMLTextAreaElement
    欄.setSelectionRange(0, 0)
    fireEvent.keyDown(欄, { key: 'Escape' })
    fireEvent.keyDown(欄, { key: 'Tab' })
    fireEvent.keyDown(欄, { key: 'Tab' })
    expect(props.onChange).toHaveBeenCalledWith('  あ')
  })

  it('Escape は止めない。外側が閉じる道を塞がない', () => {
    出す()
    expect(fireEvent.keyDown(screen.getByTestId('file-editor'), { key: 'Escape' })).toBe(true)
  })

  it('逃げ道を画面に出す。知られていない逃げ道は逃げ道にならない', () => {
    出す()
    expect(screen.getByTestId('file-editor-hint').textContent).toContain('Escape')
  })
})

function 画面(value: string) {
  return (
    <FileEditor value={value} onChange={vi.fn()} onSave={vi.fn()} 保存できる={false} path="/x/a.ts" ラベル="a" />
  )
}

const 見える層 = () => document.querySelector('.file-editor-paint') as HTMLElement

describe('色付け', () => {
  it('打った字は、待たずに同じ描画で見える層に出る', async () => {
    const { rerender } = render(画面('const a = 1'))
    await waitFor(() => expect(見える層().querySelector('span')).not.toBeNull(), { timeout: 20_000 })
    for (const 次 of ['const a = 12', 'const a = 123']) {
      rerender(画面(次))
      expect(見える層().textContent).toBe(次)
      expect(見える層().querySelectorAll('span').length).toBeGreaterThan(1)
    }
  })

  it('大きいものは色を付けず、黙らずにそう言う', () => {
    出す({ value: 'あ'.repeat(PAINT_LIMIT + 1) })
    expect(色付け).not.toHaveBeenCalled()
    // **黙って色が付かないと、壊れているのと見分けが付かない**
    expect(screen.getByTestId('file-paint-heavy')).toBeInTheDocument()
  })

  it('1回で付けきれない分は裏で続け、見えている行の色が変わったら描き直す', async () => {
    let 回数 = 0
    const 赤 = [{ content: 'あ', color: '#ff0000' }]
    色付け.mockResolvedValueOnce({
      update: () => {},
      run: () => ++回数 < 4,
      tokens: () => (回数 < 4 ? null : 赤),
      lines: ['あ'],
    })
    render(画面('あ'))
    await waitFor(() => expect(見える層().querySelector('span')?.style.color).toBe('rgb(255, 0, 0)'))
  })
})

describe('見えている行の前後だけを描く', () => {
  const 全行 = Array.from({ length: 1000 }, (_, i) => `行${i + 1}`).join('\n')
  const 番号 = () => [...document.querySelectorAll('.file-editor-gutter > div:not([style])')].map((one) => one.textContent)
  const 本文 = () => [...見える層().querySelectorAll(':scope > div:not([style])')].map((one) => one.textContent)
  const 上の箱 = () => (見える層().querySelector(':scope > div[style]') as HTMLElement | null)?.style.height

  it('大きさが測れれば前後だけを描き、送ると範囲が動く', () => {
    const 本物 = window.getComputedStyle.bind(window)
    const 測り = vi.spyOn(window, 'getComputedStyle').mockImplementation((要素, 擬似) => {
      // 指定の行送りと実際の1行の高さは少し違う。位置には実際の高さを使う
      if (要素.classList.contains('file-editor-ruler')) return { height: '16.1875px' } as CSSStyleDeclaration
      if (要素.classList.contains('file-editor')) return { lineHeight: '16.2px' } as CSSStyleDeclaration
      return 本物(要素, 擬似)
    })
    出す({ value: 全行 })
    // 表示領域は 600px（`test/setup.ts`）なので、1画面は 39 行
    expect(番号()).toHaveLength(78)
    expect(番号()[0]).toBe('1')
    expect(上の箱()).toBeUndefined()

    const 欄 = screen.getByTestId('file-editor')
    Object.defineProperty(欄, 'scrollTop', { configurable: true, value: 500 * 16.1875 })
    fireEvent.scroll(欄)
    expect(番号()[0]).toBe('462')
    expect(番号()).toContain('501')
    expect(本文()).toEqual(番号().map((n) => `行${n}`))
    expect(上の箱()).toBe(`${461 * 16.1875}px`)
    expect(見える層().style.transform).toBe(`translate(0px, ${-500 * 16.1875}px)`)

    // 末尾まで飛んでも、最後の行が在る
    Object.defineProperty(欄, 'scrollTop', { configurable: true, value: 963 * 16.1875 })
    fireEvent.scroll(欄)
    expect(番号().at(-1)).toBe('1000')
    測り.mockRestore()
  })

  it('大きさが測れない環境では、全部の行を描く', () => {
    出す({ value: 全行 })
    expect(番号()).toHaveLength(1000)
    expect(本文()).toHaveLength(1000)
  })
})
