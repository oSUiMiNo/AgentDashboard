import { afterEach, describe, expect, it } from 'vitest'
import { Crepe } from '@milkdown/crepe'
import { editorViewCtx } from '@milkdown/kit/core'
import type { EditorView } from '@milkdown/kit/prose/view'
import { enhanceEditorControls } from './accessibility'
import { markdownEditorConfig } from './editorConfig'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  document.body.replaceChildren()
})

const SOURCE = '- [ ] 確かめる\n- 親の項目\n  - [x] 子の項目\n\n```js\nlet x = 1\n```\n\n本文\n'

async function open(readOnly = () => false) {
  const root = document.createElement('div')
  document.body.append(root)
  cleanups.push(enhanceEditorControls(root, readOnly))
  const crepe = new Crepe({ ...markdownEditorConfig(root, () => {}), defaultValue: SOURCE })
  await crepe.create()
  cleanups.push(async () => { await crepe.destroy() })
  let view!: EditorView
  crepe.editor.action((ctx) => { view = ctx.get(editorViewCtx) })
  await settled()
  return { root, crepe, view }
}

/** 部品（Vue）の描き直しと、見張りの呼び出しを待つ */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 30))

/** 全部を見直す（見張りを新しく掛ける）と何も変わらないこと＝変わった所だけの直しに漏れが無い */
function expectSameAsFullPass(root: HTMLElement, readOnly = () => false) {
  const before = root.innerHTML
  enhanceEditorControls(root, readOnly)()
  expect(root.innerHTML).toBe(before)
}

const checkboxes = (root: HTMLElement) => [...root.querySelectorAll('.label-wrapper[role="checkbox"]')]
  .map((wrapper) => `${wrapper.getAttribute('aria-label')}:${wrapper.getAttribute('aria-checked')}`)

function textAt(view: EditorView, text: string): number {
  let found = -1
  view.state.doc.descendants((node, at) => {
    if (found < 0 && node.isText && node.text?.includes(text)) found = at + node.text.indexOf(text)
  })
  return found
}

function itemAt(view: EditorView, text: string): number {
  const $pos = view.state.doc.resolve(textAt(view, text))
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === 'list_item') return $pos.before(depth)
  }
  throw new Error('項目がありません')
}

describe('編集面の部品の印', () => {
  it('開いた時は、全部の部品に付く', async () => {
    const { root } = await open()
    expect(checkboxes(root)).toEqual(['確かめる:false', '子の項目:true'])
    expect(root.querySelector('.milkdown-code-block .copy-button')?.getAttribute('aria-label')).toBe('コードをコピー')
    expect(root.querySelector('.milkdown-code-block .language-button')?.getAttribute('aria-label')).toContain('言語：')
    expectSameAsFullPass(root)
  })

  it('字を変えた項目は名前が変わる（入れ子の外側の項目も）', async () => {
    const { root, view } = await open()
    view.dispatch(view.state.tr.insertText('先に', textAt(view, '確かめる')))
    view.dispatch(view.state.tr.setNodeMarkup(itemAt(view, '親の項目'), undefined,
      { ...view.state.doc.nodeAt(itemAt(view, '親の項目'))!.attrs, checked: false }))
    await settled()
    view.dispatch(view.state.tr.insertText('小さい', textAt(view, '子の項目')))
    await settled()
    expect(checkboxes(root)).toEqual(['先に確かめる:false', expect.stringContaining('小さい子の項目:false'), '小さい子の項目:true'])
    expectSameAsFullPass(root)
  })

  it('項目を足す・消すと、足した項目に付き、残りは変わらない', async () => {
    const { root, view } = await open()
    const at = itemAt(view, '確かめる')
    const item = view.state.doc.nodeAt(at)!
    view.dispatch(view.state.tr.insert(at + item.nodeSize, item.type.create({ ...item.attrs, checked: true }, item.content)))
    await settled()
    expect(checkboxes(root)).toEqual(['確かめる:false', '確かめる:true', '子の項目:true'])
    expectSameAsFullPass(root)
    view.dispatch(view.state.tr.delete(at, at + item.nodeSize))
    await settled()
    expect(checkboxes(root)).toEqual(['確かめる:true', '子の項目:true'])
    expectSameAsFullPass(root)
  })

  it('普通の箇条書きへ変えた後も、全部を見直した時と同じ印になる', async () => {
    const { root, view } = await open()
    const at = itemAt(view, '子の項目')
    view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...view.state.doc.nodeAt(at)!.attrs, checked: null }))
    await settled()
    expectSameAsFullPass(root)
  })

  it('項目の印の欄が消えると、済んだ印も外れる', async () => {
    const { root } = await open()
    const item = root.querySelector('li[data-checked="true"]')!
    item.querySelector(':scope > .label-wrapper')!.remove()
    await settled()
    expect(item.hasAttribute('data-checked')).toBe(false)
    expectSameAsFullPass(root)
  })

  // Crepe の表は jsdom では中身が描かれないので、同じ形の DOM を置いて見る
  it('表のセルの中の節を選んでいる間だけ、そのセルに印が付く', async () => {
    const { root } = await open()
    const table = document.createElement('div')
    table.className = 'milkdown-table-block'
    table.innerHTML = '<table><tbody><tr><td><p><span>一</span></p></td><td><p>二</p></td></tr></tbody></table>'
    root.querySelector('.milkdown')!.append(table)
    const [first, second] = [...table.querySelectorAll('td')]
    const node = table.querySelector('span')!
    await settled()
    node.classList.add('ProseMirror-selectednode')
    await settled()
    expect([first!.hasAttribute('data-has-selected'), second!.hasAttribute('data-has-selected')]).toEqual([true, false])
    expectSameAsFullPass(root)
    node.classList.remove('ProseMirror-selectednode')
    await settled()
    expect(first!.hasAttribute('data-has-selected')).toBe(false)
    second!.querySelector('p')!.innerHTML = '<img class="ProseMirror-selectednode">'
    await settled()
    expect(second!.hasAttribute('data-has-selected')).toBe(true)
    second!.querySelector('img')!.remove()
    await settled()
    expect(second!.hasAttribute('data-has-selected')).toBe(false)
    expectSameAsFullPass(root)
  })

  it('リンクの吹き出しが開いている間だけ、器に印が付く', async () => {
    const { root } = await open()
    const host = root.querySelector('.milkdown')!
    const preview = document.createElement('div')
    preview.className = 'milkdown-link-preview'
    host.append(preview)
    await settled()
    expect(host.hasAttribute('data-link-open')).toBe(false)
    preview.setAttribute('data-show', 'true')
    await settled()
    expect(host.getAttribute('data-link-open')).toBe('true')
    preview.setAttribute('data-show', 'false')
    await settled()
    expect(host.hasAttribute('data-link-open')).toBe(false)
    preview.setAttribute('data-show', 'true')
    await settled()
    preview.remove()
    await settled()
    expect(host.hasAttribute('data-link-open')).toBe(false)
  })

  it('読み取り専用を切り替えると、全部の部品に届く', async () => {
    let readOnly = false
    const { root, crepe } = await open(() => readOnly)
    readOnly = true
    crepe.setReadonly(true)
    await settled()
    expect([...root.querySelectorAll('.label-wrapper[role="checkbox"]')].map((el) => el.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    expectSameAsFullPass(root, () => readOnly)
  })
})
