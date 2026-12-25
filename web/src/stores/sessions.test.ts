import { act, renderHook } from '@testing-library/react'
import type { ProjectKind, ProjectView, SessionMeta } from '@/lib/protocol'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import {
  applySessionSnapshot,
  clearSessions,
  getReviveTargets,
  getSession,
  markReviving,
  patchSessionStatus,
  removeSession,
  setAccountFilter,
  setCardError,
  upsertSession,
  useCardError,
  getHarnessGroups,
  getHarnessReviveTargets,
  getProjectGroups,
  useHarnessGroups,
  useHarnessReviveTargets,
  useProjectCards,
  useProjectGroups,
  useReviveTargets,
  useReviving,
  useSessionCard,
} from './sessions'

/**
 * 一覧のストア（テスト計画フェーズ5「ストア」）。
 *
 * 守るべき約束は3つ。
 * - 受信は **rAF でまとめてから一括で反映**する（1件ごとに通知しない）
 * - **カード単位に通知**する（1枚の状態変化で他の小窓を巻き込まない）
 * - **構造（箱の並びと所属）は状態の変化では動かない**（一覧の親が作り直されない）
 */

const A = 'aaaaaaaa-0000-0000-0000-000000000001'
const B = 'bbbbbbbb-0000-0000-0000-000000000002'
const C = 'cccccccc-0000-0000-0000-000000000003'
const PROJECT = '/home/example/dev/app'
const OTHER = '/home/example/dev/other'

/** ストアは rAF でまとめてから反映するので、テストでは即座に流す。 */
beforeEach(() => {
  clearSessions()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearSessions()
  clearProjects()
})

function meta(cardId: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: cardId,
    project: PROJECT,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 1_700_000_000_000,
    last_assistant_message: null,
    created_at: 1_700_000_000_000,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
    ...overrides,
  }
}

