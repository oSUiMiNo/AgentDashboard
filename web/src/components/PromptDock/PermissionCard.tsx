import { useState } from 'react'
import { DiffView } from '@/components/TranscriptTree/DiffView'
import type { CardId, PendingPrompt } from '@/lib/protocol'
import {
  displayToolName,
  mcpToolParts,
  permissionBody,
  type ArgEntry,
  suggestionView,
  suggestionsOf,
  type PermissionBody,
} from './promptModel'
import { ActionButton, MessageBox, PromptFrame, VariantRow, usePromptSender } from './parts'

const LONG_VALUE_CHARS = 120

function isLong(text: string): boolean {
  return text.length > LONG_VALUE_CHARS || text.includes('\n')
}

function ArgList({ entries, testId }: { entries: readonly ArgEntry[]; testId: string }) {
  return (
    <dl
      data-testid={testId}
      className="bg-background/60 flex max-h-56 min-w-0 flex-col gap-1.5 overflow-auto rounded-lg px-3 py-2 text-xs"
    >
      {entries.length === 0 && <p className="text-muted-foreground">引数はありません</p>}
      {entries.map((entry) => (
        <div key={entry.name} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-muted-foreground font-mono break-all">{entry.name}</dt>
          <dd className="min-w-0">
            {isLong(entry.text) ? (
              <details>
                <summary className="cursor-pointer font-mono break-all">
                  {entry.text.split('\n')[0].slice(0, 60)}…（{entry.text.length} 文字・開くと全文）
                </summary>
                <pre className="mt-1 font-mono break-words whitespace-pre-wrap">{entry.text}</pre>
              </details>
            ) : (
              <span className="font-mono break-all whitespace-pre-wrap">{entry.text}</span>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function ExtraArgs({ entries }: { entries: readonly ArgEntry[] }) {
  if (entries.length === 0) {
    return null
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="text-muted-foreground text-xs">ほかの引数</p>
      <ArgList entries={entries} testId="prompt-extra-args" />
    </div>
  )
}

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
          <ExtraArgs entries={body.extras} />
        </div>
      )
    case 'diff':
      return (
        <div data-testid="prompt-diff" className="flex flex-col gap-2">
          {body.edits.map((edit, index) => (
            <div key={index} data-testid="prompt-diff-edit" className="flex flex-col gap-1">
              {body.edits.length > 1 && (
                <p data-testid="prompt-diff-edit-heading" className="text-muted-foreground text-xs font-medium">
                  {index + 1} つ目の編集（全 {body.edits.length} 件）
                </p>
              )}
              <DiffView diff={edit.source} />
              {edit.replaceAll && (
                <p data-testid="prompt-diff-replace-all" className="text-muted-foreground text-xs break-words">
                  すべて置き換え（同じ文字列を全部）
                </p>
              )}
            </div>
          ))}
          <ExtraArgs entries={body.extras} />
        </div>
      )
    case 'write':
      return (
        <div data-testid="prompt-write" className="flex flex-col gap-1.5">
          <p className="font-mono text-xs break-all">{body.filePath}</p>
          <p className="text-muted-foreground text-xs">
            書き込む全文（同じ名前のファイルがあれば中身は置き換わります）
          </p>
          <pre
            data-testid="prompt-write-content"
            className="bg-background/60 max-h-56 overflow-auto rounded-lg px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap"
          >
            {body.content}
          </pre>
          <ExtraArgs entries={body.extras} />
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
          <ExtraArgs entries={body.extras} />
        </div>
      )
    case 'args':
      return <ArgList entries={body.entries} testId="prompt-args" />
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
  const mcp = mcpToolParts(prompt.tool_name)
  const suggestions = suggestionsOf(prompt)

  const deny = (message: string | null) => send({ kind: 'deny', message, interrupt: false })
  const denyWithReason = () => {
    const text = reason.trim()
    if (sending || text === '') {
      return
    }
    deny(text)
  }

  return (
    <PromptFrame
      prompt={prompt}
      title={mcp?.operation ?? displayToolName(prompt.tool_name)}
      titleLead={mcp?.provider}
      sending={sending}
      footer={
        <>
          <div
            className="grid grid-cols-2 gap-2"
            role="group"
            aria-label="権限の確認"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey ||
                  event.ctrlKey || event.metaKey || event.shiftKey) return
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              const buttons = event.currentTarget.querySelectorAll('button')
              buttons[event.key === 'ArrowLeft' ? 0 : 1]?.focus()
            }}
          >
            <ActionButton
              tone="allow"
              testId="prompt-allow"
              disabled={sending}
              onClick={() => send({ kind: 'allow', suggestion: null })}
            >
              許可
            </ActionButton>
            <ActionButton tone="deny" testId="prompt-deny" disabled={sending} onClick={() => deny(null)}>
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
