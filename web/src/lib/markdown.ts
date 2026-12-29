/**
 * 構造化ビューの本文を、マークダウンとして出すための道具（イシューグループ_2026-0813-2208 設計§3・§4）。
 *
 * ここが持つのは**判断だけ**で、描くのは [`TranscriptRow`]。画面を描かずに機械で
 * 確かめられる形にしてあるのは、`lib/keys.ts` や `lib/diff.ts` と同じ理由による。
 *
 * # 1. 長い本文を畳む
 *
 * 実物の履歴を数えると、アシスタントの本文は**中央値2行・p95 が41行・p99 が364行**で
 * （実効行数・幅80・n=40,177）、長いものだけが極端に長い。全部を出すと、その1件で
 * 画面が埋まる。
 *
 * **測るのは文字数ではなく行数である**（イシューグループ_2026-0820-2129 要望5）。読み手が
 * 受ける「長い」は**縦にどれだけ積まれたか**で決まり、表や囲みコードは少ない文字数で
 * 高さを食う。数え方は [`effectiveLines`]、畳むかどうかは [`foldDecision`] が決める。
 *
 * 畳むときに見せるのは「先頭 N 行を**整形したもの**」になるので、**切る位置が
 * マークダウンを壊す**のがいちばんの問題になる。素朴に切ると、閉じていない囲みコード
 * ブロックが後ろを全部飲む・表が表にならない、が起きる——そして**長い応答こそ
 * 畳まれる側**である。
 *
 * # 1-2. 行の文言も、ここが持つ
 *
 * まとめ行の文言（[`activitySummary`]）と、ツールコールの1行の名前（[`summarizeInput`]）も
 * ここに置いてある。**マークダウンの話ではない**が、どちらも**画面を描かずに機械で
 * 確かめられる判断**なので、部品側ではなくこちら側に居るのが「判断は純関数、描くのは
 * 部品」の分担に合う（設計§4-5）。
 *
 * # 2. `<br/>` を改行として出す
 *
 * 生の HTML は**字面として出す**方針にしてある（設計§4-1）。`FileView`（ファイル閲覧）は
 * `skipHtml` で消しているが、あちらには「生テキストで見る」という**確かめる先がある**。
 * 履歴には無いので、消すと利用者は消えたことに気づけない。
 *
 * そのうえで `<br/>` だけは「1行空ける」という**意味を持って書かれている**ので、
 * その意味どおりに改行として出す。
 *
 * # 3. 素の改行を改行として出す
 *
 * マークダウンの決まりでは、行の途中の改行（softbreak）は改行にならず、前後が空白1つで
 * 繋がる。**壊れているのではなく、マークダウンとして正しく出た結果**である。それでも
 * 打った側は「打ったとおりに見える」ことを期待するので、**期待のほうを採る**。
 *
 * # 改行の決まりは、2つある
 *
 * **名前が近いので取り違えやすい。** どちらも「改行を出す」だが、見る木も、変える相手も
 * 違う。**両方ともこのファイルに置いてある**ので、突き合わせるのに別の場所を開かなくてよい。
 *
 * | 何 | どの木を見るか | 何を変えるか |
 * |---|---|---|
 * | [`rehypeLineBreaks`] | **hast** の `raw` ノード | **`<br/>` というタグの字** |
 * | [`remarkSoftBreaks`] | **mdast** の `text` ノード | **素の改行（`\n`）** |
 *
 * 接頭辞（`rehype` ／ `remark`）が既に層の違いを示しているので、名前は変えない。
 */

import type { Element, Root, RootContent } from 'hast'
import type { Root as MdastRoot, RootContent as MdastContent } from 'mdast'
import remarkGfm from 'remark-gfm'

import { rehypeLeadBrackets } from '@/lib/leadBracket'
import { CONTEXT_USAGE_FOLD_LINES, HISTORY_FOLD_LINES, machineShapeOf } from '@/lib/machineMessage'
import { assertNever } from '@/lib/never'
import { MACHINE_FOLD_LINES, bodyTextOf, isMachine, printedOf } from '@/lib/messageOrigin'
import type { Node } from '@/lib/protocol'

/**
 * 実効行数を出すときの、1行の代表幅（イシューグループ_2026-0820-2129 設計§4-1）。
 *
 * **実際の画面の幅ではない。** 構造化ビューは単独画面では広く、PJT 専用画面の横並びでは
 * 狭い。どちらかに合わせると、**同じ本文が画面によって違うところで畳まれる**——
 * 「PC で読んだところ」がスマホで一致しなくなる。
 *
 * **この定数は脆くない。** 幅を60から120まで振っても、畳まれる割合はほとんど動かない
 * （実測・assistant 本文 n=40,177。しきい値70行で 3.50% ／ 3.28% ／ 3.17% ／ 3.09%）。
 * 選び方が結果を決めないので、**説明できる丸い数**として散文の1行の目安である 80 を採る。
 */
export const NOMINAL_COLUMNS = 80

/**
 * これを超えたら畳む、という実効行数（設計§4-2）。
 *
 * **要望は「畳まずに見せる量を、いまの2.5倍ほどに」。** 要望5 が「読み手が受ける『長い』は
 * 縦にどれだけ積まれたかで決まる」と言っているので、**2.5倍は高さ（行数）で読む。**
 *
 * いま見えているのは先頭1000文字で、それが占める実効行数は**中央値31行**（実測・
 * 1000文字を超える assistant 本文 n=2,409）。その2.5倍は 77.5行なので、丸めて **75行**
 * （いまの 2.42倍）とする。
 */
export const BODY_FOLD_LINES = 75

/**
 * これを超えたら、逆に少しだけ見せる（設計§4-3）。
 *
 * **長いほど短く畳まれるのは意図である。** 度を超えて長いものは「その長さに意味が無い
 * ことが多い」（利用者の判断）——どこかからコピペしただけで長くなっている可能性が高く、
 * いつもの長さまで出しても読まれない。**知らずに見ると「しきい値の計算が壊れている」に
 * 見えるので、直す前にここを読むこと。**
 *
 * 長さの分布に**明確な谷は無い**（実測。40行以降はなだらかな裾で、二山構造が無い）ので、
 * 谷を探し直さないこと。代わりに**説明できる置き方**をしてある——200行は assistant 本文の
 * **p98（実測 206行）**にあたり、1段目の約2.7倍である。
 */
