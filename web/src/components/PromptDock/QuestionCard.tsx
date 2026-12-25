import { useLayoutEffect, useRef, useState } from 'react'
import { DecisionCard } from '@/components/DecisionCard/DecisionCard'
import { OptionRow } from '@/components/DecisionCard/OptionRow'
import { splitName } from '@/components/DecisionCard/splitName'
import type { DockKey } from '@/lib/dockKeys'
import { useCoarsePointer } from '@/lib/pointer'
import { Refused, Waiting, cardLabel, sectionProps, useCardKeys, type CardProps } from './card'
import {
  EMPTY_DRAFT,
  buildQuestionAnswers,
  draftValues,
  parseQuestions,
  type QuestionDraft,
  type QuestionItem,
} from './promptModel'

interface Restored {
  drafts: (QuestionDraft | null)[]
  active: number
}

function tabLabel(item: QuestionItem, index: number): string {
  return item.header !== '' ? item.header : `質問${index + 1}`
}

function shownValue(item: QuestionItem, value: string): string {
  return item.options.some((option) => option.label === value) ? splitName(value).name : value
}

function untouched(item: QuestionItem): QuestionDraft {
  return item.multiSelect || item.options.length === 0
    ? EMPTY_DRAFT
    : { picked: [item.options[0].label], otherOn: false, otherText: '' }
}

