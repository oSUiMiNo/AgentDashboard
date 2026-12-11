import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ContextUsage, MessageOrigin } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useContextWindow } from './useContextWindow'

const CARD = '11111111-2222-3333-4444-555555555555'

function Probe({ usage }: { usage: ContextUsage | null }) {
  const 窓 = useContextWindow(CARD, usage)
  return <span data-testid="window">{窓 === null ? 'null' : 窓}</span>
}

function report(tokens: string, origin: MessageOrigin = { kind: 'injected' }) {
  appendNodes(CARD, [
    {
      id: 'ctx-report',
      parent: null,
      ts: 0,
      branch: 0,
      node: {
        kind: 'user_message',
        origin,
        text: ['## Context Usage', '', `**Tokens:** ${tokens}`].join('\n'),
      },
    },
  ])
}

const 使っている: ContextUsage = {
  used_percentage: 74,
  total_input_tokens: 330_100,
  context_window_size: 1_000_000,
}

beforeEach(() => {
  clearAllTranscripts()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearAllTranscripts()
  cleanup()
})

/**
 * ゲージの右に出す窓の配線。
 *
 * **純関数（`windowForGauge`）と、履歴から報告を拾うところを分けて見る。**
 * `SessionView` の中で履歴を積むと、仮想化の再描画が同期の rAF で再帰して落ちる。
 */
describe('ゲージに出す窓', () => {
  it('履歴に報告が無ければ、割合とトークン数から逆算する', () => {
    render(<Probe usage={使っている} />)
    expect(screen.getByTestId('window')).toHaveTextContent('446081')
  })

  it('履歴に報告があれば、その窓をそのまま使う', () => {
    report('330.1k / 447.7k (74%)')
    render(<Probe usage={使っている} />)
    expect(screen.getByTestId('window')).toHaveTextContent('447700')
  })

  it('報告が割合と釣り合わなければ、逆算へ倒す', () => {
    // 前の会話の報告（400k）を持ち込むと、74% ではなく 83% になってしまう
    report('330.1k / 400k (83%)')
    render(<Probe usage={使っている} />)
    expect(screen.getByTestId('window')).toHaveTextContent('446081')
  })

  it('人が貼った同じ文面は、報告として使わない', () => {
    // `/context` の報告は claude が isMeta（injected）で入れる。人が貼ると human になる
    report('330.1k / 447.7k (74%)', { kind: 'human' })
    render(<Probe usage={使っている} />)
    expect(screen.getByTestId('window')).toHaveTextContent('446081')
  })

  it('まだ分からないときは `null`', () => {
    render(<Probe usage={null} />)
    expect(screen.getByTestId('window')).toHaveTextContent('null')
  })
})
