/**
 * 全体メモの画像を、サーバの記録へ置く（メモ設計§10-1 の【決着】）。
 *
 * # なぜ PC を通らないのか
 *
 * **全体メモはアカウントに属する。** 本文が既にサーバの記録に在るのに画像だけ
 * PC のディスクに在ると、**別の端末から開いたときに画像だけ欠ける**——要件10 の
 * 「別の端末から開いても、同じ吹き出しが同じ順で出る」に反する。
 *
 * **セッションメモの画像はこちらへ来ない。** あちらは**その PC の作業に属する**ので、
 * 既存の添付（`hostfs.uploadAttachment`）へ相乗りしたままである。
 */

import { HostFsError } from '@/lib/hostfs'
import { 上限を読み直す } from '@/lib/imageUploadLimit'
import { 送れなかった文, 送れなかったことを残す } from '@/lib/uploadTrouble'

/** 置いた1枚の在り処。**サーバの `memo_blobs::Written` と同じ形。** */
export interface WrittenMemoBlob {
  /** **本文の Markdown へそのまま入る URL。** */
  url: string
  media_type: string
  bytes: number
}

/**
 * 1枚置いて、**本文へ入れる URL** を返す。
 *
 * # 断り方は既存の添付と同じ
 *
 * 413 は本文の上限で断られた場合も含むので、画面の側で「大きすぎ・どこまで送れるか・次に
 * できること」の文にする。ほかの断りは、サーバが日本語で言い分けたもの（種別が違う・
 * 権限など）ならそのまま出す。英語の原文はブラウザのログ（`upload_failed`）へ残す。
 */
export async function uploadMemoBlob(bytes: Blob): Promise<string> {
  let response: Response
  try {
    response = await fetch('/api/memo-blobs', {
      method: 'POST',
      // **媒体型はヘッダで言う。** サーバは中身から推測しない
      headers: { 'Content-Type': bytes.type },
      body: bytes,
    })
  } catch (err) {
    // **応答が1つも返らなかった。** `fetch` は理由を持たない `TypeError` しか投げない
    const raw = err instanceof Error ? err.message : String(err)
    送れなかったことを残す({
      where: 'memo',
      status: 0,
      bytes: bytes.size,
      mediaType: bytes.type,
      raw,
    })
    throw new HostFsError(0, 送れなかった文(0, bytes.size, '', 'memo'))
  }
  if (!response.ok) {
    const raw = (await response.text().catch(() => '')).trim()
    送れなかったことを残す({
      where: 'memo',
      status: response.status,
      bytes: bytes.size,
      mediaType: bytes.type,
      raw,
    })
    if (response.status === 413) {
      await 上限を読み直す()
    }
    throw new HostFsError(
      response.status,
      送れなかった文(response.status, bytes.size, raw, 'memo'),
    )
  }
  const written = (await response.json()) as WrittenMemoBlob
  return written.url
}
