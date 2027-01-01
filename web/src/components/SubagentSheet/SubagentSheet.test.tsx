import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
import * as clock from '@/lib/sessions'
import { revealNode } from '@/stores/historyReveal'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { sessionMeta } from '@/test/sessionMeta'
import { appendNodes, clearAllTranscripts, getNode, getRows, loadSubagentRoster, subagentViewId } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { SubagentPicker, SubagentViewer } from './SubagentSheet'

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
        input: { description: '調査', prompt: '1行目の指示\n2行目\n3行目\n4行目' },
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
  const [open, setOpen] = useState(false)
  const [back, setBack] = useState<NodeId[]>([])
  const [finding, setFinding] = useState(false)
  const [signal, setSignal] = useState(0)
  const show = (nodeId: NodeId, stack: NodeId[] = []) => {
    setFinding(false)
    setBack(stack)
    setSelected(nodeId)
  }
  return (
    <>
      <SubagentPicker
        cardId={CARD}
        open={open}
        onOpenChange={setOpen}
        current={selected}
        onPick={show}
        trigger={<button type="button" data-testid="subagent-toggle">一覧</button>}
      />
      {selected !== null && (
        <SubagentViewer
          cardId={CARD}
          selected={selected}
          onSelect={show}
          onBack={() => {
            const parent = back.at(-1)
            if (parent === undefined) {
              setSelected(null)
            } else {
              show(parent, back.slice(0, -1))
            }
          }}
          returnTo={back.at(-1) ?? null}
          onOpenChild={(nodeId) => show(nodeId, [...back, selected])}
          search={{
            open: finding,
            focusSignal: signal,
            onOpen: () => {
              setFinding(true)
              setSignal((n) => n + 1)
            },
            onClose: () => setFinding(false),
          }}
          active
        />
      )}
    </>
  )
}

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
})

afterEach(() => {
  clearAllTranscripts()
  clearSessions()
  vi.restoreAllMocks()
})

const user = () => userEvent.setup()
const 行 = () => screen.getAllByTestId('subagent-entry')

async function 一覧を開く(u: ReturnType<typeof userEvent.setup>) {
  await u.click(screen.getByTestId('subagent-toggle'))
  await screen.findByTestId('subagent-picker')
}

async function 中身を開く(u: ReturnType<typeof userEvent.setup>, name: string) {
  await 一覧を開く(u)
  await screen.findAllByTestId('subagent-entry')
  await u.click(行().find((one) => one.textContent?.includes(name))!)
  await screen.findByTestId('subagent-viewer')
}

