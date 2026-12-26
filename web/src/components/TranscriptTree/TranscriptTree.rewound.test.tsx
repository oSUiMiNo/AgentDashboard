import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { TranscriptTree } from './TranscriptTree'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'

const CARD = '11111111-2222-3333-4444-555555555555'

beforeEach(() => clearAllTranscripts())
afterEach(() => clearAllTranscripts())

function node(id: string, inner: Node): TreeNode {
  return { id, parent: null, node: inner, ts: 0, branch: 0 }
}

describe('畳んだ行の見出し', () => {
  it('取り消しと巻き戻しの両方が入る行だと分かる', async () => {
    appendNodes(CARD, [
      node('h.0', { kind: 'user_message', text: '取り消した', origin: { kind: 'human' }, cancelled: true }),
      node('n.0', { kind: 'user_message', text: '次', origin: { kind: 'human' } }),
    ])
    render(<TranscriptTree cardId={CARD} />)
    expect((await screen.findByTestId('rewound-toggle')).textContent).toContain('取り消し・巻き戻し前のやりとり 1件')
  })
})