describe('一覧ストア', () => {
  it('カード1枚の購読は自分の変化だけを受け取る', () => {
    // ここが崩れると、フックがツールコールのたびに飛んでくるたびに
    // 12枚ぶんの小窓が再レンダリングの判定に入る
    applySessionSnapshot([meta(A), meta(B)])

    const cardA = renderHook(() => useSessionCard(A))
    const cardB = renderHook(() => useSessionCard(B))
    const rendersB = () => cardB.result.current

    const beforeB = rendersB()
    act(() => {
      patchSessionStatus({
        card_id: A,
        status: { kind: 'waiting_permission' },
        subagent_active: 0,
        last_activity_at: 1_700_000_001_000,
      })
    })

    expect(cardA.result.current?.status).toEqual({ kind: 'waiting_permission' })
    // B は同じオブジェクトのまま＝React から見て「変わっていない」
    expect(rendersB()).toBe(beforeB)
  })

  it('状態の差分では構造が変わらない', () => {
    applySessionSnapshot([meta(A), meta(B)])
    const { result } = renderHook(() => useProjectGroups())
    const before = result.current

    act(() => {
      patchSessionStatus({
        card_id: A,
        status: { kind: 'stalled' },
        subagent_active: 3,
        last_activity_at: 1_700_000_001_000,
      })
    })

    // 同じ配列を返し続ける＝一覧の親（箱）は作り直されない
    expect(result.current).toBe(before)
  })

  it('カードが増減すると構造が変わる', () => {
    const { result } = renderHook(() => useProjectGroups())
    expect(result.current).toHaveLength(0)

    act(() => upsertSession(meta(A)))
    expect(result.current).toHaveLength(1)
    expect(result.current[0].cards).toEqual([A])

    act(() => upsertSession(meta(B, { project: OTHER })))
    expect(result.current.map((group) => group.project)).toEqual([PROJECT, OTHER])

    act(() => removeSession(A))
    expect(result.current.map((group) => group.project)).toEqual([OTHER])
  })

  it('箱の並びも中の並びも最初に現れた順で安定する', () => {
    // 更新のたびに位置が入れ替わると、一覧を見ている側が目で追えなくなる
    applySessionSnapshot([
      meta('c', { project: '/dev/zzz', created_at: 1 }),
      meta('a', { project: '/dev/aaa', created_at: 2 }),
      meta('d', { project: '/dev/zzz', created_at: 3 }),
    ])
    const { result } = renderHook(() => useProjectGroups())

    expect(result.current.map((group) => group.project)).toEqual([
      '/dev/zzz',
      '/dev/aaa',
    ])
    expect(result.current[0].cards).toEqual(['c', 'd'])
  })

  it('まとめて届いた更新は一括で反映される', () => {
    applySessionSnapshot([meta(A)])
    const { result } = renderHook(() => useSessionCard(A))

    // 反映を保留させて「何フレーム要求したか」を数える
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })

    // バースト。1件ごとに通知していたら、この回数だけ描画が走る
    for (let index = 1; index <= 5; index += 1) {
      patchSessionStatus({
        card_id: A,
        status: { kind: 'working' },
        subagent_active: index,
        last_activity_at: 1_700_000_000_000 + index,
      })
    }

    expect(frames).toHaveLength(1)
    // 流す前は手元の値が動いていない（＝1件ごとに反映していない）
    expect(result.current?.subagent_active).toBe(0)

    act(() => frames[0](0))
    // 流したあとは最後の値になっている（途中の値は画面に出ない）
    expect(result.current?.subagent_active).toBe(5)
  })

  it('プロジェクト単位のカードは同じ配列を返し続ける', () => {
    // 毎回新しい配列を返すと useSyncExternalStore が無限に描き直す
    applySessionSnapshot([meta(A)])
    const found = renderHook(() => useProjectCards('local', PROJECT))
    const missing = renderHook(() => useProjectCards('local', '/dev/nowhere'))

    expect(found.result.current).toEqual([A])
    expect(missing.result.current).toEqual([])

    const before = missing.result.current
    missing.rerender()
    expect(missing.result.current).toBe(before)
  })

  it('ホームの箱の中身と useProjectCards は同じ並びを返す', () => {
    // **正が1本であることの担保**（並べ替え設計§2）。ホーム（`getProjectGroups`）と
    // PJT 専用画面（`useProjectCards`）が別々に並べ始めた瞬間、2つの画面の並びが
    // 食い違う。**わざと position を崩した入力**を与えて、両方が同じ順に直すことを見る
    applySessionSnapshot([
      { ...meta(A), position: 2 },
      { ...meta(B), position: 0 },
      { ...meta(C), position: 1 },
    ])

    const 箱 = getProjectGroups().find((group) => group.project === PROJECT)
    expect(箱).toBeDefined()

    const hook = renderHook(() => useProjectCards('local', PROJECT))
    expect(hook.result.current).toEqual([B, C, A])
    expect(箱?.cards).toEqual(hook.result.current)
  })

  it('知らないカードへの状態差分は捨てる', () => {
    // `session_upsert` より先に `status` が届くことがある。落ちてはいけない
    act(() =>
      patchSessionStatus({
        card_id: A,
        status: { kind: 'working' },
        subagent_active: 0,
        last_activity_at: 1,
      }),
    )
    const { result } = renderHook(() => useSessionCard(A))
    expect(result.current).toBeUndefined()
  })

  it('スナップショットは手元を置き換える', () => {
    // 再接続したときの作り直し。真実は常にサーバ側にある
    applySessionSnapshot([meta(A), meta(B)])
    applySessionSnapshot([meta(B)])

    const { result } = renderHook(() => useProjectGroups())
    expect(result.current[0].cards).toEqual([B])
  })

  it('スナップショットはフレームを待たずにその場で反映される', () => {
    // 「接続済みと出ているのに一覧がまだ空」という隙間を作らないための約束。
    // ここが崩れると、一覧が出るより先に「カードは0枚」と判断されてしまう
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })

    applySessionSnapshot([meta(A)])
    // rAF を1度も回していないのに、もう読める
    expect(getSession(A)).toBeDefined()
  })
})

/**
 * 起こし直しの印・断り・候補（復旧設計§9-3・§9-4・§9-5）。
 *
 * 印と断りは**カード単位**で持つ。全体に持つと、6枚を並べたときに一覧が丸ごと
 * 描き直される。候補のほうは**構造の購読で配る**——接続断は構造を変えないので、
 * ここで知らせないとホームの内訳だけが古いまま残る。
 */
