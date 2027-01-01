import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Node, SessionMeta, TreeNode } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { TodoPanel } from './TodoPanel'

const CARD = '11111111-2222-3333-4444-555555555555'

function call(
  id: string,
  parent: string | null,
  name: string,
  input: unknown,
  result: unknown = null,
  status: 'ok' | 'pending' | 'error' = 'ok',
): TreeNode {
  const inner: Node = { kind: 'tool_call', name, input, result, status, subagent: null }
  return { id, parent, node: inner, ts: 1, branch: 0 }
}

const 作る = (id: string, subject: string, activeForm: string) =>
  call(id, null, 'TaskCreate', { subject, description: subject, activeForm })

beforeEach(() => {
  clearAllTranscripts()
})

afterEach(() => {
  clearAllTranscripts()
  clearSessions()
})

describe('固定の「やること」（構造化ビュー強化 設計§4-3）', () => {
  it('やることが無ければ何も出ない', () => {
    render(<TodoPanel cardId={CARD} />)
    expect(screen.queryByTestId('todo-panel')).toBeNull()
  })

  it('畳んだ状態では、いまの作業と完了の数だけを出す', async () => {
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [
      作る('c1', '調べる', '調べています'),
      作る('c2', '書く', '書いています'),
      作る('c3', '確かめる', '確かめています'),
      call('s1', null, 'TaskUpdate', { taskId: '1', status: 'completed' }),
      call('s2', null, 'TaskUpdate', { taskId: '2', status: 'in_progress' }),
    ])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('書いています'))
    expect(screen.getByTestId('todo-count')).toHaveTextContent('1/3 完了')
    expect(screen.queryByTestId('todo-list')).toBeNull()
  })

  it('作業中の項目の輪は、停滞の間も付き、入力待ちでは付かない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'stalled' }, agent_connected: true } as SessionMeta])
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [作る('c1', '調べる', '調べています'), call('s1', null, 'TaskUpdate', { taskId: '1', status: 'in_progress' })])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('調べています'))
    expect(screen.getAllByTestId('running-ring')).toHaveLength(1)
    act(() => applySessionSnapshot([{ card_id: CARD, status: { kind: 'waiting_input' }, agent_connected: true } as SessionMeta]))
    await waitFor(() => expect(screen.queryByTestId('running-ring')).toBeNull())
  })

  it('線が切れている間は、作業中の項目に輪を付けない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'working' }, agent_connected: false } as SessionMeta])
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [作る('c1', '調べる', '調べています'), call('s1', null, 'TaskUpdate', { taskId: '1', status: 'in_progress' })])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('調べています'))
    expect(screen.queryByTestId('running-ring')).toBeNull()
  })

  it('止まったセッションの作業中だった項目は、途中と言う', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'ended', ok: true }, agent_connected: false } as SessionMeta])
    const user = userEvent.setup()
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [作る('c1', '調べる', '調べています'), call('s1', null, 'TaskUpdate', { taskId: '1', status: 'in_progress' })])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('途中：調べる'))
    await user.click(screen.getByTestId('todo-toggle'))
    expect(screen.getByRole('img', { name: '途中' })).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: '作業中' })).toBeNull()
  })

  it('止まったセッションの結果の届いていない変更は、反映しているとも更新中とも言わない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'ended', ok: true }, agent_connected: false } as SessionMeta])
    const user = userEvent.setup()
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [call('c1', null, 'TaskCreate', { subject: '調べる', activeForm: '調べています' }, null, 'pending')])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('更新の途中で止まりました'))
    await user.click(screen.getByTestId('todo-toggle'))
    expect(screen.getByTestId('todo-updating')).toHaveTextContent('更新の途中')
  })

  it('完了数が変わると同じ札の進み具合が伸び、全部終わったときだけ札にもチェックが入る', async () => {
    const user = userEvent.setup()
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [作る('c1', '調べる', '調べています'), 作る('c2', '書く', '書いています')])
    const toggle = await screen.findByTestId('todo-toggle')
    const progress = toggle.querySelector<HTMLElement>('.todo-progress')!
    expect(progress.style.scale).toBe('0 1')
    await user.click(toggle)
    appendNodes(CARD, [call('s1', null, 'TaskUpdate', { taskId: '1', status: 'completed' })])
    await waitFor(() => expect(progress.style.scale).toBe('0.5 1'))
    expect(screen.getByTestId('todo-list').querySelectorAll('.operation-done')).toHaveLength(1)
    expect(toggle.querySelector('.operation-done')).toBeNull()
    appendNodes(CARD, [call('s2', null, 'TaskUpdate', { taskId: '2', status: 'completed' })])
    await waitFor(() => expect(progress.style.scale).toBe('1 1'))
    expect(screen.getByTestId('todo-list').querySelectorAll('.operation-done')).toHaveLength(2)
    expect(toggle.querySelector('.operation-done')).toBeInTheDocument()
    expect(toggle).toHaveTextContent('すべて完了しました')
  })

  it('押すと全部（未着手・作業中・完了）が出て、もう一度押すと閉じる', async () => {
    const user = userEvent.setup()
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [
      作る('c1', '調べる', '調べています'),
      作る('c2', '書く', '書いています'),
      作る('c3', '確かめる', '確かめています'),
      call('s1', null, 'TaskUpdate', { taskId: '1', status: 'completed' }),
      call('s2', null, 'TaskUpdate', { taskId: '2', status: 'in_progress' }),
    ])
    await waitFor(() => expect(screen.getByTestId('todo-toggle')).toBeInTheDocument())
    await user.click(screen.getByTestId('todo-toggle'))
    const 一覧 = screen.getByTestId('todo-list')
    const 行 = within(一覧).getAllByTestId('todo-item')
    expect(行.map((one) => one.dataset.status)).toEqual(['completed', 'in_progress', 'pending'])
    expect(行.map((one) => one.textContent)).toEqual(['調べる', '書く', '確かめる'])
    await user.click(screen.getByTestId('todo-toggle'))
    expect(screen.queryByTestId('todo-list')).toBeNull()
  })

  it('外を押すか Esc で閉じる', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <button type="button" data-testid="outside">外</button>
        <TodoPanel cardId={CARD} />
      </div>,
    )
    appendNodes(CARD, [作る('c1', '調べる', '調べています')])
    await waitFor(() => expect(screen.getByTestId('todo-toggle')).toBeInTheDocument())
    await user.click(screen.getByTestId('todo-toggle'))
    await user.click(screen.getByTestId('outside'))
    expect(screen.queryByTestId('todo-list')).toBeNull()
    await user.click(screen.getByTestId('todo-toggle'))
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('todo-list')).toBeNull()
  })

  it('TodoWrite でも同じように出る', async () => {
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [
      call('w1', null, 'TodoWrite', {
        todos: [
          { content: '直す', activeForm: '直しています', status: 'in_progress' },
          { content: '流す', activeForm: '流しています', status: 'pending' },
        ],
      }),
    ])
    await waitFor(() => expect(screen.getByTestId('todo-current')).toHaveTextContent('直しています'))
    expect(screen.getByTestId('todo-count')).toHaveTextContent('0/2 完了')
  })

  it('サブエージェントの中の TodoWrite は混ぜない', async () => {
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [
      call('t2', null, 'Agent', { description: '子' }),
      { id: 'agent:a1', parent: 't2', node: { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, ts: 2, branch: 0 },
      call('inner', 'agent:a1', 'TodoWrite', {
        todos: [{ content: '子のやること', activeForm: '子がやっています', status: 'in_progress' }],
      }),
    ])
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(screen.queryByTestId('todo-panel')).toBeNull()
  })

  it('失敗した完了の更新では完了にならず、結果待ちの更新は「更新中」と出る', async () => {
    const user = userEvent.setup()
    render(<TodoPanel cardId={CARD} />)
    appendNodes(CARD, [
      作る('c1', '調べる', '調べています'),
      call('s1', null, 'TaskUpdate', { taskId: '1', status: 'completed' }, 'エラー', 'error'),
    ])
    await waitFor(() => expect(screen.getByTestId('todo-count')).toHaveTextContent('0/1 完了'))
    expect(screen.getByTestId('todo-toggle')).not.toHaveTextContent('すべて完了しました')
    expect(screen.getByTestId('todo-toggle').querySelector('.operation-done')).toBeNull()
    appendNodes(CARD, [call('s2', null, 'TaskUpdate', { taskId: '1', status: 'completed' }, null, 'pending')])
    await waitFor(() => expect(screen.getByTestId('todo-toggle')).toHaveTextContent('更新を反映しています'))
    expect(screen.getByTestId('todo-toggle').querySelector('.operation-done')).toBeNull()
    await user.click(screen.getByTestId('todo-toggle'))
    expect(screen.getByTestId('todo-updating')).toHaveTextContent('更新中')
  })
})
