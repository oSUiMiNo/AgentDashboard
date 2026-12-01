/**
 * 項目名と値の組（`構造化ビューの展開表示を項目ごとに読める形に整える` 設計§3）。
 *
 * 確かめたいのは2つ。**葉の値を1つも落とさないこと**と、**値の形で出し方を変えること**
 * （短い配列は1行・長い配列は縦・空は空と分かる）。
 */

import { render } from '@testing-library/react'
import { RecordFields } from './RecordFields'

/** 長い本文（折り返しの見本）。 */
const LONG = '長い本文。'.repeat(50)

/** ハッシュの見本（切れ目の無い64文字）。 */
const HASHES = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]

describe('項目名と値の組', () => {
  it('最上位から葉まで、値を1つも落とさずに出す', () => {
    const raw = {
      type: 'api-request-blob',
      hash: HASHES[0],
      message: { role: 'user', content: [{ type: 'text', text: LONG }] },
      keep: 0,
      echoWireToolInputs: false,
      none: null,
    }
    const { container } = render(<RecordFields value={raw} />)
    const text = container.textContent ?? ''

    // 名前
    for (const key of ['type', 'hash', 'message', 'role', 'content', 'type', 'text', 'keep', 'echoWireToolInputs', 'none']) {
      expect(text).toContain(key)
    }
    // 葉の値
    expect(text).toContain('api-request-blob')
    expect(text).toContain(HASHES[0])
    expect(text).toContain('user')
    expect(text).toContain(LONG)
    expect(text).toContain('0')
    expect(text).toContain('false')
    expect(text).toContain('null')
  })

  it('入れ子のオブジェクトは、値の列の中にもう1つ組を置く', () => {
    const { container } = render(
      <RecordFields value={{ message: { role: 'assistant' } }} />,
    )
    // 外の組と、入れ子の組
    expect(container.querySelectorAll('dl.record-fields')).toHaveLength(2)
    expect(container.textContent).toContain('role')
    expect(container.textContent).toContain('assistant')
  })

  it('素の値だけの短い配列は1行に並べる', () => {
    const { container } = render(<RecordFields value={{ betas: ['a', 'b', 'c'] }} />)
    expect(container.querySelector('.record-array-inline')).not.toBeNull()
    expect(container.querySelector('.record-array')).toBeNull()
    expect(container.textContent).toContain('a, b, c')
  })

  it('長い配列は1件1行で、全件を出す', () => {
    const { container } = render(<RecordFields value={{ tail: HASHES }} />)
    expect(container.querySelector('.record-array')).not.toBeNull()
    expect(container.querySelectorAll('.record-array-item')).toHaveLength(3)
    const text = container.textContent ?? ''
    for (const hash of HASHES) {
      expect(text).toContain(hash)
    }
  })

  it('オブジェクトの並びは、順番の札で1件ずつの境目を見せる', () => {
    const { container } = render(
      <RecordFields
        value={{
          cacheControl: [
            { path: 'system, 0', value: '1h' },
            { path: 'system, 1', value: '2h' },
          ],
        }}
      />,
    )
    expect(container.querySelectorAll('.record-array-item-indexed')).toHaveLength(2)
    const indexes = [...container.querySelectorAll('.record-array-index')].map((el) => el.textContent)
    expect(indexes).toEqual(['#1', '#2'])
    expect(container.textContent).toContain('system, 0')
    expect(container.textContent).toContain('system, 1')
  })

  it('空の値を、空だと分かる形で出す', () => {
    const { container } = render(
      <RecordFields value={{ empty: '', list: [], map: {} }} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('""')
    expect(text).toContain('[]')
    expect(text).toContain('{}')
  })

  it('文字列は折り返すための印を持つ', () => {
    const { container } = render(<RecordFields value={{ text: LONG }} />)
    const value = container.querySelector('.record-string')
    expect(value?.textContent).toBe(LONG)
  })

  it('大きすぎる配列は JSON のまま出す（画面を固めない）', () => {
    const many = Array.from({ length: 201 }, (_, index) => `item-${index}`)
    const { container } = render(<RecordFields value={{ many }} />)
    expect(container.querySelector('.record-json-fallback')).not.toBeNull()
    expect(container.querySelectorAll('.record-array-item')).toHaveLength(0)
    // 値は落とさない
    expect(container.textContent).toContain('item-0')
    expect(container.textContent).toContain('item-200')
  })

  it('項目が多すぎるオブジェクトも JSON のまま出す', () => {
    const many: Record<string, number> = {}
    for (let index = 0; index < 201; index += 1) {
      many[`key-${index}`] = index
    }
    const { container } = render(<RecordFields value={many} />)
    expect(container.querySelector('.record-json-fallback')).not.toBeNull()
    expect(container.querySelectorAll('dt')).toHaveLength(0)
    expect(container.textContent).toContain('"key-200"')
  })

  it('組ではない値でもそのまま出す', () => {
    const { container } = render(<RecordFields value="だけの値" />)
    expect(container.textContent).toBe('だけの値')
  })
})
