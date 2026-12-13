import { countChanges, toDiffSource } from './diff'

/**
 * Claude Code の `structuredPatch` から差分表示用の形へ直す変換（テスト計画フェーズ5「diff表示」）。
 *
 * 実データの形をそのまま入力にしている。ここがずれると、差分が1行ずれて表示される
 * （行番号は自分で数え直しているため、ずれても例外にならず静かに間違う）。
 */
describe('structuredPatch の変換', () => {
  const patch = {
    filePath: '/work/sample/notes.md',
    originalFile: '# サンプルメモ\n',
    structuredPatch: [
      {
        oldStart: 1,
        oldLines: 4,
        newStart: 1,
        newLines: 4,
        lines: [
          ' # サンプルメモ',
          ' ',
          '-- [ ] TODO: 集計処理のテストを書く',
          '+- [x] DONE: 集計処理のテストを書く',
          ' - [ ] TODO: README を更新する',
        ],
      },
    ],
  }

  it('行の種別と行番号を復元できる', () => {
    const diff = toDiffSource(patch)
    expect(diff).not.toBeNull()
    const changes = diff!.hunks[0].changes
    expect(changes.map((change) => change.type)).toEqual([
      'normal',
      'normal',
      'delete',
      'insert',
      'normal',
    ])

    // 変更前・変更後で行番号の進み方が違う。ここを間違えると差分が1行ずれる
    expect(changes[2]).toMatchObject({ type: 'delete', lineNumber: 3 })
    expect(changes[3]).toMatchObject({ type: 'insert', lineNumber: 3 })
    expect(changes[4]).toMatchObject({
      type: 'normal',
      oldLineNumber: 4,
      newLineNumber: 4,
    })
  })

  it('行頭のマーカーは本文から取り除く', () => {
    const diff = toDiffSource(patch)
    expect(diff!.hunks[0].changes[3].content).toBe('- [x] DONE: 集計処理のテストを書く')
  })

  it('ヘッダを unified diff と同じ書式で組み立てる', () => {
    const diff = toDiffSource(patch)
    expect(diff!.hunks[0].content).toBe('@@ -1,4 +1,4 @@')
  })

  it('増減の行数を数えられる', () => {
    const diff = toDiffSource(patch)
    expect(countChanges(diff!.hunks)).toEqual({ added: 1, removed: 1 })
  })

  it('originalFile が無ければ新規作成として扱う', () => {
    const created = toDiffSource({
      filePath: '/work/sample/summary.txt',
      structuredPatch: [
        { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+作りました'] },
      ],
    })
    expect(created!.diffType).toBe('add')
  })

  it('差分を持たない結果は null になる', () => {
    // Bash や Read の結果。差分表示ではなく生の結果として出す
    expect(toDiffSource({ stdout: 'ok' })).toBeNull()
    expect(toDiffSource('Error: rejected')).toBeNull()
    expect(toDiffSource(null)).toBeNull()
  })

  it('改行の注記は行として数えない', () => {
    // `\ No newline at end of file` は差分の注記であって内容ではない
    const diff = toDiffSource({
      filePath: 'a.txt',
      originalFile: 'x',
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-x', '\\ No newline at end of file', '+y'],
        },
      ],
    })
    expect(diff!.hunks[0].changes).toHaveLength(2)
  })
})

/**
 * ツール1件から、開かずに見せる差分を作る（設計§7・§11「土台・差分」）。
 *
 * 実フィクスチャの形（`structuredPatch`・`type:"create"`・`originalFile:null`・
 * `__truncated`）をそのまま入力にする。**偽の差分や増減を作らない**ことが主眼。
 */
import type { Node } from '@/lib/protocol'
import { diffForTool, previewLines } from './diff'

type ToolCallNode = Extract<Node, { kind: 'tool_call' }>

function toolNode(
  name: string,
  input: unknown,
  result: unknown,
  status: 'pending' | 'ok' | 'error' = 'ok',
): ToolCallNode {
  return { kind: 'tool_call', name, input, result, status, subagent: null }
}

