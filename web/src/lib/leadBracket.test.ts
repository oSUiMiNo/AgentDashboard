import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Schema } from '@milkdown/kit/prose/model'
import type { Element, Root } from 'hast'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installLeadBrackets, needsLeadBracketMarks, rehypeLeadBrackets, watchLeadBrackets } from './leadBracket'
import { leadBracketMarks } from '@/components/FileView/markdown/leadBracketPlugin'

afterEach(() => {
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('data-lead-marks')
  document.body.innerHTML = ''
})

const 括弧の幅 = (width: number) =>
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect)

describe('行の頭の開き括弧', () => {
  it('等幅の字を使う部品は、どれも詰めない一覧に入っている', () => {
    const 一覧 = readFileSync(resolve(process.cwd(), 'src/leadBracket.css'), 'utf8')
    const 詰めない = 一覧.slice(一覧.indexOf(':is('), 一覧.indexOf('text-spacing-trim: normal'))
    const 漏れ: string[] = []
    for (const file of globSync('src/**/*.css', { cwd: process.cwd() })) {
      const css = readFileSync(resolve(process.cwd(), file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      for (const [, selector, body] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
        if (!/font(?:-family)?\s*:[^;]*mono/u.test(body!) || /::(?:after|before)/u.test(selector!)) continue
        const 名 = selector!.trim().split(/\s+/)
        if (!名.some((one) => 詰めない.includes(one))) 漏れ.push(`${file} ${selector!.trim()}`)
      }
    }
    expect(漏れ).toEqual([])
    const 並び = 詰めない.slice(4, 詰めない.indexOf(')')).split(',').map((one) => one.trim())
    expect(並び).toContain('.diff')
    const 印の側 = readFileSync(resolve(process.cwd(), 'src/lib/leadBracket.ts'), 'utf8')
    expect(並び.filter((one) => !印の側.includes(`${one},`) && !印の側.includes(`${one}'`))).toEqual([])
  })

  it('括弧の幅が詰まらない時だけ、改行の後の括弧を包む', () => {
    const 木 = (): Root => ({
      type: 'root',
      children: [
        {
          type: 'element', tagName: 'p', properties: {},
          children: [
            { type: 'text', value: '一行目' },
            { type: 'element', tagName: 'br', properties: {}, children: [] },
            { type: 'text', value: '「二行目」' },
          ],
        },
      ],
    })
    const そのまま = 木()
    rehypeLeadBrackets()(そのまま)
    expect((そのまま.children[0] as Element).children).toHaveLength(3)
    括弧の幅(50)
    installLeadBrackets(document.body)
    expect(needsLeadBracketMarks()).toBe(false)
    括弧の幅(100)
    installLeadBrackets(document.body)
    expect(needsLeadBracketMarks()).toBe(true)
    expect(document.body.childNodes).toHaveLength(0)
    const 包む = 木()
    rehypeLeadBrackets()(包む)
    expect((包む.children[0] as Element).children.slice(2)).toEqual([
      { type: 'element', tagName: 'span', properties: { className: ['lead-bracket'] }, children: [{ type: 'text', value: '「' }] },
      { type: 'text', value: '二行目」' },
    ])
  })

  it('改行の後が太字やリンクで始まるときも、中の最初の括弧を包む', () => {
    括弧の幅(100)
    installLeadBrackets(document.body)
    const 要素 = (tagName: string, ...children: Element['children']): Element => ({ type: 'element', tagName, properties: {}, children })
    const 字 = (value: string) => ({ type: 'text' as const, value })
    const 包んだ = (value: string): Element => ({ type: 'element', tagName: 'span', properties: { className: ['lead-bracket'] }, children: [字(value)] })
    const 段落 = 要素('p', 字('一行目'), 要素('br'), 字('\n'), 要素('strong', 要素('a', 字('「太字」'))), 字('「続き」'))
    rehypeLeadBrackets()({ type: 'root', children: [段落] })
    expect(段落.children).toEqual([
      字('一行目'),
      要素('br'),
      字('\n'),
      要素('strong', 要素('a', 包んだ('「'), 字('太字」'))),
      字('「続き」'),
    ])
  })

  it('ファイルの編集側は、行の中の改行の直後が括弧のときも印を付ける', () => {
    const schema = new Schema({
      nodes: {
        doc: { content: 'paragraph+' },
        paragraph: { content: 'inline*' },
        hardbreak: { group: 'inline', inline: true },
        text: { group: 'inline' },
      },
      marks: { strong: {} },
    })
    const 段落 = schema.node('paragraph', null, [
      schema.text('一行目'),
      schema.node('hardbreak'),
      schema.text('「太字」', [schema.mark('strong')]),
      schema.text('「続き」'),
    ])
    expect(leadBracketMarks(schema.node('doc', null, [段落])).map(({ from, to }) => [from, to])).toEqual([[5, 6]])
  })

  it('ファイルの編集側は、覚えた塊が別の位置へ移っても、その位置に印を付ける', () => {
    const schema = new Schema({
      nodes: {
        doc: { content: 'block+' },
        paragraph: { group: 'block', content: 'text*' },
        quote: { group: 'block', content: 'paragraph+' },
        text: {},
      },
    })
    const 括弧 = schema.node('paragraph', null, [schema.text('「括弧」')])
    const 引用 = schema.node('quote', null, [括弧])
    const 前 = schema.node('paragraph', null, [schema.text('前の段落')])
    const 位置 = (...blocks: ReturnType<typeof schema.node>[]) =>
      leadBracketMarks(schema.node('doc', null, blocks)).map(({ from, to }) => [from, to])
    expect(位置(引用)).toEqual([[1, 7]])
    expect(位置(前, 引用, 括弧)).toEqual([[7, 13], [14, 20]])
  })

  it('括弧で始まる箱にだけ印を付け、字が変わったら外し、桁をそろえる所と行の途中には付けない', async () => {
    document.body.innerHTML =
      '<p id="a"><strong>「太字」</strong>の行</p><p id="b">行の<em>「途中」</em></p><pre id="c">「コード」</pre>'
    const stop = watchLeadBrackets(document.body)
    const 印 = () => [...document.querySelectorAll('[data-lead-bracket]')].map((el) => el.id)
    expect(印()).toEqual(['a'])
    document.body.insertAdjacentHTML('beforeend', '<div id="d">（後から）</div>')
    document.querySelector('#a strong')!.firstChild!.nodeValue = '太字'
    await vi.waitFor(() => expect(印()).toEqual(['d']))
    stop()
  })
})
