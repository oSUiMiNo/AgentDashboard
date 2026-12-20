import { useState } from 'react'
import { DiffView } from '@/components/TranscriptTree/DiffView'
import type { CardId, PendingPrompt } from '@/lib/protocol'
import {
  displayToolName,
  permissionBody,
  suggestionView,
  suggestionsOf,
  type PermissionBody,
} from './promptModel'
import { ActionButton, MessageBox, PromptFrame, VariantRow, usePromptSender } from './parts'

function BodyView({ body }: { body: PermissionBody }) {
  switch (body.kind) {
    case 'command':
      return (
        <div className="flex flex-col gap-1.5">
          {body.description && (
            <p className="text-muted-foreground text-xs break-words">{body.description}</p>
          )}
          <pre
            data-testid="prompt-command"
            className="bg-background/60 max-h-56 overflow-auto rounded-lg px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap"
          >
            {body.command}
          </pre>
        </div>
      )
    case 'diff':
      return (
        <div data-testid="prompt-diff" className="flex flex-col gap-1">
          <DiffView diff={body.source} />
          {body.replaceAll && (
            <p className="text-muted-foreground text-xs">ファイル内の同じ文字列をすべて置き換えます</p>
          )}
        </div>
      )
    case 'url':
      return (
        <div className="flex flex-col gap-1.5">
          <p data-testid="prompt-url" className="font-mono text-xs break-all">
            {body.url}
          </p>
          {body.prompt && (
            <p className="text-muted-foreground text-xs break-words whitespace-pre-wrap">
              {body.prompt}
            </p>
          )}
        </div>
      )
    case 'json':
      return (
        <pre
          data-testid="prompt-json"
          className="bg-background/60 max-h-56 overflow-auto rounded-lg px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap"
        >
          {body.text}
        </pre>
      )
  }
}

export function PermissionCard({ cardId, prompt }: { cardId: CardId; prompt: PendingPrompt }) {
  const { sending, send } = usePromptSender(cardId, prompt)
  const [reasonOpen, setReasonOpen] = useState(false)
  const [reason, setReason] = useState('')
  const body = permissionBody(prompt.tool_name, prompt.tool_input)
  const suggestions = suggestionsOf(prompt)

  const deny = (message: string | null) => send({ kind: 'deny', message, interrupt: false })
  const denyWithReason = () => {
    const text = reason.trim()
    deny(text === '' ? null : text)
  }

  return (
    <PromptFrame
      prompt={prompt}
      title={displayToolName(prompt.tool_name)}
      sending={sending}
      footer={
        <>
          <div className="grid grid-cols-2 gap-2">
            <ActionButton
              testId="prompt-allow"
              disabled={sending}
              onClick={() => send({ kind: 'allow', suggestion: null })}
            >
              許可
            </ActionButton>
            <ActionButton testId="prompt-deny" disabled={sending} onClick={() => deny(null)}>
              拒否
            </ActionButton>
          </div>
          <div className="flex flex-col gap-1.5">
            {suggestions.map((suggestion, index) => {
              const view = suggestionView(suggestion)
              return (
                <VariantRow
                  key={index}
                  testId="prompt-allow-suggestion"
                  detail={view.detail}
                  disabled={sending}
                  onClick={() => send({ kind: 'allow', suggestion: index })}
                >
                  {view.label}
                </VariantRow>
              )
            })}
            <VariantRow
              testId="prompt-deny-reason-toggle"
              expanded={reasonOpen}
              disabled={sending}
              onClick={() => setReasonOpen((open) => !open)}
            >
              理由をつけて拒否
            </VariantRow>
            {reasonOpen && (
              <>
                <MessageBox
                  testId="prompt-deny-reason"
                  label="拒否の理由"
                  placeholder="Claude へ伝える理由（Ctrl+Enter で送る）"
                  value={reason}
                  onChange={setReason}
                  onSubmit={denyWithReason}
                />
                <ActionButton
                  testId="prompt-deny-reason-send"
                  disabled={sending || reason.trim() === ''}
                  onClick={denyWithReason}
                >
                  理由をつけて拒否する
                </ActionButton>
              </>
            )}
          </div>
        </>
      }
    >
      <BodyView body={body} />
    </PromptFrame>
  )
}