export const BODY_FOLD_LINES_EXCESSIVE = 200

/** 2段目で見せる実効行数（設計§4-3。要望6 の「10行ほど」）。 */
export const BODY_FOLD_LINES_MINIMAL = 10

/**
 * 吹き出し（利用者の発言）の1段目（設計§4-6）。
 *
 * > **数字が2つあるのは、片方を書き忘れたからではない。揃えるための差である。**
 *
 * 実効行数は代表幅80桁で数える（[`NOMINAL_COLUMNS`]）が、**吹き出しの幅は本文の70%が
 * 上限**（設計§5-3）。数え方が同じでも**器の幅が違う**ので、同じ実効行数でも吹き出しの
 * ほうが実際には高くなる。
 *
 * ```
 * アシスタントの本文  幅100% → 75行で畳む
 * 吹き出し            幅 70% → 同じ75行だと、実際には約107行ぶんの高さになる
 *                              75 × 0.7 ＝ 52.5 → 丸めて 50行
 * ```
 *
 * **したがって50行は「厳しくした」のではなく、「同じ高さで畳まれるように揃えた」もので
 * ある。** [`BODY_FOLD_LINES`] と同じ75へ戻すと、**吹き出しだけが1.4倍の高さまで
 * 出っぱなしになる。**
 *
 * **幅の違いを吸収するのは代表幅ではなく、こちら側である。** 代表幅を器ごとに変えると、
 * 「PC とスマホで同じところで畳まれる」という [`NOMINAL_COLUMNS`] の狙いが壊れる。
 */
export const BODY_FOLD_LINES_BUBBLE = 50

/**
 * 思考の1段目。
 *
 * **思考は従の本文**で、発言（75行・50行）と同じ高さまで出すと、ツールの活動の行の間に
 * 毎回長い灰色の段落が挟まり、会話が追えなくなる。機械が入れたもの（`MACHINE_FOLD_LINES`）・
 * 2段目（[`BODY_FOLD_LINES_MINIMAL`]）と同じ10行に揃える。
 *
 * **猶予（[`BODY_FOLD_GRACE_LINES`]）は当てる。** 機械と違って格の話ではなく高さの話なので、
 * 畳んでも縮まない思考は畳まない。実測（実セッションの本文のある思考 28,518件）では
 * 中央値が6行で、15行（10＋猶予5）以下で全文が出るのは約68%である。
 *
 * かつて思考は「畳んでいるあいだ先頭1行だけを覗かせ、見出しの記号で全文を開く」形だった。
 * 2026-12-03 に利用者の指定（「『思考 >』っていうの要らない」「長い吹き出しを折りたたんで
 * いる仕組みと同じように、それぞれの思考文の下部に、展開トグルボタンみたいなのを付ければ
 * シンプルに済む」）で、発言と同じ「続きを読む」の道へ移した。
 */
export const BODY_FOLD_LINES_THINKING = 10

/**
 * 器ごとの1段目を引く（設計§4-6）。
 *
 * **対応表をここ1箇所に置くために、呼ぶ側はしきい値ではなく種別を渡す。** しきい値を
 * 渡す形にすると、[`foldDecision`] ／ [`shouldFoldBody`] ／ [`fadeDepth`] を呼ぶ3箇所が
 * それぞれ引き直すことになり、**食い違う余地が残る**。
 *
 * 部品側に `if (isUser)` を書かせないための形でもある（設計§4-5「判断は純関数、描くのは
 * 部品」）。書き始めると、しきい値の在り処が2つになる。
 *
 * **待ちも吹き出しである**（作業中に送った追加メッセージ 設計§7-1）。器が同じなら
 * 幅も同じなので、**しきい値も同じでなければならない**——ここで分けると、同じ文が
 * 読まれる前と後で違うところで畳まれ、**読まれた瞬間に行の高さが跳ねる**。
 */
export type FoldKind = Node['kind'] | 'machine_message' | 'machine_history' | 'machine_context_usage'

/**
 * その行を、どの畳み方の表で見るか
 * （`人が打っていないものを、人の発言として出さない` 設計§6-6・§6-8）。
 *
 * **種別だけでは足りなくなった。** `user_message` の中に、人が打ったものと機械が
 * 入れたものが混ざっているためで、**同じ器でも規則が違う**（機械は無条件に畳む）。
 *
 * 対応表を1箇所に保つために、**呼ぶ側はしきい値ではなくこれを渡す**——[`foldLinesFor`]
 * の作法をそのまま広げたもので、部品側に `if (機械)` を書かせないための形でもある。
 */
export function foldKindOf(node: Node): FoldKind {
  if (!isMachine(node)) {
    return node.kind
  }
  if (printedOf(node) !== undefined) {
    return 'machine_message'
  }
  // **強く畳むものが2つある。** `bodyTextOf` はどちらも剥がさずそのまま返すので、
  // 剥がした後の字で見分けが付く。
  //
  // **ここは `switch` で書く。** かつて `=== 'history' ? A : B` の二択の式だったが、
  // その形だと**第3の型を足しても式が成立してしまう**——絵は出るのに原文が
  // `machine_message`（10行）で畳まれたまま、という**黙った取りこぼし**になる。
  // `switch` にしても `default` がある以上コンパイラは拾わないので、
  // **消すと落ちるテストで守っている**（`machineMessage.test.ts`）。
  const shape = machineShapeOf(bodyTextOf(node))
  switch (shape) {
    // **会話履歴の写し**（設計§12-2）。画面の 76.3% を占めており、しかも
    // **機械が文脈のために入れた丸写し**なので普段読む必要が無い
    case 'history':
      return 'machine_history'
    // **`/context` の報告。** 先頭を絵にするので、原文は畳んでおく
    case 'context_usage':
      return 'machine_context_usage'
    // **ここから下は10行で畳む**（`MACHINE_FOLD_LINES`）。**「その他」で流さず
    // 並べてある**のは、型が増えたときに**どちらの側か決めさせる**ためである
    case 'task_notification':
    case 'cross_session':
    case 'stop_hook':
    case 'local_command_caveat':
    case 'local_command_stdout':
    case 'plain':
      return 'machine_message'
    default:
      // **型を足したら、ここで `tsc` が落ちる**（`switch` の `default` だけでは
      // 何も落ちなかった）。落ちたら「強く畳む相手か」を決めて上へ1行足すこと
      assertNever(shape)
      return 'machine_message'
  }
}

