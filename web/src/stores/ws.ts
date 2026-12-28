/**
 * サーバとの WebSocket 接続（設計§10・§11）。
 *
 * # 届いたものを3つの行き先に振り分ける
 *
 * | 届くもの | 行き先 |
 * |---|---|
 * | PTY のバイナリフレーム | [`WsState.subscribeTerminal`] で登録した受け取り口へ直接 |
 * | セッションの増減と状態 | [`@/stores/sessions`]（rAF でまとめてカード単位に通知） |
 * | 履歴のノード | [`@/stores/transcript`] |
 *
 * どれも **React の状態には載せない**。ターミナルの出力は毎秒100フレーム規模、状態は
 * ツールコールのたびに届くので、React の再レンダリングを通すと追いつかない。
 * ここが React の状態として持つのは、接続の様子のように更新頻度が低いものだけ。
 *
 * # 復元はいつも同じ手順
 *
 * 「REST の全体像を当てる → 線で届いた便を順に流す → 開いていた購読を出し直す」。この順序は
 * **初回接続・ブラウザのリロード・自動再接続のすべてで同じ**（設計§4/§11）。線は全体像と並行して
 * 開き、全体像を当てるまで届いた便は溜める（逆順にすると、遅れて届いた REST の結果が新しい差分を
 * 古い値で上書きする）。送り箱の答えは、線が開いたところで先に出す。
 * 真実は常にサーバ側にあり、ブラウザはその写しを持つだけなので、迷ったら取り直す。
 *
 * # 購読は接続ではなくストアが覚えている
 *
 * どのカードのターミナル・履歴を見ているかは**モジュールが持つ台帳**にある。接続が
 * 切れても台帳は消えないので、繋ぎ直したあとに同じ購読を出し直せる。台帳を持たずに
 * 「送ったら忘れる」ようにすると、再接続はできても画面が二度と更新されない。
 *
 * # 出し直す合図は2つある
 *
 * | 合図 | 何が起きた |
 * |---|---|
 * | 線が開いた（`onopen`） | 接続そのものが張り直された |
 * | **カードが止まりから動きへ移った**（[`noteLiveness`]） | **線は無事のまま、実体だけが入れ替わった** |
 *
 * 2つ目が要るのは、**起こし直しでカードIDが変わらない**ため。IDが同じだと接続も購読も
 * 健康に見えるが、サーバ側の運び手は古い擬似ターミナルと一緒に終わっている。
 * **線に何も起きないので `onopen` は来ない**——状態を見て自分で気づくしかない。
 */

import { create } from 'zustand'
import { report } from '@/lib/clientLogs'
import { targetKey } from '@/lib/annotationTarget'
import { assertNever } from '@/lib/never'
import { KIND_PTY_INPUT, decodeFrame, encodeFrame } from '@/lib/frame'
import { isEnded } from '@/lib/protocol'
import { noteCommand } from '@/lib/relayAsk'
import type {
  AnnotationTarget,
  CardId,
  ClientMessage,
  ErrorKind,
  FlowState,
  ModelId,
  PermissionMode,
  PromptAnswer,
  RelayKeyName,
  RewindAction,
  RewindTarget,
  ServerMessage,
  SessionMeta,
  TreeNode,
  SessionStatus,
} from '@/lib/protocol'
import { useAuthStore } from '@/stores/auth'
import {
  STALL_FIRST_MS,
  applyOutboxResult,
  flushOutbox,
  forgetPrompts,
  outboxCards,
  outboxHeard,
  settlePrompt,
} from '@/stores/promptOutbox'
import { applyRewindOutcome, settleRelayRewind } from '@/stores/rewind'
import { useSettingsStore } from '@/stores/settings'
import {
  applySessionSnapshot,
  getSession,
  markBranching,
  markReviving,
  patchSessionContextUsage,
  patchSessionEffort,
  patchSessionCost,
  patchSessionPrompt,
  patchSessionRelay,
  patchSessionStatus,
  removeSession,
  setCardError,
  upsertSession,
} from '@/stores/sessions'
import { loadProjects, removeProject, upsertProject, upsertProjects } from '@/stores/projects'
import { applyProjectGroups } from '@/stores/projectGroups'
import {
  markAllRead,
  pushBrowserNotice,
  pushReplyNotice,
  pushSelfhealNotice,
  pushServerNotice,
} from '@/stores/appNotices'
import { replaceMemos } from '@/stores/memos'
import { forgetOutgoingOf, loseReplies, refuseOutgoing, sentOutgoing } from '@/stores/outbox'
import { dropSentEchoesOf } from '@/stores/sentEcho'
import { appendNodes, beginTranscriptEpoch, foldEpoch, loadSubagentRoster, resetTranscript, suspendTranscript, updateFoldStatus } from '@/stores/transcript'

export type ConnectionStatus = 'connecting' | 'open' | 'closed'

/**
 * ターミナル1つ分の受け取り口。
 *
 * `kind` に届くのは [`KIND_PTY_OUTPUT`]（書き足す）か [`KIND_PTY_SNAPSHOT`]
 * （画面をリセットしてから書く）のどちらか。
 */
export type TerminalListener = (kind: number, payload: Uint8Array) => void

/** 再接続の待ち時間。倍々に伸ばして上限で頭打ちにする。 */
const RECONNECT_BASE_MS = 500
const RECONNECT_MAX_MS = 10_000

interface WsState {
  status: ConnectionStatus
  /** サーバから受け取ったフロー制御のしきい値（バイト） */
  flowHigh: number
  flowLow: number
  /** 構造化ビューの健康状態。縮退していてもターミナルは動く（設計§11） */
  parserState: 'ok' | 'degraded'
  parserDetail: string | null
  /**
   * インスタンスの間の連絡係の健康状態（セルフホスト化設計§12）。
   *
   * 縮退しても**このサーバの中で完結する更新は届き続ける**。止まるのは、別のサーバに
   * 繋がっている PC の分だけ。連絡係を持たない構成では一度も届かないので `ok` のまま。
   */
  busState: 'ok' | 'degraded'
  busDetail: string | null

