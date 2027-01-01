import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { Activity, type ReactNode } from 'react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionView } from './SessionView'
import type { SessionMeta } from '@/lib/protocol'
import {
  applySessionSnapshot,
  clearSessions,
  clearBranching,
  markBranching,
  markReviving,
  setCardError,
} from '@/stores/sessions'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { isSessionOnScreen } from '@/stores/seenSessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useSettingsStore } from '@/stores/settings'
import { useWsStore } from '@/stores/ws'
import { settingsFixture } from '@/test/fixtures'

/**
 * 別の PC の画面が「どれくらいの間隔で届くか」の表示（セルフホスト化設計§11-3）。
 *
 * # なぜこれを固定するのか
 *
 * リモートのターミナルは、何もしていない間は間隔をあけて届く（既定20秒）。数字が
 * 出ていないと、**「相手が止まっている」と「間引かれているだけ」が同じに見える**。
 * 逆に、この PC のセッションでは生バイトがそのまま届くので、出すと嘘になる。
 *
 * 「出る条件」と「出ない条件」の両方を見るのがこのテストの要点で、片方だけだと
 * 「いつも出る」実装でも通ってしまう。
 */

const CARD = '11111111-2222-3333-4444-555555555555'
const NOW = 1_700_000_000_000

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: CARD,
    project: '/home/example/dev/app',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: NOW,
    last_assistant_message: null,
    created_at: NOW,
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

/**
 * `SessionView` は行き来の導線（`Link`）を持つので、**ルータの中でしか描けない**。
 * 被せ方の前例は `GroupView.test.tsx`。
 */
function renderView(props: { compact?: boolean; handle?: ReactNode } = {}) {
  return render(
    <MemoryRouter>
      <SessionView cardId={CARD} {...props} />
    </MemoryRouter>,
  )
}

function settings(screen_interval_ms: number) {
  useSettingsStore.setState({
    settings: settingsFixture({
      intervals: {
        sync_interval_secs: 20,
        screen_interval_ms,
        scrollback_lines: 1000,
      },
    }),
    loading: false,
  })
}

beforeEach(() => {
  clearSessions()
  clearAllTranscripts()
  /*
    **記憶はファイル全体で消す。** 以前はファイルの節の中だけで消していたので、
    あの節が書いた「サイドバーが開いている」が**後ろの8節へ漏れていた**——
    あちらは fetch を差し替えていないので、素の口へ問い合わせに行く形になっていた。

    主張の対象がそこに触っていなかったから緑だっただけで、前提としては壊れている。
    覚える鍵が増えるほど漏れ方も増えるので、入口を1つにする。
  */
  globalThis.localStorage.clear()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearSessions()
  clearAllTranscripts()
})

describe('SessionView の更新間隔表示', () => {
  it('別の PC のターミナルを開いていると出る', async () => {
    settings(20_000)
    applySessionSnapshot([meta({ agent_id: 'agent-1' })])

    renderView({ compact: true })
    // 横並びも構造化ビューで始まるので、ターミナルへ切り替えてから見る
    expect(screen.queryByTestId('screen-interval')).toBeNull()
    await userEvent.click(screen.getByTestId('terminal-toggle'))

    expect(screen.getByTestId('screen-interval')).toHaveTextContent('更新間隔 20秒')
  })

  it('この PC のセッションでは出さない', () => {
    // ローカルは生バイトが直に届くので、間隔という概念が無い（設計§7-2）
    settings(20_000)
    applySessionSnapshot([meta({ agent_id: null })])

    renderView({ compact: true })

    expect(screen.queryByTestId('screen-interval')).toBeNull()
  })

  it('構造化ビューを見ているときは出さない', () => {
    // 更新間隔が効くのは画面配信だけ（要件5-5）。履歴や指示送信は間隔と無関係なので、
    // 構造化ビューの脇に出すと「履歴も20秒遅れる」と誤解させる
    settings(20_000)
    applySessionSnapshot([meta({ agent_id: 'agent-1' })])

    renderView()

    expect(screen.queryByTestId('screen-interval')).toBeNull()
  })
})

/**
 * セッション専用画面の左パネル（設計§28）。
 *
 * **PJT 専用画面と同じ部品・同じ経路**で出す。ここが別実装になると、片方だけ直した
 * ときに辿り方や相対パスの基準が食い違う——同じ列挙の口を使う部品が2つの作法を
 * 持ってはいけない、という §13 の約束がそのまま効く。
 */
describe('セッション専用画面のファイル', () => {
  beforeEach(() => {
    globalThis.localStorage?.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            path: '/home/example/dev/app',
            entries: [{ name: 'MyDocs', kind: 'dir', is_project: false }],
            truncated: false,
          }),
          { status: 200 },
        ),
      ),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('切り替えボタンでサイドバーが開き、そのセッションの枠から始まる', async () => {
    clearSessions()
    applySessionSnapshot([meta()])
    useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
    renderView()

    expect(screen.queryByTestId('project-files-panel')).toBeNull()
    await userEvent.click(screen.getByTestId('project-files-toggle'))

    expect(screen.getByTestId('project-files-panel')).toBeInTheDocument()
    // 起点はそのセッションの作業ディレクトリ（PJT 専用画面と同じ根拠）
    await waitFor(() =>
      expect(screen.getByTestId('folder-browser')).toHaveAttribute(
        'data-path',
        '/home/example/dev/app',
      ),
    )
  })

  it('横並び（compact）では出さない', () => {
    clearSessions()
    applySessionSnapshot([meta()])
    useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
    renderView({ compact: true })

    // PJT 専用画面が既に持っているので、セッションの数だけ同じものを出さない
    expect(screen.queryByTestId('project-files-toggle')).toBeNull()
  })
})

/**
 * セッション画面の復旧ボタン（復旧設計§9-2・§9-4・§9-5）。
 *
 * **「セッション画面」は2つを指す**——専用画面（`/s/:cardId`）と、PJT 専用画面に
 * 横並びで出る各区画（`compact`）である（利用者の語法）。道具列は `compact` の分岐の
 * 外にあるので、そこへ置けば両方へ出る。**十字ボタンを横並びで出さなかった前例に
 * 引きずられない**——あれは宛先が1つに定まらないためで、復旧は宛先がカードごとに一意。
 *
 * この画面には**「接続断」の表示そのものが無い**ので、このボタンがその合図を兼ねる。
 */
describe('SessionView の復旧', () => {
  const PC = '77777777-7777-7777-7777-777777777777'

  function stale(overrides: Partial<SessionMeta> = {}): SessionMeta {
    return meta({
      agent_connected: false,
      claude_session_id: '22222222-2222-2222-2222-222222222222',
      ...overrides,
    })
  }

  function show(session: SessionMeta, compact = false) {
    clearSessions()
    applySessionSnapshot([session])
    renderView({ compact })
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    useWsStore.setState({ revive: vi.fn() })
  })

  it('実体があるカードでは、同じボタンが点灯している', () => {
    // **消えるのではなく、意味が入れ替わる**（設計§15-1）。畳めるのは
    // 「スリープが出る条件」と「復旧が出る条件」が互いの否定だから
    show(meta({ agent_connected: true }))
    const button = screen.getByTestId('power-card')
    expect(button).toHaveAttribute('data-power', 'on')
    expect(button).toHaveAttribute('data-action', 'sleep')
    expect(button).toHaveAttribute('aria-label', 'スリープ')
  })

  it('どの状態でも、電源ボタンはちょうど1つ', () => {
    // **これが「畳めた」ことの証明そのもの。** 2つ出る＝両方の条件が真、
    // 0個＝両方偽で、どちらも起きないことが畳んだ根拠だった
    for (const 場面 of [
      meta({ agent_connected: true }),
      stale(),
      stale({ status: { kind: 'ended', ok: true } }),
      stale({ claude_session_id: null }),
    ]) {
      show(場面)
      expect(screen.getAllByTestId('power-card')).toHaveLength(1)
      cleanup()
    }
  })

  it('専用画面に出て、押すと起こし直すよう頼む', async () => {
    const revive = vi.fn()
    useWsStore.setState({ revive })
    show(stale())

    await userEvent.click(screen.getByTestId('power-card'))

    expect(revive).toHaveBeenCalledWith(CARD)
  })

  it('連打しても、2回目は捨てられる', async () => {
    // **1つに畳んだことで生まれた危険**（設計§15-1）。`Kill` から `ended` までには
    // 間があり、切り替わりをまたいだ2回目は**止めたつもりで起こす**ことになる
    const revive = vi.fn()
    useWsStore.setState({ revive })
    show(stale())

    const button = screen.getByTestId('power-card')
    await userEvent.click(button)
    await userEvent.click(button)

    expect(revive).toHaveBeenCalledTimes(1)
  })

  it('捨てているあいだも、見た目は動かさない', async () => {
    // `disabled` にすると点灯の輪が一瞬だけ灰色へ落ち、**壊れたように見える**
    useWsStore.setState({ revive: vi.fn() })
    show(stale())

    const button = screen.getByTestId('power-card')
    await userEvent.click(button)

    expect(button).toBeEnabled()
  })

  it('横並び（compact）でも出る', () => {
    // 宛先がカードごとに一意なので、十字ボタンと違って曖昧にならない（設計§9-2）
    show(stale(), true)
    const button = screen.getByTestId('power-card')
    expect(button).toHaveAttribute('data-power', 'off')
    expect(button).toHaveAttribute('data-action', 'revive')
  })

  it('押せないときも出て、理由が読める', () => {
    useSettingsStore.setState({
      settings: settingsFixture({
        agents: [
          {
            id: PC,
            name: '仕事用ノート',
            last_seen_at: 1,
            connected: false,
            supports_revive: true,
          },
        ],
      }),
      loading: false,
    })
    show(stale({ agent_id: PC }))

    const button = screen.getByTestId('power-card')
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-tip', 'この PC が繋がっていません')
    // **理由は目印にも載せる。** 押せない3通りを見分ける道を消さない（設計§15-1）
    expect(button).toHaveAttribute('data-state', 'pc-offline')
  })

  it('終了したカードでは、起こし直すモードを静的に見せる', () => {
    // 終了するとピッカーが消えるので、**押す前にモードが見えなくなる**。
    // 実機の記録では23枚とも bypassPermissions だった（設計§15-4）ので飾りではない
    show(
      stale({
        status: { kind: 'ended', ok: true },
        permission_mode: 'bypassPermissions',
      }),
    )

    const badge = screen.getByTestId('revive-mode')
    expect(badge).toHaveTextContent('自動承認')
    expect(badge.dataset.mode).toBe('bypassPermissions')
  })

  it('接続断（未終了）ではピッカーが出ているので、二重に出さない', () => {
    show(stale({ permission_mode: 'bypassPermissions' }))
    expect(screen.queryByTestId('revive-mode')).toBeNull()
  })

  it('押している間は印が付き、二度押せない', () => {
    // **文字を出す場所が無くなった**ので、進んでいることは動きで伝える（設計§15-1）。
    // 「止まっているから押せない」のか「働いているから押せない」のかを分ける
    show(stale())
    act(() => markReviving(CARD))

    const button = screen.getByTestId('power-card')
    expect(button).toHaveAttribute('data-busy', 'true')
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-tip', '起こしています…')
  })

  it('断りはこの画面に出る', () => {
    // 横並びのとき、画面全体の帯へ出すとどのカードの話か分からなくなる（設計§9-5）
    show(stale(), true)
    act(() => setCardError(CARD, 'この PC の版が古くて対応していません'))

    expect(screen.getByTestId('card-error')).toHaveTextContent(
      'この PC の版が古くて対応していません',
    )
  })
})

