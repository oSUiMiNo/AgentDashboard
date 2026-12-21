import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
import * as clock from '@/lib/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { SubagentSheet } from './SubagentSheet'

const CARD = '11111111-2222-3333-4444-555555555555'

function node(id: string, parent: string | null, inner: Node, ts = 1_000): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

const tool = (name: string, input: unknown = {}): Node => ({
  kind: 'tool_call',
  name,
  input,
  result: null,
  status: 'ok',
  subagent: null,
})

function 会話(): TreeNode[] {
  return [
    node('u1', null, { kind: 'user_message', text: '親の会話の発言' }, 1_000),
    node(
      't2',
      null,
      {
        kind: 'tool_call',
        name: 'Agent',
        input: { description: '調査' },
        result: null,
        status: 'pending',
        subagent: { agent_type: 'Explore', transcript_path: 'subagents/agent-a1.jsonl', spawn_depth: 1 },
      },
      2_000,
    ),
    node('agent:a1', 't2', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 2_500),
    node('a1-t1', 'agent:a1', tool('Grep', { pattern: '子の中の検索' }), 3_000),
    node('a1-a1', 'agent:a1', { kind: 'assistant_text', text: '子の中の返答' }, 4_000),
    node('t9', null, tool('Agent', { description: '終わった調べ物' }), 5_000),
    node('agent:a2', 't9', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 5_100),
  ]
}

function Harness({ initial = null }: { initial?: NodeId | null }) {
  const [selected, setSelected] = useState<NodeId | null>(initial)
  const [open, setOpen] = useState(true)
  return open ? (
    <SubagentSheet cardId={CARD} selected={selected} onSelect={setSelected} onClose={() => setOpen(false)} />
  ) : (
    <p data-testid="closed" />
  )
}

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
})

afterEach(() => {
  clearAllTranscripts()
  vi.restoreAllMocks()
})

async function 入れる() {
  appendNodes(CARD, 会話())
  await waitFor(() => expect(screen.queryAllByTestId('subagent-entry').length).toBeGreaterThan(0))
}

