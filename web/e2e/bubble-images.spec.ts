import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { answer, arrived, live } from './fold-input'
import { archiveAll } from './helpers'

const saved = process.env.BUBBLE_SHOTS
const bubble = '[data-testid="user-bubble"]'
const picture = '[data-testid="transcript-image"]'
const blank = '[data-testid="transcript-image-blank"]'

async function shot(page: Page, name: string) {
  if (saved) await page.screenshot({ path: `${saved}/${name}.png` })
}

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

async function 送った画像が吹き出しに入る(page: Page, info: TestInfo, 幅: number, 高さ: number) {
  await page.setViewportSize({ width: 幅, height: 高さ })
  const input = await live(page, info)
  const files = [info.outputPath('top.png'), info.outputPath('left.png'), info.outputPath('all.png')]
  await page.screenshot({ path: files[0], clip: { x: 0, y: 0, width: 320, height: 200 } })
  await page.screenshot({ path: files[1], clip: { x: 0, y: 0, width: 160, height: 400 } })
  await page.screenshot({ path: files[2] })
  const 送る = (text: string, paths: string[]) =>
    input.push(
      [answer(text), ...paths.map(() => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }))],
      undefined, Date.now(), true,
      { origin: { kind: 'human' }, promptId: randomUUID(), inlinedImagePaths: paths },
    )
  送る('[Image #1] リンクかパス以外無理なのは不便だな。', files.slice(0, 1))
  送る('[Image #2] [Image #3] [Image #4] [Image #5] 4枚見て。', [...files, info.outputPath('gone.png')])
  送る(Array.from({ length: 60 }, (_, at) => `${at + 1} 行目の長いお願い。`).join('\n\n'), files.slice(1, 2))
  await input.send()

  await expect(page.locator(bubble)).toHaveCount(4, arrived)
  await expect(page.locator(picture)).toHaveCount(5, arrived)
  await expect(page.locator(blank)).toHaveText('この画像は保管期間を過ぎました')
  await expect(page.locator('[data-testid="transcript-row"][data-kind^="image"]')).toHaveCount(0)
  await page.mouse.move(1, 1)

  const 器 = page.locator(bubble)
  for (const [at, 枚数] of [[1, 1], [2, 4], [3, 1]] as const) {
    const one = 器.nth(at)
    await one.scrollIntoViewIfNeeded()
    const tiles = one.locator(`${picture}, ${blank}`)
    await expect(tiles).toHaveCount(枚数)
    await expect.poll(() => tiles.evaluateAll((all) =>
      all.every((el) => { const img = el.querySelector('img'); return !img || img.naturalWidth > 1 }))).toBe(true)
    const 外 = (await one.boundingBox())!
    const 文 = (await one.getByTestId('row-body').boundingBox())!
    const 札 = await tiles.evaluateAll((all) => all.map((el) => {
      const { left, right, top, bottom, width, height } = el.getBoundingClientRect()
      return { left, right, top, bottom, width, height }
    }))
    for (const tile of 札) {
      expect(tile.left).toBeGreaterThan(外.x + 4)
      expect(tile.right).toBeLessThan(外.x + 外.width - 4)
      expect(tile.top).toBeGreaterThan(外.y + 4)
      expect(tile.bottom, '画像は文の上').toBeLessThanOrEqual(文.y + 1)
      expect([Math.round(tile.width), Math.round(tile.height)], '絵も、出せないときの札も同じ大きさ')
        .toEqual([Math.round(札[0]!.width), Math.round(札[0]!.height)])
    }
  }
  await 器.nth(1).scrollIntoViewIfNeeded()
  await shot(page, `画像の入った吹き出し-${幅}`)

  const 長い = 器.nth(3)
  await 長い.scrollIntoViewIfNeeded()
  await expect(長い.getByTestId('body-toggle')).toHaveText('続きを読む')
  await shot(page, `画像の入った吹き出し-長い文-${幅}`)
  await 長い.locator(picture).click()
  await expect(page.getByTestId('transcript-image-preview')).toBeVisible()
  await page.getByTestId('transcript-image-preview-close').click()
  await expect(page.getByTestId('transcript-image-preview')).toHaveCount(0)
}

test('パソコンの幅で、送った画像が発言の吹き出しの中の、文の上に並ぶ', async ({ page }, info) => {
  await 送った画像が吹き出しに入る(page, info, 990, 900)
})

test('スマホの幅で、送った画像が発言の吹き出しの中の、文の上に並ぶ', async ({ page }, info) => {
  await 送った画像が吹き出しに入る(page, info, 390, 844)
})
