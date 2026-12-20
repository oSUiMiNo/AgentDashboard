import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import type { CardId, PendingPrompt } from '@/lib/protocol'
import { REHYPE_PLUGINS, REMARK_PLUGINS } from '@/lib/markdown'
import { planTextOf } from './promptModel'
import { ActionButton, MessageBox, PromptFrame, usePromptSender } from './parts'

export function PlanCard({ cardId, prompt }: { cardId: CardId; prompt: PendingPrompt }) {
  const { sending, send } = usePromptSender(cardId, prompt)
  const [reviseOpen, setReviseOpen] = useState(false)
  const [message, setMessage] = useState('')
  const plan = planTextOf(prompt)

  const revise = () => {
    const text = message.trim()
    if (text !== '') {
      send({ kind: 'plan_revise', message: text })
    }
  }

  return (
    <PromptFrame
      prompt={prompt}
      title="この計画で進めてよいですか"
      sending={sending}
      footer={
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <ActionButton
              testId="prompt-plan-auto"
              disabled={sending}
              onClick={() => send({ kind: 'plan_approve', mode: 'auto' })}
            >
              承認して進める（自動）
            </ActionButton>
            <ActionButton
              testId="prompt-plan-manual"
              disabled={sending}
              onClick={() => send({ kind: 'plan_approve', mode: 'manual' })}
            >
              承認（1つずつ確認）
            </ActionButton>
            <ActionButton
              testId="prompt-plan-revise-toggle"
              expanded={reviseOpen}
              disabled={sending}
              onClick={() => setReviseOpen((open) => !open)}
            >
              修正を依頼
            </ActionButton>
          </div>
          {reviseOpen && (
            <>
              <MessageBox
                testId="prompt-plan-revise-message"
                label="計画の修正の依頼"
                placeholder="直してほしいところ（Ctrl+Enter で送る）"
                value={message}
                onChange={setMessage}
                onSubmit={revise}
              />
              <ActionButton
                testId="prompt-plan-revise-send"
                disabled={sending || message.trim() === ''}
                onClick={revise}
              >
                修正を依頼する
              </ActionButton>
            </>
          )}
        </>
      }
    >
      {plan === '' ? (
        <p className="text-muted-foreground text-sm">計画の本文を読み取れませんでした。</p>
      ) : (
        <div data-testid="prompt-plan" className="prose-dashboard prose-body text-sm">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}>
            {plan}
          </ReactMarkdown>
        </div>
      )}
    </PromptFrame>
  )
}
