import { useRef, useState } from 'react'
import type { CardId, PendingPrompt } from '@/lib/protocol'
import {
  EMPTY_DRAFT,
  buildQuestionAnswers,
  draftValues,
  isAnswered,
  parseQuestions,
  type QuestionDraft,
  type QuestionItem,
} from './promptModel'
import { ActionButton, ChoiceFace, PromptFrame, usePromptSender } from './parts'

function FreeFace({
  item,
  draft,
  disabled,
  onChange,
  onEnter,
}: {
  item: QuestionItem
  draft: QuestionDraft
  disabled: boolean
  onChange: (draft: QuestionDraft) => void
  onEnter: () => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const on = draft.otherOn
  const toggle = () => {
    const next = !on
    onChange({
      picked: item.multiSelect || next === false ? draft.picked : [],
      otherOn: next,
      otherText: draft.otherText,
    })
    if (next) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }
  return (
    <div
      className="prompt-face flex min-h-11 w-full flex-col gap-1.5 rounded-lg px-3 py-2"
      data-on={on}
    >
      <button
        type="button"
        role={item.multiSelect ? 'checkbox' : 'radio'}
        aria-checked={on}
        data-testid="prompt-free-toggle"
        disabled={disabled}
        onClick={toggle}
        className="focus-visible:ring-ring flex w-full items-start gap-2.5 rounded text-left outline-none focus-visible:ring-2 disabled:opacity-60"
      >
        <span
          aria-hidden
          className="prompt-mark mt-0.5"
          data-shape={item.multiSelect ? 'square' : 'round'}
          data-on={on}
        />
        <span className="flex min-w-0 flex-col">
          <span className="text-sm font-medium">自由入力</span>
          {!on && <span className="text-muted-foreground text-xs">選択肢に無い答えを書く</span>}
        </span>
      </button>
      {on && (
        <input
          ref={inputRef}
          data-testid="prompt-free-input"
          aria-label="自由入力の答え"
          value={draft.otherText}
          disabled={disabled}
          placeholder="ここに書いて答える"
          onChange={(event) => onChange({ ...draft, otherText: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              onEnter()
            }
          }}
          className="bg-input/30 focus-visible:ring-ring ml-[1.625rem] rounded-md px-2 py-1 text-sm outline-none focus-visible:ring-2"
        />
      )}
    </div>
  )
}

function QuestionPanel({
  item,
  draft,
  disabled,
  onChange,
  onEnter,
}: {
  item: QuestionItem
  draft: QuestionDraft
  disabled: boolean
  onChange: (draft: QuestionDraft) => void
  onEnter: () => void
}) {
  const role = item.multiSelect ? 'checkbox' : 'radio'
  const pick = (label: string) => {
    const has = draft.picked.includes(label)
    if (item.multiSelect) {
      onChange({
        ...draft,
        picked: has ? draft.picked.filter((entry) => entry !== label) : [...draft.picked, label],
      })
      return
    }
    onChange({ picked: has ? [] : [label], otherOn: false, otherText: draft.otherText })
  }
  return (
    <div className="flex flex-col gap-2">
      <p data-testid="prompt-question" className="text-sm break-words whitespace-pre-wrap">
        {item.question}
      </p>
      <div
        role={item.multiSelect ? 'group' : 'radiogroup'}
        aria-label={item.question}
        className="flex flex-col gap-1.5"
      >
        {item.options.map((option) => (
          <ChoiceFace
            key={option.label}
            role={role}
            on={draft.picked.includes(option.label)}
            label={option.label}
            description={option.description}
            disabled={disabled}
            onToggle={() => pick(option.label)}
          />
        ))}
        <FreeFace
          item={item}
          draft={draft}
          disabled={disabled}
          onChange={onChange}
          onEnter={onEnter}
        />
      </div>
      {item.multiSelect && (
        <p className="text-muted-foreground text-xs">いくつでも選べます</p>
      )}
    </div>
  )
}

function tabLabel(item: QuestionItem, index: number): string {
  return item.header !== '' ? item.header : `質問${index + 1}`
}

export function QuestionCard({ cardId, prompt }: { cardId: CardId; prompt: PendingPrompt }) {
  const items = parseQuestions(prompt.tool_input)
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => items.map(() => EMPTY_DRAFT))
  const [active, setActive] = useState(0)
  const { sending, send } = usePromptSender(cardId, prompt)

  const multi = items.length > 1
  const summaryIndex = items.length
  const onSummary = multi && active === summaryIndex
  const answered = items.map((item, index) => isAnswered(item, drafts[index] ?? EMPTY_DRAFT))
  const allAnswered = answered.length > 0 && answered.every(Boolean)

  const submit = () => {
    if (!allAnswered) {
      return
    }
    send({ kind: 'question', answers: buildQuestionAnswers(items, drafts) })
  }
  const advance = () => {
    if (multi && active < summaryIndex) {
      setActive(active + 1)
      return
    }
    submit()
  }
  const update = (index: number, draft: QuestionDraft) =>
    setDrafts((current) => current.map((entry, at) => (at === index ? draft : entry)))

  const title = multi ? `質問が ${items.length} つあります` : (items[0]?.header || items[0]?.question || '質問')

  const unanswered = items
    .map((item, index) => ({ item, index }))
    .filter(({ index }) => !answered[index])

  return (
    <PromptFrame
      prompt={prompt}
      title={title}
      sending={sending}
      footer={
        onSummary ? (
          <>
            {!allAnswered && (
              <p data-testid="prompt-unanswered" className="text-muted-foreground text-xs">
                未回答：{unanswered.map(({ item, index }) => tabLabel(item, index)).join('、')}
              </p>
            )}
            <ActionButton
              tone="accent"
              testId="prompt-submit"
              disabled={sending || !allAnswered}
              onClick={submit}
            >
              まとめて送る
            </ActionButton>
          </>
        ) : multi ? (
          <ActionButton testId="prompt-next" disabled={sending} onClick={advance}>
            次へ
          </ActionButton>
        ) : (
          <ActionButton
            tone="accent"
            testId="prompt-submit"
            disabled={sending || !allAnswered}
            onClick={submit}
          >
            送る
          </ActionButton>
        )
      }
    >
      {items.length === 0 && (
        <p className="text-muted-foreground text-sm">質問の中身を読み取れませんでした。ターミナルで答えてください。</p>
      )}
      {multi && (
        <div role="tablist" aria-label="質問" className="flex flex-wrap gap-1">
          {items.map((item, index) => (
            <button
              key={item.question}
              type="button"
              role="tab"
              data-testid="prompt-tab"
              data-answered={answered[index]}
              aria-selected={active === index}
              onClick={() => setActive(index)}
              className="prompt-tab prompt-face focus-visible:ring-ring flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2"
            >
              <span
                aria-hidden
                className="prompt-mark"
                data-shape="round"
                data-on={answered[index]}
              />
              <span className="sr-only">{answered[index] ? '答え済み：' : '未回答：'}</span>
              {tabLabel(item, index)}
            </button>
          ))}
          <button
            type="button"
            role="tab"
            data-testid="prompt-tab-summary"
            aria-selected={onSummary}
            onClick={() => setActive(summaryIndex)}
            className="prompt-tab prompt-face focus-visible:ring-ring flex min-h-8 items-center rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2"
          >
            まとめて送る
          </button>
        </div>
      )}
      {onSummary ? (
        <ul data-testid="prompt-summary" className="flex flex-col gap-1.5">
          {items.map((item, index) => {
            const values = draftValues(item, drafts[index] ?? EMPTY_DRAFT)
            return (
              <li key={item.question}>
                <button
                  type="button"
                  onClick={() => setActive(index)}
                  className="prompt-face focus-visible:ring-ring flex w-full flex-col items-start rounded-lg px-3 py-2 text-left outline-none focus-visible:ring-2"
                >
                  <span className="text-muted-foreground text-xs break-words">{item.question}</span>
                  <span className="text-sm font-medium break-words">
                    {values.length > 0 ? values.join('、') : '未回答'}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        items[active] && (
          <QuestionPanel
            key={active}
            item={items[active]}
            draft={drafts[active] ?? EMPTY_DRAFT}
            disabled={sending}
            onChange={(draft) => update(active, draft)}
            onEnter={() => {
              if (answered[active]) {
                advance()
              }
            }}
          />
        )
      )}
    </PromptFrame>
  )
}
