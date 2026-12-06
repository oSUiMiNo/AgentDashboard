import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { CloseGlyph } from '@/components/ui/glyphs'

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

  const コピー = async () => {
    try {
      const blob = await (await fetch(src)).blob()
      if (typeof ClipboardItem === 'undefined') {
        throw new Error('このブラウザではコピーできません')
      }
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
      set答え('コピーしました')
    } catch (err) {
      set答え(err instanceof Error ? err.message : 'コピーできませんでした')
    }
  }

  return (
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
        role="dialog"
        aria-label={`${name} を大きく見る`}
        className="bg-background fixed inset-4 z-50 flex flex-col gap-2 rounded-xl border p-3 shadow-xl sm:inset-x-auto sm:inset-y-10 sm:left-1/2 sm:w-[min(48rem,92vw)] sm:-translate-x-1/2"
      >
        <header className="flex shrink-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-semibold">{name}</span>
          <div className="flex shrink-0 items-center gap-1">
            {答え !== null && (
              <span data-testid={`${testId}-answer`} className="text-muted-foreground text-xs">
                {答え}
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={`${testId}-copy`}
              aria-label="画像をコピー"
              title="画像をコピー"
              onClick={() => void コピー()}
            >
              <span aria-hidden className="text-[11px]">
                コピー
              </span>
            </Button>
            <a
              href={src}
              download={name}
              data-testid={`${testId}-download`}
              aria-label="画像をダウンロード"
              title="画像をダウンロード"
              className="rounded px-2 py-1 text-[11px] hover:bg-muted"
            >
              保存
            </a>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={`${testId}-close`}
              aria-label="閉じる"
              title="閉じる"
              onClick={onClose}
            >
              <CloseGlyph />
            </Button>
          </div>
        </header>
        {/* **ここでも切り抜かない。** 確かめるために開いた窓で端が切れては意味が無い */}
        <img src={src} alt={name} className="min-h-0 flex-1 rounded object-contain" />
      </div>
    </>
  )
}