/**
 * 行き来の導線（設計§3・§4）。
 *
 * **「セッション画面」は2つを指す**——単独の専用画面（`/s/:cardId`）と、PJT 専用画面に
 * 横並びで出る各区画（`compact`）である。行き先はその2つで**逆になる**：単独画面からは
 * その PJT へ、区画からはそのセッションへ。
 *
 * どちらの側でも「在るもの」と「無いもの」を**対で**見る。**無いことだけを見る主張は、
 * セレクタが的外れでも通る**ので、片方だけだと「何も描かれていない」実装でも緑になる。
 */
/**
 * 画面の行き来（設計§17-3）。**入り口が2つに割れていたのを1つにした。**
 *
 * 以前は「横並びは文字の『開く』、単独画面は PJT 名のリンク」で、**片側だけに出す
 * 正しい例**として扱っていた（行き先がいま居る画面になるため）。**切替ボタンには
 * その理由が当たらない**——あれは常に別の画面へ行く。
 */
describe('SessionView の行き来は、1つの切替ボタン', () => {
  const PROJECT = encodeURIComponent('/home/example/dev/app')

  function show(compact = false) {
    clearSessions()
    applySessionSnapshot([meta()])
    return render(
      <MemoryRouter initialEntries={[`/s/${CARD}`]}>
        <Routes>
          <Route path="/" element={<p>一覧に居ます</p>} />
          <Route path="/p/:host/:project" element={<p>PJT の画面です</p>} />
          <Route path="/s/:cardId" element={<SessionView compact={compact} cardId={CARD} />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    useWsStore.setState({ kill: vi.fn(), archive: vi.fn(), revive: vi.fn() })
  })

  it('両方の画面に出て、向きだけが変わる', () => {
    // **同じボタンだと分かることが要件**（設計§17-3）。色や器で分けない
    show()
    expect(screen.getByTestId('zoom-toggle')).toHaveAttribute('data-zoom', 'out')
    cleanup()

    show(true)
    expect(screen.getByTestId('zoom-toggle')).toHaveAttribute('data-zoom', 'in')
  })

  it('単独画面では、押すと PJT の画面へ移る', async () => {
    show()
    await userEvent.click(screen.getByTestId('zoom-toggle'))
    expect(screen.getByText('PJT の画面です')).toBeInTheDocument()
  })

  it('別の PC のセッションでも、その PC の PJT 画面を指す', async () => {
    const PC = '77777777-7777-7777-7777-777777777777'
    clearSessions()
    applySessionSnapshot([meta({ agent_id: PC })])
    render(
      <MemoryRouter initialEntries={[`/s/${CARD}`]}>
        <Routes>
          <Route
            path={`/p/${PC}/${PROJECT}`}
            element={<p>その PC の画面です</p>}
          />
          <Route path="/s/:cardId" element={<SessionView cardId={CARD} />} />
        </Routes>
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByTestId('zoom-toggle'))
    expect(screen.getByText('その PC の画面です')).toBeInTheDocument()
  })

  it('「開く」の文字とパスのリンクは、どちらも無くなっている', () => {
    show(true)
    expect(screen.queryByTestId('to-session')).toBeNull()
    expect(screen.queryByTestId('to-project')).toBeNull()
    expect(screen.queryByText('開く')).toBeNull()
  })
})

/**
 * 帯とセッションの操作列（設計§17-1・`DESIGN.md` §39.2・§39.3）。
 *
 * **置き場所は「効く相手」で決まる。** 画面ぜんぶに効くものは帯、セッション1本に
 * 効くものはその区画の真上。**1本しか無い画面では両者が同じ場所に見える**ので、
 * **横並びと単独画面の両方で見る**——片方だけ見ている限り取り違えに気づけない。
 */
describe('SessionView の操作列は、区画の真上', () => {
  function rowOf(testId: string): string | null {
    const element = screen.queryByTestId(testId)
    return element?.closest('[data-row]')?.getAttribute('data-row') ?? null
  }

  function show(session: SessionMeta, compact = false) {
    clearSessions()
    applySessionSnapshot([session])
    renderView({ compact })
  }

  /** その目印が、操作列（＝端末と同じ列）の中に居るか */
  function 列の中(testId: string): boolean {
    return screen.getByTestId(testId).closest('[data-testid="session-ops"]') !== null
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    useWsStore.setState({ kill: vi.fn(), archive: vi.fn(), revive: vi.fn() })
  })

  it('セッションに効くものは、両方の画面で操作列の中に居る', () => {
    /*
      **これが §39.3 の本体。** 以前は `header`（取り合いの器の外）に居たので、
      セッション専用画面では**サイドバーごと跨いだ全幅の帯**になっていた。
      横並びはサイドバーが無いぶん**たまたま**区画の真上に来ていただけである。
    */
    const 費用 = {
      total_cost_cents: 6_477,
      total_api_duration_ms: 1_234_567,
      total_duration_ms: 8_100_000,
      total_lines_added: 320,
      total_lines_removed: 97,
    }
    for (const compact of [false, true]) {
      // **元の会話のIDを持たせる。** メモは `ClaudeSessionId` に紐づくので、
      // 名乗る前のセッションには入口が出ない（紐づけ先が無い）
      show(meta({ agent_connected: true, claude_session_id: 'sess-1', cost: 費用 }), compact)
      for (const 目印 of [
        'elapsed',
        'model-picker',
        'permission-mode-picker',
        'terminal-toggle',
        'zoom-toggle',
        'power-card',
        'close-card',
        // コンテキストの使い具合も**セッションに効くもの**（コンテキスト残量設計§6）。
        // `compact` で分岐していないので、1箇所置けば両方に出る
        'ctx-gauge',
        // **メモも両方の画面に出る**（メモ設計§6-2）。**枝分かれと同じ扱いにしない**——
        // あちらが未登録なのは「片側にしか出さないから」であって、メモには
        // 当てはまらない。ここを省くと、**要件11（片方だけに作って「入れた」と
        // 言わない）が守られていないまま緑になる**
        'memo-toggle',
        // **費用もセッションに効くもの**（status 設計「この値は誰のものか」——費用は
        // セッションごと、使用上限はアカウントごと）。`compact` の分岐の外に置いて
        // あるので、1箇所で両方に出る。
        //
        // **ここへ登録する意味は、隣の2本と違う。** 「横並びでも出る」は*両方の画面に
        // 在るか*を、「2行目に居る」は*`data-row` の値*を見ている。**このリストだけが
        // `session-ops` の器の中に居るかを見ており、§33 の禁止「セッションに効く操作を
        // 画面の帯へ上げる」を守る唯一の検査である**——器の外へ出しても、隣の2本は
        // 緑のまま通る。
        //
        // **1件目がここへ「次に操作列へ何かを足す人は、まずこのリストを見ること」と
        // 残していた。このイシューがその「次の人」だった。**
        'session-info',
      ]) {
        expect(列の中(目印), `${目印} が操作列の外に居る（compact=${compact}）`).toBe(true)
      }
      cleanup()
    }
  })

  it('画面に効くものは帯に残る', () => {
    show(meta())
    const 帯 = screen.getByTestId('screen-bar')
    expect(帯.querySelector('[data-testid="project-files-toggle"]')).not.toBeNull()
    expect(帯.querySelector('[data-testid="close-session"]')).not.toBeNull()
    // 逆に、セッションに効くものが紛れ込んでいないこと
    expect(帯.querySelector('[data-testid="power-card"]')).toBeNull()
    expect(帯.querySelector('[data-testid="zoom-toggle"]')).toBeNull()
  })

  /*
    **枝分かれのボタンは PJT 専用画面にだけ出る**（ブランチ設計§7-1・§10-1）。

    上の「セッションに効くものは、両方の画面で操作列の中に居る」の一覧へは
    **登録しない**——あれは目印を**両方の画面で**数えるループなので、
    登録した瞬間に `compact=false` の側で落ちる。**そこには出さないボタンだから**である。
    代わりに、隣の `'画面に効くものは帯に残る'` と同じ形（在るべき側に在る／
    無いべき側に無い）で対にして見る。
  */
  it('枝分かれは横並びにだけ出て、単独の画面には出ない', () => {
    show(meta({ status: { kind: 'waiting_input' }, last_assistant_message: 'はい' }), true)
    const 横並び = screen.getByTestId('branch-card')
    expect(横並び.closest('[data-testid="session-ops"]')).not.toBeNull()
    cleanup()

    show(meta({ status: { kind: 'waiting_input' }, last_assistant_message: 'はい' }))
    expect(screen.queryByTestId('branch-card')).toBeNull()
  })

  it('枝分かれを足しても、操作列は2行のまま', () => {
    // **罠2**（ブランチ設計§10-2）。段を折り返した瞬間に、行数を数えている4箇所が落ちる
    show(meta({ status: { kind: 'waiting_input' }, last_assistant_message: 'はい' }), true)
    const ops = screen.getByTestId('session-ops')
    expect(ops.querySelectorAll('[data-row]')).toHaveLength(2)
    expect(screen.getByTestId('branch-card').closest('[data-row]')?.getAttribute('data-row')).toBe(
      '1',
    )
  })

  it('メモを足しても、操作列は2行のまま', () => {
    // 枝分かれと同じ罠（メモ設計§6-2）。**折り返した瞬間に、行数を数えている
    // 5箇所が落ちる**
    show(meta({ agent_connected: true, claude_session_id: 'sess-1' }))
    const ops = screen.getByTestId('session-ops')
    expect(ops.querySelectorAll('[data-row]')).toHaveLength(2)
    expect(
      screen.getByTestId('memo-toggle').closest('[data-row]')?.getAttribute('data-row'),
    ).toBe('1')
  })

  it('メモのボタンは右のボタンの並びの、枝分かれのすぐ左に居て、同じ見た目を使う（修正ラッシュ_2026-1206-0342 要望6）', () => {
    show(meta({ status: { kind: 'waiting_input' }, last_assistant_message: 'はい', claude_session_id: 'sess-1' }), true)
    const メモ = screen.getByTestId('memo-toggle')
    expect(メモ.nextElementSibling).toBe(screen.getByTestId('branch-card').parentElement)
    expect(メモ.className).toContain('ops-raised')
    expect(screen.getByTestId('nickname-edit').nextElementSibling).not.toBe(メモ)
    cleanup()

    show(meta({ agent_connected: true, claude_session_id: 'sess-1' }))
    const 並び = screen.getByTestId('power-card').parentElement?.parentElement
    expect(並び?.contains(screen.getByTestId('memo-toggle'))).toBe(true)
  })

  it('情報を見る入口は2行目の「i」のすぐ右に、検索・サブエージェントの順で並び、変更したファイルは「i」の窓の中に居る', async () => {
    for (const compact of [false, true]) {
      show(meta({ agent_connected: true, claude_session_id: 'sess-1' }), compact)
      const 入口 = ['history-search-toggle', 'subagent-toggle']
      for (const id of 入口) {
        expect(rowOf(id), `${id}（compact=${compact}）`).toBe('2')
      }
      const 群 = screen.getByTestId('history-search-toggle').parentElement!
      expect([...群.children].map((one) => one.getAttribute('data-testid'))).toEqual(入口)
      expect(screen.getByTestId('session-info').nextElementSibling).toBe(群)
      expect(screen.queryByTestId('changed-files-toggle')).toBeNull()
      await userEvent.click(screen.getByTestId('session-info'))
      expect(screen.getByTestId('session-info-card')).toContainElement(screen.getByTestId('changed-files-toggle'))
      cleanup()
    }
  })

  it('元の会話のIDが無いうちは、メモの入口を出さない', () => {
    // 紐づけ先が無いので書く場所が無い（設計 分かれ道1）。起こした直後、
    // CLI が名乗る前がこれに当たる
    show(meta({ agent_connected: true, claude_session_id: null }))
    expect(screen.queryByTestId('memo-toggle')).toBeNull()
  })

  it('待っても押せるようにならない状態でだけ押せず、理由が読める', () => {
    // ブランチ設計§3-4。**断るのは「待っても押せるようにならないもの」だけ**。
    // 作業中と停滞は 2026-09-07 に押せる側へ移した（下のテスト）
    // **2026-09-08 に起動中とスリープが押せる側へ移った**（§3-4-2。下のテスト）。
    // 残るのは「人が答えるまで動かない」と「動いたことすら分からない」の2つだけ
    const 押せない: readonly (readonly [SessionMeta['status'], string])[] = [
      [{ kind: 'waiting_permission' }, '権限確認'],
      [{ kind: 'unknown' }, '分からない'],
    ]
    for (const [status, 一部] of 押せない) {
      show(meta({ status, last_assistant_message: 'はい' }), true)
      const ボタン = screen.getByTestId('branch-card')
      expect(ボタン, `${status.kind} で押せてしまう`).toBeDisabled()
      // 押せないボタンはマウスの出来事を受けないので、理由は外側の箱が持つ
      expect(ボタン.parentElement?.getAttribute('data-tip') ?? '').toContain(一部)
      cleanup()
    }
  })

  it('作業中でも押せる（ターンの終わりはサーバが待つ）', () => {
    // **2026-09-07 に覆した。** かつては「しばらく後の別の地点で分かれる」ことを
    // 理由に断っていたが、**サーバがターンの終わりを待ってから撃つ**ようになり、
    // 分かれる地点が「いまの作業が終わったところ」に定まったので理由が消えた。
    //
    // 断っていた間は、**割り込んで走っている作業を中止させるか、押せないかの二択**
    // だった（実機で前者を踏んだ）
    for (const status of [{ kind: 'working' }, { kind: 'stalled' }] as const) {
      show(meta({ status, last_assistant_message: 'はい' }), true)
      expect(screen.getByTestId('branch-card'), `${status.kind} で押せない`).toBeEnabled()
      cleanup()
    }
  })

  it('スリープと起動中でも押せる（サーバが起こしてから撃つ）', () => {
    // **2026-09-08 に覆した**（ブランチ設計§3-4-2。利用者の指定）。
    //
    // `/branch` は生きた claude にしか撃てないが、**そこから導くべきは「押せなく
    // する」ではなく「整えてから撃つ」**だった。サーバが寝ていたら起こし、枝を作り、
    // **最後に寝かせ直す**ので、押した人から見れば「元は寝たまま、枝だけ起きた」になる。
    //
    // **異常終了も同じ**——起こしてまた落ちるなら起こす段で断られるので、先回りして
    // 分けない（§3-6）
    const 押せる: readonly SessionMeta['status'][] = [
      { kind: 'ended', ok: true },
      { kind: 'ended', ok: false },
      { kind: 'starting' },
    ]
    for (const status of 押せる) {
      show(meta({ status, last_assistant_message: 'はい' }), true)
      expect(screen.getByTestId('branch-card'), `${status.kind} で押せない`).toBeEnabled()
      cleanup()
    }
  })

  it('待っている間、待っていると分かる文が出る', () => {
    // ブランチ設計§7-4（2026-09-07 の指定）。押したあと**何も出ないまま数十秒が過ぎる**
    // と、効かなかったのか待てばよいのかが区別できない。
    //
    // **いま何を待っているかは状態から導く**ので、サーバから段を運ばせていない
    const 席 = meta({ status: { kind: 'working' }, last_assistant_message: 'はい' })
    show(席, true)
    // 押す前は出ない（押していないのに待っているように見せない）
    expect(screen.queryByTestId('branch-progress')).toBeNull()

    act(() => {
      markBranching(席.card_id, 席.claude_session_id)
    })
    // 作業中は「ターンの終わりを待っている」と読める
    expect(screen.getByTestId('branch-progress').textContent ?? '').toContain('作業が終わって')

    cleanup()
    // 入力待ちなら、時間がかかることだけを言う
    const 待ち = meta({
      status: { kind: 'waiting_input' },
      last_assistant_message: 'はい',
    })
    show(待ち, true)
    act(() => {
      markBranching(待ち.card_id, 待ち.claude_session_id)
    })
    expect(screen.getByTestId('branch-progress').textContent ?? '').toContain('少し時間がかかります')

    cleanup()
    // **寝ている親では「起こしている」と読める**（§3-4-2）。段が長い（起こす → 枝 →
    // 呼び戻し → 寝かせ直す）ので、**どこまで進んだかが読めること**が要る
    const 寝ている = meta({
      status: { kind: 'ended', ok: true },
      last_assistant_message: 'はい',
    })
    show(寝ている, true)
    act(() => {
      markBranching(寝ている.card_id, 寝ている.claude_session_id)
    })
    expect(screen.getByTestId('branch-progress').textContent ?? '').toContain('起こしています')
  })

  it('ブランチを作っている間は、操作の行から入力欄までを幕で覆って押せなくする（修正ラッシュ_2026-1206-0342 要望34）', () => {
    const 席 = meta({ status: { kind: 'waiting_input' }, last_assistant_message: 'はい' })
    show(席, true)
    expect(screen.queryByTestId('branch-overlay')).toBeNull()

    act(() => {
      markBranching(席.card_id, 席.claude_session_id)
    })
    const 幕 = screen.getByTestId('branch-overlay')
    expect(幕.textContent ?? '').toContain('ブランチを作成しています')
    expect(within(幕).queryByTestId('branch-overlay-dismiss')).toBeNull()
    const 区画 = 幕.parentElement!
    const 中身 = [...区画.children].filter((child) => child !== 幕)
    expect(中身.length).toBeGreaterThan(0)
    for (const child of 中身) {
      expect(child.hasAttribute('inert'), child.outerHTML.slice(0, 80)).toBe(true)
    }
    expect(区画.contains(screen.getByTestId('session-ops'))).toBe(true)
    expect(区画.querySelector('[data-dock-layer]')?.hasAttribute('inert')).toBe(true)

    act(() => {
      clearBranching(席.card_id)
    })
    expect(screen.queryByTestId('branch-overlay')).toBeNull()
    expect(screen.getByTestId('session-ops').hasAttribute('inert')).toBe(false)
  })

  it('作業の終わりを待っている間だけ、幕を外して操作できる。枝分かれを撃つ段に進むと幕が戻る（修正ラッシュ_2026-1206-0342 要望34 のレビュー対応）', async () => {
    const 席 = meta({ status: { kind: 'working' }, last_assistant_message: 'はい' })
    show(席, true)
    act(() => {
      markBranching(席.card_id, 席.claude_session_id)
    })
    await userEvent.click(screen.getByTestId('branch-overlay-dismiss'))
    expect(screen.queryByTestId('branch-overlay')).toBeNull()
    expect(screen.getByTestId('session-ops').hasAttribute('inert')).toBe(false)
    expect(screen.getByTestId('branch-progress')).toHaveTextContent('ブランチを作成しています')

    cleanup()
    renderView({ compact: false })
    expect(screen.queryByTestId('branch-overlay')).toBeNull()
    expect(screen.getByTestId('branch-progress')).toHaveTextContent('ブランチを作成しています')

    act(() => {
      applySessionSnapshot([{ ...席, status: { kind: 'waiting_input' } }])
    })
    expect(screen.getByTestId('branch-overlay')).toBeTruthy()
    expect(screen.queryByTestId('branch-overlay-dismiss')).toBeNull()
    expect(screen.getByTestId('session-ops').hasAttribute('inert')).toBe(true)
  })

  it('入力待ちとサブ待ちでは押せる', () => {
    const 押せる: readonly SessionMeta['status'][] = [
      { kind: 'waiting_input' },
      { kind: 'waiting_subagents' },
    ]
    for (const status of 押せる) {
      show(meta({ status, last_assistant_message: 'はい' }), true)
      expect(screen.getByTestId('branch-card'), `${status.kind} で押せない`).toBeEnabled()
      cleanup()
    }
  })

  it('会話の有無で、画面が先回りして殺さない', () => {
    // ブランチ設計§3-4。**2026-09-06 に覆した。**
    //
    // かつては `last_assistant_message` が空なら押せなくしていたが、あの欄は `Stop` が
    // 運んできたときにだけ書かれるので、**呼び戻した席では必ず空**になる。つまり
    // **1本目の枝を作ると、2本目が作れなかった**（利用者が踏んだ形）。
    //
    // **画面は他のカードの履歴を持たない**ので、ここで判定すると必ず取りこぼす。
    // 会話の有無はサーバが履歴を見て断る。
    show(meta({ status: { kind: 'waiting_input' }, last_assistant_message: null }), true)
    expect(screen.getByTestId('branch-card')).toBeEnabled()
  })

  it('枝であることは、名前ではなく札で分かる', () => {
    // ブランチ設計§7-5・§6。**名前は利用者のもの**なので機械が書き換えない
    show(meta({ branched_from: '11111111-1111-4111-8111-111111111111' }), true)
    expect(screen.getByTestId('branch-badge')).toBeInTheDocument()
    cleanup()

    show(meta({ branched_from: '11111111-1111-4111-8111-111111111111' }), true)
    const 札の印 = screen.getByTestId('branch-badge').querySelector('svg')!.innerHTML
    expect(screen.getByTestId('branch-badge')).not.toHaveTextContent('枝')
    expect(screen.getByTestId('branch-card').querySelector('svg')!.innerHTML).toBe(札の印)
    cleanup()

    show(meta(), true)
    expect(screen.queryByTestId('branch-badge')).toBeNull()
  })

  it('横並びでは帯そのものを描かない（空の段を作らない）', () => {
    // サイドバー・PJT 名・✕ はどれも横並びでは出さないので、**中身が1つも残らない**
    // （`DESIGN.md` §39.4）。**§14-1「横並びでも1行目を出す」の撤回**
    show(meta(), true)
    expect(screen.queryByTestId('screen-bar')).toBeNull()
    expect(screen.getByTestId('session-ops')).toBeInTheDocument()
  })

  it('操作列はちょうど2行で、どこに何が居るかが決まっている', () => {
    show(meta({ agent_connected: true }))
    const ops = screen.getByTestId('session-ops')
    expect(ops.querySelectorAll('[data-row]')).toHaveLength(2)

    expect(rowOf('elapsed')).toBe('1')
    expect(rowOf('terminal-toggle')).toBe('1')
    expect(rowOf('zoom-toggle')).toBe('1')
    expect(rowOf('power-card')).toBe('1')
    expect(rowOf('close-card')).toBe('1')
    expect(rowOf('model-picker')).toBe('2')
    expect(rowOf('permission-mode-picker')).toBe('2')
  })

  it('セッションの名前も、両方の画面で操作列の1行目に居る', () => {
    // **名前はセッション1本に効く**ので、居場所は操作列（`DESIGN.md` §39.2）。
    // 画面の帯（`screen-bar`）へ上げると、横並びではあの帯ごと描かれないので
    // **名前だけが消える**。`compact` で分岐させないことを両方で見る
    for (const compact of [false, true]) {
      show(meta({ nickname: 'あとで直すやつ' }), compact)
      expect(列の中('session-name'), `名前が操作列の外に居る（compact=${compact}）`).toBe(
        true,
      )
      expect(rowOf('session-name')).toBe('1')
      expect(列の中('nickname-edit')).toBe(true)
      cleanup()
    }
  })

  it('名前を足しても、行はちょうど2つのまま', () => {
    // **行が増えると帯が伸び、横並びの区画がずれる**（`dashboard.spec.ts` と
    // `revive.spec.ts` が実物の高さで見ているものを、ここでは構造で見る）
    for (const 名前 of [
      { nickname: 'あとで直すやつ', session_title: null },
      { nickname: null, session_title: 'CLI が付けた名前' },
      { nickname: null, session_title: null },
    ]) {
      show(meta({ agent_connected: true, ...名前 }))
      expect(
        screen.getByTestId('session-ops').querySelectorAll('[data-row]'),
      ).toHaveLength(2)
      cleanup()
    }
  })

  it('利用者の名前が CLI の名前より優先され、出どころが印で分かる', () => {
    // **薄さは CSS なのでテストから見えない。** だから印を別に持つ（小窓と同じ）
    show(meta({ nickname: '自分で付けた', session_title: 'CLI が付けた' }))
    expect(screen.getByTestId('session-name').textContent).toBe('自分で付けた')
    expect(screen.getByTestId('session-name')).toHaveAttribute('data-nickname', 'user')
    cleanup()

    show(meta({ nickname: null, session_title: 'CLI が付けた' }))
    expect(screen.getByTestId('session-name').textContent).toBe('CLI が付けた')
    expect(screen.getByTestId('session-name')).toHaveAttribute('data-nickname', 'cli')
    cleanup()

    // どちらも無ければ**何も出さない**。小窓と違って場所を空けておく必要が無い
    // （帯は横並びなので、消えても他のカードが動かない）
    show(meta({ nickname: null, session_title: null }))
    expect(screen.queryByTestId('session-name')).toBeNull()
  })

  it('鉛筆を押すと、その場で名前を付けられる', () => {
    const setNickname = vi.fn()
    useWsStore.setState({ setNickname })
    show(meta({ nickname: null, session_title: null }))

    fireEvent.click(screen.getByTestId('nickname-edit'))
    const input = screen.getByTestId('nickname-input')
    fireEvent.change(input, { target: { value: '  帯から付けた  ' } })
    fireEvent.submit(input.closest('form')!)

    // **前後の空白は落とす**（設計§10）。小窓と同じ決まりを通ること
    expect(setNickname).toHaveBeenCalledWith(CARD, '帯から付けた')
  })

  it('操作の群は、間隔で2つに分かれている', () => {
    // 左は「見せ方を変える」、右は「始末する」（設計§17-6）。
    // **押し間違えたときの取り返しの付かなさが違う**
    show(meta({ agent_connected: true }))
    const 始末 = screen.getByTestId('power-card').parentElement
    expect(始末?.className).toContain('ml-')
    expect(始末?.querySelector('[data-testid="close-card"]')).not.toBeNull()
    expect(始末?.querySelector('[data-testid="terminal-toggle"]')).toBeNull()
  })

  it('条件付きのものが重なっても、行が増えない', () => {
    show(
      meta({
        status: { kind: 'unknown' },
        hooks_seen: false,
        agent_connected: false,
        claude_session_id: '22222222-2222-2222-2222-222222222222',
      }),
    )
    expect(screen.getByTestId('hook-warning')).toBeInTheDocument()
    expect(screen.getByTestId('power-card')).toHaveAttribute('data-power', 'off')
    expect(
      screen.getByTestId('session-ops').querySelectorAll('[data-row]'),
    ).toHaveLength(2)
  })

  it('最終活動の表記が変わっても、行の数も所属も変わらない', () => {
    // **放っておくだけで文字数が変わる唯一の要素**（このイシューの3件目）
    for (const 差 of [0, 30_000, 3 * 60_000, 12 * 86_400_000]) {
      show(meta({ last_activity_at: NOW - 差 }))
      expect(
        screen.getByTestId('session-ops').querySelectorAll('[data-row]'),
      ).toHaveLength(2)
      expect(rowOf('elapsed')).toBe('1')
      cleanup()
    }
  })
})
describe('SessionView のターミナルのトグル', () => {
  function show(compact = false) {
    clearSessions()
    applySessionSnapshot([meta()])
    renderView({ compact })
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
  })

  it('単独画面は切れた状態（構造化ビュー）で始まる', () => {
    show()
    expect(screen.getByTestId('terminal-toggle')).toHaveAttribute(
      'aria-checked',
      'false',
    )
    expect(screen.getByTestId('session-view')).toHaveAttribute(
      'data-view',
      'transcript',
    )
  })

  it('横並びも切れた状態（構造化ビュー）で始まる', () => {
    // 「PJT専用画面の既定を構造化ビューにする」。単独画面と同じ既定にそろえた
    show(true)
    expect(screen.getByTestId('terminal-toggle')).toHaveAttribute(
      'aria-checked',
      'false',
    )
    expect(screen.getByTestId('session-view')).toHaveAttribute(
      'data-view',
      'transcript',
    )
  })

  it('横並びでも、押すとターミナルへ切り替わる', async () => {
    show(true)
    await userEvent.click(screen.getByTestId('terminal-toggle'))
    expect(screen.getByTestId('terminal-toggle')).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByTestId('session-view')).toHaveAttribute(
      'data-view',
      'terminal',
    )
  })

  it('押すと行き来する', async () => {
    show()
    const toggle = screen.getByTestId('terminal-toggle')

    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('session-view')).toHaveAttribute(
      'data-view',
      'terminal',
    )

    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
  })

  it('押しボタンではなくスイッチとして読み上げられる', () => {
    // 見た目がトグルでも「押しボタン」と伝わると、いまどちらを見ているのか分からない
    show()
    expect(screen.getByTestId('terminal-toggle')).toHaveAttribute(
      'role',
      'switch',
    )
  })
})

