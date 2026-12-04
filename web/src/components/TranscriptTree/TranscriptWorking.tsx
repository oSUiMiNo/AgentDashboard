import type { CSSProperties } from 'react'

import { statusAccentColor, statusLabel, statusMotion, type SessionStatus } from '@/lib/protocol'
import { useSettingsStore } from '@/stores/settings'

export const WORKING_FOOTER_PX = 36

export function showsWorking(status: SessionStatus | undefined): status is SessionStatus {
  if (status === undefined) {
    return false
  }
  const motion = statusMotion(status)
  return motion === 'spin-fast' || motion === 'spin-slow'
}

export function TranscriptWorking({ status }: { status: SessionStatus }) {
  const quiet = useSettingsStore((s) => s.settings.motion_quiet)
  return (
    <div
      data-testid="transcript-working"
      data-quiet={quiet === 'lively' ? undefined : quiet}
      data-slow={statusMotion(status) === 'spin-slow' ? 'true' : undefined}
      role="status"
      className="transcript-working"
      style={{ height: WORKING_FOOTER_PX, '--working-ink': statusAccentColor(status) } as CSSProperties}
    >
      <span className="transcript-working-run" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span className="transcript-working-label">{statusLabel(status)}</span>
    </div>
  )
}
