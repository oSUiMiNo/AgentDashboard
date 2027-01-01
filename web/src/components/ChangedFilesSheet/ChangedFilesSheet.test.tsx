import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Node, NodeId, SessionMeta, TreeNode } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { ChangedFilesPicker, ChangedFilesViewer } from './ChangedFilesSheet'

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
  const [open, setOpen] = useState(false)
  return (
    <>
      <ChangedFilesPicker
        cardId={CARD}
        open={open}
        onOpenChange={setOpen}
        current={selected}
        onPick={setSelected}
        trigger={<button type="button" data-testid="changed-files-toggle">一覧</button>}
      />
      {selected !== null && (
        <ChangedFilesViewer
          cardId={CARD}
          selected={selected}
          onSelect={setSelected}
          onBack={() => setSelected(null)}
          onShowInHistory={onShow}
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
const 行 = () => screen.getAllByTestId('changed-file-entry')

async function 一覧を開く(u: ReturnType<typeof userEvent.setup>) {
  await u.click(screen.getByTestId('changed-files-toggle'))
  await screen.findByTestId('changed-files-picker')
}

async function 中身を開く(u: ReturnType<typeof userEvent.setup>, name: string) {
  await 一覧を開く(u)
  await u.click(行().find((one) => one.textContent?.includes(name))!)
  await screen.findByTestId('changed-files-viewer')
}

describe('変更したファイルの一覧（閲覧の作り直し §4.1）', () => {
  it('何も変えていないときは、空の案内を出す', async () => {
    const u = user()
    render(<Harness />)
    await 一覧を開く(u)
    expect(screen.getByTestId('changed-files-empty')).toBeInTheDocument()
  })

  it('ファイルごとに、回数・最後の時刻・追加と削除の合計を出し、新しく変えた順に並べる。失敗は含めず件数を言う', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    expect(screen.getAllByTestId('changed-file-name').map((el) => el.textContent)).toEqual(['new.txt', 'b.ts', 'a.ts'])
    const a = 行()[2]!
    expect(within(a).getByTestId('changed-file-count')).toHaveTextContent('2 回')
    expect(within(a).getByTestId('changed-file-delta')).toHaveTextContent('+2')
    expect(within(a).getByTestId('changed-file-delta')).toHaveTextContent('−1')
    expect(screen.getByTestId('changed-files-failed')).toHaveTextContent('1 件')
  })

  it('実行中の編集の行の輪は、停滞の間も付き、入力待ちでは付かない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'stalled' }, agent_connected: true } as SessionMeta])
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [node('p1', null, { ...edit('/w/src/a.ts', []), status: 'pending', result: null } as Node, 1_000)])
    await 一覧を開く(u)
    const 行 = await screen.findByTestId('changed-files-pending')
    expect(within(行).getAllByTestId('running-ring')).toHaveLength(1)
    act(() => applySessionSnapshot([{ card_id: CARD, status: { kind: 'waiting_input' }, agent_connected: true } as SessionMeta]))
    await waitFor(() => expect(within(行).queryByTestId('running-ring')).toBeNull())
  })

  it('線が切れている間は、実行中の編集の行に輪を付けない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'working' }, agent_connected: false } as SessionMeta])
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [node('p1', null, { ...edit('/w/src/a.ts', []), status: 'pending', result: null } as Node, 1_000)])
    await 一覧を開く(u)
    const 行 = await screen.findByTestId('changed-files-pending')
    expect(within(行).queryByTestId('running-ring')).toBeNull()
  })

  it('止まったセッションの終わらなかった編集は、実行中と言わない', async () => {
    applySessionSnapshot([{ card_id: CARD, status: { kind: 'ended', ok: true }, agent_connected: false } as SessionMeta])
    const u = user()
    render(<Harness />)
    appendNodes(CARD, [node('p1', null, { ...edit('/w/src/a.ts', []), status: 'pending', result: null } as Node, 1_000)])
    await 一覧を開く(u)
    expect(await screen.findByTestId('changed-files-pending')).toHaveTextContent('途中で止まった編集 1 件は、含めていません')
  })

  it('行の名前は2行まで見せ、全文の道を title で見られる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    const [先頭] = 行()
    expect(先頭).toHaveAttribute('data-tip', '/w/src/new.txt')
    expect(within(先頭).getByTestId('changed-file-name').className).toContain('line-clamp-2')
  })

  it('開くと先頭に焦点が入り、矢印と Enter で選べる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 一覧を開く(u)
    await waitFor(() => expect(document.activeElement).toBe(行()[0]))
    await u.keyboard('{ArrowDown}{Enter}')
    expect(await screen.findByTestId('changed-files-viewer')).toHaveTextContent('b.ts')
  })

  it('8件を超えると、道とファイル名で絞れる', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(
      CARD,
      Array.from({ length: 9 }, (_, i) => node(`f${i}`, null, edit(`/w/dir${i}/f${i}.ts`, ['+x']), 1_000 + i)),
    )
    await 一覧を開く(u)
    await u.type(screen.getByTestId('viewer-filter'), 'dir3/')
    expect(行()).toHaveLength(1)
  })
})

