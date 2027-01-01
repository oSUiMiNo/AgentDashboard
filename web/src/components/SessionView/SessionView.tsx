/**
 * セッション専用画面（設計§10）。
 *
 * 構造化ビュー（履歴のネスト表示）とターミナルビューをタブで切り替える。要件が言う
 * 「普段は構造化ビュー、対話的操作の瞬間だけターミナル」という使い分けにそのまま対応する。
 *
 * # 切り替えても作り直さない
 *
 * どちらのビューも**常にマウントしたまま**にして、非表示側は CSS で隠すだけにする。
 * ターミナルを外すと xterm のインスタンスとスクロールバックが消え、戻るたびに
 * 作り直しになる。構造化ビュー側も展開状態とスクロール位置を失う。
 *
 * 隠している間はターミナルの寸法が 0 になるが、`TerminalPane` の見張りは
 * 「大きさ 0 のときは採寸しない」ようにしてあるので、再表示で自動的に測り直される。
 *
 * 指示を送る [`Composer`] はタブの**外側**に常設する。構造化ビューを見ながら指示を出す、
 * というのが要件の使い方なので、送るたびにターミナルへ切り替えさせない。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { useLocation, useNavigate } from 'react-router'
import { sessionTarget } from '@/lib/annotationTarget'
import { Button } from '@/components/ui/button'
import {
  BranchGlyph,
  CloseGlyph,
  NoteGlyph,
  PencilGlyph,
  SearchGlyph,
  SubagentGlyph,
  TrashGlyph,
} from '@/components/ui/glyphs'
import { NoticeBell } from '@/components/NoticeBell/NoticeBell'
import { PowerButton } from '@/components/ui/power-button'
import { RunningRing } from '@/components/ui/RunningRing'
import { NicknameInput } from '@/components/SessionNickname/NicknameInput'
import { InputDock } from '@/components/InputDock/InputDock'
import { MemoPane } from '@/components/MemoPane/MemoPane'
import { ChangedFilesPicker, ChangedFilesViewer } from '@/components/ChangedFilesSheet/ChangedFilesSheet'
import { HistorySearch } from '@/components/HistorySearch/HistorySearch'
import { SubagentPicker, SubagentViewer } from '@/components/SubagentSheet/SubagentSheet'
import { TodoPanel } from '@/components/TodoPanel/TodoPanel'
import { EffortPicker } from '@/components/EffortPicker/EffortPicker'
import { ModelPicker } from '@/components/ModelPicker/ModelPicker'
import { PermissionModePicker } from '@/components/PermissionModePicker/PermissionModePicker'
import { TerminalPane } from '@/components/TerminalPane/TerminalPane'
import { TranscriptTree, type TranscriptJump } from '@/components/TranscriptTree/TranscriptTree'
import { SessionInfo } from '@/components/SessionView/SessionInfo'
import { useContextWindow } from '@/components/SessionView/useContextWindow'
import { tokenText } from '@/lib/sessionInfo'
import { dropDraft } from '@/lib/drafts'
import { useSnapToFile } from '@/lib/snapToFile'
import { RAIL_LABEL } from '@/lib/railPanes'
import { useActivePane } from '@/lib/useActivePane'
import { useRailPanes } from '@/lib/useRailPanes'
import { formatElapsed, formatScreenInterval } from '@/lib/time'
import {
  isEnded,
  isHookSilent,
  nicknameOf,
  送る名前,
  permissionModeLabel,
  permissionModeFace,
  reviveReason,
  reviveState,
  statusDetail,
  statusLabelOf,
  effectiveStatus,
  statusTone,
} from '@/lib/protocol'
import { FilesToggle } from '@/components/ProjectFiles/FilesToggle'
import { useFilesParts } from '@/components/ProjectFiles/useFilesParts'
import { useFilesPanel } from '@/lib/filesPanel'
import { projectDisplayName } from '@/lib/path'
import { backTargetFor, homeFor, projectPath, sessionPath } from '@/lib/routes'
import { hostOf } from '@/lib/reviveBudget'
import type { CardId, ContextUsage, SessionMeta } from '@/lib/protocol'
import { useNow } from '@/lib/sessions'
import { useGoHome, useHomeFor } from '@/lib/useHome'
import { useAuthStore } from '@/stores/auth'
import {
  liftBranchVeil,
  lowerBranchVeil,
  useBranching,
  useBranchVeilLifted,
  useCardError,
  useCardNotices,
  useReviving,
  useSessionCard,
} from '@/stores/sessions'
import { agentOf, useSettingsStore } from '@/stores/settings'
import { useProjects } from '@/stores/projects'
import { watchSessionOnScreen } from '@/stores/seenSessions'
import { useWsStore } from '@/stores/ws'
import { useRunningSubagentCount } from '@/stores/transcript'
import { revealNode } from '@/stores/historyReveal'
import { nextJumpNonce } from '@/lib/historySearch'
import { useNarrowViewport } from '@/lib/pointer'
import { SubagentSheetContext } from '@/lib/subagentSheetContext'
import { useStableCallback } from '@/lib/useStableCallback'

type View = 'transcript' | 'terminal'

interface Props {
  cardId: CardId
  /** 横並び表示（グループビュー）で使うときは幅を固定する */
  compact?: boolean
  /**
   * 中身（履歴・端末・入力欄）を作るか。**横並びの、まだ見えていない区画だけ `false`**
   * （`lib/useNearPanes.ts`。`DESIGN.md` §63）。器は同じ `<section>` のまま、中だけを
   * 軽い見出しにする。
   */
  body?: boolean
  /**
   * 掴み手（並べ替え設計§3-1・読み替え1）。**`session-ops` の `data-row="1"` の左端**へ
   * 置く——セッションに効く操作はそこに集まっている（`DESIGN.md` §39.2）。
   *
   * **単独のセッション専用画面には出さない。** 並べる相手が1本も無いので、押しても
   * 何も起きないものを置くと壊れているのと見分けが付かない。**置き場所は分岐させず、
   * 有無だけが変わる**（§39.3 が禁じているのは場所の分岐であって、有無ではない）。
   */
  handle?: ReactNode
  /** 落とし先を測るための `ref`。並びを持っている側（`GroupView`）が矩形を測る */
  rootRef?: (element: HTMLElement | null) => void
  /** いま浮かせているか */
  dragging?: boolean
  /** いま並べ替えている最中か。**並び全員に配る**（押しのけられる側も滑らせるため） */
  reordering?: boolean
}

const DOCK_GAP_PX = 8
const FLOAT_ROOM_GAP_PX = 6
const STACK_ROOM_GAP_PX = 20

