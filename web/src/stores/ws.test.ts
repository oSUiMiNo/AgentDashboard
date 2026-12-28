import { act, renderHook } from '@testing-library/react'
import { GLOBAL_TARGET } from '@/lib/annotationTarget'
import { reviveState } from '@/lib/protocol'
import type { ClientMessage, ServerMessage, SessionMeta, SessionStatus } from '@/lib/protocol'
import { KIND_PTY_SNAPSHOT, encodeFrame } from '@/lib/frame'
import {
  clearSessions,
  getCardNotices,
  getSession,
  getSessions,
  hasSessionSnapshotArrived,
  isReviving,
  useCardError,
} from './sessions'
import { clearAppNotices, getAppNotices, unreadCount } from './appNotices'
import { clearMemos, memosFor } from './memos'
import { terminalSize, useWsStore } from './ws'
import { resetPromptOutbox, submitAnswer, usePromptOutbox } from './promptOutbox'
import { getRewindView, markRewindRunning, noteRelayRewind, resetRewindViews } from './rewind'
import { commitFoldBatch, foldEpoch, getNode, getRows, toggleFold, withdrawSent } from './transcript'
import type { TreeNode } from '@/lib/protocol'
import { agentOf, useSettingsStore, type Settings } from './settings'
import { remoteAgent, settingsFixture } from '@/test/fixtures'

/**
 * 接続の作り直し（テスト計画フェーズ5「リロード復元」の単体側）。
 *
 * 確かめるのは「切れたあとに自分で戻ってこられるか」。ブラウザのリロードで戻ることは
 * E2E が見るので、ここでは**サーバが落ちて上がった**ときの振る舞いを固定する。
 * 実際の WebSocket は使えないので、開閉を手で操れる偽物に差し替えている。
 */

const CARD = 'aaaaaaaa-0000-0000-0000-000000000001'
const PC = 'bbbbbbbb-0000-0000-0000-000000000002'

/** 開閉をテストから操れる WebSocket。 */
class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  static instances: FakeSocket[] = []

  readyState = FakeSocket.CONNECTING
  binaryType = 'blob'
  sent: string[] = []

  onopen: (() => void) | null = null
  /**
   * **本物と同じく `CloseEvent` を渡す。** 引数なしで呼ぶ形にしていると、
   * 切断の理由を読む実装を足した瞬間にここだけが落ちる（実際に落ちた）
   */
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null

  readonly url: string

  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    // こちらから閉じたので「きれいに閉じた」
    this.drop({ code: 1000, reason: '', wasClean: true })
  }

  /** サーバが受け入れた。 */
  accept() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  /** 接続が切れた（サーバが落ちた・回線が途切れた）。 */
  drop(how: { code: number; reason: string; wasClean: boolean } = { code: 1006, reason: '', wasClean: false }) {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.(how as CloseEvent)
  }

  /** このソケットが送った操作メッセージ。 */
  requests(): ClientMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as ClientMessage)
  }

  /** サーバから1通届いた。 */
  deliver(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent)
  }
}

/**
 * 叩かれた口。**数だけでは足りない。**
 *
 * 繋がった時点でサーバの版も聞きに行く（CICD設計§11）ので、全部まとめて数えると
 * 「全体像を取り直したか」を見ているつもりが別の口の呼び出しまで数えてしまう。
 */
let fetched: string[] = []

/** 全体像を取りに行った回数。 */
function snapshots(): number {
  return fetched.filter((url) => url.includes('/api/sessions')).length
}

/**
 * `GET /api/sessions` が返す写し。**既定は空**（ほとんどのテストは中身を要らない）。
 *
 * 差し替え可能にしてあるのは、**写しでも生死を種付けする**ようになったため——
 * その振る舞いを確かめるには実物のカードが1枚要る。既定を変えると、写しを
 * 前提にしていない既存のテストが巻き添えで動く
 */
let 写し: SessionMeta[] = []

/**
 * `GET /api/settings` が返す設定。**既定は手元のストアと同じ**（サーバと手元が食い違って
 * いない状態）。PC が繋がった・切れたあとの取り直しで**手元に無かった行が現れる**ことを
 * 確かめるテストだけが、差し替える。
 */
let 設定の答え: Settings | null = null

beforeEach(() => {
  clearSessions()
  clearAppNotices()
  FakeSocket.instances = []
  fetched = []
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  写し = []
  設定の答え = null
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url))
    const body = String(url).includes('/api/sessions')
      ? 写し
      : String(url).includes('/api/settings')
        ? (設定の答え ?? useSettingsStore.getState().settings)
        : []
    return { ok: true, json: async () => body } as unknown as Response
  })
})

afterEach(() => {
  useWsStore.getState().disconnect()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearSessions()
  clearMemos()
})

/** 直近のソケット。 */
function latest(): FakeSocket {
  const socket = FakeSocket.instances.at(-1)
  if (!socket) {
    throw new Error('ソケットがまだ作られていません')
  }
  return socket
}

describe('WebSocket ストア', () => {
  it('最初の全体像が取れなかったときは、線が開いたところで取り直す', async () => {
    let 回 = 0
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(String(url))
      if (String(url).includes('/api/sessions')) {
        回 += 1
        return (
          回 === 1
            ? { ok: false, status: 503, json: async () => [] }
            : { ok: true, json: async () => 写し }
        ) as unknown as Response
      }
      const body = String(url).includes('/api/settings')
        ? useSettingsStore.getState().settings
        : []
      return { ok: true, json: async () => body } as unknown as Response
    })

    await useWsStore.getState().connect()
    expect(snapshots()).toBe(1)
    expect(hasSessionSnapshotArrived()).toBe(false)

    latest().accept()
    await vi.advanceTimersByTimeAsync(0)

    expect(snapshots()).toBe(2)
    expect(hasSessionSnapshotArrived()).toBe(true)
  })

  it('描き直しの合図が来ないタブでも、取れた全体像を取り直さない', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 0)

    await useWsStore.getState().connect()
    expect(hasSessionSnapshotArrived()).toBe(true)
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)

    expect(snapshots()).toBe(1)
  })

  it('最初の全体像が取れていれば、線が開いても取り直さない', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)

    expect(snapshots()).toBe(1)
  })

  it('全体像を取ってから接続する', async () => {
    // 逆順だと、遅れて届いたスナップショットが差分を古い値で上書きする
    await useWsStore.getState().connect()

    expect(snapshots()).toBe(1)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(latest().url).toMatch(/\/ws$/)

    latest().accept()
    expect(useWsStore.getState().status).toBe('open')
  })

  it('落ちたら待ってから繋ぎ直す', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().drop()
    expect(useWsStore.getState().status).toBe('closed')
    // すぐには繋ぎ直さない（落ちたサーバを叩き続けない）
    expect(FakeSocket.instances).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(snapshots()).toBe(2)
  })

  it('繋がるたびにサーバの版を聞き直す', async () => {
    // 版を切り替えるとサーバごと入れ替わる。**繋ぎ直した瞬間**が、画面のほうが
    // 古いと気づける唯一の機会になる（CICD設計§11）
    await useWsStore.getState().connect()
    latest().accept()

    expect(fetched.filter((url) => url.includes('/api/me'))).toHaveLength(1)
  })

  it('繋がらないうちは待ち時間を伸ばす', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    expect(FakeSocket.instances).toHaveLength(2)

    // 2回目の失敗。1秒待つので、500ms では次が始まらない
    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    expect(FakeSocket.instances).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(500)
    expect(FakeSocket.instances).toHaveLength(3)
  })

  it('繋ぎ直したら開いていた購読を出し直す', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    const store = useWsStore.getState()
    store.subscribeTerminal(CARD, 100, 40, () => {})
    store.subscribeTranscript(CARD)
    // 端末の大きさが変わったら台帳も追随する
    store.resize(CARD, 120, 50)

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    const reconnected = latest()
    reconnected.accept()

    const requests = reconnected.requests()
    expect(requests).toContainEqual({
      t: 'sub_pty',
      card_id: CARD,
      cols: 120,
      rows: 50,
    })
    expect(requests).toContainEqual({ t: 'sub_transcript', card_id: CARD })
  })

  /*
    **メモも出し直す**（レビュー対応3）。

    面を開いたままサーバが再起動すると、**古い一覧が残る**。切れている最中に開くと
    「まだ何も書かれていません。」という**嘘の空状態が永続する**——サーバには在るのに、
    画面だけが「無い」と言い続ける。
  */
  it('繋ぎ直したらメモも引き直す', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    useWsStore.getState().memoList(GLOBAL_TARGET)

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    const reconnected = latest()
    reconnected.accept()

    expect(reconnected.requests()).toContainEqual({
      t: 'memo_list',
      target: GLOBAL_TARGET,
    })
  })

  it('閉じた面のメモは出し直さない（開いていない宛先まで引かない）', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    const store = useWsStore.getState()
    store.memoList(GLOBAL_TARGET)
    store.memoClose(GLOBAL_TARGET)

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    const reconnected = latest()
    reconnected.accept()

    expect(
      reconnected.requests().filter((request) => request.t === 'memo_list'),
    ).toEqual([])
  })

  it('同じカードを2つの画面が開いていたら、両方が閉じるまで購読をやめない', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    const count = (t: string) => latest().requests().filter((one) => one.t === t).length

    const store = useWsStore.getState()
    const 閉じる = [
      store.subscribeTranscript(CARD),
      store.subscribeTranscript(CARD),
      store.subscribeTerminal(CARD, 80, 24, () => {}),
      store.subscribeTerminal(CARD, 80, 24, () => {}),
    ]
    // 履歴は1回だけ引く。端末は2つ目にも全画面が要るので出し直す
    expect([count('sub_transcript'), count('sub_pty')]).toEqual([1, 2])

    閉じる[0]()
    閉じる[2]()
    expect([count('unsub_transcript'), count('unsub_pty')]).toEqual([0, 0])
    閉じる[1]()
    閉じる[3]()
    expect([count('unsub_transcript'), count('unsub_pty')]).toEqual([1, 1])
  })

  it('台帳に在る端末は、大きさを書き換えて購読し直す', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    useWsStore.getState().subscribeTerminal(CARD, 120, 40, () => {})

    useWsStore.getState().resubscribeTerminal(CARD, 120, 59)

    expect(latest().requests().at(-1)).toEqual({ t: 'sub_pty', card_id: CARD, cols: 120, rows: 59 })
    expect(terminalSize(CARD)).toEqual({ cols: 120, rows: 59 })
  })

  it('台帳に無い端末は、購読し直しで何も送らない', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    useWsStore.getState().resubscribeTerminal(CARD, 120, 59)

    expect(latest().requests()).toHaveLength(0)
    expect(terminalSize(CARD)).toBeNull()
  })

  it('画面から外した購読は出し直さない', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    const stop = useWsStore.getState().subscribeTerminal(CARD, 80, 24, () => {})
    stop()

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    latest().accept()

    expect(latest().requests()).toHaveLength(0)
  })

  it('自分から切ったときは繋ぎ直さない', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    useWsStore.getState().disconnect()
    await vi.advanceTimersByTimeAsync(30_000)

    expect(FakeSocket.instances).toHaveLength(1)
    expect(useWsStore.getState().status).toBe('closed')
  })
})