  connect: () => Promise<void>
  disconnect: () => void
  /**
   * メモ（メモ設計§12-1）。**宛先は引数であって、別の口ではない。**
   *
   * 一覧を引くのと足すのだけが宛先を運ぶ。直す・片付ける・消すは `id` が1件を指すので、
   * **宛先を知らなくてよい**——面の中が宛先を1度も見ないのはこのためである。
   *
   * # 送れたかを返す
   *
   * **`void` にしてはいけない。** ここを `void` にしていたせいで、`MemoPane` は
   * 線が切れていても書きかけを消していた——**打った文が消え、サーバには1行も残らず、
   * 画面にも何も出ない**という、`send` の doc が名指しで禁じている形である。
   *
   * **型で塞ぐ。** 戻り値を返せば、呼ぶ側は確かめざるを得ない。テストで守るより強い
   * のは、**テストは書いた人が想定した壊し方しか捕まえない**のに対し、型は**呼び方
   * そのものを縛る**からである（`targetKey` の `assertNever` と同じ手）。
   */
  memoList: (target: AnnotationTarget) => boolean
  memoAdd: (target: AnnotationTarget, body: unknown) => boolean
  memoEdit: (id: string, body: unknown) => boolean
  memoCheck: (id: string, checked: boolean) => boolean
  memoRemove: (id: string) => boolean
  /**
   * 面を閉じたことを伝える（レビュー対応3）。**線には何も流さない。**
   *
   * 台帳から外すだけなので `ClientMessage` は増えない——**画面の口ではないので
   * `cli_surface.toml` にも載らない。**
   */
  memoClose: (target: AnnotationTarget) => void
  /**
   * セッションを起動する。
   *
   * `mode` を省略（`null`）すると CLI へ何も渡さない。利用者の `permissions.defaultMode`
   * を尊重するという意味なので、ここで既定のモードを補ってはいけない。
   */
  spawn: (
    cwd: string,
    mode?: PermissionMode | null,
    agentId?: string | null,
  ) => void
  /**
   * 走っているセッションの権限モードを切り替える（設計§6）。
   *
   * サーバが TUI へ Shift+Tab を送って目的のモードへ着くまで繰り返す。着けない場合は
   * `error` が返り、画面に理由が出る（巡回に入らないモードがあるため）。
   */
  setPermissionMode: (cardId: CardId, mode: PermissionMode) => void
  /**
   * 走っているセッションのモデルを切り替える（設計§5）。
   *
   * サーバが端末へ `/model <値>` を送る。会話が進んでいると CLI が確認を求めてくるので、
   * 着地まで数秒かかる。**送るのは別名**（`opus`）で、CLI が名乗り返すのはフルID
   * （`claude-opus-5`）なので一致しない。
   *
   * 楽観更新はここではしない。サーバが `model_requested` を立てて配信するので、
   * 手応えはそちらから届く。**ブラウザ側にも持つと2箇所が食い違う。**
   */
  setModel: (cardId: CardId, model: ModelId) => void
  /**
   * エフォート（モデルがどれだけ考えるか）の切替を頼む。**このセッションの間だけ**で、設定ファイルは
   * 書き換わらない。確定は `statusLine` が告げるので、**印はこの関数では立てない**
   * （切替中の見た目は部品が持つ）。
   */
  setEffort: (cardId: CardId, level: string) => void
  kill: (cardId: CardId) => void
  archive: (cardId: CardId) => boolean
  /**
   * 抜け殻のカードを、元の CLI セッションで起こし直す（復旧設計§4-1）。
   *
   * **運ぶのはカードIDだけ。** 作業ディレクトリも権限モードも呼び戻し先も記録が
   * 持っているので、ブラウザから渡すと**古い写しで起こし直す**経路ができる。
   *
   * `setModel` と違い**印を立てる**。あちらはサーバが `model_requested` を配って
   * くれるが、こちらは**席が空くまでカードが1バイトも変わらない**（§9-4）。
   */
  revive: (cardId: CardId) => void
  /**
   * 会話を枝分かれさせ、元の会話を隣の席へ呼び戻す（ブランチ設計§7-4）。
   *
   * **運ぶのはカードIDだけ。** 元の会話のIDはサーバが記録から引く。
   *
   * `revive` と同じく**印を立てる**——段取りには2回の待ちがあり、その間カードは
   * 1バイトも変わらないので、押した手応えが無いと二度押しされる。**元の会話のIDを
   * 一緒に控える**のは、失敗したときの断りへ「もう一度呼び戻す」を出すため
   * （§4-3。押した時点の写しからしか取れない）。
   */
  branch: (cardId: CardId, claudeSessionId: string | null) => void
  /**
   * カードに付いている CLI セッションへ、利用者の名前を付ける（名前付け設計§9-5）。
   *
   * **楽観更新しない。** 手元を先に書き換えず、サーバが配る `session_upsert` で
   * 変わるのを待つ——ブラウザ側にも持つと2箇所が食い違う（`setModel` と同じ流儀）。
   *
   * `nickname` が `null` なら消す。
   */
  setNickname: (cardId: CardId, nickname: string | null) => void
  /**
   * いま待っている質問・権限確認・プラン承認に答える（構造化ビューの操作の強化 設計§2-3）。
   *
   * 台は答えを送り箱（`stores/promptOutbox.ts`）へ入れた時点で1行にたたみ、断りが返れば
   * カードへ戻す。**送れたら真**（線が切れているときは偽）。
   */
  answerPrompt: (cardId: CardId, requestId: string, answer: PromptAnswer, op?: string) => boolean
  /**
   * 答えの返事が来ないまま線が黙ったときに、線を捨てて張り直す。つなぎかけの線と、開いて間もない
   * 線は捨てない。**張り直したら真**
   */
  reconnectStalled: () => boolean
  resync: () => void
  /**
   * 画面の中継の台から押したキーを送る。**押した中継（`requestedAt`）がまだ出ているときだけ**
   * サーバが端末へ届ける（消えた後のキーが次の画面へ入らない）。**送れたら真**
   */
  relayKey: (cardId: CardId, key: RelayKeyName, requestedAt: number) => boolean
  /**
   * ある発言の時点へ巻き戻す／その点で要約する（操作の強化 設計§4-4）。
   *
   * **楽観更新しない。** 結果は `rewind_outcome` の便で届く（成功も失敗も）。**送れたら真**
   * （線が切れているときは偽）。「巻き戻しています…」の印は呼ぶ側が `markRewindRunning` で立てる。
   */
  rewind: (cardId: CardId, target: RewindTarget, action: RewindAction, op: string) => boolean
  /**
   * 過去の CLI セッションを指定して、新しいカードで起こす（名前付け設計§9-4）。
   *
   * **カードIDを運ばない**（カードはまだ無い）。作業ディレクトリも運ばない——
   * サーバの記録が持っている。
   */
  recall: (
    claudeSessionId: string,
    mode?: PermissionMode | null,
    agentId?: string | null,
  ) => void
  resize: (cardId: CardId, cols: number, rows: number) => void
  setFlow: (cardId: CardId, state: FlowState) => void
  sendPtyInput: (cardId: CardId, data: Uint8Array) => void
  /** Composer からの指示送信。改行の扱いはサーバ側で決まる（設計§6） */
  /** 指示を送る。**送れたら真**（入力欄が書きかけを消してよいかの判断に使う） */
  /**
   * 指示を1つ送る。`attachments` は**置き終わった添付の絶対パス**（画像添付 設計§6）。
   *
   * 運ぶのはパスだけで、画像そのものは先に REST で置いてある。
   */
  sendInput: (
    cardId: CardId,
    text: string,
    attachments?: string[],
    attachmentsAt?: (number | null)[],
    op?: string,
  ) => boolean
  /** 番号の送信をやめてもらう。返事は無い */
  cancelInput: (cardId: CardId, op: string) => boolean
  /** ターミナルの購読を始める。戻り値を呼ぶと購読を止める */
  subscribeTerminal: (
    cardId: CardId,
    cols: number,
    rows: number,
    listener: TerminalListener,
  ) => () => void
  /** この大きさで購読し直す（サーバが大きさを変えて全画面を送り直す）。台帳に無ければ何もしない */
  resubscribeTerminal: (cardId: CardId, cols: number, rows: number) => void
  /** 履歴の購読を始める。戻り値を呼ぶと購読を止める */
  subscribeTranscript: (cardId: CardId) => () => void
}

