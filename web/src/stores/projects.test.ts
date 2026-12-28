/**
 * 枠のストアと、枠から箱を作るところ（設計§13。テスト計画 フェーズ4「URL とストア」）。
 *
 * ここが壊れると「セッションの有無に関係なく PJT を追加できる」が成立しない——
 * カードが0枚の箱を作れるかどうかが、この工事の芯にあたる。
 */

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectView, SessionMeta } from '@/lib/protocol'
import {
  applyProjectSnapshot,
  clearProjects,
  getProjects,
  hasProject,
  loadProjects,
  removeProject,
  upsertProject,
  useProjectsSettled,
} from '@/stores/projects'
import {
  applySessionSnapshot,
  clearSessions,
  getProjectGroups,
} from '@/stores/sessions'
import { applyProjectGroups, clearProjectGroups, getPjtGroups } from '@/stores/projectGroups'
import { upsertProjects } from '@/stores/projects'

function frame(id: string, path: string, host = 'local', position = 0): ProjectView {
  return { id, host, path, created_at: 1, position, kind: 'project' }
}

function card(id: string, project: string, agent: string | null = null): SessionMeta {
  return {
    card_id: id,
    project,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 0,
    last_assistant_message: null,
    created_at: 1,
    hooks_seen: true,
    agent_id: agent,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
  } as SessionMeta
}

beforeEach(() => {
  // モジュールに1つのストアなので、テストごとに戻す。前のテストの状態が残ると
  // 「聞く前から入っている」テストができてしまう
  clearProjects()
  clearSessions()
})

describe('枠のストア', () => {
  it('スナップショットは作成順に並ぶ', () => {
    applyProjectSnapshot([
      { ...frame('b', '/b'), created_at: 20 },
      { ...frame('a', '/a'), created_at: 10 },
    ])
    expect(getProjects().map((entry) => entry.path)).toEqual(['/a', '/b'])
  })

  it('同じ ID は置き換わり、並びは動かない', () => {
    applyProjectSnapshot([frame('a', '/a'), frame('b', '/b')])
    upsertProject({ ...frame('a', '/a2') })
    expect(getProjects().map((entry) => entry.path)).toEqual(['/a2', '/b'])
  })

  it('消えたものは一覧から落ちる', () => {
    applyProjectSnapshot([frame('a', '/a'), frame('b', '/b')])
    removeProject('a')
    expect(getProjects().map((entry) => entry.id)).toEqual(['b'])
  })

  it('PC が違えば別の枠として数える', () => {
    // 鍵は（PC, パス）の組（設計§13）。ここが混ざると「+」の宛先が決まらない
    applyProjectSnapshot([frame('a', '/same', 'local'), frame('b', '/same', 'pc-1')])
    expect(hasProject('local', '/same')).toBe(true)
    expect(hasProject('pc-1', '/same')).toBe(true)
    expect(hasProject('pc-2', '/same')).toBe(false)
  })

  it('種類を渡したときだけ、種類も比べる', () => {
    applyProjectSnapshot([
      { ...frame('a', '/dev/app'), kind: 'project' },
      { ...frame('b', '/home/x/.claude'), kind: 'harness' },
    ])
    expect(hasProject('local', '/dev/app')).toBe(true)
    expect(hasProject('local', '/dev/app', 'project')).toBe(true)
    expect(hasProject('local', '/dev/app', 'harness')).toBe(false)
    expect(hasProject('local', '/home/x/.claude', 'harness')).toBe(true)
    expect(hasProject('local', '/home/x/.claude', 'project')).toBe(false)
  })
})

