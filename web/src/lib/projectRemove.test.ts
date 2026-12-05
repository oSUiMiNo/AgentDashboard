import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const 残っている = new Set<string>()
const 断り = new Map<string, { kind: string; message: string; createdAt: number }[]>()
let 全部: { card_id: string; project: string; agent_id: string | null; toml_account: string | null }[] = []
vi.mock('@/stores/sessions', () => ({
  getSession: (cardId: string) => (残っている.has(cardId) ? { card_id: cardId } : undefined),
  getSessions: () => 全部,
  getCardNotices: (cardId: string) => 断り.get(cardId) ?? [],
}))

const { PJTを消す, 枠のセッション } = await import('./projectRemove')

describe('枠のセッション', () => {
  it('アカウントの絞り込みに関係なく、その PC とパスの組のセッションを全部返す（サーバは全部を数えて断るため）', () => {
    全部 = [
      { card_id: 'a', project: '/dev/app', agent_id: null, toml_account: 'A' },
      { card_id: 'b', project: '/dev/app', agent_id: null, toml_account: 'B' },
      { card_id: 'c', project: '/dev/other', agent_id: null, toml_account: 'A' },
      { card_id: 'd', project: '/dev/app', agent_id: 'pc-2', toml_account: 'A' },
    ]
    expect(枠のセッション('local', '/dev/app')).toEqual(['a', 'b'])
    expect(枠のセッション('pc-2', '/dev/app')).toEqual(['d'])
  })
})

describe('PJT を消す（修正ラッシュ_2026-1206-0342 要望10）', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    残っている.clear()
    断り.clear()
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

  it('中のセッションを外すのをサーバが断ったら、待たずにその理由を返し、枠は消さない', async () => {
    断り.set('a', [{ kind: 'archive', message: '昔の外せなかった断り', createdAt: 1 }])
    残っている.add('a')
    残っている.add('b')
    const archive = vi.fn((cardId: string) => {
      if (cardId === 'b') {
        setTimeout(() => {
          断り.set('b', [{ kind: 'archive', message: '記録を外せませんでした', createdAt: Date.now() }])
        }, 50)
      }
    })

    const 始め = Date.now()
    const 結果 = await PJTを消す('p1', ['a', 'b'], archive, 10_000)

    expect(結果).toBe('中のセッションを外せませんでした：記録を外せませんでした')
    expect(Date.now() - 始め).toBeLessThan(2_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('繋がっていなくて外す頼みを送れなければ、待たずにそう返し、枠は消さない', async () => {
    残っている.add('a')
    const 始め = Date.now()
    const 結果 = await PJTを消す('p1', ['a'], () => false, 10_000)

    expect(結果).toContain('繋がっていない')
    expect(Date.now() - 始め).toBeLessThan(2_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('サーバが断ったら、その理由を返す', async () => {
    fetchMock.mockResolvedValue(new Response('いまは消せません', { status: 409 }))
    expect(await PJTを消す('p1', [], () => {})).toBe('いまは消せません')
  })
})