describe('一覧と中身の開け閉め（閲覧の作り直し §4.4）', { timeout: 60_000 }, () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    clearSessions()
    clearAllTranscripts()
    applySessionSnapshot([meta()])
  })

  function 中身の材料() {
    appendNodes('11111111-2222-3333-4444-555555555555', [
      {
        id: 't1',
        parent: null,
        ts: 1_000,
        branch: 0,
        node: { kind: 'tool_call', name: 'Agent', input: { description: '調査' }, result: null, status: 'pending', subagent: null },
      },
      { id: 'agent:a1', parent: 't1', ts: 1_100, branch: 0, node: { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 } },
      {
        id: 'e1',
        parent: null,
        ts: 2_000,
        branch: 0,
        node: {
          kind: 'tool_call',
          name: 'Edit',
          input: { file_path: '/w/a.ts' },
          result: { filePath: '/w/a.ts', structuredPatch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+a'] }] },
          status: 'ok',
          subagent: null,
        },
      },
    ])
  }

  async function 一覧を開く(kind: 'subagent' | 'changed-files') {
    if (kind === 'changed-files') {
      await userEvent.click(screen.getByTestId('session-info'))
    }
    await userEvent.click(screen.getByTestId(`${kind}-toggle`))
  }

  async function 中身を開く(kind: 'subagent' | 'changed-files') {
    await 一覧を開く(kind)
    await userEvent.click((await screen.findAllByTestId(kind === 'subagent' ? 'subagent-entry' : 'changed-file-entry'))[0]!)
    return screen.findByTestId(`${kind}-viewer`)
  }

  it('「i」の窓の「変更したファイル」を押すと、窓が閉じて一覧が開き、閉じると「i」へ焦点が返る', async () => {
    renderView()
    act(() => 中身の材料())
    await userEvent.click(screen.getByTestId('terminal-toggle'))
    await userEvent.click(screen.getByTestId('session-info'))
    expect(screen.getByTestId('changed-files-count')).toHaveTextContent('1 件')
    await userEvent.click(screen.getByTestId('changed-files-toggle'))
    expect(screen.getByTestId('session-view')).toHaveAttribute('data-view', 'transcript')
    expect(screen.queryByTestId('session-info-card')).toBeNull()
    expect(await screen.findByTestId('changed-files-picker')).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('changed-file-entry')))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByTestId('changed-files-picker')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('session-info')))
    await 中身を開く('changed-files')
    await userEvent.click(screen.getByTestId('changed-files-back'))
    expect(document.activeElement).toBe(screen.getByTestId('session-info'))
  })

  it('変更したファイルの一覧を開いたまま「i」を押すと、一覧が閉じて窓が開いたままになる', async () => {
    renderView()
    act(() => 中身の材料())
    await 一覧を開く('changed-files')
    expect(screen.getByTestId('changed-files-picker')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('session-info'))
    await waitFor(() => expect(screen.queryByTestId('changed-files-picker')).toBeNull())
    expect(screen.getByTestId('session-info-card')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('changed-files-toggle'))
    expect(screen.queryByTestId('session-info-card')).toBeNull()
    expect(await screen.findByTestId('changed-files-picker')).toBeInTheDocument()
  })

  it.each(['subagent-toggle', 'history-search-toggle'])(
    'ターミナル表示で %s を押すと、構造化ビューへ切り替わってから開く',
    async (id) => {
      renderView()
      await userEvent.click(screen.getByTestId('terminal-toggle'))
      expect(screen.getByTestId('session-view')).toHaveAttribute('data-view', 'terminal')
      await userEvent.click(screen.getByTestId(id))
      expect(screen.getByTestId('session-view')).toHaveAttribute('data-view', 'transcript')
      expect(screen.getByTestId(id)).toHaveAttribute('aria-expanded', 'true')
    },
  )

  it('一覧を開いたままターミナルへ切り替えると、入口は閉じた状態に見え、押すと開き直る', async () => {
    renderView()
    await userEvent.click(screen.getByTestId('subagent-toggle'))
    expect(screen.getByTestId('subagent-toggle')).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(screen.getByTestId('terminal-toggle'))
    expect(screen.getByTestId('subagent-toggle')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(screen.getByTestId('subagent-toggle'))
    expect(screen.getByTestId('session-view')).toHaveAttribute('data-view', 'transcript')
    expect(screen.getByTestId('subagent-toggle')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('subagent-picker')).toBeInTheDocument()
  })

  it('一覧は同時に1つだけ開き、中身も同時に1つだけ出る', async () => {
    renderView()
    act(() => 中身の材料())
    await userEvent.click(screen.getByTestId('subagent-toggle'))
    await 一覧を開く('changed-files')
    expect(screen.queryByTestId('subagent-picker')).toBeNull()
    expect(screen.getByTestId('changed-files-picker')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await 中身を開く('subagent')
    await 中身を開く('changed-files')
    expect(screen.queryByTestId('subagent-viewer')).toBeNull()
    await 中身を開く('subagent')
    expect(screen.queryByTestId('changed-files-viewer')).toBeNull()
  })

  it('中身を開いている間は、検索の枠を隠して検索語を覚え、背後を操作の対象から外す。戻ると入口に焦点が返る', async () => {
    renderView()
    act(() => 中身の材料())
    await userEvent.click(screen.getByTestId('history-search-toggle'))
    await userEvent.type(screen.getByTestId('history-search-input'), 'abc')
    const 履歴 = screen.getByTestId('transcript-tree')
    await 中身を開く('subagent')
    await waitFor(() => expect(screen.getByTestId('history-search')).toHaveAttribute('hidden'))
    expect(履歴.closest('[inert]')).not.toBeNull()
    expect(履歴).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('subagent-back'))
    await waitFor(() => expect(screen.getByTestId('history-search')).not.toHaveAttribute('hidden'))
    expect(screen.getByTestId('history-search-input')).toHaveValue('abc')
    expect(screen.getByTestId('transcript-tree')).toBe(履歴)
    expect(履歴.closest('[inert]')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('subagent-toggle'))
  })

  it('中身を開いたまま虫めがねを押すと、中身が閉じて検索の枠が出る', async () => {
    renderView()
    act(() => 中身の材料())
    await 中身を開く('changed-files')
    await userEvent.click(screen.getByTestId('history-search-toggle'))
    expect(screen.queryByTestId('changed-files-viewer')).toBeNull()
    expect(screen.getByTestId('history-search-input')).toBeInTheDocument()
  })

  it('サブエージェントの中身を開いたまま虫めがねを押すと、中身の中を探す。親の検索語とは混ざらない', async () => {
    renderView()
    act(() => 中身の材料())
    await userEvent.click(screen.getByTestId('history-search-toggle'))
    await userEvent.type(screen.getByTestId('history-search-input'), '親の語')
    await 中身を開く('subagent')
    const 虫めがね = screen.getByTestId('history-search-toggle')
    expect(虫めがね).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(虫めがね)
    const 中身 = screen.getByTestId('subagent-content')
    expect(虫めがね).toHaveAttribute('aria-expanded', 'true')
    const 欄 = within(中身).getByTestId('history-search-input')
    expect(欄).toHaveValue('')
    await userEvent.type(欄, '子の語')
    await userEvent.click(虫めがね)
    expect(within(中身).queryByTestId('history-search')).toBeNull()
    await userEvent.click(screen.getByTestId('subagent-back'))
    expect(screen.getByTestId('history-search-input')).toHaveValue('親の語')
  })

  it('書く欄に焦点がある間も Alt+↑↓ で前後の1体へ移り、書きかけと焦点は動かない', async () => {
    renderView()
    act(() => {
      中身の材料()
      appendNodes('11111111-2222-3333-4444-555555555555', [
        { id: 't2', parent: null, ts: 3_000, branch: 0, node: { kind: 'tool_call', name: 'Agent', input: { description: '二つ目' }, result: null, status: 'pending', subagent: null } },
        { id: 'agent:a2', parent: 't2', ts: 3_100, branch: 0, node: { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 } },
      ])
    })
    await 中身を開く('subagent')
    const 欄 = screen.getByTestId('composer-input')
    await userEvent.type(欄, '書きかけ')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('1 / 2')
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => expect(screen.getByTestId('viewer-position')).toHaveTextContent('2 / 2'))
    expect(欄).toHaveValue('書きかけ')
    expect(document.activeElement).toBe(欄)
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}')
    await waitFor(() => expect(screen.getByTestId('viewer-position')).toHaveTextContent('1 / 2'))
    expect(document.activeElement).toBe(欄)
    await userEvent.keyboard('{Escape}')
    expect(screen.getByTestId('subagent-viewer')).toBeInTheDocument()
  })

  it('入口のボタンに焦点がある間も Esc と Alt+↓ が効き、書く欄からは効かない', async () => {
    renderView()
    act(() => 中身の材料())
    await 中身を開く('subagent')
    screen.getByTestId('subagent-toggle').focus()
    const 欄 = screen.getByTestId('session-view').querySelector('textarea')
    if (欄) {
      欄.focus()
      await userEvent.keyboard('{Escape}')
      expect(screen.getByTestId('subagent-viewer')).toBeInTheDocument()
      screen.getByTestId('subagent-toggle').focus()
    }
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('subagent-viewer')).toBeNull())
  })
})

