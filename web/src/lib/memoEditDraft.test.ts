import { afterEach, describe, expect, it } from 'vitest'
import type { MemoView } from '@/lib/protocol'
import { 直しかけを全部忘れる, 直しかけを忘れる, 直しかけを覚える, 直しかけを読む } from './memoEditDraft'

function memo(id: string): MemoView {
  return { id, body: { blocks: [], markdown: id }, noted_at: 1_700_000_000_000 }
}

describe('メモの直しかけ', () => {
  afterEach(() => 直しかけを全部忘れる())

  it('忘れるのは、覚えているのと同じメモを閉じたときだけ', () => {
    直しかけを覚える('::global', memo('x'), { blocks: [], markdown: 'xの直しかけ' })

    直しかけを忘れる('::global', 'y')
    expect(直しかけを読む('::global')?.body.markdown).toBe('xの直しかけ')

    直しかけを忘れる('::global', 'x')
    expect(直しかけを読む('::global')).toBeUndefined()
  })
})
