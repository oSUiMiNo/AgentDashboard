/**
 * 構造化ビューの1行（初期実装設計§10、イシューグループ_2026-0813-2208 設計§2）。
 *
 * 行の種別ごとに見た目を変え、開くと中身（ツールの入力・結果・コードの差分）が出る。
 * 「サブエージェント → ツールコール → 編集差分」と掘れることが要件なので、
 * **開け閉めできること**と**入れ子が見て分かること**を最優先にしている。
 *
 * # 操作は2つある
 *
 * | 操作 | 置き場所 | 何をするか |
 * |---|---|---|
 * | `›` ／ `⌄` | **テキストのすぐ後ろ**（設計§5-2） | **まだ出していないものを出す** |
 * | 「続きを読む／畳む」 | **本文の中**（末尾） | **切ってある本文を全部読む** |
 *
 * 記号を「この行を開く」と読むと、本文と子が一緒に出入りすることになり、**ツールを
 * 何本も呼んだターンを畳んで会話だけ追う**という読み方ができなくなる。「まだ出して
 * いないものを出す」と読み直すと、種別ごとの違いが例外ではなく帰結になる。
 *
 * | 種別 | 本文 | 記号が出すもの |
 * |---|---|---|
 * | 利用者・アシスタント | **常に出す**（整形）。長ければ畳んで「続きを読む」 | **無い**（子はまとめ行へ移った） |
 * | 思考 | **常に出す**（整形）。長ければ畳んで「続きを読む」。見出しは無い | **無い**（子は同じ段に並ぶ） |
 * | まとめ行 | — | 束ねた活動 |
 * | ツールコール・不明 | — | 中身と子 |
 * | サブエージェント | — | 子 |
 *
 * # 見出しと吹き出し（イシューグループ_2026-0820-2129 設計§5）
 *
 * **絵文字は使わない。** 種別の読み分けは、利用者＝**右寄せの吹き出し**、アシスタント＝
 * **見出しごと無しの太く明るい本文**、思考＝**見出しごと無しのくすんだ本文**、
 * それ以外＝**見出しのラベルと色**で作る。
 * **主従はウェイトと明度で付ける**ので、箱にも罫線にも頼らない。
 *
 * **大きさは主従を担っていない**（細かい修正 項目11）。器ごとに 11px / 14.4px へ
 * 割ったので、**機械が差し込んだ吹き出し（11px）は活動の行（14px）より小さい**。
 * ここでいう「発言は主」が指しているのは**利用者とアシスタントの発言**であって、
 * 機械が差し込んだもの（フックの注入・完了通知・他セッションの連絡）は別である
 * ——あちらは**既に「無条件に畳む」決まりがあり、主として扱っていない**。
 * **大きさが逆に見えても戻さないこと。** 主従はウェイトと色が引き続き担っている。
 */

import { ImagePreview } from '@/components/ImagePreview'
import { createContext, memo, useContext, useState } from 'react'
import type { ComponentProps } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components, ExtraProps } from 'react-markdown'
import type { ElementContent } from 'hast'
import type { CardId, Node, NodeId, SubagentProgress, TreeNode } from '@/lib/protocol'
import { runningModelName } from '@/lib/models'
import { useSharedBlob } from '@/lib/sharedBlob'
import { INLINE_THUMB, hasSentMarks, sentMarkImages, withoutSentMarks } from '@/lib/inlineImages'
import { hostOf } from '@/lib/reviveBudget'
import { useSessionCard, useSessionEnded } from '@/stores/sessions'
import { modelTableFor, useSettingsStore } from '@/stores/settings'
import { diffForTool } from '@/lib/diff'
import { AskAnswerBody } from '@/components/PromptDock/AskAnswerBody'
import { askSummary } from '@/components/PromptDock/askAnswer'
import {
  IMAGE_REHYPE_PLUGINS,
  REHYPE_PLUGINS,
  REMARK_PLUGINS,
  activitySummary,
  fadeDepthOf,
  foldDecisionOf,
  foldMarkdownByLines,
  summarizeInput,
} from '@/lib/markdown'
import {
  bodyTextOf,
  printedOf,
  isApiError,
  isCancelled,
  isMachine,
  originLabel,
  originOf,
} from '@/lib/messageOrigin'
import type { ActivityRow, AgentDetailRow, FlatRow, NodeRow, QueuedMoreRow, RewoundRow } from '@/stores/transcript'
import { getNode, ownerCardOf, toggleCommand, toggleRaw, useRunningNow, useSubagents } from '@/stores/transcript'
import { toolInputCopyOf, toolOutputOf, toolResultCopyOf, type ToolOutput } from '@/lib/toolText'
import type { DiffPreviewRow, FoldRow } from '@/lib/transcriptFold'
import { handbackAgentOf, machineShapeOf } from '@/lib/machineMessage'
import { readContextReport } from '@/lib/contextReport'
import { ContextUsageCard } from './ContextUsageCard'
import { QueuedActions, SentEchoActions } from './QueuedActions'
import { SENT_ECHO_PREFIX } from '@/stores/sentEcho'
import { useOpenSubagent } from '@/lib/subagentSheetContext'
import { DiffPreview } from './DiffPreview'
import { DiffView } from './DiffView'
import { FoldEnd } from './FoldEnd'
import { FoldHeader } from './FoldHeader'
import { RunningRing } from '@/components/ui/RunningRing'
import { SlashCommandLine } from './SlashCommandLine'
import { formatDateTime, formatSentAt } from '@/lib/time'
import { useToday } from '@/lib/sessions'
import { CopyMessageButton } from './CopyMessageButton'
import { RewindControl } from './RewindControl'
import { RecordFields } from './RecordFields'

interface Props {
  cardId: CardId
  row: FlatRow
  /** 行そのものを渡す。巻き戻しの見出し行はノードではないので、IDでは足りない */
  onToggle: (row: FlatRow) => void
  /** 本文の開け閉め。子を出す操作とは別 */
  onToggleBody: (row: NodeRow) => void
}

/**
 * 種別ごとの見出し（ラベルと色）。
 *
 * **絵文字は使わない**（設計§5-1）。`DESIGN.md` §14.4 が正式 UI に OS 絵文字を使わないと
 * 定めており、行の見た目を作り直す今回は §35 の言う「新しく書くコード」に当たる。
 *
 * **発言には見出しが無い**（[`showsHeading`]）。利用者は右の吹き出し、アシスタントは
 * 本文そのもので読み分ける（設計§5-3）。
 */
function heading(node: Node): { label: string; tone: string } {
  switch (node.kind) {
    case 'user_message':
    // **待ちも利用者の発言である**（作業中に送った追加メッセージ 設計§7-1・
    // 2026-09-05 に作り直し）。読まれれば同じ文がこの種別で出てくるので、
    // **読まれる前と後で名乗りを変えない**。
    //
    // どちらも [`showsHeading`] が偽なので**この値は描かれない**。switch が総当たりを
    // 求めるので置いてあるだけで、**ここへ「待機中」と書き足さないこと**——状態は
    // 色で伝えると決めた（要件1-4）
    case 'queued_message':
      return { label: 'あなた', tone: 'text-sky-300' }
    case 'assistant_text':
      return { label: 'アシスタント', tone: 'text-emerald-300' }
    case 'thinking':
      return { label: '思考', tone: 'text-muted-foreground' }
    case 'tool_call':
      // **活動の行は暗く**（要望1・設計§12-1）。発言との主従を、明度でさらに開ける
      return { label: node.name === 'AskUserQuestion' ? '質問' : node.name, tone: 'text-violet-300/60' }
    case 'subagent':
      return { label: `サブエージェント ${node.agent_type}`, tone: 'text-amber-300' }
    case 'image':
      // **名乗りは出さない**（2026-12-07 の利用者の指定「この文字要らない」）。
      // 絵そのものが本文なので、上の「画像」の札は要らない
      return { label: '', tone: 'text-sky-300' }
    case 'unknown':
      // 同上。**未知のレコードは、いちばん静かでよい**（読む相手が居ないことのほうが多い）。
      //
      // **種別名は見出しの文へ混ぜない。** 括弧でくくって1本の文にすると、種別名が
      // 本文の字の流れに沈む（`ui_design` の 26）。描く側が等幅の札として別に出す
      // （[`recordTypeTag`]）。ここは名前だけを返す
      return { label: '未知のレコード', tone: 'text-orange-300/60' }
  }
}

/**
 * 見出しの行を出す種別か（設計§5-3）。
 *
 * **発言には出さない。** 利用者の発言は右寄せの吹き出しで、アシスタントの本文は
 * 太く明るい本文そのもので読み分ける——**主従はウェイトと明度で付ける**ので、
 * 箱にも罫線にも頼らない。
 *
 * **待ちにも出さない**（作業中に送った追加メッセージ 設計§7-1・2026-09-05 に作り直し）。
 * 「待機中」というラベルも `…` の記号も出さず、**状態は吹き出しの地の色だけで言う**
 * （要件1-4）。位置（常にいちばん下）と色の2つで読めるので、語は要らない。
 *
 * **思考にも出さない**（2026-12-28の利用者の指定）。くすんだ字の色で本文と読み分ける。
 */