describe('枠から箱を作る', () => {
  it('カードが0枚でも枠の箱が出る', () => {
    // これが「セッションの有無に関係なく PJT を追加できる」の実体（設計§13）
    applyProjectSnapshot([frame('a', '/dev/app')])
    const groups = getProjectGroups()
    expect(groups).toHaveLength(1)
    expect(groups[0].project).toBe('/dev/app')
    expect(groups[0].cards).toEqual([])
    expect(groups[0].projectId).toBe('a')
  })

  it('カードは枠へ流し込まれる', () => {
    applyProjectSnapshot([frame('a', '/dev/app')])
    applySessionSnapshot([card('c1', '/dev/app')])
    const groups = getProjectGroups()
    expect(groups).toHaveLength(1)
    expect(groups[0].cards).toEqual(['c1'])
  })

  it('枠に無いカードも従来どおり箱になる', () => {
    // 外から復元されたカードなど。**消す対象が無いので `projectId` は付かない**
    applySessionSnapshot([card('c1', '/dev/other')])
    const groups = getProjectGroups()
    expect(groups).toHaveLength(1)
    expect(groups[0].project).toBe('/dev/other')
    expect(groups[0].projectId).toBeUndefined()
  })

  it('PC が違えば同じパスでも別の箱になる', () => {
    applyProjectSnapshot([
      frame('a', '/same', 'local', 0),
      frame('b', '/same', 'pc-1', 1),
    ])
    applySessionSnapshot([card('c1', '/same', 'pc-1')])
    const groups = getProjectGroups()
    expect(groups).toHaveLength(2)
    // **並びの正は `position` だけ。** セッションが居るかどうかは並びを動かさない
    expect(groups[0].host).toBe('local')
    expect(groups[0].cards).toEqual([])
    expect(groups[1].host).toBe('pc-1')
    expect(groups[1].cards).toEqual(['c1'])
  })

  it('並びは position だけで決まり、セッションが起動しても動かない', () => {
    // **かつては「セッションが居る箱を上」に置いていた**（設計§13）。利用者が自分で
    // 並べられるようになると、その規則は正面から衝突する——自分で並べた順に並んで
    // いても、**1本起動しただけで箱が群をまたいで飛ぶ**ことになるため、外した
    // （並べ替え設計§2-3）。
    applyProjectSnapshot([
      frame('a', '/a', 'local', 0),
      frame('b', '/b', 'local', 1),
      frame('c', '/c', 'local', 2),
    ])
    const 並び = () => getProjectGroups().map((group) => group.project)

    expect(並び()).toEqual(['/a', '/b', '/c'])

    // 真ん中の箱でセッションが起きても、並びは1つも動かない
    applySessionSnapshot([card('c1', '/b')])
    expect(並び()).toEqual(['/a', '/b', '/c'])

    // 終わっても同じ
    applySessionSnapshot([])
    expect(並び()).toEqual(['/a', '/b', '/c'])
  })

  it('枠は created_at ではなく position の順に並ぶ', () => {
    // **時刻はもう並びを決めない。** 値としては守り続けるが、逆順に振っても
    // 並びは `position` のとおりになる
    applyProjectSnapshot([
      { ...frame('a', '/a', 'local', 2), created_at: 10 },
      { ...frame('b', '/b', 'local', 0), created_at: 20 },
      { ...frame('c', '/c', 'local', 1), created_at: 30 },
    ])

    expect(getProjectGroups().map((group) => group.project)).toEqual([
      '/b',
      '/c',
      '/a',
    ])
  })
})

describe('枠の一覧の取得が決着した印', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('何も届いていないうちは立っていない', () => {
    const { result } = renderHook(() => useProjectsSettled())

    expect(result.current).toBe(false)
  })

  it('枠が1つ届いただけでは立たない（一覧の全体ではない）', () => {
    const { result } = renderHook(() => useProjectsSettled())

    act(() => upsertProject(frame('a', '/a')))

    expect(result.current).toBe(false)
  })

  it('一覧が届くと、空の一覧でも立つ', () => {
    const { result } = renderHook(() => useProjectsSettled())

    act(() => applyProjectSnapshot([]))

    expect(result.current).toBe(true)
  })

  /** 読み直しの待ちを全部進めて、読み込みを終える */
  const 読み終える = async () => {
    vi.useFakeTimers()
    const load = loadProjects()
    await vi.runAllTimersAsync()
    await load
    vi.useRealTimers()
  }

  it.each([
    ['応答が失敗のとき', async () => new Response('', { status: 500 })],
    [
      '通信が失敗したとき',
      async () => {
        throw new TypeError('network')
      },
    ],
  ])('%sも立つ', async (_name, answer) => {
    vi.stubGlobal('fetch', vi.fn(answer))
    const { result } = renderHook(() => useProjectsSettled())

    await act(読み終える)

    expect(result.current).toBe(true)
  })

  it('一度立ったら、あとの取得が失敗しても戻らない', async () => {
    const { result } = renderHook(() => useProjectsSettled())
    act(() => applyProjectSnapshot([frame('a', '/a')]))

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    await act(読み終える)

    expect(result.current).toBe(true)
  })

  it('後始末（clearProjects）で戻る', () => {
    const { result } = renderHook(() => useProjectsSettled())
    act(() => applyProjectSnapshot([]))

    act(() => clearProjects())

    expect(result.current).toBe(false)
  })
})

