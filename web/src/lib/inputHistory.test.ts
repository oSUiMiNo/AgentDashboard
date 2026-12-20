import { describe, expect, it } from 'vitest'
import {
  MAX_HISTORY,
  caretOnFirstLine,
  caretOnLastLine,
  historyEntriesOf,
  stepHistory,
  type HistoryContext,
  type HistoryState,
} from './inputHistory'

const 履歴 = ['三つ目', '二つ目', '一つ目']

function 文脈(over: Partial<HistoryContext> = {}): HistoryContext {
  return {
    text: '',
    attachments: 0,
    selectionStart: 0,
    selectionEnd: 0,
    loadEntries: () => 履歴,
    ...over,
  }
}

describe('historyEntriesOf（履歴の並べ方）', () => {
  it('新しい順にする', () => {
    expect(historyEntriesOf(['a', 'b', 'c'])).toEqual(['c', 'b', 'a'])
  })

  it('同じ文は新しいほうだけ残す', () => {
    expect(historyEntriesOf(['a', 'b', 'a'])).toEqual(['a', 'b'])
  })

  it('空白だけの文は入れない', () => {
    expect(historyEntriesOf(['a', '  ', '\n'])).toEqual(['a'])
  })

  it('件数に上限がある', () => {
    const many = Array.from({ length: MAX_HISTORY + 50 }, (_, i) => `p${i}`)
    expect(historyEntriesOf(many)).toHaveLength(MAX_HISTORY)
    expect(historyEntriesOf(many)[0]).toBe(`p${MAX_HISTORY + 49}`)
  })
})

describe('キャレットの行', () => {
  it('1行目か', () => {
    expect(caretOnFirstLine('a\nb', 1)).toBe(true)
    expect(caretOnFirstLine('a\nb', 2)).toBe(false)
  })

  it('最後の行か', () => {
    expect(caretOnLastLine('a\nb', 2)).toBe(true)
    expect(caretOnLastLine('a\nb', 1)).toBe(false)
  })
})

describe('stepHistory（巡り方）', () => {
  it('空の入力欄の ↑ で、いちばん新しい発言が出る', () => {
    const step = stepHistory(null, 'older', 文脈())
    expect(step).toMatchObject({ text: '三つ目', caret: 0 })
    expect(step?.state?.index).toBe(0)
  })

  it('入力欄が空でなければ巡りを始めない（文の中の ↑ は通す）', () => {
    expect(stepHistory(null, 'older', 文脈({ text: '書きかけ' }))).toBeNull()
  })

  it('添付があれば巡りを始めない', () => {
    expect(stepHistory(null, 'older', 文脈({ attachments: 1 }))).toBeNull()
  })

  it('履歴が無ければ何もしない', () => {
    expect(stepHistory(null, 'older', 文脈({ loadEntries: () => [] }))).toBeNull()
  })

  it('巡っていないときの ↓ は通す', () => {
    expect(stepHistory(null, 'newer', 文脈())).toBeNull()
  })

  it('続けて ↑ で古いほうへ進む', () => {
    const first = stepHistory(null, 'older', 文脈())!
    const second = stepHistory(first.state, 'older', 文脈({ text: first.text }))!
    expect(second.text).toBe('二つ目')
    const third = stepHistory(second.state, 'older', 文脈({ text: second.text }))!
    expect(third.text).toBe('一つ目')
  })

  it('いちばん古い先では止まる（巡回しない）', () => {
    const state: HistoryState = { index: 2, draft: '', entries: 履歴 }
    expect(stepHistory(state, 'older', 文脈({ text: '一つ目' }))).toBeNull()
  })

  it('↓ で新しいほうへ戻り、キャレットは末尾へ', () => {
    const state: HistoryState = { index: 2, draft: '', entries: 履歴 }
    const step = stepHistory(state, 'newer', 文脈({ text: '一つ目', selectionEnd: 3 }))!
    expect(step.text).toBe('二つ目')
    expect(step.caret).toBe(3)
    expect(step.state?.index).toBe(1)
  })

  it('いちばん新しい先の ↓ で、巡る前の下書きへ戻って巡りが終わる', () => {
    const state: HistoryState = { index: 0, draft: '', entries: 履歴 }
    const step = stepHistory(state, 'newer', 文脈({ text: '三つ目', selectionEnd: 3 }))!
    expect(step).toEqual({ state: null, text: '', caret: 0 })
  })

  it('巡る前の下書きは失われない', () => {
    const state: HistoryState = { index: 0, draft: '書きかけ', entries: 履歴 }
    expect(stepHistory(state, 'newer', 文脈({ text: '三つ目', selectionEnd: 3 }))?.text).toBe(
      '書きかけ',
    )
  })

  it('巡っている途中で文を直したら、もう巡りではない（↑ は通す）', () => {
    const state: HistoryState = { index: 0, draft: '', entries: 履歴 }
    expect(stepHistory(state, 'older', 文脈({ text: '三つ目を直した' }))).toBeNull()
  })

  it('複数行の履歴は、1行目でなければ ↑ を通す', () => {
    const entries = ['一行目\n二行目', '前']
    const state: HistoryState = { index: 0, draft: '', entries }
    const middle = 文脈({ text: '一行目\n二行目', selectionStart: 5, selectionEnd: 5 })
    expect(stepHistory(state, 'older', middle)).toBeNull()
    const top = 文脈({ text: '一行目\n二行目', selectionStart: 2, selectionEnd: 2 })
    expect(stepHistory(state, 'older', top)?.text).toBe('前')
  })

  it('複数行の履歴は、最後の行でなければ ↓ を通す', () => {
    const entries = ['一行目\n二行目', '前']
    const state: HistoryState = { index: 0, draft: '', entries }
    const top = 文脈({ text: '一行目\n二行目', selectionStart: 1, selectionEnd: 1 })
    expect(stepHistory(state, 'newer', top)).toBeNull()
    const bottom = 文脈({ text: '一行目\n二行目', selectionStart: 6, selectionEnd: 6 })
    expect(stepHistory(state, 'newer', bottom)?.state).toBeNull()
  })
})
