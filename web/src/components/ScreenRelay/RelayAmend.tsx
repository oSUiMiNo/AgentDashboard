import { MessageBox } from '@/components/PromptDock/parts'
import type { AmendSide } from './amendState'

const WORDS: Record<AmendSide, { label: string; send: string }> = {
  yes: { label: '許可して、次にすることを伝える', send: '許可する' },
  no: { label: '拒否して、代わりにすることを伝える', send: '拒否する' },
}

export function RelayAmend({
  side,
  text,
  sending,
  disabled,
  onChange,
  onSubmit,
  onBack,
}: {
  side: AmendSide
  text: string
  sending: boolean
  disabled: boolean
  onChange: (text: string) => void
  onSubmit: () => void
  onBack: () => void
}) {
  const words = WORDS[side]
  return (
    <>
      <MessageBox
        testId="relay-amend"
        label={words.label}
        placeholder={`${words.label}。Ctrl+Enter で送る`}
        value={text}
        readOnly={sending}
        onChange={onChange}
        onSubmit={onSubmit}
        onBack={onBack}
      />
      <div className="decision-buttons">
        <button
          type="button"
          data-testid="relay-amend-send"
          data-tone={side === 'no' ? 'deny' : undefined}
          disabled={disabled || sending || text.trim() === ''}
          onClick={onSubmit}
          className="decision-send"
        >
          {sending ? '送っています' : words.send}
        </button>
        <button type="button" data-testid="relay-amend-back" onClick={onBack} className="decision-back">
          戻る
        </button>
      </div>
    </>
  )
}
