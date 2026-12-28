import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Composer } from './Composer'
import { resetComposerRestoredMarks } from '@/lib/composerBridge'
import { resetUnreadSends } from '@/lib/unreadSends'
import { dropDraft } from '@/lib/drafts'
import * as slashCandidates from '@/lib/slashCandidates'
import * as terminalBridge from '@/lib/terminalBridge'
import type { CardId } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, getRows } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

const CARD = '77777777-2222-3333-4444-555555555555' as CardId

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  useWsStore.setState({ sendInput: vi.fn(() => true) } as never)
  vi.spyOn(slashCandidates, 'harvestCandidates').mockResolvedValue({
    candidates: [],
    hidden: 0,
    unreadable: 0,
    truncated: false,
  })
  vi.spyOn(terminalBridge, 'sendTerminalKey').mockImplementation(() => true)
  dropDraft(CARD, null)
})

afterEach(() => {
  resetComposerRestoredMarks()
  resetUnreadSends()
  clearAllTranscripts()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Esc で取り消した発言', () => {
  it('入力欄へ戻すのと同時に、履歴では畳む', async () => {
    render(<Composer cardId={CARD} status={{ kind: 'working' }} host="local" />)
    const field = screen.getByTestId('composer-input')
    fireEvent.change(field, { target: { value: 'やめる' } })
    fireEvent.submit(screen.getByTestId('composer'))
    await waitFor(() => expect(useWsStore.getState().sendInput).toHaveBeenCalled())
    act(() => {
      appendNodes(CARD, [{ id: 'u1.0', parent: null, node: { kind: 'user_message', text: 'やめる' }, ts: 0, branch: 0 }])
    })
    expect(getRows(CARD).some((row) => row.kind === 'rewound')).toBe(false)

    fireEvent.keyDown(field, { key: 'Escape' })

    expect((field as HTMLTextAreaElement).value).toBe('やめる')
    expect(getRows(CARD).find((row) => row.kind === 'rewound')).toMatchObject({ count: 1 })
  })
})
