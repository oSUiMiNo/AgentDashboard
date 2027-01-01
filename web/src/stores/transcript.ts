/**
 * 構造化ビューの履歴を持つストア（設計§10 の transcriptStore）。
 *
 * # なぜ zustand の中に置かないのか
 *
 * 履歴はツールコールのたびに流れてきて、数千ノードまで育つ。一覧のストア（`stores/ws.ts`）に
 * 同居させると、履歴が1件届くたびに一覧を見ているコンポーネントまで再描画の判定に入る。
 * PTY のバイトを React に通していないのと同じ理由で、ここも **React の外に持って
 * `useSyncExternalStore` で購読する**形にしている。
 *
 * # 追記は「上書き」でもある
 *
 * サーバから来る `transcript_append` は、同じノードIDのものが再び届くことがある
 * （ツールコールは結果が届いてから同じIDで送り直される）。積むのではなく差し替える。
 *
 * # まとめてから反映する
 *
 * 受信はバースト的に来るので、1件ごとに再描画すると描画が追いつかない。
 * `requestAnimationFrame` の周期でまとめてから通知する。
 */

import { useSyncExternalStore } from 'react'
import { isMovingSession, type CardId, type Node, type NodeId, type QueuedImage, type SessionMeta, type SessionStatus, type TreeNode } from '@/lib/protocol'
import type { ActivitySummaryInput } from '@/lib/markdown'
import { shouldFoldBodyOf } from '@/lib/markdown'
import { diffForTool } from '@/lib/diff'
import { deriveSubagents, type SubagentEntry } from '@/lib/subagents'
import { isReportRow, readableNodes } from '@/lib/readableNodes'
import { fetchSubagentRoster } from '@/lib/subagentApi'
import { computeRewindTargets, isHumanPrompt, quotes, type RewindTargetInfo } from '@/lib/rewind'
import { effectiveBranch, rewoundIdsOf } from '@/lib/rewound'
import { sentMarkImages, withoutSentMarks } from '@/lib/inlineImages'
import { recordKeyOf } from '@/lib/rewound'
import { sameSentText } from '@/lib/sentText'
import { imageNodesOf, imagesByMessage } from '@/lib/messageImages'
import { isTodoCall, summarizeTodos, type TodoSummary } from '@/lib/todos'
import { clearWithdrawals, markWithdrawn, sentPromptAwaitingReply, withdrawalOf } from './withdrawn'
import { hasContextUsageHead } from '@/lib/machineMessage'
import { isMachine } from '@/lib/messageOrigin'
import { dueAt, held, limitReady, newFoldEpoch, reconcileReveal, resolveHeld, setBlocker, type FoldEpoch, type Source } from '@/lib/foldReveal'
import { disposeEpoch, foldViewport, scheduleNearestDeadline, type FoldChange } from './foldScheduler'
import {
  claimSentEcho,
  onSentEchoChange,
  putSentEcho,
  resetSentEchoes,
  SENT_ECHO_PREFIX,
  sentEchoesOf,
  settleSentEcho,
  type SentEcho,
  type SentEchoInit,
} from './sentEcho'
import type {
  ChangeCount,
  DiffPreviewRow,
  FoldBinding,
  FoldEndRow,
  FoldPhase,
  FoldProjection,
  FoldRow,
  FoldScope,
  FoldUnit,
} from '@/lib/transcriptFold'
import {
  foldIdOf,
  isFoldedBubble,
  firstInsideIdOf,
  talkPlaces,
  projectFoldRun,
  toolKindOf,
} from '@/lib/transcriptFold'

/** ツリーの1ノードに対応する行。 */
export interface NodeRow {
  kind: 'node'
  id: NodeId
  /** 行の器の鍵。送った控えと入れ替わった行は、控えの鍵を引き継ぐ */
  key?: string
  node: Node
  ts: number
  /**
   * その行が属する会話の枝。
   *
   * **巻き戻し前の枝を開いても、現在の枝の話として読めるようにする**ために持つ
   * （ゲージの `/context` 報告を、過去の枝から拾わない。レビュー2回目で指摘）。
   */
  branch: number
  /** 入れ子の深さ（インデントに使う） */
  depth: number
  /** 開け閉めできるか */
  expandable: boolean
  expanded: boolean
  /** 子を持っているか（開いても中身が無い場合と区別する） */
  hasChildren: boolean
  /**
   * 本文がしきい値を超えるか（＝畳む相手か）。
   *
   * 長さの判断を**行が持つ**ので、描く側は本文の長さを知らなくてよい。
   * 本文を持たない種別（ツールコール・サブエージェント）では常に偽になる。
   */
  foldable: boolean
  /** 本文を開いているか。[`foldable`] が偽なら意味を持たない */
  bodyOpen: boolean
  /**
   * 打ったスラッシュコマンドの中身（実ファイル）を開いているか
   * （`人が打っていないものを、人の発言として出さない` 設計§11）。
   *
   * **[`bodyOpen`] と別に持つ。** あちらは「切ってある本文を全部読む」ことで、
   * こちらは「**別の資源**（ディスクの上のファイル）を取りに行く」こと——同じ旗に
   * すると、続きを読んだだけで毎回ファイルを読みに行くことになる。
   */
  commandOpen: boolean
  /**
   * 「生の JSON」を開いているか（構造化ビューの展開表示を整えるイシュー）。
   *
   * **コンポーネントの `useState` に置けない。** 構造化ビューは仮想化しているので、
   * 画面の外へ出た行は DOM ごと消える——開いた状態が失われ、上へ送って戻るたびに
   * 開き直すことになる。[`bodyOpen`] と同じ理由で、ここに持つ。
   */
  rawOpen: boolean
  images?: readonly TreeNode[]
  /** 中身をこの行の中に描かない（下の行に分けて出す） */
  apart?: true
  /**
   * どの畳みに属し、その行の操作がどの元IDを保護するか（設計§10）。
   *
   * **畳みの中に出す行だけが持つ。** 畳まない行（発言・画像・待ちなど）は持たない。
   * 値は表示を作った時点の写しで、中身の追加以外では変わらない。
   */
  fold?: FoldBinding
}

/**
 * 巻き戻して分岐する前のやりとりをまとめた見出し行（設計§16）。
 *
 * `/rewind` は JSONL を物理的に巻き戻さず同じファイルに追記するので、巻き戻して
 * 捨てたはずのやりとりが履歴に残り続ける。そのまま全部並べると「巻き戻したのに前の
 * やりとりが見えている」という見え方になるため、**既定では畳んでおく**。
 * 消してしまわないのは、何をやり直したのかを後から追えるようにするため。
 */
export interface RewoundRow {
  kind: 'rewound'
  id: string
  /** 畳んでいる根の数 */
  count: number
  expanded: boolean
}

/**
 * 発言と発言の間の活動を1行に束ねた行（設計§2）。
 *
 * 実ノードと1対1に対応しない合成行で、[`RewoundRow`] と同じ格好をしている。
 * 束ねる相手は**ツールコールと未知のレコードだけ**——発言・思考・サブエージェントは
 * 入らない（[`isActivity`]）ので、発言がそのまま境目になる。
 */
export interface ActivityRow {
  kind: 'activity'
  /** 束ねた中身が変わらない限り不変であること（設計§2-2） */
  id: string
  /** 束ねた子のIDの並び。開いたときはこの順で出す */
  members: NodeId[]
  /** 束ねた子と同じ深さ。**開いても増やさない**（設計§2-4） */
  depth: number
  expanded: boolean
  /** 種類ごとの件数。文言は `activitySummary()` が組み立てる（設計§3-1） */
  counts: ActivitySummaryInput
  failed: number
  waiting?: string
  runningIds?: readonly NodeId[]
  /** 子の差分の合計（設計§3-2）。編集を1つも含まなければ `null` */
  diff: { added: number; removed: number } | null
  /** どの畳みに属するか（設計§10）。畳みの中に出す行だけが持つ */
  fold?: FoldBinding
}

/** ツリーを平らに並べた1行分。仮想化はこの配列に対して行う。 */
/**
 * 待ちが続いたときに、出し切らずに残りの数だけを言う行
 * （作業中に送った追加メッセージ 設計§7-3 の天井）。
 *
 * **実測では、ほとんど出ない。** 待ち行列の深さは9割方1で、3以上は数%しか無い。
 * これは**模型が破綻したときに画面が埋まるのを止める歯止め**であって、
 * 普段の見え方を決めるものではない。
 *
 * **開けない。** 開く道を作ると「待ちを全部読む」という用途が生まれるが、
 * 待ちは数秒で消えるものなので、読み終わる前に行が入れ替わる。
 */
export interface QueuedMoreRow {
  kind: 'queued-more'
  id: string
  /** 出さなかった件数 */
  count: number
  /** 出さなかった中に、人の指示が在るか */
  asked: boolean
}

/**
 * 続けて届いた画像を1行にまとめた行（2026-12-09 の要望66。
 * 「画像の正方形のビューは下ではなく右に追加していって…折り返して2行目」）。
 *
 * **1枚のときは作らない。** 今までの見た目（1枚の行）をそのまま残すため、
 * 束ねるのは2枚以上のときだけ。
 */
export interface ImagesRow {
  kind: 'images'
  /** 先頭のIDから作る（並びが変わらない限り不変） */
  id: string
  members: NodeId[]
  depth: number
  ts: number
}

/** ツリーを平らに並べた1行分。仮想化はこの配列に対して行う。 */
export interface FoldSpan {
  from: number
  to: number
  level: number
}

/**
 * サブエージェントの会話を載せる面。`from` は見出しの行、`from+1..to` が面の中の行。
 * `spans`・`panes` は面の中だけの畳みと面で、段は面ごとに 0 から数える。`nest` は外側の面の数。
 */
export interface PaneSpan {
  from: number
  to: number
  nest: number
  spans: FoldSpan[]
  panes: PaneSpan[]
}

/** サブエージェントのカードの末尾の1行。起こした道具の入力と結果を開く。 */
export interface AgentDetailRow {
  kind: 'agent-detail'
  id: string
  ownerId: NodeId
  node: Extract<Node, { kind: 'tool_call' }>
  depth: number
  expanded: boolean
  rawOpen: boolean
}

export type FlatRow =
  | NodeRow
  | RewoundRow
  | ActivityRow
  | QueuedMoreRow
  | ImagesRow
  | FoldRow
  | FoldEndRow
  | DiffPreviewRow
  | AgentDetailRow

/**
 * 続けて出す待ちの上限（設計§7-3 の天井）。
 *
 * **ゼロにしない。** 同じ場所の床が「最低1行は必ず行として出す」と定めている——
 * 弱くする規則だけを書くと、実装はゼロへ落ちる（`DESIGN.md` §8.3）。
 */
const MAX_QUEUED_ROWS = 3

/** 「ほか N 件」の行のID。[`ROOT`] と同じ理由で `#` から始める。 */
export const QUEUED_MORE_PREFIX = '#queued-more:'

/**
 * 根の子を入れておくキー。`Map` のキーに `null` を使えないため。
 *
 * `#` で始めるのは、ノードIDが `#` を含まないと決めてあるから（PJTガイドライン。
 * ノードIDは `?before=<id>` の形で URL に載るため `#` を使えない）。実在のIDと
 * ぶつからないことが、この値の唯一の要件になる。
 */
const ROOT = '#root'

/** 巻き戻しの見出し行のID。[`ROOT`] と同じ理由で `#` から始める。 */
export const REWOUND_ROW_ID = '#rewound'