function showsHeading(node: Node): boolean {
  return (
    node.kind !== 'user_message' &&
    node.kind !== 'assistant_text' &&
    node.kind !== 'queued_message' &&
    node.kind !== 'thinking'
  )
}

/**
 * 未知のレコードの種別名を、等幅の札として見出しの横へ出す。
 *
 * **読み手が知りたいのは「何の記録か」**で、種別名（`api-request-blob`・`cost-state` など）
 * はその唯一の手がかりになる。括弧で見出しの文へ詰めると、飾りの補足に見えて沈むので、
 * 等幅にして「記録の語」だと分かる形で分ける。
 *
 * 未知のレコード以外では何も描かない（[`heading`] が名前を持つのはここだけ）。
 */
function recordTypeTag(node: Node) {
  if (node.kind !== 'unknown') {
    return null
  }
  return (
    <span
      data-testid="record-type"
      className="shrink-0 font-mono text-xs leading-5 text-orange-300/70"
    >
      {node.record_type}
    </span>
  )
}

/**
 * 開け閉めの記号（設計§5-2）。
 *
 * **テキストのすぐ後ろに置く。** 右端揃えにすると、深いところで字下げが積み上がった
 * ときに尻の記号が潰れ、横並び（PJT 専用画面）では列が狭くてテキストと遠く離れる。
 */
function chevron(expanded: boolean): string {
  return expanded ? '⌄' : '›'
}

/**
 * ツールの状態を1文字で表す。
 *
 * **待ちには出さない**（作業中に送った追加メッセージ 設計§7-2・2026-09-05 に作り直し）。
 * 一時は `…` を借りていたが、待ちは**見出しごと持たない**器（吹き出し）へ移ったので、
 * 記号を置く場所そのものが無くなった。状態は色で言う（要件1-4）。
 */
function toolMark(node: Node): string {
  if (node.kind !== 'tool_call') {
    return ''
  }
  switch (node.status) {
    case 'ok':
      return '✓'
    case 'error':
      return '✗'
    case 'pending':
      return ''
  }
}

function RunningMark({ cardId, id, node }: { cardId: CardId; id: NodeId; node: Node }) {
  const owner = useSessionCard(ownerCardOf(cardId))
  if (useRunningNow(cardId, [id], owner)) {
    return <RunningRing className="self-center" />
  }
  return node.kind === 'tool_call' && node.status === 'pending' ? (
    <span data-testid="tool-status" className="text-muted-foreground">
      …
    </span>
  ) : null
}

/**
 * 折り畳んだ状態でも中身の見当がつくように、1行だけの要約を作る。
 *
 * **本文を持つ種別には出さない。** あちらは本文そのものが（整形されて）出ているので、
 * 横に同じものを並べる理由が無い。以前はここでも先頭200文字を出しており、短い本文では
 * **同じ文字が2回並んで**いた。
 *
 * ツールコールとサブエージェントには**残す**。あれは本文ではなく**入力の抜粋**
 * （どのファイルを・どのコマンドを）で、畳んだままでも見当が付く必要がある。
 */
function summary(node: Node): string {
  switch (node.kind) {
    case 'user_message':
    case 'assistant_text':
    case 'thinking':
    // 待ちも本文を常に全部出す器（吹き出し）に入ったので、要約する相手ではなくなった。
    // そもそも [`showsHeading`] が偽なので、この値は描かれない
    case 'queued_message':
      return ''
    case 'tool_call':
      return summarizeInput(node.input)
    // モデルの名前は PC ごとの表から引くので、[`SubagentModel`] が描く
    case 'subagent':
      return ''
    case 'image':
      // **元の名前を出す**（画像添付 設計§10-1）。ディスク上は採番した名前なので、
      // それを出しても押した人には何のことか分からない
      return node.file_name ?? ''
    case 'unknown':
      return ''
  }
}

/** 質問の行の要約。答えを待ったまま止まったかで言い方が変わるので、部品にしてある。 */
function AskSummary({ cardId, node }: { cardId: CardId; node: Extract<Node, { kind: 'tool_call' }> }) {
  return askSummary(node, useSessionEnded(ownerCardOf(cardId)))
}

/** 本文を常に出す種別か（＝開け閉めが子だけを担う種別か）。 */
function showsBodyAlways(node: Node): boolean {
  return (
    node.kind === 'user_message' ||
    node.kind === 'assistant_text' ||
    // **待ちも常に出す**（作業中に送った追加メッセージ 設計§7-1・2026-09-05 に作り直し）。
    // 先頭1行だけを覗かせる扱いをやめ、**利用者の発言とまったく同じ道**を通す
    // ——長ければ「続きを読む」で畳む。独自の規則を作らない（要件1-2）
    node.kind === 'queued_message' ||
    // 画像も常に出す。**畳んで名前だけにすると、何を送ったのかが読めない**
    // ——絵そのものが本文にあたる種別である（画像添付 設計§10-3）
    node.kind === 'image' ||
    // **思考も常に出す**（2026-12-03・利用者の指定「『思考 >』っていうの要らない。思考の本文は
    // ちゃんと表示しといてほしい」）。かつては先頭1行だけを覗かせ、見出しの記号で全文を開いて
    // いた。長い思考は発言と同じ「続きを読む」で畳む（しきい値は `foldLinesFor`）。
    // 会話の本文と見分けが付くのは、くすんだ字の色が残るためである
    node.kind === 'thinking'
  )
}

/**
 * 履歴の1行。**`memo` で包む。**
 *
 * 履歴が流れている間、ストアはフレームごとに通知する。包まないと、**見えている
 * 行すべてがそのたびにマークダウンを解析し直す**（折りたたみの `foldMarkdown` も同じ回数）。
 *
 * **包むだけでは効かない。** 呼ぶ側が `onToggle` / `onToggleBody` を毎回新しい関数で
 * 渡していると props が変わったことになるので、あちらも `useCallback` で安定させてある
 * （`TranscriptTree.tsx`）。**片方だけでは意味が無い**ので、直すときは2つ揃えること。
 */
export const TranscriptRow = memo(function TranscriptRow({
  cardId,
  row,
  onToggle,
  onToggleBody,
}: Props) {
  if (row.kind === 'rewound') {
    return <RewoundHeader row={row} onToggle={() => onToggle(row)} />
  }
  if (row.kind === 'fold') {
    return <FoldHeader row={row as FoldRow} onToggle={() => onToggle(row)} />
  }
  if (row.kind === 'fold-end') {
    return <FoldEnd row={row} onToggle={() => onToggle(row)} />
  }
  if (row.kind === 'activity') {
    return <ActivityHeader cardId={cardId} row={row} onToggle={() => onToggle(row)} />
  }
  if (row.kind === 'diff-preview') {
    return <DiffPreview cardId={cardId} row={row as DiffPreviewRow} onToggle={() => onToggle(row)} />
  }
  // **`FlatRow` を増やしたら、必ずここへ腕を足す。** この並びは `if` で書かれていて
  // 最後が `NodeRowView` へ落ちるので、**型検査では捕まらない**（新しい行が
  // `row.node` の無いまま流れ込む）
  if (row.kind === 'queued-more') {
    return <QueuedMore cardId={cardId} row={row} />
  }
  if (row.kind === 'agent-detail') {
    return <AgentDetail cardId={cardId} row={row} onToggle={() => onToggle(row)} />
  }
  if (row.kind === 'images') {
    // **束ねた並びから、画像のノードを引き直す。** 行はIDだけを持つ
    const items = imageItemsOf(row.members.map((id) => getNode(cardId, id)))
    return (
      <div data-testid="transcript-row" data-kind="images">
        <ImageBody items={items} cardId={cardId} />
      </div>
    )
  }
  return (
    <NodeRowView
      cardId={cardId}
      row={row}
      onToggle={() => onToggle(row)}
      onToggleBody={() => onToggleBody(row)}
    />
  )
})

function AgentDetail({ cardId, row, onToggle }: { cardId: CardId; row: AgentDetailRow; onToggle: () => void }) {
  return (
    <div
      data-testid="transcript-row"
      data-kind="agent-detail"
      data-expanded={row.expanded}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="py-1 text-sm"
    >
      <button
        type="button"
        aria-expanded={row.expanded}
        onClick={onToggle}
        className="text-muted-foreground hover:bg-muted/40 hover:text-foreground flex w-full items-center gap-2 rounded px-2 text-left"
      >
        {row.node.result == null ? '入力' : '入力・結果'}
        <span aria-hidden className="chevron-mark text-muted-foreground shrink-0 text-xs">
          {chevron(row.expanded)}
        </span>
      </button>
      {row.expanded && <ToolCallBody node={row.node} cardId={cardId} row={{ id: row.ownerId, rawOpen: row.rawOpen }} />}
    </div>
  )
}