export function foldLinesFor(kind: FoldKind): number {
  if (kind === 'machine_history') {
    return HISTORY_FOLD_LINES
  }
  if (kind === 'machine_context_usage') {
    return CONTEXT_USAGE_FOLD_LINES
  }
  if (kind === 'machine_message') {
    return MACHINE_FOLD_LINES
  }
  if (kind === 'thinking') {
    return BODY_FOLD_LINES_THINKING
  }
  return kind === 'user_message' || kind === 'queued_message'
    ? BODY_FOLD_LINES_BUBBLE
    : BODY_FOLD_LINES
}

/**
 * 超過がこれ以下なら畳まない（設計§4-4）。
 *
 * > **畳んで縮む量が、畳む仕掛けの高さを上回らないなら、畳まない。**
 *
 * 仕掛けの高さは「続きを読む」の1行とフェードの帯で約3行。少し余裕を見て 5行としてある。
 *
 * **フェーズ5で実ブラウザで測って据え置いた（暫定ではなくなった）。** 実測は
 * **1行 19.5px ／ 帯 19.5px ／「続きを読む」 20px ＝ 2.03行**（`e2e/transcript.spec.ts`
 * 「畳む仕掛けの高さが、猶予の行数を下回っている」が毎回測って出す）。
 *
 * 猶予がかかる本文は畳んでも残りが5行以下なので、帯は**必ず一番浅い段**（[`fadeDepth`] の
 * `shallow` ＝1行）になる。**見込みの3行より小さかった**ので、5行は余裕を保ったまま
 * 成り立つ。数を動かす理由が無いため据え置く。
 *
 * **効くのは1段目だけ**で、2段目は定義上そこへ入る時点で超過が130行以上あるため当てない。
 */
export const BODY_FOLD_GRACE_LINES = 5

/**
 * 本文が縦にどれだけ積まれるかを、画面を描かずに数える（設計§4-1）。
 *
 * ```
 * 実効行数 ＝ Σ ceil(各行の文字数 ÷ NOMINAL_COLUMNS)
 * ```
 *
 * **空行も1行と数える**（縦の高さを食うため）。**画面の幅を一切見ない**——見てしまうと
 * 同じ本文が端末によって違うところで畳まれる（[`NOMINAL_COLUMNS`]）。
 *
 * **文字数で測っていたときに拾えなかったのは、改行を打たない長い散文**である。素朴に
 * 数えると1行だが、実際には代表幅で折り返して何行にもなる。
 */
export function effectiveLines(text: string): number {
  let total = 0
  for (const line of text.split('\n')) {
    total += line.length === 0 ? 1 : Math.ceil(line.length / NOMINAL_COLUMNS)
  }
  return total
}

/** [`foldDecision`] の答え。 */
export interface FoldDecision {
  /** 畳むか（＝「続きを読む」を出すか） */
  fold: boolean
  /** 畳むときに見せる実効行数。畳まないときは本文の実効行数がそのまま入る */
  lines: number
}

/**
 * 畳むかどうかと、畳むなら何行見せるかを決める（設計§4-2〜§4-4）。
 *
 * ```
 * アシスタントの本文  実効行数 →   〜75      76〜80        81〜200   201〜
 * 吹き出し            実効行数 →   〜50      51〜55        56〜200   201〜
 *                     見せる量 →   全部      全部（猶予）  1段目     10行
 * ```
 *
 * **1段目だけが器ごとに違う**（[`foldLinesFor`]）。2段目と猶予は器の幅と関係しないので
 * 同じである（設計§4-6）。
 *
 * **2段目に猶予を当てない**のは、そこへ入る時点で超過が130行以上あるためである。
 */
export function foldDecision(text: string, kind: FoldKind): FoldDecision {
  const total = effectiveLines(text)
  const first = foldLinesFor(kind)
  // **機械が入れたものは無条件に畳む**（設計§6-6・利用者の指定）。
  //
  // ここだけ猶予（[`BODY_FOLD_GRACE_LINES`]）を当てない。**既存の原則を1つ外している。**
  // 猶予は「畳んでも縮まないなら畳まない」という**高さ**の話だが、こちらは
  // **人の発言と同じ面積を機械に与えない**という格の話で、目的が違う。
  // 結果として12行の通知も畳まれる（畳んでもほとんど縮まない）。
  //
  // **会話履歴の写しも同じ扱いである**（設計§12-2）。しきい値が3行しかないので、
  // ここで猶予（5行）を当てると**8行まで畳まれない**——線を狭めた意味が消える。
  if (
    kind === 'machine_message' ||
    kind === 'machine_history' ||
    // **`/context` の描き替えもここへ入れる**（レビュー対応 対応3）。入っていないと
    // 下の腕へ流れ、**実物（12,422文字）は `BODY_FOLD_LINES_EXCESSIVE` の腕に落ちて
    // 10行で畳まれる**——絵を上に出したうえで原文が10行見えるので、同じ数字が
    // 二重に出る。`CONTEXT_USAGE_FOLD_LINES` は一度も使われていなかった。
    //
    // **8行以下のほうは原則が破れていた。** 猶予（5行）に当たってまったく畳まれず、
    // 「機械が入れたものは無条件に畳む」を1種だけすり抜けていた
    kind === 'machine_context_usage'
  ) {
    return total > first ? { fold: true, lines: first } : { fold: false, lines: total }
  }
  if (total > BODY_FOLD_LINES_EXCESSIVE) {
    return { fold: true, lines: BODY_FOLD_LINES_MINIMAL }
  }
  if (total > first + BODY_FOLD_GRACE_LINES) {
    return { fold: true, lines: first }
  }
  return { fold: false, lines: total }
}