/**
 * まとめ行のIDの接頭辞。[`ROOT`] と同じ理由で `#` から始める。
 *
 * **種にするのは先頭の子のID**である（設計§2-2）。仮想化は `getItemKey` に `row.id` を
 * そのまま渡しており（`TranscriptTree.tsx`）、**同じ行に対して毎回同じ値でないと実測した
 * 高さが捨てられる**——遡っている最中に画面が跳ねる。活動は末尾へ足されるので、先頭の子は
 * 後から増えても変わらない。
 *
 * | 採らない案 | 何が起きるか |
 * |---|---|
 * | 連番 | 上に活動が増えるたび、下のまとめ行の番号が全部ずれる |
 * | 束ねた全IDのハッシュ | 活動が1つ増えるだけで別の行になる（走っているセッションでは増え続ける） |
 *
 * [`REWOUND_ROW_ID`] が固定の文字列でよかったのは、あちらがカードあたり高々1個しか
 * 無いためである。まとめ行は何個も出るので同じ手は使えない。
 */
export const ACTIVITY_ROW_PREFIX = '#activity:'

interface CardState {
  reveal: FoldEpoch
  revision: number
  hasContextReport: boolean
  byId: Map<string, TreeNode>
  /** 親ID（根は [`ROOT`]）→ 子IDの並び（届いた順） */
  children: Map<string, string[]>
  expanded: Set<string>
  /**
   * 本文を開いている行。
   *
   * **コンポーネントに置けない。** 構造化ビューは仮想化しているので、画面の外へ出た行は
   * DOM ごと消える。`useState` に置くと遡って戻ってきたときに畳み直され、しかも実測した
   * 高さがそのたびに変わる——**遡っている最中に画面が跳ねる**という、この画面でいちばん
   * 困る形になる。
   */
  bodyOpen: Set<string>
  /** 送った控えと入れ替わった行の、行の鍵（ノードID → 控えのID） */
  echoKeys: Map<NodeId, string>
  /**
   * 打ったスラッシュコマンドの中身を開いている行（鍵は実ノードのID）。
   *
   * **[`bodyOpen`] と同じ理由でここに置く**——仮想化で DOM が消えるので、
   * コンポーネントの `useState` では遡って戻ったときに畳み直され、画面が跳ねる。
   */
  commandOpen: Set<string>
  /**
   * 開いているまとめ行（鍵は [`ACTIVITY_ROW_PREFIX`] で始まる合成ID）。
   *
   * **[`CardState.expanded`] と混ぜない**（設計§2-5）。あちらの鍵は実ノードのIDで、
   * こちらは合成ID——意味が違うものを同じ集合へ入れると、どちらの由来か分からなくなる。
   */
  expandedActivity: Set<string>
  /**
   * 開いている畳みの行（鍵は [`foldIdOf`] が作る合成ID）。
   *
   * [`expandedActivity`] とは別の集合。こちらは「作業の記録の一行」で、開くと
   * しまった中身を、しまう前と同じ部品で並べる（設計§3）。
   */
  expandedFolds: Set<string>
  /**
   * 差分の全文を開いているツール（鍵は実ノードのID。設計§7）。
   *
   * **プレビューは行を開かずに見せる**ので、その「全部読む」は別の旗になる。
   * 個別のツール詳細（[`expanded`]）とは独立。
   */
  expandedDiffs: Set<string>
  /** 「生の JSON」を開いている行（鍵は実ノードのID） */
  rawOpen: Set<string>
  /** 「入力・結果」を開いているサブエージェントのカード（鍵は道具の呼び出しの実ノードのID） */
  detailOpen: Set<string>
  /** 巻き戻し前の枝を開いているか */
  showRewound: boolean
  /** 平らにした結果。変化したら捨てて作り直す */
  flat: FlatRow[] | null
  /**
   * 畳みのID → その区間が抱える元ノードID（設計§10 `buildFoldRuns`）。
   *
   * **表示から外した分も含む。** 演出が「読んでいる行を含む作業を取り上げない」ために、
   * しまった中身のIDも引ける必要がある。`flat` を作り直すたびに一緒に作り直す。
   */
  foldOwners: Map<string, NodeId[]>
  foldInsides: Map<string, string[]>
  foldSpans: FoldSpan[]
  panes: PaneSpan[]
  immutableRows: WeakMap<TreeNode, NodeRow>
  singleFolds: WeakMap<TreeNode, FoldRow>
  subagents: SubagentEntry[] | null
  born: number
  roster: ReadonlyMap<NodeId, TreeNode> | null
  ended: boolean
  todos: TodoSummary | null
  rewindTargets: Map<NodeId, RewindTargetInfo> | null
  rewound: ReadonlySet<NodeId>
}

const cards = new Map<string, CardState>()
const listeners = new Map<string, Set<() => void>>()

/** rAF でまとめて反映するための待ち行列。 */
interface Batch {
  nodes: TreeNode[]
  source: Source
  epoch: number
  at: number
}
const ARRIVAL_SPAN_MS = 500
let epoch = 0
const pending = new Map<string, Batch[]>()
let scheduled = false

function stateOf(cardId: CardId): CardState {
  let state = cards.get(cardId)
  if (!state) {
    state = {
      reveal: newFoldEpoch(++epoch),
      revision: 0,
      hasContextReport: false,
      byId: new Map(),
      children: new Map(),
      expanded: new Set(),
      bodyOpen: new Set(),
      echoKeys: new Map(),
      commandOpen: new Set(),
      expandedActivity: new Set(),
      expandedFolds: new Set(),
      expandedDiffs: new Set(),
      rawOpen: new Set(),
      detailOpen: new Set(),
      showRewound: false,
      flat: null,
      immutableRows: new WeakMap(),
      singleFolds: new WeakMap(),
      foldOwners: new Map(),
      foldInsides: new Map(),
      foldSpans: [],
      panes: [],
      subagents: null,
      born: ++epoch,
      roster: null,
      ended: false,
      todos: null,
      rewindTargets: null,
      rewound: new Set(),
    }
    cards.set(cardId, state)
  }
  return state
}

/**
 * 既定で開いておく種別。会話の本文は開いた状態で見せ、詳細は畳んでおく。
 *
 * **待ちも会話の本文である**（作業中に送った追加メッセージ 設計§7-1）。読まれれば
 * 同じ文が利用者の発言として出るので、**読まれる前と後で扱いを変えない**。
 */
function opensByDefault(node: Node): boolean {
  return (
    node.kind === 'user_message' ||
    node.kind === 'assistant_text' ||
    node.kind === 'queued_message'
  )
}

/**
 * 会話の本文を持つ種別か（＝活動の子を「開けば出るもの」として数えない種別か）。
 *
 * **思考はここに入れない。** 思考は見出しを持たず開け閉めもしないので、子は
 * [`flatten`] が開くのを待たずに同じ段へ並べる（辿り着けない子を作らない）。 *
 * **待ちは入る**（作業中に送った追加メッセージ 設計§7-1）。読まれる前と後で同じ器
 * （吹き出し）に入るので、**畳み方も同じでなければならない**——独自の規則を作ると、
 * 読まれた瞬間に同じ文の見え方が変わる。
 */
function hasFoldableBody(
  node: Node,
): node is Extract<Node, { kind: 'user_message' | 'assistant_text' | 'queued_message' }> {
  return (
    node.kind === 'user_message' ||
    node.kind === 'assistant_text' ||
    node.kind === 'queued_message'
  )
}

/**
 * 本文を長さで畳む種別か（「続きを読む」を出しうるか）。
 *
 * **思考も入る**（2026-12-03・利用者の指定「長い吹き出しを折りたたんでいる仕組みと同じように、
 * それぞれの思考文の下部に、展開トグルボタンみたいなのを付ければシンプルに済む」）。
 * かつては先頭1行だけを覗かせ、見出しの記号で全文を開いていた。しきい値は器ごとの表
 * （`lib/markdown.ts` の `foldLinesFor`）が持つ。
 */
function foldsByLength(node: Node): boolean {
  return hasFoldableBody(node) || node.kind === 'thinking'
}

/**
 * 行にせず、並びから落とす思考か（設計§8-2）。
 *
 * **Claude Code が書く JSONL の思考ブロックは、本文が空である。** 入っているのは
 * 暗号化された `signature` だけで、これは次のターンで API へ送り返すために要るもの——
 * 本文は書き出す時点で落とされている。実測すると、CLI の版（2.1.220〜2.1.251）も
 * モデルもまたいで例外が無かった（実セッション 1,555件・フィクスチャ 23件・
 * 走行中の木 409ノードで、**本文があるものは0件**）。
 *
 * 開く操作を出しているのに何も出ない行は、**壊れているのと見分けが付かない**。
 * 残す値も無いので、行にしない。
 *
 * **種別で決め打たず、本文が空かどうかで決める。** Claude Code が本文を書くように
 * なるか、暗号化思考でないモデルを使えば中身は入る。決め打つと**本物の思考まで消え、
 * しかも誰も気づかない**——空で判定しておけば、勝手に元へ戻る。
 *
 * **子を持つものは落とさない。** いまは1件も無いが、パーサは直前に出したノードを
 * 次のレコードの親にするので（`transcript-parser` の `last_emitted`）、**思考が親に
 * なりうる**。落とすと、その子が置き場所を失う。
 */
function droppableThinking(state: CardState, id: string): boolean {
  const node = state.byId.get(id)
  if (node?.node.kind !== 'thinking' || node.node.text.trim() !== '') {
    return false
  }
  return (state.children.get(id) ?? []).length === 0
}

/**
 * 読まれた（あるいは取り消された）待ちの行か（作業中に送った追加メッセージ 設計§4）。
 *
 * **消すのではなく、行にしない。** 単一ノードを消す手段は経路上のどこにも無い
 * （`ParserEvent`・`ServerMessage`・DB・このストア、すべて）。消せる粒度はカード丸ごと
 * だけなので、**ノードは残したまま並びから落とす**——上の中身の無い思考と同じ手である。
 *
 * これで「同じ本文が2つ並ばない」が**約束ではなく機構**になる。読まれると本物の
 * `user` レコードが出るので、待ちを落とさないと**同じ文字が2回並ぶ**。
 */
function droppableQueued(state: CardState, id: string): boolean {
  const node = state.byId.get(id)
  return node?.node.kind === 'queued_message' && node.node.taken
}

/**
 * 行にせず、並びから落とすか。
 *
 * **判断を1箇所にまとめる。** 落とす相手が2種類（中身の無い思考・畳んだ待ち）に増えたが、
 * 呼ぶ側（[`flatten`] の2箇所）はどちらかを知らなくてよい——**散らすと、片方だけ
 * 落とし忘れた並びができる**。
 */
function droppable(state: CardState, id: string): boolean {
  return droppableThinking(state, id) || droppableQueued(state, id)
}

/** 中身を開いて見られる種別か。 */
function isExpandable(node: Node, hasChildren: boolean): boolean {
  if (hasChildren) {
    return true
  }
  // 子が無くても、展開すると中身（入力・結果・差分・生データ）が出るもの。
  //
  // **待ちの行は入らない**（作業中に送った追加メッセージ 設計§7-1・2026-09-05 に作り直し）。
  // 本文を常に全部出す器（吹き出し）へ移したので、**記号を押しても出るものが1つも無い**
  // ——押せる顔をしていて何も起きないものは、壊れているのと見分けが付かない。
  // 長い本文は「続きを読む」で開く（利用者の発言とまったく同じ道）
  //
  // **思考も入らない。** 見出しが無く（2026-12-28）、本文は常に出し、子は同じ段に並ぶ
  return node.kind === 'tool_call' || node.kind === 'unknown'
}

