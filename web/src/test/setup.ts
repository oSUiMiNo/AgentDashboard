// Vitest の共通セットアップ。toBeInTheDocument などの DOM 向けマッチャを有効にする。
import '@testing-library/jest-dom/vitest'
import { afterAll } from 'vitest'

/**
 * Milkdown の時計（`@milkdown/ctx` の Timer）は、待ち合わせが済んだ後も**3秒経つと必ず**
 * `removeEventListener` を呼ぶ。ファイルの最後の3秒に編集面を作ると、それが jsdom を畳んだ
 * 後に走り、`removeEventListener is not defined` の捕まえられない例外になる。
 * 時計は窓へ `…Ready` の名前で聞き耳を立てるので、その最後の時刻から3秒が過ぎるまでだけ待つ。
 */
const milkdownTimerMs = 3_000
let lastMilkdownTimer = 0
const addListener = globalThis.addEventListener
globalThis.addEventListener = function (...args: Parameters<typeof addListener>) {
  if (/Ready$/.test(args[0])) lastMilkdownTimer = Date.now()
  return addListener.apply(globalThis, args)
} as typeof addListener
afterAll(async () => {
  const remaining = lastMilkdownTimer + milkdownTimerMs + 100 - Date.now()
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
}, milkdownTimerMs + 2_000)

const virtualListScrollResetMs = 150
const realNow = performance.now.bind(performance)
const realSetTimeout = globalThis.setTimeout
let lastScroll = -Infinity
globalThis.addEventListener('scroll', () => { lastScroll = realNow() }, true)
afterAll(async () => {
  const remaining = lastScroll + virtualListScrollResetMs + 50 - realNow()
  if (remaining > 0) await new Promise((resolve) => realSetTimeout(resolve, remaining))
})

if (typeof globalThis.IntersectionObserver === 'undefined') {
  globalThis.IntersectionObserver = class implements IntersectionObserver {
    readonly root = null
    readonly rootMargin = '0px'
    readonly scrollMargin = '0px'
    readonly thresholds = [0]
    private readonly targets = new Set<Element>()
    private readonly callback: IntersectionObserverCallback

    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback
    }

    observe(target: Element) {
      this.targets.add(target)
      queueMicrotask(() => {
        if (!this.targets.has(target)) return
        const rect = target.getBoundingClientRect()
        this.callback([{
          target, time: performance.now(), isIntersecting: true, intersectionRatio: 1,
          boundingClientRect: rect, intersectionRect: rect, rootBounds: null,
        }], this)
      })
    }

    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
    takeRecords(): IntersectionObserverEntry[] { return [] }
  }
}

/**
 * jsdom に足りないものを補う。
 *
 * jsdom はレイアウトを持たないので、**要素の大きさが常に 0** で返り、`ResizeObserver`
 * そのものが存在しない。仮想化（TanStack Virtual）は「表示領域の大きさ」から描く行を
 * 決めるため、このままだと 1 行も描かれず、表示の検証ができない。
 *
 * ここで補うのはテスト環境の欠落であって、製品コードの都合ではない。コンポーネント側に
 * テスト専用の分岐を入れずに済ませるため、埋めるのはこの1箇所に閉じている。
 */
const VIEWPORT = { width: 800, height: 600 }
const ROW = 30

// xterm.js は端末を開くときに画面の解像度倍率を `matchMedia` で見る。jsdom には無い
if (typeof globalThis.matchMedia !== 'function') {
  globalThis.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof globalThis.matchMedia
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    private readonly callback: ResizeObserverCallback

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }

    observe(target: Element) {
      // 監視を始めた時点で1回知らせる。実ブラウザも初回に必ず1回呼ぶ
      this.callback(
        [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      )
    }

    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
}

// 大きさを持たせる。スクロール領域は表示領域ぶん、行は1行ぶんの高さを返す
Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
  configurable: true,
  value(this: HTMLElement): DOMRect {
    const isRow = this.dataset.index !== undefined
    const height = isRow ? ROW : VIEWPORT.height
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: VIEWPORT.width,
      bottom: height,
      width: VIEWPORT.width,
      height,
      toJSON: () => ({}),
    } as DOMRect
  },
})

