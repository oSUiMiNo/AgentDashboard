import { installScrollHot } from './scrollHot'

/**
 * スクロールバーは、**その箱にポインタが載っている間だけ**見える（利用者の指定・2026-12-02）。
 *
 * **見た目そのものは jsdom では確かめられない**（CSS を1バイトも当てない）。ここで見るのは
 * **印の付け替え**——載った箱とその祖先だけに付き、離れたら外れること。画素の側は
 * 実物の Chrome で測った（`index.css` の注記と実行レポート）。
 */
describe('スクロールバーの印（data-scroll-hot）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    installScrollHot()
  })

  it('載った箱とその祖先に付き、入れ子の外側にも届く', () => {
    document.body.innerHTML = `
      <div id="outer"><div id="middle"><span id="inner">中</span></div></div>
    `
    const inner = document.getElementById('inner')!
    inner.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: null }))

    expect(inner.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.getElementById('middle')!.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.getElementById('outer')!.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.documentElement.hasAttribute('data-scroll-hot')).toBe(true)
  })

  it('別の箱へ移ると、前に付けた印は外れる', () => {
    document.body.innerHTML = `
      <div id="a"><span id="a-in">A</span></div>
      <div id="b"><span id="b-in">B</span></div>
    `
    document
      .getElementById('a-in')!
      .dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: null }))
    expect(document.getElementById('a')!.hasAttribute('data-scroll-hot')).toBe(true)

    document
      .getElementById('b-in')!
      .dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: null }))
    expect(document.getElementById('b')!.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.getElementById('a')!.hasAttribute('data-scroll-hot')).toBe(false)
  })

  it('窓の外へ出たら、印は全部外れる', () => {
    document.body.innerHTML = `<div id="only">中</div>`
    const only = document.getElementById('only')!
    only.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: null }))
    expect(only.hasAttribute('data-scroll-hot')).toBe(true)

    // **`pointerout` では外さない。** `relatedTarget` が無いのは窓の外へ出たときだけで
    // なく、描き直しで指の下の要素が DOM から外れたときにもなる（帯が勝手に消える）
    only.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: null }))
    expect(only.hasAttribute('data-scroll-hot')).toBe(true)

    document.documentElement.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }))
    expect(only.hasAttribute('data-scroll-hot')).toBe(false)
    expect(document.documentElement.hasAttribute('data-scroll-hot')).toBe(false)
  })
})
