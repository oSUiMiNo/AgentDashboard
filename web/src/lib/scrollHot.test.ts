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

  it('アイコン（svg）が的でも、祖先の印を外さない', () => {
    /*
      **`pointerover` の的は `HTMLElement` とは限らない。** lucide などのアイコンは
      `SVGElement` で、`HTMLElement` で絞ると祖先をたどれず、印を全部外してしまう
      ——一覧のアイコンに載せた間だけ、つまみが消える（レビューで指摘・2026-12-03）。
    */
    document.body.innerHTML = `<div id="outer"><span id="inner"><svg><path id="p"></path></svg></span></div>`
    document.getElementById('inner')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    expect(document.getElementById('outer')!.hasAttribute('data-scroll-hot')).toBe(true)

    const p = document.getElementById('p')!
    p.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    expect(p.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.getElementById('outer')!.hasAttribute('data-scroll-hot')).toBe(true)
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

  it('同じ親の中を移るとき、祖先の印は書き直さない', async () => {
    /*
      **スクロールすると、ポインタの下の要素は入れ替わる**（ブラウザが `pointerover` を
      出す）。祖先まで毎回付け直すと、`html`・`body` の属性が書き換わり、Chromium が
      画面全体の様式を計算し直す——マークダウンのファイルビュアで1コマ約90msかかった
      原因の1つ（2026-12-03 の実測）。**変わった箱だけ触る**ことをここで固定する。
    */
    document.body.innerHTML = `
      <div id="outer"><span id="a">A</span><span id="b">B</span></div>
    `
    document.getElementById('a')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))

    const 変化: string[] = []
    const 見張り = new MutationObserver((records) => {
      for (const record of records) {
        変化.push(`${(record.target as HTMLElement).id}:${record.attributeName}`)
      }
    })
    見張り.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-scroll-hot'],
    })
    document.getElementById('b')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    見張り.disconnect()

    expect(変化.sort()).toEqual(['a:data-scroll-hot', 'b:data-scroll-hot'])
    expect(document.getElementById('outer')!.hasAttribute('data-scroll-hot')).toBe(true)
    expect(document.documentElement.hasAttribute('data-scroll-hot')).toBe(true)
  })

  it('指を離したら印を外す（ホバーの無い機械で、出たままにならない）', () => {
    /*
      **スマホ・タブレットには `pointerleave` が来ない**（次のタップまで来ない）。
      指を離した時点で外さないと、タップした箱の帯が出たままになる
      （2026-12-02 のレビュー対応）。マウスは離した後も載っているので外さない。
    */
    document.body.innerHTML = `<div id="touch">中</div>`
    const box = document.getElementById('touch')!
    box.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }))
    expect(box.hasAttribute('data-scroll-hot')).toBe(true)

    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }))
    expect(box.hasAttribute('data-scroll-hot')).toBe(true)

    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }))
    expect(box.hasAttribute('data-scroll-hot')).toBe(false)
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
