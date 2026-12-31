/**
 * React に、編集面の選択位置を控えさせない。
 *
 * React は、焦点が `contentEditable === 'true'` の要素に在る間、**画面のどこかを描き直す
 * たびに**その中の全部の節を数えて、選択の位置を控える（描き直しで選択が消えた時に戻す
 * ため）。編集面の中を描くのは ProseMirror で React は触らないので、控えは要らない。
 * 文書が長いほど重く、隣のセッションの更新が届くだけでも起きる。
 *
 * React が見るのはこの1つの値だけなので、読んだ時の返事だけを変える。属性と
 * `isContentEditable` は変わらず、打つ働きには効かない。
 */
export function hideFromReactSelection(dom: HTMLElement): void {
  const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'contentEditable')
  if (!native?.get || !native.set) return
  Object.defineProperty(dom, 'contentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      const value = native.get!.call(this) as string
      return value === 'true' ? 'inherit' : value
    },
    set(this: HTMLElement, value: string) {
      native.set!.call(this, value)
    },
  })
}