/**
 * 畳む相手か（設計§4-6）。
 *
 * ストア側が全件に対して呼ぶ。**ここで実際に切らない**——数万件の履歴で全ノードぶんの
 * 文字列を作ることになる。切る仕事は、描くときで間に合う。
 */
export function shouldFoldBody(text: string, kind: FoldKind): boolean {
  return foldDecision(text, kind).fold
}

/**
 * 畳んだ本文の末尾に敷くフェードの段（設計§6-3）。
 *
 * **畳んでいない本文には `null` を返す**（設計§6-4）。マスクの有無を「続きがあるか」と
 * 1対1に保つのはこの一点で、**呼ぶ側が判断しないで済む形にしてある**——猶予に入って
 * 畳まなかった本文にも出さない、という約束がここで自動的に守られる。
 */
export type FadeDepth = 'shallow' | 'standard' | 'deep'

/** 残りがこれ以下なら一番浅い段（設計§6-3）。**未確認：実物を見て動かしてよい。** */
export const FADE_SHALLOW_LINES = 30
/** 残りがこれを超えたら一番深い段（設計§6-3）。**未確認：実物を見て動かしてよい。** */
export const FADE_DEEP_LINES = 150

/**
 * 畳んだ先にどれだけ残っているかで、フェードの段を決める（設計§6-3）。
 *
 * ```
 * 残りの実効行数 →  〜30        31〜150     151〜
 * 段            →  shallow     standard    deep
 * ```
 *
 * 狙いは「続きがどれだけあるか」を開く前に伝えることである。いまは**あと2行なのか
 * 500行なのかが同じ見た目**になっている。
 *
 * **変えるのは、かかり始める位置だけ。** 濃さも色も変えない——暗い地の上では濃さの差が
 * 出にくく、色を変えると**種別の色分けと混ざる**。3段に留めるのは、連続だと隣り合った行を
 * 見比べないと差が分からないためで、離れた行どうしでも読める粒度がこれである。
 *
 * **種別を受け取るのは、残量が1段目に依存するからである**（残量 ＝ 実効行数 − 見せる
 * 行数）。ここだけ古い1段目を渡すと、**畳む位置は正しいのに帯の段だけがずれる**——
 * [`foldDecision`] ／ [`shouldFoldBody`] と3つ揃って初めて成立する（設計§4-6）。
 */
export function fadeDepth(text: string, kind: FoldKind): FadeDepth | null {
  const decision = foldDecision(text, kind)
  if (!decision.fold) {
    return null
  }
  const remaining = effectiveLines(text) - decision.lines
  if (remaining <= FADE_SHALLOW_LINES) {
    return 'shallow'
  }
  if (remaining <= FADE_DEEP_LINES) {
    return 'standard'
  }
  return 'deep'
}

/** 畳んだ結果。 */
export interface FoldedBody {
  /** 実際に出す本文。畳んでいなければ元のまま */
  head: string
  /** 畳んだか（＝「続きを読む」を出すか） */
  folded: boolean
  /**
   * 囲みコードの途中で切ったとき、[`closeFence`] が足した閉じフェンスの始まる位置（`head` の中の
   * 文字の位置）。切っていない・コードの外で切ったときは `null`。
   *
   * **途中で切れたコードブロックを見分けるために持つ。** 画面に出るのは前半だけなので、
   * そこからコピーさせると**黙って前半だけが写る**。描く側は、終わりがこの位置より後ろに
   * あるコードブロックへコピーのボタンを出さない（`TranscriptRow.tsx` の `CodeBlock`）。
   */
  fenceClosedAt: number | null
}