/**
 * 出し切らなかった待ちの数だけを言う行
 * （作業中に送った追加メッセージ 設計§7-3 の天井）。
 *
 * **開けない。** 待ちは数秒で消えるものなので、全部読む道を作っても読み終わる前に
 * 入れ替わる。**押せないものを押せる顔にしない**ので、記号も出さない。
 *
 * **吹き出しにしない。** ここは件数を言うだけの静かな行で、**待ちそのものではない**
 * ——器を与えると、出し切らなかったぶんが1件の指示に見える。
 *
 * **置き場所は待ちの塊の中**（`stores/transcript.ts` の `pushQueued`）。塊ごと画面の
 * いちばん下へ回るので、**この行だけが届いた順の位置に取り残されることは無い**。
 */
function QueuedMore({ cardId, row }: { cardId: CardId; row: QueuedMoreRow }) {
  const ended = useSessionEnded(ownerCardOf(cardId))
  return (
    <div
      data-testid="transcript-row"
      data-kind="queued-more"
      data-count={row.count}
      className="py-1 pl-1 text-sm"
    >
      <div className="text-muted-foreground">ほか {row.count} 件{ended ? 'も待っていました' : 'が待っています'}</div>
      <QueuedActions cardId={cardId} rowId={row.id} />
    </div>
  )
}

/**
 * 取り消し・巻き戻し前のやりとりをまとめた見出し（設計§16）。
 *
 * `/rewind` したのに前のやりとりが並んでいると「巻き戻せていないのでは」と読める。
 * かといって消すと、何をやり直したのかが追えなくなる。既定で畳み、開けば読める形にする。
 */
function RewoundHeader({
  row,
  onToggle,
}: {
  row: RewoundRow
  onToggle: () => void
}) {
  return (
    <div
      data-testid="transcript-row"
      data-kind="rewound"
      data-expandable="true"
      data-expanded={row.expanded}
      className="py-0.5 text-sm"
    >
      <button
        type="button"
        data-testid="rewound-toggle"
        aria-expanded={row.expanded}
        onClick={onToggle}
        className="hover:bg-muted/40 flex w-full items-start gap-2 rounded px-2 text-left"
      >
        {/* 記号は他の行と揃えて**テキストの直後**に置く（設計§5-2） */}
        <span aria-hidden className="shrink-0">
          ⟲
        </span>
        <span className="shrink-0 font-medium text-slate-400">
          取り消し・巻き戻し前のやりとり {row.count}件
        </span>
        <span aria-hidden className="chevron-mark text-muted-foreground shrink-0 text-xs">
          {chevron(row.expanded)}
        </span>
      </button>
    </div>
  )
}

/**
 * 発言と発言の間の活動をまとめた行（設計§2・§3）。
 *
 * **ツール名を出さず、「やったこと」を過去形で書く。** 文言の組み立ては
 * `activitySummary()`（`lib/markdown.ts`）が持つ——**画面を描かずに機械で確かめられる
 * 判断**なので、部品側には置かない（設計§4-5）。
 *
 * **箱に入れない。** 吹き出しは利用者の発言だけに使い、活動は通常のウェイトと
 * くすんだ前景色で従に見せる（設計§5-3）。
 */
function ActivityHeader({ cardId, row, onToggle }: { cardId: CardId; row: ActivityRow; onToggle: () => void }) {
  const done = activitySummary(row.counts)
  const owner = useSessionCard(ownerCardOf(cardId))
  const running = useRunningNow(cardId, row.runningIds ?? [], owner, true)
  return (
    <div
      data-testid="transcript-row"
      data-kind="activity"
      data-depth={row.depth}
      data-expandable="true"
      data-expanded={row.expanded}
      data-member-count={row.members.length}
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="py-1 text-sm"
    >
      <button
        type="button"
        onClick={onToggle}
        className="hover:bg-muted/40 flex w-full items-start gap-2 rounded px-2 text-left"
      >
        <span className="text-fold-muted min-w-0 shrink truncate">
          {row.waiting}
          {running && <RunningRing className="ml-1.5 align-[-0.06em]" />}
          {done !== '' && (row.waiting ? `・${done}` : done)}
        </span>
        {row.failed > 0 && (
          <span data-testid="activity-failed" className="shrink-0 whitespace-nowrap text-red-400">
            失敗 {row.failed}
          </span>
        )}
        {row.diff && (
          <span data-testid="activity-diff" className="shrink-0 text-xs">
            <span className="text-emerald-400">+{row.diff.added}</span>{' '}
            <span className="text-red-400">-{row.diff.removed}</span>
          </span>
        )}
        <span aria-hidden className="chevron-mark text-muted-foreground shrink-0 text-xs">
          {chevron(row.expanded)}
        </span>
      </button>
    </div>
  )
}

function SubagentModel({ cardId, progress }: { cardId: CardId; progress?: SubagentProgress | null }) {
  const agentId = useSessionCard(ownerCardOf(cardId))?.agent_id ?? null
  const tables = useSettingsStore((state) => state.settings.model_tables)
  if (!progress?.model) {
    return null
  }
  const name = runningModelName(progress.model, null, modelTableFor(tables, agentId))
  return progress.effort === undefined ? name : `${name} ${progress.effort}`
}

function NodeRowView({
  cardId,
  row,
  onToggle,
  onToggleBody,
}: {
  cardId: CardId
  row: NodeRow
  onToggle: () => void
  onToggleBody: () => void
}) {
  const { label, tone } = heading(row.node)
  const mark = toolMark(row.node)
  const alwaysBody = showsBodyAlways(row.node)
  const withHeading = showsHeading(row.node)
  const head = withHeading && (
    <button
      type="button"
      disabled={!row.expandable}
      onClick={onToggle}
      // **押せない見出しは、乗せても明るくしない**（`enabled:`）。開けない行（画像など）の
      // 見出しは札にすぎず、明るくすると押せるものに見える
      className="enabled:hover:bg-muted/40 flex w-full items-start gap-2 rounded px-2 text-left disabled:cursor-default"
    >
      <span className={`font-medium ${row.node.kind === 'subagent' ? 'min-w-0 truncate' : 'shrink-0'} ${tone}`}>{label}</span>
      {/* **種別名は等幅の札で分ける**（未知のレコード）。
          括弧で見出しへ詰めると、記録の語が本文と同じ字の流れに沈む */}
      {recordTypeTag(row.node)}
      <RunningMark cardId={cardId} id={row.id} node={row.node} />
      {mark && (
        <span
          data-testid="tool-status"
          className={row.node.kind === 'tool_call' && row.node.status === 'error' ? 'text-red-400' : 'text-muted-foreground'}
        >
          {mark}
        </span>
      )}
      <span className="text-fold-muted min-w-0 shrink truncate" style={row.node.kind === 'subagent' ? { flexShrink: 0 } : undefined}>
        {row.node.kind === 'subagent' ? (
          <SubagentModel cardId={cardId} progress={row.node.progress} />
        ) : row.node.kind === 'tool_call' && row.node.name === 'AskUserQuestion' ? (
          <AskSummary cardId={cardId} node={row.node} />
        ) : (
          summary(row.node)
        )}
      </span>
      {/* 記号は**テキストのすぐ後ろ**。右端へ寄せない（設計§5-2） */}
      {row.expandable && (
        <span aria-hidden className="chevron-mark text-muted-foreground shrink-0 text-xs">
          {chevron(row.expanded)}
        </span>
      )}
    </button>
  )

  // 本文を持つ種別は開け閉めに関わらず常に出す。ここを `row.expanded` で囲うと、
  // 子を畳んだ瞬間に本文まで消えて操作が1つに戻ってしまう
  //
  // **器の作り分けは `MarkdownBody` が持つ**（フェーズ11・設計§6-7-2）。帯を器そのものへ
  // 敷くようになったので、器を知っているのは帯を出す側でなければならない——ここで
  // 吹き出しを巻くと、**帯を出す判断と器が別の部品に分かれて必ずずれる**
  const body = !row.apart && (alwaysBody || row.expanded) && (
    <RowBody node={row.node} cardId={cardId} row={row} onToggleBody={onToggleBody} />
  )

  const openSubagent = useOpenSubagent()
  const openButton = row.node.kind === 'subagent' && openSubagent !== null && (
    <button
      type="button"
      data-testid="subagent-open"
      onClick={() => openSubagent(row.id)}
      className="bg-foreground/10 text-muted-foreground hover:bg-foreground/15 hover:text-foreground ml-1 shrink-0 rounded-full px-2.5 py-0.5 text-xs"
    >
      開く
    </button>
  )

  return (
    <div
      data-testid="transcript-row"
      data-kind={row.node.kind}
      data-echo={row.id.startsWith(SENT_ECHO_PREFIX) ? 'true' : undefined}
      data-depth={row.depth}
      // **開けるかどうかを出す。** `data-expanded` は開けない行でも `true` になりうるので、
      // これだけを見て「開いている」と読むと**ほぼ全部の行に当たる**（実際に踏んだ——
      // Selected の印が全行に付き、「選ばれたもの」を示さなくなっていた）
      data-expandable={row.expandable}
      data-expanded={row.expanded}
      data-foldable={row.foldable}
      data-body-open={row.bodyOpen}
      // 入れ子の深さは余白で見せる。1段あたり 1.25rem
      style={{ paddingLeft: `${row.depth * 1.25}rem` }}
      className="py-1 text-sm"
    >
      {openButton ? (
        <div className="flex min-w-0 items-center">
          <div className="min-w-0 flex-1">{head}</div>
          {openButton}
        </div>
      ) : (
        head
      )}
      {body}
      {row.node.kind === 'queued_message' &&
        (row.id.startsWith(SENT_ECHO_PREFIX) ? (
          <SentEchoActions cardId={cardId} rowId={row.id} />
        ) : (
          <QueuedActions cardId={cardId} rowId={row.id} />
        ))}
    </div>
  )
}

