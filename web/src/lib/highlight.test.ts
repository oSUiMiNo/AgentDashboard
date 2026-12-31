import { describe, expect, it, vi } from 'vitest'
import type { HunkData, TokenNode } from 'react-diff-view'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { toDiffSource } from '@/lib/diff'
import { createLinePainter, tokenizeCode, tokenizeHunks, type LinePainter, type LineToken } from './highlight'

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

const MARKDOWN_SAMPLE = [
  '---', 'title: 見本', '---', '', '# 見出し', '', '本文 **太字** と `コード`', '続きの行', '',
  '- 項目', '  - 入れ子', '- [ ] 確かめる', '', '> 引用', '> 続き', '',
  '```typescript', 'const a = `1 行目', '2 行目 ${x}', '`', '/*', ' ブロックコメント', '*/', '```', '',
  '<!-- 覚え', '書き -->', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '~~~', '閉じない囲み',
].join('\n')

const TYPESCRIPT_SAMPLE = [
  'const a = 1', '/*', ' * コメント', ' */', 'const b = `x', '${a} y', '`', '', 'function f() {', "  return 'z'", '}',
].join('\n')

async function painterOf(path: string): Promise<LinePainter> {
  const painter = await createLinePainter(path)
  expect(painter).not.toBeNull()
  return painter!
}

function finish(painter: LinePainter): void {
  while (painter.run(1_000)) { /* 最後まで */ }
}

function colorsOf(painter: LinePainter) {
  return painter.lines.map((_, i) => painter.tokens(i)?.map(({ content, color, fontStyle }) => [content, color, fontStyle]))
}

async function freshColors(path: string, text: string) {
  const painter = await painterOf(path)
  painter.update(text)
  finish(painter)
  return colorsOf(painter)
}

describe('行ごとの色付け', () => {
  it.each([
    ['Markdown', '/a.md', 'markdown', MARKDOWN_SAMPLE],
    ['TypeScript', '/a.ts', 'typescript', TYPESCRIPT_SAMPLE],
    ['CRLF の TypeScript', '/a.ts', 'typescript', TYPESCRIPT_SAMPLE.replaceAll('\n', '\r\n')],
  ])('%s：1行ずつ付けた色は、全体をまとめて付けた色と全行同じ', async (_, path, lang, text) => {
    const shiki = await createHighlighterCore({
      themes: [import('@shikijs/themes/github-dark-default')],
      // 埋め込みの言語（前付けの YAML・囲みの TypeScript）も製品と同じに読み込む
      langs: [import('@shikijs/langs/markdown'), import('@shikijs/langs/typescript'), import('@shikijs/langs/yaml')],
      engine: createJavaScriptRegexEngine(),
    })
    const whole = shiki.codeToTokensBase(text, { lang: lang as 'markdown', theme: 'github-dark-default' })
    const painter = await painterOf(path)
    painter.update(text)
    finish(painter)
    expect(painter.lines).toHaveLength(text.split('\n').length)
    expect(colorsOf(painter)).toEqual(whole.map((line) => line.map((t) => [t.content, t.color, t.fontStyle])))
  })

  it.each([
    ['/a.md', MARKDOWN_SAMPLE],
    ['/a.ts', TYPESCRIPT_SAMPLE],
  ])('%s：でたらめな編集を続けても、最初から付けた色と同じになる', async (path, sample) => {
    let seed = 20261231
    const pick = (n: number) => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    const pieces = ['```ts', '```', '~~~', '/*', '*/', '`', '<!--', '-->', '---', '', '# 見出し', '- 項目', '> 引用', 'const x = "y"', '  続き', '"', '\r']
    let lines = sample.split('\n')
    const painter = await painterOf(path)
    painter.update(sample)
    finish(painter)
    for (let step = 1; step <= 400; step += 1) {
      const at = pick(lines.length + 1)
      const added = Array.from({ length: pick(3) }, () => pieces[pick(pieces.length)])
      const kind = pick(4)
      if (kind === 0) lines = [...lines.slice(0, at), ...added, ...lines.slice(at)]
      else if (kind === 1) lines = [...lines.slice(0, at), ...lines.slice(at + 1 + pick(3))]
      else if (kind === 2) lines = [...lines.slice(0, at), ...added, ...lines.slice(at + 1)]
      else if (at < lines.length) {
        const column = pick(lines[at].length + 1)
        lines = lines.with(at, lines[at].slice(0, column) + pieces[pick(pieces.length)] + lines[at].slice(column))
      }
      const text = lines.join('\n')
      lines = text.split('\n')
      painter.update(text)
      // 途中までしか付けないまま、次の編集が来る場合を混ぜる
      for (let n = pick(4); n > 0; n -= 1) painter.run(0)
      // まだの行が前の色を返しても、字は今の行のもの
      painter.lines.forEach((line, i) => {
        const tokens = painter.tokens(i)
        if (tokens) expect(tokens.map((t) => t.content).join('')).toBe(line.replace(/\r$/, ''))
      })
      if (step % 20 === 0) {
        finish(painter)
        expect(colorsOf(painter), `${step} 回目`).toEqual(await freshColors(path, text))
      }
    }
  })

  it('1文字打った時に付け直すのは、打った行だけ。状態が変わる時だけ後ろへ及ぶ', async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `const v${i} = ${i}`)
    const painter = await painterOf('/a.ts')
    painter.update(lines.join('\n'))
    finish(painter)
    let before: (readonly LineToken[] | null)[] = lines.map((_, i) => painter.tokens(i))
    const repainted = (text: string) => {
      painter.update(text)
      finish(painter)
      const now = painter.lines.map((_, i) => painter.tokens(i))
      const count = now.filter((tokens, i) => tokens !== before[i]).length
      before = now
      return count
    }
    lines[250] += '1'
    expect(repainted(lines.join('\n'))).toBe(1)
    expect(repainted(lines.join('\n'))).toBe(0)
    lines[250] = '/*'
    expect(repainted(lines.join('\n'))).toBe(250)
  })

  it('時間を使い切ったら残りを知らせ、まだの行は null', async () => {
    const painter = await painterOf('/a.ts')
    painter.update('const a = 1\nconst b = 2')
    expect(painter.run(0)).toBe(true)
    expect(painter.tokens(0)).not.toBeNull()
    expect(painter.tokens(1)).toBeNull()
    expect(painter.run(0)).toBe(false)
    expect(painter.tokens(1)).not.toBeNull()
  })

  it('言語が分からないファイルには作らない', async () => {
    expect(await createLinePainter('/a.unknown')).toBeNull()
  })
})
