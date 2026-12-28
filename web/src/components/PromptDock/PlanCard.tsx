import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { DecisionCard } from '@/components/DecisionCard/DecisionCard'
import { DecisionPair } from '@/components/DecisionCard/DecisionPair'
import { subsBelow, walkPair } from '@/components/DecisionCard/pairWalk'
import { REHYPE_PLUGINS, REMARK_PLUGINS } from '@/lib/markdown'
import type { PromptAnswer } from '@/lib/protocol'
import {
  Refused,
  Waiting,
  cardLabel,
  cursorOf,
  sectionProps,
  useCardKeys,
  type CardProps,
  type Choice,
} from './card'
import { MessageBox } from './parts'
import { planTextOf } from './promptModel'

const TITLE = 'この計画で進めますか？'

export function PlanCard({ prompt, restore, refusal, gate, onAnswer }: CardProps) {
  const [moved, setMoved] = useState<Choice | null>(null)
  const [message, setMessage] = useState(typeof restore === 'string' ? restore : '')
  const [reviseOpen, setReviseOpen] = useState(typeof restore === 'string')
  const plan = planTextOf(prompt)
  const choice = moved ?? { side: 'yes' as const, sub: -1 }

  const answer = (value: PromptAnswer, testId: string, draft?: string) =>
    onAnswer(value, TITLE, draft, panel.current?.querySelector(`[data-testid="${testId}"]`) ?? null)
  const approve = (mode: 'auto' | 'manual') =>
    answer({ kind: 'plan_approve', mode }, mode === 'auto' ? 'prompt-plan-auto' : 'prompt-plan-manual')
  const openRevise = (by: 'key' | 'pointer') => {
    if (!gate.locked(by)) setReviseOpen(true)
  }
  const revise = () => {
    const text = message.trim()
    if (text !== '') answer({ kind: 'plan_revise', message: text }, 'prompt-plan-revise-send', text)
  }
  const closeRevise = () => {
    setReviseOpen(false)
    panel.current?.focus({ preventScroll: true })
  }

  const panel = useCardKeys(prompt, gate, (key) => {
    if (reviseOpen) {
      if (key !== 'esc') return false
      closeRevise()
      return true
    }
    if (key === 'enter') {
      if (choice.side === 'no') openRevise('key')
      else approve(choice.sub < 0 ? 'auto' : 'manual')
      return true
    }
    if (key === 'esc') {
      openRevise('key')
      return true
    }
    const next = walkPair(choice, key, { yes: 1, no: 0 }, () => subsBelow(panel.current))
    if (!next) return false
    setMoved(next)
    return true
  })

  return (
    <DecisionCard
      testId="prompt-dock"
      label={cardLabel(prompt)}
      icon="plan"
      kind="計画の確認"
      title={TITLE}
      arming={gate.arming}
      held={gate.held}
      aside={(prompt.waiting ?? 0) > 0 ? <Waiting prompt={prompt} /> : undefined}
      sectionProps={sectionProps(prompt, panel)}
      footer={
        reviseOpen ? (
          <>
            <MessageBox
              testId="prompt-plan-revise-message"
              label="計画の修正の依頼"
              placeholder="直してほしいところ。Ctrl+Enter で送る"
              value={message}
              onChange={setMessage}
              onSubmit={revise}
              onBack={closeRevise}
            />
            <div className="decision-buttons">
              <button
                type="button"
                data-testid="prompt-plan-revise-send"
                disabled={message.trim() === ''}
                onClick={revise}
                className="decision-send"
              >
                直してもらう
              </button>
              <button type="button" data-testid="prompt-plan-revise-back" onClick={closeRevise} className="decision-back">
                戻る
              </button>
            </div>
          </>
        ) : (
          <DecisionPair
            groupLabel="計画の確認"
            cursor={cursorOf(choice)}
            onFocusSide={(cursor) => setMoved(typeof cursor === 'string' ? { side: cursor, sub: -1 } : cursor)}
            hideEsc={prompt.subagent === true}
            yes={{
              label: '進める',
              testId: 'prompt-plan-auto',
              note: '以後の確認は自動',
              onDecide: () => approve('auto'),
              subs: [{ icon: 'check', label: '1つずつ確認しながら進める', testId: 'prompt-plan-manual', onDecide: () => approve('manual') }],
            }}
            no={{ label: '直してもらう', tone: 'plain', icon: 'pen', testId: 'prompt-plan-revise-toggle', onDecide: () => openRevise('pointer') }}
          />
        )
      }
    >
      <Refused refusal={refusal} />
      {plan === '' ? (
        <p className="decision-note">計画の本文を読み取れませんでした。</p>
      ) : (
        <div data-testid="prompt-plan" className="decision-plane prose-dashboard prose-body text-sm">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}>
            {plan}
          </ReactMarkdown>
        </div>
      )}
    </DecisionCard>
  )
}