describe('SessionView の ✕（閉じる）', () => {
  function show(compact = false) {
    clearSessions()
    applySessionSnapshot([meta()])
    renderView({ compact })
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
  })

  it('単独画面に出る', () => {
    show()
    expect(screen.getByTestId('close-session')).toBeInTheDocument()
  })

  it('横並びには出ない', () => {
    show(true)
    expect(screen.queryByTestId('close-session')).toBeNull()
  })

  it('読み上げ用の名前が付いている', () => {
    show()
    expect(screen.getByTestId('close-session')).toHaveAttribute(
      'aria-label',
      '閉じる',
    )
  })

  it('帯にはこれだけが残る（始末のボタンは操作列へ移った）', () => {
    /*
      **§15-2 の「間隔で分ける」は、分ける場所が移った**（設計§17-6・§17-7）。
      電源とゴミ箱は**セッションに効く**ので操作列へ、✕ は**画面に効く**ので帯に残る
      ——`DESIGN.md` §39.2「操作は、それが効く相手と同じ入れ子に置く」。
    */
    show()
    const 帯 = screen.getByTestId('screen-bar')
    const 並び = Array.from(帯.querySelectorAll('button')).map(
      (b) => b.dataset.testid,
    )
    expect(並び).toEqual(['project-files-toggle', 'close-session'])
    expect(screen.getByTestId('close-session').className).toContain('ml-auto')
  })
})

