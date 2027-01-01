import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, editorViewCtx, parserCtx, rootCtx, serializerCtx } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { history } from '@milkdown/kit/plugin/history'
import { undo, redo } from '@milkdown/kit/prose/history'
import { setBlockType } from '@milkdown/kit/prose/commands'
import { EditorState, TextSelection } from '@milkdown/kit/prose/state'
import { configureSourceSchema, protectedSourceSchema, sourceIdentityPlugin, type SourceSession } from '../components/FileView/markdown/sourcePlugin'
import {
  AdjacentMarkdownCheck, joinMarkdownPieces, markdownReadMeter, MarkdownSource, parseFileMarkdown, safeMarkdownUrl,
  verifyMarkdownPieces, type MarkdownPieces,
} from './fileMarkdown'
import { markdownAssetPath } from './markdownAsset'

const editors: Editor[] = []

afterEach(async () => {
  for (const editor of editors.splice(0)) await editor.destroy()
  document.body.replaceChildren()
})

async function open(source: string) {
  const root = document.createElement('div')
  document.body.append(root)
  const changed = vi.fn()
  const failed = vi.fn()
  const session: SourceSession = { book: null, serialize: null, composing: false, lastValue: source, echoes: [], onChange: changed, onError: failed }
  const editor = Editor.make()
    .use(commonmark).use(gfm).use(history)
    .use(protectedSourceSchema).use(sourceIdentityPlugin(session))
    .config((ctx) => {
      ctx.set(rootCtx, root)
      configureSourceSchema(ctx)
    })
  editors.push(editor)
  await editor.create()
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const serializer = ctx.get(serializerCtx)
    const book = new MarkdownSource(source)
    const doc = book.createDoc(ctx.get(parserCtx), serializer, view.state.schema)
    session.book = book
    session.serialize = serializer
    view.updateState(EditorState.create({ doc, plugins: view.state.plugins, selection: TextSelection.atStart(doc) }))
    /** 原文の面で直して戻った時と同じ：いま出している文書を渡して、新しい原文を読み込む */
    const reload = (next: string) => {
      const before = view.state.doc
      const after = new MarkdownSource(next)
      const loaded = after.createDoc(ctx.get(parserCtx), serializer, view.state.schema, { book: session.book!, doc: before })
      session.book = after
      view.updateState(EditorState.create({ doc: loaded, plugins: view.state.plugins, selection: TextSelection.atStart(loaded) }))
      const fresh = new MarkdownSource(next).createDoc(ctx.get(parserCtx), serializer, view.state.schema)
      const kept = new Set(before.content.content)
      return {
        loaded, fresh,
        reused: loaded.content.content.filter((node) => kept.has(node)).length,
        text: () => after.serialize(view.state.doc, serializer),
        verified: () => after.verify(view.state.doc, serializer),
      }
    }
    return {
      view, book, changed, failed, reload,
      text: () => book.serialize(view.state.doc, serializer),
      verified: () => book.verify(view.state.doc, serializer),
    }
  })
}

