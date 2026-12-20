import { describe, expect, it } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
import { deriveChangedFiles, splitPath, UNKNOWN_PATH } from './changedFiles'

function node(id: string, inner: Node, ts: number, parent: string | null = null): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

function edit(
  path: string,
  lines: string[],
  status: 'ok' | 'error' | 'pending' = 'ok',
  name = 'Edit',
): Node {
  return {
    kind: 'tool_call',
    name,
    input: { file_path: path },
    result:
      status === 'ok'
        ? { filePath: path, structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines }] }
        : null,
    status,
    subagent: null,
  }
}

function write(path: string, content: string): Node {
  return {
    kind: 'tool_call',
    name: 'Write',
    input: { file_path: path, content },
    result: { type: 'create', filePath: path, content, structuredPatch: [], originalFile: null },
    status: 'ok',
    subagent: null,
  }
}

function mapOf(items: TreeNode[]): Map<NodeId, TreeNode> {
  return new Map(items.map((item) => [item.id, item]))
}

describe('deriveChangedFiles', () => {
  it('同じファイルへの複数回の編集を1つに束ね、回数・追加と削除の合計・最後の時刻を出す', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('e1', edit('/w/a.ts', [' 同じ', '-古1', '+新1', '+新2']), 1_000),
        node('e2', edit('/w/a.ts', ['-古2', '+新3']), 3_000),
        node('e3', edit('/w/b.ts', ['+足した']), 2_000),
      ]),
    )
    expect(result.files.map((file) => file.path)).toEqual(['/w/a.ts', '/w/b.ts'])
    const a = result.files[0]!
    expect(a.changes).toHaveLength(2)
    expect(a.added).toBe(3)
    expect(a.removed).toBe(2)
    expect(a.lastAt).toBe(3_000)
    expect(a.changes.map((change) => change.nodeId)).toEqual(['e1', 'e2'])
  })

  it('一覧は最後に変えた順（新しいものが上）。1つの中の変更は古い順', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('late', edit('/w/x.ts', ['+1']), 9_000),
        node('early', edit('/w/y.ts', ['+1']), 1_000),
        node('mid', edit('/w/x.ts', ['+2']), 5_000),
      ]),
    )
    expect(result.files.map((file) => file.path)).toEqual(['/w/x.ts', '/w/y.ts'])
    expect(result.files[0]!.changes.map((change) => change.ts)).toEqual([5_000, 9_000])
  })

  it('Write は新規内容の全行が追加になり、Edit と同じファイルなら同じ行に混ざる', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('w', write('/w/new.txt', '一行目\n二行目\n'), 1_000),
        node('e', edit('/w/new.txt', ['-二行目', '+二行目を直した']), 2_000),
      ]),
    )
    expect(result.files).toHaveLength(1)
    const file = result.files[0]!
    expect(file.changes.map((change) => change.tool)).toEqual(['Write', 'Edit'])
    expect(file.changes[0]!.added).toBe(2)
    expect(file.changes[0]!.source?.diffType).toBe('add')
    expect(file.added).toBe(3)
    expect(file.removed).toBe(1)
  })

  it('失敗した編集は含めず、件数だけ残す。実行中の編集も含めない', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('ok', edit('/w/a.ts', ['+1']), 1_000),
        node('ng', edit('/w/a.ts', [], 'error'), 2_000),
        node('ng2', edit('/w/c.ts', [], 'error'), 2_500),
        node('wait', edit('/w/a.ts', [], 'pending'), 3_000),
      ]),
    )
    expect(result.files.map((file) => file.path)).toEqual(['/w/a.ts'])
    expect(result.files[0]!.changes).toHaveLength(1)
    expect(result.failed).toBe(2)
    expect(result.pending).toBe(1)
  })

  it('サブエージェントの中の編集は混ぜて数え、サブエージェントの印を付ける', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('call', { kind: 'tool_call', name: 'Agent', input: {}, result: null, status: 'pending', subagent: null }, 1_000),
        node('agent:1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }, 1_100, 'call'),
        node('inner', edit('/w/s.ts', ['+子が足した']), 1_200, 'agent:1'),
        node('own', edit('/w/s.ts', ['+親が足した']), 1_300),
      ]),
    )
    const file = result.files[0]!
    expect(file.changes).toHaveLength(2)
    expect(file.subagentChanges).toBe(1)
    expect(file.changes.find((change) => change.nodeId === 'inner')?.subagentId).toBe('agent:1')
    expect(file.changes.find((change) => change.nodeId === 'own')?.subagentId).toBeNull()
  })

  it('MultiEdit・NotebookEdit も数える。差分の中身が読めないものは0行のまま理由を持つ', () => {
    const result = deriveChangedFiles(
      mapOf([
        node(
          'm',
          { kind: 'tool_call', name: 'MultiEdit', input: { file_path: '/w/m.ts', edits: [] }, result: { filePath: '/w/m.ts' }, status: 'ok', subagent: null },
          1_000,
        ),
        node(
          'n',
          { kind: 'tool_call', name: 'NotebookEdit', input: { notebook_path: '/w/n.ipynb' }, result: 'ok', status: 'ok', subagent: null },
          2_000,
        ),
      ]),
    )
    expect(result.files.map((file) => file.path).sort()).toEqual(['/w/m.ts', '/w/n.ipynb'])
    const m = result.files.find((file) => file.path === '/w/m.ts')!
    expect(m.changes[0]!.source).toBeNull()
    expect(m.changes[0]!.unreadable).toBe('unknown-form')
    expect(m.added).toBe(0)
  })

  it('編集以外のツールは数えない。パスが取れなければ名札を付ける', () => {
    const result = deriveChangedFiles(
      mapOf([
        node('r', { kind: 'tool_call', name: 'Read', input: { file_path: '/w/r.ts' }, result: 'x', status: 'ok', subagent: null }, 1),
        node('np', { kind: 'tool_call', name: 'Edit', input: {}, result: null, status: 'ok', subagent: null }, 2),
      ]),
    )
    expect(result.files.map((file) => file.path)).toEqual([UNKNOWN_PATH])
  })

  it('何も無ければ空', () => {
    expect(deriveChangedFiles(new Map())).toEqual({ files: [], failed: 0, pending: 0 })
  })
})

describe('splitPath', () => {
  it('区切りは / と \\ の両方を見る', () => {
    expect(splitPath('/a/b/c.ts')).toEqual({ name: 'c.ts', dir: '/a/b' })
    expect(splitPath('C:\\a\\b.ts')).toEqual({ name: 'b.ts', dir: 'C:\\a' })
    expect(splitPath('plain.ts')).toEqual({ name: 'plain.ts', dir: '' })
  })
})