/**
 * 送った画像を出す（画像添付 設計§10-3）。
 *
 * **`Node` に絵は載っていない。** 載っているのは置き場所だけなので、ここで
 * **生ファイルの口から取り返す**——履歴を配るたびに画像が線に乗るのを避けるための
 * 分け方で、`FileView` が画像を出すのと同じ道である。
 *
 * **`<img src>` に口の URL を直に渡さない。** `<img>` の失敗は理由を運べないので、
 * 断られたのか壊れているのかを画面が言えなくなる（`readBlob` が先に状態を見る）。
 *
 * # 消えた添付は「読めません」と言い分ける
 *
 * 添付は3カ月で掃かれるが、**記録には置き場所が残り続ける**（掃除は記録を触らない）。
 * だから古い履歴を開くと 404 になる。これは壊れているのではなく**期限が来ただけ**
 * なので、そう言う（§10-5）。
 */
/**
 * 打ったスラッシュコマンドの行を、カードの情報に繋ぐ
 * （`人が打っていないものを、人の発言として出さない` 設計§11）。
 *
 * **hook をここへ閉じる。** `RowBody` で `useSessionCard` を呼ぶと、
 * スラッシュコマンドでない行まで購読することになる——見えている行の数だけ
 * 無駄が増える。
 */
function SlashCommandHead({
  cardId,
  row,
  typed,
}: {
  cardId: CardId
  row: NodeRow
  typed: string
}) {
  const session = useSessionCard(ownerCardOf(cardId))
  if (typed.startsWith('!')) {
    return (
      <div className="slash-line mt-1">
        <code
          data-testid="shell-command"
          className="slash-command block px-1 font-mono text-[0.95em] font-medium [overflow-wrap:anywhere] whitespace-pre-wrap"
        >
          {typed}
        </code>
      </div>
    )
  }
  return (
    <SlashCommandLine
      typed={typed}
      open={row.commandOpen}
      host={hostOf(session?.agent_id)}
      project={session?.project}
      onToggle={() => toggleCommand(cardId, row.id)}
    />
  )
}

/**
 * `/context` の報告なら、先頭を絵にして `head` へ出す。**それ以外の行では何も描かない。**
 *
 * # 二段で倒れる
 *
 * 1. **そもそも `/context` の報告か**（`machineShapeOf`）——違えば `null`
 * 2. **中身が読めたか**（`readContextReport`）——読めなければ `null`
 *
 * 2つ目が要るのは、**分類が当たっても中身が読めないこと**があるためである（claude の
 * 版が変わって見出しの字が変わる等）。そのときは**絵を出さず、原文だけが出る**——
 * `machineMessage.ts` の作法（「読めなければ、元の字をそのまま返す」）と同じ側へ倒す。
 *
 * **hook を持たない**ので、[`SlashCommandHead`] のように別部品へ閉じ込める必要は無い。
 */
function ContextUsageHead({ node }: { node: Node }) {
  if (!isMachine(node) || printedOf(node) !== undefined) {
    return null
  }
  const text = bodyTextOf(node)
  if (machineShapeOf(text) !== 'context_usage') {
    return null
  }
  return <ContextUsageCard report={readContextReport(text)} />
}

type ImageNode = Extract<Node, { kind: 'image' }>

const IMAGE_TILE = 'size-24 shrink-0 overflow-hidden rounded-md'

function ImageBlank({ text }: { text: string }) {
  return (
    <div
      data-testid="transcript-image-blank"
      className={`${IMAGE_TILE} bg-foreground/10 text-foreground/75 flex items-center justify-center p-1.5 text-center text-[11px] leading-snug`}
    >
      <span data-tip-cut={text} className="line-clamp-5 min-w-0 [overflow-wrap:anywhere] [text-wrap:balance]">{text}</span>
    </div>
  )
}

/**
 * 画像1枚の正方形の札と、大きく見る窓（2026-12-07 の要望64・2026-12-09 の要望66）。
 *
 * **束ねた行では、この札を横に並べて折り返す。** 絵の読み込みは1枚ずつ行う。
 */
function ImageTile({ id, node, cardId }: { id: string; node: ImageNode; cardId: CardId }) {
  const session = useSessionCard(ownerCardOf(cardId))
  const host = hostOf(session?.agent_id)
  const [拡大, set拡大] = useState(false)
  const path = node.path
  const { url, error } = useSharedBlob(host, path)

  // 置き場所そのものが無い（claude がクリップボードから直に受けた画像。§21 読み替え1）。
  // **絵は出せないが、画像があったことは出せる**
  if (path === null) {
    return <ImageBlank text="この画像は手元に残っていません" />
  }
  if (error !== null) {
    return <ImageBlank text={error} />
  }
  if (url === null) {
    return <ImageBlank text="読み込み中…" />
  }
  const 名前 = node.file_name ?? '添付した画像'
  return (
    <>
      <button
        type="button"
        data-testid="transcript-image"
        data-image-id={id}
        aria-label={`${名前} を大きく見る`}
        data-tip={名前}
        onClick={() => set拡大(true)}
        className={`${IMAGE_TILE} border-foreground/10 border`}
      >
        <img src={url} alt={名前} className="size-full object-cover" />
      </button>
      {拡大 && (
        <ImagePreview
          name={node.file_name ?? 'image.png'}
          src={url}
          testId="transcript-image-preview"
          onClose={() => set拡大(false)}
        />
      )}
    </>
  )
}

/**
 * 画像の行。**正方形の札を横に並べ、幅に収まらなければ折り返す**（要望66）。
 * 1枚のときも束ねた行も、同じ入れ物を使う（見た目を分けない）。
 */
function ImageBody({
  items,
  cardId,
  className = 'mt-1 ml-2',
}: {
  items: { id: string; node: ImageNode }[]
  cardId: CardId
  className?: string
}) {
  return (
    <div className={`bubble-images flex flex-wrap gap-2 ${className}`}>
      {items.map((item) => (
        <ImageTile key={item.id} id={item.id} node={item.node} cardId={cardId} />
      ))}
    </div>
  )
}

function imageItemsOf(nodes: readonly (TreeNode | undefined)[]): { id: string; node: ImageNode }[] {
  return nodes.flatMap((item) => (item?.node.kind === 'image' ? [{ id: item.id, node: item.node }] : []))
}

function queuedImageItemsOf(id: string, node: Node): { id: string; node: ImageNode }[] {
  if (node.kind !== 'queued_message') {
    return []
  }
  return (node.images ?? []).map(({ path, number }, at) => ({
    id: `${id}:image:${at}`,
    node: { kind: 'image', path, media_type: null, file_name: null, number },
  }))
}

const INLINE_SHAPE = `${INLINE_THUMB} mx-[0.12em] align-[-0.125em]`