describe('Markdownの原文保持', () => {
  it.each([
    '', '  \r\n\r\n', '# 日本語\n\n本文です。', '﻿# 見出し\r\n\r\n段落\r\n',
    '見出し\n=======\n\n* そのまま\n* 残す\n',
    '5. 最初\n5. 次\n9. 最後\n',
    '1. 一つ目\n\n2. 二つ目\n\n   続きの段落\n',
    '---\ntitle: 試験\n---\n\n# 本文\n\n<!-- 保持 -->\n\n<br/>\n<br/>\n\n次の段落\n',
    '~~~typescript\nconst value = "```"\n~~~\n\n[参照][link]\n\n[link]: https://example.com "例"\n',
    '| 列1 | 列2 |\n| :--- | ---: |\n| 値 | a\\|b |\n\n- [x] 済み\n- [ ] まだ\n',
    '<details>\n<summary>詳細</summary>\n\n内側\n</details>\n\n本文',
  ])('開いただけで原文を書き換えない：%j', async (source) => {
    const { text, changed } = await open(source)
    expect(text()).toBe(source)
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['    ', '\t', '\r\n    '])('空白だけの文書にも入力できる：%j', async (source) => {
    const { view, text } = await open(source)
    view.dispatch(view.state.tr.insertText('本文', 1))
    expect(view.state.doc.textContent).toBe('本文')
    expect(text()).toContain('本文')
    undo(view.state, view.dispatch)
    expect(text()).toBe(source)
  })

  it.each(['[リンク][danger]', '![画像][danger]'])('参照形式でも危険なURLを初期描画しない：%s', async (reference) => {
    const source = `${reference}\n\n[danger]: javascript:alert(1)\n`
    const { view, text } = await open(source)
    expect(view.dom.querySelector('a[href], img[src]')).toBeNull()
    expect(view.state.doc.firstChild!.type.name).toBe('markdown_source')
    expect(text()).toBe(source)
  })

  it('主要ブロックは原文保護に逃げず編集ノードになる', async () => {
    const { view } = await open('# 題\n\n段落\n\n- 項目\n\n> 引用\n\n```js\nlet x = 1\n```\n\n| 列 |\n| --- |\n| 値 |\n')
    const types: string[] = []
    view.state.doc.forEach((node) => types.push(node.type.name))
    expect(types).toEqual(['heading', 'paragraph', 'bullet_list', 'blockquote', 'code_block', 'table'])
  })

  it('空のセルを含む表も編集できる表になり、書き戻しで空セルに改行を入れない', async () => {
    const source = '| # | 区分 | 工数 |\n|---|---|:---:|\n| 1 | 構築 | 6h |\n|   | **合計** | **119h** |\n'
    const { view, text } = await open(source)
    expect(view.state.doc.firstChild!.type.name).toBe('table')
    expect(text()).toBe(source)
    let pos = -1
    view.state.doc.descendants((node, at) => {
      if (pos < 0 && node.isText && node.text === '構築') pos = at
    })
    view.dispatch(view.state.tr.insertText('環境', pos))
    expect(text()).toContain('環境構築')
    expect(text()).not.toMatch(/<br/i)
  })

  it('一段落だけ変えると他の記法と空行はそのまま残る', async () => {
    const source = '見出し\n=======\n\n\n同じ本文\n\n* そのまま\n* 残す\n\n<!-- 消さない -->\n'
    const { view, text } = await open(source)
    const pos = view.state.doc.child(0).nodeSize + 1
    view.dispatch(view.state.tr.insertText('追記', pos))
    expect(text()).toBe(source.replace('同じ本文', '追記同じ本文'))
  })

  it('同じ本文が二つあっても選んだ方だけ変える', async () => {
    const { view, text } = await open('同じ\n\n同じ')
    const pos = view.state.doc.child(0).nodeSize + 1
    view.dispatch(view.state.tr.insertText('二つ目', pos))
    expect(text()).toBe('同じ\n\n二つ目同じ')
  })

  it('日本語の編集を全てUndoすると原文へ完全に戻りRedoもできる', async () => {
    const source = '見出し\n=======\n\n本文\r\n'
    const { view, text } = await open(source)
    const pos = view.state.doc.firstChild!.nodeSize + 1
    view.dispatch(view.state.tr.insertText('追加', pos))
    expect(text()).toContain('追加本文')
    expect(undo(view.state, view.dispatch)).toBe(true)
    expect(text()).toBe(source)
    expect(redo(view.state, view.dispatch)).toBe(true)
    expect(text()).toContain('追加本文')
  })

  it('前付け情報とHTMLを保ったまま後ろの段落を編集する', async () => {
    const source = '---\ntitle: 原文\n---\n\n<script>alert(1)</script>\n\n本文'
    const { view, text } = await open(source)
    const pos = view.state.doc.child(0).nodeSize + view.state.doc.child(1).nodeSize + 1
    view.dispatch(view.state.tr.insertText('追記', pos))
    expect(text()).toBe(source.replace('本文', '追記本文'))
    expect(document.querySelector('script')).toBeNull()
  })

  it('ブロック移動とUndoで原文の対応を取り違えない', async () => {
    const source = '最初\n\n# 次\n\n最後'
    const { view, text } = await open(source)
    const first = view.state.doc.firstChild!
    view.dispatch(view.state.tr.delete(0, first.nodeSize).insert(view.state.doc.content.size - first.nodeSize, first))
    expect(text()).toBe('# 次\n\n最後\n\n最初')
    undo(view.state, view.dispatch)
    expect(text()).toBe(source)
  })

  it('複製には別のIDを付けて片方だけを編集できる', async () => {
    const { view, text } = await open('本文')
    const first = view.state.doc.firstChild!
    view.dispatch(view.state.tr.insert(first.nodeSize, first))
    expect(view.state.doc.child(0).attrs.sourceId).not.toBe(view.state.doc.child(1).attrs.sourceId)
    view.dispatch(view.state.tr.insertText('後', view.state.doc.child(0).nodeSize + 1))
    expect(text()).toBe('本文\n\n後本文')
  })

  it('前付け情報の意味が変わる移動を拒否する', async () => {
    const source = '---\ntitle: 原文\n---\n\n本文'
    const { view, text, failed } = await open(source)
    const first = view.state.doc.firstChild!
    view.dispatch(view.state.tr.delete(0, first.nodeSize).insert(view.state.doc.content.size - first.nodeSize, first))
    expect(text()).toBe(source)
    expect(failed).toHaveBeenCalledWith(expect.stringContaining('先頭'))
  })

  it('ブロックの種類を変えても周りの空行と識別子を保つ', async () => {
    const { view, text } = await open('本文\n\n\n後ろ')
    const id = view.state.doc.firstChild!.attrs.sourceId
    setBlockType(view.state.schema.nodes.heading!, { level: 2 })(view.state, view.dispatch)
    expect(view.state.doc.firstChild!.attrs.sourceId).toBe(id)
    expect(text()).toBe('## 本文\n\n\n後ろ')
    undo(view.state, view.dispatch)
    expect(text()).toBe('本文\n\n\n後ろ')
  })

  it('分割と結合をUndoしても元の区切りへ戻れる', async () => {
    const source = '前半後半\n\n\n次の段落\n'
    const { view, text } = await open(source)
    view.dispatch(view.state.tr.split(3))
    expect(text()).toBe('前半\n\n後半\n\n次の段落\n')
    expect(view.state.doc.child(0).attrs.sourceId).not.toBe(view.state.doc.child(1).attrs.sourceId)
    view.dispatch(view.state.tr.join(view.state.doc.firstChild!.nodeSize))
    expect(text()).toBe(source)
    undo(view.state, view.dispatch)
    expect(text()).toBe(source)
  })

  it('改行は編集画面でも改行として表示する', async () => {
    const { view, text } = await open('一行目\n二行目')
    expect(view.state.doc.firstChild!.type.name).toBe('paragraph')
    expect(view.dom.querySelector('br')).not.toBeNull()
    expect(text()).toBe('一行目\n二行目')
  })
})

describe('Markdownのリンク', () => {
  it.each(['https://example.com', '../image.png', '/path', '#heading', 'mailto:test@example.com'])('安全な参照を許可する：%s', (url) => {
    expect(safeMarkdownUrl(url)).toBe(true)
  })
  it.each(['javascript:alert(1)', 'JaVa\nScript:alert(1)', 'data:text/html,hello', 'file:///private'])('実行を伴う参照を許可しない：%s', (url) => {
    expect(safeMarkdownUrl(url)).toBe(false)
  })
})

describe('文書に書かれた画像の場所', () => {
  it.each([
    ['参考/画面.png', '/home/u/イシュー/参考/画面.png'],
    ['./参考/画面.png', '/home/u/イシュー/参考/画面.png'],
    ['../共有/図.png', '/home/u/共有/図.png'],
    ['/var/data/a.png', '/var/data/a.png'],
    ['/var/data/../b.png', '/var/data/../b.png'.replace('/data/..', '')],
    ['%E7%94%BB%E9%9D%A2.png?v=1#top', '/home/u/イシュー/画面.png'],
  ])('%s は文書の場所から解決する', (reference, expected) => {
    expect(markdownAssetPath('/home/u/イシュー/計画.md', reference)).toBe(expected)
  })
  it.each(['https://example.com/a.png', 'data:image/png;base64,AAAA', '//cdn.example.com/a.png', '', '../../../../etc/passwd'])('URL・空・根より上は解決しない：%j', (reference) => {
    expect(markdownAssetPath('/home/u/イシュー/計画.md', reference)).toBeNull()
  })
})

/** 種を固定した乱数（mulberry32）。落ちた組み合わせをそのまま再現できる */
function random(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  const below = (size: number) => Math.floor(next() * size)
  return { next, below, pick: <T,>(list: readonly T[]): T => list[below(list.length)]! }
}

const PLAIN = ['段落です。', '二行目の\n続き', '# 見出し', '```\ncode\n```', '> 引用', '- 項目', '|a|b|\n|-|-|\n|1|2|', '<br />', '`code` と **太字**']

const FRAGMENTS = [
  '見出し下線\n===', '見出し\n---', '===', '```js\n閉じていない', '~~~\n閉じていない', '```', '    字下げのコード',
  '- 一つ\n- 二つ', '1. 番号\n2. 二', '2. 二番から', '3) 別の印', '* 星の印', '- 親\n  - 子', '-', '1.', '  字下げの続き',
  '> 引用\n続き', '---', '***', '___', '|a|b|', '|-|-|', '<div>\nあ\n</div>', '<div>', '<!-- 閉じた -->', '<!-- 開いたまま', '-->',
  '<pre>', '</pre>', '<script>', '<br/>\n<br/>', '<span>行内</span>', '[link]: https://example.com "例"', '[other]: /path', '[link]:',
  '"題だけの行"', 'https://example.com', '[参照][link]', '![絵][other]', '[link]', '+++', '+++\na = 1\n+++', '---\ntitle: x\n---',
  '行末の空白  ', 'バックスラッシュ\\', '   ', '> - 引用の中\n> [link]: /x', '- a\n\n  [link]: /y', '[^1]', '[^1]: 脚注', '**閉じない', '# ',
  '段落\n[link]: /lazy', '> ```\n> 中', '- ```\n  中', 'a | b\n--|--',
]

const GAPS = ['\n\n', '\n\n', '\n\n', '\n', '\n\n\n', '\n\n  ', '\n  ', '\n\n    ', '\n \n', '\r\n\r\n', '  \n\n', '\r\n']

function synthetic(rng: ReturnType<typeof random>): MarkdownPieces {
  const size = 1 + rng.below(5)
  const chunks = Array.from({ length: size }, () => rng.pick(rng.next() < 0.6 ? PLAIN : FRAGMENTS))
  return {
    prefix: rng.next() < 0.85 ? '' : rng.pick(['\n', '  ', '    ', '\uFEFF', '\n\n']),
    chunks,
    gaps: Array.from({ length: size - 1 }, () => rng.pick(GAPS)),
    suffix: rng.pick(['', '\n', '\n\n', '  \n', '\r\n']),
  }
}

/** 全体を読んで確かめていた以前の作り。`verify` とは別に書き写し、答えが変わっていないことの物差しにする */
function previousCheck(pieces: MarkdownPieces): boolean {
  const meaning = (nodes: unknown) => JSON.stringify(nodes, (key, value: unknown) =>
    key === 'position' || key === 'spread' || key === 'label' || key === 'referenceType' ? undefined : value)
  const whole = parseFileMarkdown(joinMarkdownPieces(pieces).output).children
  return meaning(pieces.chunks.flatMap((chunk) => parseFileMarkdown(chunk).children)) === meaning(whole)
}

describe('隣どうしだけを読む確かめ', () => {
  const 合成した文書で確かめる = (seed: number) => {
    const rng = random(seed)
    const kept = new AdjacentMarkdownCheck()
    const counts = { same: 0, different: 0, whole: 0, passed: 0, refused: 0, compared: 0, saved: 0 }
    for (let round = 0; round < 2000; round++) {
      const pieces = synthetic(rng)
      const verified = verifyMarkdownPieces(pieces)
      const answer = new AdjacentMarkdownCheck().compare(pieces)
      const label = JSON.stringify(pieces)
      counts[answer] += 1
      counts[verified ? 'passed' : 'refused'] += 1
      // 隣どうしが「同じ」と言う物は必ず全体でも通る。「違う」は全体で確かめ直すので、通る物がまれに混じってよい
      if (answer === 'same') expect(verified, label).toBe(true)
      if (answer === 'different' && verified) counts.saved += 1
      expect(kept.check(pieces), label).toBe(verified)
      // 定義と脚注が無ければ、以前の作りとも同じ
      if (!pieces.chunks.some((chunk) => /\[(?:link|other|\^1)\]/.test(chunk))) {
        counts.compared += 1
        expect(verified, label).toBe(previousCheck(pieces))
      }
    }
    expect(counts.same).toBeGreaterThan(330)
    expect(counts.different).toBeGreaterThan(330)
    expect(counts.compared).toBeGreaterThan(660)
    expect(counts.saved).toBeLessThan(counts.different / 100)
  }

  // 1つに 6000 通りを入れると、PC が混んだ時に1件の制限時間へ届く
  it('合成した文書で、全体を読む確かめと同じ答えになる', () => 合成した文書で確かめる(20261231), 60_000)
  it('合成した文書で、全体を読む確かめと同じ答えになる（2組目）', () => 合成した文書で確かめる(20261232), 60_000)
  it('合成した文書で、全体を読む確かめと同じ答えになる（3組目）', () => 合成した文書で確かめる(20261233), 60_000)

  it('覚えた答えを持ち越して、少しずつ変わる文書でも同じ答えになる', () => {
    const rng = random(7)
    const kept = new AdjacentMarkdownCheck()
    let pieces: MarkdownPieces = { prefix: '', chunks: ['段落です。', '# 見出し'], gaps: ['\n\n'], suffix: '\n' }
    const counts = { passed: 0, refused: 0 }
    for (let round = 0; round < 4000; round++) {
      const chunks = [...pieces.chunks]
      const gaps = [...pieces.gaps]
      const kind = rng.below(4)
      const at = rng.below(chunks.length)
      const fresh = () => rng.pick(rng.next() < 0.7 ? PLAIN : FRAGMENTS)
      if (kind === 0 && chunks.length < 9) {
        chunks.splice(at, 0, fresh())
        gaps.splice(at, 0, rng.pick(GAPS))
      } else if (kind === 1 && chunks.length > 1) {
        chunks.splice(at, 1)
        gaps.splice(Math.min(at, gaps.length - 1), 1)
      } else if (kind === 2 && gaps.length > 0) {
        gaps[rng.below(gaps.length)] = rng.pick(GAPS)
      } else {
        chunks[at] = fresh()
      }
      const next = { ...pieces, chunks, gaps }
      const verified = verifyMarkdownPieces(next)
      expect(kept.check(next), JSON.stringify(next)).toBe(verified)
      counts[verified ? 'passed' : 'refused'] += 1
      // 通らない形は画面でも反映されないので、次は前の文書から変える
      if (verified || rng.next() < 0.2) pieces = next
    }
    expect(counts.passed).toBeGreaterThan(200)
    expect(counts.refused).toBeGreaterThan(200)
  }, 60_000)

  it.each([
    ['先頭の区切り線が、離れた区切り線と前付け情報になる', ['---', '本文', '中', '---'], false],
    ['途中の区切り線は前付け情報ではない', ['本文', '---', '中', '---'], true],
    ['離れた定義を指す参照', ['[参照][link]', '中', '[link]: https://example.com'], true],
  ])('%s', (_name, chunks, expected) => {
    const pieces = { prefix: '', chunks, gaps: chunks.slice(1).map(() => '\n\n'), suffix: '\n' }
    expect(verifyMarkdownPieces(pieces)).toBe(expected)
    expect(new AdjacentMarkdownCheck().check(pieces)).toBe(expected)
  })
})

const EDITED = [
  '# 見出し\n\n段落の一つ目。\n\n- 箇条書き\n- 二つ目\n\n> 引用\n\n```js\nlet x = 1\n```\n\n| 列 |\n| --- |\n| 値 |\n\n<!-- 消さない -->\n\n最後の段落。\n',
  '---\ntitle: 原文\n---\n\n見出し\n=======\n\n本文  \n続き\n\n\n1. 一\n2. 二\n\n***\n\n<br/>\n<br/>\n\n末尾',
  '本文\r\n\r\n[参照][link]\r\n\r\n次の段落\r\n\r\n[link]: https://example.com "例"\r\n\r\n- [ ] まだ\r\n',
]

describe('編集を続けても、全体を読む確かめと同じ原文になる', () => {
  it.each(EDITED.map((source, index) => [index, source]))('合成した文書 %i', async (index, source) => {
    const { view, text, verified } = await open(source as string)
    const rng = random(100 + (index as number))
    const attempt = (run: () => string) => {
      try {
        return { output: run() }
      } catch (error) {
        return { refused: (error as Error).message }
      }
    }
    const counts = { passed: 0, changed: 0 }
    let before = source
    for (let round = 0; round < 160; round++) {
      const { state } = view
      const positions: number[] = []
      state.doc.descendants((node, at) => {
        if (node.isTextblock) for (let offset = 0; offset <= node.content.size; offset++) positions.push(at + 1 + offset)
      })
      const at = rng.pick(positions)
      const block = rng.below(state.doc.childCount)
      const start = Array.from({ length: block }, (_, i) => state.doc.child(i).nodeSize).reduce((a, b) => a + b, 0)
      const kind = rng.below(7)
      const transaction = state.tr
      try {
        if (kind === 0) transaction.insertText(rng.pick(['字', ' ', '-', '#', '`', '<', '[', '|', '\\', '*']), at)
        else if (kind === 1) transaction.delete(Math.max(0, at - 1), at)
        else if (kind === 2) transaction.split(at)
        else if (kind === 3 && block > 0) transaction.join(start)
        else if (kind === 4) {
          const moved = state.doc.child(block)
          transaction.delete(start, start + moved.nodeSize)
          transaction.insert(rng.next() < 0.5 ? 0 : transaction.doc.content.size, moved)
        } else if (kind === 5) undo(state, view.dispatch)
        else redo(state, view.dispatch)
        if (transaction.docChanged) view.dispatch(transaction)
      } catch {
        continue
      }
      const fast = attempt(text)
      expect(fast, `${round}回目`).toEqual(attempt(verified))
      if ('output' in fast) {
        counts.passed += 1
        if (fast.output !== before) counts.changed += 1
        before = fast.output!
      }
    }
    expect(counts.passed).toBeGreaterThan(100)
    expect(counts.changed).toBeGreaterThan(50)
  }, 60_000)
})

describe('定義を持つ文書', () => {
  it('参照のリンクと定義がある文書でも、ほかの段落を編集できる', async () => {
    const source = '本文\n\n[参照][link]\n\n[link]: https://example.com "例"\n'
    const { view, text, verified, failed } = await open(source)
    view.dispatch(view.state.tr.insertText('追記', 1))
    expect(text()).toBe(source.replace('本文', '追記本文'))
    expect(verified()).toBe(text())
    expect(failed).not.toHaveBeenCalledWith(expect.any(String))
  })
})

describe('1打で読み直す量', () => {
  it('長い文書に1字足しても、読むのは文書の長さの1割に満たない', async () => {
    let source = ''
    for (let n = 1; new TextEncoder().encode(source).length < 46 * 1024; n++) {
      source += `## 節${n}\n\n目印${n} これは読み直す量を数えるための段落で、**太字**と[リンク](https://example.com/${n})を含む。\n\n- 項目${n}\n- 次の項目\n\n`
    }
    const { view } = await open(source)
    const type = (letter: string) => view.dispatch(view.state.tr.insertText(letter, view.state.doc.child(0).nodeSize + 1))
    type('一')
    markdownReadMeter.characters = 0
    type('二')
    expect(view.state.doc.child(1).textContent).toContain('二一目印1')
    expect(markdownReadMeter.characters).toBeGreaterThan(0)
    expect(markdownReadMeter.characters).toBeLessThan(source.length / 10)
  }, 60_000)
})

describe('原文の面で直して戻った時', () => {
  const SOURCE = '# 見出し\n\n一つ目\n\n* 項目\n* 項目2\n\n同じ段落\n\n同じ段落\n\n<!-- 残す -->\n\n最後\n'
  /** 節の身元（`sourceId`）と、部品が後から書く見出しの `id` を除いて比べる */
  const shape = (doc: { toJSON: () => unknown }) => JSON.stringify(doc.toJSON()).replace(/"(?:sourceId|id)":"[^"]*"/g, '')
  const ids = (doc: { content: { content: readonly { attrs: Record<string, unknown> }[] } }) =>
    doc.content.content.map((node) => node.attrs.sourceId)

  it('変わったブロックだけを作り直し、出来上がりは一から読んだ時と同じ', async () => {
    const { reload } = await open(SOURCE)
    const next = SOURCE.replace('一つ目', '一つ目に追記')
    const after = reload(next)
    expect(after.reused).toBe(after.loaded.childCount - 1)
    expect(shape(after.loaded)).toBe(shape(after.fresh))
    expect(new Set(ids(after.loaded)).size).toBe(after.loaded.childCount)
    expect(after.text()).toBe(next)
  })

  it('整形の面で直した後に戻っても、直したブロックの続きから編集できる', async () => {
    const { view, text, reload } = await open(SOURCE)
    view.dispatch(view.state.tr.insertText('先頭に足す', 7))
    const middle = text()
    const after = reload(middle.replace('最後', '最後に追記'))
    // 作り直すのは、整形の面で直した所と、原文の面で直した所の2つ
    expect(after.reused).toBe(after.loaded.childCount - 2)
    expect(shape(after.loaded)).toBe(shape(after.fresh))
    view.dispatch(view.state.tr.insertText('さらに', 7))
    expect(after.text()).toBe(middle.replace('先頭に足す', 'さらに先頭に足す').replace('最後', '最後に追記'))
    expect(after.text()).toBe(after.verified())
  })

  it('ブロックを足す・消す・入れ替えても、一から読んだ時と同じ', async () => {
    const { reload } = await open(SOURCE)
    for (const next of [
      SOURCE.replace('同じ段落\n\n同じ段落', '同じ段落'),
      SOURCE.replace('一つ目\n\n', ''),
      '最後\n\n同じ段落\n\n同じ段落\n\n同じ段落\n\n# 見出し\n',
      '---\ntitle: 前付け\n---\n\n' + SOURCE,
      SOURCE,
      '',
      SOURCE,
    ]) {
      const after = reload(next)
      expect(shape(after.loaded), next).toBe(shape(after.fresh))
      expect(new Set(ids(after.loaded)).size, next).toBe(after.loaded.childCount)
      expect(after.text()).toBe(next)
      expect(after.verified()).toBe(next)
    }
  })

  it.each([['見出し', 'a# X', 'heading'], ['区切り線', 'a--- X', 'hr']])('段落に残った字が、読み直すと%sになる時は、その形で開く', async (_, first, type) => {
    const { view, text, reload } = await open(`${first}\n\nb\n`)
    view.dispatch(view.state.tr.delete(first.length, first.length + 1))
    view.dispatch(view.state.tr.delete(1, 2))
    const after = reload(text().replace('b', 'c'))
    expect(after.loaded.firstChild!.type.name).toBe(after.fresh.firstChild!.type.name)
    expect(after.loaded.firstChild!.type.name).toBe(type)
    expect(shape(after.loaded)).toBe(shape(after.fresh))
  })

  it('参照の定義が変わった時は、同じ原文のブロックも読み直す', async () => {
    const { reload } = await open('[例][a] を見る\n\n段落\n\n[a]: https://example.com/1\n')
    const after = reload('[例][a] を見る\n\n段落\n\n[a]: https://example.com/2\n')
    expect(after.reused).toBe(0)
    expect(shape(after.loaded)).toBe(shape(after.fresh))
  })
})

describe('開いた後の先読み', () => {
  it('済ませておくと、最初の1打で読むのは変わった所だけになる', async () => {
    const source = Array.from({ length: 60 }, (_, n) => `## 節${n}\n\n段落${n}の本文です。\n`).join('\n')
    const { view, book, text } = await open(source)
    let turns = 0
    while (!book.warm(performance.now() + 1)) turns += 1
    expect(turns).toBeLessThan(1000)
    markdownReadMeter.characters = 0
    view.dispatch(view.state.tr.insertText('字', 2))
    expect(text()).toContain('字')
    expect(markdownReadMeter.characters).toBeGreaterThan(0)
    expect(markdownReadMeter.characters).toBeLessThan(source.length / 10)
  })

  it('参照の定義が多い文書でも、1回の先読みは決めた時間で手を止め、いつかは終わる', () => {
    const book = new MarkdownSource(Array.from({ length: 600 }, (_, n) =>
      `[例${n}][r${n}] を見る\n\n[r${n}]: https://example.com/${n}\n`).join('\n'))
    const pieces = {
      prefix: book.prefix,
      chunks: book.slices.map((slice) => slice.raw),
      gaps: book.slices.slice(0, -1).map((slice) => slice.gap),
      suffix: book.suffix,
    }
    const check = new AdjacentMarkdownCheck()
    let longest = 0
    let turns = 0
    for (let done = false; !done && turns < 2000; turns += 1) {
      const start = performance.now()
      done = check.warm(pieces, start + 5)
      longest = Math.max(longest, performance.now() - start)
    }
    // 参照の計算をまとめて行う形だと1回で約0.5秒止まり、覚えた所を通り直すだけで時間を使い切って終わらない
    expect(turns).toBeLessThan(2000)
    expect(longest).toBeLessThan(200)
  })

  it('持ち時間が無くても、1回で必ず1つは進む', () => {
    const chunks = Array.from({ length: 20 }, (_, n) => `[例${n}] の段落`)
    const pieces = { prefix: '', chunks: [...chunks, '[例1]: https://example.com'], gaps: chunks.map(() => '\n\n'), suffix: '\n' }
    const check = new AdjacentMarkdownCheck()
    let turns = 0
    while (turns < 200 && !check.warm(pieces, 0)) turns += 1
    expect(turns).toBeLessThan(200)
  })
})