/** 囲みコードブロックの開始行（`` ``` `` ／ `~~~`。3連以上・字下げ3まで）。 */
const FENCE = /^ {0,3}(`{3,}|~{3,})/

/**
 * 本文を `limit` 文字までに畳む。
 *
 * 切る位置は**行の切れ目へ寄せる**。段落の切れ目まで戻すと、`limit` を超える段落が
 * 1つあるだけで**何も出せなくなる**。行で切れば、強調（`**`）や行内コード（`` ` ``）は
 * 行の中で閉じているので壊れない。
 *
 * **表の区切り行の直前で切れると表にならない**（`|` の行が字面で並ぶ）。これは許容する
 * ——戻す先をもう1つ増やすと切る位置の規則が2つになり、どちらが効いたのかを読む側が
 * 追えなくなる。そうなることは単体テストで固定してあるので、**知らずに壊れた状態とは
 * 区別できる**。
 *
 * **畳んだ印（`…`）は足さない。** 足すと整形の対象になり、記法の途中に入って崩れる。
 * 畳んでいることは「続きを読む」の操作そのものが示す。
 */
export function foldMarkdown(text: string, limit: number): FoldedBody {
  if (text.length <= limit) {
    return { head: text, folded: false, fenceClosedAt: null }
  }
  return foldAt(text, limit)
}

/**
 * 本文を `lines` 行までに畳む（設計§4-5）。
 *
 * **切る位置の決め方は [`foldMarkdown`] と同じもの**を通す。変えたのは「何で測るか」だけで、
 * 行の切れ目へ戻すことも、囲みコードを閉じ直すことも、`…` を足さないことも変えていない。
 */
export function foldMarkdownByLines(text: string, lines: number): FoldedBody {
  if (effectiveLines(text) <= lines) {
    return { head: text, folded: false, fenceClosedAt: null }
  }
  return foldAt(text, cutIndexForLines(text, lines))
}

/** 切る位置を決めて畳む。[`foldMarkdown`] と [`foldMarkdownByLines`] が共有する。 */
function foldAt(text: string, limit: number): FoldedBody {
  const cut = cutAtCodePoint(text, limit)
  const lastBreak = cut.lastIndexOf('\n')
  const backed = lastBreak >= 0 ? cut.slice(0, lastBreak) : ''
  // 戻した先が空＝1行目が limit より長い。戻す先が無いので、そのまま切る
  const head = backed.trim() === '' ? cut : backed

  const closed = closeFence(head)
  const trimmed = trimHollowTail(closed)
  // **末尾を落としたなら、途中で切れたコードブロックは残っていない。** 開いたフェンスで
  // 切ったときに落ちるのは、中身がゼロになったそのコードブロックだけである（設計§6-5）
  const fenceClosedAt = closed !== head && trimmed === closed ? head.length : null
  return { head: trimmed, folded: true, fenceClosedAt }
}

/**
 * 末尾に残った、中身を持たない構造物を落とす（設計§6-5）。
 *
 * **畳んだ末尾はフェードで薄れる**が、**そこに文字が無ければ何も起きない**。実際そう
 * なっていた——[`closeFence`] は開いたままのフェンスを閉じるので、**切る位置がフェンスの
 * 直後だと中身がゼロのコードブロックが末尾に残る**。実データで再現した末尾はこれである。
 *
 * ```text
 * ### 3段のバリエーション
 *                ← 空行
 * ```            ← 本文が持っていた、開いたフェンス
 * ```            ← closeFence が足した閉じフェンス
 * ```
 *
 * 落とすのは**空のコードブロック・見出しだけ・`hr`**。どれも「続きがある」ことを示す
 * 相手にならない。
 *
 * **見せる量がしきい値をわずかに下回るのは構わない。** 1〜2行の誤差より、フェードが
 * 効いていないことのほうが重い（設計§6-5）。
 *
 * **全部落ちて空になるなら、落とさない。** 空の本文に「続きを読む」だけが付くほうが、
 * 壊れて見える。
 */
function trimHollowTail(text: string): string {
  const lines = text.split('\n')

  while (lines.length > 0) {
    const dropped = dropHollowTail(lines)
    if (dropped === 0) {
      break
    }
    const kept = lines.slice(0, lines.length - dropped)
    if (kept.join('\n').trim() === '') {
      // 落とし切ると空になる。**落とさないほうがまし**
      break
    }
    lines.length = kept.length
  }

  return lines.join('\n')
}

/** 末尾から落とせる行数。落とすものが無ければ 0。 */
function dropHollowTail(lines: string[]): number {
  let end = lines.length
  // 末尾の空行は、それだけでは落とす理由にならない（下に何があるかを見てから決める）
  while (end > 0 && lines[end - 1].trim() === '') {
    end -= 1
  }
  if (end === 0) {
    return 0
  }

  const last = lines[end - 1]

  // 中身がゼロのコードブロック（開いた直後に閉じている）
  const closing = FENCE.exec(last)
  if (closing && end >= 2) {
    const opening = FENCE.exec(lines[end - 2])
    if (opening && opening[1][0] === closing[1][0]) {
      return lines.length - (end - 2)
    }
  }
  // 見出しだけ・区切り線だけ
  if (/^\s{0,3}#{1,6}\s/.test(last) || /^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(last)) {
    return lines.length - (end - 1)
  }
  return 0
}

/**
 * 実効行数 `lines` ぶんに相当する文字数を返す。
 *
 * **1行が代表幅より長いときは、その行の途中で予算が尽きる。** そのぶんだけ取って返し、
 * 行の切れ目へ戻すのは [`foldAt`] に任せる——戻す規則を2箇所に置かないため。
 */
function cutIndexForLines(text: string, lines: number): number {
  let used = 0
  let index = 0

  for (const line of text.split('\n')) {
    const rows = line.length === 0 ? 1 : Math.ceil(line.length / NOMINAL_COLUMNS)
    if (used + rows > lines) {
      return index + Math.min(line.length, (lines - used) * NOMINAL_COLUMNS)
    }
    used += rows
    index += line.length + 1 // 落とした改行のぶん
  }
  return text.length
}

/**
 * `limit` 個ぶんの位置で切る。**符号位置の境目で切る**ので、絵文字を割らない。
 *
 * `String` の長さは UTF-16 の単位で数えるので、素の `slice(0, limit)` は
 * **サロゲートペアの途中で切れる**ことがある。切れると末尾に `�` が出る——
 * しかも**1行目がしきい値より長いときだけ**通る道なので、普通の本文では出ない。
 *
 * 境目まで戻すので、返る長さは `limit` 以下になる（最大1つぶん短い）。
 */
function cutAtCodePoint(text: string, limit: number): string {
  if (text.length <= limit) {
    return text
  }
  // 切り口が下位サロゲートなら、その手前まで戻す
  const code = text.charCodeAt(limit)
  const 下位サロゲート = code >= 0xdc00 && code <= 0xdfff
  return text.slice(0, 下位サロゲート ? limit - 1 : limit)
}

/**
 * 開いたままの囲みコードブロックを閉じる。
 *
 * 開いた綴りをそのまま末尾へ足す。**綴りを固定しない**のは、`` ``` `` で開いたものを
 * `~~~` では閉じられず、4連で開いたものは3連では閉じられないため。数を数えて偶数奇数で
 * 決める形にしないのも同じ理由で、**`` ``` `` の中に現れる `~~~` は閉じ記号ではない**。
 */
function closeFence(text: string): string {
  let open: string | null = null

  for (const line of text.split('\n')) {
    const match = FENCE.exec(line)
    if (open === null) {
      if (match) {
        open = match[1]
      }
      continue
    }
    // 閉じられるのは、同じ文字で・開いたときと同じ長さ以上で・後ろに何も無い行だけ
    if (match && match[1][0] === open[0] && match[1].length >= open.length) {
      const rest = line.slice(line.indexOf(match[1]) + match[1].length)
      if (rest.trim() === '') {
        open = null
      }
    }
  }

  if (open === null) {
    return text
  }
  return text.endsWith('\n') ? `${text}${open}` : `${text}\n${open}`
}

/**
 * まとめ行の文言を組み立てる材料（イシューグループ_2026-0820-2129 設計§3-1）。
 *
 * **名前を持つものと、持たないものがある。** ファイルには名前があるが、コマンドには
 * 短い名前が無い（コマンドそのものは長い）。だから前者は配列、後者は件数で受ける。
 */
export interface ActivitySummaryInput {
  /** 編集したファイルのパス（`Edit` ／ `Write` ／ `NotebookEdit`） */
  edited: string[]
  /** 実行したコマンドの件数（`Bash`） */
  ran: number
  /** 読み取ったファイルのパス（`Read`） */
  read: string[]
  /** その他のツールの件数 */
  used: number
  /** 未知のレコードの件数 */
  unknown: number
}

/** パスの末尾だけ。区切りは `/` と `\` の両方を見る（設計§3-1）。 */
function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut >= 0 ? path.slice(cut + 1) : path
}