/**
 * まとめ行へ束ねる種別か（設計§2-3）。
 *
 * **発言・思考・サブエージェントは入らない。** 発言が入らないことで「発言と発言の間を
 * 1行にまとめる」が自動的に成立する——パーサが「ツールコールは直前のアシスタント本文の
 * 子」と決めているので、**同じ親の下**＝**発言と発言の間**になる。
 */
function isActivity(node: Node): boolean {
  // **待ちの行は入れない**（作業中に送った追加メッセージ 設計§11-2）。まとめ行へ沈めると
  // 「送ったものが受理された」という手応えが1行の中に埋もれ、出す意味が消える
  return node.kind === 'tool_call' || node.kind === 'unknown'
}

/**
 * ツールの名前から、まとめ行の件数へ振り分ける（設計§3-1）。
 *
 * **分類は `transcriptFold` の [`toolKindOf`] を共有する。** 畳みの要約とまとめ行の
 * 見出しで、同じ種類が違う数になるのを防ぐ。**名前を持つものは配列、持たないものは
 * 件数**で受ける（コマンドに短い名前が無いのが分かれ目）。
 */
function tally(counts: ActivitySummaryInput, node: Node) {
  const kind = toolKindOf(node)
  if (kind === 'unknown') {
    counts.unknown += 1
    return
  }
  if (node.kind !== 'tool_call') {
    return
  }
  switch (kind) {
    case 'edited':
      counts.edited.push(pathOf(node.input, node.name))
      return
    case 'read':
      counts.read.push(pathOf(node.input, node.name))
      return
    case 'ran':
      counts.ran += 1
      return
    case 'used':
      counts.used += 1
      return
    default:
      return
  }
}

/**
 * 編集・読み取りの相手のパス。
 *
 * 取れなかったらツール名で代える。**空文字を返さない**のは、文言が「編集済み 」で
 * 途切れて何のことか分からなくなるためで、名乗れるものが他に無い以上ツール名が最善である。
 */
function pathOf(input: unknown, fallback: string): string {
  if (typeof input !== 'object' || input === null) {
    return fallback
  }
  const record = input as Record<string, unknown>
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return fallback
}

/**
 * 子1件ぶんの差分を覚えておく場所。
 *
 * [`flatten`] は `state.flat` が捨てられるたびに**根から全部作り直す**ので、素直に書くと
 * **確定して二度と変わらない古い差分**まで、無関係なノードが1件届くたびに数え直すことに
 * なる（`walkNode` の「ここで実際に切らない」と同じ理屈）。
 *
 * [`upsert`] は更新のたび**新しい `TreeNode` へ差し替える**ので、鍵をオブジェクトの参照に
 * しておくと、**結果が届いたときだけ**取り直される。`WeakMap` なので、ノードが参照を
 * 失えば一緒に消える。
 *
 * **差分の読み出しは `diffForTool` 1か所**（設計§7）。プレビュー・まとめ行・ツールの
 * 詳細が同じ結果を見る。
 */
const changeCache = new WeakMap<TreeNode, ChangeCount | null>()

/** 子1件の増減。差分が届いていなければ `null`（設計§3-2）。 */
export function changesOf(child: TreeNode): ChangeCount | null {
  const known = changeCache.get(child)
  if (known !== undefined) {
    return known
  }
  let counted: ChangeCount | null = null
  if (child.node.kind === 'tool_call') {
    const diff = diffForTool(child.node)
    if (diff?.kind === 'changes') {
      counted = { added: diff.added, removed: diff.removed }
    }
    // 空ファイルの新規作成や「差分なし」では、**+0 −0 を捏造しない**（設計§3）
  }
  changeCache.set(child, counted)
  return counted
}

function upsert(state: CardState, node: TreeNode) {
  const key = node.id
  const known = state.byId.get(key)
  state.byId.set(key, node)
  if (node.node.kind === 'user_message' && node.node.origin?.kind === 'injected' && hasContextUsageHead(node.node.text)) {
    state.hasContextReport = true
  }

  if (known) {
    // 既にある＝結果が付いて送り直された。並びは変えない
    return
  }
  const parent = node.parent ?? ROOT
  const siblings = state.children.get(parent)
  if (siblings) {
    siblings.push(key)
  } else {
    state.children.set(parent, [key])
  }
  if (opensByDefault(node.node)) {
    state.expanded.add(key)
  }
}

function branchOf(state: CardState, id: string): number {
  const item = state.byId.get(id)
  return item ? effectiveBranch(item, state.rewound) : 0
}

function latestRootBranch(state: CardState): number {
  const roots = state.children.get(ROOT) ?? []
  return roots.reduce((max, id) => Math.max(max, state.byId.get(id)?.branch ?? 0), 0)
}

export function isInRewoundBranch(cardId: CardId, nodeId: NodeId): boolean {
  const state = cards.get(cardId)
  if (!state || !state.byId.has(nodeId)) {
    return false
  }
  const seen = new Set<string>()
  let top: string = nodeId
  let parent = state.byId.get(nodeId)?.parent ?? null
  while (parent !== null && !seen.has(parent) && state.byId.has(parent)) {
    seen.add(parent)
    top = parent
    parent = state.byId.get(parent)?.parent ?? null
  }
  return branchOf(state, top) < latestRootBranch(state)
}

/**
 * 試験からだけ、行の段階を差し込む口（設計§10）。
 *
 * **演出は別の層が持つ**ので、土台の既定は「保護なら `held`、それ以外は `filed`」で
 * ある。見せている途中（`showing`）・しまう途中（`filing`）の投影が正しいことを、
 * 演出を載せる前に単体で確かめられるようにしておく。`null` で既定へ戻す。
 */
const phaseOverrides = new Map<CardId, (id: NodeId) => FoldPhase>()

export function setFoldPhaseForTests(
  cardId: CardId,
  phaseOf: ((id: NodeId) => FoldPhase) | null,
): void {
  if (phaseOf === null) {
    phaseOverrides.delete(cardId)
  } else {
    phaseOverrides.set(cardId, phaseOf)
  }
  const state = cards.get(cardId)
  if (state) {
    state.flat = null
    notify(cardId)
  }
}

function withoutOwned(
  ids: readonly string[],
  owned: ReadonlyMap<string, readonly string[]> | null,
): readonly string[] {
  if (!owned) return ids
  const inside = new Set([...owned.values()].flat())
  return ids.filter((id) => !inside.has(id))
}

function sameImages(a: readonly TreeNode[] | undefined, b: readonly TreeNode[] | undefined): boolean {
  return a === b || (a?.length === b?.length && a!.every((one, at) => one === b![at]))
}

/** 単位のID。畳みのIDの種には使わない（設計§2）ので、種別と元IDだけでよい。 */
function unitIdOf(kind: 'thinking' | 'remark' | 'bubble' | 'subagent', id: string): string {
  return `#unit:${kind}:${id}`
}

/**
 * 履歴を平らに並べる（設計§2）。
 *
 * # 区間の作り方
 *
 * 表示順に `通常行 | 作業単位` を流し、**通常行が来るか枝が変わるまで**単位を溜める。
 * 溜めた区間は [`projectFoldRun`] で表示用へ変換する。思考・独立したサブエージェント・
 * ツールコールの束が単位で、親や深さが違っても**隣なら同じ区間**になる（本文の下の
 * 活動と、直後の根の思考がひと続きになる）。
 *
 * # 入れ子の中の区間
 *
 * 開いた行の中の子は、その位置で新しい区間として溜める。外側の区間の投影中に溜まった
 * 内側の区間は、次の行を出す前に片付ける——**行の順番を入れ替えない**ためである。
 */
