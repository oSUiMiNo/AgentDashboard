import { expect, test, type Page } from '@playwright/test'
import {
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  reply,
  showTerminal,
  showTranscript,
  spawnSession,
  writeTranscript,
} from './helpers'

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

const 出ているつまみ = '.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-axis="y"][data-active]'

async function 会話を流す(page: Page) {
  await page.setViewportSize({ width: 1000, height: 480 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  for (let i = 1; i <= 14; i++) await reply(page, `${i}件目の報告です`)
  await showTranscript(page)
  const 箱 = page.getByTestId('transcript-tree')
  await expect
    .poll(() => 箱.evaluate((el) => el.scrollHeight - el.clientHeight), {
      message: '会話の箱が縦に送れるほど伸びること',
      timeout: 30_000,
    })
    .toBeGreaterThan(100)
  return 箱
}

test('スクロールバーは場所を取らず、ホイールで送っている間だけガラスのつまみが重なる（修正ラッシュ_2026-1206-0342 要望20）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)

  const 帯の幅 = await 箱.evaluate((el) => {
    const 様 = getComputedStyle(el)
    return el.offsetWidth - el.clientWidth - parseFloat(様.borderLeftWidth) - parseFloat(様.borderRightWidth)
  })
  expect(帯の幅, 'スクロールバーが幅を取っていないこと').toBe(0)

  await 箱.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.waitForTimeout(300)
  await expect(page.locator(出ているつまみ), '自動で動いただけでは出ないこと').toHaveCount(0)

  const 矩形 = (await 箱.boundingBox())!
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.move(矩形.x + 矩形.width - 4, 矩形.y + 40)
  await page.waitForTimeout(300)
  await expect(page.locator(出ているつまみ), '載せただけでは出ないこと').toHaveCount(0)

  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.wheel(0, -120)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  await expect(つまみ).toHaveCSS('opacity', '1')
  const 位置 = (await つまみ.boundingBox())!
  expect(位置.width).toBe(10)
  expect(Math.abs(位置.x + 位置.width - (矩形.x + 矩形.width - 2))).toBeLessThanOrEqual(1)
  expect(await つまみ.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain('blur')

  await page.mouse.move(5, 5)
  await expect(page.locator('.overlay-scroll-frame[data-shown]')).toHaveCount(0, { timeout: 5_000 })
})

test('構造化ビューでは、つまみは入力欄の上で止まる（修正ラッシュ_2026-1206-0342 要望39）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)
  const 矩形 = (await 箱.boundingBox())!
  const 入力欄 = (await page.getByTestId('session-view').getByTestId('composer-input').boundingBox())!
  expect(入力欄.y, '入力欄は履歴の下に浮いていること').toBeLessThan(矩形.y + 矩形.height)

  await 箱.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.waitForTimeout(300)
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2 - 20)
  await page.waitForTimeout(300)
  await page.mouse.wheel(0, -120)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  const 位置 = (await つまみ.boundingBox())!
  const 枠 = (await page.locator('.overlay-scroll-frame').boundingBox())!
  expect(位置.y + 位置.height, 'つまみが入力欄の横まで落ちないこと').toBeLessThanOrEqual(入力欄.y + 1)
  expect(枠.y + 枠.height, 'つまみの枠も入力欄の上で終わること').toBeLessThanOrEqual(入力欄.y + 1)
})

test('出ているつまみを掴んで動かすと、その分だけ送られる（修正ラッシュ_2026-1206-0342 要望20）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)
  const 矩形 = (await 箱.boundingBox())!
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.wheel(0, -40)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  const 位置 = (await つまみ.boundingBox())!
  const 前 = await 箱.evaluate((el) => el.scrollTop)
  await page.mouse.move(位置.x + 4, 位置.y + 位置.height / 2)
  await page.mouse.down()
  await page.mouse.move(位置.x + 4, 位置.y + 位置.height / 2 - 60, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => 箱.evaluate((el) => el.scrollTop)).toBeLessThan(前 - 20)
})