describe('サブエージェントの一覧（閲覧の作り直し §4.1）', () => {
  it('実行中が先・新しい順で、名前・種類・経過・ツール数つきで並ぶ', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    const [走っている, 終わった] = 行()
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
    const u = user()
    const { rerender } = render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    const [running, done] = 行()
    expect(within(running).getByTestId('running-ring')).toBeInTheDocument()
    expect(done.querySelector('.operation-done')).toBeInTheDocument()
    expect(within(running).getByTestId('subagent-elapsed')).toHaveTextContent('経過 5秒')
    now.mockReturnValue(8_500)
    rerender(<Harness />)
    expect(within(running).getByTestId('subagent-elapsed')).toHaveTextContent('経過 6秒')
    expect(within(done).getByTestId('subagent-elapsed')).toHaveTextContent('経過 0秒')
  })

  it('持ち主の線が切れている間は、実行中の字を残して、輪と経過の伸びを止める', async () => {
    const now = vi.spyOn(clock, 'useNow').mockReturnValue(7_500)
    applySessionSnapshot([sessionMeta(CARD, { agent_connected: false })])
    const u = user()
    const { rerender } = render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    const [running] = 行()
    expect(within(running).getByTestId('subagent-state')).toHaveTextContent('実行中')
    expect(within(running).queryByTestId('running-ring')).toBeNull()
    const 経過 = within(running).getByTestId('subagent-elapsed').textContent
    now.mockReturnValue(60_000)
    rerender(<Harness />)
    expect(within(running).getByTestId('subagent-elapsed').textContent).toBe(経過)
  })

  it('開くと先頭に焦点が入り、↑↓ Home End で動き、Enter で中身が開く', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    await waitFor(() => expect(document.activeElement).toBe(行()[0]))
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(行()[1])
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(行()[1])
    await u.keyboard('{Home}')
    expect(document.activeElement).toBe(行()[0])
    await u.keyboard('{End}')
    expect(document.activeElement).toBe(行()[1])
    await u.keyboard('{Enter}')
    expect(await screen.findByTestId('subagent-viewer')).toBeInTheDocument()
    expect(screen.queryByTestId('subagent-picker')).toBeNull()
    expect(screen.getByTestId('subagent-viewer')).toHaveTextContent('終わった調べ物')
  })

  it('Esc で閉じて、入口へ焦点が戻る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('subagent-picker')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('subagent-toggle')))
  })

  it('8件を超えると絞り込みが出て、名前と種類で絞れる', async () => {
    const u = user()
    render(<Harness />)
    const 多い: TreeNode[] = []
    for (let i = 0; i < 9; i += 1) {
      多い.push(node(`t${i}`, null, tool('Agent', { description: `調べ物${i}` }), 100 * i))
      多い.push(node(`agent:x${i}`, `t${i}`, { kind: 'subagent', agent_type: i === 4 ? 'Plan' : 'Explore', spawn_depth: 1 }, 100 * i + 1))
    }
    appendNodes(CARD, 多い)
    await 一覧を開く(u)
    const 欄 = screen.getByTestId('viewer-filter')
    await waitFor(() => expect(document.activeElement).toBe(行()[0]))
    await u.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(欄)
    await u.type(欄, 'plan')
    expect(行()).toHaveLength(1)
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(行()[0])
    await u.clear(欄)
    await u.type(欄, '調べ物7')
    expect(行()).toHaveLength(1)
    await u.keyboard('{Enter}')
    expect(await screen.findByTestId('subagent-viewer')).toHaveTextContent('調べ物7')
  })

  it('動いているモデルとエフォートを、一覧の行と中身の見出しの両方に出す', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [
      node('t1', null, tool('Agent', { description: '調べ物' }), 100),
      node(
        'agent:m1',
        't1',
        {
          kind: 'subagent',
          agent_type: 'Explore',
          spawn_depth: 1,
          progress: {
            outcome: 'running',
            started_at: 100,
            last_at: 200,
            tool_count: 0,
            model: 'claude-haiku-5-5',
            effort: 'xhigh',
          },
        },
        110,
      ),
      node('m1-a1', 'agent:m1', { kind: 'assistant_text', text: '子の返答' }, 200),
    ])
    await 一覧を開く(u)
    expect(within(行()[0]!).getByTestId('subagent-model')).toHaveTextContent('Haiku 5.5 xhigh')
    await u.click(行()[0]!)
    await screen.findByTestId('subagent-viewer')
    expect(within(screen.getByTestId('viewer-head')).getByTestId('subagent-model')).toHaveTextContent('Haiku 5.5 xhigh')
  })

  it('行に焦点がある時に字を打つと、絞り込み欄へ移ってその字から入る', async () => {
    const u = user()
    render(<Harness />)
    const 多い: TreeNode[] = []
    for (let i = 0; i < 9; i += 1) {
      多い.push(node(`t${i}`, null, tool('Agent', { description: `調べ物${i}` }), 100 * i))
      多い.push(node(`agent:x${i}`, `t${i}`, { kind: 'subagent', agent_type: i === 4 ? 'Plan' : 'Explore', spawn_depth: 1 }, 100 * i + 1))
    }
    appendNodes(CARD, 多い)
    await 一覧を開く(u)
    await waitFor(() => expect(document.activeElement).toBe(行()[0]))
    await u.keyboard('plan')
    const 欄 = screen.getByTestId('viewer-filter')
    expect(document.activeElement).toBe(欄)
    expect(欄).toHaveValue('plan')
    expect(行()).toHaveLength(1)
    await u.keyboard('{ArrowDown}')
    await u.keyboard('s')
    expect(欄).toHaveValue('plans')
  })

  it('絞り込み欄が無い時に字を打っても、行の焦点は動かない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    await waitFor(() => expect(document.activeElement).toBe(行()[0]))
    await u.keyboard('a')
    expect(document.activeElement).toBe(行()[0])
  })

  it('行の名前は2行まで見せ、切れたら全文を吹き出しで見られる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    const [走っている] = 行()
    expect(within(走っている).getByText('調査')).toHaveAttribute('data-tip-cut', '調査')
    expect(within(走っている).getByText('調査').className).toContain('line-clamp-2')
  })

  it('8件以下なら絞り込みは出ない。0件なら無いと書く', async () => {
    const u = user()
    render(<Harness />)
    await 一覧を開く(u)
    expect(screen.getByTestId('subagent-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('viewer-filter')).toBeNull()
  })

  it('開いている間に増えたサブエージェントも並ぶ', async () => {
    const u = user()
    render(<Harness />)
    await 一覧を開く(u)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(行()).toHaveLength(2))
  })

  it('入れ子のサブエージェントは、親の名前を添えて並び、開いて見られる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [
      ...会話(),
      node('a1-t2', 'agent:a1', tool('Agent', { description: '孫の仕事', prompt: '孫への指示' }), 4_100),
      node('agent:b1', 'a1-t2', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 2 }, 4_200),
      node('b1-a', 'agent:b1', { kind: 'assistant_text', text: '孫の中の返答' }, 4_300),
    ])
    await 一覧を開く(u)
    const 孫 = 行().find((one) => one.textContent?.includes('孫の仕事'))!
    expect(within(孫).getByTestId('subagent-parent')).toHaveTextContent('調査')
    await u.click(孫)
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('孫の中の返答')).toBeInTheDocument())
  })

  it('親の中身から開いた入れ子は、戻る先が親になる。一覧から開いた時はメインの会話へ', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [
      ...会話(),
      node('a1-t2', 'agent:a1', { kind: 'tool_call', name: 'Agent', input: { description: '孫の仕事' }, result: null, status: 'ok', subagent: { agent_type: 'Explore', transcript_path: 'subagents/agent-b1.jsonl', spawn_depth: 2 } }, 4_100),
      node('agent:b1', 'a1-t2', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 2 }, 4_200),
      node('b1-a', 'agent:b1', { kind: 'assistant_text', text: '孫の中の返答' }, 4_300),
    ])
    await 中身を開く(u, '調査')
    const 戻る = () => screen.getByTestId('subagent-back')
    expect(戻る()).toHaveAccessibleName('メインの会話へ戻る')
    await waitFor(() => expect(getNode(subagentViewId(CARD, 'agent:a1'), 'agent:b1')).toBeDefined())
    act(() => void revealNode(subagentViewId(CARD, 'agent:a1'), 'agent:b1'))
    await u.click(await within(screen.getByTestId('subagent-content')).findByTestId('subagent-open'))
    await waitFor(() => expect(screen.getByTestId('viewer-head')).toHaveTextContent('孫の仕事'))
    expect(戻る()).toHaveAccessibleName('「調査」へ戻る')
    expect(戻る()).toHaveTextContent('「調査」へ')
    expect(screen.queryByTestId('subagent-parent')).toBeNull()
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.getByTestId('viewer-head')).toHaveTextContent('調査'))
    expect(戻る()).toHaveAccessibleName('メインの会話へ戻る')
    await u.click(screen.getByTestId('viewer-list'))
    await u.click(行().find((one) => one.textContent?.includes('孫の仕事'))!)
    expect(戻る()).toHaveAccessibleName('メインの会話へ戻る')
    expect(screen.getByTestId('subagent-parent')).toHaveTextContent('「調査」の中')
  })

  it('失敗・取り消し・結果不明は、完了と別の言葉で出る', async () => {
    const u = user()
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
    await 一覧を開く(u)
    const words = screen.getAllByTestId('subagent-state').map((one) => one.textContent)
    expect(words).toEqual(['完了', '✕停止', '✕取り消し', '✕失敗'])
  })
})

