import { inHiddenTab } from './pjtTabScope'

export const EDGE_FADE_SELECTOR = [
  '.prose-dashboard pre > code',
  '.prose-dashboard table',
  '.markdown-block-editor .cm-scroller',
  '.markdown-block-editor .table-wrapper',
  '.markdown-block-editor .milkdown-slash-menu .tab-group ul',
  '.file-editor',
  '[data-edge-fade]',
].join(', ')

/**
 * **縦の端**（上下）をぼかす箱（2026-12-02 の利用者の指定「スクロールされうる全ての
 * ビューの上端と下端…をフェードアウトさせる」）。
 *
 * **`data-edge-fade-y` を持つ箱に加え、次の2つも縦に送る。**
 *
 * | 箱 | なぜ属性だけで足りないか |
 * |---|---|
 * | `.file-editor` | 透明な打つ層（`<textarea>`）である。見えているのは下の色付きの層なので、印は親（`.file-editor-stack`）へ付ける（[`対象`]） |
 * | `.markdown-block-editor .cm-scroller` | CodeMirror が作る箱で、JSX からは属性を足せない（横の `data-edge` と同じ箱） |
 *
 * **端末（xterm）はここに居ない。** xterm 6 は DOM を送らない（`.xterm-viewport` は空）ので、
 * この見張りでは端を決められない。端末は `TerminalPane` がバッファの位置から決める。
 */
export const EDGE_FADE_Y_SELECTOR = [
  '[data-edge-fade-y]',
  '.file-editor',
  '.markdown-block-editor .cm-scroller',
].join(', ')

export type Edge = 'start' | 'end' | 'both'

export function edgeYOf(box: { scrollTop: number; clientHeight: number; scrollHeight: number }): Edge | null {
  const 上に = box.scrollTop > 1
  const 下に = box.scrollTop + box.clientHeight < box.scrollHeight - 1
  return 上に && 下に ? 'both' : 上に ? 'start' : 下に ? 'end' : null
}

/** 縦の印を付け替える。**溢れていない箱は印を外す**（ぼかす端が無い）。
 *
 * 印を付ける先は、横と同じ [`対象`] に任せる——**透明な打つ層（`.file-editor`）は
 * 親の見えている層へ**付ける必要がある（`対象` の説明を見ること）。
 */
export function measureEdgeY(element: HTMLElement): void {
  読むY(element)()
}

/** 測って、**書く手だけを返す**。読みと書きを交互にすると、そのたびに配置を計算し直す */
function 読むY(element: HTMLElement): () => void {
  const edge = edgeYOf(element)
  const 塗る先 = 対象(element)
  return () => 印(塗る先, 'data-edge-y', edge)
}

/** 変わらない時は書かない */
function 印(element: HTMLElement, name: string, edge: Edge | null) {
  if (element.getAttribute(name) === edge) return
  if (edge === null) element.removeAttribute(name)
  else element.setAttribute(name, edge)
}

export function edgeOf(box: { scrollLeft: number; clientWidth: number; scrollWidth: number }): Edge | null {
  const 左に = box.scrollLeft > 1
  const 右に = box.scrollLeft + box.clientWidth < box.scrollWidth - 1
  return 左に && 右に ? 'both' : 左に ? 'start' : 右に ? 'end' : null
}

function 目印の幅(element: HTMLElement): { start: number; end: number } {
  if (element.classList.contains('cm-scroller')) {
    return { start: element.querySelector<HTMLElement>('.cm-gutters')?.offsetWidth ?? 0, end: 0 }
  }
  if (element.classList.contains('file-editor')) {
    const 番号 = element.parentElement?.querySelector<HTMLElement>('.file-editor-gutter')
    return { start: 番号?.offsetWidth ?? 0, end: element.offsetWidth - element.clientWidth }
  }
  return { start: 0, end: 0 }
}

function 対象(element: HTMLElement): HTMLElement {
  return element.classList.contains('file-editor') ? element.parentElement ?? element : element
}

