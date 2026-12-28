import { describe, expect, it } from 'vitest'
import type { Node, NodeId, TreeNode } from '@/lib/protocol'
import {
  buildSearchEntries,
  countOccurrences,
  createEntryCache,
  findHits,
  isHistoryFindShortcut,
  searchableTextOf,
  stepIndex,
} from './historySearch'

function node(id: string, inner: Node, ts: number, parent: string | null = null): TreeNode {
  return { id, parent, node: inner, ts, branch: 0 }
}

function tool(name: string, input: unknown, result: unknown, status: 'ok' | 'error' | 'pending' = 'ok'): Node {
  return { kind: 'tool_call', name, input, result, status, subagent: null }
}

function mapOf(items: TreeNode[]): Map<NodeId, TreeNode> {
  return new Map(items.map((item) => [item.id, item]))
}

describe('searchableTextOf', () => {
  it('発言・返答・思考の本文をそのまま返す', () => {
    expect(searchableTextOf({ kind: 'user_message', text: 'こんにちは' })).toBe('こんにちは')
    expect(searchableTextOf({ kind: 'assistant_text', text: '返事です' })).toBe('返事です')
    expect(searchableTextOf({ kind: 'thinking', text: '考え中' })).toBe('考え中')
  })

  it('打ったスラッシュコマンドの形も探せる', () => {
    const text = searchableTextOf({
      kind: 'user_message',
      text: '展開された長い指示',
      command: { typed: '/review src', name: 'review' } as never,
    })
    expect(text).toContain('/review src')
    expect(text).toContain('展開された長い指示')
  })

  it('発言の画像に対応する番号だけを、空白1つに替える', () => {
    const image = { kind: 'image', path: null, media_type: null, file_name: null, number: 6 } as const
    const sent = { kind: 'user_message', text: 'ここの[Image #6] を[Image #12] と直して' } as Node
    expect(searchableTextOf(sent, [image])).toBe('ここの を[Image #12] と直して')
    expect(searchableTextOf(sent)).toBe('ここの[Image #6] を[Image #12] と直して')
    expect(searchableTextOf({ kind: 'queued_message', text: '[Image #1] これ', taken: false })).toBe('[Image #1] これ')
  })

  it('画像の無い発言の番号は探せる。画像が後から届けば、その番号は当たらなくなる', () => {
    const nodes = mapOf([node('r.0', { kind: 'user_message', text: '仕様には [Image #12] と記載' } as Node, 1)])
    expect(findHits(buildSearchEntries(nodes), '[Image #12]')).toHaveLength(1)
    nodes.set('r.1', node('r.1', { kind: 'image', path: null, media_type: null, file_name: null, number: 12 }, 1))
    expect(findHits(buildSearchEntries(nodes), '[Image #12]')).toHaveLength(0)
    expect(findHits(buildSearchEntries(nodes), '仕様には と記載')).toHaveLength(0)
    expect(findHits(buildSearchEntries(nodes), '仕様には  と記載')).toHaveLength(1)
  })

  it('ツールは名前・入力の値・結果の値を探せる。差分に出ない元ファイル全文は探さない', () => {
    const text = searchableTextOf(
      tool(
        'Edit',
        { file_path: 'src/a.ts', old_string: '古い' },
        { originalFile: '元ファイルの全文だけにある語', structuredPatch: [{ lines: ['+差分の語'] }], note: '結果の語' },
      ),
    )
    expect(text).toContain('Edit')
    expect(text).toContain('src/a.ts')
    expect(text).toContain('結果の語')
    expect(text).not.toContain('元ファイルの全文だけにある語')
    expect(text).not.toContain('差分の語')
  })

  it('読まれて消えた待ち・画像・未知の記録は探さない', () => {
    expect(searchableTextOf({ kind: 'queued_message', text: '消えた', taken: true })).toBe('')
    expect(searchableTextOf({ kind: 'queued_message', text: '待っている', taken: false })).toBe('待っている')
    expect(searchableTextOf({ kind: 'image', path: null, media_type: null, file_name: 'x.png' })).toBe('')
    expect(searchableTextOf({ kind: 'unknown', record_type: 'x', raw: { a: '語' } })).toBe('')
  })
})