function hunk(
  oldStart: number,
  newStart: number,
  lines: string[],
): {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
} {
  return { oldStart, oldLines: 1, newStart, newLines: 1, lines }
}

describe('ツールの差分（diffForTool）', () => {
  it('有効な structuredPatch は、そのまま差分として使う', () => {
    const diff = diffForTool(
      toolNode(
        'Edit',
        { file_path: 'a.ts' },
        {
          filePath: 'a.ts',
          originalFile: 'もと',
          structuredPatch: [hunk(1, 1, ['-もと', '+あと'])],
        },
      ),
    )
    expect(diff?.kind).toBe('changes')
    if (diff?.kind !== 'changes') return
    expect(diff).toMatchObject({ filePath: 'a.ts', added: 1, removed: 1 })
    expect(diff.source.hunks[0]?.changes).toHaveLength(2)
  })

  it('新規 Write（パッチ空・type=create・originalFile=null）は全行を足した行にする', () => {
    const diff = diffForTool(
      toolNode(
        'Write',
        { file_path: 'summary.txt', content: '一行目\n\n三行目\n' },
        {
          type: 'create',
          filePath: 'summary.txt',
          content: '一行目\n\n三行目\n',
          structuredPatch: [],
          originalFile: null,
        },
      ),
    )
    expect(diff?.kind).toBe('changes')
    if (diff?.kind !== 'changes') return
    expect(diff.added).toBe(3)
    expect(diff.removed).toBe(0)
    expect(diff.source.diffType).toBe('add')
    const changes = diff.source.hunks[0]!.changes
    // 終端の改行が作る空の1要素だけを落とし、内部の空行は残す
    expect(changes.map((change) => change.content)).toEqual(['一行目', '', '三行目'])
    expect(changes.map((change) => (change.type === 'insert' ? change.lineNumber : null))).toEqual([
      1,
      2,
      3,
    ])
  })

  it('CRLF を正規化し、長い1行も切らない（幅は CSS が切る）', () => {
    const long = 'x'.repeat(400)
    const diff = diffForTool(
      toolNode(
        'Write',
        { file_path: 'a.txt' },
        {
          type: 'create',
          filePath: 'a.txt',
          content: `あ\r\n${long}\r\n`,
          structuredPatch: [],
          originalFile: null,
        },
      ),
    )
    if (diff?.kind !== 'changes') throw new Error('差分になっていない')
    expect(diff.source.hunks[0]!.changes.map((change) => change.content)).toEqual([
      'あ',
      long,
    ])
  })

  it('空ファイルの新規作成は「空」として返し、増減を作らない', () => {
    const diff = diffForTool(
      toolNode(
        'Write',
        { file_path: 'empty.txt', content: '' },
        { type: 'create', filePath: 'empty.txt', content: '', structuredPatch: [], originalFile: null },
      ),
    )
    expect(diff).toEqual({ kind: 'empty-create', filePath: 'empty.txt' })
  })

  it('既存ファイルの更新でパッチが無ければ、差分なしとして返す（全緑にしない）', () => {
    const diff = diffForTool(
      toolNode(
        'Edit',
        { file_path: 'a.ts', content: '新しい中身' },
        { filePath: 'a.ts', originalFile: '古い中身' },
      ),
    )
    expect(diff).toEqual({ kind: 'unavailable', filePath: 'a.ts', reason: 'no-changes' })
  })

  it('記録が省略されていれば、その旨を返す', () => {
    const diff = diffForTool(
      toolNode(
        'Edit',
        { file_path: 'big.ts' },
        { filePath: 'big.ts', __truncated: true, originalFile: 'x' },
      ),
    )
    expect(diff).toEqual({ kind: 'unavailable', filePath: 'big.ts', reason: 'truncated' })
  })

  it('失敗・拒否・未完了では、差分を一切作らない', () => {
    expect(
      diffForTool(
        toolNode('Edit', { file_path: 'a.ts' }, { filePath: 'a.ts' }, 'error'),
      ),
    ).toBeNull()
    expect(
      diffForTool(
        toolNode('Edit', { file_path: 'a.ts' }, null, 'pending'),
      ),
    ).toBeNull()
  })

  it('編集系でないツールは、パッチが無ければ差分にしない', () => {
    expect(diffForTool(toolNode('Bash', { command: 'ls' }, { stdout: 'ok' }))).toBeNull()
  })

  it('文字列でない行が混ざった壊れたパッチでも例外を出さない', () => {
    const diff = diffForTool(
      toolNode(
        'Edit',
        { file_path: 'a.ts' },
        {
          filePath: 'a.ts',
          originalFile: 'x',
          structuredPatch: [
            { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [42, '-x', '+y', null] },
          ],
        },
      ),
    )
    expect(diff?.kind).toBe('changes')
    if (diff?.kind !== 'changes') return
    expect(diff.source.hunks[0]?.changes).toHaveLength(2)
  })
})