describe('SessionView の ✕ の行き先は、枠の一覧が届くまで決めない', () => {
  function 開く(entries: string[]) {
    clearSessions()
    applySessionSnapshot([meta()])
    return render(
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Routes>
          <Route path="/" element={<p>PJT の一覧に居ます</p>} />
          <Route path="/harness" element={<p>ハーネスの一覧に居ます</p>} />
          <Route path="/s/:cardId" element={<SessionView cardId={CARD} />} />
        </Routes>
      </MemoryRouter>,
    )
  }

  beforeEach(() => {
    clearProjects()
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    useWsStore.setState({ kill: vi.fn(), archive: vi.fn(), revive: vi.fn() })
  })

  afterEach(() => {
    clearProjects()
  })

  it('枠の一覧が届く前に押すと、届くまで動かず、ハーネスの枠だと分かればハーネスの一覧へ行く', async () => {
    開く([`/s/${CARD}`])

    await userEvent.click(screen.getByTestId('close-session'))

    expect(screen.queryByText('PJT の一覧に居ます')).toBeNull()
    expect(screen.queryByText('ハーネスの一覧に居ます')).toBeNull()
    expect(screen.getByTestId('close-session')).toBeInTheDocument()

    act(() =>
      applyProjectSnapshot([
        {
          id: 'h',
          host: 'local',
          path: '/home/example/dev/app',
          created_at: 1,
          position: 0,
          kind: 'harness',
        },
      ]),
    )

    expect(await screen.findByText('ハーネスの一覧に居ます')).toBeInTheDocument()
    expect(screen.queryByText('PJT の一覧に居ます')).toBeNull()
  })

  it('枠の一覧が届く前に押し、届いた一覧にその枠が無ければ、PJT の一覧へ行く', async () => {
    開く([`/s/${CARD}`])

    await userEvent.click(screen.getByTestId('close-session'))
    expect(screen.queryByText('PJT の一覧に居ます')).toBeNull()

    act(() => applyProjectSnapshot([]))

    expect(await screen.findByText('PJT の一覧に居ます')).toBeInTheDocument()
  })

  it('戻る先があれば、枠の一覧が届く前でもすぐ戻る', async () => {
    開く(['/harness', `/s/${CARD}`])

    await userEvent.click(screen.getByTestId('close-session'))

    expect(screen.getByText('ハーネスの一覧に居ます')).toBeInTheDocument()
  })

  it('終了は、枠の一覧が届く前でも待たずに archive を送る', async () => {
    const archive = vi.fn()
    useWsStore.setState({ archive })
    開く([`/s/${CARD}`])

    await userEvent.click(screen.getByTestId('close-card'))

    expect(archive).toHaveBeenCalledWith(CARD)
  })
})