describe('findHits', () => {
  const nodes = mapOf([
    node('b', { kind: 'assistant_text', text: 'Needle は二度出る。needle needle' }, 2_000),
    node('a', { kind: 'user_message', text: 'まずは NEEDLE を探して' }, 1_000),
    node('c', tool('Bash', { command: 'ls' }, 'needle の出力'), 3_000),
    node('d', { kind: 'assistant_text', text: '無関係' }, 4_000),
    node('e', { kind: 'thinking', text: '' }, 5_000),
  ])

  it('時刻の順に、語を含むノードだけを返す（大文字小文字を区別しない）', () => {
    const hits = findHits(buildSearchEntries(nodes), 'needle')
    expect(hits.map((hit) => hit.id)).toEqual(['a', 'b', 'c'])
  })

  it('1つのノードに何度出ても当たりは1件で、出現回数は別に持つ', () => {
    const hits = findHits(buildSearchEntries(nodes), 'needle')
    expect(hits.find((hit) => hit.id === 'b')?.occurrences).toBe(3)
  })

  it('空・空白だけ・当たりなしでは何も返さない', () => {
    const entries = buildSearchEntries(nodes)
    expect(findHits(entries, '')).toEqual([])
    expect(findHits(entries, '   ')).toEqual([])
    expect(findHits(entries, 'ぜんぜん無い語')).toEqual([])
  })

  it('前後の空白は無視し、語の途中の空白は含めて探す', () => {
    const entries = buildSearchEntries(
      mapOf([node('x', { kind: 'assistant_text', text: 'foo bar baz' }, 1)]),
    )
    expect(findHits(entries, '  foo bar ').map((hit) => hit.id)).toEqual(['x'])
    expect(findHits(entries, 'foobar')).toEqual([])
  })

  it('サブエージェントの中の本文も、同じ木にあるので当たる', () => {
    const entries = buildSearchEntries(
      mapOf([
        node('t', tool('Agent', { description: '調べる' }, null, 'pending'), 1),
        node('agent:1', { kind: 'subagent', agent_type: 'Explore', spawn_depth: 1 }, 2, 't'),
        node('inner', { kind: 'assistant_text', text: '子の中だけにある語' }, 3, 'agent:1'),
      ]),
    )
    expect(findHits(entries, '子の中だけ').map((hit) => hit.id)).toEqual(['inner'])
  })
})

describe('createEntryCache', () => {
  it('ノードの参照が変わらない間は同じ配列を返し、差し替わったら作り直す', () => {
    const cache = createEntryCache()
    const first = node('a', { kind: 'assistant_text', text: 'one' }, 1)
    const nodes = mapOf([first])
    const entries = cache(nodes)
    expect(cache(nodes)).toBe(entries)
    nodes.set('a', node('a', { kind: 'assistant_text', text: 'two' }, 1))
    const next = cache(nodes)
    expect(next).not.toBe(entries)
    expect(findHits(next, 'two')).toHaveLength(1)
  })
})

describe('小さな純関数', () => {
  it('stepIndex は端で回り、当たりが無ければ -1', () => {
    expect(stepIndex(0, 3, 1)).toBe(1)
    expect(stepIndex(2, 3, 1)).toBe(0)
    expect(stepIndex(0, 3, -1)).toBe(2)
    expect(stepIndex(-1, 3, 1)).toBe(0)
    expect(stepIndex(-1, 3, -1)).toBe(2)
    expect(stepIndex(0, 0, 1)).toBe(-1)
  })

  it('countOccurrences は重ならずに数える', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2)
    expect(countOccurrences('abc', '')).toBe(0)
  })

  it('Ctrl+F と ⌘F だけがショートカット。Alt・Shift・変換中は渡さない', () => {
    const base = { key: 'f', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false }
    expect(isHistoryFindShortcut({ ...base, ctrlKey: true })).toBe(true)
    expect(isHistoryFindShortcut({ ...base, metaKey: true })).toBe(true)
    expect(isHistoryFindShortcut({ ...base, key: 'F', ctrlKey: true })).toBe(true)
    expect(isHistoryFindShortcut(base)).toBe(false)
    expect(isHistoryFindShortcut({ ...base, ctrlKey: true, altKey: true })).toBe(false)
    expect(isHistoryFindShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false)
    expect(isHistoryFindShortcut({ ...base, ctrlKey: true, isComposing: true })).toBe(false)
    expect(isHistoryFindShortcut({ ...base, key: 'g', ctrlKey: true })).toBe(false)
  })
})

import { excerptAround } from './historySearch'
import { visibleBandOf } from './historyMarks'

describe('レビュー2回目 C6・C8 の純関数', () => {
  it('当たりを運ぶ帯の上端は、検索の枠の下端より下になる。枠が無い・低いときは今までどおり履歴の上端の8px下', () => {
    expect(visibleBandOf(100, 700, 0, null)).toEqual({ top: 108, bottom: 692 })
    expect(visibleBandOf(100, 700, 0, 104)).toEqual({ top: 112, bottom: 692 })
    expect(visibleBandOf(100, 700, 90, 150)).toEqual({ top: 158, bottom: 602 })
  })

  it('表示していない部分に当たったとき、原文の当たり前後の抜粋を返す。長い原文は…で切る', () => {
    const text = '前の長い文章が続きます。'.repeat(4) + '[表示名](https://example.com/ひかり) 後ろの文章が続きます。'.repeat(2)
    const excerpt = excerptAround(text, 'EXAMPLE.com')!
    expect(excerpt).toContain('example.com')
    expect(excerpt.startsWith('…')).toBe(true)
    expect(excerpt.endsWith('…')).toBe(true)
    expect(excerpt.length).toBeLessThan(80)
  })

  it('空の語・原文に無い語では抜粋を返さない', () => {
    expect(excerptAround('abc', '')).toBeNull()
    expect(excerptAround('abc', 'x')).toBeNull()
  })
})