/**
 * 接続そのものはモジュールに1つだけ持つ。
 *
 * React の状態に入れないのは、再レンダリングのたびに繋ぎ直す事故を避けるため。
 */
let socket: WebSocket | null = null
let openedAt = 0
let held: (string | ArrayBuffer)[] | null = null
let holdAll = true
const ORDERED = new Set([
  'session_upsert',
  'session_removed',
  'status',
  'context_usage',
  'effort',
  'prompt',
  'screen_relay',
  'prompt_result',
  'rate_limits',
  'session_cost',
  'agent_presence',
])
let snapshotRun: AbortController | null = null

/**
 * 開いているターミナルの台帳。カードID → 受け取り口と端末の大きさ。
 *
 * 受け取り口は複数。同じカードの端末が、表の画面と裏に残した画面の両方に在りうる。
 */
interface TerminalEntry {
  listeners: Set<TerminalListener>
  cols: number
  rows: number
}
const terminals = new Map<CardId, TerminalEntry>()

/** 台帳にあるターミナルの大きさ（このタブが最後にサーバへ名乗ったもの）。 */
export function terminalSize(cardId: CardId): { cols: number; rows: number } | null {
  const entry = terminals.get(cardId)
  return entry ? { cols: entry.cols, rows: entry.rows } : null
}

/** 開いている履歴の台帳。 */
const transcripts = new Set<CardId>()
/** カードごとの、履歴を開いている画面の数。0になるまで購読をやめない */
const transcriptHolders = new Map<CardId, number>()
interface TranscriptFeed {
  epoch?: number
  legacy: boolean
  session?: string | null
  resetAhead?: boolean
  switching?: boolean
  activity: number
  status?: SessionStatus
  active: number
  /** 分けて届いている写しの、まだ取り込んでいないぶん */
  partial?: TreeNode[]
}
const feeds = new Map<CardId, TranscriptFeed>()

function awaitTranscript(cardId: CardId) {
  const old = feeds.get(cardId)
  if (old?.epoch !== undefined) suspendTranscript(cardId)
  const meta = getSession(cardId)
  feeds.set(cardId, {
    legacy: false, session: meta?.claude_session_id, activity: meta?.last_activity_at ?? 0,
    status: meta?.status, active: meta?.subagent_active ?? 0,
  })
}

function noteTranscriptStatus(meta: Pick<SessionMeta, 'card_id' | 'status' | 'subagent_active' | 'last_activity_at'> & Partial<Pick<SessionMeta, 'claude_session_id'>>) {
  const id = meta.card_id
  const feed = feeds.get(id)
  if (!feed) return
  const session = meta.claude_session_id
  if (session && feed.session && session !== feed.session) {
    // 会話が替わった（`/clear` など）。前の会話へ送った控えは残さない
    dropSentEchoesOf(id)
    if (feed.resetAhead) {
      feed.resetAhead = false
      const r = foldEpoch(id)
      if (r && r.epoch === feed.epoch && meta.last_activity_at > r.watermark) {
        r.watermark = meta.last_activity_at
        r.uncertain = false
      }
    } else {
      feed.switching = true
      feed.epoch = undefined
      suspendTranscript(id)
    }
  }
  if (session) feed.session = session
  feed.activity = meta.last_activity_at
  feed.status = meta.status
  feed.active = meta.subagent_active
  if (feed.epoch !== undefined) updateFoldStatus(id, feed.status, feed.active)
}


/**
 * 開いているメモの台帳（レビュー対応3）。**鍵は宛先の綴り、値は宛先そのもの。**
 *
 * `terminals` / `transcripts` と同じ持ち方をする。**繋ぎ直したときに引き直さないと、
 * 面を開いたままサーバが再起動した場合に古い一覧が残る**——切れている最中に開くと
 * 「まだ何も書かれていません。」という**嘘の空状態が永続する**。
 *
 * 宛先そのものを持つのは、出し直すときに `memo_list` へ渡す必要があるからである
 * （鍵からは復元できない）。
 */
const memoTargets = new Map<string, AnnotationTarget>()

/**
 * カードごとの「前に見たとき生きていたか」。購読を出し直す合図を作るためだけに持つ。
 *
 * 起こし直しでは**カードIDが変わらない**ので、ブラウザもサーバも「同じカードだから
 * 購読も生きている」と扱ってしまう。実際にはサーバ側の運び手は古い擬似ターミナルが
 * 閉じた時点で終わっており、新しい実体のバイトを汲む者が居ない。**線は健康なままなので
 * `onopen` も起きず、購読は二度と出し直されない。**
 *
 * 状態を見て自分で気づくしかないのはこのためで、ここが唯一の合図になる。
 */
const alive = new Map<CardId, boolean>()

/**
 * 端末の購読を断られたカードが、もともと実体を持たない（眠っている・終わっている）か。
 *
 * 手元の記録に居て、実体が無いと分かっているときだけ真。**記録に居ないカードや、生きている
 * はずのカードは偽**——そちらの断りは本当に知らせる価値がある。
 */