/**
 * 起こし直しの頼みと、失敗の行き先（復旧設計§4-1・§9-4・§9-5）。
 *
 * ここで固定するのは3つ——**運ぶのはカードIDだけ**であること、**送れたときだけ
 * 印を立てる**こと、**失敗の行き先を種別ではなく名指しの有無で決める**こと。
 */
describe('起こし直しの頼み', () => {
  it('運ぶのはカードIDだけ', async () => {
    // 作業ディレクトリや権限モードを載せると、**古い写しで起こし直す**経路ができる
    await useWsStore.getState().connect()
    latest().accept()

    useWsStore.getState().revive(CARD)

    expect(latest().requests()).toEqual([
      { t: 'revive_session', card_id: CARD },
    ])
  })

  it('繋がっていなければ印を立てない', () => {
    // 届いていない頼みを待ち続けることになる（「復旧中…」のまま押せなくなる）
    useWsStore.getState().revive(CARD)

    expect(useWsStore.getState().status).toBe('closed')
    expect(isReviving(CARD)).toBe(false)
  })

  it('カードを名指しした失敗は、画面全体の帯に出さない', async () => {
    // 行き先を決めるのは**種別ではなく名指しの有無**。こうしておけば、名指しできる
    // 失敗を持つ経路が増えてもここを直さずに済む（設計§9-5）
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'error',
      card_id: CARD,
      message: 'この PC が繋がっていません',
    })

    // **名指しがあるものはそのカードへ。** アプリ全体の器へは積まれない
    expect(getAppNotices()).toHaveLength(0)
  })

  it('名指しの無い失敗は、この接続への返事として積まれる', async () => {
    // **帯から器へ移った**（トーストとベル設計§12-1）。合流点を通ったものは
    // `notice_created` が別に届くので、ここへ来るのは `ws.rs` が直接返した
    // ぶん——つまり「いまこのタブがやった操作への返事」だけになる
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'error',
      card_id: null,
      message: '起動できませんでした',
      kind: 'revive',
    })

    const 溜まり = getAppNotices()
    expect(溜まり).toHaveLength(1)
    expect(溜まり[0]?.message).toBe('起動できませんでした')
    expect(溜まり[0]?.origin).toBe('reply')
    // **捨てていた種別を拾えるようになった**（設計§12-1）
    expect(溜まり[0]?.kind).toBe('revive')
  })

  it('記録に載った知らせは、未読の数と一緒に届く', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'notice_created',
      notice: {
        id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        source: 'selfheal',
        kind: 'swapped',
        message: 'パーサを差し替えました',
        created_at: Date.now(),
      },
      unread_count: 2,
    })

    expect(getAppNotices()[0]?.origin).toBe('server')
    // **サーバが数えたぶんを使う**（手元で数え直さない。設計§6-1）
    expect(unreadCount()).toBe(2)
  })

  it('自己修復は押し出さずに積まれる', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({ t: 'selfheal', phase: 'detected', detail: null })
    latest().deliver({ t: 'selfheal', phase: 'repairing', detail: '1/3 回目' })

    // **かつては単一スロットで、前の段階が黙って消えていた**（設計§6-2）
    expect(getAppNotices().map((n) => n.kind)).toEqual(['detected', 'repairing'])
  })
})

/**
 * 起こし直したあとに、購読を出し直すか（イシュー
 * `電源ボタンで起こし直すと、ターミナルがリロードするまで描かれない`）。
 *
 * **線は最初から最後まで健康なまま**なので `onopen` は起きない。それでも実体は
 * 入れ替わっているので、購読を出し直さないとサーバ側に汲む者が居ないままになる。
 * ここで見るのは「状態の移り変わりを合図にできているか」だけである。
 */
