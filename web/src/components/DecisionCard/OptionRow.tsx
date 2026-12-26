import type { ComponentPropsWithRef, MouseEvent, ReactNode } from 'react'
import { Glyph } from './icons'

export type OptionButtonProps = ComponentPropsWithRef<'button'> & {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export function OptionRow({
  number,
  mark,
  on,
  checked,
  name,
  detail,
  now,
  recommended,
  disabled,
  onPick,
  onKeyFocus,
  testId,
  buttonProps,
}: {
  number: number | null
  mark: 'number' | 'check'
  on: boolean
  checked: boolean | null
  name: ReactNode
  detail?: ReactNode
  now?: string | null
  recommended?: boolean
  disabled?: boolean
  onPick: (event: MouseEvent<HTMLButtonElement>) => void
  onKeyFocus?: () => void
  testId: string
  buttonProps?: OptionButtonProps
}) {
  const { className, ...rest } = buttonProps ?? {}
  return (
    <button
      type="button"
      {...rest}
      data-testid={testId}
      data-on={on}
      disabled={disabled}
      onClick={onPick}
      onFocus={(event) => {
        if (onKeyFocus && event.currentTarget.matches(':focus-visible')) onKeyFocus()
      }}
      className={className ? `decision-opt ${className}` : 'decision-opt'}
    >
      {mark === 'check' ? (
        <span aria-hidden className="decision-num decision-box" data-checked={checked === true}>
          {checked === true && <Glyph name="check" width={3} />}
        </span>
      ) : (
        <span aria-hidden className="decision-num">
          {number}
        </span>
      )}
      <span className="decision-opt-name">
        {name}
        {now && <span className="decision-now">{now}</span>}
      </span>
      {detail && <span className="decision-opt-detail">{detail}</span>}
      {recommended && <span className="decision-recommended">おすすめ</span>}
    </button>
  )
}