describe('サブエージェントのシート（構造化ビュー強化 設計§4-2）', () => {
  it('一覧に、走っているものと終わったものが、名前・種類・経過・ツール数つきで並ぶ', async () => {
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('subagent-entry')).toHaveLength(2))
    const [走っている, 終わった] = screen.getAllByTestId('subagent-entry')
    expect(走っている).toHaveAttribute('data-running', 'true')
    expect(within(走っている).getByTestId('subagent-state')).toHaveTextContent('実行中')
    expect(within(走っている).getByTestId('subagent-kind')).toHaveTextContent('Explore')
    expect(走っている).toHaveTextContent('調査')
    expect(within(走っている).getByTestId('subagent-tools')).toHaveTextContent('ツール 1 回')
    expect(within(走っている).getByTestId('subagent-elapsed')).toHaveTextContent(/経過/)
    expect(終わった).toHaveAttribute('data-running', 'false')
    expect(within(終わった).getByTestId('subagent-state')).toHaveTextContent('完了')
    expect(終わった).toHaveTextContent('終わった調べ物')
  })

  it('実行中の行だけ経過が伸び、完了した行にはチェックが残る', async () => {
    const now = vi.spyOn(clock, 'useNow').mockReturnValue(7_500)
    const { rerender } = render(<Harness />)
    await 入れる()
    const [running, done] = screen.getAllByTestId('subagent-entry')
    expect(running.querySelector('.operation-pulse')).toBeInTheDocument()
    expect(done.querySelector('.operation-done')).toBeInTheDocument()
    expect(within(running).getByTestId('subagent-elapsed')).toHaveTextContent('経過 5秒')
    expect(within(done).getByTestId('subagent-elapsed')).toHaveTextContent('経過 0秒')
    now.mockReturnValue(8_500)
    rerender(<Harness />)
    expect(within(running).getByTestId('subagent-elapsed')).toHaveTextContent('経過 6秒')
    expect(within(done).getByTestId('subagent-elapsed')).toHaveTextContent('経過 0秒')
  })

  it('1つ選ぶと、その中の作業だけが構造化ビューのまま出る（親の発言は出ない）', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await 入れる()
    await user.click(screen.getAllByTestId('subagent-entry')[0])
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('子の中の返答')).toBeInTheDocument())
    expect(within(中).queryByText('親の会話の発言')).toBeNull()
    expect(screen.queryByTestId('subagent-list')).toBeNull()
  })

  it('戻るボタンで一覧へ戻る', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await 入れる()
    await user.click(screen.getAllByTestId('subagent-entry')[0])
    await screen.findByTestId('subagent-content')
    await user.click(screen.getByTestId('subagent-back'))
    expect(await screen.findByTestId('subagent-list')).toBeInTheDocument()
  })

  it('中の作業は、同じ購読で増えていく', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await 入れる()
    await user.click(screen.getAllByTestId('subagent-entry')[0])
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('子の中の返答')).toBeInTheDocument())
    appendNodes(CARD, [node('a1-a2', 'agent:a1', { kind: 'assistant_text', text: 'あとから届いた返答' }, 6_000)])
    await waitFor(() => expect(within(中).getByText('あとから届いた返答')).toBeInTheDocument())
  })

  it('閉じる手は2つ：閉じるボタンと Esc（選んでいる間の Esc は一覧へ戻る）', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await 入れる()
    await user.click(screen.getByTestId('subagent-close'))
    expect(screen.getByTestId('closed')).toBeInTheDocument()
  })

  it('Esc は、選んでいれば一覧へ戻り、一覧なら閉じる', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await 入れる()
    await user.click(screen.getAllByTestId('subagent-entry')[0])
    await screen.findByTestId('subagent-content')
    await user.keyboard('{Escape}')
    expect(await screen.findByTestId('subagent-list')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.getByTestId('closed')).toBeInTheDocument()
  })

  it('サブエージェントが無ければ、無いと書く', () => {
    render(<Harness />)
    expect(screen.getByTestId('subagent-empty')).toBeInTheDocument()
  })

  it('失敗・取り消し・結果不明は、完了と別の言葉で出る', async () => {
    render(<Harness />)
    const 背景 = (id: string, status: string | null, at: number): TreeNode[] => [
      node(`t-${id}`, null, { kind: 'tool_call', name: 'Agent', input: { description: id }, result: { agentId: id, isAsync: true }, status: 'ok', subagent: null }, at),
      node(`agent:${id}`, `t-${id}`, { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, at + 1),
      ...(status === null
        ? []
        : [
            node(
              `n-${id}`,
              null,
              {
                kind: 'user_message',
                text: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>`,
                origin: { kind: 'task_notification' },
              } as Node,
              at + 10,
            ),
          ]),
    ]
    appendNodes(CARD, [...背景('f', 'failed', 100), ...背景('c', 'cancelled', 200), ...背景('x', 'killed', 300), ...背景('d', 'completed', 400)])
    await waitFor(() => expect(screen.getAllByTestId('subagent-entry')).toHaveLength(4))
    const words = screen.getAllByTestId('subagent-state').map((one) => one.textContent)
    expect(words).toEqual(['✕失敗', '✕取り消し', '?結果不明', '完了'])
  })
})

describe('一覧へ戻ったときの位置（レビュー2回目 C9）', () => {
  const 位置 = new WeakMap<Element, number>()
  const 保存 = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')

  beforeEach(() => {
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) {
        return 位置.get(this) ?? 0
      },
      set(this: Element, value: number) {
        位置.set(this, value)
      },
    })
  })

  afterEach(() => {
    if (保存) {
      Object.defineProperty(Element.prototype, 'scrollTop', 保存)
    }
  })

  it('詳細から戻ると、一覧のスクロール位置を戻し、選んでいた行へフォーカスを戻す', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('subagent-entry')).toHaveLength(2))
    screen.getByTestId('subagent-list').scrollTop = 91
    await user.click(screen.getAllByTestId('subagent-entry')[1]!)
    await screen.findByTestId('subagent-content')
    await user.click(screen.getByTestId('subagent-back'))
    const list = await screen.findByTestId('subagent-list')
    expect(list.scrollTop).toBe(91)
    expect(document.activeElement).toBe(screen.getAllByTestId('subagent-entry')[1])
  })
})
