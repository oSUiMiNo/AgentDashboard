import { describe, expect, it } from 'vitest'
import type { HunkData, TokenNode } from 'react-diff-view'
import { toDiffSource } from '@/lib/diff'
import { tokenizeHunks } from './highlight'

function textOf(nodes: readonly TokenNode[] | undefined): string {
  return (nodes ?? [])
    .map((node) => (node.type === 'text' ? node.value : textOf(node.children)))
    .join('')
}

function hunksOf(structuredPatch: unknown[]): HunkData[] {
  const source = toDiffSource({ filePath: '/a.ts', originalFile: 'x', structuredPatch })
  expect(source).not.toBeNull()
  return source?.hunks ?? []
}

describe('差分の色付けは、行番号の位置へ置く', () => {
  it('先頭が1行目でない差分でも、各行の色は同じ行の中身のものになる', async () => {
    const hunks = hunksOf([
      {
        oldStart: 40,
        oldLines: 2,
        newStart: 40,
        newLines: 2,
        lines: ['-const alpha = 1', '+const beta = 2', ' return 3'],
      },
    ])
    const tokens = await tokenizeHunks(hunks, '/a.ts')
    expect(tokens).not.toBeNull()
    expect(textOf(tokens?.old[39])).toBe('const alpha = 1')
    expect(textOf(tokens?.new[39])).toBe('const beta = 2')
    expect(textOf(tokens?.old[40])).toBe('return 3')
    expect(textOf(tokens?.new[40])).toBe('return 3')
    expect(tokens?.old[0]).toBeUndefined()
  })

  it('離れた2つのかたまりは、互いの行を取り違えない', async () => {
    const hunks = hunksOf([
      { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-const one = 1', '+const uno = 1'] },
      { oldStart: 90, oldLines: 1, newStart: 90, newLines: 1, lines: ['-const two = 2', '+const dos = 2'] },
    ])
    const tokens = await tokenizeHunks(hunks, '/a.ts')
    expect(textOf(tokens?.old[2])).toBe('const one = 1')
    expect(textOf(tokens?.new[2])).toBe('const uno = 1')
    expect(textOf(tokens?.old[89])).toBe('const two = 2')
    expect(textOf(tokens?.new[89])).toBe('const dos = 2')
  })
})
