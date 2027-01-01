import { useCallback, useEffect, type RefObject } from 'react'
import { useSettingsStore } from '@/stores/settings'

/**
 * 設定の「静止」を、プレビューの箱（`iframe`）の中のつまみの係へ知らせる。
 *
 * 箱は隔離してあり、中からは設定が見えない。返す関数を `onLoad` に付ける
 * （中の係が起きる前に送った知らせは届かないので、読み込みが済むたびに送り直す）。
 */
export function usePreviewStill(frameRef: RefObject<HTMLIFrameElement | null>): () => void {
  const still = useSettingsStore((state) => state.settings.motion_quiet === 'still')
  const 知らせる = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage({ __scrollStill: still }, '*')
  }, [frameRef, still])
  useEffect(知らせる, [知らせる])
  return 知らせる
}