function flatten(state: CardState, cardId: CardId): FlatRow[] {
  const rows: FlatRow[] = []
  state.foldOwners.clear()
  state.foldInsides.clear()
  state.foldSpans = []
  state.panes = []
  state.rewound = rewoundOf(cardId, state.byId)

  const phaseOf = (id: NodeId): FoldPhase => {
    const override = phaseOverrides.get(cardId)
    if (override) {
      return override(id)
    }
    const node = state.byId.get(id)
    if (!node) {
      return 'filed'
    }
    // 土台の既定。保護（結果待ち・走っている子）だけを外に残す（設計§10）
    return state.reveal.entries.get(id)?.phase ?? (held(state, node) ? 'held' : 'filed')
  }

  /** 区間として溜めている単位。 */
  let runUnits: FoldUnit[] = []
  let runBranch = 0
  let runDepth = 0
  let runScope: FoldScope = 'main'
  /** 区間の直前の畳まない行の安定ID（区間のIDの種。設計§3）。 */
  let runLeft: string | null = null
  /** 直近に並べた行のID（畳みの行も含む）。 */
  let leftBoundary: string | null = null
  let openFoldDepth = 0
  /** いま畳みと面を積む先（面の中では、その面の物） */
  let spanSink = state.foldSpans
  let paneSink = state.panes
  let paneNest = 0
  const imagesOf = new Map<string, readonly string[]>()

  function remember(row: FlatRow): void {
    leftBoundary = row.id
  }

  function flushRun(): void {
    if (runUnits.length === 0) {
      return
    }
    const units = runUnits
    const branch = runBranch
    const depth = runDepth
    const scope = runScope
    const left = runLeft
    runUnits = []
    const id = foldIdOf(branch, scope, left)
    const members = units.length === 1 ? [...units[0].members] : units.flatMap(unit => unit.members)
    state.foldOwners.set(id, members)
    const reports = units.filter((unit) => unit.report).map((unit) => unit.members[0]!)
    const insides = [firstInsideIdOf(id), ...reports.map((report) => foldIdOf(branch, scope, report))]
    state.foldInsides.set(id, insides)
    if (reports.length > 0 && insides.some((inside) => state.expandedFolds.has(inside))) {
      state.expandedFolds.add(id)
    }
    const expanded = state.expandedFolds.has(id)
    const single = !expanded && members.length === 1 && units[0].kind === 'thinking' && phaseOf(members[0]) === 'filed'
      ? state.byId.get(members[0]) : undefined
    const cached = single && state.singleFolds.get(single)
    if (cached && cached.id === id && cached.depth === depth) {
      rows.push(cached)
      remember(cached)
      return
    }
    const projection = projectFoldRun(
      { id, branch, depth, units },
      expanded,
      phaseOf,
      (nodeId) => state.byId.get(nodeId),
      changesOf,
    )
    if (projection.header) {
      if (single) state.singleFolds.set(single, projection.header)
      rows.push(projection.header)
      remember(projection.header)
    }
    const opened = expanded && projection.header !== null
    const emit = (): void => {
      if (opened && reports.length > 0) {
        emitInside(units, id, branch, depth, scope)
        const end: FoldEndRow = { kind: 'fold-end', id: `#fold-end:${id}`, foldId: id, depth }
        rows.push(end)
        remember(end)
      } else {
        emitVisible(projection, id, scope)
      }
    }
    if (opened) {
      withPlane(rows.length - 1, emit)
    } else {
      emit()
    }
  }

  function withPlane(from: number, emit: () => void): void {
    const span: FoldSpan = { from, to: from, level: openFoldDepth }
    spanSink.push(span)
    openFoldDepth += 1
    emit()
    openFoldDepth -= 1
    span.to = rows.length - 1
  }

  /** 直前に積んだ行を見出しにして、`emit` の行を1つの面に載せる。1行も増えなければ面を作らない。 */
  function withPane(emit: () => void): void {
    const from = rows.length - 1
    const pane: PaneSpan = { from, to: from, nest: paneNest, spans: [], panes: [] }
    const outer = { spans: spanSink, panes: paneSink, depth: openFoldDepth }
    spanSink = pane.spans
    paneSink = pane.panes
    openFoldDepth = 0
    paneNest += 1
    emit()
    spanSink = outer.spans
    paneSink = outer.panes
    openFoldDepth = outer.depth
    paneNest -= 1
    pane.to = rows.length - 1
    if (pane.to > from) {
      paneSink.push(pane)
      // 面の中の行が増えても、この下の区間のIDが変わらないようにする
      leftBoundary = `#pane-end:${rows[from]!.id}`
    }
  }

  function emitVisible(projection: FoldProjection, foldId: string, scope: FoldScope): void {
    for (const entry of projection.visible) {
      // 直前に出した単位の子として溜まった内側の区間を、先に片付ける
      flushRun()
      emitUnit(entry.unit, foldId, entry.members, scope)
    }
    // 最後の単位の子として溜まった分
    flushRun()
  }

  function emitInside(units: readonly FoldUnit[], foldId: string, branch: number, depth: number, scope: FoldScope): void {
    let group: FoldUnit[] = []
    let id = firstInsideIdOf(foldId)
    const close = (): void => {
      if (group.length === 0) {
        return
      }
      const projection = projectFoldRun(
        { id, branch, depth, units: group },
        state.expandedFolds.has(id),
        phaseOf,
        (nodeId) => state.byId.get(nodeId),
        changesOf,
      )
      state.foldOwners.set(id, group.flatMap((unit) => unit.members))
      group = []
      if (projection.header) {
        rows.push(projection.header)
        remember(projection.header)
      }
      if (projection.header && state.expandedFolds.has(id)) {
        withPlane(rows.length - 1, () => emitVisible(projection, id, scope))
      } else {
        emitVisible(projection, id, scope)
      }
    }
    for (const unit of units) {
      if (!unit.report) {
        group.push(unit)
        continue
      }
      close()
      emitUnit(unit, foldId, unit.members, scope)
      flushRun()
      id = foldIdOf(branch, scope, unit.members[0]!)
    }
    close()
  }

  function pushUnit(unit: FoldUnit, scope: FoldScope): void {
    if (runUnits.length > 0 && (runScope !== scope || runBranch !== unit.branch)) {
      flushRun()
    }
    if (runUnits.length === 0) {
      runScope = scope
      runBranch = unit.branch
      runDepth = unit.depth
      runLeft = leftBoundary
    }
    runUnits.push(unit)
  }

  function emitUnit(
    unit: FoldUnit,
    foldId: string,
    members: readonly NodeId[],
    scope: FoldScope,
  ): void {
    if (unit.kind === 'activity') {
      const first = unit.members[0]
      const id = `${ACTIVITY_ROW_PREFIX}${first}`
      const expanded = state.expandedActivity.has(id)
      const counts: ActivitySummaryInput = { edited: [], ran: 0, read: [], used: 0, unknown: 0 }
      let added = 0
      let removed = 0
      let edits = false
      let failed = 0
      const waiting = new Map<string, number>()
      const runningIds: NodeId[] = []
      for (const memberId of members) {
        const child = state.byId.get(memberId)
        if (!child) {
          continue
        }
        if (phaseOf(memberId) === 'held') {
          const label = state.ended ? '途中で止まった操作'
            : child.node.kind === 'tool_call' && child.node.name === 'AskUserQuestion' ? '回答待ち'
            : state.reveal.status?.kind === 'waiting_permission' || (child.node.kind === 'tool_call' && child.node.name === 'ExitPlanMode')
              ? '承認待ち' : '実行中'
          waiting.set(label, (waiting.get(label) ?? 0) + 1)
          if (label === '実行中') runningIds.push(memberId)
        } else {
          tally(counts, child.node)
          if (child.node.kind === 'tool_call' && child.node.status === 'error') {
            failed += 1
          }
        }
        const diff = changesOf(child)
        if (diff) {
          added += diff.added
          removed += diff.removed
          edits = true
        }
      }
      const row: ActivityRow = {
        kind: 'activity',
        id,
        members: [...members],
        depth: unit.depth,
        expanded,
        counts,
        failed,
        ...(runningIds.length ? { runningIds } : {}),
        ...(waiting.size ? { waiting: [...waiting].map(([label, count]) => `${label} ${count}件`).join('・') } : {}),
        diff: edits ? { added, removed } : null,
        fold: { foldId, ownerIds: [...members] },
      }
      rows.push(row)
      const from = rows.length - 1
      remember(row)
      // **変更のあったツールごとに、開かずに見せる差分を直下へ**（設計§7）。
      // 個別のツール詳細を開いている間は、そちらが差分を出すので外す。
      for (const memberId of members) {
        const child = state.byId.get(memberId)
        if (!child || child.node.kind !== 'tool_call') {
          continue
        }
        if (diffForTool(child.node) === null || state.expanded.has(memberId)) {
          continue
        }
        const preview: DiffPreviewRow = {
          kind: 'diff-preview',
          id: `#diff:${memberId}`,
          ownerId: memberId,
          activityId: id,
          foldId,
          depth: unit.depth,
          expanded: state.expandedDiffs.has(memberId),
        }
        rows.push(preview)
        remember(preview)
      }
      if (expanded) {
        withPlane(from, () => {
          for (const memberId of members) {
            // 直前に出した子の下で溜まった区間を、次の行より先に片付ける
            flushRun()
            emitNode(memberId, unit.depth, scope, { foldId, ownerIds: [memberId] })
          }
          flushRun()
        })
      }
      return
    }
    const only = unit.members[0]
    if (only !== undefined) {
      const lone = unit.kind === 'remark' || unit.kind === 'bubble' || unit.kind === 'thinking'
      emitNode(only, unit.depth, scope, { foldId, ownerIds: [only] }, lone)
    }
  }

  function emitNode(id: string, depth: number, scope: FoldScope, fold?: FoldBinding, lone = false, pinned = false): void {
    const node = state.byId.get(id)
    if (!node) {
      return
    }
    // **落とす思考を除いてから数える。** ここを生の並びで数えると、子が中身の無い思考
    // だけの行が「開ける」ことになり、**開いても何も出ない**——いま直しているものと
    // 同じ壊れ方を、1つ内側に作ることになる
    const imageIds = imagesOf.get(id)
    const images = imageIds?.map((imageId) => state.byId.get(imageId)!)
    const cacheable =
      !pinned && !fold && !state.children.has(id) && !imageIds?.some((imageId) => state.children.has(imageId))
    const cached = cacheable ? state.immutableRows.get(node) : undefined
    if (cached && cached.depth === depth && cached.expanded === state.expanded.has(id) &&
      cached.bodyOpen === state.bodyOpen.has(id) && cached.commandOpen === state.commandOpen.has(id) &&
      cached.rawOpen === state.rawOpen.has(id) && cached.branch === branchOf(state, id) &&
      cached.key === state.echoKeys.get(id) &&
      sameImages(cached.images, images)) {
      rows.push(cached)
      remember(cached)
      return
    }
    const childIds = [id, ...(imageIds ?? [])]
      .flatMap((parentId) => state.children.get(parentId) ?? [])
      .filter((childId) => !droppable(state, childId))
    const hasChildren = childIds.length > 0
    // **活動は畳みへ移るので、本文の行では「開けば出るもの」として数えない**（設計§2-5）。
    // 本文を持つ種別に限る——全種別へ当てると、子がツールコールだけのサブエージェントが
    // 開けなくなり、その下の作業へ辿り着く道が無くなる
    const ownChildren = hasFoldableBody(node.node)
      ? childIds.some((childId) => {
          const child = state.byId.get(childId)
          return child === undefined || !isActivity(child.node)
        })
      : hasChildren
    const expanded = pinned || (!lone && state.expanded.has(id))
    const agents = expanded && node.node.kind === 'tool_call'
      ? childIds.filter((childId) => state.byId.get(childId)?.node.kind === 'subagent')
      : []
    const foldable = foldsByLength(node.node) && shouldFoldBodyOf(node.node)
    const row: NodeRow = {
      kind: 'node',
      id,
      key: state.echoKeys.get(id),
      node: node.node,
      ts: node.ts,
      branch: branchOf(state, id),
      depth,
      expandable: !lone && !pinned && isExpandable(node.node, ownChildren),
      expanded,
      hasChildren,
      foldable,
      bodyOpen: state.bodyOpen.has(id),
      commandOpen: state.commandOpen.has(id),
      rawOpen: state.rawOpen.has(id),
      ...(images ? { images } : {}),
      ...(fold ? { fold } : {}),
      ...(agents.length > 0 ? { apart: true as const } : {}),
    }
    rows.push(row)
    remember(row)
    if (cacheable) state.immutableRows.set(node, row)
    if (!expanded) {
      return
    }
    if (node.node.kind === 'tool_call' && agents.length > 0) {
      // サブエージェントの会話を先に、起こした道具の入力と結果は末尾の1行に。1体だけなら閉じない
      for (const agent of agents) {
        emitNode(agent, depth, scope, fold, false, agents.length === 1)
      }
      const rest = childIds.filter((childId) => !agents.includes(childId))
      if (rest.length > 0) {
        walkSiblings(rest, depth, () => scope)
      }
      flushRun()
      const detail: AgentDetailRow = {
        kind: 'agent-detail',
        id: `#agent-detail:${id}`,
        ownerId: id,
        node: node.node,
        depth,
        expanded: state.detailOpen.has(id),
        rawOpen: state.rawOpen.has(id),
      }
      rows.push(detail)
      remember(detail)
    } else if (hasChildren) {
      if (node.node.kind === 'subagent') {
        // 段は下げない。誰の作業かは面で分かる
        withPane(() => {
          walkSiblings(childIds, 0, () => scope)
          flushRun()
        })
      } else {
        walkSiblings(childIds, depth, () => scope)
      }
    }
  }

  /** 畳まない行を1つ出す。**区間の境目になる**（設計§2）。 */
  function emitNormal(id: string, depth: number, scope: FoldScope): void {
    flushRun()
    emitNode(id, depth, scope)
  }

  const isQueued = (id: string): boolean => state.byId.get(id)?.node.kind === 'queued_message'

  function walkSiblings(
    all: readonly string[],
    depth: number,
    scopeFor: (id: string) => FoldScope,
  ): void {
    const alive = all.filter((id) => !droppable(state, id))
    // **待ちは、届いた順の位置から抜いて末尾へ回す**（設計§7-5）。抜くのは並べる前
    const settled = alive.filter((id) => !isQueued(id))
    const owned = imagesByMessage(settled, state.byId)
    const ids = withoutOwned(settled, owned)
    for (const [messageId, imageIds] of owned ?? []) imagesOf.set(messageId, imageIds)
    const queued = alive.filter((id) => isQueued(id))
    const imageAt = (i: number): boolean => state.byId.get(ids[i])?.node.kind === 'image'
    const talk = talkPlaces(ids, state.byId, state.children)
    /** 子を持つか。**束ねると子の行が行き場を失う**ので、束ねる側が見る */
    const 子がある = (id: string): boolean => (state.children.get(id) ?? []).length > 0
    const activityAt = (i: number): boolean => {
      if (i >= ids.length) {
        return false
      }
      const node = state.byId.get(ids[i])
      return node !== undefined && isActivity(node.node)
    }

    let index = 0
    while (index < ids.length) {
      const id = ids[index]
      if (id === undefined) {
        index += 1
        continue
      }
      // **続けて届いた画像は1行にまとめる**（要望66）。1枚のときは今までどおり
      if (imageAt(index)) {
        const start = index
        while (index < ids.length && imageAt(index) && !子がある(ids[index]!)) {
          index += 1
        }
        /*
          **子を持つ画像は束ねない**（レビュー2回目で指摘）。パーサは直前に出した
          ノードを次の記録の親にするので、画像が親になりうる。束ねると、その子を
          開く道が画面から消える
        */
        if (index === start) {
          emitNormal(id, depth, scopeFor(id))
          index += 1
          continue
        }
        const members = ids.slice(start, index)
        if (members.length === 1) {
          emitNormal(members[0]!, depth, scopeFor(members[0]!))
        } else {
          flushRun()
          const row: ImagesRow = {
            kind: 'images',
            id: `images:${members[0]}`,
            members,
            depth,
            ts: state.byId.get(members[0]!)?.ts ?? 0,
          }
          rows.push(row)
          remember(row)
        }
        continue
      }
      const node = state.byId.get(id)
      if (!node) {
        index += 1
        continue
      }
      // **思考・独立したサブエージェントは、それぞれ1単位**（設計§2-1）。
      // 本文の無い思考は見出しも無く出るものが無いので、単位にせず子だけを並べる
      const kind =
        node.node.kind === 'thinking' || node.node.kind === 'subagent'
          ? node.node.kind
          : node.node.kind === 'assistant_text' && talk.mid.has(id)
            ? 'remark'
            : isFoldedBubble(node.node)
              ? 'bubble'
              : null
      if (kind) {
        const scope = scopeFor(id)
        if (node.node.kind !== 'thinking' || node.node.text.trim() !== '') {
          pushUnit(
            {
              kind,
              id: unitIdOf(kind, id),
              branch: branchOf(state, id),
              depth,
              members: [id],
              ...((kind === 'remark' || kind === 'bubble') && talk.reports.has(id) ? { report: true } : {}),
            },
            scope,
          )
        }
        // サブエージェントの子は、開いた時にだけ出す
        if (kind !== 'subagent') {
          const childIds = [id, ...(imagesOf.get(id) ?? [])]
            .flatMap((parentId) => state.children.get(parentId) ?? [])
            .filter((childId) => !droppable(state, childId))
          if (childIds.length > 0) {
            walkSiblings(childIds, depth, () => scope)
          }
        }
        index += 1
        continue
      }
      if (!isActivity(node.node)) {
        emitNormal(id, depth, scopeFor(id))
        index += 1
        continue
      }
      // 最長の並びを取る。**種類は混ぜる**ので、ツールコールと未知が隣り合っても切らない
      const start = index
      while (activityAt(index)) {
        index += 1
      }
      const members = ids.slice(start, index)
      const first = members[0]!
      pushUnit(
        {
          kind: 'activity',
          id: `${ACTIVITY_ROW_PREFIX}${first}`,
          branch: branchOf(state, first),
          depth,
          members,
        },
        scopeFor(first),
      )
    }
    // **積み終えたあとに、待ちを足す。** ここが「常にいちばん下」の実体である
    if (queued.length > 0) {
      const asked = queued.filter((id) => isAsked(state, id))
      const rest = queued.filter((id) => !isAsked(state, id))
      const shown = new Set([...asked, ...rest].slice(0, MAX_QUEUED_ROWS))
      for (const queuedId of queued) {
        if (shown.has(queuedId)) emitNormal(queuedId, depth, scopeFor(queuedId))
      }
      const 残り = queued.length - shown.size
      if (残り > 0) {
        flushRun()
        const row: QueuedMoreRow = {
          kind: 'queued-more',
          id: `${QUEUED_MORE_PREFIX}${queued[0]}`,
          count: 残り,
          asked: asked.length > MAX_QUEUED_ROWS,
        }
        rows.push(row)
        remember(row)
      }
    }
  }

  const roots = state.children.get(ROOT) ?? []
  // 巻き戻すと同じファイルに2つ目の根が生える（設計§16）。最新の枝だけを主役にし、
  // それより前は1行にまとめて畳む。捨てはしないので、開けば元どおり読める
  const latest = latestRootBranch(state)
  const rewound = roots.filter((id) => branchOf(state, id) < latest)

  if (rewound.length > 0) {
    flushRun()
    const header: RewoundRow = {
      kind: 'rewound',
      id: REWOUND_ROW_ID,
      count: rewound.length,
      expanded: state.showRewound,
    }
    rows.push(header)
    remember(header)
    if (state.showRewound) {
      withPlane(rows.length - 1, () => {
        walkSiblings(rewound, 0, (id) => `rewound:${branchOf(state, id)}` as FoldScope)
        flushRun()
      })
    }
  }
  walkSiblings(
    roots.filter((id) => branchOf(state, id) >= latest),
    0,
    () => 'main',
  )
  flushRun()
  for (const echo of sentEchoesOf(cardId)) rows.push(echoRowOf(state, echo, latest))
  return rows
}