function 端末を開けないのは当然(cardId: CardId, kind: ErrorKind | undefined): boolean {
  if (kind !== 'sub_pty') {
    return false
  }
  const meta = getSession(cardId)
  return meta !== undefined && (!meta.agent_connected || isEnded(meta.status))
}

/**
 * 購読を**断られた**カードと、残りの再試行回数。
 *
 * # なぜ要るのか
 *
 * [`noteLiveness`] の合図は正しく発火している。**発火したあとに断られて、そこで
 * 消えていた。** 起こし直しの段取りはサーバ側でこう進む——印を立てる（画面へは
 * `starting` が届く）→ **席が空くまで待つ** → 古い実体を畳む → 新しい実体を入れる。
 * 畳んでから入れるまでの窓に `sub_pty` が着くと、カードの実体が居ないので
 * `not_found` で断られる。畳む前に着いた場合も、古い擬似ターミナルはもう閉じているので
 * 端末は開けない。
 *
 * **窓はミリ秒ではない。** 手前に席待ちがあるので、他のカードが起き上がりきるまで
 * 開いたままになる。
 *
 * 断られた側の腕はカードに印を出すだけだったので、**出し直しは1回で使い切られていた**。
 * ここに積んでおいて、次に状態が動いたときにもう一度出す。
 */
const 断られた = new Map<CardId, number>()

/**
 * 断られたカードを出し直す上限（1つの接続につき）。
 *
 * **上限が無いと永久に往復する。** 別の PC のカードは、セルフホストの画面では
 * 生バイトの購読口そのものが無いので（セルフホスト化設計§7）**原理的に開けない**。
 * 上限が無ければ、状態が動くたびに断られては送り直すことになる。
 */
const 出し直しの上限 = 3

/** 自分から切ったのか、落ちたのか。落ちたときだけ繋ぎ直す。 */
let closedByUs = false
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retryAttempt = 0

function socketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/ws`
}

/**
 * 1通送る。**送れたかを返す。**
 *
 * 繋がっていなければ黙って捨てるのは従来どおりだが、**捨てたことを呼び手が知れる**
 * ようにした。入力欄の書きかけは「送信に成功したら消し、失敗したら残す」という約束を
 * 持っており（十字ボタン設計§11）、送れたかどうかが分からないと**送れていない文を
 * 消してしまう**——いちばん困る形になる。
 */
function send(message: ClientMessage): boolean {
  if (socket?.readyState !== WebSocket.OPEN) {
    return false
  }
  socket.send(JSON.stringify(message))
  return true
}

type SetState = (partial: Partial<WsState>) => void

const SNAPSHOT_TIMEOUT_MS = 20_000

async function fetchSessions(signal: AbortSignal): Promise<SessionMeta[] | null> {
  try {
    const response = await fetch('/api/sessions', { signal })
    if (response.status === 401) {
      // **401 は障害ではない。** 入館証が切れただけなので、赤いバナーを出さずに
      // ログイン画面へ戻す（バナーを出しても利用者にできることが無い）
      useAuthStore.getState().markSignedOut()
      return null
    }
    if (!response.ok) {
      return null
    }
    return (await response.json()) as SessionMeta[]
  } catch {
    // 接続できないこと自体は WebSocket 側の onerror で画面に出る
    return null
  }
}

function applySnapshot(list: SessionMeta[]): boolean {
  try {
    applySessionSnapshot(list)
    for (const cardId of outboxCards()) {
      settlePrompt(cardId, list.find((meta) => meta.card_id === cardId)?.pending_prompt?.request_id ?? null)
    }
    // **ここで `alive` を種付けしても意味が無い**（設計§7 の案 A を実装して分かった）。
    // この直後に `onopen` が [`resubscribe`] を呼び、そこで `alive` は消される。
    // 種付けを効かせるには消す側か消す時期を変えることになり、それは
    // 「繋ぎ直した直後は出し直さない」という別の約束と正面からぶつかる。
    // **断られたぶんを覚えておく道**（[`断られた`]）が本体なので、ここは触らない。
    // 枠も同じ契機で取り直す。**カードと枠が揃って初めて一覧の箱が作れる**（設計§13）
    void loadProjects()
    return true
  } catch {
    return false
  }
}

/**
 * `GET /api/sessions` で現在の一覧を取り込む（設計§4 の初期スナップショット）。
 *
 * サーバが居ない状態でも画面は出したいので、失敗しても接続処理は続ける。
 */
async function loadSnapshot(set: SetState, whole = true): Promise<'taken' | 'failed' | 'stale'> {
  const line = socket
  snapshotRun?.abort()
  const run = new AbortController()
  snapshotRun = run
  if (held === null) {
    held = []
    holdAll = whole
  } else if (whole) holdAll = true
  const timeout = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
  timeout.addEventListener('abort', () => run.abort(timeout.reason))
  const list = await fetchSessions(run.signal)
  if (snapshotRun !== run || socket !== line) return 'stale'
  snapshotRun = null
  const taken = list !== null && applySnapshot(list)
  const waiting = held ?? []
  held = null
  for (const data of waiting) deliver(data, set)
  return taken ? 'taken' : 'failed'
}

function deliver(data: string | ArrayBuffer, set: SetState) {
  if (typeof data === 'string') {
    handleJson(data, set)
    return
  }
  handleBinary(data)
}

function waits(data: string | ArrayBuffer): boolean {
  if (isAcceptedResult(data)) return false
  if (holdAll) return true
  return typeof data === 'string' && ORDERED.has(/^\{"t":"([a-z_]+)"/.exec(data)?.[1] ?? '')
}

function isAcceptedResult(data: string | ArrayBuffer): boolean {
  if (typeof data !== 'string' || !data.startsWith('{"t":"prompt_result"')) return false
  try {
    return (JSON.parse(data) as { ok?: unknown }).ok === true
  } catch {
    return false
  }
}

/**
 * 台帳にある購読を出し直す。
 *
 * ターミナルは `sub_pty` の応答としてスクロールバックのスナップショットが届き、履歴は
 * `transcript_reset` に続けて手元ぶんが届く。どちらも**サーバが持っている内容で
 * 作り直す**ので、切れている間に進んだぶんも含めて画面が現在に追いつく。
 */
function resubscribe() {
  // **ここで全部出し直すので、それ以前の生死は用済み。** 残すと、切れている間に
  // 起こし直されたカードで「出し直したばかりなのにもう一度出す」が起きて画面が明滅する
  alive.clear()
  // **断られた記録も接続とともに捨てる。** 断りは「あの接続のあのときの返事」であって、
  // 新しい線では成り立たない。持ち越すと、既に開けているカードを出し直すことになる
  断られた.clear()
  for (const [cardId, entry] of terminals) {
    send({ t: 'sub_pty', card_id: cardId, cols: entry.cols, rows: entry.rows })
  }
  for (const cardId of transcripts) {
    awaitTranscript(cardId)
    send({ t: 'sub_transcript', card_id: cardId })
  }
  // **メモも作り直す。** ここに居ないと、繋ぎ直しても古い一覧が残る
  for (const target of memoTargets.values()) {
    send({ t: 'memo_list', target })
  }
}

/**
 * 1枚ぶんだけ購読を出し直す。開いていない口には何も送らない。
 *
 * [`resubscribe`] と同じことを1枚に絞ってやる。**どちらもサーバが持っている内容で
 * 作り直す**ので、`sub_pty` にはスクロールバックのスナップショットが、`sub_transcript`
 * には作り直しの指示に続けて手元ぶんが返る。
 */
function resubscribeCard(cardId: CardId) {
  const entry = terminals.get(cardId)
  if (entry) {
    send({ t: 'sub_pty', card_id: cardId, cols: entry.cols, rows: entry.rows })
  }
  if (transcripts.has(cardId)) {
    awaitTranscript(cardId)
    send({ t: 'sub_transcript', card_id: cardId })
  }
}

/**
 * カードの生死を見て、**止まっていたものが動き出したら購読を出し直す**。
 *
 * # なぜ「変わった瞬間」だけなのか
 *
 * `sub_pty` の応答はスクロールバックのスナップショットで、受け取った端末は画面を
 * 作り直す。**動いている間ずっと出し直すと、状態が届くたびに画面が明滅する。**
 * 出し直すのは実体が入れ替わったときだけでよい。
 *
 * # なぜ最初の1回では出し直さないのか
 *
 * 初めて見るカードは、まだ生きていたかどうかを知らない。ここで出し直すと、
 * **購読した直後にもう一度出す**ことになる（購読自体が `sub_pty` を送っている）。
 * したがって前の値を持っていないときは覚えるだけにする。
 */
function noteLiveness(cardId: CardId, status: SessionStatus) {
  const now = status.kind !== 'ended'
  const before = alive.get(cardId)
  alive.set(cardId, now)
  if (before === false && now) {
    resubscribeCard(cardId)
    return
  }
  // **断られたぶんは、生死が変わらなくても出し直す。**
  //
  // 上の判定に相乗りさせると効かない——起こし直しの最中に届くのは
  // `starting`（生）→ `running`（生）で、**生死そのものは動かない**。断られたのは
  // 席待ちや畳み替えの最中だったからで、そこを抜けたことは次の状態が教えてくれる。
  const 残り = 断られた.get(cardId)
  if (残り !== undefined && 残り > 0 && now) {
    // **使い切っても記録は消さない。** 消すと次の断りが上限を満タンに戻してしまい、
    // 「1つの接続につき3回」が「断られるたびに3回」になる
    断られた.set(cardId, 残り - 1)
    resubscribeCard(cardId)
  }
}

/**
 * 購読を断られたことを控える。**次に状態が動いたとき、もう一度出すため。**
 *
 * 積むのは**まだ端末を見たがっているカードだけ**である。閉じたあとに遅れて届いた
 * 断りで積むと、誰も見ていない面の購読を出し直すことになる。
 *
 * 種別を2つ見るのは、断られ方が2通りあるため——カードの実体が居ない間は
 * `not_found`、居るが古い擬似ターミナルが閉じている間は `sub_pty` が返る。
 * **どちらも「いまはまだ開けない」であって、「二度と開けない」ではない。**
 */
function noteRefusal(cardId: CardId, kind: ErrorKind | undefined) {
  if (kind !== 'not_found' && kind !== 'sub_pty') {
    return
  }
  if (!terminals.has(cardId)) {
    return
  }
  // 既に控えているなら数を戻さない。**戻すと上限が上限でなくなる**
  if (!断られた.has(cardId)) {
    断られた.set(cardId, 出し直しの上限)
  }
}

/** 落ちた接続を、待ち時間を伸ばしながら繋ぎ直す。 */
function scheduleReconnect(set: SetState) {
  if (closedByUs || retryTimer !== undefined) {
    return
  }
  const wait = Math.min(RECONNECT_BASE_MS * 2 ** retryAttempt, RECONNECT_MAX_MS)
  retryAttempt += 1
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void openSocket(set)
  }, wait)
}

async function openSocket(set: SetState) {
  if (socket && socket.readyState !== WebSocket.CLOSED) {
    return
  }
  set({ status: 'connecting' })

  const next = new WebSocket(socketUrl())
  // PTY のバイトをコピーせず扱うために ArrayBuffer で受け取る
  next.binaryType = 'arraybuffer'
  socket = next
  // 全体像と線は並行して開き、全体像を当てるまで届いた便は順番のまま溜める。当てる前に
  // 流すと、遅れて届いたスナップショットが差分より後に適用され、状態が巻き戻って見える
  held = null
  let missed = false

  next.onopen = () => {
    if (socket !== next) return
    retryAttempt = 0
    openedAt = Date.now()
    set({ status: 'open' })
    // 開き直したときに台帳の購読を出し直す。初回は台帳が空なので何も起きない
    resubscribe()
    flushOutbox()
    // **繋がった相手の版を聞き直す**（CICD設計§11）。版を切り替えるとサーバごと
    // 入れ替わるので、繋ぎ直した瞬間が「画面のほうが古い」と気づける唯一の機会になる
    void useAuthStore.getState().load()
    // **PC の在席も取り直す。** 切れている間に PC が繋がった・切れた知らせ
    // （`agent_presence`）は届かないので、開いた時点の写しを取らないと、復旧ボタンが
    // 古い在否のまま残る。先に取るスナップショット（`loadSnapshot`）には PC の一覧が無い
    void useSettingsStore.getState().load()
    // **全体像が取れていなければ、線が開いたところで取り直す。** 1回目が失敗したまま
    // （5xx・途中で切れた）線だけ開くと、一覧は空のまま次の繋ぎ直しまで届かず、URL を
    // 直接開いたセッションの画面が「探しています」のまま動かない
    if (missed) {
      missed = false
      void loadSnapshot(set)
    }
  }

  next.onclose = (event) => {
    if (socket !== next) return
    for (const card of transcripts) awaitTranscript(card)
    loseReplies()
    // 台帳は消さない。消すと繋ぎ直せても画面が二度と更新されない
    set({ status: 'closed' })
    // **切れたことをログへ残す**（設計§12-1）。画面には出さない——切断は繋ぎ直しで
    // 解消するのが普通なので、そのたびにバナーを出す意味は無い。だが「あのとき
    // 切れていた」を後から言えないと、原因追跡がそこで止まる
    report('ws_close', event.wasClean ? 'INFO' : 'WARN', 'WebSocket が切れました', {
      stack: `code=${event.code} reason=${event.reason} wasClean=${event.wasClean}`,
    })
    scheduleReconnect(set)
  }

  next.onerror = () => {
    // **ブラウザ自身の気づき**（トーストとベル設計§6-3）。サーバへ届いていないので
    // 記録に残しようがなく、リロードで消える
    pushBrowserNotice('サーバへ接続できません。起動しているか確認してください')
    // `onerror` の `Event` は理由を持たない（仕様でそう決まっている）。
    // **分からなかったことを、分かる形で残す**
    report('ws_error', 'ERROR', 'WebSocket でエラーが起きました（理由は通知されません）')
  }

  next.onmessage = (event) => {
    if (socket !== next || next.readyState !== WebSocket.OPEN) return
    outboxHeard()
    const data = event.data as string | ArrayBuffer
    if (held && waits(data)) {
      held.push(data)
      return
    }
    deliver(data, set)
  }

  if ((await loadSnapshot(set)) === 'failed') {
    if (next.readyState === WebSocket.OPEN) void loadSnapshot(set)
    else missed = true
  }
}

export const useWsStore = create<WsState>((set) => ({
  status: 'closed',
  // サーバの hello が届くまでの暫定値（設計§12 の既定値と同じ）
  flowHigh: 256 * 1024,
  flowLow: 32 * 1024,
  parserState: 'ok',
  parserDetail: null,
  busState: 'ok',
  busDetail: null,

  connect: async () => {
    closedByUs = false
    await openSocket(set)
  },

  reconnectStalled: () => {
    const old = socket
    if (!old || closedByUs || old.readyState !== WebSocket.OPEN || Date.now() - openedAt < STALL_FIRST_MS) return false
    socket = null
    for (const card of transcripts) awaitTranscript(card)
    set({ status: 'closed' })
    old.close()
    report('ws_close', 'WARN', '答えの返事が届かないので WebSocket を張り直します')
    void openSocket(set)
    return true
  },

  resync: () => {
    if (socket?.readyState !== WebSocket.OPEN || snapshotRun) return
    void loadSnapshot(set, false)
  },

  disconnect: () => {
    closedByUs = true
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryAttempt = 0
    socket?.close()
    socket = null
    snapshotRun?.abort()
    snapshotRun = null
    held = null
    terminals.clear()
    for (const card of transcripts) resetTranscript(card)
    transcripts.clear()
    transcriptHolders.clear()
    feeds.clear()
    alive.clear()
    断られた.clear()
    set({ status: 'closed' })
  },

  spawn: (cwd, mode = null, agentId = null) =>
    // 宛先は**選ばれているときだけ**載せる。載せない形（1台構成・ローカル）と
    // 同じ JSON になるよう、null のときはキーごと省く（`protocol.test.ts` が
    // その形を固定している）
    send(
      agentId === null
        ? { t: 'spawn', cwd, permission_mode: mode }
        : { t: 'spawn', cwd, permission_mode: mode, agent_id: agentId },
    ),
  setPermissionMode: (cardId, mode) =>
    send({ t: 'set_permission_mode', card_id: cardId, mode }),

  setModel: (cardId, model) => send({ t: 'set_model', card_id: cardId, model }),
  setEffort: (cardId, level) => send({ t: 'set_effort', card_id: cardId, level }),
  kill: (cardId) => send({ t: 'kill', card_id: cardId }),
  archive: (cardId) => send({ t: 'archive', card_id: cardId }),

  memoList: (target) => {
    // **開いていることを覚える。** 繋ぎ直したときに出し直すため（レビュー対応3）
    memoTargets.set(targetKey(target), target)
    return send({ t: 'memo_list', target })
  },
  memoClose: (target) => {
    // **閉じたら台帳から外す。** 残すと、開いていない宛先まで繋ぎ直しのたびに引く
    memoTargets.delete(targetKey(target))
  },
  memoAdd: (target, body) => send({ t: 'memo_add', target, body }),
  memoEdit: (id, body) => send({ t: 'memo_edit', id, body }),
  memoCheck: (id, checked) => send({ t: 'memo_check', id, checked }),
  memoRemove: (id) => send({ t: 'memo_remove', id }),

  revive: (cardId) => {
    if (!send({ t: 'revive_session', card_id: cardId })) {
      // 繋がっていないのに印を立てると、届いていない頼みを待ち続けることになる
      return
    }
    markReviving(cardId)
  },

  branch: (cardId, claudeSessionId) => {
    if (!send({ t: 'branch_session', card_id: cardId })) {
      // `revive` と同じ。届いていない頼みを待ち続けさせない
      return
    }
    markBranching(cardId, claudeSessionId)
  },

  setNickname: (cardId, nickname) => {
    send({ t: 'set_nickname', card_id: cardId, nickname })
  },

  relayKey: (cardId, key, requestedAt) =>
    send({ t: 'relay_key', card_id: cardId, key, requested_at: requestedAt }),
  answerPrompt: (cardId, requestId, answer, op) =>
    send({
      t: 'answer_prompt',
      card_id: cardId,
      request_id: requestId,
      answer,
      ...(op === undefined ? {} : { op }),
    }),

  rewind: (cardId, target, action, op) =>
    send({ t: 'rewind', card_id: cardId, target, action, op }),

  recall: (claudeSessionId, mode = null, agentId = null) =>
    // 宛先は**選ばれているときだけ**載せる（`spawn` と同じ形）。null のときは
    // キーごと省く——`protocol.test.ts` がその形を固定している
    send(
      agentId === null || agentId === undefined
        ? {
            t: 'recall_session',
            claude_session_id: claudeSessionId,
            permission_mode: mode ?? null,
          }
        : {
            t: 'recall_session',
            claude_session_id: claudeSessionId,
            permission_mode: mode ?? null,
            agent_id: agentId,
          },
    ),

  resize: (cardId, cols, rows) => {
    // 台帳の大きさも更新する。繋ぎ直したときに古い大きさで購読し直さないため
    const entry = terminals.get(cardId)
    if (entry) {
      entry.cols = cols
      entry.rows = rows
    }
    send({ t: 'resize', card_id: cardId, cols, rows })
  },

  setFlow: (cardId, state) => send({ t: 'pty_flow', card_id: cardId, state }),
  sendInput: (cardId, text, attachments, attachmentsAt, op) => {
    const placed = attachmentsAt?.some((at) => at !== null) ?? false
    const sent = send({
      t: 'send_input',
      card_id: cardId,
      text,
      attachments,
      ...(placed ? { attachments_at: attachmentsAt } : {}),
      op,
    })
    if (sent) noteCommand(cardId, text)
    return sent
  },

  cancelInput: (cardId, op) => send({ t: 'cancel_input', card_id: cardId, op }),

  sendPtyInput: (cardId, data) => {
    if (socket?.readyState !== WebSocket.OPEN) {
      return
    }
    socket.send(encodeFrame(KIND_PTY_INPUT, cardId, data))
  },

  subscribeTerminal: (cardId, cols, rows, listener) => {
    const listeners = terminals.get(cardId)?.listeners ?? new Set<TerminalListener>()
    listeners.add(listener)
    terminals.set(cardId, { listeners, cols, rows })
    // 2つ目でも送る。サーバが全画面から送り直すので、どの端末も同じ画面になる
    send({ t: 'sub_pty', card_id: cardId, cols, rows })
    return () => {
      const held = terminals.get(cardId)
      held?.listeners.delete(listener)
      if (held !== undefined && held.listeners.size > 0) return
      terminals.delete(cardId)
      send({ t: 'unsub_pty', card_id: cardId })
    }
  },

  resubscribeTerminal: (cardId, cols, rows) => {
    const entry = terminals.get(cardId)
    if (!entry) return
    entry.cols = cols
    entry.rows = rows
    send({ t: 'sub_pty', card_id: cardId, cols, rows })
  },

  // 履歴はターミナルと違い、受け取り口を渡さない。届いたノードは transcript ストアが
  // 直接受け取る（画面はそちらを購読する）
  subscribeTranscript: (cardId) => {
    const holders = transcripts.has(cardId) ? (transcriptHolders.get(cardId) ?? 0) : 0
    transcriptHolders.set(cardId, holders + 1)
    if (holders === 0) {
      transcripts.add(cardId)
      awaitTranscript(cardId)
      send({ t: 'sub_transcript', card_id: cardId })
    }
    return () => {
      const left = (transcriptHolders.get(cardId) ?? 1) - 1
      if (left > 0) {
        transcriptHolders.set(cardId, left)
        return
      }
      transcriptHolders.delete(cardId)
      transcripts.delete(cardId)
      if (feeds.get(cardId)?.epoch !== undefined) resetTranscript(cardId)
      feeds.delete(cardId)
      send({ t: 'unsub_transcript', card_id: cardId })
    }
  },


}))

function handleJson(raw: string, set: SetState) {
  let message: ServerMessage
  try {
    message = JSON.parse(raw) as ServerMessage
  } catch {
    // **この接続への返事**（設計§4-2 の6箇所のうち、ブラウザ側で気づくぶん）
    pushReplyNotice(`サーバから解釈できない応答が届きました: ${raw}`)
    return
  }

  switch (message.t) {
    case 'hello':
      set({ flowHigh: message.flow_high, flowLow: message.flow_low })
      break
    case 'session_upsert':
      upsertSession(message.session)
      settlePrompt(message.session.card_id, message.session.pending_prompt?.request_id ?? null)
      noteTranscriptStatus(message.session)
      // 起こし直しは線に触らないので、**状態を見て自分で気づくしかない**
      noteLiveness(message.session.card_id, message.session.status)
      // 別名の実測はサーバが覚えるので、**切り替えた直後は画面の手元が古い**。
      // 知らないモデルを見たら設定を取り直す（設計§12）
      useSettingsStore.getState().noteModelSeen(message.session.model)
      break
    case 'session_removed':
      removeSession(message.card_id)
      forgetPrompts(message.card_id)
      forgetOutgoingOf(message.card_id)
      feeds.delete(message.card_id)
      transcripts.delete(message.card_id)
      resetTranscript(message.card_id)
      // 台帳に残すと、同じIDが二度と来ないのに死んだ値を持ち続ける
      alive.delete(message.card_id)
      // **断りの記録も同じ。** 生死の台帳だけ消して断りを残すと、仮にそのIDが
      // もう一度現れたとき、**生死は「初めて見る」なのに断りだけ古い**という
      // 食い違った状態から始まる
      断られた.delete(message.card_id)
      break
    case 'status':
      // 状態だけの差分。フックはツールコールのたびに飛んでくるので、
      // カード全体を送り直すのはそれ以外が変わったときに限られる（設計§4）
      patchSessionStatus(message)
      noteTranscriptStatus(message)
      noteLiveness(message.card_id, message.status)
      break
    case 'context_usage':
      // **一部だけを当てる近道**（コンテキスト残量設計§2）。整数パーセントが
      // 動いたときだけ飛ぶので、`session_upsert` を待つと会話中は古い値で止まる
      patchSessionContextUsage(message.card_id, message.usage)
      break
    case 'effort':
      // **一部だけを当てる近道**。`statusLine` が3秒ごとに告げ、変わったときだけ飛ぶ
      patchSessionEffort(message.card_id, message.effort)
      break
    case 'prompt':
      // **出る向きも消える向きも運ぶ**（設計§2-2）。`null` を落とすと、答え済みの台が居座る
      patchSessionPrompt(message.card_id, message.prompt)
      settlePrompt(message.card_id, message.prompt?.request_id ?? null)
      break
    case 'screen_relay':
      // **`prompt` と同じ。** 消える向き（`relay: null`）も運ぶ
      patchSessionRelay(message.card_id, message.relay)
      if (message.relay === null) settleRelayRewind(message.card_id)
      break
    case 'prompt_result':
      applyOutboxResult(message.op, message.ok, message.message)
      break
    case 'input_sent':
      sentOutgoing(message.op)
      break
    case 'rewind_outcome':
      // 結果は成功も失敗も同じ口で受ける。入力欄への戻しと知らせは `stores/rewind.ts` が持つ
      applyRewindOutcome(message.card_id, message.outcome, message.op)
      break
    case 'rate_limits':
      // **宛先はカードではなくアカウント内の全ブラウザ**（status設計「便」）。
      // どの PC のものかはサーバが決めた帰属をそのまま使う——`null` はこの機械で、
      // 設定画面の区画へ、`agent_id` が在れば PC の一覧のその行へ入る
      useSettingsStore.getState().applyRateLimits(message.agent_id, message.limits)
      break
    // **宛先はカードである**（上の `rate_limits` と対。status 設計「便」）。
    // あちらはアカウント内の全ブラウザ、こちらは1枚のカードに属する値なので、
    // **同じ payload から届くのに出す場所が違う**。
    //
    // **`assertNever` はこの腕を守らない。** 腕が在るだけで型検査は通るので、
    // 中身を消しても `tsc` は黙る（フェーズ2 で1度使い切った）。**守っているのは
    // `ws.test.ts` の「便が届いたらストアの中身が変わる」検査だけ**である。
    case 'session_cost':
      patchSessionCost(message.card_id, message.cost)
      break
    case 'agent_presence':
      // **宛先はアカウント内の全ブラウザ**（`rate_limits` と同じ）。PC の一覧は
      // 入場時に1回取るだけだったので、PC を落として起こし直しても「繋がっていません」の
      // まま残っていた。ここが唯一の更新点になる
      useSettingsStore.getState().applyAgentPresence(message.agent_id, message.connected)
      break
    case 'transcript_append': {
      const feed = feeds.get(message.card_id)
      if (feed?.epoch === undefined || !message.nodes.length) break
      // 分けて届く写しは、揃ってから1度に取り込む。途中の姿で取り込むと、親や後の行が
      // 欠けたまま「取り下げた発言」などの判断が走る
      if (message.more) {
        const partial = (feed.partial ??= [])
        for (const item of message.nodes) partial.push(item)
        break
      }
      const nodes = feed.partial ? feed.partial.concat(message.nodes) : message.nodes
      feed.partial = undefined
      const source = message.snapshot ? 'snapshot' : feed.legacy ? 'legacy-first' : 'stream'
      feed.legacy = false
      appendNodes(message.card_id, nodes, { source, epoch: feed.epoch })
      break
    }
    case 'transcript_reset': {
      const feed = feeds.get(message.card_id)
      if (!feed) break
      feed.partial = undefined
      feed.resetAhead = feed.epoch !== undefined
      feed.epoch = beginTranscriptEpoch(message.card_id, message.history_through_ms,
        feed.resetAhead || feed.switching, feed.activity)
      feed.switching = false
      feed.legacy = message.history_through_ms === undefined
      if (feed.status) updateFoldStatus(message.card_id, feed.status, feed.active)
      void loadSubagentRoster(message.card_id)
      break
    }
    case 'parser_status':
      set({ parserState: message.state, parserDetail: message.detail })
      break
    case 'bus_status':
      set({ busState: message.state, busDetail: message.detail })
      break
    case 'selfheal':
      // **押し出さずに積む**（設計§6-2）。かつては単一スロットで、新しい段階が
      // 届くと前のものが黙って消えていた
      pushSelfhealNotice(message.phase, message.detail)
      break
    case 'project_upsert':
      // 枠は**書けてから配られる**（設計§11）。押した瞬間に手元へ足さないので、
      // ここが唯一の反映点になる
      upsertProject(message.project)
      break
    case 'project_removed':
      removeProject(message.project_id)
      break
    case 'project_groups':
      // 同じ同期の中で続けて入れるので、画面は両方そろった姿だけを描く
      applyProjectGroups(message.groups)
      upsertProjects(message.projects ?? [])
      break
    case 'notice_created':
      // **記録に載ったもの。** 未読の数はサーバが数えたぶんを使う（設計§6-1）
      pushServerNotice(message.notice, message.unread_count)
      break
    case 'notice_read':
      // 別のタブや端末で既読にされた。**バッジを揃える**
      markAllRead(message.read_at)
      break
    case 'memos':
      // **宛先ぶんを丸ごと置き換える**（メモ設計§7-1）。差分ではないので、
      // 受け取った順がそのまま画面の順になる
      replaceMemos(message.target, message.memos)
      break
    case 'error':
      // **行き先を決めるのは種別ではなく名指しの有無**（復旧設計§9-5）。こうしておけば、
      // 名指しできる失敗を持つ経路が増えても、ここを直さずに済む
      if (message.card_id === null) {
        // **捨てていた種別を拾う。** これまでは文言だけを取って帯へ出していた
        // （設計§12-1）。合流点を通ったものは `notice_created` が別に届くので、
        // ここで積むのは**この接続への返事**（`ws.rs` の6箇所）だけになる
        pushReplyNotice(message.message, message.kind ?? 'other')
      } else {
        // **種別は運ばれてこないことがある**（欄を持たない古いサーバ）。既定は `other` で、
        // 5秒で消える側に落ちる（細かい修正 設計§7-2）
        //
        // **眠っているカードへの端末の購読の断りは、出さない。** 利用者が押したのではなく、
        // 区画が開くたびに画面が自分で送るもので、カードは「眠っている」と既に自分で言って
        // いる。出すと、PJT 専用画面を開くだけで眠っているカードの数だけ断りが並ぶ
        if (!端末を開けないのは当然(message.card_id, message.kind)) {
          setCardError(message.card_id, message.message, message.kind ?? 'other')
        }
        noteRefusal(message.card_id, message.kind)
      }
      if (message.ops) refuseOutgoing(message.ops)
      break
    default:
      // **`ServerMessage` を足して腕を書き忘れると、ここで `tsc` が落ちる。**
      // 実際に踏んだ——`context_usage` の腕が無いまま型も単体テストも結合テストも
      // 台帳も緑で、**画面にだけ何も届いていなかった**（レビュー対応 対応1）。
      //
      // **倒れ方は変えない。** 知らない種別を黙って無視するのは正しい作りで
      // （古いブラウザが新しいサーバへ繋いだときに落ちてはいけない）、
      // `assertNever` が `void` を返すのはそのためである
      assertNever(message)
      break
  }
}

function handleBinary(buffer: ArrayBuffer) {
  let frame
  try {
    frame = decodeFrame(buffer)
  } catch (error) {
    // ブラウザ自身の気づき（受け取ったものを解けなかった）
    pushBrowserNotice(`壊れたフレームを受け取りました: ${String(error)}`)
    return
  }
  if (frame.kind === KIND_PTY_INPUT) {
    // 入力フレームはブラウザ→サーバの向きにしか存在しない
    return
  }
  // **絵が来たら、断られた記録は用済み。**
  //
  // 忘れる合図を「送った回数」ではなく**届いたこと**に置くのは、送ったことと
  // 届いたことが別の問いだからである。**今回の再発はまさにその取り違えで起きた**
  // ——出し直しは送られていたのに、届いた先で断られていた。
  断られた.delete(frame.cardId)
  for (const listener of terminals.get(frame.cardId)?.listeners ?? []) {
    listener(frame.kind, frame.payload)
  }
}