describe('起こし直しと購読', () => {
  /** そのカードが `status` を1通受け取ったことにする。 */
  function status(kind: 'working' | 'waiting_input', ok = true) {
    latest().deliver({
      t: 'status',
      card_id: CARD,
      status: kind === 'working' ? { kind: 'working' } : { kind: 'waiting_input' },
      subagent_active: 0,
      last_activity_at: 0,
    })
    void ok
  }

  /** 写しに載せる1枚ぶん。 */
  function カードの写し(status: SessionStatus): SessionMeta {
    return {
      card_id: CARD,
      project: '/tmp/x',
      claude_session_id: null,
      resumed_from: null,
      permission_mode: null,
      model: null,
      model_label: null,
      model_requested: null,
      status,
      subagent_active: 0,
      last_activity_at: 0,
      last_assistant_message: null,
      created_at: 0,
      hooks_seen: false,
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
    }
  }

  it.each([true, false])('会話切替の前後で重複履歴を動かさず、実際の新着は失わない（reset先行 %s）', async resetFirst => {
    await useWsStore.getState().connect()
    latest().accept()
    useWsStore.getState().subscribeTranscript(CARD)
    const identify = (session: string, time: number) => latest().deliver({
      t: 'session_upsert', session: { ...カードの写し({ kind: 'working' }), claude_session_id: session, last_activity_at: time },
    })
    const send = (id: string, ts: number) => latest().deliver({ t: 'transcript_append', card_id: CARD,
      nodes: [{ id, ts, branch: 0, parent: null, node: { kind: 'thinking', text: id } }] })
    const reset = () => latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 0 })
    identify('old', 1)
    reset()
    send('kept', 10)
    expect(foldEpoch(CARD)?.entries.size).toBe(1)
    if (resetFirst) reset()
    identify('branch', 20)
    if (!resetFirst) {
      send('wrong', 40)
      reset()
    }
    send('kept', 31)
    send('history', 19)
    send('live', 21)
    expect(getNode(CARD, 'wrong')).toBeUndefined()
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['live'])
    latest().deliver({ t: 'session_removed', card_id: CARD })
    expect(foldEpoch(CARD)).toBeUndefined()
    send('late', 50)
    expect(getRows(CARD)).toEqual([])
  })

  /** そのカードが止まったことにする。 */
  function ended() {
    latest().deliver({
      t: 'status',
      card_id: CARD,
      status: { kind: 'ended', ok: true },
      subagent_active: 0,
      last_activity_at: 0,
    })
  }

  /**
   * 任意の状態を1通配る。
   *
   * `status()` は `working` と `waiting_input` しか配れないが、**起こし直しで実際に
   * 流れるのは `starting` → `running`** で、どちらも「生きている」側である。
   * 生死が動かない遷移を組めないと、断られたぶんの出し直しが効いているのか、
   * 既存の「止まり→動き」の腕に相乗りしているだけなのかを見分けられない。
   */
  function 状態(status: SessionStatus) {
    latest().deliver({
      t: 'status',
      card_id: CARD,
      status,
      subagent_active: 0,
      last_activity_at: 0,
    })
  }

  /** サーバが購読を断った（起こし直しの最中はこれが返る）。 */
  function 断る(kind: 'not_found' | 'sub_pty' = 'not_found') {
    latest().deliver({
      t: 'error',
      card_id: CARD,
      message: kind === 'not_found' ? 'カードが見つかりません' : 'この PC の端末はまだ開けません',
      kind,
    })
  }

  /** 端末の絵が1枚届いた。 */
  function 絵が届く() {
    const payload = new Uint8Array([0x41])
    const buffer = new ArrayBuffer(1 + 16 + payload.length)
    const view = new DataView(buffer)
    view.setUint8(0, KIND_PTY_SNAPSHOT)
    const hex = CARD.replace(/-/g, '')
    for (let i = 0; i < 16; i += 1) {
      view.setUint8(1 + i, Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16))
    }
    new Uint8Array(buffer, 1 + 16).set(payload)
    latest().onmessage?.({ data: buffer } as MessageEvent)
  }

  /** 購読したあとに送られたものだけを見る。 */
  function 購読を出し直したか(): ClientMessage[] {
    return latest()
      .requests()
      .filter((request) => request.t === 'sub_pty' || request.t === 'sub_transcript')
  }

  /** 出し直しの `sub_pty` だけを数える。 */
  function 出し直した回数(): number {
    return 購読を出し直したか().filter((request) => request.t === 'sub_pty').length
  }

  async function 開いて購読する() {
    await useWsStore.getState().connect()
    latest().accept()
    const store = useWsStore.getState()
    store.subscribeTerminal(CARD, 120, 50, () => {})
    store.subscribeTranscript(CARD)
    // 購読そのものが送った2通を数えないよう、ここまでを捨てる
    latest().sent = []
  }

  it('止まっていたカードが動き出したら、端末と履歴を出し直す', async () => {
    await 開いて購読する()

    ended()
    status('working')

    expect(購読を出し直したか()).toEqual([
      { t: 'sub_pty', card_id: CARD, cols: 120, rows: 50 },
      { t: 'sub_transcript', card_id: CARD },
    ])
  })

  it('動いている間は出し直さない', async () => {
    // 出し直すたびに画面を作り直すので、状態が届くたびに出すと明滅する
    await 開いて購読する()

    status('working')
    status('waiting_input')
    status('working')

    expect(購読を出し直したか()).toEqual([])
  })

  it('初めて見るカードでは出し直さない', async () => {
    // 購読した直後にもう一度出すことになる（購読自体が `sub_pty` を送っている）
    await 開いて購読する()

    status('working')

    expect(購読を出し直したか()).toEqual([])
  })

  it('開いていない口には送らない', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    // 端末だけ開き、履歴は開いていない
    useWsStore.getState().subscribeTerminal(CARD, 80, 24, () => {})
    latest().sent = []

    ended()
    status('working')

    expect(購読を出し直したか()).toEqual([
      { t: 'sub_pty', card_id: CARD, cols: 80, rows: 24 },
    ])
  })

  it('何も見ていないカードでは何も送らない', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    latest().sent = []

    ended()
    status('working')

    expect(購読を出し直したか()).toEqual([])
  })

  it('繰り返し止めて起こしても、そのつど出し直す', async () => {
    // 短い間に何度も押したときに取りこぼさないこと（要件の確かめ方）
    await 開いて購読する()

    ended()
    status('working')
    ended()
    status('working')

    expect(購読を出し直したか().filter((r) => r.t === 'sub_pty')).toHaveLength(2)
  })

  it('カード全体が届く形（session_upsert）でも合図になる', async () => {
    // 起こし直しでは状態以外も変わるので、こちらで届くことがある
    await 開いて購読する()

    ended()
    latest().deliver({
      t: 'session_upsert',
      session: {
        card_id: CARD,
        project: '/tmp/x',
        claude_session_id: null,
        resumed_from: null,
        permission_mode: null,
        model: null,
        model_label: null,
        model_requested: null,
        status: { kind: 'starting' },
        subagent_active: 0,
        last_activity_at: 0,
        last_assistant_message: null,
        created_at: 0,
        hooks_seen: false,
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
      },
    })

    expect(購読を出し直したか()).toContainEqual({
      t: 'sub_pty',
      card_id: CARD,
      cols: 120,
      rows: 50,
    })
  })

  it('繋ぎ直したあとは、直前の生死を引きずらない', async () => {
    // `onopen` が全部出し直すので、そのあとに状態が1通来ただけで
    // もう一度出すと画面が明滅する
    await 開いて購読する()
    ended()

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    latest().accept()
    // 繋ぎ直しの出し直しぶんを捨てる
    latest().sent = []

    status('working')

    expect(購読を出し直したか()).toEqual([])
  })

  /*
    ここから下は、**断られる世界**を持つテストである。

    既存の8件はどれも「合図が来たら出し直しを送るか」しか見ていない。偽サーバは
    `sub_pty` に必ず応じるので、**断られる世界そのものがテストの中に無かった**。
    再発はその隙間で起きた——出し直しは送られていて、届いた先で断られ、捨てられた。
  */

  it('起こし直しで購読を断られたら、次の状態変化でもう一度出す', async () => {
    await 開いて購読する()

    // 電源を押した直後。生死は「止まり → 生きている」なので出し直しは発火する
    ended()
    状態({ kind: 'starting' })
    expect(出し直した回数()).toBe(1)

    // ところがサーバは席待ちと畳み替えの最中で、その1通を断る
    断る()

    // **ここが肝。** `starting`（生）→ `running`（生）で生死は動かないので、
    // 既存の腕に相乗りしていると、この遷移では何も起きない
    状態({ kind: 'working' })

    expect(出し直した回数()).toBe(2)
  })

  it('端末がまだ開けない断りでも、もう一度出す', async () => {
    // 畳む前に着いた場合は種別が変わる。**どちらも「いまはまだ」であって
    // 「二度と」ではない**
    await 開いて購読する()

    ended()
    状態({ kind: 'starting' })
    断る('sub_pty')
    状態({ kind: 'working' })

    expect(出し直した回数()).toBe(2)
  })

  it('断られ続けても、出し直しは上限で止まる', async () => {
    // 別の PC のカードは原理的に端末を開けないので、上限が無いと永久に往復する
    await 開いて購読する()

    ended()
    状態({ kind: 'starting' })
    expect(出し直した回数()).toBe(1)

    for (let i = 0; i < 6; i += 1) {
      断る()
      状態({ kind: 'working' })
    }

    // 最初の1回（生死の変化）＋ 上限の3回
    expect(出し直した回数()).toBe(4)
  })

  it('端末の絵が届いたら、断られた記録は消える', async () => {
    // **忘れる合図は、送った回数ではなく届いたことに置いてある**
    await 開いて購読する()

    ended()
    状態({ kind: 'starting' })
    断る()
    絵が届く()

    状態({ kind: 'working' })

    // 絵が来た時点で用は済んでいるので、1回目のぶんから増えない
    expect(出し直した回数()).toBe(1)
  })

  it('線を張り直したら、断られた記録は持ち越さない', async () => {
    // 断りは「あの接続のあのときの返事」であって、新しい線では成り立たない
    await 開いて購読する()

    ended()
    状態({ kind: 'starting' })
    断る()

    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    latest().accept()
    // 繋ぎ直しがまとめて出し直したぶんを捨てる
    latest().sent = []

    状態({ kind: 'working' })

    expect(出し直した回数()).toBe(0)
  })

  it('一覧から消えたカードの断りは持ち越さない', async () => {
    // 生死の台帳（`alive`）は消していたのに、断りの記録だけ残っていた。
    // **片方だけ消すと、仮にそのIDがもう一度現れたとき「生死は初めて見るのに
    // 断りだけ古い」という食い違った状態から始まる**——生死の側が出し直しを
    // 見送る一方で、断りの側が出し直してしまう
    await 開いて購読する()

    ended()
    状態({ kind: 'starting' })
    断る()

    latest().deliver({ t: 'session_removed', card_id: CARD })
    latest().sent = []

    状態({ kind: 'working' })

    expect(出し直した回数()).toBe(0)
  })

  it('写しは生死を種付けしない（種付けしても線を張り直す側が消す）', async () => {
    // **設計§7 の案 A を実装して分かったことを、そのまま固定しておく。**
    // 写しで `alive` を種付けしても、直後の `onopen` が `resubscribe()` を呼んで
    // 消してしまうので効かない。ここが将来「効くはず」と読まれると、断られたぶんを
    // 覚える本体（案 B）のほうを薄くする判断に繋がりかねない
    写し = [カードの写し({ kind: 'ended', ok: true })]

    await useWsStore.getState().connect()
    latest().accept()
    const store = useWsStore.getState()
    store.subscribeTerminal(CARD, 120, 50, () => {})
    store.subscribeTranscript(CARD)
    latest().sent = []

    状態({ kind: 'starting' })

    // 種が残っていれば「止まり→動き」で1回出るが、消されているので出ない
    expect(出し直した回数()).toBe(0)
  })
})