const echoRows = new WeakMap<SentEcho, NodeRow>()

/** 送ったがまだ記録が届いていない文の行。見た目は未読の待ちと同じ */
function echoRowOf(state: CardState, echo: SentEcho, branch: number): NodeRow {
  const bodyOpen = state.bodyOpen.has(echo.id)
  const cached = echoRows.get(echo)
  if (cached && cached.bodyOpen === bodyOpen && cached.branch === branch) return cached
  const node: Node = { kind: 'queued_message', text: echo.text, taken: false, images: [...echo.images] }
  const row: NodeRow = {
    kind: 'node', id: echo.id, node, ts: echo.at, branch, depth: 0, expandable: false, expanded: false,
    hasChildren: false, foldable: foldsByLength(node) && shouldFoldBodyOf(node), bodyOpen,
    commandOpen: false, rawOpen: false,
  }
  echoRows.set(echo, row)
  return row
}

onSentEchoChange((cardId) => {
  const state = cards.get(cardId)
  if (!state) return
  state.flat = null
  notify(cardId)
})

/** 送った瞬間の吹き出しを出す。届いている記録の最大の `ts` と、その時刻の ID を控える */
export function addSentEcho(cardId: CardId, init: Omit<SentEchoInit, 'cardId' | 'after' | 'known'>): SentEcho {
  const state = stateOf(cardId)
  let after = 0
  let known = new Set<NodeId>()
  const note = (item: TreeNode) => {
    if (!(item.ts >= after)) return
    if (item.ts > after) known = new Set()
    after = item.ts
    known.add(item.id)
  }
  for (const item of state.byId.values()) note(item)
  for (const batch of pending.get(cardId) ?? []) for (const item of batch.nodes) note(item)
  return putSentEcho({ ...init, cardId, after, known })
}

/** 控えを本物の行に引き継ぐ。行の鍵を残すので、器は作り直されない */
function swapSentEchoes(state: CardState, claimed: readonly [SentEcho, NodeId][], batches: readonly Batch[]) {
  for (const [echo, id] of claimed) {
    state.echoKeys.set(id, echo.id)
    if (state.bodyOpen.has(echo.id)) state.bodyOpen.add(id)
    const paths = new Map<NodeId, string | null>()
    for (const batch of batches) for (const item of batch.nodes) {
      if (item.node.kind === 'image' && recordKeyOf(item.id) === recordKeyOf(id)) paths.set(item.id, item.node.path)
    }
    settleSentEcho(echo, [...paths.values()])
  }
}

function notify(cardId: string) {
  const set = listeners.get(cardId)
  if (!set) {
    return
  }
  for (const listener of set) {
    listener()
  }
}

function recordManualState(state: CardState, rows: FlatRow[]) {
  const entries = state.reveal.entries
  for (const row of rows) {
    if (row.kind !== 'activity' && row.kind !== 'node') continue
    if (!row.fold) continue
    for (const id of row.fold.ownerIds) {
      const entry = entries.get(id)
      if (!entry) continue
      if (state.expandedFolds.has(row.fold.foldId)) {
        entry.eligible = false
        if (entry.phase !== 'held') entries.delete(id)
      } else if (row.kind === 'activity' || row.node.kind !== 'tool_call') {
        setBlocker(entry, 'detail', row.expanded || state.expandedDiffs.has(id) || state.bodyOpen.has(id), performance.now())
      }
    }
  }
}

export function foldEpoch(cardId: CardId) {
  return cards.get(cardId)?.reveal
}

export function commitFoldBatch(cardId: CardId, generation: number, ids: readonly NodeId[], reason: FoldChange['reason'], publish = true) {
  const state = cards.get(cardId)
  if (!state || state.reveal.epoch !== generation || !ids.length) return
  const view = foldViewport(cardId)
  if (reason === 'overflow' && view?.busy()) return
  view?.before({ epoch: generation, revision: ++state.revision, ownerIds: ids, reason })
  for (const id of ids) {
    const entry = state.reveal.entries.get(id)
    if (entry?.phase !== 'held') state.reveal.entries.delete(id)
    else if (reason === 'manual') entry.eligible = false
  }
  state.flat = null
  if (publish) notify(cardId)
  scheduleNearestDeadline()
}

function publishChanges(cardId: CardId, state: CardState, arrival = false) {
  state.flat = null
  const r = state.reveal
  if (r.entries.size && (state.expandedFolds.size || state.expandedActivity.size || state.expandedDiffs.size || state.bodyOpen.size)) {
    const size = r.entries.size
    recordManualState(state, snapshot(cardId))
    if (size !== r.entries.size) state.flat = null
  }
  const overflow = limitReady(r.entries)
  if (overflow.length) commitFoldBatch(cardId, r.epoch, overflow, 'overflow', false)
  else if (arrival && r.entries.size) {
    const view = foldViewport(cardId)
    if (view && !view.busy()) view.before({ reason: 'append', epoch: r.epoch, revision: ++state.revision, ownerIds: [] })
  }
  notify(cardId)
  scheduleNearestDeadline()
}

export function transcriptRows(cardId: CardId) {
  return snapshot(cardId)
}

export function resumeTranscriptView(cardId: CardId) {
  const state = cards.get(cardId)
  const view = foldViewport(cardId)
  if (!state || !view) return
  if (!view.busy()) view.before({ reason: 'append', epoch: state.reveal.epoch, revision: ++state.revision, ownerIds: [] })
  notify(cardId)
}

function promoteRemarks(state: CardState) {
  const r = state.reveal
  if (r.texts.size === 0) return
  const parents = new Set<string>()
  for (const id of [...r.texts.keys()]) {
    const item = state.byId.get(id)
    if (item) parents.add(item.parent ?? ROOT)
    else r.texts.delete(id)
  }
  for (const parent of parents) {
    const settled = (state.children.get(parent) ?? []).filter(
      (id) => !droppable(state, id) && state.byId.get(id)?.node.kind !== 'queued_message',
    )
    const ids = withoutOwned(settled, imagesByMessage(settled, state.byId))
    const { mid } = talkPlaces(ids, state.byId, state.children)
    for (const id of ids) {
      const shown = r.texts.get(id)
      if (shown === undefined || !mid.has(id)) continue
      r.entries.set(id, {
        phase: 'held', remainingMs: 0, runningSince: null, readyOrder: 0, entered: shown,
        blockers: new Set(), epoch: r.epoch, eligible: true, diff: false, remark: true,
      })
      r.texts.delete(id)
    }
  }
  for (const id of r.texts.keys()) r.texts.set(id, true)
}