function InlineImage({ node, cardId }: { node: ImageNode; cardId: CardId }) {
  const session = useSessionCard(ownerCardOf(cardId))
  const [open, setOpen] = useState(false)
  const path = node.path
  const { url, error } = useSharedBlob(hostOf(session?.agent_id), path)

  const reason =
    path === null ? 'この画像は手元に残っていません' : (error ?? (url === null ? '読み込み中…' : null))
  if (reason !== null || url === null) {
    return (
      <span
        data-testid="inline-image-blank"
        role="img"
        aria-label={reason ?? undefined}
        data-tip={reason ?? undefined}
        className={`${INLINE_SHAPE} bg-foreground/10`}
      />
    )
  }
  const name = node.file_name ?? '添付した画像'
  return (
    <>
      <button
        type="button"
        data-testid="inline-image"
        aria-label={`${name} を大きく見る`}
        data-tip={name}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          setOpen(true)
        }}
        className={INLINE_SHAPE}
      >
        <img src={url} alt="" className="size-full object-cover" />
      </button>
      {open && (
        <ImagePreview
          name={node.file_name ?? 'image.png'}
          src={url}
          testId="transcript-image-preview"
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function PendingImageMark() {
  return (
    <span
      data-testid="inline-image-pending"
      role="img"
      aria-label="画像"
      data-tip="画像"
      className={`${INLINE_SHAPE} bg-foreground/10`}
    >
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        className="size-full"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.3}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="10.5" cy="5.5" r="1.5" />
        <path d="M2.5 12.5 6 8l3 3.5 1.5-1.5 3 2.5" />
      </svg>
    </span>
  )
}

interface ImageMarks {
  cardId: CardId
  items: { id: string; node: ImageNode }[]
  numbers: ReadonlyMap<number, number>
  pending: boolean
}

const ImageMarksContext = createContext<ImageMarks | null>(null)

function ImageMark({ node, children }: ComponentProps<'span'> & ExtraProps) {
  const marks = useContext(ImageMarksContext)
  const at = marks?.numbers.get(Number(node?.properties.dataNumber))
  const item = at === undefined ? undefined : marks?.items[at]
  if (!marks || !item) {
    return marks?.pending ? <PendingImageMark /> : <>{children}</>
  }
  return <InlineImage key={item.id} node={item.node} cardId={marks.cardId} />
}

/**
 * コピーのボタンで写す全文。**畳む前の本文**で、空なら打ったスラッシュコマンドの形、
 * どちらも空なら出さない（写すものが無い）。
 */
function copyTextOf(node: Node): string | undefined {
  const text = printedOf(node) ?? bodyTextOf(node)
  if (text.trim() !== '') {
    return text
  }
  if (node.kind === 'user_message' && node.command) {
    return node.command.typed
  }
  return undefined
}

/** 行の中身。本文は整形して出し、ツールの中身は現状のまま出す。 */
function RowBody({
  node,
  cardId,
  row,
  onToggleBody,
}: {
  node: Node
  cardId: CardId
  row: NodeRow
  onToggleBody: () => void
}) {
  switch (node.kind) {
    case 'user_message':
    // **待ちも同じ腕を通す**（作業中に送った追加メッセージ 設計§7-1・2026-09-05 に
    // 作り直し）。待ちは**まだ読まれていない利用者の発言**そのものなので、
    // 器・畳み方・しきい値のどれも別立てにしない（要件1-1・1-2）。
    //
    // **待ちであることは、器の地の色だけで言う**——[`MarkdownBody`] が
    // `speech-bubble-queued` を足し、`index.css` が `--bubble-ground` を青から
    // 作った暗い青へ差し替える。**派生元を差し替える形にしてある**ので、
    // 吹き出しの中の囲みコード・表・引用も自動で付いてくる（要件1-3）
    case 'queued_message':
    case 'assistant_text': {
      // 発言は**主**。太めのウェイトと明るい前景色で、活動の行と読み分ける（設計§5-3）
      //
      // **器は種別で分ける**（フェーズ11・設計§6-7-2）。利用者は吹き出し、アシスタントは
      // 平たい器。**アシスタントにも器を用意する**のは、帯を器そのものへ敷くようになった
      // ためで、無いと帯がページの地へ直に透ける（要望③の実体）。**片方だけ直さないこと**
      const items = [...imageItemsOf(row.images ?? []), ...queuedImageItemsOf(row.id, node)]
      const text = bodyTextOf(node)
      const numbers = sentMarkImages(
        text,
        items.map((item) => item.node),
      )
      const full = node.kind === 'queued_message' ? undefined : copyTextOf(node)
      const copy = full === undefined || numbers.size === 0 ? full : withoutSentMarks(full, numbers)
      const pending =
        node.kind === 'queued_message' &&
        !row.id.startsWith(SENT_ECHO_PREFIX) &&
        items.length === 0 &&
        hasSentMarks(text)
      return (
        <MarkdownBody
          cardId={cardId}
          // **打った形は本文に入らない**（設計§11-4）。押せる部品として `head` が
          // 別に描くので、本文へ混ぜると同じ字が2つ並ぶ。継ぐ判断は `bodyTextOf` が
          // 持つ——ここで `if` を書かない
          text={text}
          // **写せるのは利用者の発言とアシスタントの本文だけ**（待ちの発言は含めない）。
          // 渡すのは畳む前の全文で、畳んでいても見えているぶんだけにならない
          copyText={copy?.trim() === '' ? undefined : copy}
          imageMarks={numbers.size > 0 || pending ? { cardId, items, numbers, pending } : undefined}
          row={row}
          shell={node.kind === 'assistant_text' ? 'panel' : 'bubble'}
          // **エラーは赤い字にする**（利用者の指定。設計§14-2）。色は `DESIGN.md` §11.2 の
          // Negative で、**この画面で既にエラーへ当てている `text-red-400` をそのまま使う**
          // （ツールコールの失敗・差分の削除行と同じ）。新しい色を増やさない
          //
          // **アシスタントの本文は 350**（利用者の指定・2026-12-03・2026-12-06）。500 だと日本語が Medium の字形で描かれ、長い返事が
          // 重く見えた。利用者の吹き出しは頼まれていないので 500 のまま
          tone={
            isApiError(node)
              ? 'text-red-400 font-medium'
              : node.kind === 'assistant_text'
                ? 'text-foreground font-[350] [&_strong]:[-webkit-text-stroke:0.3px_currentColor]'
                : 'text-foreground font-medium'
          }
          error={isApiError(node)}
          images={
            items.length > 0 ? (
              <ImageBody
                items={items}
                cardId={cardId}
                className={text.trim() === '' ? 'mt-1 bubble-images-alone' : 'mt-1 mb-2'}
              />
            ) : undefined
          }
          // **スラッシュコマンドのときだけ部品を作る。** 作らない行でも `useSessionCard`
          // を呼ばずに済むよう、hook は [`SlashCommandHead`] の中に閉じてある
          rewind={
            node.kind === 'user_message' ? (
              <RewindControl cardId={cardId} nodeId={row.id} />
            ) : undefined
          }
          head={
            node.kind === 'user_message' && node.command ? (
              <SlashCommandHead cardId={cardId} row={row} typed={node.command.typed} />
            ) : (
              // **`/context` の報告だけ、先頭を絵にする**（コンテキストの残量 設計§8）。
              // 同じ `head` の口を使うので、**新しい畳み方も新しい記号も作っていない**
              <ContextUsageHead node={node} />
            )
          }
          onToggleBody={onToggleBody}
        />
      )
    }
    case 'thinking':
      // **発言と同じ道で畳む**（2026-12-03）。長ければ末尾を薄れさせ、下に「続きを読む」を出す。
      // かつては見出しの記号で開け閉めし、畳んでいるあいだ先頭1行だけを覗かせていた。
      //
      // **字の色と大きさは変えない**（利用者の指定「背景色・文字色・サイズは今のまま」）。
      // 器も持たせない（`shell="none"`）——帯はこの器なしの箱にも敷ける
      return (
        <MarkdownBody
          cardId={cardId}
          text={bodyTextOf(node)}
          row={row}
          shell="none"
          tone="text-muted-foreground"
          onToggleBody={onToggleBody}
        />
      )
    case 'tool_call':
      return <ToolCallBody node={node} cardId={cardId} row={row} />
    case 'image':
      return <ImageBody items={[{ id: row.id, node }]} cardId={cardId} />
    case 'unknown':
      return <UnknownRecordBody cardId={cardId} row={row} raw={node.raw} />
    default:
      return null
  }
}

/**
 * 「生の JSON」の開け閉め（構造化ビューの展開表示を整えるイシュー）。
 *
 * **開いた状態はストアに持つ**（`stores/transcript.ts` の `rawOpen`）。仮想化で
 * 画面の外へ出た行は DOM ごと消えるので、部品の `useState` や `<details>` の状態では
 * 上へ送って戻るたびに閉じてしまう——大きな記録では毎回開き直すことになる。
 */
function RawJsonToggle({
  cardId,
  row,
  value,
}: {
  cardId: CardId
  row: Pick<NodeRow, 'id' | 'rawOpen'>
  value: unknown
}) {
  return (
    <div className="mt-2">
      <button
        type="button"
        data-testid="raw-json-toggle"
        aria-expanded={row.rawOpen}
        onClick={() => toggleRaw(cardId, row.id)}
        className="text-muted-foreground hover:text-foreground cursor-pointer text-xs"
      >
        生の JSON を表示
        {/* **行の開閉の記号は使わない。** あちらは「この行を開く」の印で、行が開くと
            シアンになる。ここは記録の中の別の開閉なので、同じ印を借りるとどちらの
            状態を指しているか読めなくなる */}
        <span aria-hidden className="ml-1 text-[10px]">
          {chevron(row.rawOpen)}
        </span>
      </button>
      {row.rawOpen && (
        <pre className="text-muted-foreground mt-1 max-h-64 overflow-auto font-mono text-xs">
          {JSON.stringify(value, null, 2)}
        </pre>
      )}
    </div>
  )
}

/**
 * 未知のレコードの中身（項目名と値の組＋生の JSON）。
 *
 * **生の JSON を消さない。** 組は最上位から葉まで全部を出すが、記録の形をそのまま
 * 確かめたい場面（パーサの直し・記録の照合）のために、全文を開ける道を残す。
 * ここを外すと、以前より読める情報が減る。
 */
function UnknownRecordBody({
  cardId,
  row,
  raw,
}: {
  cardId: CardId
  row: NodeRow
  raw: unknown
}) {
  return (
    <div
      data-testid="unknown-record-body"
      className="record-scope row-shell mt-1 ml-2 text-xs"
    >
      {/* **縦の上限は前と同じ**（16rem）。1件の記録が画面を丸ごと占有しない */}
      <div className="max-h-64 overflow-auto">
        <RecordFields value={raw} />
      </div>
      <RawJsonToggle cardId={cardId} row={row} value={raw} />
    </div>
  )
}

/**
 * 本文をマークダウンとして出す。
 *
 * **生の HTML は素通しする（`skipHtml` を付けない）。** `FileView`（ファイル閲覧）は
 * 消しているが、あちらには「生テキストで見る」という**確かめる先がある**。履歴には
 * 元の JSONL を開く道が画面のどこにも無いので、消すと利用者は消えたことに気づけない。
 * 残った HTML は `react-markdown` がテキストノードへ落とすので、**描かれることは無い**。
 *
 * 改行の決まりは `lib/markdown.ts` の `REMARK_PLUGINS` ／ `REHYPE_PLUGINS` が持つ（素の改行と
 * `<br/>` の2つ。あちらの表を見ること）。**ここと `FileView` は同じ配列を使う**（画像のある行だけ、
 * [`IMAGE_REHYPE_PLUGINS`] で段が1つ多い）ので、同じ字を
 * 貼れば同じ見え方になる。**`rehype-raw` は入れない**——入れないこと自体が「任意の HTML を
 * 描く道が無い」の実体になっている。
 */
function SentAt({ ts, className = '' }: { ts: number; className?: string }) {
  useToday()
  const 字 = formatSentAt(ts)
  if (字 === null) {
    return null
  }
  return (
    <time
      data-testid="sent-at"
      dateTime={new Date(ts).toISOString()}
      data-tip={formatDateTime(ts) ?? undefined}
      className={`text-muted-foreground/80 text-[11px] leading-none whitespace-nowrap tabular-nums ${className}`}
    >
      {字}
    </time>
  )
}

function ReporterName({ cardId, agent }: { cardId: CardId; agent: string }) {
  const name = useSubagents(ownerCardOf(cardId)).find((entry) => entry.id === `agent:${agent}`)?.name
  return name ? `「${name}」` : null
}

function MarkdownBody({
  cardId,
  text,
  copyText,
  row,
  shell,
  tone,
  error = false,
  images,
  head,
  rewind,
  imageMarks,
  onToggleBody,
}: {
  cardId: CardId
  text: string
  /** 写す全文。**渡したときだけ**コピーのボタンを出す（`CopyMessageButton`） */
  copyText?: string
  /** 行そのもの。畳むかどうかと、誰が入れたかをここから引く */
  row: NodeRow
  /**
   * 帯を敷く器（フェーズ11・設計§6-7-2）。
   *
   * **帯は器そのものに敷く。** 本文の箱に敷くと、吹き出しの内側余白のぶんだけ
   * 左右と下が届かず、「中に貼った紙」に見える（要望①の実体）。
   */
  shell: 'bubble' | 'panel' | 'none'
  /** 主従を付けるウェイトと明度（設計§5-3） */
  tone: string
  /**
   * API のエラーとして書かれた本文か（設計§14-2）。**器へ地を持たせるかを決める。**
   *
   * **`tone` と別に渡すのは、字と器で効き先が違うから**である。字は `tone` が、
   * 器はこちらが決める——1つにまとめると、器を持たない `shell='none'` の行にも
   * 地の指定が付いてまわる。
   */
  error?: boolean
  images?: React.ReactNode
  /**
   * 本文の**手前**に置く部品（設計§11-4）。打ったスラッシュコマンドの行がここへ来る。
   *
   * **本文の外なので、畳みの行数には数えない**——`origin-label` と同じ扱いである。
   */
  head?: React.ReactNode
  /**
   * 「ここへ巻き戻す…」の入口（操作の強化 設計§4-4）。**右から出る吹き出しの左下**、コピーの
   * すぐ右に置く（`DESIGN.md` §60）。人の発言にだけ渡す。
   */
  rewind?: React.ReactNode
  imageMarks?: ImageMarks
  onToggleBody: () => void
}) {
  // 畳んでいる行だけを持つ。**種別を引くために行そのものが要る**——1段目は器ごとに
  // 違う（設計§4-6）ので、判断する純関数に `kind` を渡す。**ここで `if (isUser)` を
  // 書かないこと**——しきい値の在り処が2つになる（設計§4-5）
  const foldedRow = row.foldable && !row.bodyOpen ? row : null
  const folded = foldedRow
    ? foldMarkdownByLines(text, foldDecisionOf(foldedRow.node).lines)
    : null
  const body = folded ? folded.head : text
  // 途中で切れたコードブロックの終わり（足した閉じフェンスの位置）。[`CodeBlock`] が読む
  const fenceClosedAt = folded ? folded.fenceClosedAt : null
  // 畳んだときだけ末尾をフェードさせる（設計§6-4）。`fadeDepthOf` は畳まない本文へ `null` を
  // 返すので、**猶予に入って畳まなかった本文にも出ない**——ここで条件を書き足さないこと
  const fade = foldedRow ? fadeDepthOf(foldedRow.node) : null

  // **帯の高さの段は器が持つ**（設計§6-7-2）。`--fade-band` は `.body-fade` が定義して
  // 子へ継承させるので、器へ載せれば内側の `.body-fade-text` にもそのまま届く
  const fadeClass = fade ? ` body-fade body-fade-${fade}` : ''

  // まだ読まれていない待ちか（作業中に送った追加メッセージ 設計§7-1・2026-09-05）。
  //
  // **色は `index.css` が持つ。** ここで足すのはクラス1つだけで、値は1文字も書かない
  // ——`--bubble-ground` を1箇所で持つ約束（`index.css` の `.speech-bubble`）が、
  // 本体と中の面の全部を同時に動かす仕掛けである
  const queued = row.node.kind === 'queued_message'

  // 人が打っていないものか（`人が打っていないものを、人の発言として出さない` 設計§6）。
  //
  // **判断は `messageOrigin.ts` の純関数が持つ。** ここで `?? 'unmarked'` を書かない
  // ——既定への倒し込みが2箇所になる（設計§2-5）
  //
  // **待ちより先に決める。** 待ちの地の色は機械の地を上書きしうるので、順序が要る（下記）
  const machine = isMachine(row.node)
  const answered =
    row.node.kind === 'user_message' &&
    (row.node.printed !== undefined || machineShapeOf(row.node.text) === 'local_command_stdout')
  const label = !machine ? '' : answered ? 'コマンドの結果' : originLabel(originOf(row.node))
  const reporter = row.node.kind === 'user_message' && !answered ? handbackAgentOf(row.node.text) : null

  // **待ちの地の色は、人の行にだけ当てる**（設計§17-4）。
  //
  // あれは**青から作った色**で（`index.css` の「青を動かせば待機中も付いてくる」）、
  // 機械の地を上書きすると**種別ごとの色が消える**。特異度でも
  // `.speech-bubble.speech-bubble-queued` (0,2,0) が `.speech-bubble-machine` (0,1,0)
  // に勝つので、**待ちの多数派である「差し込まれた文」が丸ごと待ちの色になっていた**。
  //
  // **機械の行から失うものは無い。** 待ちであることは名乗りの行が既に言っており、
  // この色は「人が送ったがまだ読まれていない」を表すために作ったものである
  const queuedClass = queued && !machine ? ' speech-bubble-queued' : ''

  // 読まれる前に取り消された発言（設計§15）。**地は「待ち」と同じ**——どちらも
  // 「claude に読まれていない」の一言で説明できる状態なので、`DESIGN.md` §11.2 の
  // 判定に従って同じ色にする。**分けるのは形（打ち消し線）のほう**
  const cancelled = isCancelled(row.node)
  const cancelledClass = cancelled ? ' speech-bubble-cancelled' : ''

  const inner = (
    <>
      {head}
      {/* 本文は**主役**なので、地の色で出す（`FileView` と同じ扱い）。
          要約を横に出していた頃の名残で薄い色にしていると、見出しも強調も
          本文と同じ灰色になって、整形した意味がほとんど消える（実物で確認） */}
      {/* **層を2つに分ける**（設計§6-6）。`mask-image` は**その要素の擬似要素にも効く**ので、
          マスクを掛けた要素へ色のティントを足すと、**帯がいちばん濃くあるべき末尾で、
          ティントごと消される**。外（器）が色、中（本文）が文字を消すマスク。

          **`prose-dashboard` は内側のまま**にする。`> :first-child` などが**直下の子**を
          見ているので、間に箱を挟むと余白が変わる */}
      <div
        data-testid="row-body"
        data-fade={fade ?? undefined}
        // **ウェイトと色はここに残す**（継承するので内側でも効く）。行の主従を読む側は
        // `row-body` を見るので、ここから動かすと「発言が強い」の検査が空振りする
        className={tone}
      >
        <div className={`prose-dashboard prose-body${fade ? ' body-fade-text' : ''}`}>
          <FenceCutContext.Provider value={fenceClosedAt}>
            <ImageMarksContext.Provider value={imageMarks ?? null}>
              <ProseMarkdown text={body} withImages={imageMarks !== undefined} />
            </ImageMarksContext.Provider>
          </FenceCutContext.Provider>
        </div>
      </div>
      {/* **帯そのものを押せるようにする**（設計§6-7-5・要望10）。畳んでいるあいだだけ、
          帯の**下9割**に押す面を1枚重ねる。**擬似要素では押せない**ので実要素で足す
          （フェーズ11 で実測。`elementFromPoint` の返り先にならない）。

          **上1割は残す。** 帯の上端はほぼ透明で本文と見分けが付かないので、そこまで
          押せるようにすると**本文を読むためのクリックが開く操作になる** */}
      {row.foldable && fade && (
        <div
          data-testid="body-hitbox"
          aria-hidden
          onClick={onToggleBody}
          className="body-hitbox"
        />
      )}
      {row.foldable && (
        <button
          type="button"
          data-testid="body-toggle"
          onClick={onToggleBody}
          // **ただの文字にする**（要望10）。地・枠・影・角丸は持たない——押せることは
          // **面の広さと文字の大きさ**が伝える（`DESIGN.md` §13.2 の Main Item へ上げてある）。
          //
          // 畳んでいるあいだは帯の上へ重ね、**左右中央・帯の中央よりやや下**に置く。
          // 開いているときは重ねる相手が無いので流れの中に置く
          // **明るく出す。** プレートを外した以上、地を持たないぶんを**コントラストで
          // 読ませる**しかない——くすんだ色のままだと、薄れかけの本文と混ざって
          // 読めなくなる（狭い窓で実際にそうなった）。装飾ではなく可読性の手当てである
          // **行の高さを詰める**（`leading-none`）。既定の行送りだと箱が 20px になり、
          // **いちばん浅い段の帯（1行＝19.5px）より背が高くなって、帯からはみ出す**——
          // 狭い窓ではフェード中の最終行と重なった。字の大きさは変えずに箱だけ詰めれば、
          // どの段でも帯の中へ収まり、「中央よりやや下」も成立する
          // **開いているときも左右中央**（要望11）。**浮かせない**——帯が無いので重ねる
          // 相手が無い（設計§6-7-3）。流れの中で中央に置き、**上の余白は倍**（`mt-2`）
          className={`text-foreground body-toggle text-sm leading-none font-medium${
            fade ? ' body-toggle-float' : ' mx-auto mt-2 block'
          }`}
        >
          {row.bodyOpen ? '畳む' : '続きを読む'}
        </button>
      )}
    </>
  )

  if (shell === 'bubble') {
    // 利用者の発言だけを右寄せの吹き出しにする（設計§5-3）。幅いっぱいにすると
    // 右寄せであることが読み取れなくなるので、本文の70%を上限にする
    // **窓の端から少し空ける**（設計§5-4）。吹き出しを右端へぴったり付けると、
    // 角丸が枠に接して窮屈に見える
    //
    // **まだ読まれていない待ちも、この器に入る**（作業中に送った追加メッセージ
    // 設計§7-1・2026-09-05）。**足すのは1クラスだけ**で、形も幅も角の丸みも動かさない
    // ——動かすと、読まれた瞬間に同じ文の見た目が変わってしまう（要件1-6）
    // **人が打っていないものは、逆側（左）から出す**（利用者の指定・設計§6-4）。
    // 角ばった角の側も左右を入れ替える——`.speech-bubble-machine` が持つ
    return (
      <div className={machine ? 'flex justify-start pl-2' : 'flex justify-end pr-2'}>
        {/* **吹き出しの横の空きに置く**（人は左下・機械は右下）。吹き出しの幅は 70%／77% までなので
            空きが残り、行の高さは吹き出しが決める。下端は吹き出しの最終行にそろえる */}
        {!machine && (
          <div className="mr-1 mb-2 flex items-center gap-1.5 self-end">
            <SentAt ts={row.ts} />
            {copyText !== undefined && <CopyMessageButton text={copyText} />}
            {rewind}
          </div>
        )}
        <div
          data-testid="user-bubble"
          // 読まれる前かどうかを、機械が読める形でも出す。**色だけを見て確かめると、
          // 派生の計算（`color-mix`）まで背負うことになる**
          data-queued={queued ? 'true' : undefined}
          // 誰が入れたかも、機械が読める形で出す（色と位置を見て確かめずに済む）
          data-origin={machine ? originOf(row.node).kind : undefined}
          // **フェードの地を渡す必要は無い**（設計§6-2）。ティントは半透明なので、
          // 透けるのは実際にこの吹き出しの地である。
          //
          // 角丸（角ばった角を含む）は `.speech-bubble` が持つ。**地の色もあちらが
          // 1箇所で持つ**ので、ここで `bg-*` を重ねないこと——2箇所になった時点でずれる
          // **上限は、人が 70%・機械が 77%**（2026-09-06・利用者の指定「人間以外の
          // メッセージの吹き出しの横幅上限を1.1倍にして。人間の方は今のまま」）。
          //
          // **行の設計§5-3 の「幅いっぱいにしない」と矛盾しない。** あちらが 70% にした
          // 理由は「**右寄せであることが読み取れなくなる**」ことで、**左寄せの機械には
          // 当たらない**——それでも 77% なら 23% の余白が残るので、左に寄っていることは読める
          className={`speech-bubble row-shell mt-1 ${
            machine ? 'max-w-[77%]' : 'max-w-[70%]'
          }${machine ? ' speech-bubble-machine' : ''}${queuedClass}${cancelledClass}${fadeClass}`}
        >
          {/* **誰が入れたかを名乗らせる**（利用者の指定・設計§1-1）。開かないと
              出どころが分からない状態にしない。**この1行は本文の外**なので、
              畳みの行数には数えない */}
          {/* **色はここに書かない。** 地が種別ごとに変わるので、琥珀を直に書くと
              朱やオレンジの上で濁る。`index.css` が `--bubble-ground` から作る（設計§16-2） */}
          {label !== '' && (
            <div data-testid="origin-label" className="mb-1 text-[11px] font-bold">
              {label}
              {reporter !== null && <ReporterName cardId={cardId} agent={reporter} />}
            </div>
          )}
          {images}
          {inner}
        </div>
        {machine && (
          <div className="ml-1 mb-2 flex items-center gap-1.5 self-end">
            {copyText !== undefined && <CopyMessageButton text={copyText} />}
            <SentAt ts={row.ts} />
          </div>
        )}
      </div>
    )
  }

  if (shell === 'panel') {
    // アシスタントの器。**吹き出しより弱い地**にして、誰の発言かをシルエットで
    // 読み分ける仕掛け（設計§5-3）を壊さない
    //
    // **エラーのときだけ地を持たせる**（設計§14-2）。この器は普段 `--shell-ground` が
    // 透明で、字だけが地の上に浮いている——**赤い字にするだけでは「もう少し目立たせて」に
    // 届かない**ので、器を1段だけ見えるようにする
    // **時刻とコピーは、エラーのときも器の外へ出す**（2026-12-07 の要望60
    // 「他の吹き出しと同様に吹き出しの外に置いて」）。地を持つのはエラーだけなので、
    // 中へ浮かせると地の上に乗って「別の部品」に見える
    return (
      <>
        {/* **器は本文だけを包む。** 時刻とコピーを器の中へ入れると、畳んだ本文の帯
            （`--fade-band`）の基準が増えたぶんだけ下へずれ、押す面と「続きを読む」が
            時刻の列に重なる */}
        <div className={`body-shell row-shell mt-1${error ? ' body-shell-error' : ''}${fadeClass}`}>{inner}</div>
        {/* **本文の左下に置く**（2026-12-28 の利用者の指定）。絵の左端を本文の字の左端にそろえる。
            ボタンを外しても行の高さが変わらないよう、器の高さは `h-5` で固定する */}
        {(copyText !== undefined || formatSentAt(row.ts) !== null) && (
          <div
            data-testid="reply-meta"
            className={`mt-1 mb-2 flex h-5 items-center gap-1.5 ${error ? 'reply-meta-error' : 'pl-2'}`}
          >
            {copyText !== undefined && <CopyMessageButton text={copyText} className="-ml-[3px]" />}
            <SentAt ts={row.ts} />
          </div>
        )}
      </>
    )
  }

  // **器を持たない本文（思考）にも帯を敷く**（2026-12-03）。`.body-fade` は押す面と
  // 「続きを読む」を包む `position: relative` と帯の高さ（`--fade-band`）を持つので、
  // 付け忘れるとどちらも思考の外へ飛ぶ
  return <div className={`row-shell mt-1 px-2${fadeClass}`}>{inner}</div>
}

/**
 * 途中で切れたコードブロックの終わりの位置（`FoldedBody.fenceClosedAt`）を、本文から
 * [`CodeBlock`] へ渡す。
 *
 * **context で渡すのは、部品の表（[`MARKDOWN_COMPONENTS`]）を1つに保つため**である。
 * 値ごとに表を作り直すと、`react-markdown` はコードブロックを別の部品として作り直す。
 */
const FenceCutContext = createContext<number | null>(null)

/** コードブロックの中の字を、改行ごと取り出す（コピーで写すもの）。 */
function codeTextOf(nodes: ElementContent[]): string {
  let text = ''
  for (const child of nodes) {
    if (child.type === 'text') {
      text += child.value
    } else if (child.type === 'element') {
      text += child.tagName === 'br' ? '\n' : codeTextOf(child.children)
    }
  }
  return text
}

/**
 * 構造化ビューの本文の中のコードブロック。**右上にコピーのボタンを出す**
 * （2026-12-03・利用者の指定「構造化ビューに表示するコードブロックには、右上にコピーボタンを
 * 表示してほしい」）。
 *
 * **ボタンは `pre` の直下に置く。** 横に送るのは中の `code`（`.prose-dashboard pre code` の
 * `overflow-x: auto`）で、`pre` は動かない——ここへ置けば、横に送っても右上に残る。
 *
 * **ボタンに地を持たせる（コードブロックと同じ色）。** 1行目が長いと字がボタンの下へ潜るので、
 * 地で字を隠して重なりを読めなくしないようにする。色が同じなので、形としては見えない。
 *
 * **途中で切れたコードブロックには出さない。** 畳んだ本文では、最後のコードブロックが
 * 前半だけのことがある。そこから写すと**黙って前半だけが写る**ので、開いてから写させる。
 */
function CodeBlock({ node, children, className, ...rest }: ComponentProps<'pre'> & ExtraProps) {
  const fenceClosedAt = useContext(FenceCutContext)
  const text = node ? codeTextOf(node.children) : ''
  const end = node?.position?.end.offset
  const cut = fenceClosedAt !== null && end !== undefined && end > fenceClosedAt
  return (
    <pre {...rest} className={className ? `relative ${className}` : 'relative'}>
      {children}
      {/* **位置は包みの箱が持つ。** ボタンは当たり判定を広げる擬似要素のために自分で `relative`
          を持っており、`absolute` を足しても Tailwind の並び順で `relative` が勝つ（実物で、
          ボタンが右上ではなくコードの下の左端へ出た） */}
      {!cut && text.trim() !== '' && (
        <span className="absolute top-1.5 right-1.5 flex rounded-sm bg-[color:var(--code-ground,var(--color-muted))]">
          <CopyMessageButton text={text.replace(/\n$/, '')} label="このコードをコピー" testId="copy-code" />
        </span>
      )}
    </pre>
  )
}

/** 本文の整形に差し込む部品の表。**モジュールの定数として置き、描くたびに作らない**（[`FenceCutContext`]）。 */
const MARKDOWN_COMPONENTS: Components = { pre: CodeBlock }

const IMAGE_MARKDOWN_COMPONENTS = { ...MARKDOWN_COMPONENTS, 'image-mark': ImageMark } as Components

/** 解析は重いので、**同じ字は読み直さない**（行が描き直されても）。 */
const ProseMarkdown = memo(function ProseMarkdown({
  text,
  withImages,
}: {
  text: string
  withImages: boolean
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={withImages ? IMAGE_REHYPE_PLUGINS : REHYPE_PLUGINS}
      components={withImages ? IMAGE_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  )
})

function showsAsFields(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/** オブジェクトでない値を、これまでどおり素のまま出す。 */
function PlainValue({ value }: { value: unknown }) {
  return (
    <pre className="text-muted-foreground max-h-64 overflow-auto text-xs">
      {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
    </pre>
  )
}

function ToolPartHeading({
  name,
  text,
  copyLabel,
  testId,
}: {
  name: string
  text: string
  copyLabel: string
  testId: string
}) {
  return (
    <div className="text-muted-foreground mb-0.5 flex items-center gap-1.5 text-xs">
      {name}
      {text.trim() !== '' && <CopyMessageButton text={text} label={copyLabel} testId={testId} />}
    </div>
  )
}

function ToolOutputText({ output }: { output: ToolOutput }) {
  const note = [output.stopped && '途中で止まりました', output.truncated && '多いので途中までです'].filter(Boolean).join('　')
  return (
    <>
      {output.text.trim() === '' ? (
        <p className="text-muted-foreground text-xs">出力なし</p>
      ) : (
        <pre
          data-testid="tool-output"
          className="text-muted-foreground max-h-64 overflow-auto text-xs [overflow-wrap:anywhere] whitespace-pre-wrap"
        >
          {output.text}
        </pre>
      )}
      {note !== '' && <p className="mt-1 text-xs text-amber-300">{note}</p>}
    </>
  )
}

/**
 * ツールコールの中身（設計§7-1）。
 *
 * **「入力」と「結果」を分けて書くことは残し、畳むのをやめた。** 分けてあること自体は
 * 利用者が要ると言っているもので、畳みだけが要らない。
 *
 * **外すともう1つ直る。** `<details>` はブラウザが持つ状態なので、仮想化で画面外へ出て
 * DOM が消えると開閉が失われる。畳まなければ、その食い違いも消える。
 *
 * **入力は項目名と値の組で出す**（構造化ビューの展開表示を整えるイシュー）。生の JSON を
 * そのまま置くと、折り返さないので横へ長く送ることになり、項目名と値も見分けが付かない。
 * **整形（マークダウン）はしない**——記号が消えると値を照合できなくなる。組は文字を
 * そのまま並べるだけである。**字面をそのまま確かめたいときのために、末尾に
 * 「生の JSON を表示」を置く**（以前は入力・結果を JSON のまま出していたので、
 * ここを外すと以前より読める情報が減る）。
 *
 * 長い出力は**箱の中でスクロールさせる**（`max-h-64`）。外へ伸びないので行の高さが
 * 暴れず、文字数そのものの上限は要らない（パーサ側が既に 256KB で切り詰めている）。
 */
function ToolCallBody({
  node,
  cardId,
  row,
}: {
  node: Extract<Node, { kind: 'tool_call' }>
  cardId: CardId
  row: Pick<NodeRow, 'id' | 'rawOpen'>
}) {
  const { input, result } = node
  // **差分の読み出しは `diffForTool` 1か所**（設計§7）。プレビューと同じ結果を使う
  const diff = diffForTool(node)

  const ask = node.name === 'AskUserQuestion'
  const output = result == null ? null : toolOutputOf(result)

  return (
    <div className="row-shell mt-1 ml-2 space-y-2">
      {ask && <AskAnswerBody cardId={cardId} node={node} />}
      {!ask && (
      <div className="record-scope">
        <ToolPartHeading name="入力" copyLabel="入力をコピー" testId="copy-tool-input" text={toolInputCopyOf(node.name, input)} />
        {showsAsFields(input) ? (
          <div className="max-h-64 overflow-auto">
            <RecordFields value={input} />
          </div>
        ) : (
          <PlainValue value={input} />
        )}
      </div>
      )}

      {ask ? null : diff?.kind === 'changes' ? (
        <DiffView diff={diff.source} />
      ) : diff?.kind === 'empty-create' ? (
        <p className="text-muted-foreground text-xs">空のファイルを作成</p>
      ) : diff?.kind === 'unavailable' ? (
        <p className="text-muted-foreground text-xs">
          {diff.reason === 'truncated'
            ? '記録が省略されました'
            : diff.reason === 'no-changes'
              ? '差分なし'
              : '差分を取得できませんでした'}
        </p>
      ) : (
        result != null && (
          <div className="record-scope">
            <ToolPartHeading name="結果" copyLabel="結果をコピー" testId="copy-tool-result" text={toolResultCopyOf(result)} />
            {output !== null ? (
              <ToolOutputText output={output} />
            ) : showsAsFields(result) ? (
              <div className="max-h-64 overflow-auto">
                <RecordFields value={result} />
              </div>
            ) : (
              <PlainValue value={result} />
            )}
          </div>
        )
      )}

      {/* **字面をそのまま確かめたいときの道**（以前は入力・結果を JSON のまま出していた）。
          組は値をそのまま並べるので、引用符や `\n` の表記は元の JSON と一致しない */}
      <RawJsonToggle cardId={cardId} row={row} value={{ input, result }} />
    </div>
  )
}
