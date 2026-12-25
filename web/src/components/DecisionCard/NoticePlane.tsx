import { useNow } from '@/lib/sessions'

export const AUTO_DENY_SPAN_MS = 120_000
export const AUTO_DENY_URGENT_MS = 20_000

function Countdown({ until }: { until: number }) {
  const now = useNow()
  const left = Math.max(0, until - now)
  const seconds = Math.ceil(left / 1000)
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  const share = Math.min(1, left / AUTO_DENY_SPAN_MS)
  return (
    <div className="decision-ringbox" data-urgent={left <= AUTO_DENY_URGENT_MS}>
      <em>
        答えないと
        <br />
        自動で拒否
      </em>
      <div className="decision-ring" role="timer" data-testid="decision-countdown">
        <span aria-hidden className="decision-ring-track" />
        <span aria-hidden className="decision-ring-half decision-ring-right">
          <i style={{ transform: `rotate(${Math.min(share, 0.5) * 360}deg)` }} />
        </span>
        <span aria-hidden className="decision-ring-half decision-ring-left">
          <i style={{ transform: `rotate(${Math.max(share - 0.5, 0) * 360}deg)` }} />
        </span>
        <span className="decision-ring-clock">{clock}</span>
      </div>
    </div>
  )
}

export function NoticePlane({
  reason,
  autoDenyAt,
}: {
  reason: { title: string; detail?: string; code?: boolean }
  autoDenyAt: number | null
}) {
  return (
    <div className="decision-warn" data-testid="decision-notice">
      <p>
        <b>{reason.title}</b>
        {reason.detail && (reason.code ? <code>{reason.detail}</code> : <span>{reason.detail}</span>)}
      </p>
      {autoDenyAt !== null && <Countdown until={autoDenyAt} />}
    </div>
  )
}
