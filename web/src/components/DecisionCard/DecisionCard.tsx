import type { ComponentPropsWithRef, ReactNode } from 'react'
import { Glyph, type DecisionIcon } from './icons'

export type { DecisionIcon } from './icons'

export type DecisionSectionProps = ComponentPropsWithRef<'section'> & {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export function DecisionCard({
  testId,
  label,
  icon,
  kind,
  kindDetail,
  title,
  path,
  onOpenPath,
  aside,
  tone = 'plain',
  footer,
  sectionProps,
  children,
}: {
  testId: 'prompt-dock' | 'screen-relay'
  label: string
  icon: DecisionIcon
  kind: string
  kindDetail?: string
  title: string
  path?: string
  onOpenPath?: () => void
  aside?: ReactNode
  tone?: 'plain' | 'warn'
  footer?: ReactNode
  sectionProps?: DecisionSectionProps
  children?: ReactNode
}) {
  const { className, ...rest } = sectionProps ?? {}
  const prefix = testId === 'prompt-dock' ? 'prompt' : 'relay'
  return (
    <section
      tabIndex={-1}
      {...rest}
      data-testid={testId}
      data-tone={tone}
      aria-label={label}
      className={className ? `decision-card ${className}` : 'decision-card'}
    >
      <header className="decision-head">
        <span className="decision-tile" aria-hidden>
          <Glyph name={icon} />
        </span>
        <div className="decision-titles">
          <div className="decision-kind">
            <b data-testid="decision-kind">{kind}</b>
            {kindDetail && <span data-testid="decision-kind-detail">{kindDetail}</span>}
          </div>
          <h2 data-testid={`${prefix}-title`} className="decision-title">
            {title}
          </h2>
          {path &&
            (onOpenPath ? (
              <button type="button" data-testid="diff-open-file" title="ファイルの列で開く" onClick={onOpenPath} className="decision-path">
                {path}
              </button>
            ) : (
              <div data-testid="decision-path" className="decision-path">
                {path}
              </div>
            ))}
        </div>
        {aside && <div className="decision-aside">{aside}</div>}
      </header>
      {children ? (
        <div data-edge-fade-y="" className="decision-body">
          {children}
        </div>
      ) : null}
      {footer && <footer className="decision-foot">{footer}</footer>}
    </section>
  )
}