/**
 * まとめ行の文言を作る（設計§3-1）。
 *
 * **ツール名を出さず、「やったこと」を日本語の過去形で書く。** 1つなら名前、複数なら件数。
 * ファイル名は**末尾だけ**にする（参考画面がそうなっており、行が長くならない）。
 *
 * **並びは固定する**——編集 → 実行 → 読み取り → その他 → 未知。**出た順にすると、同じ
 * 内容でも並びが変わって読み比べられない。**
 *
 * ```
 * 実行済み 5件のコマンド, 編集済み 2個のファイル
 * ```
 */
export function activitySummary(input: ActivitySummaryInput): string {
  const parts: string[] = []
  const edited = [...new Set(input.edited)]
  const read = [...new Set(input.read)]

  if (edited.length === 1) {
    parts.push(`編集済み ${baseName(edited[0])}`)
  } else if (edited.length > 1) {
    parts.push(`編集済み ${edited.length}個のファイル`)
  }
  // コマンドは1件でも件数で書く。短い名前が無いため（設計§3-1）
  if (input.ran > 0) {
    parts.push(`実行済み ${input.ran}件のコマンド`)
  }
  if (read.length === 1) {
    parts.push(`読み取り ${baseName(read[0])}`)
  } else if (read.length > 1) {
    parts.push(`読み取り ${read.length}個のファイル`)
  }
  if (input.used > 0) {
    parts.push(`使用済み ${input.used}個のツール`)
  }
  if (input.unknown > 0) {
    parts.push(`未知のレコード ${input.unknown}件`)
  }

  return parts.join(', ')
}

/**
 * ツールコールの入力から、1行の名前を作る（設計§3-3）。
 *
 * **`description` をいちばん先に見る。** `Bash` と `Agent` はこれを持っており、CLI が書いた
 * 文をそのまま見せるのがいちばん正直である。**訳さない**——参考画面の実物が
 * `Committed stale-name fixes` のように英語のまま出している。
 *
 * それ以外の順（`file_path` → `command` → `pattern` → `path` → `prompt`）は変えていない。
 * **`description` を先頭へ動かしただけ**で、関数を作り直してはいない。
 */
export function summarizeInput(input: unknown): string {
  if (typeof input !== 'object' || input === null) {
    return ''
  }
  const record = input as Record<string, unknown>
  // よく使うツールは「何に対して何をしたか」が1つの項目に入っている
  for (const key of ['description', 'file_path', 'command', 'pattern', 'path', 'prompt']) {
    const value = record[key]
    if (typeof value === 'string') {
      return value.replace(/\s+/g, ' ').slice(0, 200)
    }
  }
  return JSON.stringify(input).slice(0, 200)
}

/** [`splitLineBreaks`] が返す断片。 */
export type RawPiece =
  /** `<br>` 系のタグ。`br` 要素へ変える */
  | { kind: 'break' }
  /** それ以外。生のまま残す（あとで字面のテキストになる） */
  | { kind: 'raw'; value: string }

/** `<br>` ／ `<br/>` ／ `<br />`。大文字小文字は問わない。 */
const BREAK_TAG = /<br\s*\/?>/gi

/**
 * 生の HTML の断片を、`<br>` 系とそれ以外へ分ける。
 *
 * **1つの断片にタグと地の文が混ざる。** 段落の中の `<br/>` は「タグだけ」で届くが、
 * **行頭から始まる HTML は塊で1つ**になる（実測）。このリポジトリのドキュメントの作法
 * （`---` の下に `<br/>` を2行）はまさにその形で、`<br/>\n<br/>` が1つの断片で届く。
 *
 * したがって「断片がタグと一致するか」で判定してはいけない。**中を分ける。**
 */
export function splitLineBreaks(value: string): RawPiece[] {
  const pieces: RawPiece[] = []
  let index = 0

  BREAK_TAG.lastIndex = 0
  for (let match = BREAK_TAG.exec(value); match; match = BREAK_TAG.exec(value)) {
    if (match.index > index) {
      pieces.push({ kind: 'raw', value: value.slice(index, match.index) })
    }
    pieces.push({ kind: 'break' })
    index = match.index + match[0].length
  }
  if (index < value.length) {
    pieces.push({ kind: 'raw', value: value.slice(index) })
  }
  return pieces
}

/** hast の生 HTML ノード。`@types/hast` の本体には無く、`mdast-util-to-hast` が足す種別。 */
interface RawNode {
  type: 'raw'
  value: string
}

function isRaw(node: RootContent): node is RootContent & RawNode {
  return (node as { type: string }).type === 'raw'
}

function breakElement(): Element {
  return { type: 'element', tagName: 'br', properties: {}, children: [] }
}

/**
 * 生の HTML のうち、`<br>` 系だけを `br` 要素へ変える rehype プラグイン。
 *
 * `react-markdown` は `remark-rehype` を `allowDangerousHtml: true` で通し、**そのあとに**
 * `rehypePlugins` を適用する（実測）。だから生の HTML は `raw` としてここへ届く。
 *
 * 残した `raw` は `react-markdown` が**テキストノードへ落とす**ので、HTML が実行される道は
 * どこにも無い。**`rehype-raw` は入れない**——入れないこと自体が「任意の HTML を描く道が
 * 無い」の実体になっている。
 *
 * 依存を増やさないため `unist-util-visit` も使わず、素の再帰で歩く。
 */
export function rehypeLineBreaks() {
  return (tree: Root): void => {
    walk(tree)
  }
}

