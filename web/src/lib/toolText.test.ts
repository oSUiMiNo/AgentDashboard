import { describe, expect, it } from 'vitest'
import { toolInputCopyOf, toolOutputOf, toolResultCopyOf } from './toolText'

describe('ツールの結果から、読む字だけを取り出す', () => {
  it('コマンドは標準出力とエラー出力を続けて出し、色の指定の字は外す', () => {
    const result = { stdout: '\u001b[32m緑\u001b[0m\n二行目', stderr: '警告', interrupted: false, isImage: false }
    expect(toolOutputOf(result)).toEqual({ text: '緑\n二行目\n警告', stopped: false, truncated: false })
  })

  it('ファイルを読んだ結果・検索・Web・MCP・サブエージェントの結果も、記録の外側を外して中の字だけにする', () => {
    expect(toolOutputOf({ type: 'text', file: { filePath: '/a', content: '中身', numLines: 1 } })?.text).toBe('中身')
    expect(toolOutputOf({ mode: 'content', filenames: [], content: 'a.ts:1:x' })?.text).toBe('a.ts:1:x')
    expect(toolOutputOf({ mode: 'files_with_matches', content: '', filenames: ['a.ts', 'b.ts'] })?.text).toBe('a.ts\nb.ts')
    expect(toolOutputOf({ url: 'https://example.com', code: 200, result: '読んだ文' })?.text).toBe('読んだ文')
    expect(toolOutputOf([{ type: 'text', text: '一' }, { type: 'text', text: '二' }])?.text).toBe('一\n二')
    expect(toolOutputOf({ status: 'completed', content: [{ type: 'text', text: '報告' }] })?.text).toBe('報告')
  })

  it('途中で止めた・途中で切れた印は、字とは別に残す', () => {
    expect(toolOutputOf({ stdout: 'x', stderr: '', interrupted: true })).toMatchObject({ stopped: true })
    expect(toolOutputOf({ filenames: ['a'], truncated: true })).toMatchObject({ truncated: true })
  })

  it('読む字だけにできない結果（画像・知らない形・字以外が混ざる物）は、取り出さずに項目の表示へ任せる', () => {
    expect(toolOutputOf({ stdout: 'iVBOR', isImage: true })).toBeNull()
    expect(toolOutputOf({ task: { id: '1' } })).toBeNull()
    expect(toolOutputOf([{ type: 'text', text: '一' }, { type: 'image' }])).toBeNull()
    expect(toolOutputOf([])).toBeNull()
  })
})

describe('写す字', () => {
  it('ファイルを1つ指す道具の入力は、中身や置き換えの字があってもパスだけを写す', () => {
    expect(toolInputCopyOf('Read', { file_path: '/a.ts', limit: 5 })).toBe('/a.ts')
    expect(toolInputCopyOf('Write', { file_path: '/a.ts', content: '中身' })).toBe('/a.ts')
    expect(toolInputCopyOf('Edit', { file_path: '/a.ts', old_string: 'x', new_string: 'y' })).toBe('/a.ts')
    expect(toolInputCopyOf('NotebookEdit', { notebook_path: '/n.ipynb', new_source: 'y' })).toBe('/n.ipynb')
  })

  it('コマンドはそのまま貼って流せる形、ほかの入力と知らない形の結果は JSON', () => {
    expect(toolInputCopyOf('Bash', { command: 'npm test', description: '試験' })).toBe('npm test')
    expect(JSON.parse(toolInputCopyOf('Grep', { pattern: 'x', path: '/a' }))).toEqual({ pattern: 'x', path: '/a' })
    expect(JSON.parse(toolResultCopyOf({ task: { id: '1' } }))).toEqual({ task: { id: '1' } })
    expect(toolResultCopyOf('字')).toBe('字')
  })
})
