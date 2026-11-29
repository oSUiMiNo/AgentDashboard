/**
 * 画像を送れなかったときの、画面に出す文とブラウザのログ
 * （`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
 *
 * # なぜ1か所に置くのか
 *
 * 入力欄の添付・全体メモの画像・ファイルの保存は、同じ壁（本文の上限・通信の切れ）に
 * 当たる。文を口ごとに書くと、片方だけ英語が出る・次にできることが書いていない、という
 * 食い違いが生まれる。利用者の言葉は「英語のエラーが出る」「素人でも理解できる説明を
 * 出して」だった。
 *
 * **このファイルから import してよいのは `attachments`・`format`・`fileView`・`clientLogs`
 * だけ。** `hostfs` を import すると、`hostfs` がこのファイルを使っているので輪になる。
 * `attachments` とは互いに import し合うので、`MAX_ATTACHMENT_BYTES` は関数の**中**で読む
 * （ファイルの一番上で値を写さない）。
 */

import { MAX_ATTACHMENT_BYTES } from '@/lib/attachments'
import { report } from '@/lib/clientLogs'
import { formatLimit } from '@/lib/fileView'
import { formatBytes } from '@/lib/format'

/** どこへ送ろうとしたか。断り文の案内とログの欄に使う */
export type 送り先 = 'attachment' | 'memo' | 'file_write'

/**
 * 次にできることの案内。
 *
 * ターミナルに貼る道は、入力欄の添付にだけある。全体メモ・セッションメモの画像には、
 * 貼り先のターミナルが無いので言わない（言うと、できないことを案内することになる）。
 */
export function 案内(where: 送り先): string {
  return where === 'attachment'
    ? '画像を縮めてから付け直すか、claude のターミナルに直接貼ってください'
    : '画像を縮めてから貼り直してください'
}

/**
 * 付ける前（画面の中）に大きすぎると分かったときの文。
 *
 * 大きさと上限の両方を言う。「上限を超えています」だけでは、どれだけ縮めればよいかが
 * 分からない。
 */
export function 大きすぎる画像の文(
  name: string,
  bytes: number,
  where: 送り先,
): string {
  return `${name}（${formatBytes(bytes)}）は大きすぎて付けられません（送れるのは1枚 ${formatLimit(MAX_ATTACHMENT_BYTES)} まで）。${案内(where)}`
}

/**
 * 日本語の字（ひらがな・カタカナ・漢字）を含むか。
 *
 * サーバが言い分けた日本語の理由（種別違い・権限など）と、axum の英語の部品の文を
 * 見分けるのに使う。英語の文は画面に出さない。
 */
export function 日本語を含むか(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(text)
}

/**
 * 送ったあとに断られた・届かなかったときの、画面に出す文。
 *
 * 状態 0 は、応答が1つも返らなかったこと（`fetch` が `Failed to fetch` を投げた）。
 * サーバが本文の上限で断ると、送り終わる前に答えが返って接続が閉じ、ブラウザには
 * 答えを読めないまま 0 として見えることがある。だから 0 の文にも、つながりの確認と
 * 次にできることを添える。
 */
export function 送れなかった文(
  status: number,
  bytes: number,
  serverText: string,
  where: 送り先,
): string {
  if (status === 413) {
    return `画像が大きすぎて送れませんでした（この画像は ${formatBytes(bytes)}。送れるのは1枚 ${formatLimit(MAX_ATTACHMENT_BYTES)} まで）。${案内(where)}`
  }
  if (status === 0) {
    return `サーバとの通信が途中で切れたため、画像を送れませんでした。つながりを確かめて、もう一度送ってください。何度やっても送れないときは、${案内(where)}`
  }
  const text = serverText.trim()
  if (text !== '' && 日本語を含むか(text)) {
    return text
  }
  return `画像を送れませんでした（サーバの答えの番号：${status}）。もう一度送ってください。何度やっても送れないときは、${案内(where)}`
}

/**
 * 送れなかったことをブラウザのログへ1行残す。**英語の原文はここにだけ残す。**
 *
 * 画面には日本語の文だけを出すので、「何が返ったか」を後から辿れる場所はここしかない。
 * 画像の中身・ファイル名は載せない（個人の情報が入りうる）。
 */
export function 送れなかったことを残す(args: {
  where: 送り先
  status: number
  bytes: number
  mediaType: string
  raw: string
  cardId?: string
}): void {
  const { where, status, bytes, mediaType, raw, cardId } = args
  report(
    'upload_failed',
    'WARN',
    `送れませんでした where=${where} status=${status} bytes=${bytes} media_type=${mediaType} raw=${raw.slice(0, 300)}`,
    cardId ? { cardId } : undefined,
  )
}
