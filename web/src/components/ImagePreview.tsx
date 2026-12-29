import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { CloseGlyph } from '@/components/ui/glyphs'
import { usePortalContainer } from '@/lib/pjtTabScope'
import { useDialog } from '@/lib/useDialog'

/**
 * 添付した画像を大きく見る窓。**入力欄と履歴で同じものを使う**
 * （2026-12-07 の要望64「クリックしたら拡大表示されて（メッセージ入力欄の添付画像を
 * クリックしたときと全く同じ経路で）、コピーやダウンロードも出来るように」）。
 *
 * 中身は絵だけ。コピーとダウンロードは、窓の右上に置く。
 */
export function ImagePreview({
  name,
  src,
  onClose,
  testId = 'image-preview',
}: {
  name: string
  src: string
  onClose: () => void
  /** 見張りから指す名前（入力欄は `composer-preview` を使っている） */
  testId?: string
}) {
  const [答え, set答え] = useState<string | null>(null)
  const 出し先 = usePortalContainer()
  const dialog = useRef<HTMLDivElement>(null)
  useDialog(dialog, onClose)

  const コピーできる =
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem !== 'undefined'

  const コピー = async () => {
    // **使えない環境では取りに行かない**（レビュー第2回）。ボタンも出していない
    if (!コピーできる) {
      set答え('この開き方ではコピーできません。「保存」で落としてください')
      return
    }
    try {
      const blob = await (await fetch(src)).blob()
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
      set答え('コピーしました')
    } catch {
      // **ブラウザの長い英語の文をそのまま出さない**（窓の幅を越える）
      set答え('コピーできませんでした。「保存」で落としてください')
    }
  }

  // 裏に回した PJT タブの窓が、ほかのタブの上に残らないようにする
  // **画面の一番上へ出す**（レビュー第1回）。履歴の行は仮想化で `transform` を持ち、
  // 送る箱は `overflow` で切るので、行の中に置くと `position: fixed` が行を基準に
  // なり、窓が細い帯に化ける
  return createPortal(
    <>
      {/* 暗い幕。**押したら閉じる**——見るだけの窓なので、取り違えても害が無い */}
      <button
        type="button"
        data-testid={`${testId}-backdrop`}
        aria-label="閉じる"
        onClick={onClose}
        className="fixed inset-0 z-40 cursor-default bg-black/70"
      />
      <div
        data-testid={testId}
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-label={`${name} を大きく見る`}
        className="bg-background fixed inset-4 z-50 outline-none flex flex-col gap-2 rounded-xl border p-3 shadow-xl sm:inset-x-auto sm:inset-y-10 sm:left-1/2 sm:w-[min(48rem,92vw)] sm:-translate-x-1/2"
      >
        <header className="flex shrink-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-semibold">{name}</span>
          <div className="flex shrink-0 items-center gap-1">
            {答え !== null && (
              <span
                data-testid={`${testId}-answer`}
                className="text-muted-foreground max-w-[14rem] min-w-0 truncate text-xs"
              >
                {答え}
              </span>
            )}
            {コピーできる && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`${testId}-copy`}
                aria-label="画像をコピー"
                data-tip="画像をコピー"
                onClick={() => void コピー()}
              >
                コピー
              </Button>
            )}
            <a
              href={src}
              download={name}
              data-testid={`${testId}-download`}
              aria-label="画像をダウンロード"
              data-tip="画像をダウンロード"
              className="hover:bg-muted flex h-6 items-center rounded px-2 text-xs"
            >
              保存
            </a>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={`${testId}-close`}
              aria-label="閉じる"
              data-tip="閉じる"
              onClick={onClose}
            >
              <CloseGlyph />
            </Button>
          </div>
        </header>
        {/* **ここでも切り抜かない。** 確かめるために開いた窓で端が切れては意味が無い */}
        <img src={src} alt={name} className="min-h-0 flex-1 rounded object-contain" />
      </div>
    </>,
    出し先 ?? document.body,
  )
}