export function SessionView({
  cardId,
  compact = false,
  body = true,
  handle,
  rootRef,
  dragging = false,
  reordering = false,
}: Props) {
  const kill = useWsStore((state) => state.kill)
  const archive = useWsStore((state) => state.archive)
  const revive = useWsStore((state) => state.revive)
  const branch = useWsStore((state) => state.branch)
  const reviving = useReviving(cardId)
  // 枝分かれの進行中（ブランチ設計§7-4）。**早期 return より前で呼ぶ**——
  // カードが一瞬消える瞬間があるので、`session` を待つとフックの数が回ごとに変わる
  const branching = useBranching(cardId)
  const 待つ間は幕を外す = useBranchVeilLifted(cardId)
  const cardError = useCardError(cardId)
  const notices = useCardNotices(cardId)
  const agents = useSettingsStore((state) => state.settings.agents)
  // 復旧中の明滅を止めるのに要る。**印だけを出し、止める分岐は CSS 側に置く**
  // （小窓と同じ作法。設計§15-5）
  const quiet = useSettingsStore((state) => state.settings.motion_quiet)
  // 外したカードの書きかけを忘れるのに要る。**下書きの鍵はアカウントごと**
  const account = useAuthStore((state) => state.auth.account)
  // 中身は自分で購読する。横並びのとき、隣のセッションの状態変化で作り直されないため
  const session = useSessionCard(cardId)
  // 名前の番号は**一覧ぜんぶ**を見て決まる（同じ名前が複数あるときだけ付く）
  const projects = useProjects()
  const setNickname = useWsStore((state) => state.setNickname)
  /*
    **名前を書き換えている最中か**（名前付け設計§9-5）。`null` は「編集していない」。

    小窓（`SessionTile`）と同じ持ち方にしてある。**手元の表示は書き換えない**——
    確定してもサーバの `session_upsert` が戻るまで名前は変わらない。
  */
  const [draft, setDraft] = useState<string | null>(null)
  /** メモの面を開いているか（メモ設計§6-5）。**両方の画面で同じように効く。** */
  const [メモを開いている, setメモを開いている] = useState(false)
  const [開いている一覧, set開いている一覧] = useState<'subagent' | 'changed' | null>(null)
  const [開いているサブエージェント, set開いているサブエージェント] = useState<string | null>(null)
  const [戻り先, set戻り先] = useState<string[]>([])
  const [中身の検索を開いている, set中身の検索を開いている] = useState(false)
  const [中身の検索の合図, set中身の検索の合図] = useState(0)
  const 狭い画面 = useNarrowViewport()
  const 情報の群を別の行へ = !compact && 狭い画面
  const [開いている変更ファイル, set開いている変更ファイル] = useState<string | null>(null)
  const [検索を開いている, set検索を開いている] = useState(false)
  const [検索の合図, set検索の合図] = useState(0)
  const [検索の枠の高さ, set検索の枠の高さ] = useState(0)
  const [跳ぶ先, set跳ぶ先] = useState<TranscriptJump | null>(null)
  const 履歴の枠 = useRef<HTMLDivElement>(null)
  const 履歴の区画 = useRef<HTMLDivElement>(null)
  const 検索の入口 = useRef<HTMLButtonElement>(null)
  const 情報の入口 = useRef<HTMLButtonElement>(null)
  const 実行中のサブエージェント = useRunningSubagentCount(cardId)
  const サブエージェントの入口 = useRef<HTMLButtonElement>(null)
  const メモの入口 = useRef<HTMLButtonElement>(null)
  // 履歴が主役。**横並びも同じ**（「PJT専用画面の既定を構造化ビューにする」。2026-11-30 に
  // 横並びだけターミナルで始まる分け方をやめた）。ターミナルはスイッチ1つで見られる
  const [view, setView] = useState<View>('transcript')
  const 履歴を見せている = view === 'transcript'
  const 中身を開いている = 開いているサブエージェント !== null || 開いている変更ファイル !== null
  const 中身が覆っている = 履歴を見せている && 中身を開いている
  const サブエージェントを選ぶ = (nodeId: string, 次の戻り先: string[] = []) => {
    set中身の検索を開いている(false)
    set戻り先(次の戻り先)
    set開いているサブエージェント(nodeId)
  }
  // 履歴の行が context で受け取るので、同一性を保つ。描画ごとに作り直すと、
  // 区画が描き直されるたびに全部の行がマークダウンを読み直す
  const サブエージェントを見る = useStableCallback((nodeId: string) => {
    set開いている一覧(null)
    set開いている変更ファイル(null)
    サブエージェントを選ぶ(nodeId)
  })
  const 中身の中を探している = 開いているサブエージェント !== null && 中身の検索を開いている && 履歴を見せている
  const 中身の中を探す = () => {
    setView('transcript')
    set中身の検索を開いている(true)
    set中身の検索の合図((前) => 前 + 1)
  }
  const 変更ファイルを見る = (path: string) => {
    set開いている一覧(null)
    set開いているサブエージェント(null)
    set開いている変更ファイル(path)
  }
  const 一覧を開け閉めする = (kind: 'subagent' | 'changed', open: boolean) => {
    set開いている一覧((now) => (open ? kind : now === kind ? null : now))
    if (open) {
      setView('transcript')
    }
  }
  // PJT 専用画面と**同じ部品・同じ経路**（設計§28）。開閉の記憶も共有する
  const [filesOpen, toggleFiles] = useFilesPanel()
  // ✕ の行き先（設計§7）。**履歴の件数では判定しない**——判断そのものは
  // `backTargetFor` が持ち、ここは鍵を渡して結果に従うだけ
  const navigate = useNavigate()
  const location = useLocation()
  // ファイルのパネルと、PJT 専用画面へのリンクの**両方**で使う。同じ意味の式を
  // 2通りの綴りで置くと、片方だけ直す余地が残る
  const host = hostOf(session?.agent_id)
  const homeOrNull = useHomeFor(host, session?.project)
  const goHome = useGoHome(homeOrNull)
  const home = homeOrNull ?? homeFor('project')
  const 題の的 = useRef<HTMLHeadingElement>(null)
  const { sidebar, column, 選んだ回数 } = useFilesParts({
    host,
    project: session?.project ?? '',
    open: filesOpen,
    onToggle: toggleFiles,
    sessionBeside: true,
    menuAnchor: 題の的,
  })
  const railRef = useRef<HTMLDivElement>(null)
  useSnapToFile(railRef, 選んだ回数)

  /**
   * **構造化ビューでは、入力欄を本文の上に浮かせる**（利用者の指定・2026-12-02。手本は
   * ChatGPT のスマホアプリ）。端末では浮かせない——端末は最上部の行が読む対象で、
   * 重ねると隠れる。メモを開いている間も浮かせない（メモは入力欄の上に出る面なので
   * 重なる）。
   *
   * **操作の行は浮かせない**（2026-12-02 に一度やって戻した）。浮かせると本文の
   * 最上部の帯が押せる面に覆われ、**本文をドラッグで選べなくなる**（通し試験
   * `本文を選んでも、行が開いてしまわない` が落ちた）。上の行の操作は、今までどおり
   * 場所を取る。
   */
  const 浮かせる = view === 'transcript' && !メモを開いている

  /*
    **浮かせた入力欄の高さを、履歴の末尾の余白（`--dock-h`）へ写す。** これが無いと、
    いちばん読みたい最新の行が入力欄の裏に入る。高さは入力欄が伸びるたびに変わるので、
    ResizeObserver で追随する。
  */
  const dockLayerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const dock = dockLayerRef.current
    const 列 = dock?.parentElement
    if (!dock || !列) return
    /*
      **浮かせていないときは 0 にする。** 端末・メモを開いている間も入力欄は流れの中に
      居るので、`--dock-h` を残すと、履歴の末尾に**二重の余白**（流れの入力欄＋予約）が
      できる。メモを開いたまま履歴を読むとき、最後の行が不必要に上へ浮く。
    */
    if (!浮かせる) {
      列.style.setProperty('--dock-h', '0px')
      return
    }
    const 履歴 = () => [...列.querySelectorAll<HTMLElement>('[data-testid="transcript-tree"]')]
    const 写す = () => {
      const 面たち = 履歴()
      /*
        **高さが変わる前に「末尾に居たか」を読む。** 入力欄が伸びた後も末尾に居たい
        利用者を、**伸びたぶん裏へ隠さない**（要件の「⚠ 最重要」）。上を読んでいる
        人（末尾から離れている人）は引き戻さない。
      */
      const 末尾に居た面 = 面たち.filter((面) => 面.scrollTop + 面.clientHeight >= 面.scrollHeight - 80)
      列.style.setProperty('--dock-h', `${dock.offsetHeight}px`)
      for (const 面 of 末尾に居た面) 面.scrollTop = 面.scrollHeight
    }
    写す()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(写す)
    observer.observe(dock)
    return () => observer.disconnect()
  }, [浮かせる, body])

  useLayoutEffect(() => {
    const dock = dockLayerRef.current
    const 列 = dock?.parentElement
    if (!dock || !列) return
    const 測る = () => {
      const 札 = dock.querySelector<HTMLElement>('.decision-card')
      const 操作 = 列.querySelector<HTMLElement>(':scope > [data-testid="session-ops"]')
      const メモ = 列.querySelector<HTMLElement>(':scope > [data-dock-beside]')
      const 上 = 操作 ? 操作.offsetTop + 操作.offsetHeight : 0
      const 空き = 浮かせる ? FLOAT_ROOM_GAP_PX : STACK_ROOM_GAP_PX
      const 札のほか = 札 ? dock.offsetHeight - 札.offsetHeight : dock.offsetHeight + DOCK_GAP_PX
      列.style.setProperty('--dock-room', `${Math.max(0, 列.clientHeight - 上 - 空き - (メモ?.offsetHeight ?? 0) - 札のほか)}px`)
    }
    測る()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(測る)
    observer.observe(dock)
    observer.observe(列)
    const 操作の行 = 列.querySelector(':scope > [data-testid="session-ops"]')
    if (操作の行) observer.observe(操作の行)
    return () => observer.disconnect()
  }, [浮かせる, body])

  const 作業中 = session?.status.kind === 'working' || session?.status.kind === 'stalled'
  useEffect(() => {
    if (待つ間は幕を外す && !作業中) {
      lowerBranchVeil(cardId)
    }
  }, [待つ間は幕を外す, 作業中, cardId])

  // 画面に出ている間は「見た」（`stores/seenSessions`）。裏の PJT タブでは effect が
  // 畳まれるので、数から外れる
  const 面 = useRef<HTMLElement | null>(null)
  const 面を控える = useCallback(
    (element: HTMLElement | null) => {
      面.current = element
      rootRef?.(element)
    },
    [rootRef],
  )
  const 面がある = session !== undefined
  useEffect(() => {
    if (面がある && 面.current !== null) {
      return watchSessionOnScreen(cardId, 面.current)
    }
  }, [cardId, 面がある])

  if (!session) {
    // 消えた直後の一瞬。単独表示のときは呼び出し側が「見つかりません」を出す
    return null
  }

  // 起こし直せるか（復旧設計§3-2）。**この画面には「接続断」の表示そのものが無い**
  // ので、このボタンがその合図を兼ねる
  const セッション名 = nicknameOf(session)
  const revivable = reviveState(session, agentOf(agents, session.agent_id))
  const reviveWhy = reviveReason(revivable)
  // **押せる条件はサーバが正**（ブランチ設計§3-4）だが、押せないものを押せる形で
  // 出さないために画面も同じ判定を持つ
  const 枝分かれの可否 = 枝分かれできる理由(session)
  const ターンを待っている =
    branching && (session.status.kind === 'working' || session.status.kind === 'stalled')
  const 幕 = branching && !(待つ間は幕を外す && ターンを待っている)
  // **名前だけを出す**（設計§14-5）。同じ名前が複数あるときだけ番号が付く。
  // フルパスは `data-tip` に残すので、確かめたいときは乗せれば読める
  const 名前 = projectDisplayName(session.project, projects)

  const 情報の群 = (
    <div data-ops-info="" className="flex shrink-0 items-center gap-2">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        ref={検索の入口}
        data-testid="history-search-toggle"
        data-tip="履歴を探す"
        data-tip-keys="Ctrl+F"
        aria-label="履歴を探す"
        aria-expanded={中身の中を探している || (検索を開いている && 履歴を見せている && !中身が覆っている)}
        onClick={() => {
          if (開いているサブエージェント !== null) {
            if (中身の中を探している) {
              set中身の検索を開いている(false)
            } else {
              中身の中を探す()
            }
            return
          }
          if (検索を開いている && 履歴を見せている && !中身が覆っている) {
            set検索を開いている(false)
            return
          }
          set開いている変更ファイル(null)
          setView('transcript')
          set検索を開いている(true)
          set検索の合図((前) => 前 + 1)
        }}
        className="ops-raised shrink-0"
      >
        <SearchGlyph className="size-3.5" />
      </Button>
      <SubagentPicker
        cardId={session.card_id}
        open={開いている一覧 === 'subagent' && 履歴を見せている}
        onOpenChange={(open) => 一覧を開け閉めする('subagent', open)}
        current={開いているサブエージェント}
        onPick={サブエージェントを見る}
        quiet={quiet === 'lively' ? undefined : quiet}
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            ref={サブエージェントの入口}
            data-testid="subagent-toggle"
            data-tip="サブエージェント"
            aria-label={
              実行中のサブエージェント > 0
                ? `このセッションのサブエージェント（${実行中のサブエージェント}体が実行中）`
                : 'このセッションのサブエージェント'
            }
            className={`ops-raised shrink-0 ${実行中のサブエージェント > 0 ? 'w-auto min-w-7 gap-1 px-1.5' : ''}`}
          >
            <SubagentGlyph className="size-3.5" />
            {実行中のサブエージェント > 0 && (
              <span
                data-testid="subagent-running-count"
                className="flex h-4 min-w-4 items-center justify-center gap-1 rounded-full bg-amber-300 px-1 text-[0.6875rem] leading-none font-semibold text-black tabular-nums"
              >
                {session.agent_connected && (
                  <RunningRing className="ring-inherit size-2 border-[1.5px]" />
                )}
                {実行中のサブエージェント}
              </span>
            )}
          </Button>
        }
      />
    </div>
  )

  // 中身を作る区画と作らない区画で、**同じ `<section>` を使う**（作り直さない）
  const 区画 = {
    'data-testid': 'session-view',
    'data-rail-pane': compact ? '' : undefined,
    'data-rail-title': compact ? 名前 : undefined,
    'data-card-id': session.card_id,
    'data-status': session.status.kind,
    'data-view': view,
    'data-dragging': dragging ? 'true' : 'false',
    /* 並べ替えの動きは `reorder.css` が持つ（設計§7-3 の読み替え） */
    'data-reorder-item': '',
    'data-reorder-kind': 'section',
    'data-reordering': reordering ? 'true' : 'false',
    'data-quiet': quiet === 'lively' ? undefined : quiet,
    ref: 面を控える,
    /*
      掴んでいる区画の浮き（縮み・傾き）は `reorder.css` が持つ（設計§15-7）。
      **ここに `scale-`／`rotate-` を置かない**——二重に掛かる。区画は幅 672px で
      1度傾けると角が 12px ずれるので、1.02倍ではなく 0.97倍に縮める
      （要件「追加要望」1「同じ大きさのまま傾くので端がはみ出る」）
    */
    className: `flex min-h-0 flex-col gap-1 ${compact ? 'w-[42rem] shrink-0' : 'min-w-0 flex-1'}`,
  }

  if (!body) {
    return (
      <section {...区画}>
        <div data-testid="session-stub" className="band-face rounded-md px-3 text-sm md:px-0">
          <div className="ops-state-row flex items-center gap-2">
            {handle}
            <span
              aria-hidden
              className={`size-2.5 shrink-0 rounded-full ${statusTone(effectiveStatus(session))}`}
            />
            <span className="text-muted-foreground shrink-0">{statusLabelOf(session)}</span>
            {セッション名.text !== null && (
              <span
                data-testid="session-name"
                data-nickname={セッション名.kind}
                className={`min-w-0 truncate text-xs ${セッション名.tone}`}
                data-tip-cut={セッション名.text}
              >
                {セッション名.text}
              </span>
            )}
          </div>
        </div>
      </section>
    )
  }

  return (
    <section
      {...区画}
    >
      {/*
        **画面の帯**（設計§17-1・`DESIGN.md` §39.2）。ここに置くのは
        **画面ぜんぶに効くもの**だけ——サイドバーの開閉・PJT の名前・閉じる。

        **セッションに効くものは、下の列の中へ移した。** `header` は取り合いの器の
        **外**なので、ここへ置くと**サイドバーごと跨いだ全幅の帯**になる。横並びでは
        サイドバーが無いぶん**たまたま**区画の真上に来ていた——**揃っていたのは偶然**で、
        1本しか無い画面では「区画の真上」と「画面の帯」が同じ場所に見えるため、
        **2つ並べて初めて分かる**（§39.2）。

        **横並びでは描かない。** 上の3つはどれも横並びでは出さないので、**中身が1つも
        残らない**。`DESIGN.md` §39.4 が「**空の段を作らない**」と決めているので、器ごと落とす。
        **これは §14-1「横並びでも1行目を出す」の撤回**にあたる——あの行を出したのは
        「始末のボタンと『開く』の置き場所がそこしか無かった」ためで、**その理由ごと消えた**。
      */}
      {!compact && (
        <header
          data-testid="screen-bar"
          className="band-float relative md:z-50 flex min-w-0 items-center gap-2 text-sm"
        >
          <FilesToggle open={filesOpen} onToggle={toggleFiles} />

          {/*
            **押せない見出しに戻した**（設計§17-3）。移る手段は切替ボタンへ出て行った
            ので、ここは PJT 専用画面の見出しと**同じ役割**になる——§16-2 が
            「同じ文字列を違う役割のまま出す」と但し書きしていたが、**その但し書きごと
            要らなくなった**。**出すのは名前だけ**（設計§14-5）。フルパスは `data-tip` に残す。
          */}
          {/*
            **画面の主題を示す見出し**（`DESIGN.md` §8 の床・§13.2 の Section Title）。
            **【2026-09-04】構造化ビューの「履歴」の帯を外した**（細かい修正 設計§5-2）ので、
            床の見出しはここが引き受ける——それまで 14px/500 で、Section Title
            （15〜18px / Semibold）に届いていなかった。

            **PJT 専用画面の見出しと揃えること**（§39.2）。片方だけ大きくすると、
            同じものが画面によって違う顔で出る。
          */}
          <h2
            ref={題の的}
            data-testid="project-name"
            data-edge-fade=""
            className="min-w-0 overflow-hidden text-[15px] font-semibold tracking-wide whitespace-nowrap"
            data-tip={session.project}
          >
            {名前}
          </h2>

          {/*
            **✕ は画面を閉じる操作**なので帯に残る（設計§17-6）。セッションに効く
            ものと同じ列へ混ぜない——**効く相手が違う**（§39.2）。
          */}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="close-session"
            aria-label="閉じる"
            data-tip="閉じる"
            className="ml-auto shrink-0"
            onClick={() => {
              // **三項演算子で1回にまとめない。** `navigate` の2つのオーバーロードに
              // `string | number` は当たらず、`tsc -b` で落ちる
              if (backTargetFor(location.key) === 'back') {
                navigate(-1)
                return
              }
              goHome()
            }}
          >
            <CloseGlyph />
          </Button>
        </header>
      )}

      {/*
        断りはそのカードに出す（設計§9-5）。画面全体の帯へ出すと、横並びのときに
        **どのカードの話なのか分からなくなる**
      */}
      {(cardError !== null || notices.length > 0 || (branching && !幕)) && (
        // **ベルは右端に留める**（`justify-end`）。文言が行から下りると `flex-1` の相手が
        // 居なくなるので、そのままだとベルが右から左へ飛ぶ——**同じものが動いただけ**
        // なのに、別の何かが出たように見える
        <div className="flex items-center justify-end gap-2">
          {branching && !幕 && (
            <p
              data-testid="branch-progress"
              aria-live="polite"
              className="text-muted-foreground min-w-0 flex-1 text-xs"
            >
              {`ブランチを作成しています：${枝分かれの途中経過(session.status.kind)}`}
            </p>
          )}
          {cardError !== null && (
            // **`aria-live` を付ける**（細かい修正 設計§7-4）。5秒で消える形にすると、
            // 見ていない人には存在しなかったのと同じになる。遮らないよう `polite`
            <p
              data-testid="card-error"
              aria-live="polite"
              className="min-w-0 flex-1 text-xs text-rose-400"
            >
              {cardError}
            </p>
          )}
          {/*
            溜まっている断りのベル（細かい修正 設計§7-4）。**断りの定位置に置く**——
            ここは既に空けてある段なので、空の段も新しい段も増えない
          */}
          <NoticeBell notices={notices} />
        </div>
      )}

      {/*
        取り合いの器。**`relative` を足す**（PJT 専用画面と同じ理由。設計§2）——
        レールと中身の列の寄せ先になる。**サイドバーの基準ではない**（広い画面では
        `md:fixed` で窓に固定。2026-12-06 の要望51）。
        下の右列が持つ `relative isolate` はそのまま——あれは十字ボタンを端末の脇へ
        重ねるための基準で、こちらとは別の話
      */}
      <div className="relative flex min-h-0 flex-1">
        {/*
          **横並び（compact）では丸ごと出さない。** サイドバーも中身の列も切り替えボタンも
          出さない——あちらは PJT 専用画面が既に持っており、宛先が一意でない操作を
          横並びに出さない、という既存の判断をそのまま引き継ぐ
        */}
        {!compact && sidebar}
        {/*
          **レール。** 中身の列とセッションの面をここへ入れ、狭い窓では**2面のページ
          送り**にする（`スマホでファイルビュアを開くと画面が崩れる` 設計§2）。

          **2026-09-04 まで、ここにレールは無かった。** 「セッションを1本しか出さない
          ので揃える先が存在しない」という判断だったが、**中身の列の 672px という寸法は
          「レールが受け止める」前提で選ばれていた**——寸法だけを持ってきて前提を
          持ってこなかったので、狭い窓ではセッションの面が **0px** まで潰れていた。
        */}
        <SessionRail compact={compact} column={column} railRef={railRef} 選んだ回数={選んだ回数}>

        {/*
          **重ねる基準はここ**（十字ボタン設計§10）。横向きのとき、十字ボタンは
          `InputDock` の中に居ながら端末の脇へ重なる。`isolate` を先に置いてあるのは、
          `motion` が `initial` を当てた瞬間に重なりの文脈を作るためで、恒久的な文脈を
          先に持たせておけば喧嘩しない（見た目は何も変わらない）
        */}
        {/*
          **`min-w-0` が要る。** 端末は 120桁のまま、文字サイズを入れ物の幅に合わせて
          収める（2026-12-01 から横スクロールは無い）。それでも flex の子は既定で
          「中身より小さくならない」ので、これが無いと端末の最小幅がこの列の下限になり、
          **ページ全体が横へ広がる**——狭い画面では帯も入力欄も一緒に流れることになり、
          窓にした意味が消える（実測で踏んだ）。

          **`min-w-full md:min-w-0` にした**（設計§3）。`min-w-0` だけだと、レールの
          中で**隣の 672px に押されて 0px まで潰れる**——縮む側が不足分を全部引き受け
          るためで、これがこのイシューの不具合そのものだった。狭い窓では**1画面ぶんの
          床**を与え、広い窓では今までどおり残りを取る。
        */}
        {/*
          **`px-3` は、レールが外した地の余白を戻すため**（設計§13）。読む面だけを
          画面いっぱいにしたいので、**外すのはレール・戻すのはここ**という分担にした。
          これで操作行も入力欄も端末も**1ピクセルも動かない**（実測で確認）。
        */}
        <div
          data-rail-pane=""
          data-rail-title="セッション"
          className="relative isolate flex min-h-0 min-w-full flex-1 snap-start snap-always flex-col gap-1.5 px-3 md:min-w-0 md:px-0"
        >
        {幕 && (
          <div
            data-testid="branch-overlay"
            className="bg-background/65 absolute inset-0 z-10 backdrop-blur-[2px] [@media(prefers-reduced-transparency:reduce)]:bg-background/95"
          >
            <div className="flex h-full w-[min(100%,100vw)] items-center justify-center px-3">
              <div
                data-testid="branch-overlay-card"
                className="bg-popover/95 flex max-w-[min(22rem,100%)] items-start gap-3 rounded-lg px-4 py-3 shadow-lg"
              >
                <BranchGlyph className="mt-0.5 size-5 shrink-0 text-cyan-300" />
                <div className="min-w-0" role="status" aria-live="polite">
                  <p className="text-sm font-medium">ブランチを作成しています</p>
                  <p data-testid="branch-progress" className="text-muted-foreground mt-0.5 text-xs">
                    {枝分かれの途中経過(session.status.kind)}
                  </p>
                  {ターンを待っている && (
                    <Button
                      variant="ghost"
                      size="xs"
                      data-testid="branch-overlay-dismiss"
                      onClick={() => liftBranchVeil(session.card_id)}
                      className="text-muted-foreground -ml-2 mt-2"
                    >
                      待っている間は操作する
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
        {/*
          **セッションに効く行は、端末／履歴と同じ列の中に置く**（設計§17-1・
          `DESIGN.md` §39.3）。

          **以前は `header` に居た。** あそこは取り合いの器の**外**なので、
          セッション専用画面では**サイドバーごと跨いだ全幅の帯**になっていた。
          横並びはサイドバーが無いぶん**たまたま**区画の真上に来ていただけで、
          **揃っていたのは偶然**である。

          **`compact` で分岐して置き場所を変えない**（§39.3）。分岐で辻褄を合わせると、
          次に片方だけ触った人がまた食い違わせる。
        */}
        <div
          data-testid="session-ops"
          inert={幕}
          className="band-face flex flex-col gap-0.5 rounded-md text-sm"
          data-quiet={quiet === 'lively' ? undefined : quiet}
        >
          {/*
            **2行目は状態の行**（設計§2）。縮んでよいのはフック未受信だけで、
            状態のラベルと最終活動は縮ませない——**いちばん読みたいものが「入力 待ち」と
            縦に割れる**壊れ方を、初期実装のフェーズ4で実測している
          */}
          <div data-row="1" className="ops-state-row flex items-center gap-2">
            {handle}
            <span
              aria-hidden
              className={`size-2.5 shrink-0 rounded-full ${statusTone(effectiveStatus(session))}`}
            />
            {/*
              `ended` は「消息不明」1本（設計§6）。**正常に終わったのか落ちたのかは
              `data-tip` に回してある**——捨てたのではなく、置き場所を移しただけ
            */}
            <span
              className="text-muted-foreground min-w-0 truncate"
              data-tip={statusDetail(session)}
            >
              {statusLabelOf(session)}
            </span>
            {/*
              **セッションの名前**（名前付け設計§9-1）。**カードの小窓と同じ見せ方**に
              揃える——利用者が付けたものは通常の濃さ、CLI が付けたものは薄く。
              決め方は `nicknameOf` が1つだけ持つ（2箇所に書くと食い違う）。

              **ここに置くのは、名前がセッション1本に効くから**（`DESIGN.md` §39.2）。
              画面の帯（`screen-bar`）へ上げると、横並びではあの帯ごと描かれないので
              名前だけが消える。**`compact` で分岐させない**——§39.3 が禁じているのは
              場所の分岐である。

              **縮むのはここだけ。** 右の操作は `shrink-0` なので、狭い画面では名前が
              先に切れる。`min-w-0` が無いと `truncate` が効かず、行が横へ溢れる。
            */}
            {session.branched_from !== null && (
              /*
                **どちらが枝かを、名前と同じ視線の中で読ませる**（ブランチ設計§7-5）。
                名前は利用者のものなので機械が書き換えない——代わりに札で示す
              */
              <span
                data-testid="branch-badge"
                role="img"
                aria-label="枝"
                className="flex size-4 shrink-0 items-center justify-center text-cyan-300"
                data-tip="枝分かれした会話"
              >
                <BranchGlyph className="size-4" />
              </span>
            )}
            {draft === null ? (
              セッション名.text !== null && (
                <span
                  data-testid="session-name"
                  data-nickname={セッション名.kind}
                  className={`min-w-0 shrink-[1000000000] truncate text-xs ${セッション名.tone}`}
                  data-tip-cut={セッション名.text}
                >
                  {セッション名.text}
                </span>
              )
            ) : (
              <form
                data-testid="nickname-form"
                className="min-w-0 flex-1"
                onSubmit={(event) => {
                  event.preventDefault()
                  setNickname(session.card_id, 送る名前(draft))
                  setDraft(null)
                }}
              >
                <NicknameInput
                  value={draft}
                  onChange={setDraft}
                  onCancel={() => setDraft(null)}
                  // **行の高さを変えない。** 高さは行の中でいちばん高い部品が決めるので、
                  // ここが太ると帯が伸びる（`dashboard.spec.ts` が見ている）
                  className="border-border bg-card text-foreground w-full rounded-[3px] border px-1 py-0 text-xs leading-5"
                />
              </form>
            )}
            {/*
              **名前を付ける鉛筆。** 小窓と違い、ここは器が `<button>` ではないので
              その場に置ける（小窓は絶対配置の兄弟にするしかない）。
            */}
            {draft === null && (
              <button
                type="button"
                data-testid="nickname-edit"
                data-tip="名前を付ける"
                aria-label="このセッションに名前を付ける"
                // 下書きの初期値は**利用者の名前だけ**。CLI の名前を入れると、
                // 触っていないのに「自分で付けた」ことになってしまう
                onClick={() => setDraft(session.nickname ?? '')}
                className="text-muted-foreground hover:text-foreground shrink-0 transition-colors"
              >
                <PencilGlyph className="size-3.5" />
              </button>
            )}
            {/*
              **この行で唯一、放っておくだけで文字数が変わる要素。** 1秒ごとに数え直すので、
              行の中で折り返す作りだと**画面を見ているだけで行数が入れ替わる**（設計§2）
            */}
            <Elapsed at={session.last_activity_at} />
            {isHookSilent(session) && (
              <span
                data-testid="hook-warning"
                data-tip="設定が効いていないかもしれません"
                className="min-w-0 truncate text-xs text-amber-400"
              >
                フック未受信
              </span>
            )}

            {/*
              **操作の群**（設計§17-6）。左から **トグル → 拡大／縮小 →（間隔）→
              電源 → 終了**。**間隔で2つに分ける**——左は「見せ方を変える」、右は
              「始末する」で、**押し間違えたときの取り返しの付かなさが違う**
              （§15-2 と同じ作法。分ける場所が帯からこの列へ移っただけ）。

              **状態の行に置いてある。** モデルとモードの行は 8rem が2つで既に埋まって
              おり、そこへ4つ足すと狭い画面で溢れる。**状態の文字は短い**ので、こちらが空く。
            */}
            <div className="ops-group ml-auto flex shrink-0 items-center gap-2">
              <TerminalToggle
                on={view === 'terminal'}
                onToggle={() =>
                  setView(view === 'terminal' ? 'transcript' : 'terminal')
                }
              />
              <ZoomToggle
                compact={compact}
                onPress={() => {
                  if (compact) {
                    navigate(sessionPath(session.card_id))
                    return
                  }
                  navigate(projectPath(host, session.project))
                }}
              />
              {/*
                **PJT 専用画面にだけ出す**（ブランチ設計§7-1）。セッション専用画面には
                「左隣」が存在しないので、押しても置き先が無い——**押せるのに何も
                起きないボタンは、壊れているのと見分けが付かない**。
                `DESIGN.md` §39.3 が禁じているのは**場所の分岐**であって、
                有無の分岐ではない（サイドバーが同じ形で出し分けている）。

                置き場所は §39.6 の並びに従い、**見せ方を変える群と始末する群の間**へ
                1つの群として挟む——枝を作るのはどちらでもなく「増やす」操作である
              */}
              {(session.claude_session_id !== null || compact) && (
                <div className="ops-group ml-3 flex shrink-0 items-center gap-2">
                  {session.claude_session_id !== null && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      ref={メモの入口}
                      data-testid="memo-toggle"
                      data-tip="メモ"
                      aria-label="このセッションのメモ"
                      aria-expanded={メモを開いている}
                      onClick={() => setメモを開いている((前) => !前)}
                      className="ops-raised shrink-0"
                    >
                      <NoteGlyph className="size-3.5" />
                    </Button>
                  )}
                  {compact && (
                    <BranchButton
                      busy={branching}
                      why={枝分かれの可否}
                      onPress={() => {
                        branch(session.card_id, session.claude_session_id)
                      }}
                    />
                  )}
                </div>
              )}
              <div className="ops-group ml-3 flex shrink-0 items-center gap-2">
                <PowerButton
                  on={revivable.kind === 'live'}
                  state={revivable.kind}
                  busy={reviving}
                  why={reviveWhy}
                  onPress={() => {
                    if (revivable.kind === 'live') {
                      kill(session.card_id)
                      return
                    }
                    revive(session.card_id)
                  }}
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="ops-raised"
                  data-testid="close-card"
                  aria-label="終了"
                  data-tip="終了して一覧から外す"
                  onClick={() => {
                    // **カードを外したら書きかけも忘れる。** 残すと、二度と開かない
                    // 相手の下書きが積み上がる（十字ボタン設計§11）
                    dropDraft(session.card_id, account)
                    archive(session.card_id)
                    // カードが無くなるので、その画面に留まる意味が無い
                    if (!compact) {
                      navigate(home)
                    }
                  }}
                >
                  {/* **電源と同じ 14px に揃える**（細かい修正 設計§5-5）。ここだけ
                      無指定で 16px になっていた */}
                  <TrashGlyph className="size-3.5" />
                </Button>
              </div>
            </div>
          </div>

          {/*
            **3行目は「そのセッションをどう動かすか」の行**（設計§2）。

            終了しているときはモデルとモードのピッカーが消えるので、**そこが空くのと
            入れ替わりに**起こし直しのモードのバッジと `復旧` が入る。したがってこの行は
            どの状態でも空にならない——**4行が3行に化けない**
          */}
          <div data-row="2" className="flex items-center gap-2">
            {/*
              モードとモデルは小窓とセッション画面の両方に出す（要件）。ここは切替も兼ねる。
              並びは モデル → モード。モデルのほうが長い文字列になるので、
              幅の変動を右端の固定幅ボタンから遠ざける
            */}
            {!isEnded(session.status) && (
              <>
                <ModelPicker cardId={session.card_id} />
                <EffortPicker cardId={session.card_id} />
                <PermissionModePicker cardId={session.card_id} />
              </>
            )}
            {/*
              **起こし直すボタンは1行目の電源へ移った**（設計§15-1）。ここに残るのは
              **どのモードで起こすか**の札だけである——3行目はモデルとモードの行なので、
              モードの話はこちらに居るのが筋。ボタンに付いて動かすと、モードの話が
              2つの行に割れる。

              押す前に権限モードを見せる（要件）。**終了したカードではピッカーが出ない**
              ので、そのときだけ静的な札で補う——実機の記録では23枚とも
              `bypassPermissions` だった（復旧設計§15-4）ので、これは飾りではない。
            */}
            {revivable.kind !== 'live' &&
              isEnded(session.status) &&
              session.permission_mode !== null && (
                <span
                  data-testid="revive-mode"
                  data-mode={session.permission_mode}
                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[0.7rem] ${permissionModeFace(session.permission_mode)}`}
                  data-tip="起こし直す時のモード"
                >
                  {permissionModeLabel(session.permission_mode)}
                </span>
              )}
            {/*
              **タブをやめてトグルにした**（設計§14-3）。2つの器が並ぶより1つの
              スイッチのほうが簡単で、**行を1つ丸ごと減らせる**。

              **既定は切れている＝構造化ビュー。** 単独画面も横並びも同じ。

              **更新間隔もこの行へ。** ターミナルの話なので、トグルの隣が意味のまとまりに合う。
            */}
            {/*
              **コンテキストの使い具合はここ**（コンテキスト残量設計§6）。

              **1行目には置かない。** あちらは「いまどうなっているか」と「押すもの」の
              行で、右端の固定幅ボタンまで既に詰まっている。**ゲージは面を持つので、
              入れると押すものを押し出す。**

              **`compact` で分岐しない**（§39.3）。`session-ops` は横並び用の分岐の外に
              あるので、ここへ1つ置けば単独画面と横並びの両方に出る。

              終了したカードでは出さない。**2行目は「このセッションの設え」の行**で、
              終了するとモデルもモードも消える——走っていないセッションの使い具合は
              「いまの状態」ではない。
            */}
            {!isEnded(session.status) && (
              // **`?? null` を落とさない。** 欄を持たない古いサーバから来た meta は
              // JS では `undefined` になり、`usage !== null` を素通りして
              // `undefined%` が描かれる。Rust 側は `#[serde(default)]` で耐性を
              // 入れてあるが、**版を上げずに済ませる作りは両側が揃って初めて成り立つ**
              // （レビュー対応 対応8。同じファイルの `message.kind ?? 'other'` と同じ形）。
              //
              // **入口で寄せる。** 型を `| undefined` に広げると、`undefined` を扱う
              // 責任が読む側すべてに散る
              <ContextGauge cardId={session.card_id} usage={session.context_usage ?? null} />
            )}
            <SessionInfo
              cardId={session.card_id}
              usage={isEnded(session.status) ? null : (session.context_usage ?? null)}
              cost={session.cost ?? null}
              triggerRef={情報の入口}
              onChangedFiles={() => 一覧を開け閉めする('changed', true)}
            />
            <ChangedFilesPicker
              cardId={session.card_id}
              open={開いている一覧 === 'changed' && 履歴を見せている}
              onOpenChange={(open) => 一覧を開け閉めする('changed', open)}
              current={開いている変更ファイル}
              onPick={変更ファイルを見る}
              quiet={quiet === 'lively' ? undefined : quiet}
              anchor={情報の入口}
            />
            {!情報の群を別の行へ && 情報の群}
            {/* **更新間隔だけが残る。** ボタンは1行目の操作の群へ移った（設計§17-6） */}
            <div className="ml-auto shrink-0">
              <ScreenInterval
                remote={session.agent_id !== null}
                shown={view === 'terminal'}
              />
            </div>
          </div>
          {情報の群を別の行へ && (
            <div data-ops-extra="" className="flex items-center">
              {情報の群}
            </div>
          )}
        </div>
        {/* 表示していない側もマウントしたまま隠す（作り直さないため） */}
        <SubagentSheetContext.Provider value={サブエージェントを見る}>
          <div
            ref={履歴の区画}
            inert={幕}
            className={`relative flex min-h-0 flex-1 flex-col ${view === 'transcript' ? '' : 'hidden'}`}
          >
            <div
              ref={履歴の枠}
              inert={中身が覆っている}
              className={`relative flex min-h-0 min-w-0 flex-1 flex-col ${中身を開いている ? 'invisible' : ''}`}
            >
              <TranscriptTree key={session.card_id} cardId={session.card_id} jump={跳ぶ先} topInset={検索の枠の高さ} />
              <HistorySearch
                cardId={session.card_id}
                wrapperRef={履歴の枠}
                enabled={view === 'transcript' && !中身を開いている}
                hidden={中身を開いている}
                open={検索を開いている}
                focusSignal={検索の合図}
                onOpen={() => {
                  set検索を開いている(true)
                  set検索の合図((前) => 前 + 1)
                }}
                onClose={() => {
                  set検索を開いている(false)
                  検索の入口.current?.focus()
                }}
                onJump={set跳ぶ先}
                onBarHeight={set検索の枠の高さ}
              />
            </div>
            {開いている変更ファイル !== null && (
              <ChangedFilesViewer
                cardId={session.card_id}
                selected={開いている変更ファイル}
                onSelect={set開いている変更ファイル}
                active={履歴を見せている && !幕}
                quiet={quiet === 'lively' ? undefined : quiet}
                onBack={() => {
                  set開いている変更ファイル(null)
                  情報の入口.current?.focus()
                }}
                onShowInHistory={(nodeId) => {
                  if (!revealNode(session.card_id, nodeId)) {
                    return false
                  }
                  set跳ぶ先({ nodeId, nonce: nextJumpNonce() })
                  return true
                }}
              />
            )}
            {開いているサブエージェント !== null && (
              <SubagentViewer
                cardId={session.card_id}
                selected={開いているサブエージェント}
                onSelect={サブエージェントを選ぶ}
                returnTo={戻り先.at(-1) ?? null}
                onOpenChild={(nodeId) => サブエージェントを選ぶ(nodeId, [...戻り先, 開いているサブエージェント])}
                search={{
                  open: 中身の検索を開いている,
                  focusSignal: 中身の検索の合図,
                  onOpen: 中身の中を探す,
                  onClose: () => set中身の検索を開いている(false),
                }}
                active={履歴を見せている && !幕}
                quiet={quiet === 'lively' ? undefined : quiet}
                onBack={() => {
                  const 親 = 戻り先.at(-1)
                  if (親 !== undefined) {
                    サブエージェントを選ぶ(親, 戻り先.slice(0, -1))
                    return
                  }
                  set開いているサブエージェント(null)
                  サブエージェントの入口.current?.focus()
                }}
              />
            )}
          </div>
        </SubagentSheetContext.Provider>
        <div
          inert={幕}
          className={`flex min-h-0 min-w-0 flex-1 flex-col ${view === 'terminal' ? '' : 'hidden'}`}
        >
          <TerminalPane key={session.card_id} cardId={session.card_id} shown={view === 'terminal'} />
        </div>

        {/*
          **入力欄まわりに重ねる**（メモ設計§6-5）。セッションメモは `DESIGN.md` 47 の
          管轄内——「入力の上に重ねて出し、打つか押すかで消える面」に当たる。

          **抜け殻・終了したカードでは読めるが書けない**（設計§6-9）。書く相手が
          居ないうえ、読むためだけに開いた面で誤って書けると事故になる。
        */}
        {メモを開いている && session.claude_session_id !== null && (
          /*
            **ここは Popover ではないので、高さの上限を自分で持つ**（利用者の
            報告・2026-09-14「入力欄が、一番下までスクロールしないと表示され
            ない」）。上限が無いと**中身の数だけ縦に伸び**、入力欄が画面の下へ
            出ていく——外側（セッションの区画）を繰らないと書けない。

            **`60vh` と対で採る。** セッションの区画は端末や履歴と縦を分け合う
            ので、**窓が低いときに 48rem を押し通すと他が潰れる。**
            スクロールは中の一覧だけが持つ（`MemoPane` の根に理由がある）。
          */
          <div inert={幕} data-dock-beside="" className="flex max-h-[min(48rem,60vh)] shrink-0 flex-col overflow-y-hidden rounded border p-2">
            <MemoPane
              target={sessionTarget(session.claude_session_id)}
              readOnly={isEnded(session.status)}
              label="このセッションのメモ"
              /*
                **画像の置き場所**（メモ設計§10-1）。カードの PC とカードIDを渡す。
                宛先（`AnnotationTarget`）からは引けない——あちらが持っているのは
                `claude_session_id` だけである。
              */
              保存先={{ where: 'card', host, cardId }}
              on閉じる={() => {
                setメモを開いている(false)
                メモの入口.current?.focus()
              }}
            />
          </div>
        )}

        {/*
          **構造化ビューでは、入力欄を履歴の上に浮かせる**（利用者の指定・2026-12-02。
          手本は ChatGPT のスマホアプリ——入力欄と操作が本文の上に浮き、背後を本文が
          通り抜け、縁が地の色へ薄れる）。

          **端末では浮かせない。** 端末は最後の行（プロンプト）がそのまま読む対象で、
          入力欄を重ねると、いま打っている行が隠れる。あちらは今までどおり場所を取る。

          **メモを開いている間も浮かせない。** メモは入力欄の上に出る面で、浮かせると
          重なる（メモ設計§6-5）。

          浮かせた分、履歴の末尾には**入力欄の高さぶんの余白**を足す（`--dock-h`）。
          これが無いと、いちばん読みたい最新の行が入力欄の裏に入る。

          **浮かせていないときに `relative` を付けない。** 入力欄の中の十字は
          向きが横（`landscape`）のとき `absolute top-1/2` で**端末の縦中央**へ
          重ねる（`InputDock`）。ここを `relative` にすると、その基準が**入力欄の
          高さだけの層**へ変わり、十字が入力欄の上へずれる（2026-12-02 のレビュー対応）。
          浮かせている間は十字を出さない（端末表示中だけ）ので、`absolute` の層の
          ままでも害は無い。
        */}
        <div
          ref={dockLayerRef}
          inert={幕}
          data-dock-layer=""
          className={浮かせる ? 'session-dock-float' : 'shrink-0'}
        >
          {view === 'transcript' && <TodoPanel cardId={session.card_id} />}
          <InputDock
            cardId={session.card_id}
            status={session.status}
            host={host}
            compact={compact}
            terminalShown={view === 'terminal'}
          />
        </div>
        </div>
        </SessionRail>
      </div>
    </section>
  )
}

/**
 * 「最終活動 3分前」。**1秒ごとに数え直すのはここだけ**にする——区画ごと描き直すと、
 * 並んだ区画の数だけ毎秒重くなる。
 */
function Elapsed({ at }: { at: number }) {
  const now = useNow()
  const 字 = formatElapsed(now - at)
  return (
    <span className="ops-elapsed">
      <span aria-hidden />
      <span
        data-testid="elapsed"
        className="text-muted-foreground shrink-0 text-xs"
        // 語は説明にだけ残す（細かい修正 要件22）。カード側と同じ扱い
        data-tip={`最終活動 ${字}`}
      >
        {字}
      </span>
    </span>
  )
}

/**
 * 中身の列とセッションの面を横に並べ、**狭い窓ではページ送りにする**入れ物
 * （`スマホでファイルビュアを開くと画面が崩れる` 設計§2・§4）。
 *
 * # 横並びでは描かない
 *
 * 横並び（`compact`）には中身の列が無いので、レールを描くと**中身が1つだけの段**に
 * なる（`DESIGN.md` §39「空の段を作らない」）。加えて横並びは**既に PJT 専用画面の
 * レールの中に居る**ので、**同じ向きのスクロール容器が二重になる**。
 *
 * **この分岐で作り直しは起きない。** 横並びかどうかは取り付けごとに固定で、走っている
 * 途中では変わらない。**「ファイルを開いているときだけ描く」形にしてはいけない**——
 * 開け閉めのたびにセッションの面が作り直され、**端末が死ぬ**。
 *
 * # 付けないもの
 *
 * | 付けない | なぜ |
 * |---|---|
 * | `relative` | 十字ボタンの重なりの基準は**セッションの面のまま**。ここに付けると基準が増える |
 * | `overflow-anchor: none` | **横方向には効かないと実測した**（面を挿しても消しても送り位置が変わらない）。PJT 専用画面のそれは**並べ替え中の指の位置との干渉**が理由で、こちらには並べ替えが無い |
 *
 * # 端末には漏れ止めを付けない
 *
 * 端末は自分でも横スクロールする（120桁≒720px）。**端まで来たら払いがここへ渡る**——
 * この繋がりは残す（設計§6-1）。塞ぐと**端末の上から面を移れなくなる**。止めるのは
 * 外側だけで、`overscroll-x-contain` が**ブラウザの「戻る」への漏れ**を断つ。
 */
function SessionRail({
  compact,
  column,
  railRef,
  選んだ回数,
  children,
}: {
  compact: boolean
  column: ReactNode
  railRef: RefObject<HTMLDivElement | null>
  選んだ回数: number
  children: ReactNode
}) {
  useRailPanes(railRef)
  useActivePane(railRef, 選んだ回数)
  if (compact) {
    return children
  }
  return (
    <div
      ref={railRef}
      data-testid="session-rail"
      role="group"
      aria-label={RAIL_LABEL}
      /*
        **`-mx-3` は、アプリの地の余白の外へ出るため**（設計§13）。`main` が
        `p-3` を持っているので、そのままだと読む面の左右に 12px の地が残る。
        **`md:mx-0` で広い窓は元のまま。**

        **相殺はセッションの面が持つ**（下の `px-3 md:px-0`）ので、あちらの中身は
        1ピクセルも動かない。**ここで相殺すると、読む面まで元へ戻ってしまう。**
      */
      className="file-scroll -mx-3 flex min-h-0 min-w-0 flex-1 snap-x snap-mandatory gap-4 overflow-x-auto overscroll-x-contain md:mx-0"
    >
      {column}
      {children}
    </div>
  )
}

/**
 * 別の PC の画面がどれくらいの間隔で届くかを小さく出す（セルフホスト化設計§11-3）。
 *
 * # 出さないと区別がつかない
 *
 * 無操作のあいだ、リモートの画面は間隔をあけて届く（既定20秒）。数字が無いと
 * **「相手が止まっている」と「間引かれているだけ」が同じに見える**。入力した直後だけは
 * 細かく届く（ホットウィンドウ。§7-5）ので、ここに出るのは「何もしていないとき」の話。
 *
 * この PC のセッション（ローカル）では生バイトがそのまま届くので、出す値が無い。
 */
function ScreenInterval({ remote, shown }: { remote: boolean; shown: boolean }) {
  const intervalMs = useSettingsStore(
    (state) => state.settings.intervals.screen_interval_ms,
  )
  if (!remote || !shown) {
    return null
  }
  return (
    <span
      data-testid="screen-interval"
      className="text-muted-foreground text-xs"
    >
      更新間隔 {formatScreenInterval(intervalMs)}
    </span>
  )
}

/**
 * コンテキストウィンドウの使い具合（コンテキスト残量設計§6）。
 *
 * # 器は出したまま、中身だけを変える
 *
 * `usage` が `null`（まだ分からない）のときに**器ごと消すと、値が届いた瞬間に
 * 行の高さが動く**。届くのは既定3秒ごとなので、消す作りにすると起こした直後の
 * カードで**一度だけガタつく**。
 *
 * # 「まだ分からない」と「本当に 0%」を、同じ形で描かない
 *
 * どちらも `width: 0` で表すと**区別が消える**——起こした直後のカードが
 * 「空っぽ」に見えてしまう。ここでは**塗りの要素そのものを出す／出さない**で
 * 分けており、`0%` のときは**長さ0の塗りが在る**（要素は居る）。
 *
 * # 判定に使うのは `usage === null` の1本だけ
 *
 * 起動直後と `/compact` 直後は**届く形が同じ**なので（フェーズ0 で実測）、
 * 場合分けは要らない。**`total_input_tokens === 0` を見てはいけない**——
 * 起動直後と「本当に 0%」が区別できなくなる。
 */
function ContextGauge({ cardId, usage }: { cardId: CardId; usage: ContextUsage | null }) {
  const 窓 = useContextWindow(cardId, usage)
  return (
    <span
      data-testid="ctx-gauge"
      data-known={usage !== null ? 'true' : 'false'}
      className="grid shrink-0 grid-cols-[auto] items-center gap-y-[3px] text-xs"
      data-tip="コンテキスト"
    >
      <span className="col-start-1 row-start-1 flex items-baseline justify-between gap-1.5">
        <span
          data-testid="ctx-gauge-percent"
          className="text-muted-foreground/80 text-[0.625rem] leading-none tabular-nums"
        >
          {usage === null ? '—' : `${usage.used_percentage}%`}
        </span>
        <span
          data-testid="ctx-gauge-limit"
          className="text-muted-foreground/80 text-[0.625rem] leading-none tracking-wide tabular-nums"
        >
          {usage === null ? '\u00a0' : 窓 === null ? '—' : tokenText(窓)}
        </span>
      </span>
      <span aria-hidden className="ctxgauge col-start-1 row-start-2">
        {/*
          **長さは `used_percentage` をそのまま使う。自分で割り直さない**（設計§3）。
          分子と分母は両方届くので割ろうと思えば割れるが、丸めているのは CLI 側で、
          こちらで割り直すと**丸めが二重になり `/context` の表示と1ずれる**。
        */}
        {usage !== null && (
          <span
            className="ctxgauge-fill"
            style={{ inlineSize: `${usage.used_percentage}%` }}
          />
        )}
      </span>
    </span>
  )
}

/**
 * ターミナルで見るかどうかのスイッチ（設計§14-3）。
 *
 * **2つのタブをやめた。** 「どちらを見るか」ではなく「**ターミナルで見るか**」に
 * 言い換えると、器が1つで済み、帯の行を1つ減らせる。既定（切れている状態）が
 * 構造化ビューなので、**別イシューで予定している「既定を構造化ビューにする」とも
 * 噛み合う**。
 *
 * **`role="switch"` にしてある。** 見た目はトグルでも、読み上げに「押しボタン」と
 * 伝わると、いまどちらを見ているのかが分からない。
 *
 * 入っているときの下地は **Primary Accent の面**（`DESIGN.md` §8 の床・§11.2）。
 * 選択を面で出す1か所を、タブから引き継いでいる。
 */
/**
 * 画面の行き来を1つにしたボタン（設計§17-3）。**動画プレイヤーの全画面ボタンと同じ形。**
 *
 * | いま居る画面 | 印 | 押すと |
 * |---|---|---|
 * | PJT 専用画面（`compact`） | **拡大**（四隅へ開く） | そのセッションの専用画面へ |
 * | セッション専用画面 | **縮小**（四隅から閉じる） | その PJT の専用画面へ |
 *
 * **2つの状態は向きだけで分ける。** 色や器を変えると**同じボタンだと分からなくなる**
 * ——利用者が探すのは「行き来するボタン」1つであって、2種類のボタンではない。
 *
 * **`backTargetFor` は使わない。** あれは「戻る先が在るか」を見るものだが、
 * こちらは**常に決まった相手へ行く**。履歴の状態に依らない。
 */
/**
 * 枝分かれを頼めるか（ブランチ設計§3-4）。押せないときは**理由を返す**。
 *
 * **`/branch` は指示として送られる**ので、作業中に押すと入力欄へ積まれ、いまのターンが
 * 終わってから効く。押した本人は「いま分かれた」と思っているのに、**実際にはしばらく
 * 後の別の地点で分かれる**——取り返しがつかないので、押せなくする。
 *
 * 正はサーバ側（同設計§3-4）。ここで持つのは、押せないものを押せる形で出さないため。
 */
/**
 * 枝分かれの途中で、いま何を待っているかを言葉にする（ブランチ設計§7-4）。
 *
 * **段取り役は段を申告しない。** サーバから運ばせると共有境界が増えるが、**待っている
 * 理由は状態がそのまま語る**ので、その必要が無い——寝ていれば起こしている最中だし、
 * 作業中ならターンの終わりを待っている。
 *
 * **寝ている親の段は長い**（起こす → 枝 → 呼び戻し → 寝かせ直す）ので、**どこまで進んだかが
 * 読めること**が要る。状態が進むにつれてこの言葉が移り変わるので、**申告が無くても
 * 進んで見える**（§3-4-2）。
 */
function 枝分かれの途中経過(kind: SessionMeta['status']['kind']): string {
  switch (kind) {
    case 'working':
    case 'stalled':
      return 'いまの作業が終わってから枝分かれします…'
    // 押した時点で寝ていた／起動中だった席。サーバが起こすのを待っている
    case 'ended':
    case 'starting':
      return '元のセッションを起こしています…'
    default:
      return '少し時間がかかります'
  }
}

function 枝分かれできる理由(session: SessionMeta): string | null {
  // **会話があるかは、ここでは見ない**（2026-09-06 に外した。ブランチ設計§3-4）。
  //
  // かつては `last_assistant_message` の有無で先回りして殺していたが、**あの欄は
  // `Stop` フックが運んできたときにだけ書かれる**ので、運ばれなかった席では永久に空に
  // なる。とりわけ**呼び戻した席は必ず空**なので、**1本目を作ると2本目が作れなかった**。
  //
  // **画面は他のカードの履歴を持たない**ので、ここで判定すると必ず取りこぼす。
  // 会話の有無はサーバが履歴を見て断る（`branch.rs` の `branchable`）——**押せてしまって
  // 即座に断られるほうが、押せるはずのものが押せないより害が小さい。**
  switch (session.status.kind) {
    // **作業中と停滞も押せる**（2026-09-07 に覆した。ブランチ設計§3-4）。
    //
    // かつては「いまのターンが終わってから分かれることになる」ことを理由に断って
    // いたが、**サーバがターンの終わりを待ってから撃つ**ようになったので、分かれる
    // 地点は「いまの作業が終わったところ」に定まる。**断っていたときは、割り込んで
    // 走っている作業を中止させるか、押せないかの二択だった。**
    case 'waiting_input':
    case 'waiting_subagents':
    case 'working':
    case 'stalled':
      return null
    // **スリープと起動中も押せる**（2026-09-08 に覆した。ブランチ設計§3-4-2）。
    //
    // `/branch` は生きた claude にしか撃てないが、**そこから導くべきは「押せなく
    // する」ではなく「整えてから撃つ」**だった。サーバが**寝ていたら起こし、枝を
    // 作り、最後に寝かせ直す**ので、押した人から見れば「元は寝たまま、枝だけ起きた」
    // という結果になる。起動中は、押せる状態になるまで待ってから撃つ。
    case 'starting':
    case 'ended':
      return null
    case 'waiting_permission':
      return '権限確認に答えてから枝分かれしてください'
    // **断るのは「待っても押せるようにならないもの」だけ**（§3-4）。権限確認待ちは
    // 人が答えるまで動かず、不明は動いたことすら分からない
    default:
      return 'いまの状態が分からないので枝分かれできません'
  }
}

/**
 * 会話を枝分かれさせるボタン（ブランチ設計§7-2・§7-3）。
 *
 * 印は**線で描く**（`DESIGN.md` §14.4 の絵文字禁止）。幹から1本が分かれて芽で終わる形。
 *
 * **§18.2 の下限を満たすよう寸法を取ってある**——主モチーフの外接は 24 のグリッドに対し
 * 横 77%・縦 79%（下限 70%）、要素は3つ（上限3）。**§18.4 の「塗り一色にして実寸で
 * 並べる」判定も実際に行った**：同じ列の3つ（拡大縮小・電源・終了）はどれも上下左右に
 * 対称な形で、**左寄りで非対称なのはこれだけ**なので 18〜22px でも混ざらない。
 */
function BranchButton({
  busy,
  why,
  onPress,
}: {
  /** いま段取りが走っているか */
  busy: boolean
  /** 押せない理由。`null` なら押せる */
  why: string | null
  onPress: () => void
}) {
  // **「左隣」は古い**（2026-09-06 に覆った。設計§3-3）。元がその場に残り、
  // 枝がその1つ右隣へ入る
  const 説明 = busy
    ? '枝分かれしています…'
    : (why ?? '枝分かれ')
  return (
    // 押せない `Button` はマウスの出来事を受けない。押せない理由も読めるように、説明は外側に置く
    <span data-tip={説明} className="inline-flex shrink-0">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="branch-card"
        data-busy={busy ? 'true' : undefined}
        disabled={busy || why !== null}
        aria-label="枝分かれ"
        className="ops-raised shrink-0"
        onClick={onPress}
      >
        <BranchGlyph />
      </Button>
    </span>
  )
}

function ZoomToggle({
  compact,
  onPress,
}: {
  /** 横並び（PJT 専用画面）に居るか。居るなら「拡大」 */
  compact: boolean
  onPress: () => void
}) {
  const 言葉 = compact ? 'このセッションを大きく見る' : 'この PJT の画面へ戻る'
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-testid="zoom-toggle"
      data-zoom={compact ? 'in' : 'out'}
      aria-label={言葉}
      data-tip={言葉}
      className="ops-raised shrink-0"
      onClick={onPress}
    >
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {compact ? (
          <>
            <path d="M8 3H5a2 2 0 0 0-2 2v3" />
            <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
            <path d="M3 16v3a2 2 0 0 0 2 2h3" />
            <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
          </>
        ) : (
          <>
            <path d="M8 3v3a2 2 0 0 1-2 2H3" />
            <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
            <path d="M3 16h3a2 2 0 0 1 2 2v3" />
            <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
          </>
        )}
      </svg>
    </Button>
  )
}

/**
 * レールに描く端末の印（設計§17-4）。
 *
 * **`>` とカーソルの2要素まで削ってある。** 参考の端末の絵は陰影の付いた大きなもので、
 * 小さく置くと潰れる（`DESIGN.md` §19.2）。**§18.2 の下限に収まる形へ削る**。
 */
function TerminalMark({ className }: { className: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 7l5 5-5 5" />
      <path d="M13 17h6" />
    </svg>
  )
}

function TerminalToggle({
  on,
  onToggle,
}: {
  on: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      data-testid="terminal-toggle"
      onClick={onToggle}
      aria-label="ターミナルで見る"
      data-tip="ターミナルで見る"
      /*
        **文字を落とした**（設計§17-4）。何のトグルかは**レールの絵**が言う。
        言葉は `aria-label` と `data-tip` に残す——色も絵も読み上げられない。
      */
      className="termswitch flex shrink-0 items-center rounded-md"
    >
      {/*
        溝・つまみ・絵。**大きさと位置は `controls.css` が持つ**。

        **絵は両端に置き、つまみに隠れていない側だけを出す**（`参考/トグル.png` の方式。
        太陽は左・月は右に出ている）。

        **かつては入っているときだけ出していた。** §17-4 で文字を落としておきながら
        絵を片側にしか置かなかったので、**切れているときだけ手掛かりがゼロ**になっていた
        ——「何のトグルか分からない」（利用者・設計§17-4 の訂正）。
      */}
      <span aria-hidden className="termswitch-track">
        <TerminalMark className="termswitch-mark termswitch-mark--start" />
        <TerminalMark className="termswitch-mark termswitch-mark--end" />
        <span className="termswitch-knob" />
      </span>
    </button>
  )
}
