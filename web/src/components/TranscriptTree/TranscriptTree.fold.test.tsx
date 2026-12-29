import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Node, TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts, setFoldPhaseForTests } from '@/stores/transcript'
import { TranscriptTree } from './TranscriptTree'

/**
 * 畳みの一行と、開かずに見せる差分の見た目（設計§3・§7・§10）。
 *
 * jsdom は色も幅も当てないので、**構造と属性**（数字・符号・行番号・開閉・
 * 全文との二重が無いこと）を守る。色と幅は検収と E2E が見る。
 */

const CARD = '11111111-2222-3333-4444-555555555555'

beforeEach(() => {
  clearAllTranscripts()
})

afterEach(() => {
  clearAllTranscripts()
})

function node(id: string, parent: string | null, inner: Node): TreeNode {
  return { id, parent, node: inner, ts: 0, branch: 0 }
}

function readNode(id = 'r1', parent: string | null = 'a1'): TreeNode {
  return node(id, parent, {
    kind: 'tool_call',
    name: 'Read',
    input: { file_path: 'src/a.ts' },
    result: { type: 'file' },
    status: 'ok',
    subagent: null,
  })
}

function editNode(
  id: string,
  {
    added = 2,
    removed = 1,
  }: { added?: number; removed?: number } = {},
  parent: string | null = 'a1',
): TreeNode {
  return node(id, parent, {
    kind: 'tool_call',
    name: 'Edit',
    input: { file_path: 'src/a.ts' },
    result: {
      filePath: 'src/a.ts',
      originalFile: 'もと',
      structuredPatch: [
        {
          oldStart: 10,
          oldLines: removed,
          newStart: 20,
          newLines: added,
          lines: [
            ...Array.from({ length: removed }, (_, index) => `-消した ${index}`),
            ...Array.from({ length: added }, (_, index) => `+足した ${index}`),
          ],
        },
      ],
    },
    status: 'ok',
    subagent: null,
  })
}

function failedNode(id = 'f1', parent: string | null = 'a1'): TreeNode {
  return node(id, parent, {
    kind: 'tool_call',
    name: 'Read',
    input: { file_path: 'src/b.ts' },
    result: null,
    status: 'error',
    subagent: null,
  })
}

function said(id = 'a1'): TreeNode {
  return node(id, null, { kind: 'assistant_text', text: '作業します' })
}

function answered(id = 'z1'): TreeNode {
  return node(id, null, { kind: 'assistant_text', text: '終わりました' })
}

async function waitForRows(count: number) {
  await waitFor(() => {
    expect(screen.getByTestId('transcript-status').dataset.rowCount).toBe(String(count))
  })
}

function rowsOf(kind: string) {
  return screen.queryAllByTestId('transcript-row').filter((row) => row.dataset.kind === kind)
}

