/**
 * 入力欄（とメモ）から送る画像1枚の、いま効いている上限（追加要件）。
 *
 * 値はサーバの設定（`useSettingsStore` の `image_upload`）から読む。React の外（`attachments.ts`・
 * `uploadTrouble.ts`）からも呼ぶので、フックではなく `getState()` で読む。
 */
import { formatLimit } from '@/lib/fileView'
import { useSettingsStore } from '@/stores/settings'

export function いまの画像の上限(): number {
  return useSettingsStore.getState().settings.image_upload.max_bytes
}

/** 断り文の後ろに足す、設定で上げられるという案内。変えられない人・天井に達しているときは空 */
export function 上げられる案内(bytes: number): string {
  const { editable, max_bytes, cap_bytes } =
    useSettingsStore.getState().settings.image_upload
  return editable && max_bytes < cap_bytes && bytes <= cap_bytes
    ? `（設定画面の「入力欄から送る画像の上限」で ${formatLimit(cap_bytes)} まで上げられます）`
    : ''
}

export async function 上限を読み直す(待つ上限ミリ秒 = 2_000): Promise<void> {
  let 時計: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    useSettingsStore.getState().load(),
    new Promise<void>((resolve) => {
      時計 = setTimeout(resolve, 待つ上限ミリ秒)
    }),
  ])
  clearTimeout(時計)
}