/**
 * スリープと終了（設計§14-2・テスト計画フェーズ6）。
 *
 * **結合をやめ、名前を入れ替えた。** 「スリープ」が `Kill` だけ（カードは残る）、
 * 「終了」が `Archive` だけ。
 */
describe('SessionView のスリープと終了', () => {
  function show(session: SessionMeta, compact = false) {
    clearSessions()
    applySessionSnapshot([session])
    return render(
      <MemoryRouter initialEntries={[`/s/${CARD}`]}>
        <Routes>
          <Route path="/" element={<p>一覧に居ます</p>} />
          <Route
            path="/s/:cardId"
            element={<SessionView cardId={CARD} compact={compact} />}
          />
        </Routes>
      </MemoryRouter>,
    )
  }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    useWsStore.setState({ kill: vi.fn(), archive: vi.fn() })
  })

  it('走っているカードには、点いた電源とゴミ箱が両方出る', () => {
    // **文字は記号になったが、言葉は消えていない**（設計§15-1・§15-2）。
    // 色もホバーの反応も読み上げられないので、ここが唯一の手がかりになる
    show(meta({ agent_connected: true }))
    expect(screen.getByTestId('power-card')).toHaveAttribute(
      'aria-label',
      'スリープ',
    )
    expect(screen.getByTestId('close-card')).toHaveAttribute(
      'aria-label',
      '終了',
    )
    expect(screen.getByTestId('close-card').querySelector('svg')).not.toBeNull()
  })

  it('スリープを押すと Kill だけが送られ、カードは残る', async () => {
    // **結合との違いそのもの。** 以前は `Kill` のあと `Archive` まで送っていた
    const kill = vi.fn()
    const archive = vi.fn()
    useWsStore.setState({ kill, archive })
    show(meta({ agent_connected: true }))

    await userEvent.click(screen.getByTestId('power-card'))

    expect(kill).toHaveBeenCalledWith(CARD)
    expect(archive).not.toHaveBeenCalled()
    // 画面もそのまま（一覧へ移らない）
    expect(screen.queryByText('一覧に居ます')).toBeNull()
  })

  it('スリープしたカードでは、電源が消えていて Kill を送らない', async () => {
    // 止まっている相手へ送っても届かない。**畳んだので「出さない」ではなく
    // 「消灯して意味が入れ替わる」**（設計§15-1）
    const kill = vi.fn()
    useWsStore.setState({ kill, archive: vi.fn(), revive: vi.fn() })
    show(meta({ status: { kind: 'ended', ok: true } }))

    const button = screen.getByTestId('power-card')
    expect(button).toHaveAttribute('data-power', 'off')
    expect(button).toHaveAttribute('aria-label', '復旧')
    expect(screen.getByTestId('close-card')).toBeInTheDocument()

    await userEvent.click(button)
    expect(kill).not.toHaveBeenCalled()
  })

  it('線が切れているカードでも、電源は消えている', () => {
    show(meta({ agent_connected: false, status: { kind: 'working' } }))
    expect(screen.getByTestId('power-card')).toHaveAttribute('data-power', 'off')
  })

  it('終了を押すと Archive だけが送られ、単独画面なら一覧へ移る', async () => {
    const kill = vi.fn()
    const archive = vi.fn()
    useWsStore.setState({ kill, archive })
    show(meta({ agent_connected: true }))

    await userEvent.click(screen.getByTestId('close-card'))

    expect(archive).toHaveBeenCalledWith(CARD)
    expect(kill).not.toHaveBeenCalled()
    expect(screen.getByText('一覧に居ます')).toBeInTheDocument()
  })

  it('線が切れているカードでも、終了は押せる', async () => {
    // **一覧から外す道が、ここしか無い**（設計§14-2）
    const archive = vi.fn()
    useWsStore.setState({ kill: vi.fn(), archive })
    show(meta({ agent_connected: false, status: { kind: 'working' } }))

    await userEvent.click(screen.getByTestId('close-card'))

    expect(archive).toHaveBeenCalledWith(CARD)
  })

  it('横並びでは、終了を押しても移らない', async () => {
    const archive = vi.fn()
    useWsStore.setState({ kill: vi.fn(), archive })
    show(meta({ agent_connected: true }), true)

    await userEvent.click(screen.getByTestId('close-card'))

    expect(archive).toHaveBeenCalledWith(CARD)
    expect(screen.queryByText('一覧に居ます')).toBeNull()
  })
})