function flush() {
  scheduled = false
  const batch = new Map(pending)
  pending.clear()
  for (const [cardId, batches] of batch) {
    const state = cards.get(cardId)
    if (!state) continue
    let changed = false
    let pendingSince: number | null = null
    const presented = new Set([...state.reveal.entries].filter(([, entry]) => entry.phase !== 'held').map(([id]) => id))
    const claimed: [SentEcho, NodeId][] = []
    batches.forEach(({ nodes, source, epoch, at }, index) => {
      if (epoch === state.reveal.epoch) for (const node of nodes) {
        const old = state.byId.get(node.id)
        if (old?.node.kind === 'tool_call' && old.node.status !== 'pending' &&
          node.node.kind === 'tool_call' && node.node.status === 'pending') continue
        const echo = claimSentEcho(cardId, node, old)
        if (echo) claimed.push([echo, node.id])
        upsert(state, node)
        reconcileReveal(state, node, old, source)
        pendingSince ??= at
        changed = true
      }
      const next = batches[index + 1]
      if (pendingSince === null || (next && next.at - pendingSince < ARRIVAL_SPAN_MS)) return
      pendingSince = null
      withdrawalOf(cardId, state.byId)
      promoteRemarks(state)
      resolveHeld(state, at)
    })
    if (!changed) continue
    swapSentEchoes(state, claimed, batches)
    state.subagents = null
    state.todos = null
    state.rewindTargets = null
    for (const [id, entry] of state.reveal.entries) {
      let parent = state.byId.get(id)?.parent
      if (!parent) continue
      const seen = new Set<NodeId>()
      while (parent && !seen.has(parent)) {
        seen.add(parent)
        const ancestor = state.byId.get(parent)
        if (!ancestor || ancestor.node.kind === 'tool_call' || ancestor.node.kind === 'subagent') {
          if (entry.phase !== 'held') state.reveal.entries.delete(id)
          else entry.eligible = false
          break
        }
        parent = ancestor.parent
      }
    }
    const now = performance.now()
    const late = [...state.reveal.entries].filter(([id, entry]) => !presented.has(id) && dueAt(entry) <= now).map(([id]) => id)
    commitFoldBatch(cardId, state.reveal.epoch, late, 'expired', false)
    publishChanges(cardId, state, batches.some(batch => batch.source === 'stream'))
  }
}

function schedule() {
  if (scheduled) {
    return
  }
  scheduled = true
  // jsdom やテスト環境で rAF が無い場合もあるので、無ければ即座に反映する
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(flush)
  } else {
    scheduled = false
    flush()
  }
}

/** サーバからの `transcript_append` を取り込む。 */
export function appendNodes(cardId: CardId, received: TreeNode[], delivery?: Pick<Batch, 'source' | 'epoch'>) {
  const nodes = readableNodes(received)
  if (!nodes.length) return
  const state = delivery ? cards.get(cardId) : stateOf(cardId)
  if (!state || (delivery && state.reveal.epoch !== delivery.epoch)) return
  const batch: Batch = { nodes, source: delivery?.source ?? 'snapshot', epoch: state.reveal.epoch, at: performance.now() }
  const queued = pending.get(cardId)
  if (queued) queued.push(batch)
  else pending.set(cardId, [batch])
  schedule()
}

export function suspendTranscript(cardId: CardId) {
  const state = cards.get(cardId)
  if (!state) return
  const previous = state.reveal
  const queued = pending.get(cardId)
  pending.delete(cardId)
  state.reveal = newFoldEpoch(++epoch, previous.maxTs)
  if (queued) {
    const ids = new Set<NodeId>()
    for (const batch of queued) for (const node of batch.nodes) {
      ids.add(node.id)
      if (Number.isFinite(node.ts)) state.reveal.maxTs = Math.max(state.reveal.maxTs, node.ts)
    }
    state.reveal.previousIds = ids
  }
  disposeEpoch(cardId)
  if (previous.entries.size) {
    state.flat = null
    notify(cardId)
  }
}

export function resetTranscript(cardId: CardId) {
  pending.delete(cardId)
  cards.delete(cardId)
  rewindKept.delete(cardId)
  pendingRewound.delete(cardId)
  phaseOverrides.delete(cardId)
  disposeEpoch(cardId)
  // 送った控えはつなぎ直しでも残すので、行の器を作り直す
  if (sentEchoesOf(cardId).length > 0) stateOf(cardId)
  notify(cardId)
}

export function beginTranscriptEpoch(cardId: CardId, watermark?: number, switching = false, activity = 0) {
  const prior = switching ? cards.get(cardId) : undefined
  const previousIds = prior ? new Set([...prior.byId.keys(), ...(prior.reveal.previousIds ?? [])]) : undefined
  let lower = Math.max(watermark || 0, prior?.reveal.maxTs ?? 0, switching ? activity || 0 : 0)
  if (prior) {
    for (const batch of pending.get(cardId) ?? []) for (const item of batch.nodes) {
      previousIds?.add(item.id)
      if (Number.isFinite(item.ts)) lower = Math.max(lower, item.ts)
    }
  }
  resetTranscript(cardId)
  const r = stateOf(cardId).reveal
  r.watermark = r.maxTs = lower
  r.previousIds = previousIds
  r.uncertain = lower === 0 && switching
  return r.epoch
}

export function updateFoldStatus(cardId: CardId, status: SessionStatus, active: number) {
  const state = cards.get(cardId)
  if (!state) return
  const ended = status.kind === 'ended'
  if (state.ended !== ended) {
    state.ended = ended
    state.subagents = null
    state.flat = null
    notify(cardId)
  }
  const r = state.reveal
  if (r.status?.kind === status.kind && r.active === active) return
  if (r.status?.kind === 'waiting_input' && status.kind === 'working') r.uncertain = false
  r.status = status
  r.active = active
  if (r.entries.size) {
    resolveHeld(state)
    publishChanges(cardId, state)
  }
}

export function toggleNode(cardId: CardId, nodeId: NodeId) {
  const state = stateOf(cardId)
  if (state.expanded.has(nodeId)) {
    state.expanded.delete(nodeId)
  } else {
    state.expanded.add(nodeId)
  }
  state.flat = null
  notify(cardId)
}

/**
 * 本文の開け閉めを切り替える。
 *
 * [`toggleNode`] とは**別の操作**である。開け閉めの記号が担うのは「まだ出していないもの（＝子）を
 * 出すこと」で、こちらは「切ってある本文を全部読むこと」。同じ操作にまとめると、
 * ツールを何本も呼んだターンを畳んで会話だけ追う、という読み方ができなくなる。
 */
export function toggleBody(cardId: CardId, nodeId: NodeId) {
  const state = stateOf(cardId)
  if (state.bodyOpen.has(nodeId)) {
    state.bodyOpen.delete(nodeId)
  } else {
    state.bodyOpen.add(nodeId)
  }
  state.flat = null
  notify(cardId)
}

/**
 * 打ったスラッシュコマンドの中身（実ファイル）の開け閉めを切り替える
 * （`人が打っていないものを、人の発言として出さない` 設計§11）。
 *
 * [`toggleBody`] とは**別の集合**を使う。あちらは既に届いている本文を全部出すことで、
 * こちらは**まだ手元に無いファイルを取りに行く**こと——同じ旗にすると、続きを読んだ
 * だけでディスクを読みに行く。
 */
export function toggleCommand(cardId: CardId, nodeId: NodeId) {
  const state = stateOf(cardId)
  if (state.commandOpen.has(nodeId)) {
    state.commandOpen.delete(nodeId)
  } else {
    state.commandOpen.add(nodeId)
  }
  state.flat = null
  notify(cardId)
}

/**
 * 「生の JSON」の開け閉めを切り替える（構造化ビューの展開表示を整えるイシュー）。
 *
 * **行が画面外へ出ても開いたままにする。** 仮想化で DOM が消えるので、部品の
 * `useState` や `<details>` の状態では失われる（`ToolCallBody` が畳みをやめたのと
 * 同じ理由）。[`toggleBody`] とは別の集合——あちらは本文、こちらは記録そのもの。
 */
export function toggleRaw(cardId: CardId, nodeId: NodeId) {
  const state = stateOf(cardId)
  if (state.rawOpen.has(nodeId)) {
    state.rawOpen.delete(nodeId)
  } else {
    state.rawOpen.add(nodeId)
  }
  state.flat = null
  notify(cardId)
}

/**
 * まとめ行の開け閉めを切り替える。
 *
 * [`toggleNode`] とは**別の集合**を使う（設計§2-5）。あちらの鍵は実ノードのID、こちらは
 * 合成ID（[`ACTIVITY_ROW_PREFIX`]）で、意味が違うものを同じ `Set` へ入れない。
 */
export function toggleActivity(cardId: CardId, rowId: string) {
  const state = stateOf(cardId)
  if (state.expandedActivity.has(rowId)) {
    state.expandedActivity.delete(rowId)
  } else {
    state.expandedActivity.add(rowId)
    // 中身がサブエージェントの呼び出し1件だけなら、その中身まで一緒に開く
    const row = snapshot(cardId).find((one) => one.id === rowId)
    const only = row?.kind === 'activity' && row.members.length === 1 ? row.members[0]! : undefined
    if (only !== undefined && startsAgent(state, only)) {
      state.expanded.add(only)
    }
  }
  state.flat = null
  notify(cardId)
}

function startsAgent(state: CardState, id: NodeId): boolean {
  return state.byId.get(id)?.node.kind === 'tool_call' &&
    (state.children.get(id) ?? []).some((child) => state.byId.get(child)?.node.kind === 'subagent')
}

/** サブエージェントのカードの「入力・結果」の開け閉めを切り替える。 */
export function toggleAgentDetail(cardId: CardId, ownerId: NodeId) {
  const state = stateOf(cardId)
  if (state.detailOpen.has(ownerId)) {
    state.detailOpen.delete(ownerId)
  } else {
    state.detailOpen.add(ownerId)
  }
  state.flat = null
  notify(cardId)
}

/** 巻き戻し前の枝を開け閉めする。 */
export function toggleRewound(cardId: CardId) {
  const state = stateOf(cardId)
  state.showRewound = !state.showRewound
  state.flat = null
  notify(cardId)
}

/**
 * 畳みの一行の開け閉めを切り替える（設計§3）。
 *
 * **開くと、しまった中身をしまう前と同じ部品で並べる。** 閉じると完了分は直ちに
 * 要約へ戻り、終了待ちだけが外に残る。展開の記憶はカードごとで、仮想化で行が
 * 消えても保つ（[`CardState.expandedFolds`]）。
 */
export function toggleFold(cardId: CardId, foldId: string) {
  const state = stateOf(cardId)
  commitFoldBatch(cardId, state.reveal.epoch, state.foldOwners.get(foldId) ?? [], 'manual', false)
  const insides = state.foldInsides.get(foldId)
  if (state.expandedFolds.has(foldId)) {
    state.expandedFolds.delete(foldId)
    for (const inside of insides ?? []) state.expandedFolds.delete(inside)
  } else {
    state.expandedFolds.add(foldId)
    if (insides?.length === 1) state.expandedFolds.add(insides[0]!)
  }
  state.flat = null
  notify(cardId)
}

/**
 * 差分の全文を開け閉めする（設計§7）。
 *
 * **ツールの詳細（[`toggleNode`]）とは別の操作。** こちらは「行を開かずに見せている
 * 差分を、全部読む」こと。同じ旗にすると、差分を全部読んだだけでツールの入力と結果まで
 * 開くことになる。
 */
export function toggleDiff(cardId: CardId, nodeId: NodeId) {
  const state = stateOf(cardId)
  if (state.expandedDiffs.has(nodeId)) {
    state.expandedDiffs.delete(nodeId)
  } else {
    state.expandedDiffs.add(nodeId)
  }
  state.flat = null
  notify(cardId)
}

/** テストの後始末用。ストアがモジュール単位で生き残るので、明示的に畳む。 */
export function clearAllTranscripts() {
  const ids = [...cards.keys()]
  cards.clear()
  rewindKept.clear()
  pendingRewound.clear()
  for (const id of ids) disposeEpoch(id)
  pending.clear()
  phaseOverrides.clear()
  clearWithdrawals()
  resetSentEchoes()
  scheduled = false
}

