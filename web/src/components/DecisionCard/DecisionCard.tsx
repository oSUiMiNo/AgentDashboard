import { useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode, type RefObject } from 'react'
import { Glyph, type DecisionIcon } from './icons'
import { refocusCard } from './refocus'

export type { DecisionIcon } from './icons'

export type DecisionSectionProps = ComponentPropsWithRef<'section'> & {
  [key: `data-${string}`]: string | number | boolean | undefined
}

const TITLE_LINES = '3'

function useCut(title: string): { heading: RefObject<HTMLHeadingElement | null>; cut: boolean } {
  const heading = useRef<HTMLHeadingElement>(null)
  const [cut, setCut] = useState(false)
  useLayoutEffect(() => {
    const element = heading.current
    if (!element) return
    const measure = () => {
      element.style.setProperty('-webkit-line-clamp', TITLE_LINES)
      const over = element.scrollHeight > element.clientHeight + 1
      element.style.removeProperty('-webkit-line-clamp')
      setCut(over)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [title])
  return { heading, cut }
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
  arming,
  held,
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
  arming?: boolean
  held?: string | null
  children?: ReactNode
}) {
  const { className, ...rest } = sectionProps ?? {}
  const prefix = testId === 'prompt-dock' ? 'prompt' : 'relay'
  const { heading, cut } = useCut(title)
  const line = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const text = line.current
    const dock = text?.parentElement
    if (!text || !dock?.classList.contains('decision-dock')) return
    const box = dock.getBoundingClientRect()
    const low = Math.max(
      ...[...dock.querySelectorAll('.decision-btn, .decision-send')].map((button) => button.getBoundingClientRect().bottom),
    )
    const top = low > box.top
      ? Math.min(low - box.top + 4, box.height + 4)
      : Math.max(0, box.height - text.getBoundingClientRect().height)
    text.style.top = `${top}px`
  })
  const notice = held ? (
    <p ref={line} role="status" data-testid="decision-held" className="decision-held">
      {held}
    </p>
  ) : null
  return (
    <section
      tabIndex={-1}
      {...rest}
      data-testid={testId}
      data-tone={tone}
      data-arming={arming ? 'true' : undefined}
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
          <h2 ref={heading} data-testid={`${prefix}-title`} data-cut={cut ? 'true' : undefined} className="decision-title">
            {title}
          </h2>
          {path &&
            (onOpenPath ? (
              <button
                type="button"
                data-testid="diff-open-file"
                title="ファイルの列で開く"
                onClick={(event) => {
                  refocusCard(event)
                  onOpenPath()
                }}
                className="decision-path"
              >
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
      {children || cut ? (
        <div data-edge-fade-y="" className="decision-body">
          {cut && (
            <div data-testid="decision-full" className="decision-plane decision-full">
              {title}
            </div>
          )}
          {children}
        </div>
      ) : null}
      {footer ? (
        <div className="decision-dock">
          <footer className="decision-foot">{footer}</footer>
          {notice}
        </div>
      ) : (
        notice
      )}
    </section>
  )
}
