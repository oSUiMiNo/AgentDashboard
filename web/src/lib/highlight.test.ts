import { describe, expect, it, vi } from 'vitest'
import type { HunkData, TokenNode } from 'react-diff-view'
import { toDiffSource } from '@/lib/diff'
import { tokenizeCode, tokenizeHunks } from './highlight'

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

describe('命令の色付け', () => {
  it('1行に時間がかかりすぎたら打ち切り、字は1つも落とさない', async () => {
    const command = "value = 'text' + str(3)\n" + 'const x = "$HOME/$(date +%F)" | wc -l && echo done'
    const usual = await tokenizeCode(command, 'shell')
    let clock = 0
    const slow = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1_000))
    const late = await tokenizeCode(command, 'shell')
    slow.mockRestore()
    expect(late?.lines.map(textOf)).toEqual(command.split('\n'))
    expect(late?.lines).not.toEqual(usual?.lines)
  })

  it('前の塊の続きの状態を渡すと、塊をまたぐコメントと文字列の色が切れない', async () => {
    const lines = ['const a = 1', '/*', 'const b = 2', '*/', 'const c = `x', 'const d = 3', '`', 'const e = 4']
    const whole = await tokenizeCode(lines.join('\n'), 'typescript')
    const head = await tokenizeCode(lines.slice(0, 2).join('\n'), 'typescript')
    const middle = await tokenizeCode(lines.slice(2, 5).join('\n'), 'typescript', head?.state)
    const tail = await tokenizeCode(lines.slice(5).join('\n'), 'typescript', middle?.state)
    expect([...(head?.lines ?? []), ...(middle?.lines ?? []), ...(tail?.lines ?? [])]).toEqual(whole?.lines)
    const alone = await tokenizeCode(lines.slice(2, 5).join('\n'), 'typescript')
    expect(alone?.lines[0]).not.toEqual(middle?.lines[0])
  })
})