const EMPTY: FlatRow[] = []

function snapshot(cardId: CardId): FlatRow[] {
  const state = cards.get(cardId)
  if (!state) {
    // 同じ配列を返し続けないと useSyncExternalStore が無限ループする
    return EMPTY
  }
  if (!state.flat) {
    state.flat = flatten(state, cardId)
  }
  return state.flat
}

/**
 * 畳みのID → 元ノードIDの対応（設計§10 の `buildFoldRuns`）。
 *
 * 組み立てのたびに作り直した写しを返す。**演出が、しまった中身も含めて保護対象を
 * 引くため**に使う。呼ぶと、まだ作っていなければ行の並びを作る（読み取りだけ）。
 */
export function buildFoldRuns(cardId: CardId): Map<string, NodeId[]> {
  snapshot(cardId)
  const state = cards.get(cardId)
  return new Map(state ? state.foldOwners : [])
}

const NO_SPANS: readonly FoldSpan[] = []

export function foldSpansOf(cardId: CardId): readonly FoldSpan[] {
  snapshot(cardId)
  return cards.get(cardId)?.foldSpans ?? NO_SPANS
}

const NO_PANES: readonly PaneSpan[] = []

/** いちばん外の面の一覧。入れ子の面は、それぞれの `panes` が持つ。 */
export function panesOf(cardId: CardId): readonly PaneSpan[] {
  snapshot(cardId)
  return cards.get(cardId)?.panes ?? NO_PANES
}

function subscribe(cardId: CardId, listener: () => void): () => void {
  let set = listeners.get(cardId)
  if (!set) {
    set = new Set()
    listeners.set(cardId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) {
      listeners.delete(cardId)
    }
  }
}

/** いまの行の並びを取る（購読しない読み取り）。 */
export function getRows(cardId: CardId): FlatRow[] {
  return snapshot(cardId)
}

const NO_SUBAGENTS: SubagentEntry[] = []

function subagentsOf(cardId: CardId): SubagentEntry[] {
  const state = cards.get(cardId)
  if (!state) {
    return NO_SUBAGENTS
  }
  if (state.subagents === null) {
    const next = deriveSubagents(state.byId, state.children, { roster: state.roster, ended: state.ended })
    state.subagents = next.length === 0 ? NO_SUBAGENTS : next
  }
  return state.subagents
}

export function getSubagents(cardId: CardId): SubagentEntry[] {
  return subagentsOf(cardId)
}

export function useSubagents(cardId: CardId): SubagentEntry[] {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => subagentsOf(cardId),
    () => NO_SUBAGENTS,
  )
}

export async function loadSubagentRoster(cardId: CardId): Promise<void> {
  const state = cards.get(cardId)
  if (!state) {
    return
  }
  const generation = state.reveal.epoch
  const rows = await fetchSubagentRoster(cardId)
  if (!rows || cards.get(cardId) !== state || state.reveal.epoch !== generation) {
    return
  }
  state.roster = new Map(rows.map((row) => [row.id, row]))
  state.subagents = null
  notify(cardId)
}

export function useTranscriptBirth(cardId: CardId): number {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => cards.get(cardId)?.born ?? 0,
    () => 0,
  )
}

function ownToolCount(state: CardState, rootId: NodeId): number {
  let count = 0
  const stack = [...(state.children.get(rootId) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop() as NodeId
    const item = state.byId.get(id)
    if (item?.node.kind === 'subagent') {
      continue
    }
    if (item && (item.node.kind === 'tool_call' || isReportRow(item))) {
      count += 1
    }
    for (const kid of state.children.get(id) ?? []) {
      stack.push(kid)
    }
  }
  return count
}

export function subagentNeedsDetail(cardId: CardId, nodeId: NodeId): boolean {
  const state = cards.get(cardId)
  if (!state) {
    return false
  }
  const row = state.byId.get(nodeId)
  if (!row || (row.parent !== null && !state.byId.has(row.parent))) {
    return true
  }
  const progress = row.node.kind === 'subagent' ? row.node.progress : null
  return !!progress && ownToolCount(state, nodeId) < progress.tool_count
}

export function useSubagentNeedsDetail(cardId: CardId, nodeId: NodeId | null): boolean {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => nodeId !== null && subagentNeedsDetail(cardId, nodeId),
    () => false,
  )
}

const ASKING: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode'])

function subagentAround(cardId: CardId, item: TreeNode): NodeId | null {
  const state = cards.get(cardId)
  const seen = new Set<NodeId>()
  let parent = item.parent
  while (parent !== null && state && !seen.has(parent)) {
    seen.add(parent)
    const up = state.byId.get(parent)
    if (!up) break
    if (up.node.kind === 'subagent') return up.id
    parent = up.parent
  }
  return isSubagentView(cardId) ? cardId.slice(cardId.indexOf('|') + 1) : null
}

/** 結果待ちの道具・走っている子が、いま本当に動いているか。サブエージェントの中は本人の状態で決める。 */
type Owner = Pick<SessionMeta, 'status' | 'agent_connected'> | undefined

function isRunningNow(cardId: CardId, nodeId: NodeId, session: Owner): boolean {
  const item = cards.get(cardId)?.byId.get(nodeId)
  const kind = session?.status.kind
  if (!item || !session?.agent_connected || kind === 'waiting_permission' || kind === 'ended') return false
  const running = (id: NodeId) => subagentsOf(ownerCardOf(cardId)).some((entry) => entry.id === id && entry.running)
  if (item.node.kind === 'subagent') return isMovingSession(session) && running(item.id)
  if (item.node.kind !== 'tool_call' || item.node.status !== 'pending' || ASKING.has(item.node.name)) return false
  const around = subagentAround(cardId, item)
  return around === null ? isMovingSession(session) : running(around)
}

function runsWithin(cardId: CardId, nodeId: NodeId, session: Owner): boolean {
  const state = cards.get(cardId)
  const stack = [nodeId]
  const seen = new Set<NodeId>()
  while (stack.length > 0) {
    const id = stack.pop() as NodeId
    if (seen.has(id)) continue
    seen.add(id)
    if (isRunningNow(cardId, id, session)) return true
    stack.push(...(state?.children.get(id) ?? []))
  }
  return false
}

export function useRunningNow(
  cardId: CardId,
  ids: readonly NodeId[],
  session: Owner,
  within = false,
): boolean {
  const owner = ownerCardOf(cardId)
  return useSyncExternalStore(
    (listener) => {
      const stops = [subscribe(cardId, listener), ...(owner === cardId ? [] : [subscribe(owner, listener)])]
      return () => stops.forEach((stop) => stop())
    },
    () => ids.some((id) => (within ? runsWithin : isRunningNow)(cardId, id, session)),
    () => false,
  )
}

export function useRunningSubagentCount(cardId: CardId): number {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => subagentsOf(cardId).filter((entry) => entry.running).length,
    () => 0,
  )
}

const NO_TODOS: TodoSummary = { items: [], done: 0, updating: 0, current: null }

function insideSubagent(state: CardState, item: TreeNode): boolean {
  const seen = new Set<NodeId>()
  let parent = item.parent
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent)
    const up = state.byId.get(parent)
    if (!up) {
      return false
    }
    if (up.node.kind === 'subagent') {
      return true
    }
    parent = up.parent
  }
  return false
}

function todosOf(cardId: CardId): TodoSummary {
  const state = cards.get(cardId)
  if (!state) {
    return NO_TODOS
  }
  if (state.todos === null) {
    const calls = []
    for (const item of state.byId.values()) {
      if (isTodoCall(item.node) && !insideSubagent(state, item)) {
        calls.push(item.node)
      }
    }
    state.todos = calls.length === 0 ? NO_TODOS : summarizeTodos(calls)
  }
  return state.todos
}

export function getTodos(cardId: CardId): TodoSummary {
  return todosOf(cardId)
}

const NO_REWIND_TARGETS: ReadonlyMap<NodeId, RewindTargetInfo> = new Map()

function sameTargetInfo(a: RewindTargetInfo, b: RewindTargetInfo): boolean {
  return (
    a.nodeId === b.nodeId &&
    a.hasEdits === b.hasEdits &&
    a.hasPendingEdits === b.hasPendingEdits &&
    a.text === b.text &&
    a.target.nth_from_latest === b.target.nth_from_latest &&
    a.target.text_head === b.target.text_head &&
    a.target.same_text_after === b.target.same_text_after &&
    a.editedFiles.length === b.editedFiles.length &&
    a.editedFiles.every((path, index) => path === b.editedFiles[index])
  )
}

function rewindTargetsOf(cardId: CardId): ReadonlyMap<NodeId, RewindTargetInfo> {
  const state = cards.get(cardId)
  if (!state) {
    return NO_REWIND_TARGETS
  }
  if (state.rewindTargets === null) {
    const waiting = pendingRewound.get(cardId)
    if (waiting) {
      for (const item of state.byId.values()) {
        if (isHumanPrompt(item) && !waiting.seen.has(item.id)) {
          pendingRewound.delete(cardId)
          break
        }
      }
    }
    const fresh = computeRewindTargets({
      byId: state.byId,
      rewound: rewoundOf(cardId, state.byId),
      pendingRewound: pendingRewound.get(cardId)?.hidden,
    })
    const kept = new Map<NodeId, RewindTargetInfo>()
    for (const [id, info] of fresh) {
      const before = rewindKept.get(cardId)?.get(id)
      kept.set(id, before && sameTargetInfo(before, info) ? before : info)
    }
    rewindKept.set(cardId, kept)
    state.rewindTargets = kept
  }
  return state.rewindTargets
}

const rewindKept = new Map<CardId, Map<NodeId, RewindTargetInfo>>()

const pendingRewound = new Map<
  CardId,
  { hidden: ReadonlySet<NodeId>; seen: ReadonlySet<NodeId> }
>()

export function markRewoundPending(cardId: CardId, fromNodeId: NodeId) {
  const state = cards.get(cardId)
  if (!state) {
    return
  }
  const ids = [...rewindTargetsOf(cardId).keys()]
  withdrawFrom(cardId, fromNodeId)
  const start = ids.indexOf(fromNodeId)
  if (start < 0) {
    return
  }
  const hidden = new Set<NodeId>([...(pendingRewound.get(cardId)?.hidden ?? []), ...ids.slice(start)])
  const seen = new Set<NodeId>()
  for (const item of state.byId.values()) {
    if (isHumanPrompt(item)) {
      seen.add(item.id)
    }
  }
  pendingRewound.set(cardId, { hidden, seen })
  state.rewindTargets = null
  notify(cardId)
}

function rewoundOf(cardId: CardId, byId: ReadonlyMap<NodeId, TreeNode>): ReadonlySet<NodeId> {
  return rewoundIdsOf(byId, withdrawalOf(cardId, byId))
}

function withdrawFrom(cardId: CardId, from: NodeId) {
  const state = cards.get(cardId)
  if (!state || !markWithdrawn(cardId, state.byId, from)) {
    return
  }
  state.flat = null
  state.rewindTargets = null
  notify(cardId)
}

export function withdrawSent(cardId: CardId, text: string) {
  const state = cards.get(cardId)
  if (!state) {
    return
  }
  const from = sentPromptAwaitingReply(state.byId, text)
  if (from !== undefined) {
    withdrawFrom(cardId, from)
  }
}

export function getRewindTargets(cardId: CardId): ReadonlyMap<NodeId, RewindTargetInfo> {
  return rewindTargetsOf(cardId)
}