describe('サブエージェントの中身（閲覧の作り直し §4.2・§4.3）', () => {
  it('その中の作業だけが出て（親の発言は出ない）、見出しに名前・状態・種類・経過・ツール数・順番が出る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 中 = screen.getByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('子の中の返答')).toBeInTheDocument())
    expect(within(中).queryByText('親の会話の発言')).toBeNull()
    const 見出し = screen.getByTestId('viewer-head')
    expect(見出し).toHaveTextContent('調査')
    expect(within(見出し).getByTestId('subagent-state')).toHaveTextContent('実行中')
    expect(見出し).toHaveTextContent('Explore')
    expect(見出し).toHaveTextContent('経過')
    expect(見出し).toHaveTextContent('ツール 1 回')
    expect(within(見出し).getByTestId('viewer-position')).toHaveTextContent('1 / 2')
  })

  it('中身が開くと、送る面に焦点が入る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    await waitFor(() =>
      expect(document.activeElement).toBe(within(screen.getByTestId('subagent-content')).getByTestId('transcript-tree')),
    )
  })

  it('いちばん上に渡した指示が出て、押すと全部が出る', async () => {
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(2_000)
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 指示 = screen.getByTestId('subagent-prompt')
    expect(指示).toHaveTextContent('渡した指示')
    expect(指示).toHaveTextContent('4行目')
    const 開閉 = within(指示).getByRole('button')
    expect(開閉).toHaveAttribute('aria-expanded', 'false')
    await u.click(開閉)
    expect(開閉).toHaveAttribute('aria-expanded', 'true')
  })

  it('渡した指示は上の欄にだけ出し、中身の先頭では繰り返さない。後から足した指示は残す', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [
      ...会話(),
      node('a1-p', 'agent:a1', { kind: 'user_message', text: '1行目の指示\n2行目\n3行目\n4行目' }, 2_600),
      node('a1-u', 'agent:a1', { kind: 'user_message', text: '後から足した指示' }, 4_500),
    ])
    await 中身を開く(u, '調査')
    const 中身 = screen.getByTestId('subagent-content')
    await waitFor(() => expect(中身).toHaveTextContent('後から足した指示'))
    expect(中身).not.toHaveTextContent('1行目の指示')
    expect(screen.getByTestId('subagent-prompt')).toHaveTextContent('1行目の指示')
  })

  it('3行に収まる指示には、開くボタンを出さない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    expect(within(screen.getByTestId('subagent-prompt')).queryByRole('button')).toBeNull()
  })

  it('指示が無ければ、指示の欄を出さない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '終わった調べ物')
    expect(screen.queryByTestId('subagent-prompt')).toBeNull()
  })

  it('‹ › と Alt+↑↓ で、一覧の順に前後の1体へ移る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 前 = screen.getByTestId('viewer-prev')
    const 次 = screen.getByTestId('viewer-next')
    expect(前).toBeDisabled()
    await u.click(次)
    expect(screen.getByTestId('viewer-head')).toHaveTextContent('終わった調べ物')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('2 / 2')
    expect(screen.getByTestId('viewer-next')).toBeDisabled()
    await u.keyboard('{Alt>}{ArrowUp}{/Alt}')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('1 / 2')
    await u.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('2 / 2')
    await u.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('2 / 2')
  })

  it('見ている間に並びが変わっても、見ている相手は変わらない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '終わった調べ物')
    appendNodes(CARD, [
      node('t20', null, tool('Agent', { description: '後から来た' }), 9_000),
      node('agent:a9', 't20', { kind: 'subagent', agent_type: 'Plan', spawn_depth: 1 }, 9_100),
    ])
    await waitFor(() => expect(screen.getByTestId('viewer-position')).toHaveTextContent('3 / 3'))
    expect(screen.getByTestId('viewer-head')).toHaveTextContent('終わった調べ物')
  })

  it('← と Esc で戻る。中の書く欄の Esc は奪わない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 欄 = document.createElement('input')
    screen.getByTestId('subagent-viewer').appendChild(欄)
    欄.focus()
    await u.keyboard('{Escape}')
    expect(screen.getByTestId('subagent-viewer')).toBeInTheDocument()
    欄.remove()
    screen.getByTestId('subagent-back').focus()
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('subagent-viewer')).toBeNull())
    await 中身を開く(u, '調査')
    await u.click(screen.getByTestId('subagent-back'))
    expect(screen.queryByTestId('subagent-viewer')).toBeNull()
  })

  it('見出しの一覧ボタンから、見ている相手に焦点を置いて開き、選び直せる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '終わった調べ物')
    await u.click(screen.getByTestId('viewer-list'))
    await screen.findByTestId('subagent-picker')
    await waitFor(() => expect(document.activeElement).toBe(行()[1]))
    expect(行()[1]).toHaveAttribute('aria-current', 'true')
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('subagent-picker')).toBeNull())
    expect(screen.getByTestId('subagent-viewer')).toBeInTheDocument()
    await u.click(screen.getByTestId('viewer-list'))
    await u.click((await screen.findAllByTestId('subagent-entry'))[0])
    expect(screen.getByTestId('viewer-head')).toHaveTextContent('調査')
  })

  it('報告を渡す道具（SubagentHandback）で終わっても、報告が本文として見える', async () => {
    appendNodes(CARD, [
      node('t3', null, { ...tool('Agent', { description: '報告する調べ物', prompt: '調べて' }), status: 'ok' } as Node, 6_000),
      node('agent:a3', 't3', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }, 6_100),
      node(
        'a3-rule',
        'agent:a3',
        {
          kind: 'user_message',
          text: '<system-reminder>\nYour final report is delivered through SubagentHandback: when your work is complete',
          origin: { kind: 'injected' },
        } as Node,
        6_150,
      ),
      node('a3-blob', 'agent:a3', { kind: 'unknown', record_type: 'api-request-blob', raw: {} }, 6_160),
      node('a3-t1', 'agent:a3', tool('Read', { file_path: '/work/a.ts' }), 6_200),
      node('a3-end', 'agent:a3', tool('SubagentHandback', { message: '見つけた物は3件です' }), 6_300),
    ])
    render(<Harness initial="agent:a3" />)
    const 中身 = await screen.findByTestId('subagent-content')
    expect(await within(中身).findByText('見つけた物は3件です')).toBeVisible()
    expect(中身).not.toHaveTextContent('SubagentHandback')
    expect(中身).not.toHaveTextContent('未知のレコード')
    expect(中身).not.toHaveTextContent('吹き出し')
    expect(screen.getByTestId('subagent-tools')).toHaveTextContent('ツール 1 回')
  })

  it('「作業中」の印は、親ではなく見ているサブエージェントが走っている間だけ出る', async () => {
    appendNodes(CARD, 会話())
    render(<Harness initial="agent:a1" />)
    const 中身 = await screen.findByTestId('subagent-content')
    expect(await within(中身).findByTestId('transcript-working')).toBeInTheDocument()
    appendNodes(CARD, [
      node(
        't2',
        null,
        {
          kind: 'tool_call',
          name: 'Agent',
          input: { description: '調査', prompt: '1行目の指示' },
          result: null,
          status: 'ok',
          subagent: { agent_type: 'Explore', transcript_path: 'subagents/agent-a1.jsonl', spawn_depth: 1 },
        },
        2_000,
      ),
    ])
    await waitFor(() => expect(within(中身).queryByTestId('transcript-working')).toBeNull())
  })

  it('まだ何も書いていない相手は、動いている間と終わった後で別の言葉を出し、セッションの話をしない', async () => {
    appendNodes(CARD, [
      ...会話(),
      node(
        't10',
        null,
        {
          kind: 'tool_call',
          name: 'Agent',
          input: { description: '起きたばかり' },
          result: null,
          status: 'pending',
          subagent: { agent_type: 'Explore', transcript_path: 'subagents/agent-a3.jsonl', spawn_depth: 1 },
        },
        6_000,
      ),
      node('agent:a3', 't10', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 6_100),
    ])
    const { unmount } = render(<Harness initial="agent:a3" />)
    const 中身 = await screen.findByTestId('subagent-content')
    expect(中身).toHaveTextContent('まだ記録がありません。動き出すと、ここに出ます。')
    unmount()
    render(<Harness initial="agent:a2" />)
    const 済み = await screen.findByTestId('subagent-content')
    expect(済み).toHaveTextContent('このサブエージェントの記録はありません。')
    expect(済み).not.toHaveTextContent('セッションが動き出すと')
  })

  it('中身の中で Ctrl+F すると中身を探し、Esc は1回目で検索を閉じ、2回目で戻る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 中身 = screen.getByTestId('subagent-content')
    const 面 = within(中身).getByTestId('transcript-tree')
    await waitFor(() => expect(document.activeElement).toBe(面))
    await u.keyboard('{Control>}f{/Control}')
    const 欄 = await within(中身).findByTestId('history-search-input')
    await waitFor(() => expect(document.activeElement).toBe(欄))
    await u.type(欄, '子の中の返答')
    await waitFor(() => expect(within(中身).getByTestId('history-search-count')).toHaveTextContent('1 / 1'))
    await u.type(欄, '{Control>}a{/Control}親の会話の発言')
    await waitFor(() => expect(within(中身).getByTestId('history-search-count')).toHaveTextContent('見つかりません'))
    screen.getByTestId('viewer-list').focus()
    await u.keyboard('{Escape}')
    expect(within(中身).queryByTestId('history-search')).toBeNull()
    expect(screen.getByTestId('subagent-viewer')).toBeInTheDocument()
    expect(document.activeElement).toBe(面)
    await u.keyboard('{Escape}')
    expect(screen.queryByTestId('subagent-viewer')).toBeNull()
  })

  it('中の作業は、同じ購読で増えていく', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    const 中 = screen.getByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('子の中の返答')).toBeInTheDocument())
    appendNodes(CARD, [node('a1-a2', 'agent:a1', { kind: 'assistant_text', text: 'あとから届いた返答' }, 6_000)])
    await waitFor(() => expect(within(中).getByText('あとから届いた返答')).toBeInTheDocument())
  })

  it('見ている相手が会話から消えたら、そう言い、次へで別の1体へ移れる', async () => {
    const u = user()
    render(<Harness initial="agent:gone" />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getByTestId('viewer-position')).toHaveTextContent('– / 2'))
    expect(screen.getByTestId('subagent-gone')).toBeInTheDocument()
    await u.click(screen.getByTestId('viewer-next'))
    expect(screen.getByTestId('viewer-head')).toHaveTextContent('調査')
  })
})