describe('起こし直しの印と候補', () => {
  /** 接続断で、呼び戻し先を持っているカード */
  function stale(cardId: string, overrides: Partial<SessionMeta> = {}) {
    return meta(cardId, {
      agent_connected: false,
      claude_session_id: '2222',
      ...overrides,
    })
  }

  it('印は押したカードだけを鳴らす', () => {
    applySessionSnapshot([stale(A), stale(B)])
    const other = renderHook(() => useReviving(B))
    const target = renderHook(() => useReviving(A))

    act(() => markReviving(A))

    expect(target.result.current).toBe(true)
    expect(other.result.current).toBe(false)
  })

  it('サーバ由来の状態が届いたら印が消える', () => {
    // 居座らせると「復旧中…」のまま押せないカードが残る
    applySessionSnapshot([stale(A)])
    const { result } = renderHook(() => useReviving(A))
    act(() => markReviving(A))
    expect(result.current).toBe(true)

    act(() => upsertSession(stale(A, { status: { kind: 'starting' } })))

    expect(result.current).toBe(false)
  })

  it('断りを立てると、印も一緒に外れる', () => {
    // 断られたのに「復旧中…」が残ると、二度と押せないカードになる
    applySessionSnapshot([stale(A)])
    const reviving = renderHook(() => useReviving(A))
    const error = renderHook(() => useCardError(A))
    act(() => markReviving(A))

    act(() => setCardError(A, 'この PC が繋がっていません'))

    expect(reviving.result.current).toBe(false)
    expect(error.result.current).toBe('この PC が繋がっていません')
  })

  it('断りもカード単位で出る', () => {
    applySessionSnapshot([stale(A), stale(B)])
    const other = renderHook(() => useCardError(B))

    act(() => setCardError(A, '版が古い'))

    expect(other.result.current).toBeNull()
  })

  it('候補は実体が無いカードだけ', () => {
    applySessionSnapshot([
      meta(A),
      stale(B),
      meta('cccccccc-0000-0000-0000-000000000003', {
        status: { kind: 'ended', ok: true },
      }),
    ])

    expect(getReviveTargets()).toEqual([
      B,
      'cccccccc-0000-0000-0000-000000000003',
    ])
  })

  it('接続断になった瞬間に、構造の購読者へ届く', () => {
    // **接続断は構造を変えない**（同じ箱に同じカードが並んだまま）ので、
    // ここで鳴らさないとホームの内訳だけが古いまま残る
    applySessionSnapshot([meta(A)])
    const { result } = renderHook(() => useReviveTargets())
    expect(result.current).toEqual([])

    act(() => upsertSession(stale(A)))

    expect(result.current).toEqual([A])
  })

  it('絞り込みで見えていないカードは候補に入れない', () => {
    // 押した人が数を予測できること（要件）
    applySessionSnapshot([
      stale(A, { toml_account: 'しごと' }),
      stale(B, { toml_account: 'あそび' }),
    ])
    expect(getReviveTargets()).toEqual([A, B])

    act(() => setAccountFilter('しごと'))

    expect(getReviveTargets()).toEqual([A])
  })

  it('一覧の絞り込みは、開いている PJT の画面のカードを減らさない', () => {
    // 画面からカードが消えると、付けた添付ごと区画が捨てられる
    applySessionSnapshot([
      stale(A, { toml_account: 'しごと' }),
      stale(B, { toml_account: 'あそび' }),
    ])
    const { project } = getSession(B)!
    const cards = renderHook(() => useProjectCards('local', project))
    const before = cards.result.current
    expect(before).toContain(B)
    act(() => setAccountFilter('しごと'))
    expect(cards.result.current).toEqual(before)
    clearSessions()
    expect(renderHook(() => useProjectCards('local', project)).result.current).toEqual([])
  })

  it('後始末で印も断りも候補も畳まれる', () => {
    // ストアはモジュール単位で生き残るので、残すと次のテストへ漏れる
    applySessionSnapshot([stale(A)])
    markReviving(A)
    setCardError(A, '版が古い')

    clearSessions()

    expect(getReviveTargets()).toEqual([])
    const reviving = renderHook(() => useReviving(A))
    const error = renderHook(() => useCardError(A))
    expect(reviving.result.current).toBe(false)
    expect(error.result.current).toBeNull()
  })
})

describe('断りが消える契機', () => {
  function stale(cardId: string) {
    return meta(cardId, { agent_connected: false, claude_session_id: '2222' })
  }

  it('状態がふつうに流れてきただけでは消えない', () => {
    /*
      **カードは起こし直しの最中でなくても報告を送ってくる**（`statusLine` の再実行など）。
      一緒に畳むと、断りが**読む前に消える**——実際、権限モードの切替が断られた理由が
      E2E で1度も画面に出せなかった。
    */
    applySessionSnapshot([stale(A)])
    const { result } = renderHook(() => useCardError(A))
    act(() => setCardError(A, '切り替えられません'))

    act(() => upsertSession(stale(A)))

    expect(result.current).toBe('切り替えられません')
  })

  it('押し直したら、その操作の断りだけが消える', () => {
    // 古い断りが残っていると、今回の結果と読めてしまう
    applySessionSnapshot([stale(A)])
    const { result } = renderHook(() => useCardError(A))
    act(() => setCardError(A, '起こせませんでした', 'revive'))

    act(() => markReviving(A))

    expect(result.current).toBeNull()
  })

  it('押し直しても、別の操作の断りは残る', () => {
    /*
      **消えてよいのは「次に同じ操作が通った」ときだけ**（細かい修正 設計§7-3）。
      1本の文字列だったころは押し直しが全部を畳んでいたので、**隣の操作の断りが
      読まれる前に消えていた**。
    */
    applySessionSnapshot([stale(A)])
    const { result } = renderHook(() => useCardError(A))
    act(() => setCardError(A, '切り替えられません', 'permission_mode'))

    act(() => markReviving(A))

    expect(result.current).toBe('切り替えられません')
  })

  it('カードごと消えたら消える', () => {
    applySessionSnapshot([stale(A)])
    const { result } = renderHook(() => useCardError(A))
    act(() => setCardError(A, '切り替えられません'))

    act(() => removeSession(A))

    expect(result.current).toBeNull()
  })
})


