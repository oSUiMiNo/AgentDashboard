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

    await act(async () => {
      await loadProjects()
    })

    expect(result.current).toBe(true)
  })

  it('一度立ったら、あとの取得が失敗しても戻らない', async () => {
    const { result } = renderHook(() => useProjectsSettled())
    act(() => applyProjectSnapshot([frame('a', '/a')]))

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    await act(async () => {
      await loadProjects()
    })

    expect(result.current).toBe(true)
  })

  it('後始末（clearProjects）で戻る', () => {
    const { result } = renderHook(() => useProjectsSettled())
    act(() => applyProjectSnapshot([]))

    act(() => clearProjects())

    expect(result.current).toBe(false)
  })
})