/*
  **サーバが配っているものを、ブラウザが受け取れているか。**

  フェーズ3 が `ServerMessage::memos` を足したが、**`handleJson` の `switch` には
  `default:` も網羅検査も無い**。つまり腕を書き忘れても・後から消しても、
  **コンパイラも既存のテストも1本も落ちない**——メモは黙って捨てられ、画面には
  「1件も無い」と出る。実際にフェーズ3 の時点ではその状態だった。

  **これが「誰も捕まえない連動先」の実例そのものである。** だから腕の隣に、
  腕が在ることを見るテストを置く。
*/
describe('メモの受け取り', () => {
  it('宛先ぶんが丸ごと届き、手元へ入る', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'memos',
      target: { t: 'global' },
      memos: [
        { id: 'm1', body: { text: 'あとで見る' }, noted_at: 1000 },
        { id: 'm2', body: { text: '片付けた' }, noted_at: 900, checked_at: 1100 },
      ],
    })

    const 手元 = memosFor({ t: 'global' })
    expect(手元).toHaveLength(2)
    // **サーバの順のまま。** 手元で並べ直していないことを、時刻の逆順で確かめる
    expect(手元.map((memo) => memo.id)).toEqual(['m1', 'm2'])
  })

  it('宛先ごとに別の箱へ入る', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'memos',
      target: { t: 'global' },
      memos: [{ id: 'g1', body: {}, noted_at: 1 }],
    })
    latest().deliver({
      t: 'memos',
      target: { t: 'session', claude_session_id: 's-1' },
      memos: [{ id: 's1', body: {}, noted_at: 1 }],
    })

    expect(memosFor({ t: 'global' }).map((m) => m.id)).toEqual(['g1'])
    expect(
      memosFor({ t: 'session', claude_session_id: 's-1' }).map((m) => m.id),
    ).toEqual(['s1'])
    // **別のセッションには出ない**（要件の確かめ方）
    expect(memosFor({ t: 'session', claude_session_id: 's-2' })).toHaveLength(0)
  })

  it('あとから届いたぶんで置き換える（足し込まない）', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'memos',
      target: { t: 'global' },
      memos: [{ id: 'a', body: {}, noted_at: 1 }],
    })
    latest().deliver({
      t: 'memos',
      target: { t: 'global' },
      memos: [{ id: 'b', body: {}, noted_at: 2 }],
    })

    // 丸ごとの配信なので、**前のぶんは残らない**
    expect(memosFor({ t: 'global' }).map((m) => m.id)).toEqual(['b'])
  })
})

/**
 * 軽い便が、ブラウザで当たること（レビュー対応 対応1）。
 *
 * **ここが切れていた。** セッションホストは便を出し、サーバは中継し、ブラウザは
 * 受け取り、そして**捨てていた**——`handleJson` の `switch` に腕が無く、`default` も
 * 無いので黙って落ちる。型も単体テストも結合テストも台帳も緑のまま、
 * **画面にだけ何も届いていなかった。**
 *
 * したがってここで見るのは「**配達経路が生きているか**」である。ストアへ直接
 * 値を入れて描くテストは、この経路を1度も通らない。
 */
describe('コンテキストの使い具合が、軽い便で届く', () => {
  /** カードを1枚立ててから、軽い便を流せる状態にする。 */
  async function カードを1枚立てる(cardId = CARD) {
    await useWsStore.getState().connect()
    latest().accept()
    latest().deliver({
      t: 'session_upsert',
      session: {
        card_id: cardId,
        project: '/tmp/x',
        claude_session_id: null,
        resumed_from: null,
        permission_mode: null,
        model: null,
        model_label: null,
        model_requested: null,
        status: { kind: 'waiting_input' },
        subagent_active: 0,
        last_activity_at: 0,
        last_assistant_message: null,
        created_at: 0,
        hooks_seen: false,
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
      },
    })
  }

  const 使い具合 = {
    used_percentage: 24,
    total_input_tokens: 241_479,
    context_window_size: 1_000_000,
  }

  it('軽い便を流すと、そのカードの使い具合が変わる', async () => {
    await カードを1枚立てる()
    expect(getSession(CARD)?.context_usage).toBeNull()

    latest().deliver({ t: 'context_usage', card_id: CARD, usage: 使い具合 })

    expect(getSession(CARD)?.context_usage).toEqual(使い具合)
  })

  it('usage が null の便で「まだ分からない」へ戻る（/compact 直後の経路）', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'context_usage', card_id: CARD, usage: 使い具合 })
    expect(getSession(CARD)?.context_usage).toEqual(使い具合)

    latest().deliver({ t: 'context_usage', card_id: CARD, usage: null })

    // **0% ではなく「無い」に戻る。** 空と不明は別物（設計§5）
    expect(getSession(CARD)?.context_usage).toBeNull()
  })

  it('その欄だけを当てる（他の欄を巻き戻さない）', async () => {
    await カードを1枚立てる()
    // 状態が進んだあとに軽い便が来る、という順序を作る
    latest().deliver({
      t: 'status',
      card_id: CARD,
      status: { kind: 'working' },
      subagent_active: 2,
      last_activity_at: 99,
    })

    latest().deliver({ t: 'context_usage', card_id: CARD, usage: 使い具合 })

    const 手元 = getSession(CARD)
    expect(手元?.context_usage).toEqual(使い具合)
    // **meta 全体を置き換えると、ここが巻き戻る**
    expect(手元?.status).toEqual({ kind: 'working' })
    expect(手元?.subagent_active).toBe(2)
    expect(手元?.last_activity_at).toBe(99)
  })

  it('知らないカードIDの便が来ても、他のカードが壊れない', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'context_usage', card_id: CARD, usage: 使い具合 })

    latest().deliver({
      t: 'context_usage',
      card_id: 'ffffffff-0000-0000-0000-00000000ffff',
      usage: { used_percentage: 99, total_input_tokens: 1, context_window_size: 2 },
    })

    // 知らないカードは捨てる（`session_upsert` が後から来る）。既にあるカードは無傷
    expect(getSessions()).toHaveLength(1)
    expect(getSession(CARD)?.context_usage).toEqual(使い具合)
  })
  it('便を流すと、そのカードのエフォートだけが変わる（消える向きも届く）', async () => {
    await カードを1枚立てる()
    expect(getSession(CARD)?.effort ?? null).toBeNull()

    latest().deliver({
      t: 'status',
      card_id: CARD,
      status: { kind: 'working' },
      subagent_active: 3,
      last_activity_at: 77,
    })
    latest().deliver({ t: 'effort', card_id: CARD, effort: 'xhigh' })

    const 手元 = getSession(CARD)
    expect(手元?.effort).toBe('xhigh')
    expect(手元?.subagent_active).toBe(3)

    latest().deliver({ t: 'effort', card_id: CARD, effort: null })
    expect(getSession(CARD)?.effort).toBeNull()
  })

  it('知らないカードの便は捨てる', async () => {
    await カードを1枚立てる()
    latest().deliver({
      t: 'effort',
      card_id: 'ffffffff-0000-0000-0000-00000000ffff',
      effort: 'max',
    })
    expect(getSessions()).toHaveLength(1)
  })

  it('setEffort は set_effort の1通を送る', async () => {
    await カードを1枚立てる()
    useWsStore.getState().setEffort(CARD, 'high')
    expect(latest().requests().at(-1)).toEqual({
      t: 'set_effort',
      card_id: CARD,
      level: 'high',
    })
  })
})

