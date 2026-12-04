import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const 残っている = new Set<string>()
vi.mock('@/stores/sessions', () => ({
  getSession: (cardId: string) => (残っている.has(cardId) ? { card_id: cardId } : undefined),
}))

const { PJTを消す } = await import('./projectRemove')

describe('PJT を消す（修正ラッシュ_2026-1206 要望10）', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    残っている.clear()
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('中のセッションを全部外し、一覧から消えてから枠を消す（サーバはセッションが居る枠を断るため）', async () => {
    残っている.add('a')
    残っている.add('b')
    const archive = vi.fn((cardId: string) => {
      setTimeout(() => 残っている.delete(cardId), 150)
    })

    const 断り = await PJTを消す('p1', ['a', 'b'], archive)

    expect(断り).toBeNull()
    expect(archive.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
    expect(fetchMock).toHaveBeenCalledWith('/api/projects/p1', { method: 'DELETE' })
  })

  it('外しきれないまま待つ上限を過ぎたら、枠を消さずに断りを返す', async () => {
    残っている.add('a')
    const 断り = await PJTを消す('p1', ['a'], () => {}, 200)

    expect(断り).toContain('外しきれません')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('サーバが断ったら、その理由を返す', async () => {
    fetchMock.mockResolvedValue(new Response('いまは消せません', { status: 409 }))
    expect(await PJTを消す('p1', [], () => {})).toBe('いまは消せません')
  })
})
