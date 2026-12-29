import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { DecisionCard } from '@/components/DecisionCard/DecisionCard'
import { OptionRow } from '@/components/DecisionCard/OptionRow'
import { splitName } from '@/components/DecisionCard/splitName'
import { useKeyboardInUse, type DockKey } from '@/lib/dockKeys'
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

function shownValue(item: QuestionItem, value: string): ReactNode {
  if (!item.options.some((option) => option.label === value)) return value
  const split = splitName(value)
  const shared = item.options.filter((option) => splitName(option.label).name === split.name).length > 1
  const note = shared ? [split.note, split.recommended ? 'おすすめ' : null].filter(Boolean).join('・') : ''
  if (note === '') return split.name
  return (
    <>
      {split.name}
      <span className="text-muted-foreground ml-1.5 text-xs font-normal">{note}</span>
    </>
  )
}

function untouched(item: QuestionItem): QuestionDraft {
  return item.multiSelect || item.options.length === 0
    ? EMPTY_DRAFT
    : { picked: [item.options[0].label], otherOn: false, otherText: '' }
}

export function QuestionCard({ prompt, restore, refusal, gate, onAnswer }: CardProps) {
  const items = parseQuestions(prompt.tool_input)
  const restored = restore as Restored | undefined
  const [drafts, setDrafts] = useState<(QuestionDraft | null)[]>(() => restored?.drafts ?? items.map(() => null))
  const [active, setActive] = useState(restored?.active ?? 0)
  const [cursors, setCursors] = useState<number[]>(() => items.map(() => 0))
  const [summaryAt, setSummaryAt] = useState<number | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const coarse = useCoarsePointer()
  const keyboard = useKeyboardInUse()

  const multi = items.length > 1
  const summaryIndex = items.length
  const onSummary = multi && active === summaryIndex
  const item = onSummary ? undefined : items[active]
  const effective = items.map((entry, index) => drafts[index] ?? untouched(entry))
  const values = items.map((entry, index) => draftValues(entry, effective[index] ?? EMPTY_DRAFT))
  const answered = values.map((value) => value.length > 0)
  const touched = items.map((_, index) => drafts[index] !== null && answered[index])
  const ready = multi ? touched : answered
  const allReady = ready.length > 0 && ready.every(Boolean)
  const firstPending = ready.indexOf(false)
  const summaryEnd = allReady ? items.length : items.length - 1
  const summaryCursor = Math.min(summaryEnd, summaryAt ?? (allReady ? items.length : firstPending))
  const enterOnSend = !onSummary || summaryCursor === items.length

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
  const focusInput = () => requestAnimationFrame(() => input.current?.focus())
  const chooseFree = (focus: boolean) => {
    if (!item) return
    point(freeIndex)
    const on = item.multiSelect ? !draft.otherOn : true
    update({ picked: item.multiSelect ? draft.picked : [], otherOn: on, otherText: draft.otherText })
    if (on && focus) focusInput()
  }

  const goTo = (index: number) => {
    const own = panel.current
    const holder = document.activeElement
    if (own && holder instanceof HTMLElement && own.contains(holder)) own.focus({ preventScroll: true })
    setSummaryAt(null)
    setActive(index)
  }
  const submit = () => {
    if (!allReady) {
      if (onSummary) goTo(firstPending)
      return
    }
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
    if (!item.multiSelect) {
      if (next === freeIndex) chooseFree(true)
      else pick(next)
      return
    }
    point(next)
    if (next !== freeIndex) return
    if (draft.otherOn) focusInput()
    else panel.current?.focus({ preventScroll: true })
  }

  const onKey = (key: DockKey): boolean => {
    if (items.length === 0 || key === 'esc') return false
    if (key === 'left' || key === 'right') {
      if (!multi) return false
      goTo(Math.min(summaryIndex, Math.max(0, active + (key === 'left' ? -1 : 1))))
      return true
    }
    if (onSummary && (key === 'up' || key === 'down')) {
      setSummaryAt(Math.min(summaryEnd, Math.max(0, summaryCursor + (key === 'up' ? -1 : 1))))
      return true
    }
    if (key === 'enter') {
      if (onSummary && summaryCursor < items.length) goTo(summaryCursor)
      else if (item && draft.otherOn && draft.otherText.trim() === '' && !answered[active]) input.current?.focus()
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
  const panel = useCardKeys(prompt, gate, onKey, (key) => !!item && (key === 'space' || key.startsWith('digit:')))

  const startTyping = (event: KeyboardEvent<HTMLElement>) => {
    if (!item?.multiSelect || selected !== freeIndex) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if ((event.target as HTMLElement).closest('input, textarea')) return
    if (event.key !== 'Process' && (event.key.length !== 1 || /^[ 1-9]$/u.test(event.key))) return
    if (!draft.otherOn) flushSync(() => update({ ...draft, otherOn: true }))
    input.current?.focus()
  }
  const leaveInput = () => panel.current?.focus({ preventScroll: true })
  const typeKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const empty = draft.otherText === ''
    if (event.key === 'ArrowUp' && freeIndex > 0) {
      event.preventDefault()
      leaveInput()
      if (item?.multiSelect) point(freeIndex - 1)
      else pick(freeIndex - 1)
    } else if (multi && empty && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      goTo(Math.max(0, active + (event.key === 'ArrowLeft' ? -1 : 1)))
    } else if (event.key === 'Enter' && !event.repeat) {
      event.preventDefault()
      if (draft.otherText.trim() === '' && !answered[active]) return
      leaveInput()
      advance()
    } else if (event.key === 'Escape' && !event.repeat) {
      event.preventDefault()
      event.stopPropagation()
      leaveInput()
    }
  }

  const next = multi && !onSummary
  const tabbable = Math.max(0, selected)
  const tabIndexOf = (index: number) => (item?.multiSelect || tabbable === index ? undefined : -1)
  return (
    <DecisionCard
      testId="prompt-dock"
      label={cardLabel(prompt)}
      icon="question"
      kind="Claude からの質問"
      kindDetail={[item?.header, prompt.subagent ? 'サブエージェント' : null].filter(Boolean).join('・') || undefined}
      title={onSummary ? '答えを確かめて送る' : (item?.question ?? '質問')}
      arming={gate.arming}
      held={gate.held}
      sectionProps={{ ...sectionProps(prompt, panel), onKeyDown: startTyping }}
      aside={
        multi || (prompt.waiting ?? 0) > 0 ? (
          <>
            <Waiting prompt={prompt} />
            {multi && (
              <div role="tablist" aria-label="質問" className="decision-steps">
                {items.map((entry, index) => (
                  <button
                    key={index}
                    type="button"
                    role="tab"
                    data-testid="prompt-tab"
                    data-answered={touched[index]}
                    data-on={active === index}
                    aria-selected={active === index}
                    aria-label={`${touched[index] ? '答え済み' : '未回答'}：${tabLabel(entry, index)}`}
                    data-tip={tabLabel(entry, index)}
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
                  data-tip="まとめて送る"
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
            {onSummary && !allReady && (
              <p data-testid="prompt-unanswered" className="decision-note">
                あと{ready.filter((done) => !done).length}つ選ぶと送れます
              </p>
            )}
            <button
              type="button"
              data-testid={next ? 'prompt-next' : 'prompt-submit'}
              disabled={next ? !answered[active] : !allReady}
              aria-keyshortcuts={enterOnSend ? 'Enter' : undefined}
              data-on={onSummary ? keyboard && summaryCursor === items.length : undefined}
              onFocus={(event) => {
                if (onSummary && event.currentTarget.matches(':focus-visible')) setSummaryAt(items.length)
              }}
              onClick={advance}
              className="decision-send"
            >
              {next ? '次へ' : '送る'}
              {!coarse && enterOnSend && (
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
            <li key={index}>
              <button
                type="button"
                data-on={keyboard && summaryCursor === index}
                onFocus={(event) => {
                  if (event.currentTarget.matches(':focus-visible')) setSummaryAt(index)
                }}
                onClick={() => goTo(index)}
                className="decision-summary"
              >
                <span className="decision-opt-detail">{entry.question}</span>
                <span className="decision-opt-name">
                  {ready[index]
                    ? values[index].map((value, at) => (
                        <Fragment key={at}>
                          {at > 0 && '、'}
                          {shownValue(entry, value)}
                        </Fragment>
                      ))
                    : 'まだ選んでいません'}
                </span>
                {!coarse && summaryCursor === index && (
                  <span aria-hidden className="decision-kbds">
                    <kbd className="decision-kbd">Enter</kbd>
                  </span>
                )}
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
                    on={selected === index && (keyboard || !item.multiSelect)}
                    checked={item.multiSelect ? draft.picked.includes(option.label) : null}
                    name={split.name}
                    detail={[split.note, option.description].filter(Boolean).join('・') || undefined}
                    recommended={split.recommended}
                    testId="prompt-choice"
                    onPick={() => pick(index)}
                    onKeyFocus={() => {
                      if (item.multiSelect) point(index)
                      else if (selected !== index) pick(index)
                    }}
                    buttonProps={{
                      role: item.multiSelect ? 'checkbox' : 'radio',
                      'data-multi': item.multiSelect ? true : undefined,
                      'aria-checked': draft.picked.includes(option.label),
                      'aria-keyshortcuts': index < 9 ? String(index + 1) : undefined,
                      tabIndex: tabIndexOf(index),
                    }}
                  />
                )
              })}
              <OptionRow
                number={freeIndex < 9 ? freeIndex + 1 : null}
                mark={item.multiSelect ? 'check' : 'number'}
                on={selected === freeIndex && (keyboard || !item.multiSelect)}
                checked={item.multiSelect ? draft.otherOn : null}
                name="自分で書く"
                testId="prompt-free-toggle"
                onPick={() => chooseFree(true)}
                onKeyFocus={() => {
                  if (item.multiSelect) point(freeIndex)
                  else if (selected !== freeIndex) chooseFree(false)
                }}
                buttonProps={{
                  role: item.multiSelect ? 'checkbox' : 'radio',
                  'data-multi': item.multiSelect ? true : undefined,
                  'aria-checked': draft.otherOn,
                  'aria-keyshortcuts': freeIndex < 9 ? String(freeIndex + 1) : undefined,
                  tabIndex: tabIndexOf(freeIndex),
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
                onKeyDown={typeKeys}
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