describe('掴み手の居場所は、2つの画面で同じ', () => {
  it('渡された掴み手は `session-ops` の中に居る（横並びでも単独でも）', () => {
    // **セッションに効く操作は、そのセッションの区画の真上**（`DESIGN.md` §39.2）。
    // 帯へ上げると単独画面と場所が食い違い、**片方の画面だけを見ている限り
    // 気づけない**。§39.3 が禁じているのは**場所の分岐**なので、ここは分岐させない
    const 手 = <button data-testid="ため-の-掴み手" type="button" />
    applySessionSnapshot([meta()])

    renderView({ handle: 手 })
    expect(
      screen.getByTestId('ため-の-掴み手').closest('[data-testid="session-ops"]'),
    ).not.toBeNull()

    cleanup()
    renderView({ compact: true, handle: 手 })
    expect(
      screen.getByTestId('ため-の-掴み手').closest('[data-testid="session-ops"]'),
    ).not.toBeNull()
  })
})

describe('単独のセッション専用画面には掴み手を出さない', () => {
  it('並べる相手が1本も無いので、掴み手そのものが無い', () => {
    // **押しても何も起きないものを置くと、壊れているのと見分けが付かない**
    // （設計§3-1）。置き場所は分岐させず、有無だけが変わる——`GroupView` が
    // 横並びのときにだけ渡す形にしてある
    applySessionSnapshot([meta()])
    renderView()
    expect(screen.queryByTestId('reorder-handle')).toBeNull()

    // **横並びでも、渡されなければ出ない。** 出す・出さないを決めるのは
    // 並びを持っている側（`GroupView`）で、この区画は受け取るだけ
    cleanup()
    renderView({ compact: true })
    expect(screen.queryByTestId('reorder-handle')).toBeNull()
  })
})