function walk(node: Root | Element): void {
  // 根と要素で children の型が違う（根だけ doctype を持てる）。歩き方は同じなので、
  // 広いほうへ寄せて扱う
  const children = node.children as RootContent[]
  const next: RootContent[] = []

  for (const child of children) {
    if (isRaw(child)) {
      for (const piece of splitLineBreaks(child.value)) {
        next.push(
          piece.kind === 'break' ? breakElement() : ({ ...child, value: piece.value } as RootContent),
        )
      }
      continue
    }
    if (child.type === 'element') {
      walk(child)
    }
    next.push(child)
  }

  ;(node as { children: RootContent[] }).children = next
}

/** [`splitSoftBreaks`] が返す断片。 */
export type SoftPiece =
  /** 素の改行。`break` ノードへ変える */
  | { kind: 'break' }
  /** それ以外。本文の字としてそのまま残す */
  | { kind: 'text'; value: string }

/**
 * 素の改行。**`\r` を落とすところまでを1つの綴りでやる。**
 *
 * `\n` だけで割ると、CRLF で書かれた本文では**割った断片の先頭に `\r` が残る**（実測。
 * 読んだ時点の `text` は `"あいう\r\nかきく"` のまま）。Windows で書かれた `.md` や
 * Windows から貼り付けた本文が普通に通る道なので、ここは端の話ではない。
 */
const SOFT_BREAK = /\r?\n/

/**
 * 本文の字を、改行のところで割る。
 *
 * **前後の空白は落とさない。** 続きの行の字下げは読んだ時点で既に落ちているので
 * （実測。`"あいう\n    かきく"` → `text("あいう\nかきく")`）、こちらで落とす仕事は無い。
 * 落とす処理を足すと、**意図して置いた空白まで消える**側の危険だけが残る。
 *
 * **空の断片はノードにしない。** 先頭や末尾が改行だと空文字列の断片ができるが、値の無い
 * `text` ノードは木のノイズにしかならない（描いた結果は同じ）。
 */
export function splitSoftBreaks(value: string): SoftPiece[] {
  const pieces: SoftPiece[] = []

  const lines = value.split(SOFT_BREAK)
  for (const [index, line] of lines.entries()) {
    if (index > 0) {
      pieces.push({ kind: 'break' })
    }
    if (line !== '') {
      pieces.push({ kind: 'text', value: line })
    }
  }
  return pieces
}

/**
 * 素の改行を `break` ノードへ変える remark プラグイン。
 *
 * **見るのは `text` ノードだけでよい。** mdast では、囲みコードは `code` ノードの値、生の
 * HTML は `html` ノードの値として**そもそも別の場所に居る**ので、`text` を歩いている限り
 * 触りようがない（実測。設計§4）。hast まで下りると `\n` はブロックの隙間にも `pre` の中の
 * コードそのものにも現れ、**木の形からは本文かどうかを区別できない**——[`rehypeLineBreaks`]
 * と層を分けているのはそのためである。
 *
 * 依存を増やさないため `unist-util-visit` も使わず、素の再帰で歩く（既存側と同じ）。
 */
export function remarkSoftBreaks() {
  return (tree: MdastRoot): void => {
    splitText(tree)
  }
}

function splitText(node: MdastRoot | MdastContent): void {
  // 子を持たないノード（`code` ／ `html` ／ `inlineCode` など）はここで終わる。
  // 歩き方は親の種別によらず同じなので、構造で見る
  const parent = node as { children?: MdastContent[] }
  if (parent.children === undefined) {
    return
  }

  const next: MdastContent[] = []
  for (const child of parent.children) {
    if (child.type === 'text') {
      for (const piece of splitSoftBreaks(child.value)) {
        next.push(piece.kind === 'break' ? { type: 'break' } : { ...child, value: piece.value })
      }
      continue
    }
    splitText(child)
    next.push(child)
  }

  parent.children = next
}

/**
 * マークダウンのプラグイン。**モジュールの定数として1度だけ作る。**
 *
 * `ReactMarkdown` はプラグインの配列の**同一性**を見て処理系を組み直すので、呼ぶたびに
 * `[remarkGfm]` と書くと、**中身が同じでも毎回作り直す**。履歴は流れている間フレームごとに
 * 通知が来るので、可視の行数ぶんの解析がそのまま乗る。
 *
 * **本文を出すところは、全部この2つを使う**（[`TranscriptRow`] の `MarkdownBody` と
 * [`FileView`]）。改行の見え方が場所によって違うと、同じ字を貼ったのに片方でだけ繋がる、
 * という説明のつかない差になる。
 *
 * [`remarkSoftBreaks`] を**いちばん後ろ**に置くのは、他のプラグインが組み立て終わった木に
 * 対して働かせるため。途中に挟むと「誰が作ったノードを見ているのか」が並びに依存して
 * 読めなくなる。
 */
export const REMARK_PLUGINS = [remarkGfm, remarkSoftBreaks]

/**
 * ブロックの最終行に取り残された `\` を落とす remark プラグイン（**メモ専用**）。
 *
 * # なぜ要るのか
 *
 * BlockNote は1つの段落ブロックの中の改行を、CommonMark の hard break——**行末の
 * バックスラッシュ**——として書き出す。行の区切りとしては正しい。
 *
 * **ところが remark は、同じ字を BlockNote と同じブロックには割らない。** 段落の中に
 * `- ` で始まる行があると、remark はそこをリストの開始と読んで**段落を終わらせる**。
 * すると、それまで hard break だった `\` が**ブロックの最終行**の位置へ移る。
 *
 * **CommonMark では、ブロックの最終行の `\` は hard break にならない**——改行する
 * 相手が無いためである。**リテラルの文字として画面に出る。**
 *
 * **つまり `\` が余分に出ているのではなく、割れた拍子に意味が変わっている。**
 *
 * # なぜ mdast の段で落とすのか
 *
 * **文字列の置換では、囲みコードの中を守れない。** シェルの行継続（`cmd \`）を書いた
 * メモが壊れる。mdast まで来ていれば、囲みコードは `code` ノードの値として**別の場所に
 * 居る**ので、`paragraph` と `heading` だけを見ている限り触りようがない
 * （[`remarkSoftBreaks`] と同じ理屈）。
 *
 * # なぜメモだけなのか
 *
 * **この `\` を作るのは BlockNote だけである。** 履歴とファイルビュアが描く `\` は
 * **利用者や道具が本当に書いた字**なので、[`REMARK_PLUGINS`] へ足すと**あちらの本文を
 * 書き換えてしまう。**
 *
 * # 割り切っていること
 *
 * **利用者が段落の末尾に本当に書いた `\`（`\\` と打ったもの）も一緒に消える。** mdast
 * まで来ると、hard break の残骸と `\\` の解決結果は**どちらも同じ `text "\"`** なので、
 * 木の形からは区別できない。**囲みコードの中は無傷**なので、行継続を書き留める用途は守れる。
 */