describe('変更したファイルの中身（閲覧の作り直し §4.2）', () => {
  it('そのファイルの変更が古い順に差分つきで並び、見出しに道・増減・回数・順番が出る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, 'a.ts')
    const changes = screen.getAllByTestId('file-change')
    expect(changes).toHaveLength(2)
    expect(within(changes[0]!).getByTestId('file-change-tool')).toHaveTextContent('編集')
    expect(changes[0]).toHaveTextContent('新しい行')
    expect(changes[1]).toHaveTextContent('二度目に足した行')
    const 見出し = screen.getByTestId('viewer-head')
    expect(見出し).toHaveTextContent('/w/src')
    expect(見出し).toHaveTextContent('+2')
    expect(見出し).toHaveTextContent('2 回')
    expect(screen.getByTestId('viewer-position')).toHaveTextContent('3 / 3')
    await u.click(screen.getByTestId('changed-files-back'))
    expect(screen.queryByTestId('changed-files-viewer')).toBeNull()
  })

  it('中身が開くと、送る面に焦点が入る。Alt+↑↓ で前後のファイルへ。Esc で戻る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, 'new.txt')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('changed-files-detail')))
    await u.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(screen.getByTestId('viewer-head')).toHaveTextContent('b.ts')
    expect(document.activeElement).toBe(screen.getByTestId('changed-files-detail'))
    await u.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('changed-files-viewer')).toBeNull())
  })

  it('Write の変更は新しい内容が追加として出る', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, 'new.txt')
    const change = screen.getByTestId('file-change')
    expect(within(change).getByTestId('file-change-tool')).toHaveTextContent('書き込み')
    expect(change).toHaveTextContent('+2')
  })

  it('「履歴で見る」で、その変更のノードを渡し、中身を閉じる', async () => {
    const u = user()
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
    await 中身を開く(u, 'a.ts')
    await u.click(screen.getAllByTestId('file-change-show')[1]!)
    expect(shown).toEqual(['e2'])
    expect(screen.queryByTestId('changed-files-viewer')).toBeNull()
  })

  it('「履歴で見る」で行を出せなかったら、閉じず、理由を出す。別のファイルへ移れば消える', async () => {
    const u = user()
    render(<Harness onShow={() => false} />)
    appendNodes(CARD, 会話())
    await 中身を開く(u, 'a.ts')
    await u.click(screen.getAllByTestId('file-change-show')[0]!)
    expect(screen.getByTestId('changed-files-reveal-failed')).toBeInTheDocument()
    expect(screen.getByTestId('changed-files-viewer')).toBeInTheDocument()
    await u.click(screen.getByTestId('viewer-prev'))
    expect(screen.queryByTestId('changed-files-reveal-failed')).toBeNull()
  })

  it('20件を超える変更は、あと N 件で足して出す', async () => {
    const u = user()
    render(<Harness />)
    appendNodes(
      CARD,
      Array.from({ length: 23 }, (_, i) => node(`m${i}`, null, edit('/w/many.ts', [`+${i}`]), 1_000 + i)),
    )
    await 中身を開く(u, 'many.ts')
    expect(screen.getAllByTestId('file-change')).toHaveLength(20)
    await u.click(screen.getByTestId('changed-files-more'))
    expect(screen.getAllByTestId('file-change')).toHaveLength(23)
  })
})