describe('コンテキストの使い具合（コンテキスト残量設計§6）', () => {
  function show(session: SessionMeta, compact = false) {
    clearSessions()
    applySessionSnapshot([session])
    renderView({ compact })
  }

  /** 器の中に塗りが居るか。**「長さ0」ではなく「要素の有無」で見る** */
  function 塗りが居る(): boolean {
    return screen.getByTestId('ctx-gauge').querySelector('.ctxgauge-fill') !== null
  }

  it('2行目に居る（1行目の押すものを押し出さない）', () => {
    /*
      1行目は「いまどうなっているか」と「押すもの」の行で、右端の固定幅ボタンまで
      既に詰まっている。**面を持つゲージをそこへ入れると、押すものを押し出す。**
    */
    show(meta())
    expect(
      screen.getByTestId('ctx-gauge').closest('[data-row]')?.getAttribute('data-row'),
    ).toBe('2')
  })

  it('まだ分からないときは、器だけ出して塗らない', () => {
    /*
      **`0%` と同じ形で描かない。** どちらも `width: 0` で表すと区別が消え、
      **起こした直後のカードが「空っぽ」に見える**。器を消さないのは、値が届いた
      瞬間に行の高さが動くのを避けるため。
    */
    show(meta({ context_usage: null }))
    expect(screen.getByTestId('ctx-gauge')).toHaveAttribute('data-known', 'false')
    expect(塗りが居る(), 'まだ分からないのに塗りが居る').toBe(false)
    expect(screen.getByTestId('ctx-gauge')).toHaveTextContent('—')
    expect(screen.getByTestId('ctx-gauge-limit').textContent?.trim(), '上限まで出ている').toBe('')
  })

  it('欄そのものが無い meta でも「まだ分からない」になる', () => {
    /*
      **欄を持たない古いサーバから来た形。** JS では `undefined` になり、
      `usage !== null` を素通りして `undefined%` と `inlineSize: undefined%` が
      描かれていた（レビュー対応 対応8）。

      Rust 側は `#[serde(default)]` で耐性を入れてあるが、**版を上げずに済ませる
      作りは両側が揃って初めて成り立つ**。踏むのはサーバ2台構成を1台ずつ
      上げている最中である。
    */
    const 欄が無い = meta()
    // 型の上では在る欄なので、実際に届く形（欄ごと無い）を作るには消すしかない
    delete (欄が無い as Partial<SessionMeta>).context_usage
    show(欄が無い)

    expect(screen.getByTestId('ctx-gauge')).toHaveAttribute('data-known', 'false')
    expect(塗りが居る(), '欄が無いのに塗りが居る').toBe(false)
    // **`undefined%` が描かれないこと。** ここが症状そのもの
    expect(screen.getByTestId('ctx-gauge')).not.toHaveTextContent('undefined')
    expect(screen.getByTestId('ctx-gauge')).toHaveTextContent('—')
  })

  it('本当に 0% のときは、長さ0の塗りが居る', () => {
    // **ここが「まだ分からない」との分かれ目。** 要素の有無で分けている
    show(
      meta({
        context_usage: {
          used_percentage: 0,
          total_input_tokens: 0,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(screen.getByTestId('ctx-gauge')).toHaveAttribute('data-known', 'true')
    expect(塗りが居る(), '0% なのに塗りが居ない').toBe(true)
    expect(screen.getByTestId('ctx-gauge')).toHaveTextContent('0%')
  })

  it('入れて・見えて・消える（助っ人の既定値で空振りしないこと）', () => {
    /*
      **`meta()` は `context_usage: null` を既定で入れる。** そのため「まだ分からない」
      だけを確かめると、**実装が値を1度も扱わなくてもテストが通る**。
      値を入れて見えることまで確かめて初めて、空振りでなくなる。
    */
    show(meta({ context_usage: null }))
    expect(塗りが居る()).toBe(false)
    cleanup()

    show(
      meta({
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 241_479,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(塗りが居る()).toBe(true)
    cleanup()

    show(meta({ context_usage: null }))
    expect(塗りが居る()).toBe(false)
  })

  it('ゲージの横には割合と上限だけを出し、使った数は出さない（修正ラッシュ_2026-1206-0342 要望29）', () => {
    show(
      meta({
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 241_479,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(screen.getByTestId('ctx-gauge')).toHaveTextContent('24%')
    expect(screen.getByTestId('ctx-gauge-limit')).toHaveTextContent('1M')
    expect(screen.getByTestId('ctx-gauge')).not.toHaveTextContent('241k')
  })

  it('右に出すのは割合の分母（自動圧縮の窓）で、モデルの最大ではない', () => {
    /*
      **statusLine の `context_window_size` はモデルの最大**（1M）で、割合の分母では
      ない——v2.1.336 から、割合は自動圧縮の窓（既定 400k。読み込みの多い会話では
      引き上げられる）に対する値になった。最大をそのまま右へ出すと、74% と 1M が
      食い違って「サイズの表示が嘘」になる。
    */
    show(
      meta({
        context_usage: {
          used_percentage: 74,
          total_input_tokens: 330_100,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(screen.getByTestId('ctx-gauge-limit')).toHaveTextContent('446k')
    expect(screen.getByTestId('ctx-gauge-limit')).not.toHaveTextContent('1M')
  })

  it('割合は、上限と同じ段でゲージの上に並ぶ（修正ラッシュ_2026-1206-0342 要望38）', () => {
    show(
      meta({
        context_usage: {
          used_percentage: 27,
          total_input_tokens: 270_000,
          context_window_size: 1_000_000,
        },
      }),
    )
    const 割合 = screen.getByTestId('ctx-gauge-percent')
    const 上限 = screen.getByTestId('ctx-gauge-limit')
    expect(割合).toHaveTextContent('27%')
    expect(割合.parentElement).toBe(上限.parentElement)
    const 段 = screen.getByTestId('ctx-gauge')
    expect(段.firstElementChild).toBe(割合.parentElement)
    expect(段.querySelector('.ctxgauge')?.parentElement).toBe(段)
  })

  it('`used_percentage` をそのまま出す（自分で割り直さない）', () => {
    /*
      **割り直すと答えが変わる組を流す。** 分子と分母から出すと `24.6%` で、
      四捨五入すれば `25%`——`used_percentage` をそのまま使ったときの `24%` と
      食い違う。**割り直していれば、このテストが落ちる。**

      丸めているのは CLI 側で、こちらで割り直すと**丸めが二重になり `/context` の
      表示と1ずれる**（設計§3）。利用者が確かめるのは「`/context` の数字と一致するか」
      なので、**ここがそのまま合否になる。**

      なお実測では割合と実数がここまで食い違う組は出ていない。**食い違わせてあるのは、
      実装がどちらを見ているかを分けるためである**——一致した組だけを流すと、
      割り直す実装でも通ってしまう（実際、最初に書いた版がそうなっていた）。
    */
    show(
      meta({
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 246_000,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(screen.getByTestId('ctx-gauge')).toHaveTextContent('24%')
    expect(screen.getByTestId('ctx-gauge')).not.toHaveTextContent('25%')
  })

  it('長さは `used_percentage` そのもの', () => {
    show(
      meta({
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 241_479,
          context_window_size: 1_000_000,
        },
      }),
    )
    const 塗り = screen.getByTestId('ctx-gauge').querySelector('.ctxgauge-fill')
    expect(塗り).not.toBeNull()
    expect((塗り as HTMLElement).style.inlineSize).toBe('24%')
  })

  it('値が届いても、器の数は変わらない（行の高さを動かさない）', () => {
    /*
      **高さそのものは jsdom で測れない**（CSS が当たらない）ので、**器の有無**で
      代替する。器が居続けることが、高さが動かないことの前提である。
    */
    show(meta({ context_usage: null }))
    const 器の数 = screen.getByTestId('ctx-gauge').querySelectorAll('.ctxgauge').length
    cleanup()

    show(
      meta({
        context_usage: {
          used_percentage: 50,
          total_input_tokens: 500_000,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(
      screen.getByTestId('ctx-gauge').querySelectorAll('.ctxgauge').length,
    ).toBe(器の数)
  })

  it('終了したカードには出さない（2行目の設えごと消える）', () => {
    /*
      2行目は「このセッションの設え」の行で、終了するとモデルもモードも消える。
      **走っていないセッションの使い具合は「いまの状態」ではない。**
    */
    show(
      meta({
        status: { kind: 'ended', ok: true },
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 241_479,
          context_window_size: 1_000_000,
        },
      }),
    )
    expect(screen.queryByTestId('ctx-gauge')).toBeNull()
  })
})

describe('「i」の吹き出し（修正ラッシュ_2026-1206-0342 要望29）', () => {
  function show(session: SessionMeta, compact = false) {
    clearSessions()
    applySessionSnapshot([session])
    renderView({ compact })
  }

  const 費用 = {
    total_cost_cents: 6_477,
    total_api_duration_ms: 1_234_567,
    total_duration_ms: 8_100_000,
    total_lines_added: 320,
    total_lines_removed: 97,
  }

  function 圧縮の答え(body: unknown, status = 200) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify(body), { status }))
  }

  async function 開く() {
    await userEvent.click(screen.getByTestId('session-info'))
    return screen.findByTestId('session-info-card')
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('費用・時間・行数は操作列に出さず、吹き出しの中に出す', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(meta({ cost: 費用 }))
    expect(screen.getByTestId('session-ops')).not.toHaveTextContent('$64.77')

    await 開く()
    expect(screen.getByTestId('session-info-cost')).toHaveTextContent('$64.77')
    expect(screen.getByTestId('session-info-duration')).toHaveTextContent('2時間15分')
    expect(screen.getByTestId('session-info-lines')).toHaveTextContent('+320')
    expect(screen.getByTestId('session-info-lines')).toHaveTextContent('-97')
    expect(screen.getByTestId('session-info-card')).toHaveTextContent('概算')
  })

  it('使ったトークン数は吹き出しの中に出す', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(
      meta({
        context_usage: {
          used_percentage: 24,
          total_input_tokens: 241_479,
          context_window_size: 1_000_000,
        },
      }),
    )
    await 開く()
    expect(screen.getByTestId('session-info-tokens')).toHaveTextContent('241k / 1M')
    expect(screen.getByTestId('session-info-tokens')).toHaveTextContent('24%')
  })

  it('時間に「前」を付けない（formatElapsed との取り違え）', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(meta({ cost: 費用 }))
    await 開く()
    const 時間 = screen.getByTestId('session-info-duration')
    expect(時間).not.toHaveTextContent('前')
    expect(時間).not.toHaveTextContent('あと')
  })

  it('圧縮の回数を、自動と手動に分けて出す', async () => {
    const 呼んだ = 圧縮の答え({ auto: 3, manual: 1, other: 0 })
    show(meta({ cost: 費用 }))
    await 開く()
    await waitFor(() =>
      expect(screen.getByTestId('session-info-compactions-auto')).toHaveTextContent('自動3回'),
    )
    expect(screen.getByTestId('session-info-compactions-manual')).toHaveTextContent('手動1回')
    expect(screen.queryByTestId('session-info-compactions-other')).toBeNull()
    expect(呼んだ.mock.calls.map(([url]) => String(url))).toContain(
      `/api/sessions/${meta().card_id}/compactions`,
    )
  })

  it('どちらとも分からない圧縮があれば、別に出す', async () => {
    圧縮の答え({ auto: 2, manual: 0, other: 1 })
    show(meta())
    await 開く()
    await waitFor(() =>
      expect(screen.getByTestId('session-info-compactions-other')).toHaveTextContent('その他1回'),
    )
  })

  it('★ 数えられないときは 0 ではなく「—」を出す', async () => {
    圧縮の答え({ error: 'not found' }, 404)
    show(meta({ cost: 費用 }))
    await 開く()
    await waitFor(() =>
      expect(screen.getByTestId('session-info-compactions')).toHaveTextContent('—'),
    )
    expect(screen.getByTestId('session-info-compactions')).not.toHaveTextContent('0')
  })

  it('★ 終了したカードでも開ける（ゲージとは逆。累計だから終わってから読みたい）', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(meta({ status: { kind: 'ended', ok: true }, cost: 費用 }))
    expect(screen.queryByTestId('ctx-gauge')).toBeNull()
    await 開く()
    expect(screen.getByTestId('session-info-cost')).toHaveTextContent('$64.77')
  })

  it('終了したカードのコンテキストは、最後の値を今の値のように出さず「—」にする（修正ラッシュ_2026-1206-0342 要望29 のレビュー対応）', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(
      meta({
        status: { kind: 'ended', ok: true },
        context_usage: { total_input_tokens: 241_500, context_window_size: 1_000_000, used_percentage: 24 },
      }),
    )
    await 開く()
    expect(screen.getByTestId('session-info-tokens')).toHaveTextContent('—')
    expect(screen.getByTestId('session-info-tokens')).not.toHaveTextContent('24%')
  })

  it('2行目に居る（1行目の押すものを押し出さない）', () => {
    show(meta({ cost: 費用 }))
    expect(
      screen.getByTestId('session-info').closest('[data-row]')?.getAttribute('data-row'),
    ).toBe('2')
    const 一行目 = screen.getByTestId('power-card').closest('[data-row]')
    expect(一行目?.getAttribute('data-row')).toBe('1')
    expect(一行目?.querySelector('[data-testid="session-info"]')).toBeNull()
  })

  it('費用が届いていなければ「—」を出し、概算の断りも出さない', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(meta({ cost: null }))
    await 開く()
    expect(screen.getByTestId('session-info-cost')).toHaveTextContent('—')
    expect(screen.getByTestId('session-info-card')).not.toHaveTextContent('概算')
  })

  it('欄を持たない古いサーバの meta でも壊れない', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    const 古い = meta()
    delete (古い as { cost?: unknown }).cost
    delete (古い as { context_usage?: unknown }).context_usage
    show(古い)
    await 開く()
    expect(screen.getByTestId('session-info-card')).not.toHaveTextContent('NaN')
    expect(screen.getByTestId('session-info-card')).not.toHaveTextContent('undefined')
  })

  it('横並びでも出る（compact で分岐していない）', () => {
    for (const compact of [false, true]) {
      show(meta({ cost: 費用 }), compact)
      expect(screen.getByTestId('session-info'), `compact=${compact} で出ていない`).toBeInTheDocument()
      cleanup()
    }
  })

  it('アカウント単位の値（使用上限）を、吹き出しに混ぜない', async () => {
    圧縮の答え({ auto: 0, manual: 0, other: 0 })
    show(
      meta({
        cost: 費用,
        rate_limits: { windows: [{ name: 'five_hour', used_percentage: 41, resets_at: 1 }] },
      }),
    )
    const 吹き出し = await 開く()
    expect(吹き出し).toHaveTextContent('$64.77')
    expect(吹き出し).not.toHaveTextContent('41')
    expect(screen.queryByTestId('rate-limit-windows')).toBeNull()
  })
})

describe('画面に出ているセッション（PJT タブの「見た」の元）', () => {
  it('出ている間だけ数え、裏の PJT タブへ回ると外れる', async () => {
    applySessionSnapshot([meta()])
    const 描く = (mode: 'visible' | 'hidden') => (
      <MemoryRouter>
        <Activity mode={mode}>
          <SessionView cardId={CARD} />
        </Activity>
      </MemoryRouter>
    )
    const view = render(描く('visible'))
    await act(async () => {})
    expect(isSessionOnScreen(CARD)).toBe(true)

    view.rerender(描く('hidden'))
    await act(async () => {})
    expect(isSessionOnScreen(CARD)).toBe(false)

    view.rerender(描く('visible'))
    await act(async () => {})
    expect(isSessionOnScreen(CARD)).toBe(true)

    view.unmount()
    expect(isSessionOnScreen(CARD)).toBe(false)
  })
})

describe('線の切れたセッション画面', () => {
  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    clearSessions()
  })

  it('止まったカードは、状態の字の吹き出しで何の途中だったかを言う', () => {
    applySessionSnapshot([
      meta({
        agent_connected: false,
        status: { kind: 'ended', ok: true },
        stopped_from: { kind: 'working' },
      }),
    ])
    renderView()
    expect(document.querySelector('[data-tip="作業中のまま止まりました"]')).toHaveTextContent('スリープ')
  })

  it('別の PC との線が切れている間は、サブエージェントの数を残して輪を回さない', async () => {
    // 同期で呼び返すと、履歴の仮想化が jsdom で回り続ける
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
    applySessionSnapshot([
      meta({ agent_id: '77777777-7777-7777-7777-777777777777', agent_connected: false }),
    ])
    renderView()
    act(() =>
      appendNodes(CARD, [
        {
          id: 't1',
          parent: null,
          ts: 1_000,
          branch: 0,
          node: { kind: 'tool_call', name: 'Agent', input: { description: '調査' }, result: null, status: 'pending', subagent: null },
        },
        { id: 'agent:a1', parent: 't1', ts: 1_100, branch: 0, node: { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 } },
      ]),
    )
    const count = await screen.findByTestId('subagent-running-count')
    expect(count).toHaveTextContent('1')
    expect(within(count).queryByTestId('running-ring')).toBeNull()
  })
})
