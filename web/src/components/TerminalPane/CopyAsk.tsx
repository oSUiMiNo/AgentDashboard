import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '@/lib/clipboard'
import { CloseGlyph, CopyGlyph } from '@/components/ui/glyphs'

const ASK_MS = 8_000
const DONE_MS = 1_500

type Step = 'ask' | 'done' | 'failed'

const MESSAGE: Record<Step, string> = {
  ask: '選んだ字は、まだコピーされていません',
  done: 'コピーしました',
  failed: 'コピーできませんでした。下の字を選んで取ってください',
}

export function CopyAsk({ text, onClose }: { text: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  const [step, setStep] = useState<Step>('ask')
  const [held, setHeld] = useState(false)

  useEffect(() => {
    if (step === 'failed' || (step === 'ask' && held)) {
      return
    }
    const timer = window.setTimeout(() => close.current(), step === 'ask' ? ASK_MS : DONE_MS)
    return () => window.clearTimeout(timer)
  }, [step, held])

  useEffect(() => {
    if (step === 'failed') {
      return
    }
    const leave = (event: Event) => {
      if (!(event.target instanceof Node) || !box.current?.contains(event.target)) {
        close.current()
      }
    }
    document.addEventListener('pointerdown', leave, true)
    document.addEventListener('keydown', leave, true)
    return () => {
      document.removeEventListener('pointerdown', leave, true)
      document.removeEventListener('keydown', leave, true)
    }
  }, [step])

  return (
    <div
      ref={box}
      data-testid="terminal-copy-fallback"
      data-step={step}
      role="status"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      className="bg-popover text-popover-foreground absolute inset-x-2 bottom-2 z-10 mx-auto flex w-fit max-w-[calc(100%-1rem)] items-center gap-2 rounded-lg py-1.5 pr-1.5 pl-3 text-xs shadow-[var(--lift-1)]"
    >
      <div className="min-w-0 flex-1">
        <p>{MESSAGE[step]}</p>
        {step !== 'done' && (
          <pre
            className={`font-mono select-all ${step === 'ask' ? 'text-muted-foreground truncate' : 'bg-muted/60 mt-1 max-h-32 overflow-auto rounded px-1.5 py-1 break-all whitespace-pre-wrap'}`}
          >
            {text}
          </pre>
        )}
      </div>
      {step === 'ask' && (
        <button
          type="button"
          data-testid="terminal-copy-fallback-copy"
          onClick={() => void copyToClipboard(text).then((ok) => setStep(ok ? 'done' : 'failed'))}
          className="bg-foreground/10 hover:bg-foreground/15 focus-visible:ring-ring inline-flex min-h-8 shrink-0 touch-manipulation items-center gap-1.5 rounded-md px-3 font-medium outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
        >
          <CopyGlyph className="size-3.5" />
          コピー
        </button>
      )}
      {step !== 'done' && (
        <button
          type="button"
          aria-label="閉じる"
          data-testid="terminal-copy-fallback-close"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex size-8 shrink-0 touch-manipulation items-center justify-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-11"
        >
          <CloseGlyph className="size-4" />
        </button>
      )}
    </div>
  )
}