describe('答えを待つものの便', () => {
  async function カードを1枚立てる() {
    await useWsStore.getState().connect()
    latest().accept()
    latest().deliver({
      t: 'session_upsert',
      session: {
        card_id: CARD,
        project: '/tmp/x',
        claude_session_id: null,
        resumed_from: null,
        permission_mode: null,
        model: null,
        model_label: null,
        model_requested: null,
        status: { kind: 'waiting_permission' },
        subagent_active: 0,
        last_activity_at: 0,
        last_assistant_message: null,
        created_at: 0,
        hooks_seen: false,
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
      },
    })
  }

  const REQUEST = '9f2c0000000000000000000000000001'
  const 待ち = {
    request_id: REQUEST,
    kind: 'permission' as const,
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    suggestions: [],
    requested_at: 1,
  }

  it('prompt の便でカードの待つものが入り、null の便で消える', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe(REQUEST)

    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null })
    expect(getSession(CARD)?.pending_prompt).toBeNull()
  })

  it('prompt の便は他の欄を動かさない', async () => {
    await カードを1枚立てる()
    const before = getSession(CARD)
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    expect(getSession(CARD)?.status).toEqual(before?.status)
    expect(getSession(CARD)?.last_activity_at).toBe(before?.last_activity_at)
  })

  it('知らないカードの prompt の便は捨てる', async () => {
    await カードを1枚立てる()
    latest().deliver({
      t: 'prompt',
      card_id: 'ffffffff-0000-0000-0000-00000000ffff',
      prompt: 待ち,
    })
    expect(getSessions()).toHaveLength(1)
  })

  it('answerPrompt は answer_prompt の1通を送り、送れたかを返す', async () => {
    await カードを1枚立てる()
    const sent = useWsStore.getState().answerPrompt(CARD, REQUEST, { kind: 'allow', suggestion: null })
    expect(sent).toBe(true)
    expect(latest().requests().at(-1)).toEqual({
      t: 'answer_prompt',
      card_id: CARD,
      request_id: REQUEST,
      answer: { kind: 'allow', suggestion: null },
    })
  })

  it('relayKey は relay_key の1通に、押した中継の時刻を添えて送る', async () => {
    await カードを1枚立てる()
    expect(useWsStore.getState().relayKey(CARD, 'down', 1234)).toBe(true)
    expect(latest().requests().at(-1)).toEqual({
      t: 'relay_key',
      card_id: CARD,
      key: 'down',
      requested_at: 1234,
    })
  })

  const 答える = () =>
    submitAnswer({ cardId: CARD, requestId: REQUEST, answer: { kind: 'allow', suggestion: null }, label: '許可', title: '題' })
  const 送った答え = (socket: FakeSocket) => socket.requests().filter((message) => message.t === 'answer_prompt')

  it('答えは印を付けて送り、prompt_result の便は自分の印の分だけが送り箱へ届く', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    答える()
    const sent = 送った答え(latest())
    expect(sent).toHaveLength(1)
    const op = (sent[0] as { op: string }).op
    latest().deliver({ t: 'prompt_result', card_id: CARD, op: '別の印', ok: false, message: '別の画面' })
    expect(usePromptOutbox.getState().entries[REQUEST].state).toBe('sent')
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: false, message: 'もう終わっています' })
    expect(usePromptOutbox.getState().entries[REQUEST]).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST].message).toBe('もう終わっています')
    resetPromptOutbox()
  })

  it('線が切れている間の答えは、つながったら同じ印でもう一度送る', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    答える()
    const op = (送った答え(latest())[0] as { op: string }).op
    写し = [{ ...getSession(CARD)!, pending_prompt: 待ち }]
    latest().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    const again = 送った答え(latest())
    expect(again).toHaveLength(1)
    expect((again[0] as { op: string }).op).toBe(op)
    resetPromptOutbox()
  })

  function 全体像を待たせる() {
    let release: (list: SessionMeta[]) => void = () => {}
    const held = new Promise<SessionMeta[]>((resolve) => {
      release = resolve
    })
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(String(url))
      const body = String(url).includes('/api/sessions')
        ? await held
        : String(url).includes('/api/settings')
          ? useSettingsStore.getState().settings
          : []
      return { ok: true, json: async () => body } as unknown as Response
    })
    return release
  }

  it('全体像が10秒返らなくても、送り箱の答えは線が開いたところで出る', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    latest().drop()
    答える()
    全体像を待たせる()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeSocket.instances).toHaveLength(2)
    latest().accept()
    expect(送った答え(latest())).toHaveLength(1)
    resetPromptOutbox()
  })

  it('全体像より先に届いた便は溜めて、全体像を当てた後に順に流す', async () => {
    await カードを1枚立てる()
    latest().drop()
    const release = 全体像を待たせる()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null })
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: { ...待ち, request_id: '後の確認' } })
    release([{ ...getSession(CARD)!, pending_prompt: 待ち }])
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('後の確認')
  })

  it('全体像が20秒返らなければ諦めて、溜めた便を流してから取り直す', async () => {
    await カードを1枚立てる()
    latest().drop()
    const controllers: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      controllers.push(controller)
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms)
      return controller.signal
    })
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      fetched.push(String(url))
      if (!String(url).includes('/api/sessions')) {
        return { ok: true, json: async () => useSettingsStore.getState().settings } as unknown as Response
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    })
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: { ...待ち, request_id: '溜まった確認' } })
    const asked = snapshots()
    await vi.advanceTimersByTimeAsync(19_000)
    expect(getSession(CARD)?.pending_prompt?.request_id).not.toBe('溜まった確認')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(timeout).toHaveBeenCalledWith(20_000)
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('溜まった確認')
    expect(snapshots()).toBe(asked + 1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(snapshots()).toBe(asked + 1)
    timeout.mockRestore()
  })

  it('張り直しの全体像で確認が消えていれば、送り箱の答えは捨てる', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    latest().drop()
    答える()
    写し = [{ ...getSession(CARD)!, pending_prompt: null }]
    await vi.advanceTimersByTimeAsync(1_000)
    expect(usePromptOutbox.getState().entries[REQUEST]).toBeUndefined()
    resetPromptOutbox()
  })

  it('reconnectStalled は線を捨てて張り直し、古い線の知らせは効かない', async () => {
    await カードを1枚立てる()
    const old = latest()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(useWsStore.getState().reconnectStalled()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(old.readyState).toBe(FakeSocket.CLOSED)
    expect(FakeSocket.instances).toHaveLength(2)
    latest().accept()
    old.drop()
    expect(useWsStore.getState().status).toBe('open')
  })

  it('reconnectStalled は、開いてから4秒たつまでの線と、つなぎかけの線を捨てない', async () => {
    await カードを1枚立てる()
    await vi.advanceTimersByTimeAsync(3_999)
    expect(useWsStore.getState().reconnectStalled()).toBe(false)
    expect(FakeSocket.instances).toHaveLength(1)
    latest().drop()
    await vi.advanceTimersByTimeAsync(500)
    expect(latest().readyState).toBe(FakeSocket.CONNECTING)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(useWsStore.getState().reconnectStalled()).toBe(false)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(latest().readyState).toBe(FakeSocket.CONNECTING)
  })

  function 全体像を手で返す() {
    const asked: Array<{ reply: (list: SessionMeta[]) => void; fail: () => void; signal?: AbortSignal | null }> = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      fetched.push(String(url))
      if (!String(url).includes('/api/sessions')) {
        const body = String(url).includes('/api/settings') ? useSettingsStore.getState().settings : []
        return { ok: true, json: async () => body } as unknown as Response
      }
      return new Promise<Response>((resolve) => {
        asked.push({
          reply: (list) => resolve({ ok: true, json: async () => list } as unknown as Response),
          fail: () => resolve({ ok: false, status: 503, json: async () => [] } as unknown as Response),
          signal: init?.signal,
        })
      })
    })
    return asked
  }

  const 確認 = (requestId: string) => ({ ...待ち, request_id: requestId })

  it('古い全体像が、後に取った全体像と便の後に届いても、当てない', async () => {
    await カードを1枚立てる()
    const card = getSession(CARD)!
    const asked = 全体像を手で返す()
    latest().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().drop()
    await vi.advanceTimersByTimeAsync(2_000)
    latest().accept()
    expect(asked).toHaveLength(2)
    asked[1].reply([{ ...card, pending_prompt: null }])
    await vi.advanceTimersByTimeAsync(0)
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 確認('新しい確認') })
    asked[0].reply([{ ...card, pending_prompt: 確認('古い確認') }])
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('新しい確認')
    expect(asked[0].signal?.aborted).toBe(true)
  })

  it('張り直し中の断りは全体像を当てた後に流し、消えた確認のカードは戻らない', async () => {
    await カードを1枚立てる()
    const card = getSession(CARD)!
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    latest().drop()
    答える()
    const asked = 全体像を手で返す()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    const op = (送った答え(latest())[0] as { op: string }).op
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null })
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: false, message: '答えを待っている確認はありません' })
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
    expect(usePromptOutbox.getState().entries[REQUEST].state).toBe('sent')
    asked[0].reply([{ ...card, pending_prompt: null }])
    await vi.advanceTimersByTimeAsync(0)
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
    expect(usePromptOutbox.getState().entries[REQUEST]).toBeUndefined()
    expect(getSession(CARD)?.pending_prompt).toBeNull()
    resetPromptOutbox()
  })

  it('張り直し中でも、通った結果は全体像を待たずに届く', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    latest().drop()
    答える()
    全体像を手で返す()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    const op = (送った答え(latest())[0] as { op: string }).op
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: true })
    expect(usePromptOutbox.getState().entries[REQUEST].state).toBe('done')
    resetPromptOutbox()
  })

  it('resync は全体像を取り直し、当てるまで届いた便を溜めて後から流す', async () => {
    await カードを1枚立てる()
    const card = getSession(CARD)!
    const asked = 全体像を手で返す()
    useWsStore.getState().resync()
    useWsStore.getState().resync()
    expect(asked).toHaveLength(1)
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 確認('後の確認') })
    expect(getSession(CARD)?.pending_prompt ?? null).toBeNull()
    asked[0].reply([{ ...card, pending_prompt: 確認('全体像の確認') }])
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('後の確認')
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 確認('その後') })
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('その後')
  })

  it('resync の間も、端末の絵と会話の行は止めずに流す', async () => {
    await カードを1枚立てる()
    const drawn = vi.fn()
    useWsStore.getState().subscribeTerminal(CARD, 80, 24, drawn)
    useWsStore.getState().subscribeTranscript(CARD)
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 0 })
    全体像を手で返す()
    const before = getSession(CARD)!.status.kind
    useWsStore.getState().resync()
    latest().onmessage?.({ data: encodeFrame(KIND_PTY_SNAPSHOT, CARD, new Uint8Array([0x41])) } as MessageEvent)
    latest().deliver({ t: 'transcript_append', card_id: CARD,
      nodes: [{ id: 'n1', ts: 10, branch: 0, parent: null, node: { kind: 'thinking', text: 'x' } }] })
    latest().deliver({ t: 'status', card_id: CARD, status: { kind: 'working' }, subagent_active: 0, last_activity_at: 5 })
    expect(drawn).toHaveBeenCalledTimes(1)
    expect(getNode(CARD, 'n1')).toBeDefined()
    expect(getSession(CARD)?.status.kind).toBe(before)
  })

  it('取り直しに失敗しても、溜めた便は流す', async () => {
    await カードを1枚立てる()
    const asked = 全体像を手で返す()
    useWsStore.getState().resync()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 確認('溜まった確認') })
    asked[0].fail()
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe('溜まった確認')
    expect(asked).toHaveLength(1)
  })

  it('溜めている間に線が替わったら、古い線の便は捨てる', async () => {
    await カードを1枚立てる()
    const card = getSession(CARD)!
    const asked = 全体像を手で返す()
    useWsStore.getState().resync()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 確認('古い線の確認') })
    latest().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    latest().accept()
    asked[1].reply([{ ...card, pending_prompt: null }])
    asked[0].reply([{ ...card, pending_prompt: 確認('古い全体像') }])
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt).toBeNull()
  })

  it('線が開いていなければ resync は何もしない', async () => {
    await カードを1枚立てる()
    latest().drop()
    const before = snapshots()
    useWsStore.getState().resync()
    expect(snapshots()).toBe(before)
  })

  it('答えを送っただけでは、台を閉じない（待つものはサーバの便でだけ消える）', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    useWsStore.getState().answerPrompt(CARD, REQUEST, { kind: 'deny', message: null, interrupt: false })
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe(REQUEST)
  })

  it('断られた答えは、カードの知らせ（error の便）として戻る', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: 待ち })
    latest().deliver({ t: 'error', card_id: CARD, message: 'その質問はもう終わっています' } as ServerMessage)
    expect(getCardNotices(CARD).map((notice) => notice.message)).toContain(
      'その質問はもう終わっています',
    )
    expect(getSession(CARD)?.pending_prompt?.request_id).toBe(REQUEST)
  })
})