const HARNESS_DIR = '/home/example/.claude'

function frame(id: string, path: string, kind: ProjectKind, position = 0): ProjectView {
  return { id, host: 'local', path, created_at: 1, position, kind }
}

describe('ハーネスの箱', () => {
  it('ハーネスの枠は PJT の箱に入らず、ハーネスの箱に入る', () => {
    applyProjectSnapshot([
      frame('p', PROJECT, 'project'),
      frame('h', HARNESS_DIR, 'harness'),
    ])

    expect(getProjectGroups().map((group) => group.project)).toEqual([PROJECT])
    expect(getHarnessGroups().map((group) => group.project)).toEqual([HARNESS_DIR])
    expect(getHarnessGroups()[0].kind).toBe('harness')
    expect(getProjectGroups()[0].kind).toBe('project')
  })

  it('ハーネスの枠のカードは PJT の箱に入らない', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR }), meta(B)])

    expect(getHarnessGroups()[0].cards).toEqual([A])
    expect(getProjectGroups().map((group) => group.project)).toEqual([PROJECT])
    expect(getProjectGroups()[0].cards).toEqual([B])
  })

  it('枠を持たないカードは今までどおり PJT の箱になる', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: OTHER })])

    expect(getProjectGroups().map((group) => group.project)).toEqual([OTHER])
    expect(getProjectGroups()[0].projectId).toBeUndefined()
    expect(getHarnessGroups()[0].cards).toEqual([])
  })

  it('枠の種類が変わると、箱が反対の一覧へ移りカードもついていく', () => {
    applyProjectSnapshot([frame('x', HARNESS_DIR, 'project')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR })])
    expect(getProjectGroups()[0].cards).toEqual([A])
    expect(getHarnessGroups()).toEqual([])

    act(() => applyProjectSnapshot([frame('x', HARNESS_DIR, 'harness')]))

    expect(getProjectGroups()).toEqual([])
    expect(getHarnessGroups()[0].cards).toEqual([A])
  })

  it('useProjectCards はハーネスの箱のカードも返す', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR })])

    const found = renderHook(() => useProjectCards('local', HARNESS_DIR))

    expect(found.result.current).toEqual([A])
  })

  it('useHarnessGroups は構造が変わったときだけ別の配列を返す', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR })])
    const { result } = renderHook(() => useHarnessGroups())
    const before = result.current

    act(() => {
      patchSessionStatus({
        card_id: A,
        status: { kind: 'waiting_permission' },
        subagent_active: 0,
        last_activity_at: 1_700_000_001_000,
      })
    })

    expect(result.current).toBe(before)
  })

  it('起こし直しの候補は箱の種類ごとに分かれる', () => {
    applyProjectSnapshot([
      frame('p', PROJECT, 'project'),
      frame('h', HARNESS_DIR, 'harness'),
    ])
    applySessionSnapshot([
      meta(A, { project: PROJECT, agent_connected: false }),
      meta(B, { project: HARNESS_DIR, agent_connected: false }),
    ])

    expect(getReviveTargets()).toEqual([A])
    expect(getHarnessReviveTargets()).toEqual([B])
  })

  it('ハーネスの候補だけが変わったときも、購読者へ届く', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR })])
    const { result } = renderHook(() => useHarnessReviveTargets())
    expect(result.current).toEqual([])

    act(() => upsertSession(meta(A, { project: HARNESS_DIR, agent_connected: false })))

    expect(result.current).toEqual([A])
    expect(getReviveTargets()).toEqual([])
  })

  it('絞り込みは両方の一覧に効く', () => {
    applyProjectSnapshot([
      frame('p', PROJECT, 'project'),
      frame('h', HARNESS_DIR, 'harness'),
    ])
    applySessionSnapshot([
      meta(A, { project: PROJECT, toml_account: 'しごと' }),
      meta(B, { project: HARNESS_DIR, toml_account: 'あそび' }),
    ])

    act(() => setAccountFilter('しごと'))

    expect(getProjectGroups().map((group) => group.project)).toEqual([PROJECT])
    expect(getHarnessGroups()).toEqual([])
  })

  it('後始末でハーネスの箱と候補も畳まれる', () => {
    applyProjectSnapshot([frame('h', HARNESS_DIR, 'harness')])
    applySessionSnapshot([meta(A, { project: HARNESS_DIR, agent_connected: false })])
    expect(getHarnessReviveTargets()).toEqual([A])

    clearSessions()
    clearProjects()

    expect(getHarnessGroups()).toEqual([])
    expect(getHarnessReviveTargets()).toEqual([])
  })
})
