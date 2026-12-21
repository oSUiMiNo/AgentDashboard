import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptJump } from '@/components/TranscriptTree/TranscriptTree'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, getNode, getRows } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { HistorySearch } from './HistorySearch'

const CARD = '11111111-2222-3333-4444-555555555557'

function node(id: string, parent: string | null, inner: Node, ts: number): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

const bash = (output: string): Node => ({
  kind: 'tool_call',
  name: 'Bash',
  input: { command: 'echo' },
  result: { stdout: output },
  status: 'ok',
  subagent: null,
})

function 会話(): TreeNode[] {
  return [
    node('u1', null, { kind: 'user_message', text: 'まず ひかり を探して' }, 1_000),
    node('a1', null, { kind: 'assistant_text', text: '探します' }, 2_000),
    node('t1', 'a1', bash('出力にも ひかり が出る'), 3_000),
    node('t2', 'a1', bash('関係ない出力'), 3_100),
    node('a2', null, { kind: 'assistant_text', text: '見つかりました。ひかり です' }, 4_000),
  ]
}

function Harness({ onJump }: { onJump: (jump: TranscriptJump) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [signal, setSignal] = useState(0)
  return (
    <div ref={ref} tabIndex={0} data-testid="wrapper">
      <HistorySearch
        cardId={CARD}
        wrapperRef={ref}
        enabled
        open={open}
        focusSignal={signal}
        onOpen={() => {
          setOpen(true)
          setSignal((前) => 前 + 1)
        }}
        onClose={() => setOpen(false)}
        onJump={onJump}
      />
    </div>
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
  await waitFor(() => expect(getNode(CARD, 'a2')).toBeDefined())
}

async function 開く(user: ReturnType<typeof userEvent.setup>) {
  screen.getByTestId('wrapper').focus()
  await user.keyboard('{Control>}f{/Control}')
  return await screen.findByTestId('history-search-input')
}

describe('履歴の検索（構造化ビュー強化 設計§4-7）', () => {
  it('履歴にフォーカスがあるときの Ctrl+F で開き、ブラウザの検索は奪う', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    const input = await 開く(user)
    expect(input).toHaveFocus()
  })

  it('履歴の外にフォーカスがあるときの Ctrl+F は奪わない', async () => {
    const user = userEvent.setup()
    render(
      <>
        <input data-testid="elsewhere" />
        <Harness onJump={() => {}} />
      </>,
    )
    await 入れる()
    screen.getByTestId('elsewhere').focus()
    await user.keyboard('{Control>}f{/Control}')
    expect(screen.queryByTestId('history-search-input')).toBeNull()
  })

  it('履歴を押すと、それを含む枠へフォーカスが移っても、続けての Ctrl+F は履歴の検索になる', async () => {
    const user = userEvent.setup()
    render(
      <div data-testid="pane" tabIndex={-1}>
        <Harness onJump={() => {}} />
      </div>,
    )
    await 入れる()
    const 枠 = screen.getByTestId('wrapper')
    await user.pointer({ keys: '[MouseLeft]', target: 枠 })
    screen.getByTestId('pane').focus()
    await user.keyboard('{Control>}f{/Control}')
    expect(await screen.findByTestId('history-search-input')).toBeInTheDocument()
  })

  it('語を打つと件数を出し、いちばん新しい当たりへ跳ぶ。Enter で新しいほうへ、Shift+Enter で古いほうへ回る', async () => {
    const user = userEvent.setup()
    const jumps: string[] = []
    render(<Harness onJump={(jump) => jumps.push(jump.nodeId)} />)
    await 入れる()
    const input = await 開く(user)
    await user.type(input, 'ひかり')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('3 / 3'))
    expect(jumps.at(-1)).toBe('a2')
    await user.keyboard('{Shift>}{Enter}{/Shift}')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('2 / 3'))
    expect(jumps.at(-1)).toBe('t1')
    await user.keyboard('{Enter}{Enter}')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('1 / 3'))
    expect(jumps.at(-1)).toBe('u1')
  })

  it('畳みの中の当たりに跳ぶときは、先に畳みを開く', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    expect(getRows(CARD).some((row) => row.id === 't1')).toBe(false)
    const input = await 開く(user)
    await user.type(input, '出力にも')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('1 / 1'))
    expect(getRows(CARD).some((row) => row.id === 't1')).toBe(true)
  })

  it('当たりが無いときは「見つかりません」を出し、前後のボタンを押せなくする', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    const input = await 開く(user)
    await user.type(input, 'ぜんぜん無い語')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('見つかりません'))
    expect(screen.getByTestId('history-search-count')).toHaveAttribute('data-state', 'none')
    expect(screen.getByTestId('history-search-next')).toBeDisabled()
  })

  it('空のあいだは件数を出さず、Esc で閉じる', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    await 開く(user)
    expect(screen.getByTestId('history-search-count')).toHaveAttribute('data-state', 'idle')
    expect(screen.getByTestId('history-search-count')).toHaveTextContent('')
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('history-search')).toBeNull()
  })
})

describe('キーの受け方（レビュー2回目 C7）', () => {
  it('Enter で次へ・Shift+Enter で前へ進むのは文字の入力欄だけ。「閉じる」で Enter を押すと閉じる', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    const input = await 開く(user)
    await user.type(input, 'ひかり')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('3 / 3'))
    screen.getByTestId('history-search-close').focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByTestId('history-search')).toBeNull()
  })

  it('「前へ」ボタンで Enter を押すと、逆の向きへ進まず前へ進む', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    const input = await 開く(user)
    await user.type(input, 'ひかり')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('3 / 3'))
    screen.getByTestId('history-search-prev').focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('2 / 3'))
  })

  it('入力欄の ↑ で前へ・↓ で次へ移れる。Esc は枠のどこからでも閉じる', async () => {
    const user = userEvent.setup()
    render(<Harness onJump={() => {}} />)
    await 入れる()
    const input = await 開く(user)
    await user.type(input, 'ひかり')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('3 / 3'))
    await user.keyboard('{ArrowUp}')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('2 / 3'))
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(screen.getByTestId('history-search-count')).toHaveTextContent('3 / 3'))
    screen.getByTestId('history-search-next').focus()
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('history-search')).toBeNull()
  })
})
