import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeSurface, DiffSurface, type DiffLine } from './CodeSurface'

const shiki = vi.hoisted(() => ({
  calls: [] as { lines: number; after: unknown; first: string }[],
  held: Number.POSITIVE_INFINITY,
}))
const copied = vi.hoisted(() => vi.fn(async () => true))
const refocus = vi.hoisted(() => vi.fn())

vi.mock('@/lib/highlight', () => ({
  tokenizeCode: async (code: string, _lang: string, after?: unknown) => {
    const lines = code.split('\n')
    const at = shiki.calls.push({ lines: lines.length, after, first: lines[0] })
    if (at > shiki.held) return new Promise(() => {})
    return {
      lines: lines.map((line) => [
        {
          type: 'element',
          tagName: 'span',
          properties: { style: 'color:#fff' },
          children: [{ type: 'text', value: line }],
        },
      ]),
      state: `state-${at}`,
    }
  },
}))
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: copied }))
vi.mock('./refocus', () => ({ refocusCard: refocus }))

const css = readFileSync(resolve(__dirname, '../../decisionCard.css'), 'utf8')
const text = Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n')
const rows = () => document.querySelectorAll('.decision-code-row')
const colored = () => document.querySelectorAll('.decision-code-row span[style]')

beforeEach(() => {
  shiki.calls.length = 0
  shiki.held = Number.POSITIVE_INFINITY
  copied.mockClear()
  refocus.mockClear()
})

