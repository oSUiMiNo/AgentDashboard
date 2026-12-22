import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { archiveAll, openDashboard, openSession, shotPath, spawnSession, 一時の置き場 } from './helpers'

const 撮影先 = shotPath('notice-bands')
const 届くまで = { timeout: 30_000 }

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

async function 縮退を伝える(page: Page, state: 'degraded' | 'ok') {
  await page.evaluate((state) => {
    const sockets = (window as unknown as { __sockets: WebSocket[] }).__sockets
    const socket = sockets.findLast((one) => one.readyState === WebSocket.OPEN)!
    socket.onmessage!(new MessageEvent('message', { data: JSON.stringify({ t: 'parser_status', state, detail: null }) }))
  }, state)
}

test('注意の帯が出ても、画面の名前とサイドバーの一覧が重ならず、消えると元の位置へ戻る', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    const sockets: WebSocket[] = []
    ;(window as unknown as { __sockets: WebSocket[] }).__sockets = sockets
    const Native = window.WebSocket
    window.WebSocket = class extends Native {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        sockets.push(this)
      }
    }
  })
  const 作業場所 = 一時の置き場('agentdashboard-notice-')
  for (const 名 of ['計画.md', '設計.md']) writeFileSync(join(作業場所, 名), '# 見本\n')
  await openDashboard(page)
  await openSession(page, await spawnSession(page, 作業場所))
  const 面 = page.getByTestId('project-files-panel')
  if ((await 面.count()) === 0) await page.getByTestId('project-files-toggle').click()
  const 最初の行 = 面.getByTestId('folder-entry').first()
  await expect(最初の行).toBeVisible(届くまで)
  await expect(面).toHaveCSS('transform', 'none', 届くまで)
  const 上端 = async () => (await 面.boundingBox())!.y
  const 元 = await 上端()

  await 縮退を伝える(page, 'degraded')
  const 帯 = page.getByTestId('parser-banner')
  await expect(帯).toBeVisible()
  await expect.poll(上端).toBeGreaterThan(元)
  const 帯の箱 = (await 帯.boundingBox())!
  const 名前の箱 = (await page.getByTestId('project-name').boundingBox())!
  const 行の箱 = (await 最初の行.boundingBox())!
  expect(await 上端(), 'サイドバーが注意の帯に被さらない').toBeGreaterThanOrEqual(帯の箱.y + 帯の箱.height)
  expect(行の箱.y, '名前がサイドバーの一覧に重ならない').toBeGreaterThanOrEqual(名前の箱.y + 名前の箱.height - 0.5)
  mkdirSync(撮影先, { recursive: true })
  await page.screenshot({ path: join(撮影先, 'degraded-1280.png') })

  await 縮退を伝える(page, 'ok')
  await expect(帯).toHaveCount(0)
  await expect.poll(上端).toBe(元)
})
