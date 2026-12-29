import { useEffect, useRef, useState } from 'react'
import { CopyGlyph } from '@/components/ui/glyphs'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { copyToClipboard } from '@/lib/clipboard'
import { useKeptEffect } from '@/lib/pjtTabScope'

type State = 'idle' | 'done' | 'failed'

/** 「写せた」の合図を出しておく長さ（ms）。 */
const DONE_MS = 1600

/**
 * 構造化ビューの発言（利用者の発言・アシスタントの本文）を、まるごとクリップボードへ写す。
 *
 * # 置き方
 *
 * 当たり判定は見た目より左右と下へ 8px 広げる（指で押せるように）。**上へは広げない**——
 * 行の上端に近いので、広げると1つ上の行の見出しの右端を奪う。
 *
 * **常に出す**（マウスを乗せたときだけにしない。指の画面では乗せる操作が無い）。行の高さを
 * 変えないよう、置き場所は呼ぶ側が決める——吹き出しの下の角（右から出る吹き出しは左下、
 * 左から出る吹き出しは右下）と、アシスタントの本文の右下（`TranscriptRow.tsx` の `MarkdownBody`）、
 * 本文の中のコードブロックの右上（同じファイルの `CodeBlock`）。仮想化は行の実測の高さを持つので、
 * 高さが変わると画面が跳ねる。
 *
 * # 何を写すか
 *
 * **`text` は畳む前の全文**を呼ぶ側が渡す。畳んでいる間も、見えているぶんではなく全文が写る
 * （写す目的は持ち出しで、見た目の再現ではない）。
 *
 * # 写せなかったとき
 *
 * 素の HTTP（LAN の IP）では `navigator.clipboard` が無く、古い方法も消えうる。**押しても
 * 何も起きない形にしない**——全文を選べる枠を、ボタンの脇に開く（行の高さは動かさない）。
 * 枠が開いている間にもう一度押すと、写し直さず枠を閉じる。枠は Esc か、ボタンを押して閉じたとき、
 * 焦点をボタンへ戻す（ボタンは包みの付け外しで作り直されるので、戻さないと焦点が消える）。
 */
export function CopyMessageButton({
  text,
  className = '',
  label = 'この発言をコピー',
  testId = 'copy-message',
}: {
  text: string
  className?: string
  /** 押すと何が写るか。`aria-label` と `data-tip` に出す（コードブロックの右上でも使う） */
  label?: string
  testId?: string
}) {
  const [state, setState] = useState<State>('idle')
  const timer = useRef<number | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)

  useEffect(() => {
    if (state === 'idle' && refocus.current) {
      refocus.current = false
      buttonRef.current?.focus()
    }
  }, [state])

  useKeptEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current)
      }
    },
    [],
  )

  const copy = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
    void copyToClipboard(text).then((ok) => {
      setState(ok ? 'done' : 'failed')
      if (ok) {
        timer.current = window.setTimeout(() => {
          timer.current = null
          setState('idle')
        }, DONE_MS)
      }
    })
  }

  const button = (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      data-state={state}
      aria-label={label}
      data-tip={label}
      onClick={(event) => {
        event.stopPropagation()
        if (state === 'failed') {
          refocus.current = true
          return
        }
        copy()
      }}
      className={`text-muted-foreground hover:text-foreground focus-visible:ring-ring relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm outline-none after:absolute after:top-0 after:-right-2 after:-bottom-2 after:-left-2 after:content-[''] focus-visible:ring-2 ${className}`}
    >
      {state === 'done' ? (
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="size-3.5 text-emerald-400"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      ) : (
        <CopyGlyph className="size-3.5" />
      )}
      <span role="status" className="sr-only">
        {state === 'done' ? 'コピーしました' : ''}
      </span>
    </button>
  )

  // **普段は素のボタンだけ。** Popover（Radix）は行ごとに1つ要るが、全部の行へ常に組むと、
  // 履歴が多い画面の初回の描画が重くなる（画面の遷移の直後を見る試験が、状態の復元より先に
  // 読んでしまって落ちた）。写せなかったときだけ、ボタンを Popover で包む
  if (state !== 'failed') {
    return button
  }
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) {
          setState('idle')
        }
      }}
    >
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        data-testid="copy-message-fallback"
        className="flex flex-col gap-1.5"
        onEscapeKeyDown={() => {
          refocus.current = true
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const box = (event.currentTarget as HTMLElement).querySelector('textarea')
          box?.focus()
          box?.select()
        }}
      >
        <p className="text-xs text-amber-300">
          コピーできません。この文を選んで取ってください：
        </p>
        <textarea
          readOnly
          rows={6}
          value={text}
          data-testid="copy-message-fallback-text"
          onFocus={(event) => event.currentTarget.select()}
          className="bg-muted/60 w-full resize-none rounded p-1.5 font-mono text-xs select-all"
        />
      </PopoverContent>
    </Popover>
  )
}