describe('大きい命令・ファイルは、見える分だけを描いて色付けする', () => {
  it('畳んでいる間は先頭40行だけ。「全部見る」には全部の行数を出す', async () => {
    render(<CodeSurface text={text} lang="shell" testId="code" />)
    expect(rows()).toHaveLength(40)
    await waitFor(() => expect(colored()).toHaveLength(40))
    await act(() => new Promise((done) => setTimeout(done, 50)))
    expect(shiki.calls.reduce((sum, call) => sum + call.lines, 0)).toBe(40)
    expect(screen.getByTestId('code-all')).toHaveTextContent('全部見る 500行')
  })

  it('開くと全部を描き、少しずつ前の続きから色付けする。字は元のまま', async () => {
    render(<CodeSurface text={text} lang="shell" testId="code" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    fireEvent.click(screen.getByTestId('code-all'))
    expect(rows()).toHaveLength(500)
    await waitFor(() => expect(colored()).toHaveLength(500))
    expect(shiki.calls.map((call) => call.after)).toEqual(shiki.calls.map((_, at) => (at === 0 ? undefined : `state-${at}`)))
    let at = 0
    for (const call of shiki.calls) {
      expect(call.first).toBe(`line ${at}`)
      at += call.lines
    }
    expect(Math.max(...shiki.calls.map((call) => call.lines))).toBe(20)
    expect(shiki.calls.reduce((sum, call) => sum + call.lines, 0)).toBe(500)
    expect(screen.getByTestId('code').textContent).toBe(text)
  })

  it('色付けが長引いたら、区切って描画と入力に譲る', async () => {
    render(<CodeSurface text={text} lang="shell" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    let clock = 0
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100))
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    try {
      fireEvent.click(screen.getByTestId('code-all'))
      await waitFor(() => expect(colored()).toHaveLength(500), { timeout: 10000 })
      expect(frames.mock.calls.length).toBeGreaterThanOrEqual(23)
    } finally {
      spy.mockRestore()
      frames.mockRestore()
    }
  }, 20000)

  it('色付けの初回は1行ずつ渡し、正規表現の準備を1回の呼び出しに固めない', async () => {
    render(<CodeSurface text={text} lang="shell" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    expect(new Set(shiki.calls.map((call) => call.lines))).toEqual(new Set([1]))
  })

  it('色が付く前の行は、素の字で出す', async () => {
    shiki.held = 40
    render(<CodeSurface text={text} lang="shell" testId="code" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    fireEvent.click(screen.getByTestId('code-all'))
    expect(rows()[400]).toHaveTextContent('line 400')
    expect(colored()).toHaveLength(40)
  })

  it('同じ中身の描き直しでは、色付けをやり直さない', async () => {
    const view = render(<CodeSurface text={text} lang="shell" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    const before = shiki.calls.length
    view.rerender(<CodeSurface text={text} lang="shell" />)
    await act(() => new Promise((done) => setTimeout(done, 50)))
    expect(shiki.calls).toHaveLength(before)
  })

  it('中身が替わったら、前の中身の色を使わない', async () => {
    const view = render(<CodeSurface text={text} lang="shell" />)
    await waitFor(() => expect(colored()).toHaveLength(40))
    shiki.held = 1
    view.rerender(<CodeSurface text="echo new" lang="shell" />)
    expect(rows()).toHaveLength(1)
    expect(colored()).toHaveLength(0)
    expect(rows()[0]).toHaveTextContent('echo new')
  })

  it('開いた塊は、見えない所の描画を飛ばす', () => {
    render(<CodeSurface text={text} lang="shell" />)
    const chunks = () => Array.from(document.querySelectorAll<HTMLElement>('.decision-code-chunk'))
    expect(chunks().map((chunk) => chunk.dataset.far)).toEqual(['false'])
    fireEvent.click(screen.getByTestId('code-all'))
    expect(chunks().map((chunk) => [chunk.dataset.far, chunk.style.getPropertyValue('--rows')])).toEqual([
      ['true', '40'],
      ['true', '150'],
      ['true', '150'],
      ['true', '150'],
      ['true', '10'],
    ])
    const at = css.indexOf(".decision-code-chunk[data-far='true'] {")
    const rule = css.slice(at, css.indexOf('}', at))
    expect(at).toBeGreaterThan(0)
    expect(rule).toContain('content-visibility: auto')
    expect(rule).toContain('contain-intrinsic-block-size: auto')
  })

  it('空の行にも改行の要素を置き、選んで写した時に空行が落ちないようにする', () => {
    render(<CodeSurface text={'a\n\nb'} lang={null} testId="code" />)
    const lines = Array.from(document.querySelectorAll('.decision-code-line'))
    expect(lines.map((line) => line.querySelector('br') !== null)).toEqual([false, true, false])
    expect(screen.getByTestId('code').textContent).toBe('a\n\nb')
  })

  it('コピーは全文', async () => {
    render(<CodeSurface text={text} lang="shell" />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('code-copy'))
    })
    expect(copied).toHaveBeenCalledWith(text)
  })

  it('差分も、畳んでいる間は先頭40行。開くと全部の行が印と番号つきで出る', async () => {
    const lines: DiffLine[] = Array.from({ length: 200 }, (_, index) => ({
      mark: index % 2 === 0 ? '-' : '+',
      number: index + 1,
      text: `row ${index}`,
    }))
    render(<DiffSurface lines={lines} lang="typescript" testId="diff" />)
    expect(rows()).toHaveLength(40)
    expect(screen.getByTestId('code-all')).toHaveTextContent('全部見る 200行')
    fireEvent.click(screen.getByTestId('code-all'))
    expect(rows()).toHaveLength(200)
    await waitFor(() => expect(colored()).toHaveLength(200))
    const last = rows()[199].querySelector('.decision-diff-line')!
    expect(last).toHaveAttribute('data-mark', '+')
    expect(last.textContent).toBe('200+row 199')
  })
})

describe('補助のボタンを押した後、焦点をカードへ戻す', () => {
  it.each(['code-copy', 'code-all'])('%s', async (testId) => {
    render(<CodeSurface text={text} lang="shell" />)
    await act(async () => {
      fireEvent.click(screen.getByTestId(testId))
    })
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus.mock.calls[0][1] ?? false).toBe(testId === 'code-all')
  })
})
