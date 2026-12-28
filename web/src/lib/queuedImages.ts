import { 鍵を採る, type Attachment } from '@/lib/attachments'
import { readBlob } from '@/lib/hostfs'
import { sentMarkImages } from '@/lib/inlineImages'
import { takeInlineMark } from '@/lib/inlineMarkPool'
import type { QueuedImage } from '@/lib/protocol'

const LEADING_MARKS = /^(?:\s*\[Image #\d+\])+\s*/u

async function fetched(host: string, path: string): Promise<Blob | null> {
  try {
    const { url, blob } = await readBlob(host, path)
    URL.revokeObjectURL(url)
    return blob ?? null
  } catch {
    return null
  }
}

/**
 * 取り消して戻す待ちの絵を取り直して、添付と入力欄の文にする。
 *
 * 文の中の `[Image #N]` は添付の印にする。先頭に並んだだけの印と、取り直せなかった絵の印は落とす。
 */
export async function restoreQueuedImages(
  host: string,
  text: string,
  images: readonly QueuedImage[],
  avoid: string,
): Promise<{ text: string; attachments: Attachment[]; failed: number }> {
  const numbers = sentMarkImages(text, images)
  const blobs = await Promise.all(images.map((image) => fetched(host, image.path)))
  const restored = blobs.map((blob, at): Attachment | null =>
    blob === null
      ? null
      : {
          id: 鍵を採る(),
          name: images[at]!.path.split('/').pop() ?? '画像',
          mediaType: blob.type,
          bytes: blob,
          preview: URL.createObjectURL(blob),
          mark: takeInlineMark(avoid),
        },
  )
  const lead = LEADING_MARKS.exec(text)?.[0].length ?? 0
  const replaced = text.replace(/\[Image #(\d+)\]/gu, (whole, number: string, offset: number) => {
    const at = numbers.get(Number(number))
    if (at === undefined) return whole
    return offset < lead ? '' : (restored[at]?.mark ?? '')
  })
  return {
    text: lead > 0 ? replaced.trimStart() : replaced,
    attachments: restored.filter((one): one is Attachment => one !== null),
    failed: restored.filter((one) => one === null).length,
  }
}