export function quotedRewindTarget(
  cardId: CardId,
  quote: string,
  ago: { seconds: number; unit: number } | null,
): RewindTargetInfo | undefined {
  const byId = cards.get(cardId)?.byId
  if (byId === undefined) {
    return undefined
  }
  const now = Date.now() / 1000
  const off = (info: RewindTargetInfo) =>
    ago === null ? 0 : Math.max(0, Math.abs(now - (byId.get(info.nodeId)?.ts ?? 0) - ago.seconds) - ago.unit)
  let found: RewindTargetInfo | undefined
  for (const info of rewindTargetsOf(cardId).values()) {
    if (quotes(quote, info.text) && (found === undefined || off(info) <= off(found))) {
      found = info
    }
  }
  return found
}

export function useRewindTarget(cardId: CardId, nodeId: NodeId): RewindTargetInfo | undefined {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => rewindTargetsOf(cardId).get(nodeId),
    () => undefined,
  )
}

const lastTodos = new Map<CardId, { signature: string; summary: TodoSummary }>()

function stableTodosOf(cardId: CardId): TodoSummary {
  const next = todosOf(cardId)
  if (next === NO_TODOS) {
    lastTodos.delete(cardId)
    return NO_TODOS
  }
  const signature = JSON.stringify(next.items)
  const kept = lastTodos.get(cardId)
  if (kept && kept.signature === signature) {
    return kept.summary
  }
  lastTodos.set(cardId, { signature, summary: next })
  return next
}

export function useTodos(cardId: CardId): TodoSummary {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => stableTodosOf(cardId),
    () => NO_TODOS,
  )
}

export const SUBAGENT_VIEW_PREFIX = '#subagent-view:'

export function subagentViewId(cardId: CardId, nodeId: NodeId): CardId {
  return `${SUBAGENT_VIEW_PREFIX}${cardId}|${nodeId}`
}

export function isSubagentView(id: CardId): boolean {
  return id.startsWith(SUBAGENT_VIEW_PREFIX)
}

export function ownerCardOf(id: CardId): CardId {
  if (!id.startsWith(SUBAGENT_VIEW_PREFIX)) {
    return id
  }
  const rest = id.slice(SUBAGENT_VIEW_PREFIX.length)
  return rest.slice(0, rest.indexOf('|'))
}

const NO_ROWS: readonly TreeNode[] = []

/** 同じ子の会話を開いている画面の数。0になるまで行を捨てない */
const subagentViewHolders = new Map<string, number>()

export function mountSubagentView(
  cardId: CardId,
  nodeId: NodeId,
  prompt: string | null = null,
  fetched: readonly TreeNode[] = NO_ROWS,
): () => void {
  const viewId = subagentViewId(cardId, nodeId)
  const older = new Map<NodeId, TreeNode>()
  const olderChildren = new Map<NodeId, NodeId[]>()
  for (const item of readableNodes([...fetched])) {
    older.set(item.id, item)
    if (item.parent !== null) {
      const siblings = olderChildren.get(item.parent)
      if (siblings) {
        siblings.push(item.id)
      } else {
        olderChildren.set(item.parent, [item.id])
      }
    }
  }
  let known = new Map<NodeId, TreeNode>()
  let source: CardState | undefined
  let started = false
  const childrenOf = (now: CardState | undefined, id: NodeId): NodeId[] => {
    const before = olderChildren.get(id)
    const live = now?.children.get(id)
    if (!before) {
      return live ?? []
    }
    return live ? [...new Set([...before, ...live])] : before
  }
  const sync = () => {
    const now = cards.get(cardId)
    if (!started || now !== source) {
      known = new Map()
      source = now
      started = true
      resetTranscript(viewId)
    }
    const fresh: TreeNode[] = []
    const stack = [...childrenOf(now, nodeId)].reverse()
    while (stack.length > 0) {
      const id = stack.pop() as NodeId
      const kids = childrenOf(now, id)
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        stack.push(kids[i])
      }
      const item = now?.byId.get(id) ?? older.get(id)
      if (!item || known.get(id) === item) {
        continue
      }
      known.set(id, item)
      if (item.parent === nodeId && item.node.kind === 'user_message' && item.node.text.trim() === prompt) {
        continue
      }
      fresh.push(item.parent === nodeId ? { ...item, parent: null } : item)
    }
    if (fresh.length > 0) {
      appendNodes(viewId, fresh)
    }
  }
  const stop = subscribe(cardId, sync)
  subagentViewHolders.set(viewId, (subagentViewHolders.get(viewId) ?? 0) + 1)
  sync()
  return () => {
    stop()
    const left = (subagentViewHolders.get(viewId) ?? 1) - 1
    if (left > 0) {
      subagentViewHolders.set(viewId, left)
      return
    }
    subagentViewHolders.delete(viewId)
    resetTranscript(viewId)
  }
}

export function queuedTexts(cardId: CardId): string[] {
  const state = cards.get(cardId)
  if (!state) {
    return []
  }
  const texts: string[] = []
  for (const item of state.byId.values()) {
    if (item.node.kind === 'queued_message' && !item.node.taken) {
      texts.push(item.node.text)
    }
  }
  return texts
}

function isAsked(state: CardState, id: string): boolean {
  const node = state.byId.get(id)?.node
  return node?.kind === 'queued_message' && !isMachine(node)
}

export function queuedItems(cardId: CardId): { id: string; text: string; images?: QueuedImage[] }[] {
  const state = cards.get(cardId)
  if (!state) {
    return []
  }
  const items: { id: string; text: string; images?: QueuedImage[] }[] = []
  for (const [id, item] of state.byId) {
    if (item.node.kind === 'queued_message' && !item.node.taken && !isMachine(item.node)) {
      items.push({ id, text: item.node.text, images: item.node.images })
    }
  }
  return items
}

export type QueuedEnd = 'read' | 'withdrawn' | undefined

export function takenQueuedIds(cardId: CardId): Map<string, QueuedEnd> {
  const state = cards.get(cardId)
  const taken = new Map<string, QueuedEnd>()
  if (!state) {
    return taken
  }
  for (const [id, item] of state.byId) {
    if (item.node.kind === 'queued_message' && item.node.taken) {
      taken.set(id, item.node.ended)
    }
  }
  return taken
}

export function onQueuedChange(cardId: CardId, listener: () => void): () => void {
  return subscribe(cardId, listener)
}

export function queuedTailIdOf(rows: readonly FlatRow[]): string | null {
  for (let at = rows.length - 1; at >= 0; at--) {
    const row = rows[at]!
    if (row.kind === 'queued-more') {
      if (row.asked) return row.id
      continue
    }
    if (row.id.startsWith(SENT_ECHO_PREFIX)) continue
    if (row.kind !== 'node' || row.node.kind !== 'queued_message') return null
    if (!isMachine(row.node)) return row.id
  }
  return null
}

export function useQueuedTail(cardId: CardId): string | null {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => {
      const tail = queuedTailIdOf(foldViewport(cardId)?.deferredRows?.() ?? snapshot(cardId))
      return tail !== null && queuedItems(cardId).length > 0 ? tail : null
    },
    () => null,
  )
}

/** 平らにした履歴を購読する。 */
export function useTranscript(cardId: CardId): FlatRow[] {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => foldViewport(cardId)?.deferredRows?.() ?? snapshot(cardId),
    () => EMPTY,
  )
}

export function useContextTranscript(cardId: CardId, enabled: boolean): FlatRow[] {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => enabled && cards.get(cardId)?.hasContextReport ? snapshot(cardId) : EMPTY,
    () => EMPTY,
  )
}

/** ノード1件を引く（差分表示などで中身が要るとき）。 */
export function getNode(cardId: CardId, nodeId: NodeId): TreeNode | undefined {
  return cards.get(cardId)?.byId.get(nodeId)
}

const NO_NODES: ReadonlyMap<NodeId, TreeNode> = new Map()

/** カードの全ノード（検索・変更ファイルの一覧が読む。書き換えない）。 */
export function getNodes(cardId: CardId): ReadonlyMap<NodeId, TreeNode> {
  return cards.get(cardId)?.byId ?? NO_NODES
}

/**
 * ノードの集まりが変わったことを知るための合図（中身は `getNodes` で読む）。
 *
 * `byId` はその場で書き換えられるので、`Map` 自身は変化の印にならない。行の並び（再計算のたびに
 * 作り直される配列）の参照を合図に使う。
 */
export function useNodesVersion(cardId: CardId): unknown {
  return useSyncExternalStore(
    (listener) => subscribe(cardId, listener),
    () => snapshot(cardId),
    () => EMPTY,
  )
}

export function humanPromptTexts(cardId: CardId): string[] {
  const state = cards.get(cardId)
  if (!state) {
    return []
  }
  const humans: { ts: number; text: string }[] = []
  const images = imagesByMessage([...state.byId.keys()], state.byId)
  for (const item of state.byId.values()) {
    if (item.node.kind !== 'user_message' || isMachine(item.node)) {
      continue
    }
    const text = item.node.command?.typed ?? item.node.text
    const own = sentMarkImages(text, imageNodesOf(images?.get(item.id), state.byId))
    humans.push({ ts: item.ts, text: withoutSentMarks(text, own) })
  }
  humans.sort((a, b) => a.ts - b.ts)
  return humans.map((one) => one.text)
}

export function sentImageNumbers(cardId: CardId, nodeId: NodeId): ReadonlyMap<number, number> {
  const state = cards.get(cardId)
  const node = state?.byId.get(nodeId)?.node
  if (!state || node?.kind !== 'user_message') {
    return new Map()
  }
  const images = imagesByMessage([...state.byId.keys()], state.byId)
  return sentMarkImages(node.command?.typed ?? node.text, imageNodesOf(images?.get(nodeId), state.byId))
}

/**
 * 送った文が**読まれる**まで見張る（取り消し 設計§4）。
 *
 * **「読まれた」＝その文の `user_message` が記録に現れたこと**である。ノードが出るのは
 * claude が読んで JSONL へ書いたときだけなので、これが「**もう取り消せない**」の合図に
 * なる。現れたら [`onSeen`] を1度だけ呼び、自分で外れる。返り値を呼べば途中で外せる。
 *
 * **時間で決めない。** CLI の取り消しが効くのは読み込まれる前だけで、その締切は
 * 機械の速さで動く。時間だけで区切ると、**締切を過ぎたのに窓が開いたまま**になり、
 * 取り消していないのに文が戻る——**画面が嘘をつく**。
 *
 * **見張り始めた時点で在るものは数えない。** 同じ文を二度送ることは普通にあり
 * （短い相槌ほど起きる）、数えると**前のぶんで即座に閉じて**この機能が効かなくなる。
 */
export function watchUserMessage(
  cardId: CardId,
  text: string,
  onSeen: () => void,
  images?: number,
): () => void {
  const 見張る前から在る = new Set<NodeId>()
  const state = cards.get(cardId)
  if (state) {
    for (const one of state.byId.values()) {
      if (one.node.kind === 'user_message' && sameSentText(one.node.text, text, images)) {
        見張る前から在る.add(one.id)
      }
    }
  }

  let 止める: (() => void) | null = null
  const 外す = () => {
    止める?.()
    止める = null
  }
  const 見る = () => {
    if (止める === null) {
      return
    }
    const now = cards.get(cardId)
    if (!now) {
      return
    }
    for (const one of now.byId.values()) {
      if (
        one.node.kind === 'user_message' &&
        sameSentText(one.node.text, text, images) &&
        !見張る前から在る.has(one.id)
      ) {
        外す()
        onSeen()
        return
      }
    }
  }
  止める = subscribe(cardId, 見る)
  return 外す
}