export function QuestionCard({ prompt, restore, refusal, locked, onAnswer }: CardProps) {
  const items = parseQuestions(prompt.tool_input)
  const restored = restore as Restored | undefined
  const [drafts, setDrafts] = useState<(QuestionDraft | null)[]>(() => restored?.drafts ?? items.map(() => null))
  const [active, setActive] = useState(restored?.active ?? 0)
  const [cursors, setCursors] = useState<number[]>(() => items.map(() => 0))
  const input = useRef<HTMLInputElement>(null)
  const coarse = useCoarsePointer()

  const multi = items.length > 1
  const summaryIndex = items.length
  const onSummary = multi && active === summaryIndex
  const item = onSummary ? undefined : items[active]
  const effective = items.map((entry, index) => drafts[index] ?? untouched(entry))
  const values = items.map((entry, index) => draftValues(entry, effective[index] ?? EMPTY_DRAFT))
  const answered = values.map((value) => value.length > 0)
  const allAnswered = answered.length > 0 && answered.every(Boolean)
  const touched = items.map((_, index) => drafts[index] !== null && answered[index])

  const draft = item ? (effective[active] ?? EMPTY_DRAFT) : EMPTY_DRAFT
  const freeIndex = item?.options.length ?? 0
  const selected = !item
    ? -1
    : item.multiSelect
      ? (cursors[active] ?? 0)
      : draft.otherOn
        ? freeIndex
        : item.options.findIndex((option) => draft.picked.includes(option.label))

  const shownActive = useRef(active)
  useLayoutEffect(() => {
    if (shownActive.current === active) return
    shownActive.current = active
    const body = panel.current?.querySelector<HTMLElement>('.decision-body')
    if (body) body.scrollTop = 0
  })

  const update = (next: QuestionDraft) =>
    setDrafts((current) => current.map((entry, at) => (at === active ? next : entry)))
  const point = (index: number) =>
    setCursors((current) => current.map((entry, at) => (at === active ? index : entry)))

  const pick = (index: number) => {
    if (!item) return
    point(index)
    const label = item.options[index]?.label
    if (label === undefined) return
    if (!item.multiSelect) {
      update({ picked: [label], otherOn: false, otherText: draft.otherText })
      return
    }
    const has = draft.picked.includes(label)
    update({ ...draft, picked: has ? draft.picked.filter((entry) => entry !== label) : [...draft.picked, label] })
  }
  const chooseFree = (focus: boolean) => {
    if (!item) return
    point(freeIndex)
    const on = item.multiSelect ? !draft.otherOn : true
    update({ picked: item.multiSelect ? draft.picked : [], otherOn: on, otherText: draft.otherText })
    if (on && focus) requestAnimationFrame(() => input.current?.focus())
  }

  const goTo = (index: number) => {
    const own = panel.current
    const holder = document.activeElement
    if (own && holder instanceof HTMLElement && own.contains(holder)) own.focus({ preventScroll: true })
    setActive(index)
  }
  const submit = () => {
    if (!allAnswered) return
    onAnswer(
      { kind: 'question', answers: buildQuestionAnswers(items, effective) },
      items[0]?.header || items[0]?.question || '質問',
      { drafts, active } satisfies Restored,
      panel.current?.querySelector('[data-testid="prompt-submit"]') ?? null,
    )
  }
  const advance = () => {
    if (multi && active < summaryIndex) {
      if (!answered[active]) return
      if (item) update(draft)
      goTo(active + 1)
      return
    }
    submit()
  }

  const move = (step: number) => {
    if (!item) return
    const next = Math.min(freeIndex, Math.max(0, (selected < 0 ? 0 : selected) + step))
    if (item.multiSelect) point(next)
    else if (next === freeIndex) chooseFree(false)
    else pick(next)
  }

  const onKey = (key: DockKey): boolean => {
    if (items.length === 0 || key === 'esc') return false
    if (key === 'left' || key === 'right') {
      if (!multi) return false
      goTo(Math.min(summaryIndex, Math.max(0, active + (key === 'left' ? -1 : 1))))
      return true
    }
    if (key === 'enter') {
      if (item && draft.otherOn && draft.otherText.trim() === '' && !answered[active]) input.current?.focus()
      else advance()
      return true
    }
    if (!item) return false
    if (key === 'up' || key === 'down') {
      move(key === 'up' ? -1 : 1)
      return true
    }
    const index = key === 'space' ? selected : Number(key.slice('digit:'.length)) - 1
    if (index < 0 || index > freeIndex) return false
    if (index === freeIndex) chooseFree(key !== 'space' || !draft.otherOn)
    else pick(index)
    return true
  }
  const panel = useCardKeys(prompt, locked, onKey)

  const next = multi && !onSummary
  const unanswered = items
    .map((entry, index) => ({ entry, index }))
    .filter(({ index }) => !answered[index])

  return (
    <DecisionCard
      testId="prompt-dock"
      label={cardLabel(prompt)}
      icon="question"
      kind="Claude からの質問"
      kindDetail={[item?.header, prompt.subagent ? 'サブエージェント' : null].filter(Boolean).join('・') || undefined}
      title={onSummary ? '答えを確かめて送る' : (item?.question ?? '質問')}
      sectionProps={sectionProps(prompt, panel)}
      aside={
        multi || (prompt.waiting ?? 0) > 0 ? (
          <>
            <Waiting prompt={prompt} />
            {multi && (
              <div role="tablist" aria-label="質問" className="decision-steps">
                {items.map((entry, index) => (
                  <button
                    key={entry.question}
                    type="button"
                    role="tab"
                    data-testid="prompt-tab"
                    data-answered={touched[index]}
                    data-on={active === index}
                    aria-selected={active === index}
                    aria-label={`${touched[index] ? '答え済み' : '未回答'}：${tabLabel(entry, index)}`}
                    title={tabLabel(entry, index)}
                    onClick={() => goTo(index)}
                  />
                ))}
                <button
                  type="button"
                  role="tab"
                  data-testid="prompt-tab-summary"
                  data-on={onSummary}
                  aria-selected={onSummary}
                  aria-label="まとめて送る"
                  title="まとめて送る"
                  onClick={() => goTo(summaryIndex)}
                />
              </div>
            )}
          </>
        ) : undefined
      }
      footer={
        items.length === 0 ? undefined : (
          <>
            {onSummary && !allAnswered && (
              <p data-testid="prompt-unanswered" className="decision-note">
                未回答：{unanswered.map(({ entry, index }) => tabLabel(entry, index)).join('、')}
              </p>
            )}
            <button
              type="button"
              data-testid={next ? 'prompt-next' : 'prompt-submit'}
              disabled={next ? !answered[active] : !allAnswered}
              aria-keyshortcuts="Enter"
              onClick={advance}
              className="decision-send"
            >
              {next ? '次へ' : '送る'}
              {!coarse && (
                <span aria-hidden className="decision-kbds">
                  <kbd className="decision-kbd">Enter</kbd>
                </span>
              )}
            </button>
          </>
        )
      }
    >
      <Refused refusal={refusal} />
      {items.length === 0 && (
        <p className="decision-note">質問の中身を読み取れませんでした。ターミナルで答えてください。</p>
      )}
      {onSummary ? (
        <ul data-testid="prompt-summary" className="decision-opts">
          {items.map((entry, index) => (
            <li key={entry.question}>
              <button type="button" onClick={() => goTo(index)} className="decision-summary">
                <span className="decision-opt-detail">{entry.question}</span>
                <span className="decision-opt-name">
                  {values[index].length > 0 ? values[index].map((value) => shownValue(entry, value)).join('、') : '未回答'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        item && (
          <div key={active} className="flex flex-col gap-1.5">
            <div
              role={item.multiSelect ? 'group' : 'radiogroup'}
              aria-label={item.question}
              className="decision-opts"
            >
              {item.options.map((option, index) => {
                const split = splitName(option.label)
                return (
                  <OptionRow
                    key={option.label}
                    number={index < 9 ? index + 1 : null}
                    mark={item.multiSelect ? 'check' : 'number'}
                    on={selected === index}
                    checked={item.multiSelect ? draft.picked.includes(option.label) : null}
                    name={split.name}
                    detail={[split.note, option.description].filter(Boolean).join('・') || undefined}
                    recommended={split.recommended}
                    testId="prompt-choice"
                    onPick={() => pick(index)}
                    buttonProps={{
                      role: item.multiSelect ? 'checkbox' : 'radio',
                      'aria-checked': draft.picked.includes(option.label),
                      'aria-keyshortcuts': index < 9 ? String(index + 1) : undefined,
                    }}
                  />
                )
              })}
              <OptionRow
                number={freeIndex < 9 ? freeIndex + 1 : null}
                mark={item.multiSelect ? 'check' : 'number'}
                on={selected === freeIndex}
                checked={item.multiSelect ? draft.otherOn : null}
                name="自分で書く"
                testId="prompt-free-toggle"
                onPick={() => chooseFree(true)}
                buttonProps={{
                  role: item.multiSelect ? 'checkbox' : 'radio',
                  'aria-checked': draft.otherOn,
                  'aria-keyshortcuts': freeIndex < 9 ? String(freeIndex + 1) : undefined,
                }}
              />
            </div>
            {draft.otherOn && (
              <input
                ref={input}
                data-testid="prompt-free-input"
                aria-label="自由入力の答え"
                value={draft.otherText}
                placeholder="ここに書いて答える"
                onChange={(event) => update({ ...draft, otherText: event.target.value })}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    panel.current?.focus({ preventScroll: true })
                    advance()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    panel.current?.focus({ preventScroll: true })
                  }
                }}
                className="decision-input decision-input-line"
              />
            )}
            {item.multiSelect && <p className="decision-note">いくつでも選べます</p>}
          </div>
        )
      )}
    </DecisionCard>
  )
}