describe('手元に行が足りない相手の中身は、サーバから取る', () => {
  const 指示 = '古い相手への指示'
  const sub = (tool_count: number, outcome: 'running' | 'completed' = 'completed'): Node => ({
    kind: 'subagent',
    agent_type: 'Explore',
    spawn_depth: 1,
    progress: { outcome, tool_count, started_at: 100, last_at: 900 },
  })
  const launcher = (input: object): Node => ({ ...(tool('Agent', input) as object) }) as Node
  const roster = [
    node('t-old', null, launcher({ description: '古い調査' }), 100),
    node('agent:old', 't-old', sub(1), 100),
  ]
  const detail = [
    node('t-old', null, launcher({ description: '古い調査', prompt: 指示 }), 100),
    node('agent:old', 't-old', sub(1), 100),
    node('o-p', 'agent:old', { kind: 'user_message', text: 指示 }, 110),
    node('o-a', 'agent:old', { kind: 'assistant_text', text: '古い返答' }, 200),
  ]

  let requests: string[] = []
  let detailReply: (signal?: AbortSignal | null) => Promise<Response>
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  beforeEach(() => {
    requests = []
    detailReply = async () => ok({ nodes: detail, truncated: false })
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      requests.push(String(url))
      return String(url).endsWith('/subagents') ? Promise.resolve(ok({ nodes: roster })) : detailReply(init?.signal)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const detailRequests = () => requests.filter((url) => !url.endsWith('/subagents'))

  async function 古い相手を開く(u: ReturnType<typeof userEvent.setup>) {
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: '親の発言' })])
    await act(async () => {
      await loadSubagentRoster(CARD)
    })
    await 中身を開く(u, '古い調査')
  }

  it('取る間は「読み込み中」、取れたら中身と渡した指示が出る。取りに行くのは1回', async () => {
    let release: (value: Response) => void = () => {}
    detailReply = () => new Promise((resolve) => (release = resolve))
    const u = user()
    render(<Harness />)
    await 古い相手を開く(u)
    expect(screen.getByTestId('subagent-loading')).toHaveTextContent('読み込み中')
    expect(screen.queryByTestId('subagent-content')).toBeNull()
    act(() => release(ok({ nodes: detail, truncated: false })))
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('古い返答')).toBeInTheDocument())
    expect(screen.getByTestId('subagent-prompt')).toHaveTextContent(指示)
    expect(within(中).queryByText(指示)).toBeNull()
    expect(screen.queryByTestId('subagent-loading')).toBeNull()
    expect(screen.queryByTestId('subagent-truncated')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(within(中).getByTestId('transcript-tree')))
    expect(detailRequests()).toEqual([`/api/sessions/${CARD}/subagents/agent%3Aold`])
  })

  it('取った後に届いた行は、続きに出る', async () => {
    const u = user()
    render(<Harness />)
    await 古い相手を開く(u)
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('古い返答')).toBeInTheDocument())
    appendNodes(CARD, [node('o-b', 'agent:old', { kind: 'assistant_text', text: '新しい返答' }, 950)])
    await waitFor(() => expect(within(中).getByText('新しい返答')).toBeInTheDocument())
    expect(within(中).getByText('古い返答')).toBeInTheDocument()
    expect(detailRequests()).toHaveLength(1)
  })

  it('省かれているときは、1行で言う', async () => {
    detailReply = async () => ok({ nodes: detail, truncated: true })
    const u = user()
    render(<Harness />)
    await 古い相手を開く(u)
    expect(await screen.findByTestId('subagent-truncated')).toHaveTextContent('一部の記録は省いています')
  })

  it('取れなければ理由を出し、「もう一度読み込む」で取り直せる', async () => {
    detailReply = async () => ok({}, 500)
    const u = user()
    render(<Harness />)
    await 古い相手を開く(u)
    const 失敗 = await screen.findByTestId('subagent-load-failed')
    expect(失敗).toHaveTextContent('500')
    detailReply = async () => ok({ nodes: detail, truncated: false })
    await u.click(within(失敗).getByRole('button', { name: 'もう一度読み込む' }))
    const 中 = await screen.findByTestId('subagent-content')
    await waitFor(() => expect(within(中).getByText('古い返答')).toBeInTheDocument())
    expect(detailRequests()).toHaveLength(2)
  })

  it('取っている途中で画面を離れたら、サーバへ取りやめを伝え、後から届いた答えも捨てる', async () => {
    let release: (value: Response) => void = () => {}
    let asked: AbortSignal | null | undefined
    detailReply = (signal) => {
      asked = signal
      return new Promise((resolve) => (release = resolve))
    }
    const u = user()
    render(<Harness />)
    await 古い相手を開く(u)
    expect(asked?.aborted).toBe(false)
    await u.click(screen.getByTestId('subagent-back'))
    expect(asked?.aborted).toBe(true)
    await act(async () => release(ok({ nodes: detail, truncated: false })))
    expect(screen.queryByTestId('subagent-viewer')).toBeNull()
    expect(getRows(subagentViewId(CARD, 'agent:old'))).toEqual([])
  })

  it('手元で足りる相手は、取りに行かない', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, '調査')
    expect(screen.getByTestId('subagent-content')).toBeInTheDocument()
    expect(requests).toEqual([])
  })
})

describe('開いたときに手元で足りていた中身', () => {
  it('見ている途中で数が合わなくなっても、読み込み中へ差し替えない', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      requests.push(String(url))
      return new Promise<Response>(() => {})
    })
    const sub = (tool_count: number): Node => ({
      kind: 'subagent',
      agent_type: 'Explore',
      spawn_depth: 1,
      progress: { outcome: 'running', tool_count, started_at: 100, last_at: 900 },
    })
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [
      node('t1', null, tool('Agent', { description: '調査' }), 100),
      node('agent:a1', 't1', sub(1), 100),
      node('a1-x', 'agent:a1', tool('Read'), 200),
    ])
    await 中身を開く(u, '調査')
    appendNodes(CARD, [node('agent:a1', 't1', sub(2), 100)])
    await waitFor(() => expect(screen.getByTestId('viewer-head')).toHaveTextContent('ツール 2 回'))
    expect(screen.getByTestId('subagent-content')).toBeInTheDocument()
    expect(screen.queryByTestId('subagent-loading')).toBeNull()
    expect(requests).toEqual([])
    vi.unstubAllGlobals()
  })
})