export function measureEdge(element: HTMLElement): void {
  読む(element)()
}

function 読む(element: HTMLElement): () => void {
  const edge = edgeOf(element)
  const 塗る先 = 対象(element)
  if (edge === null) return () => 印(塗る先, 'data-edge', null)
  const { start, end } = 目印の幅(element)
  return () => {
    for (const [name, value] of [['--edge-start', `${start}px`], ['--edge-end', `${end}px`]]) {
      if (塗る先.style.getPropertyValue(name) !== value) 塗る先.style.setProperty(name, value)
    }
    印(塗る先, 'data-edge', edge)
  }
}

export function installEdgeFades(root: HTMLElement): () => void {
  const 見ている = new Set<HTMLElement>()
  const 全部 = `${EDGE_FADE_SELECTOR}, ${EDGE_FADE_Y_SELECTOR}`
  const 待ち = new Set<HTMLElement>()
  let 予約 = 0
  const 測り直す = () => {
    予約 = 0
    // **読みを全部終えてから書く**
    const 書く: Array<() => void> = []
    for (const element of 待ち) {
      // 裏の PJT タブの箱は測らない。表に戻ると大きさが変わり、`ResizeObserver` が知らせる
      if (!element.isConnected || inHiddenTab(element)) continue
      if (element.matches(EDGE_FADE_SELECTOR)) 書く.push(読む(element))
      if (element.matches(EDGE_FADE_Y_SELECTOR)) 書く.push(読むY(element))
    }
    待ち.clear()
    for (const 書き of 書く) 書き()
  }
  const 頼む = (element: HTMLElement) => {
    待ち.add(element)
    if (予約 === 0) 予約 = requestAnimationFrame(測り直す)
  }
  const 大きさ = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement
      頼む(element.matches(全部) ? element : (element.parentElement?.closest<HTMLElement>(全部) ?? element))
    }
  })
  const 送った = (event: Event) => {
    const element = event.target
    if (element instanceof HTMLElement && 見ている.has(element)) 頼む(element)
  }
  const 動き終えた = (event: Event) => {
    const 箱 = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(全部) : null
    if (箱 && 見ている.has(箱)) 頼む(箱)
  }
  const 付ける = (element: HTMLElement) => {
    if (見ている.has(element)) return
    見ている.add(element)
    大きさ?.observe(element)
    const 中身 = element.firstElementChild
    if (中身) 大きさ?.observe(中身)
    頼む(element)
  }
  const 外す = (element: HTMLElement) => {
    if (!見ている.delete(element)) return
    大きさ?.unobserve(element)
    const 中身 = element.firstElementChild
    if (中身) 大きさ?.unobserve(中身)
  }
  const 探す = (node: Node, 見つけた: (element: HTMLElement) => void) => {
    if (!(node instanceof HTMLElement)) return
    if (node.matches(全部)) 見つけた(node)
    for (const element of node.querySelectorAll<HTMLElement>(全部)) 見つけた(element)
  }
  探す(root, 付ける)
  const 変化 = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) 探す(node, 外す)
      for (const node of record.addedNodes) 探す(node, 付ける)
      const 場所 = record.target instanceof HTMLElement ? record.target : record.target.parentElement
      const 近く = 場所?.closest<HTMLElement>(全部)
      if (近く && 見ている.has(近く)) 頼む(近く)
    }
  })
  変化.observe(root, { childList: true, subtree: true, characterData: true })
  root.addEventListener('scroll', 送った, true)
  root.addEventListener('animationend', 動き終えた)
  root.addEventListener('transitionend', 動き終えた)
  return () => {
    変化.disconnect()
    大きさ?.disconnect()
    root.removeEventListener('scroll', 送った, true)
    root.removeEventListener('animationend', 動き終えた)
    root.removeEventListener('transitionend', 動き終えた)
    if (予約 !== 0) cancelAnimationFrame(予約)
    見ている.clear()
  }
}
