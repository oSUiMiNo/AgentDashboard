export interface 場の姿 {
  長さ: number
  手前?: number
  奥?: number
  広さ?: number
  流れ: number
  強さ: number
  光: number
  濃さ: number
}

export interface ScrollLens {
  el: HTMLElement
  update(姿: 場の姿): void
  remove(): void
}

export function createScrollLens(doc: Document): {
  attach(つまみ: HTMLElement, 軸: 'y' | 'x', 決めた倍?: number): ScrollLens
  prepare(軸: 'y' | 'x'): void
}
