import { describe, expect, it } from 'vitest'

import { splitName } from './splitName'

describe('選択肢の名前と末尾の括弧を分ける', () => {
  it('推奨の印は名前から外して、おすすめにする', () => {
    expect(splitName('そのまま使う（推奨）')).toEqual({ name: 'そのまま使う', recommended: true })
    expect(splitName('Keep it (Recommended)')).toEqual({ name: 'Keep it', recommended: true })
    expect(splitName('そのまま使う(推奨)')).toEqual({ name: 'そのまま使う', recommended: true })
  })

  it('ほかの末尾の括弧は、説明へ回す', () => {
    expect(splitName('直下に置く（すぐ見つかる）')).toEqual({ name: '直下に置く', note: 'すぐ見つかる', recommended: false })
    expect(splitName('Keep it (default)')).toEqual({ name: 'Keep it', note: 'default', recommended: false })
    expect(splitName('直下に置く（すぐ見つかる）（推奨）')).toEqual({
      name: '直下に置く',
      note: 'すぐ見つかる',
      recommended: true,
    })
  })

  it('命令の括弧、途中の括弧、括弧だけの名前は、そのまま', () => {
    expect(splitName('flush()')).toEqual({ name: 'flush()', recommended: false })
    expect(splitName('retry(3)')).toEqual({ name: 'retry(3)', recommended: false })
    expect(splitName('A（B）を使う')).toEqual({ name: 'A（B）を使う', recommended: false })
    expect(splitName('（推奨）')).toEqual({ name: '（推奨）', recommended: false })
  })
})