describe('画面の中継・巻き戻しの便', () => {
  async function カードを1枚立てる() {
    await useWsStore.getState().connect()
    latest().accept()
    latest().deliver({
      t: 'session_upsert',
      session: {
        card_id: CARD,
        project: '/tmp/x',
        claude_session_id: null,
        resumed_from: null,
        permission_mode: null,
        model: null,
        model_label: null,
        model_requested: null,
        status: { kind: 'waiting_input' },
        subagent_active: 0,
        last_activity_at: 0,
        last_assistant_message: null,
        created_at: 0,
        hooks_seen: false,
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
      },
    })
  }

  const 中継 = { text: '  選択のダイアログ\n  ❯ 1. はい', requested_at: 1 }

  it('screen_relay の便でカードの中継が入り、null の便で消える', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'screen_relay', card_id: CARD, relay: 中継 })
    expect(getSession(CARD)?.screen_relay?.text).toBe(中継.text)

    latest().deliver({ t: 'screen_relay', card_id: CARD, relay: null })
    expect(getSession(CARD)?.screen_relay).toBeNull()
  })

  it('巻き戻しを選んだ後に中継が消えたら、巻き戻しの結果を出す', async () => {
    await カードを1枚立てる()
    noteRelayRewind(CARD, { action: 'restore_conversation', quote: 'もとの文', ago: null })
    latest().deliver({ t: 'screen_relay', card_id: CARD, relay: 中継 })
    expect(getRewindView(CARD).outcome).toBeNull()
    latest().deliver({ t: 'screen_relay', card_id: CARD, relay: null })
    expect(getRewindView(CARD).outcome).toMatchObject({ ok: true, restored_text: 'もとの文' })
    resetRewindViews()
  })

  it('screen_relay の便は他の欄を動かさず、知らないカードの便は捨てる', async () => {
    await カードを1枚立てる()
    const before = getSession(CARD)
    latest().deliver({ t: 'screen_relay', card_id: CARD, relay: 中継 })
    expect(getSession(CARD)?.status).toEqual(before?.status)
    latest().deliver({
      t: 'screen_relay',
      card_id: 'ffffffff-0000-0000-0000-00000000ffff',
      relay: 中継,
    })
    expect(getSessions()).toHaveLength(1)
  })

  it('rewind は rewind の1通を送り、送れたかを返す', async () => {
    await カードを1枚立てる()
    const sent = useWsStore
      .getState()
      .rewind(
        CARD,
        { nth_from_latest: 1, text_head: '先頭', same_text_after: 0 },
        'restore_conversation',
        'op-1',
      )
    expect(sent).toBe(true)
    expect(latest().requests().at(-1)).toEqual({
      t: 'rewind',
      card_id: CARD,
      target: { nth_from_latest: 1, text_head: '先頭', same_text_after: 0 },
      action: 'restore_conversation',
      op: 'op-1',
    })
  })

  it('rewind_outcome の便は、巻き戻しの結果として画面の状態に入る', async () => {
    await カードを1枚立てる()
    markRewindRunning(CARD, undefined, 'op-1')
    latest().deliver({
      t: 'rewind_outcome',
      card_id: CARD,
      outcome: { ok: false, message: '止めました', restored_text: null, stopped_screen: '画面の末尾' },
      op: 'op-1',
    })
    expect(getRewindView(CARD).running).toBe(false)
    expect(getRewindView(CARD).outcome?.stopped_screen).toBe('画面の末尾')
    resetRewindViews()
  })

  it('別の画面が頼んだ巻き戻しの結果は、こちらの「巻き戻しています」を解かない', async () => {
    await カードを1枚立てる()
    markRewindRunning(CARD, undefined, 'mine')
    latest().deliver({
      t: 'rewind_outcome',
      card_id: CARD,
      outcome: { ok: false, message: '別の画面の断り', restored_text: null, stopped_screen: null },
      op: 'theirs',
    })
    expect(getRewindView(CARD).running).toBe(true)
    expect(getRewindView(CARD).outcome).toBeNull()
    resetRewindViews()
  })
})

describe('使用上限の便', () => {
  const 上限 = { windows: [{ name: 'five_hour', used_percentage: 41, resets_at: 1 }] }

  beforeEach(() => {
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
  })

  it('この機械ぶん（宛先なし）は、設定の machine_rate_limits に入る', async () => {
    // **腕が空でも型検査は通る**（`assertNever` は腕の有無しか見ない）。
    // 1件目は同じ格好で「型も単体テストも台帳も緑、画面にだけ何も届かない」を踏んだ。
    // **見張りを1回使い切っているので、ここが唯一の砦である**
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({ t: 'rate_limits', agent_id: null, limits: 上限 })

    expect(useSettingsStore.getState().settings.machine_rate_limits).toEqual(上限)
  })

  it('PC を名指しした便は、その行に入る（宛先で置き場所が分かれる）', async () => {
    const id = 'bbbbbbbb-0000-0000-0000-000000000002'
    useSettingsStore.setState({
      settings: settingsFixture(remoteAgent(id, '別の PC')),
      loading: false,
    })
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({ t: 'rate_limits', agent_id: id, limits: 上限 })

    const { settings } = useSettingsStore.getState()
    expect(settings.agents[0]?.rate_limits).toEqual(上限)
    // **この機械の欄は触らない。** 両方へ入れると同じ数字が2箇所に出る
    expect(settings.machine_rate_limits).toBeUndefined()
  })

  it('一覧に無い PC の便は捨てる（描く行が無い）', async () => {
    await useWsStore.getState().connect()
    latest().accept()

    latest().deliver({
      t: 'rate_limits',
      agent_id: 'cccccccc-0000-0000-0000-000000000003',
      limits: 上限,
    })

    // 落ちも増えもしない。次の `load()` で行ごと届く
    expect(useSettingsStore.getState().settings.agents).toHaveLength(0)
    expect(useSettingsStore.getState().settings.machine_rate_limits).toBeUndefined()
  })
})

