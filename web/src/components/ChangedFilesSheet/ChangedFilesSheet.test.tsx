import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { ChangedFilesSheet } from './ChangedFilesSheet'

const CARD = '11111111-2222-3333-4444-555555555556'

function node(id: string, parent: string | null, inner: Node, ts: number): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

function edit(path: string, lines: string[], status: 'ok' | 'error' = 'ok'): Node {
  return {
    kind: 'tool_call',
    name: 'Edit',
    input: { file_path: path },
    result:
      status === 'ok'
        ? { filePath: path, structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines }] }
        : null,
    status,
    subagent: null,
  }
}

function 会話(): TreeNode[] {
  return [
    node('e1', null, edit('/w/src/a.ts', ['-古い行', '+新しい行']), 1_000),
    node('e2', null, edit('/w/src/a.ts', ['+二度目に足した行']), 2_000),
    node('e3', null, edit('/w/src/b.ts', ['+別のファイル']), 3_000),
    node('ng', null, edit('/w/src/c.ts', [], 'error'), 4_000),
    node(
      'w1',
      null,
      {
        kind: 'tool_call',
        name: 'Write',
        input: { file_path: '/w/src/new.txt', content: '一行目\n二行目\n' },
        result: { type: 'create', filePath: '/w/src/new.txt', content: '一行目\n二行目\n', structuredPatch: [], originalFile: null },
        status: 'ok',
        subagent: null,
      },
      5_000,
    ),
  ]
}

function Harness({ onShow = () => true }: { onShow?: (id: NodeId) => boolean }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [open, setOpen] = useState(true)
  return open ? (
    <ChangedFilesSheet
      cardId={CARD}
      selected={selected}
      onSelect={setSelected}
      onClose={() => setOpen(false)}
      onShowInHistory={onShow}
    />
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

describe('変更したファイルのシート（構造化ビュー強化 設計§4-7）', () => {
  it('何も変えていないときは、空の案内を出す', () => {
    render(<Harness />)
    expect(screen.getByTestId('changed-files-empty')).toBeInTheDocument()
  })

  it('ファイルごとに、回数・最後の時刻・追加と削除の合計を出し、新しく変えた順に並べる。失敗は含めず件数を言う', async () => {
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    const names = screen.getAllByTestId('changed-file-name').map((el) => el.textContent)
    expect(names).toEqual(['new.txt', 'b.ts', 'a.ts'])
    const a = screen.getAllByTestId('changed-file-entry')[2]!
    expect(within(a).getByTestId('changed-file-count')).toHaveTextContent('2 回')
    expect(within(a).getByTestId('changed-file-delta')).toHaveTextContent('+2')
    expect(within(a).getByTestId('changed-file-delta')).toHaveTextContent('−1')
    expect(screen.getByTestId('changed-files-failed')).toHaveTextContent('1 件')
  })

  it('1つ選ぶと、そのファイルの変更が古い順に差分つきで並び、戻るで一覧へ戻る', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    await user.click(screen.getAllByTestId('changed-file-entry')[2]!)
    const changes = await screen.findAllByTestId('file-change')
    expect(changes).toHaveLength(2)
    expect(within(changes[0]!).getByTestId('file-change-tool')).toHaveTextContent('編集')
    expect(changes[0]).toHaveTextContent('新しい行')
    expect(changes[1]).toHaveTextContent('二度目に足した行')
    await user.click(screen.getByTestId('changed-files-back'))
    expect(await screen.findByTestId('changed-files-list')).toBeInTheDocument()
  })

  it('Write の変更は新しい内容が追加として出る', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    await user.click(screen.getAllByTestId('changed-file-entry')[0]!)
    const change = await screen.findByTestId('file-change')
    expect(within(change).getByTestId('file-change-tool')).toHaveTextContent('書き込み')
    expect(change).toHaveTextContent('+2')
  })

  it('「履歴で見る」で、その変更のノードを渡す', async () => {
    const user = userEvent.setup()
    const shown: NodeId[] = []
    render(
      <Harness
        onShow={(id) => {
          shown.push(id)
          return true
        }}
      />,
    )
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    await user.click(screen.getAllByTestId('changed-file-entry')[2]!)
    await user.click((await screen.findAllByTestId('file-change-show'))[1]!)
    expect(shown).toEqual(['e2'])
  })

  it('「履歴で見る」で行を出せなかったら、シートは閉じず、理由を出す', async () => {
    const user = userEvent.setup()
    render(<Harness onShow={() => false} />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    await user.click(screen.getAllByTestId('changed-file-entry')[2]!)
    await user.click((await screen.findAllByTestId('file-change-show'))[0]!)
    expect(screen.getByTestId('changed-files-reveal-failed')).toBeInTheDocument()
    expect(screen.queryByTestId('closed')).toBeNull()
    await user.click(screen.getByTestId('changed-files-back'))
    await user.click(screen.getAllByTestId('changed-file-entry')[2]!)
    expect(screen.queryByTestId('changed-files-reveal-failed')).toBeNull()
  })

  it('Esc は、詳細なら一覧へ、一覧なら閉じる', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    await user.click(screen.getAllByTestId('changed-file-entry')[0]!)
    await screen.findByTestId('changed-files-detail')
    await user.keyboard('{Escape}')
    expect(await screen.findByTestId('changed-files-list')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(await screen.findByTestId('closed')).toBeInTheDocument()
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
    await waitFor(() => expect(screen.getAllByTestId('changed-file-entry')).toHaveLength(3))
    screen.getByTestId('changed-files-list').scrollTop = 137
    await user.click(screen.getAllByTestId('changed-file-entry')[1]!)
    await screen.findByTestId('changed-files-detail')
    await user.click(screen.getByTestId('changed-files-back'))
    const list = await screen.findByTestId('changed-files-list')
    expect(list.scrollTop).toBe(137)
    expect(document.activeElement).toBe(screen.getAllByTestId('changed-file-entry')[1])
  })

  it('一覧を初めて開いたときは、シート自身にフォーカスが入る', async () => {
    render(<Harness />)
    expect(document.activeElement).toBe(screen.getByTestId('changed-files-sheet'))
  })
})