export function remarkDropTrailingBreakMark() {
  return (tree: MdastRoot): void => {
    dropTrailingBreakMark(tree)
  }
}

function dropTrailingBreakMark(node: MdastRoot | MdastContent): void {
  const parent = node as { type?: string; children?: MdastContent[] }
  if (parent.children === undefined) {
    return
  }
  for (const child of parent.children) {
    dropTrailingBreakMark(child)
  }

  // **見るのは段落と見出しだけ。** hard break を置ける器がこの2つしかない。
  // `listItem` や `blockquote` の中身は、上の再帰が段落として見ている
  if (parent.type !== 'paragraph' && parent.type !== 'heading') {
    return
  }
  const last = parent.children[parent.children.length - 1]
  if (last === undefined || last.type !== 'text' || !last.value.endsWith('\\')) {
    return
  }
  // **落とすのは1つだけ。** まとめて剥がすと、続けて打たれた分まで消える
  last.value = last.value.slice(0, -1)
  if (last.value === '') {
    parent.children.pop()
  }
}

/**
 * メモの吹き出しを描くときのプラグイン。**[`REMARK_PLUGINS`] にもう1段だけ足したもの。**
 *
 * **足す段は1つだけで、他は共有する。** 改行の見え方をメモだけ別にすると、同じ字を貼った
 * のに履歴と食い違う。**違ってよいのは、BlockNote が書いた `\` の始末だけである。**
 *
 * [`remarkSoftBreaks`] は**いちばん後ろのまま**（あちらの doc の約束）。
 */
export const MEMO_REMARK_PLUGINS = [remarkGfm, remarkDropTrailingBreakMark, remarkSoftBreaks]

/**
 * リンクと画像に書かれた説明（`[資料](https://… "補足")` の「補足」）を、アプリ共通の吹き出しへ渡す
 * （`lib/tips.ts`）。`title` のまま描くと、そこだけブラウザ任せの説明になる。
 */
export function rehypeTips() {
  return (tree: Root): void => {
    moveTitles(tree)
  }
}

function moveTitles(node: Root | Element): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue
    const { title, ...rest } = child.properties
    if (title !== undefined) child.properties = { ...rest, dataTip: title }
    moveTitles(child)
  }
}

/** 上と対。生の HTML の `<br/>` を `br` 要素へ変える段。 */
export const REHYPE_PLUGINS = [rehypeLineBreaks, rehypeTips, rehypeLeadBrackets]

const IMAGE_MARK = /(\[Image #\d+\] ?)/u

export function rehypeImageMarks() {
  return (tree: Root): void => {
    markImages(tree)
  }
}

function markImages(node: Root | Element): void {
  const next: RootContent[] = []
  for (const child of node.children as RootContent[]) {
    if (child.type === 'text') {
      for (const [at, value] of child.value.split(IMAGE_MARK).entries()) {
        if (at % 2 === 1) {
          next.push({
            type: 'element',
            tagName: 'image-mark',
            properties: { dataNumber: Number(value.replace(/\D/gu, '')) },
            children: [{ type: 'text', value }],
          })
        } else if (value !== '') {
          next.push({ ...child, value })
        }
      }
      continue
    }
    if (child.type === 'element' && child.tagName !== 'code' && child.tagName !== 'pre') {
      markImages(child)
    }
    next.push(child)
  }
  ;(node as { children: RootContent[] }).children = next
}

export const IMAGE_REHYPE_PLUGINS = [rehypeLineBreaks, rehypeTips, rehypeImageMarks, rehypeLeadBrackets]

/**
 * 行そのものから畳み方を決める、**製品コードの入口**
 * （`人が打っていないものを、人の発言として出さない` 設計§6-8）。
 *
 * [`foldDecision`] は表そのもので、こちらはそれを行に当てる薄い層である。**表は
 * 1つのまま**——ここでしきい値を引き直さない。
 *
 * スラッシュコマンドだけは表を通さない。打った形は本文の外に別の部品で出る（設計§11-4）ので、
 * 数えるのは展開の行数だけで、[`COMMAND_FOLD_LINES`] を超えたときだけ畳む。
 */
export const COMMAND_FOLD_LINES = 3

export function foldDecisionOf(node: Node): FoldDecision {
  if (node.kind === 'user_message' && node.command?.expansion) {
    const total = effectiveLines(node.command.expansion)
    return total > COMMAND_FOLD_LINES
      ? { fold: true, lines: COMMAND_FOLD_LINES }
      : { fold: false, lines: total }
  }
  return foldDecision(bodyTextOf(node), foldKindOf(node))
}

/** [`foldDecisionOf`] の真偽だけが要るとき（ストアが全件に対して呼ぶ）。 */
export function shouldFoldBodyOf(node: Node): boolean {
  return foldDecisionOf(node).fold
}

/** 畳んだ本文の末尾に敷くフェードの段を、行そのものから決める。 */
export function fadeDepthOf(node: Node): FadeDepth | null {
  const decision = foldDecisionOf(node)
  if (!decision.fold) {
    return null
  }
  const remaining = effectiveLines(bodyTextOf(node)) - decision.lines
  if (remaining <= FADE_SHALLOW_LINES) {
    return 'shallow'
  }
  if (remaining <= FADE_DEEP_LINES) {
    return 'standard'
  }
  return 'deep'
}