/**
 * PC の在席の便（PCが戻っても画面は繋がっていないと言い続ける）。
 *
 * **腕が空でも型検査は通る**（`assertNever` は腕の有無しか見ない）ので、ここが砦になる。
 * 「呼ばれたこと」ではなく、**復旧ボタンの判定（`reviveState`）が変わること**まで見る。
 */
describe('端末の購読を断られたとき', () => {
  function カード(agentConnected: boolean): SessionMeta {
    return {
      card_id: CARD,
      project: '/dev/app',
      claude_session_id: '22222222-2222-2222-2222-222222222222',
      resumed_from: null,
      permission_mode: null,
      model: null,
      model_label: null,
      model_requested: null,
      status: { kind: 'working' },
      subagent_active: 0,
      last_activity_at: 0,
      last_assistant_message: null,
      created_at: 0,
      hooks_seen: true,
      agent_id: null,
      agent_connected: agentConnected,
      account: null,
      toml_account: null,
      session_title: null,
      position: 0,
      nickname: null,
      branched_from: null,
      context_usage: null,
      rate_limits: null,
      cost: null,
    } as SessionMeta
  }

  async function 繋いでカードを置く(agentConnected: boolean) {
    await useWsStore.getState().connect()
    latest().accept()
    latest().deliver({ t: 'session_upsert', session: カード(agentConnected) })
  }

  function 断り(kind: 'sub_pty' | 'send_input', message = '断りの文言') {
    act(() => latest().deliver({ t: 'error', card_id: CARD, message, kind }))
  }

  it('眠っているカードの端末の購読の断りは、カードに出さない', async () => {
    // 区画が開くたびに画面が自分で送るもので、利用者が押したものではない。
    // 出すと、PJT 専用画面を開くだけで眠っているカードの数だけ断りが並ぶ
    await 繋いでカードを置く(false)
    const 断り表示 = renderHook(() => useCardError(CARD))

    断り('sub_pty')

    expect(断り表示.result.current).toBeNull()
  })

  it('生きているはずのカードの端末の購読の断りは、カードに出す', async () => {
    await 繋いでカードを置く(true)
    const 断り表示 = renderHook(() => useCardError(CARD))

    断り('sub_pty', '端末を開けませんでした')

    expect(断り表示.result.current).toBe('端末を開けませんでした')
  })

  it('眠っているカードへ利用者が送った指示の断りは、出す', async () => {
    await 繋いでカードを置く(false)
    const 断り表示 = renderHook(() => useCardError(CARD))

    断り('send_input', 'このセッションは眠っています。『復旧』で起こしてから送ってください')

    expect(断り表示.result.current).toBe(
      'このセッションは眠っています。『復旧』で起こしてから送ってください',
    )
  })
})

describe('PC の在席の便', () => {
  const 戻す先 = {
    card_id: CARD,
    project: '/dev/app',
    claude_session_id: '22222222-2222-2222-2222-222222222222',
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 0,
    last_assistant_message: null,
    created_at: 0,
    hooks_seen: true,
    agent_id: PC,
    agent_connected: false,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
  } as SessionMeta

  function 復旧の状態() {
    const { agents } = useSettingsStore.getState().settings
    return reviveState(戻す先, agentOf(agents, PC)).kind
  }

  async function 繋ぐ() {
    await useWsStore.getState().connect()
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)
  }

  it('PC が戻った便で、押せなかった復旧が押せる状態になる', async () => {
    useSettingsStore.setState({
      settings: settingsFixture(remoteAgent(PC, 'PC', {}, { connected: false })),
      loading: false,
    })
    await 繋ぐ()
    expect(復旧の状態()).toBe('pc-offline')

    latest().deliver({ t: 'agent_presence', agent_id: PC, connected: true })

    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(true)
    expect(復旧の状態()).toBe('ready')
  })

  it('PC が切れた便で、押せていた復旧が押せなくなる（戻る側だけでなく切れる側も）', async () => {
    useSettingsStore.setState({
      settings: settingsFixture(remoteAgent(PC, 'PC')),
      loading: false,
    })
    await 繋ぐ()
    expect(復旧の状態()).toBe('ready')

    latest().deliver({ t: 'agent_presence', agent_id: PC, connected: false })

    expect(useSettingsStore.getState().settings.agents[0]?.connected).toBe(false)
    expect(復旧の状態()).toBe('pc-offline')
  })

  it('他の PC の行は巻き添えにならない', async () => {
    const 別の = 'bbbbbbbb-0000-0000-0000-000000000009'
    const 二台 = settingsFixture({
      agents: [
        ...remoteAgent(PC, 'PC').agents!,
        ...remoteAgent(別の, '別の PC').agents!,
      ],
    })
    useSettingsStore.setState({ settings: 二台, loading: false })
    await 繋ぐ()

    latest().deliver({ t: 'agent_presence', agent_id: PC, connected: false })

    const rows = useSettingsStore.getState().settings.agents
    expect(rows.find((row) => row.id === PC)?.connected).toBe(false)
    expect(rows.find((row) => row.id === 別の)?.connected).toBe(true)
  })

  it('便のあとに設定を取り直し、手元に無かった行も現れる', async () => {
    // 画面を開いたあとでペアリングした PC。**行が無いので、`connected` を直すだけでは
    // 復旧が `pc-offline` のまま**になる
    useSettingsStore.setState({ settings: settingsFixture(), loading: false })
    await 繋ぐ()
    const 前 = fetched.filter((url) => url.includes('/api/settings')).length
    設定の答え = settingsFixture(remoteAgent(PC, '新しい PC'))

    latest().deliver({ t: 'agent_presence', agent_id: PC, connected: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetched.filter((url) => url.includes('/api/settings'))).toHaveLength(前 + 1)
    expect(useSettingsStore.getState().settings.agents[0]?.name).toBe('新しい PC')
    expect(復旧の状態()).toBe('ready')
  })

  it('繋がるたびに PC の一覧も取り直す（切れていた間の知らせは届かない）', async () => {
    useSettingsStore.setState({
      settings: settingsFixture(remoteAgent(PC, 'PC', {}, { connected: false })),
      loading: false,
    })
    await useWsStore.getState().connect()
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)
    const 初回 = fetched.filter((url) => url.includes('/api/settings')).length
    expect(初回).toBeGreaterThanOrEqual(1)

    // 切れている間に PC が戻った。サーバが答える一覧は、戻った後の姿
    latest().drop()
    設定の答え = settingsFixture(remoteAgent(PC, 'PC'))
    await vi.advanceTimersByTimeAsync(500)
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)

    expect(fetched.filter((url) => url.includes('/api/settings')).length).toBeGreaterThan(初回)
    expect(復旧の状態()).toBe('ready')
  })
})

/**
 * 費用の便（status 設計§5。テスト計画フェーズ5）。
 *
 * **`assertNever` はこの腕を守らない。** 腕はフェーズ2 で置いてあり、中身を消しても
 * 型検査は通る（見張りを1回使い切った形）。**ここが唯一の砦である。**
 *
 * **「呼ばれたこと」ではなく「ストアの中身が変わったこと」を見る。** モックの戻り値は
 * 既定で `undefined` なので、呼び出しだけ数えると**中身が空でも通る**。
 */
describe('費用の便', () => {
  /** カードを1枚立ててから、軽い便を流せる状態にする。 */
  async function カードを1枚立てる(cardId = CARD) {
    await useWsStore.getState().connect()
    latest().accept()
    latest().deliver({
      t: 'session_upsert',
      session: {
        card_id: cardId,
        project: '/tmp/x',
        claude_session_id: null,
        resumed_from: null,
        permission_mode: null,
        model: null,
        model_label: null,
        model_requested: null,
        status: { kind: 'waiting_input' },
        subagent_active: 0,
        last_activity_at: 0,
        last_assistant_message: null,
        created_at: 0,
        hooks_seen: false,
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
      },
    })
  }

  const 費用 = {
    total_cost_cents: 6_477,
    total_api_duration_ms: 1_234_567,
    total_duration_ms: 8_100_000,
    total_lines_added: 320,
    total_lines_removed: 97,
  }

  it('便を流すと、そのカードの費用が変わる', async () => {
    await カードを1枚立てる()
    expect(getSession(CARD)?.cost).toBeNull()

    latest().deliver({ t: 'session_cost', card_id: CARD, cost: 費用 })

    expect(getSession(CARD)?.cost).toEqual(費用)
  })

  it('その欄だけを当てる（他の欄を巻き戻さない）', async () => {
    await カードを1枚立てる()
    latest().deliver({
      t: 'status',
      card_id: CARD,
      status: { kind: 'working' },
      subagent_active: 2,
      last_activity_at: 99,
    })

    latest().deliver({ t: 'session_cost', card_id: CARD, cost: 費用 })

    const 手元 = getSession(CARD)
    expect(手元?.cost).toEqual(費用)
    expect(手元?.status).toEqual({ kind: 'working' })
    expect(手元?.subagent_active).toBe(2)
    expect(手元?.last_activity_at).toBe(99)
  })

  it('コンテキスト残量とは別の欄に入る（同じ payload から届くが属する相手が違う）', async () => {
    await カードを1枚立てる()
    latest().deliver({
      t: 'context_usage',
      card_id: CARD,
      usage: { used_percentage: 24, total_input_tokens: 1, context_window_size: 2 },
    })

    latest().deliver({ t: 'session_cost', card_id: CARD, cost: 費用 })

    const 手元 = getSession(CARD)
    expect(手元?.cost).toEqual(費用)
    // **片方がもう片方を潰さない**
    expect(手元?.context_usage?.used_percentage).toBe(24)
  })

  it('知らないカードIDの便が来ても、他のカードが壊れない', async () => {
    await カードを1枚立てる()
    latest().deliver({ t: 'session_cost', card_id: CARD, cost: 費用 })

    latest().deliver({
      t: 'session_cost',
      card_id: 'ffffffff-0000-0000-0000-00000000ffff',
      cost: { ...費用, total_cost_cents: 1 },
    })

    expect(getSessions()).toHaveLength(1)
    expect(getSession(CARD)?.cost).toEqual(費用)
  })
})

