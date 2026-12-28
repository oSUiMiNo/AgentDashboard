import type { Locator } from '@playwright/test'

export interface LineInk {
  text: string
  tag: string
  /** 行を持つ箱の左端から、最初の字の線の左端まで（px） */
  ink: number
}

/** `target` の中の行ごとに、最初の字の線がどこから始まるかを、撮った画像の画素で測る。 */
export async function lineInks(target: Locator): Promise<LineInk[]> {
  const page = target.page()
  const lines = await target.evaluate((root) => {
    const found: { text: string; tag: string; left: number; top: number; bottom: number; size: number }[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let last: { block: Element; top: number } | null = null
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      let block = node.parentElement!
      while (getComputedStyle(block).display === 'inline') block = block.parentElement!
      const box = block.getBoundingClientRect()
      const style = getComputedStyle(block)
      const zoom = box.width / (block as HTMLElement).offsetWidth || 1
      for (let at = 0; at < node.data.length; at += 1) {
        if (!node.data[at]!.trim()) continue
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + 1)
        const rect = range.getClientRects()[0]
        if (!rect || rect.width === 0 || rect.height === 0) continue
        if (last !== null && last.block === block && Math.abs(last.top - rect.top) < rect.height / 2) continue
        last = { block, top: rect.top }
        found.push({
          text: node.data.slice(at, at + 12),
          tag: block.tagName.toLowerCase(),
          left: box.left + (parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)) * zoom,
          top: rect.top,
          bottom: rect.bottom,
          size: parseFloat(style.fontSize) * zoom,
        })
      }
    }
    return found.filter(({ top, bottom }) => top >= 0 && bottom <= innerHeight)
  })
  const shot = (await page.screenshot()).toString('base64')
  return page.evaluate(
    async ({ shot, lines }) => {
      const bytes = Uint8Array.from(atob(shot), (one) => one.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const context = canvas.getContext('2d')!
      context.drawImage(bitmap, 0, 0)
      const scale = bitmap.width / innerWidth
      return lines.map(({ text, tag, left, top, bottom, size }) => {
        const x = Math.max(0, Math.round((left - 3) * scale))
        const y = Math.round(top * scale)
        const width = Math.round((size * 1.3 + 3) * scale)
        const height = Math.round((bottom - top) * scale)
        const { data } = context.getImageData(x, y, width, height)
        const light = (at: number) => data[at]! * 0.3 + data[at + 1]! * 0.59 + data[at + 2]! * 0.11
        const ground = light(0)
        let most = 0
        for (let at = 0; at < data.length; at += 4) most = Math.max(most, Math.abs(light(at) - ground))
        for (let column = 0; column < width; column += 1) {
          for (let row = 0; row < height; row += 1) {
            if (Math.abs(light((row * width + column) * 4) - ground) > most * 0.4) {
              return { text, tag, ink: (x + column) / scale - left }
            }
          }
        }
        return { text, tag, ink: Number.NaN }
      })
    },
    { shot, lines },
  )
}