describe('畳みの一行', () => {
  it('種類・件数・増減を出し、押すと開いて、もう一度押すと閉じる', async () => {
    appendNodes(CARD, [said(), readNode(), editNode('e1', { added: 3, removed: 1 }), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(2)

    const fold = rowsOf('fold')[0]!
    expect(fold.dataset.expanded).toBe('false')
    expect(fold.textContent).toContain('読み取り 1')
    expect(fold.textContent).toContain('編集 1')
    expect(fold.textContent).toContain('+3')
    expect(within(fold).getByTestId('fold-diff').textContent).toContain('−1')
    // 数字は演出の受け口として属性を持つ（設計§10）
    expect(fold.querySelector('[data-fold-count="read"]')?.textContent).toBe('読み取り 1')
    expect(fold.querySelector('[data-fold-count="edited"]')?.textContent).toBe('編集 1')
    expect(fold.querySelector('[data-fold-target]')?.getAttribute('data-fold-target')).toBe(
      fold.dataset.foldId,
    )
    expect(within(fold).getByRole('button')).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(within(fold).getByRole('button'))
    await waitForRows(5)
    const opened = rowsOf('fold')[0]!
    expect(opened.dataset.expanded).toBe('true')
    expect(within(opened).getByRole('button')).toHaveAttribute('aria-expanded', 'true')
    // 開いた中に、まとめ行と差分のプレビューが出る
    expect(rowsOf('activity')).toHaveLength(1)
    expect(rowsOf('diff-preview')).toHaveLength(1)

    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    await waitForRows(2)
    expect(rowsOf('fold')[0]!.dataset.expanded).toBe('false')
  })

  it('畳みを開くと、失敗した活動の行に失敗数を出す', async () => {
    appendNodes(CARD, [said(), failedNode(), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(2)

    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    await waitForRows(4)

    const activity = rowsOf('activity')[0]!
    expect(within(activity).getByTestId('activity-failed').textContent).toBe('失敗 1')
  })

  it('失敗が無い活動の行には失敗数を出さない', async () => {
    appendNodes(CARD, [said(), readNode(), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(2)

    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    await waitForRows(4)

    expect(within(rowsOf('activity')[0]!).queryByTestId('activity-failed')).toBeNull()
  })

  it('要約が省略される幅でも、失敗の数は省略されない札で出す', async () => {
    appendNodes(CARD, [said(), failedNode('f1'), editNode('e1', { added: 3, removed: 1 }), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(2)

    const fold = rowsOf('fold')[0]!
    const target = fold.querySelector<HTMLElement>('[data-fold-target]')!
    const summary = target.querySelector<HTMLElement>('.fold-summary-full')!
    const compact = target.querySelector<HTMLElement>('.fold-summary-compact')!
    const failedSlot = target.querySelector<HTMLElement>('[data-fold-slot="failed"]')!
    const diff = within(fold).getByTestId('fold-diff')

    // 失敗は省略される要約の外にあり、幅が足りなくても縮まない
    expect(failedSlot).not.toBeNull()
    expect(summary.contains(failedSlot)).toBe(false)
    expect(failedSlot.className).toContain('shrink-0')
    expect(failedSlot.querySelector('[data-fold-count="failed"]')?.textContent).toBe('失敗 1')
    expect(summary.textContent).not.toContain('失敗')
    // 狭い区画の短い形の後ろ・差分の札の前
    const order = [...target.children]
    expect(order.indexOf(failedSlot)).toBeGreaterThan(order.indexOf(compact))
    expect(order.indexOf(failedSlot)).toBeLessThan(order.indexOf(diff))
    // 読み上げは今までどおり失敗を含む全文を持つ
    expect(within(fold).getByRole('button').getAttribute('aria-label')).toContain('失敗 1')
  })
})

describe('開かずに見せる差分', () => {
  it('行番号・符号・増減を出し、全文を開くとプレビューと二重にならない', async () => {
    // 見せている途中の編集だけを外に出す（演出の段階を試験から注入）
    setFoldPhaseForTests(CARD, (id) => (id === 'e1' ? 'showing' : 'filed'))
    appendNodes(CARD, [said(), readNode(), editNode('e1', { added: 3, removed: 1 }), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(4)

    const preview = rowsOf('diff-preview')[0]!
    expect(preview.dataset.ownerId).toBe('e1')
    expect(preview.dataset.expanded).toBe('false')
    expect(within(preview).getByTestId('diff-preview-count').textContent).toContain('+3')
    // 見出しは末尾の名前。パス全体は `data-tip` に持つ（設計§7）
    expect(within(preview).getByTestId('diff-preview-file').textContent).toBe('a.ts')
    expect(within(preview).getByTestId('diff-preview-file').getAttribute('data-tip')).toBe(
      'src/a.ts',
    )

    // 削除は赤の面と旧番号、追加は緑の面と新番号（クラスと数字で確かめる）
    const deletes = preview.querySelectorAll('[data-line-kind="delete"]')
    const inserts = preview.querySelectorAll('[data-line-kind="insert"]')
    expect(deletes).toHaveLength(1)
    expect(inserts).toHaveLength(3)
    expect(deletes[0]?.getAttribute('data-old-line')).toBe('10')
    expect(inserts[0]?.getAttribute('data-new-line')).toBe('20')
    expect(deletes[0]?.textContent).toContain('−')
    // 16行に収まる差分には「続きを読む」を出さない
    expect(within(preview).queryByTestId('diff-preview-more')).toBeNull()
  })

  it('長い差分は16行で切り、「続きを読む」で全文になる', async () => {
    setFoldPhaseForTests(CARD, (id) => (id === 'e1' ? 'showing' : 'filed'))
    appendNodes(CARD, [said(), readNode(), editNode('e1', { added: 20, removed: 0 }), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(4)

    const preview = rowsOf('diff-preview')[0]!
    expect(preview.querySelectorAll('[data-line-kind]')).toHaveLength(16)
    await userEvent.click(within(preview).getByTestId('diff-preview-more'))
    const expanded = rowsOf('diff-preview')[0]!
    expect(expanded.dataset.expanded).toBe('true')
    expect(within(expanded).getByTestId('diff-view')).toBeInTheDocument()
    // **通常プレビューと全文を同時に置かない**
    expect(expanded.querySelectorAll('[data-line-kind]')).toHaveLength(0)
  })
})

describe('途中の報告を含む畳みを開いたとき', () => {
  const 知らせ = (id: string, task: string): TreeNode =>
    node(id, null, {
      kind: 'user_message',
      text: `<task-notification><task-id>${task}</task-id><status>completed</status></task-notification>`,
      origin: { kind: 'task_notification' },
    })
  const 依頼 = (): TreeNode[] => [
    node('u1', null, { kind: 'user_message', text: 'お願い' }),
    readNode('r1', null),
    said('m1'),
    知らせ('n1', 'w1'),
    readNode('r2', null),
    answered(),
  ]
  const 面 = () =>
    [...document.querySelectorAll<HTMLElement>('[data-inside-fold]')].map((element) => element.dataset.insideFold)
  const カード = () =>
    [...document.querySelectorAll<HTMLElement>('[data-fold-card]')].map((element) => element.dataset.foldCard)

  it('畳んでいる間も1行のカードになり、開くと中の小さい畳みが1段違う色のカードになる', async () => {
    appendNodes(CARD, 依頼())
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(3)
    expect(カード()).toEqual(['outer'])
    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    expect(カード()).toEqual(['inner', 'inner'])
    await userEvent.click(within(rowsOf('fold')[1]!).getByRole('button'))
    expect(カード()).toEqual(['inner'])
  })

  it('開くと中が1枚の面で包まれ、終わりのボタンで畳みへ戻る', async () => {
    appendNodes(CARD, 依頼())
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(3)
    expect(面()).toEqual([])
    expect(screen.queryByRole('button', { name: '途中の作業を畳む' })).toBeNull()

    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    expect(rowsOf('fold')).toHaveLength(3)
    expect(rowsOf('assistant_text')).toHaveLength(2)
    expect(面()).toEqual(['start', 'middle', 'middle', 'middle', 'end'])
    expect(document.querySelectorAll('[data-fold-plane]')).toHaveLength(1)

    await userEvent.click(screen.getByRole('button', { name: '途中の作業を畳む' }))
    expect(rowsOf('fold')).toHaveLength(1)
    expect(rowsOf('fold')[0]!.dataset.expanded).toBe('false')
    expect(rowsOf('assistant_text')).toHaveLength(1)
    expect(面()).toEqual([])
    expect(document.querySelectorAll('[data-fold-plane]')).toHaveLength(0)
  })

  it('報告の無い畳みでは、最後の行も中の行として字下げの印を持つ', async () => {
    appendNodes(CARD, [...依頼().slice(0, 2), answered()])
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(3)
    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    expect(面()).toEqual(['start', 'last'])
    expect(screen.queryByRole('button', { name: '途中の作業を畳む' })).toBeNull()
  })

  it('中の小さい畳みを開いたとき、その範囲に1段違う面が1枚重なり、外の面と字下げは変わらない', async () => {
    appendNodes(CARD, 依頼())
    render(<TranscriptTree cardId={CARD} />)
    await waitForRows(3)
    await userEvent.click(within(rowsOf('fold')[0]!).getByRole('button'))
    await userEvent.click(within(rowsOf('fold')[1]!).getByRole('button'))
    const marks = 面()
    expect(marks.filter((mark) => mark === 'start')).toHaveLength(1)
    expect(marks.filter((mark) => mark === 'end')).toHaveLength(1)
    expect(marks.length).toBeGreaterThan(5)
    const planes = [...document.querySelectorAll<HTMLElement>('[data-fold-plane]')]
    expect(planes.map((plane) => plane.dataset.foldPlane)).toEqual(['outer', 'inner'])

    await userEvent.click(within(rowsOf('fold')[1]!).getByRole('button'))
    expect(document.querySelectorAll('[data-fold-plane]')).toHaveLength(1)
  })
})