describe('構造化ビューで履歴と新着を混ぜない', () => {
  function send(nodes: TreeNode[], snapshot?: boolean) {
    latest().deliver({ t: 'transcript_append', card_id: CARD, nodes, snapshot })
  }
  function reset(history_through_ms?: number) {
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms })
  }
  function item(id: string, ts: number, branch = 0): TreeNode {
    return { id, ts, parent: null, branch, node: { kind: 'thinking', text: id } }
  }
  function tool(id: string, status: 'pending' | 'ok', ts = 1): TreeNode {
    return { ...item(id, ts), node: { kind: 'tool_call', name: 'Bash', input: {}, result: null, status, subagent: null } }
  }
  async function start() {
    await useWsStore.getState().connect()
    latest().accept()
    return useWsStore.getState().subscribeTranscript(CARD)
  }
  function part(nodes: TreeNode[], more?: boolean) {
    latest().deliver({ t: 'transcript_append', card_id: CARD, nodes, snapshot: true, more })
  }
  it('分けて届く写しは揃ってから取り込み、作り直しで溜めかけを捨てる', async () => {
    await start()
    reset(10)
    part([item('古い', 1)], true)
    expect(getNode(CARD, '古い')).toBeUndefined()
    reset(10)
    part([item('a', 2)], true)
    part([item('b', 3)], true)
    expect(getNode(CARD, 'a')).toBeUndefined()
    part([item('c', 4)])
    for (const id of ['a', 'b', 'c']) expect(getNode(CARD, id)).toBeDefined()
    expect(getNode(CARD, '古い')).toBeUndefined()
  })
  it('取り下げた発言の印は、分けて届く写しの途中で消えない', async () => {
    await start()
    const said = (id: string, ts: number): TreeNode => ({
      ...item(id, ts), node: { kind: 'user_message', text: id, origin: { kind: 'human' } },
    })
    const history = [said('前の指示', 1), said('やめる指示', 2)]
    reset(10)
    part(history)
    withdrawSent(CARD, 'やめる指示')
    const folded = () => getRows(CARD).some(row => row.kind === 'rewound')
    expect(folded()).toBe(true)
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 10 })
    part([history[0]], true)
    part([history[1]])
    expect(folded()).toBe(true)
  })
  it('同じ描画で写し・境界・新着2件を混ぜず、再送・古い予約・解除後の返信を無視', async () => {
    const stop = await start()
    const queue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => queue.push(fn))
    send([item('late', 99)])
    reset(10)
    send([item('old', 20)], true)
    send([item('same', 20), item('zero', 0), item('a', 21), item('b', 21)])
    queue.splice(0).forEach(fn => fn(0))
    const r = foldEpoch(CARD)!
    expect([...r.entries.keys()]).toEqual(['a', 'b'])
    expect(getNode(CARD, 'late')).toBeUndefined()
    const first = r.entries.get('a')
    send([item('a', 21), item('b', 21)], true)
    queue.splice(0).forEach(fn => fn(0))
    expect(r.entries.get('a')).toBe(first)
    send([item('discard', 30)])
    reset(25)
    send([item('a', 31), item('new', 32)])
    queue.splice(0).forEach(fn => fn(0))
    commitFoldBatch(CARD, r.epoch, ['new'], 'timeout')
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['new'])
    stop()
    reset(30)
    send([item('unknown', 100)])
    expect(foldEpoch(CARD)).toBeUndefined()
  })
  it('履歴の未完了だけは実完了を見せ、旧時刻の分割再読と写しでの完了は動かさない', async () => {
    await start()
    reset(10)
    send([tool('live', 'pending'), tool('copy', 'pending')], true)
    send([tool('file', 'pending')])
    send([tool('live', 'ok'), tool('file', 'ok')])
    send([tool('copy', 'ok'), tool('live', 'pending')], true)
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['live'])
    expect(getNode(CARD, 'live')?.node).toMatchObject({ status: 'ok' })
    const entry = foldEpoch(CARD)!.entries.get('live')
    send([tool('live', 'ok')])
    expect(foldEpoch(CARD)!.entries.get('live')).toBe(entry)
    latest().deliver({ t: 'status', card_id: CARD, status: { kind: 'waiting_permission' }, subagent_active: 0, last_activity_at: 15 })
    expect(entry?.phase).toBe('held')
    latest().deliver({ t: 'status', card_id: CARD, status: { kind: 'working' }, subagent_active: 0, last_activity_at: 16 })
    expect(entry?.phase).toBe('showing')
  })
  it('旧サーバでは空便を数えず最初の1通を履歴に倒し、開いたままの到着には時計を作らない', async () => {
    await start()
    reset()
    send([])
    send([item('past', 10)])
    send([item('live', 11)])
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['live'])
    const fold = getRows(CARD)[0]
    toggleFold(CARD, fold.id)
    send([item('open', 12)])
    expect(foldEpoch(CARD)!.entries.size).toBe(0)
    expect(getRows(CARD)[0]).toMatchObject({ filedCount: 3 })
  })
  it('結果の到着順で直近4件を見せ、先に起動した処理を誤って先に片付けない', async () => {
    await start()
    reset(10)
    const ids = ['a', 'b', 'c', 'd', 'e']
    send(ids.map(id => tool(id, 'pending', 11)))
    send([...ids].reverse().map(id => tool(id, 'ok', 11)))
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['d', 'c', 'b', 'a'])
    expect(getRows(CARD)[0]).toMatchObject({ kind: 'fold', filedCount: 1 })
    expect(getRows(CARD)[1]).toMatchObject({ kind: 'activity', members: ['a', 'b', 'c', 'd'] })
  })
  it('同一フレームで入力と結果が揃ったツールも1回だけ入り、手で畳んだ後は復活しない', async () => {
    await start()
    reset(10)
    send([item('history', 1)], true)
    send([tool('b', 'pending', 11), tool('b', 'ok', 11)])
    expect(foldEpoch(CARD)?.entries.get('b')).toMatchObject({ phase: 'showing', entered: false })
    const id = getRows(CARD)[0].id
    toggleFold(CARD, id)
    toggleFold(CARD, id)
    send([tool('b', 'ok', 11)])
    expect(foldEpoch(CARD)?.entries.size).toBe(0)
    expect(getRows(CARD)[0]).toMatchObject({ filedCount: 2 })
  })
  it('枝分かれの履歴500＋500＋1件は初めから畳み、巻き戻しで旧枝の時計だけ捨てる', async () => {
    await start()
    reset(2000)
    for (const offset of [0, 500]) send(Array.from({ length: 500 }, (_, i) => item(`h${offset+i}`, offset+i+1)))
    send([item('last', 1001)])
    expect(foldEpoch(CARD)!.entries.size).toBe(0)
    expect(getRows(CARD)[0]).toMatchObject({ filedCount: 1001 })
    send([item('live', 2001)])
    send([item('new', 2002, 1), item('late', 2003)])
    expect([...foldEpoch(CARD)!.entries.keys()]).toEqual(['new'])
    latest().drop()
    expect(foldEpoch(CARD)!.entries.size).toBe(0)
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 1 })
    send([item('ghost', 2004)])
    expect(getNode(CARD, 'ghost')).toBeUndefined()
  })
})

describe('サブエージェントの一覧の材料を取る', () => {
  it('履歴を作り直すたびに、そのカードの口から取る', async () => {
    await useWsStore.getState().connect()
    latest().accept()
    useWsStore.getState().subscribeTranscript(CARD)
    const 回数 = () => fetched.filter((url) => url === `/api/sessions/${CARD}/subagents`).length
    expect(回数()).toBe(0)
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 0 })
    expect(回数()).toBe(1)
    latest().deliver({ t: 'transcript_reset', card_id: CARD, history_through_ms: 0 })
    expect(回数()).toBe(2)
  })
})