for (const [property, value] of [
  ['clientWidth', VIEWPORT.width],
  ['clientHeight', VIEWPORT.height],
  ['offsetWidth', VIEWPORT.width],
  ['offsetHeight', VIEWPORT.height],
] as const) {
  Object.defineProperty(HTMLElement.prototype, property, {
    configurable: true,
    get() {
      return value
    },
  })
}

/**
 * jsdom に無いポインタ捕捉の口を生やす（帯の設計§11-1・フェーズ1の実測）。
 *
 * `radix-ui` の Select は、トリガーを押した瞬間に `hasPointerCapture` を呼ぶ。jsdom は
 * これを実装していないので、**素のままだと `TypeError` で開かない**——「開かない」ではなく
 * 「例外で落ちる」形なので、テストの側からは原因が見えにくい。
 *
 * 実測（2026-08-31）：この4本を生やすと**開いて選べる**（トリガーの表示が選んだ値へ
 * 変わるところまで確認）。キーボード（Enter）でも開く。
 *
 * **測る前は「開けないかもしれないから、開閉の中身は E2E に任せる」と決めていた。**
 * 4本の1行関数で済むと分かったので方針ごと畳んだ（設計§9）。上の `matchMedia` と
 * `ResizeObserver` がここに在るのと同じ理由——**足りないのは環境であって、作りではない。**
 */
for (const name of [
  'hasPointerCapture',
  'setPointerCapture',
  'releasePointerCapture',
  'scrollIntoView',
] as const) {
  if (typeof HTMLElement.prototype[name] !== 'function') {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      // `hasPointerCapture` だけは真偽を返す。捕捉していないことにする
      value: name === 'hasPointerCapture' ? () => false : () => {},
    })
  }
}

/*
  **`Range` にも矩形が無い。** ファイルビュアの「探す」は当たりの `Range` を測って
  遡る箱を送るので（`lib/fileSearch.ts`）、無いと**効果の中で例外になり、件数の表示
  ごと落ちる**。

  返すのは**すべて 0 の矩形**である。jsdom はレイアウトを持たないので、それ以外の値は
  作り話にしかならない——**送り先の位置そのものは `scrollOffsetFor` の単体テストが
  数値で確かめている**（測る側と決める側を分けてあるのはこのため）。
*/
if (typeof Range.prototype.getBoundingClientRect !== 'function') {
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(): DOMRect {
      const rect = {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      }
      return { ...rect, toJSON: () => rect } as DOMRect
    },
  })
}

/*
  **ブロックエディタ（ProseMirror）が呼ぶものを補う**（メモ フェーズ1 の実測）。

  入れないと、**assertion が全部通っても run の終了コードが 1 になる**——
  `scrollToSelection` が矩形を引きに行き、jsdom に無い口で例外になる。
  assertion は通っているので、**テストの側からは何が悪いのか見えない。**

  上の `getBoundingClientRect` は `HTMLElement.prototype` に置いてあり、あちらは
  仮想化のために**実際の大きさ**を返している。ここで `Element.prototype` へ 0 の矩形を
  置いても、**HTML の要素には効かない**（より近い `HTMLElement` 側が勝つ）ので、
  あちらの値は壊れない。

  `Range` の矩形は上で既に補ってあるので、ここでは**足りていない `getClientRects` と
  座標からの引き当てだけ**を足す。
*/
const 空の矩形 = () => {
  const rect = {
    x: 0,
    y: 0,
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    width: 0,
    height: 0,
  }
  return { ...rect, toJSON: () => rect } as DOMRect
}

for (const proto of [Range.prototype, Element.prototype]) {
  if (typeof (proto as { getClientRects?: unknown }).getClientRects !== 'function') {
    Object.defineProperty(proto, 'getClientRects', {
      configurable: true,
      value: () => Object.assign([空の矩形()], { item: () => 空の矩形() }),
    })
  }
}

// **座標から要素を引く口。** `prosemirror-view` が選択の位置合わせで呼ぶ
const shadowRoot = (globalThis as { ShadowRoot?: { prototype: object } }).ShadowRoot
for (const proto of [Document.prototype, shadowRoot?.prototype].filter(
  (value): value is object => value !== undefined,
)) {
  for (const [name, value] of [
    ['elementFromPoint', () => null],
    ['elementsFromPoint', () => []],
  ] as const) {
    if (typeof (proto as Record<string, unknown>)[name] !== 'function') {
      Object.defineProperty(proto, name, { configurable: true, value })
    }
  }
}