describe('開かずに見せる行（previewLines）', () => {
  function sourceOf(lines: string[], oldStart = 1, newStart = 1) {
    const source = toDiffSource({
      filePath: 'a.ts',
      originalFile: 'x',
      structuredPatch: [hunk(oldStart, newStart, lines)],
    })
    if (!source) throw new Error('差分になっていない')
    return source
  }

  it('削除は旧番号、追加は新番号、前後は両方の番号を持つ', () => {
    const preview = previewLines(sourceOf([' 一', '-二', '+に', ' 三'], 10, 20))
    expect(preview.lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ['normal', 10, 20],
      ['delete', 11, null],
      ['insert', null, 21],
      ['normal', 12, 22],
    ])
    expect(preview.truncated).toBe(false)
  })

  it('離れた変更の間に `…` を1行入れ、番号は詰め直さない', () => {
    const source = toDiffSource({
      filePath: 'a.ts',
      originalFile: 'x',
      structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+A'] },
        { oldStart: 50, oldLines: 1, newStart: 50, newLines: 1, lines: ['-b', '+B'] },
      ],
    })!
    const preview = previewLines(source, 16)
    expect(preview.lines.map((line) => line.kind)).toEqual([
      'delete',
      'insert',
      'gap',
      'delete',
      'insert',
    ])
    expect(preview.lines[3]).toMatchObject({ kind: 'delete', oldLine: 50 })
    expect(preview.lines[4]).toMatchObject({ kind: 'insert', newLine: 50 })
  })

  it('先頭の文脈は最大2行に抑える', () => {
    const preview = previewLines(sourceOf([' 1', ' 2', ' 3', ' 4', ' 5', '-x', '+y']))
    expect(preview.lines.slice(0, 2).map((line) => line.kind)).toEqual(['normal', 'normal'])
    expect(preview.lines[2]?.kind).toBe('delete')
    expect(preview.lines).toHaveLength(4)
  })

  it('16行ちょうどは切り詰めず、17行は16行で切る', () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => `+${i}`)
    const seventeen = Array.from({ length: 17 }, (_, i) => `+${i}`)
    expect(previewLines(sourceOf(sixteen)).truncated).toBe(false)
    expect(previewLines(sourceOf(sixteen)).lines).toHaveLength(16)
    const cut = previewLines(sourceOf(seventeen))
    expect(cut.truncated).toBe(true)
    expect(cut.lines).toHaveLength(16)
    expect(cut.total).toBe(17)
  })

  it('15行でも16行でも足りる（境目の確認）', () => {
    for (const count of [15, 16]) {
      const lines = Array.from({ length: count }, (_, i) => `+${i}`)
      const preview = previewLines(sourceOf(lines))
      expect(preview.truncated).toBe(false)
      expect(preview.lines).toHaveLength(count)
    }
  })

  it('長い置換でも、削除と追加の両方が見える（削除だけで枠が尽きない）', () => {
    const deletes = Array.from({ length: 20 }, (_, i) => `-${i}`)
    const preview = previewLines(sourceOf([...deletes, '+あと']), 16)
    expect(preview.truncated).toBe(true)
    expect(preview.lines.some((line) => line.kind === 'delete')).toBe(true)
    expect(preview.lines.at(-1)).toMatchObject({ kind: 'insert', content: 'あと' })
  })
})
