import { OptionRow } from '@/components/DecisionCard/OptionRow'
import type { ParsedRelay, RelayOption, RelaySlider } from '@/lib/relayScreen'
import { isQuestion, labelOf, optionWordsOf, wordsOf, type Label, type Special } from './relayWords'

function More({
  label,
  disabled,
  onClick,
  testId,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  testId: string
}) {
  return (
    <button type="button" data-testid={testId} disabled={disabled} onClick={onClick} className="relay-more">
      {label}
    </button>
  )
}

export function RelayChoices({
  screen,
  label,
  target,
  pending,
  sending,
  checkedOf,
  disabled,
  revealable,
  special,
  hintOf,
  onPick,
  onMark,
  onReveal,
}: {
  screen: ParsedRelay
  label: string
  target: number
  pending: number
  sending: number
  checkedOf: (option: RelayOption) => boolean
  disabled: boolean
  revealable: boolean
  special: Special
  hintOf: (index: number) => string | null
  onPick: (index: number, clicks: number) => void
  onMark?: (index: number) => void
  onReveal: (direction: 'up' | 'down') => void
}) {
  const utterances = /^(Rewind$|Resume session\b)/u.test(screen.title ?? '')
  const question = isQuestion(screen)
  const plugins = screen.title === 'Plugins'
  const tabbable = target >= 0 && target < screen.options.length ? target : 0
  const row = (option: RelayOption, index: number) => {
    const at = index === target
    const marked = screen.checkbox ? checkedOf(option) : at
    const hint = hintOf(index)
    const bare = !screen.checkbox && option.number === null
    const said = utterances && option.number === null && option.name !== '(current)'
    const asked = question && !/^(Type something\.|Chat about this)$/u.test(option.name)
    const written = said || plugins || asked
    const words: Label = asked
      ? labelOf(option.name, (part) => part)
      : written
        ? { name: option.name }
        : labelOf(optionWordsOf(option.name, special))
    const described = option.detail === '' ? undefined : question || plugins ? option.detail : wordsOf(option.detail)
    const detail = [words.note, described].filter(Boolean).join('・')
    return (
      <OptionRow
        key={`${option.number ?? index}:${option.name}`}
        number={option.number}
        mark={screen.checkbox ? 'check' : 'number'}
        on={at}
        checked={screen.checkbox ? marked : null}
        disabled={disabled}
        testId="relay-option"
        onPick={(event) => onPick(index, event.detail)}
        onKeyFocus={onMark && !at ? () => onMark(index) : undefined}
        recommended={words.badge === 'おすすめ'}
        buttonProps={{
          className: bare ? 'relay-bare' : undefined,
          'data-user-text': written ? '' : undefined,
          role: screen.checkbox ? 'checkbox' : 'radio',
          'aria-checked': marked,
          'aria-current': at ? 'true' : undefined,
          'data-pending': index === pending || index === sending,
          'data-scroll-target': at ? '' : undefined,
          tabIndex: onMark && !screen.checkbox && index !== tabbable ? -1 : undefined,
        }}
        name={
          <>
            <span className="relay-name">{words.name}</span>
            {words.badge === '既定' && <span className="relay-badge">既定</span>}
            {option.current && (
              <span data-testid="relay-current" className="decision-now">
                ✓ いまの値
              </span>
            )}
            {index === sending ? (
              <span data-testid="relay-pending" className="relay-confirm">
                送っています
              </span>
            ) : (
              hint !== null && (
                <span data-testid="relay-confirm-hint" className="relay-confirm">
                  {hint}
                </span>
              )
            )}
          </>
        }
        detail={detail === '' ? undefined : detail}
      />
    )
  }
  return (
    <div
      role={screen.checkbox ? 'group' : 'radiogroup'}
      aria-label={label}
      data-testid="relay-options"
      className="decision-opts"
    >
      {screen.moreAbove && (
        <More
          testId="relay-more-above"
          label={screen.above > 0 ? `上にあと${screen.above}件` : '上に続きがあります'}
          disabled={!revealable}
          onClick={() => onReveal('up')}
        />
      )}
      {screen.options.map(row)}
      {screen.moreBelow && (
        <More
          testId="relay-more-below"
          label={screen.below > 0 ? `下にあと${screen.below}件` : '下に続きがあります'}
          disabled={!revealable}
          onClick={() => onReveal('down')}
        />
      )}
    </div>
  )
}

export function RelayLevels({
  slider,
  label,
  target,
  moving,
  disabled,
  onPick,
}: {
  slider: RelaySlider
  label: string
  target: number
  moving: boolean
  disabled: boolean
  onPick: (index: number, clicks: number) => void
}) {
  const end = (word: string) => (word === 'Faster' ? '速い' : word === 'Smarter' ? '賢い' : word)
  return (
    <div className="decision-plane relay-slider">
      {slider.ends && (
        <div data-testid="relay-ends" className="relay-ends">
          <span>{end(slider.ends[0])}</span>
          <span>{end(slider.ends[1])}</span>
        </div>
      )}
      <div role="radiogroup" aria-label={label} className="relay-levels">
        {slider.levels.map((level, index) => (
          <button
            key={level}
            type="button"
            role="radio"
            aria-checked={index === target}
            data-testid="relay-level"
            data-on={index === target}
            data-pending={moving && index === target}
            disabled={disabled}
            onClick={(event) => onPick(index, event.detail)}
            className="relay-level"
          >
            {level}
          </button>
        ))}
      </div>
    </div>
  )
}
