import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { EFFORT_SWITCH_TIMEOUT_MS, EffortPicker } from './EffortPicker'
import type { SessionMeta } from '@/lib/protocol'
import {
  applySessionSnapshot,
  clearSessions,
  patchSessionEffort,
  setCardError,
} from '@/stores/sessions'
import { useWsStore } from '@/stores/ws'

const CARD = '11111111-2222-3333-4444-555555555555'

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    card_id: CARD,
    project: '/home/example/dev/app',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: 'claude-opus-5',
    model_label: 'Opus 5',
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: 1,
    last_assistant_message: null,
    created_at: 1,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
    effort: null,
    ...overrides,
  }
}

beforeEach(() => {
  clearSessions()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearSessions()
})

async function 開く() {
  await userEvent.click(screen.getByTestId('effort-picker'))
}

describe('EffortPicker', () => {
  it('値があるときは、いまの段階を出して、5段階を説明つきで並べる', async () => {
    applySessionSnapshot([meta({ effort: 'high' })])
    render(<EffortPicker cardId={CARD} />)

    const picker = screen.getByTestId('effort-picker')
    expect(picker).toHaveTextContent('high')
    expect(picker.dataset.effort).toBe('high')
    expect(picker).not.toBeDisabled()
    expect(picker).toHaveAttribute('aria-label', 'エフォート')

    await 開く()
    const values = screen
      .getAllByTestId('effort-option')
      .map((option) => option.dataset.value)
    expect(values).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(screen.getByText('深く考える（難しい実装向け）')).toBeInTheDocument()
  })

  it('値が無いときは隠さず、無効の「—」で出す', () => {
    applySessionSnapshot([meta({ effort: null })])
    render(<EffortPicker cardId={CARD} />)

    const picker = screen.getByTestId('effort-picker')
    expect(picker).toHaveTextContent('—')
    expect(picker).toBeDisabled()
  })

  it('選ぶと setEffort を呼び、切替中の面で無効になる', async () => {
    const setEffort = vi.fn()
    useWsStore.setState({ setEffort })
    applySessionSnapshot([meta({ effort: 'high' })])
    render(<EffortPicker cardId={CARD} />)

    await 開く()
    await userEvent.click(screen.getByRole('option', { name: /^xhigh/ }))

    expect(setEffort).toHaveBeenCalledWith(CARD, 'xhigh')
    const picker = screen.getByTestId('effort-picker')
    expect(picker).toBeDisabled()
    expect(picker.dataset.requested).toBe('xhigh')
    expect(picker).toHaveTextContent('xhigh…')
    expect(picker.className).toContain('amber')
  })

  it('状態行が新しい値を告げたら、確定表示へ戻る', async () => {
    useWsStore.setState({ setEffort: vi.fn() })
    applySessionSnapshot([meta({ effort: 'high' })])
    render(<EffortPicker cardId={CARD} />)
    await 開く()
    await userEvent.click(screen.getByRole('option', { name: /^max/ }))
    expect(screen.getByTestId('effort-picker')).toBeDisabled()

    act(() => patchSessionEffort(CARD, 'max'))
    await screen.findByText('max')

    const picker = screen.getByTestId('effort-picker')
    expect(picker).not.toBeDisabled()
    expect(picker.dataset.requested).toBe('')
    expect(picker).toHaveTextContent('max')
    expect(picker.className).not.toContain('amber')
  })

  it('使えない段階で、落ちた先の値が届いても確定とみなす', async () => {
    useWsStore.setState({ setEffort: vi.fn() })
    applySessionSnapshot([meta({ effort: 'medium' })])
    render(<EffortPicker cardId={CARD} />)
    await 開く()
    await userEvent.click(screen.getByRole('option', { name: /^max/ }))

    act(() => patchSessionEffort(CARD, 'high'))

    await screen.findByText('high')
    expect(screen.getByTestId('effort-picker').dataset.requested).toBe('')
  })

  it('断りが届いたら、8秒を待たずに切替中をやめて今の値に戻る', async () => {
    useWsStore.setState({ setEffort: vi.fn() })
    applySessionSnapshot([meta({ effort: 'high' })])
    setCardError(CARD, '前の断り', 'effort')
    render(<EffortPicker cardId={CARD} />)
    await 開く()
    await userEvent.click(screen.getByRole('option', { name: /^max/ }))
    expect(screen.getByTestId('effort-picker')).toBeDisabled()

    act(() => setCardError(CARD, '別の断り', 'model'))
    expect(screen.getByTestId('effort-picker')).toBeDisabled()

    act(() => setCardError(CARD, 'エフォートの画面が開かなかった', 'effort'))
    const picker = screen.getByTestId('effort-picker')
    expect(picker).not.toBeDisabled()
    expect(picker).toHaveTextContent('high')
  })

  it('約8秒待っても値が変わらなければ、切替中をやめて今の値に戻る', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    useWsStore.setState({ setEffort: vi.fn() })
    applySessionSnapshot([meta({ effort: 'high' })])
    render(<EffortPicker cardId={CARD} />)

    await user.click(screen.getByTestId('effort-picker'))
    await user.click(screen.getByRole('option', { name: /^low/ }))
    expect(screen.getByTestId('effort-picker')).toBeDisabled()

    act(() => {
      vi.advanceTimersByTime(EFFORT_SWITCH_TIMEOUT_MS - 1000)
    })
    expect(screen.getByTestId('effort-picker')).toBeDisabled()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    const picker = screen.getByTestId('effort-picker')
    expect(picker).not.toBeDisabled()
    expect(picker).toHaveTextContent('high')
    expect(picker.dataset.requested).toBe('')
  })

  it('カードを知らないときは何も描かない', () => {
    const { container } = render(<EffortPicker cardId={CARD} />)
    expect(container).toBeEmptyDOMElement()
  })
})
