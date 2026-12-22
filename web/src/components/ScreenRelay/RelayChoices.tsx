import type { ParsedRelay, RelayOption, RelaySlider } from '@/lib/relayScreen'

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
  moving,
  disabled,
  hintOf,
  onPick,
  onReveal,
}: {
  screen: ParsedRelay
  label: string
  target: number
  moving: boolean
  disabled: boolean
  hintOf: (index: number) => string | null
  onPick: (index: number, clicks: number) => void
  onReveal: (direction: 'up' | 'down') => void
}) {
  const numbered = screen.options.some((option) => option.number !== null)
  const revealable = !disabled && screen.cursor >= 0
  const row = (option: RelayOption, index: number) => {
    const at = index === target
    const pending = at && moving
    const marked = screen.checkbox ? option.checked === true : at
    const hint = pending ? null : hintOf(index)
    return (
      <button
        key={`${option.number ?? index}:${option.name}`}
        type="button"
        role={screen.checkbox ? 'checkbox' : 'radio'}
        aria-checked={marked}
        aria-current={at ? 'true' : undefined}
        data-testid="relay-option"
        data-on={at}
        data-pending={pending}
        data-scroll-target={at ? '' : undefined}
        data-numbered={numbered}
        disabled={disabled}
        onClick={(event) => onPick(index, event.detail)}
        className="prompt-face relay-row"
      >
        <span
          aria-hidden
          className="prompt-mark relay-mark"
          data-shape={screen.checkbox ? 'square' : 'round'}
          data-on={marked}
        />
        {numbered && <span className="relay-number">{option.number}</span>}
        <span className="relay-row-text">
          <span className="relay-name">
            {option.name}
            {option.current && (
              <span data-testid="relay-current" className="relay-current">
                いまの値
              </span>
            )}
          </span>
          {option.detail !== '' && <span className="text-muted-foreground relay-detail">{option.detail}</span>}
        </span>
        {hint !== null && (
          <span data-testid="relay-confirm-hint" className="relay-confirm">
            {hint}
          </span>
        )}
      </button>
    )
  }
  return (
    <div
      role={screen.checkbox ? 'group' : 'radiogroup'}
      aria-label={label}
      data-testid="relay-options"
      className="prompt-choices flex shrink-0 flex-col gap-1"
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
  return (
    <div className="flex shrink-0 flex-col gap-1">
      {slider.ends && (
        <div data-testid="relay-ends" className="text-muted-foreground flex justify-between text-xs">
          <span>{slider.ends[0]}</span>
          <span>{slider.ends[1]}</span>
        </div>
      )}
      <div role="radiogroup" aria-label={label} className="prompt-choices relay-levels">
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
            className="prompt-face relay-level"
          >
            <span aria-hidden className="prompt-mark" data-shape="round" data-on={index === target} />
            <span>{level}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
