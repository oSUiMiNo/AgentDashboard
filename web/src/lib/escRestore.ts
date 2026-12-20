import type { SessionStatus } from '@/lib/protocol'

export const ESC_RECENT_MS = 3_000

export const READ_HOLD_MS = 10 * 60_000

export function turnRunning(kind: SessionStatus['kind']): boolean {
  return (
    kind === 'starting' ||
    kind === 'working' ||
    kind === 'waiting_permission' ||
    kind === 'waiting_subagents' ||
    kind === 'stalled'
  )
}

export interface EscRestoreInput {
  held: boolean
  read: boolean
  composerEmpty: boolean
  statusKind: SessionStatus['kind']
  sinceSentMs: number
}

export function shouldRestoreOnEsc(input: EscRestoreInput): boolean {
  if (!input.held || !input.composerEmpty) {
    return false
  }
  if (!input.read) {
    return true
  }
  return turnRunning(input.statusKind) || input.sinceSentMs <= ESC_RECENT_MS
}

export function appendQueuedToDraft(
  current: string,
  queued: readonly string[],
): string {
  const joined = queued.join('\n')
  if (joined === '') {
    return current
  }
  return current === '' ? joined : `${current}\n${joined}`
}