describe('取り直しの間に届いた知らせ', () => {
  interface Held {
    url: string
    answer: (body: unknown, status?: number) => void
  }
  let held: Held[] = []

  beforeEach(() => {
    held = []
    clearProjectGroups()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: string) =>
          new Promise<Response>((resolve) => {
            held.push({
              url,
              answer: (body, status = 200) =>
                resolve(new Response(JSON.stringify(body), { status })),
            })
          }),
      ),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    clearProjects()
    clearProjectGroups()
  })

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  /** `n` 回目の読み（`/api/projects` と `/api/project-groups`）へ答える */
  const answer = async (n: number, projects: ProjectView[], groups: unknown[] = []) => {
    const pair = held.slice(2 * n, 2 * n + 2)
    expect(pair).toHaveLength(2)
    for (const each of pair) {
      each.answer(each.url === '/api/projects' ? projects : groups)
    }
    await flush()
  }
  const ids = () => getProjects().map((entry) => entry.id)

  it.each([
    ['枠が足された', () => upsertProject(frame('b', '/b', 'local', 1)), ['a', 'b']],
    ['枠が消えた', () => removeProject('z'), ['a', 'b']],
  ])('%sら、古い返事を取り込まずに読み直す', async (_name, news, expected) => {
    const load = loadProjects()
    act(news)
    await answer(0, [frame('a', '/a'), frame('z', '/z', 'local', 2)])
    expect(ids()).not.toContain('z')
    await answer(1, [frame('a', '/a'), frame('b', '/b', 'local', 1)])
    await load
    expect(ids()).toEqual(expected)
  })

  it('枠が空のグループの便でも、古いグループを上書きしない', async () => {
    const load = loadProjects()
    applyProjectGroups([{ id: 'g2', name: '新しい', position: 0 }])
    upsertProjects([])
    await answer(0, [], [{ id: 'g1', name: '古い', position: 0 }])
    expect(getPjtGroups().map((group) => group.id)).toEqual(['g2'])
    await answer(1, [], [{ id: 'g2', name: '新しい', position: 0 }])
    await load
    expect(getPjtGroups().map((group) => group.id)).toEqual(['g2'])
  })

  it('知らせが届き続けるときは古い返事を取り込まず、1秒おいて数え直して読み続ける', async () => {
    vi.useFakeTimers()
    const load = loadProjects()
    const { result } = renderHook(() => useProjectsSettled())
    const 読む = async (n: number, news: boolean) => {
      if (news) upsertProject(frame('news', '/news'))
      const pair = held.slice(2 * n, 2 * n + 2)
      expect(pair).toHaveLength(2)
      for (const each of pair) {
        each.answer(each.url === '/api/projects' ? [frame(`read-${n}`, `/${n}`)] : [])
      }
      await act(() => vi.advanceTimersByTimeAsync(0))
    }
    for (let n = 0; n < 6; n += 1) await 読む(n, true)
    expect(ids()).toEqual(['news'])
    expect(result.current).toBe(true)
    expect(held).toHaveLength(12)

    await act(() => vi.advanceTimersByTimeAsync(999))
    expect(held).toHaveLength(12)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(held).toHaveLength(14)
    // 数え直すので、また知らせが来ても続けて読み直す
    await 読む(6, true)
    expect(held).toHaveLength(16)
    await 読む(7, false)
    await load
    expect(ids()).toEqual(['read-7'])
  })

  it('待っている間に後の読みが始まったら、数え直しをやめる', async () => {
    vi.useFakeTimers()
    const first = loadProjects()
    for (let n = 0; n < 6; n += 1) {
      upsertProject(frame('news', '/news'))
      held[2 * n].answer([])
      held[2 * n + 1].answer([])
      await vi.advanceTimersByTimeAsync(0)
    }
    void loadProjects()
    await vi.advanceTimersByTimeAsync(1000)
    await first
    expect(held).toHaveLength(14)
  })

  it.each([
    ['枠', '/api/projects'],
    ['グループ', '/api/project-groups'],
  ])('%sが読めなければ、読めた方も取り込まずに、0.5秒・1秒おいて読み直す', async (_name, broken) => {
    vi.useFakeTimers()
    const load = loadProjects()
    const { result } = renderHook(() => useProjectsSettled())
    const group = { id: 'g', name: 'g', position: 0 }
    const 読む = async (n: number, fail: boolean) => {
      const pair = held.slice(2 * n, 2 * n + 2)
      expect(pair).toHaveLength(2)
      for (const each of pair) {
        const body = each.url === '/api/projects' ? [frame('a', '/a')] : [group]
        each.answer(body, fail && each.url === broken ? 500 : 200)
      }
      await act(() => vi.advanceTimersByTimeAsync(0))
    }
    await 読む(0, true)
    expect(result.current).toBe(true)
    expect(ids()).toEqual([])
    expect(getPjtGroups()).toEqual([])
    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(held).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await 読む(1, true)
    await act(() => vi.advanceTimersByTimeAsync(999))
    expect(held).toHaveLength(4)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await 読む(2, false)
    await load
    expect(ids()).toEqual(['a'])
    expect(getPjtGroups()).toEqual([group])
  })

  it.each([
    ['枠', '/api/projects', [], ['g']],
    ['グループ', '/api/project-groups', ['a'], []],
  ])('%sが3回読み直しても読めなければ、読めた方だけを取り込む', async (_name, broken, projectIds, groupIds) => {
    vi.useFakeTimers()
    const load = loadProjects()
    for (const [n, wait] of [500, 1000, 2000, 0].entries()) {
      for (const each of held.slice(2 * n, 2 * n + 2)) {
        const body = each.url === '/api/projects' ? [frame('a', '/a')] : [{ id: 'g', name: 'g', position: 0 }]
        each.answer(body, each.url === broken ? 500 : 200)
      }
      await act(() => vi.advanceTimersByTimeAsync(wait))
    }
    await load
    expect(held).toHaveLength(8)
    expect(ids()).toEqual(projectIds)
    expect(getPjtGroups().map((group) => group.id)).toEqual(groupIds)
  })

  it('通信が例外になっても、同じように読み直す', async () => {
    vi.useFakeTimers()
    let down = true
    const fetch = vi.fn(async (url: string) => {
      if (down) throw new TypeError('network')
      return new Response(JSON.stringify(url === '/api/projects' ? [frame('a', '/a')] : []))
    })
    vi.stubGlobal('fetch', fetch)
    const load = loadProjects()
    await vi.advanceTimersByTimeAsync(0)
    down = false
    await vi.advanceTimersByTimeAsync(500)
    await load
    expect(ids()).toEqual(['a'])
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('後から始めた読みがあるときは、前の接続の遅い返事を取り込まない', async () => {
    const first = loadProjects()
    const second = loadProjects()
    const { result } = renderHook(() => useProjectsSettled())
    await act(() => answer(1, [frame('new', '/new')]))
    await act(() => answer(0, [frame('old', '/old')]))
    await Promise.all([first, second])
    expect(ids()).toEqual(['new'])
    expect(result.current).toBe(true)
  })

  it('前の読みが失敗しても、決着の印は後から始めた読みが立てる', async () => {
    vi.useFakeTimers()
    const first = loadProjects()
    const second = loadProjects()
    const { result } = renderHook(() => useProjectsSettled())
    await act(async () => {
      held[0].answer('', 500)
      held[1].answer([])
      await first
    })
    expect(result.current).toBe(false)
    await act(async () => {
      held[2].answer('', 500)
      held[3].answer([])
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current).toBe(true)
    void second
  })
})
