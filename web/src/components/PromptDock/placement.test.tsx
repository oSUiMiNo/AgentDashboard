import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { InputDock } from '@/components/InputDock/InputDock'
import type { PendingPrompt, SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'

const CARD = '11111111-2222-3333-4444-555555555555'

const prompt: PendingPrompt = {
  request_id: 'r1',
  kind: 'permission',
  tool_name: 'Bash',
  tool_input: { command: 'ls' },
  suggestions: [],
  requested_at: 1,
}

function meta(pending: PendingPrompt | null): SessionMeta {
  return {
    card_id: CARD,
    project: { host: 'local', cwd: '/w', name: 'w' },
    status: { kind: 'waiting_permission' },
    pending_prompt: pending,
  } as unknown as SessionMeta
}

afterEach(() => clearSessions())

describe('台は入力欄の真上に出る', () => {
  it.each([
    ['単独画面・構造化ビュー', false, false],
    ['単独画面・ターミナル表示', false, true],
    ['PJT 専用画面の横並び・構造化ビュー', true, false],
    ['PJT 専用画面の横並び・ターミナル表示', true, true],
  ])('%s', (_name, compact, terminalShown) => {
    act(() => applySessionSnapshot([meta(prompt)]))
    render(
      <InputDock
        cardId={CARD}
        host="local"
        status={{ kind: 'waiting_permission' }}
        compact={compact}
        terminalShown={terminalShown}
      />,
    )
    const dock = screen.getByTestId('input-dock')
    const card = screen.getByTestId('prompt-dock')
    expect(dock.contains(card)).toBe(true)
    expect(card.compareDocumentPosition(screen.getByTestId('composer-input'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING | 0,
    )
  })

  it('待つものが無ければ台は出ない', () => {
    act(() => applySessionSnapshot([meta(null)]))
    render(
      <InputDock
        cardId={CARD}
        host="local"
        status={{ kind: 'waiting_input' }}
        compact={false}
        terminalShown={false}
      />,
    )
    expect(screen.queryByTestId('prompt-dock')).not.toBeInTheDocument()
  })
})
