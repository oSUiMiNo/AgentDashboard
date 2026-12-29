import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  expectTerminalToContain,
  openDashboard,
  openSession,
  showTranscript,
  spawnSession,
  typeLine,
} from './helpers'

test.afterEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await archiveAll(page)
})

async function waitForChoice(page: Page) {
  await openSession(page, await spawnSession(page))
  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')
  await expect(page.getByTestId('screen-relay')).toBeVisible()
}

async function covered(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const parts = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="session-ops"] button:not([disabled])'),
      ...document.querySelectorAll<HTMLElement>('[data-testid="input-dock"] [data-testid="esc-key"], [data-testid="composer"] textarea'),
      ...document.querySelectorAll<HTMLElement>('.decision-foot button'),
    ].filter((part) => part.checkVisibility() && part.getBoundingClientRect().width > 0)
    return parts
      .filter((part) => {
        const box = part.getBoundingClientRect()
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        return top === null || !(part.contains(top) || top.contains(part))
      })
      .map((part) => part.getAttribute('aria-label') ?? part.textContent ?? part.tagName)
  })
}

test('横向きの低い画面でも、選択の札が操作の行と入力欄に重ならず、出たまま残る', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 })
  await openDashboard(page)
  await waitForChoice(page)
  for (const view of ['端末', '会話'] as const) {
    if (view === '会話') await showTranscript(page)
    for (const [width, height] of [
      [844, 390],
      [667, 375],
    ] as const) {
      await page.setViewportSize({ width, height })
      const at = `${view}・${width}×${height}`
      await expect(page.getByTestId('screen-relay')).toBeVisible()
      await expect.poll(() => covered(page), { message: `★${at}で、隠れた部品` }).toEqual([])
      const until = Date.now() + 2_500
      while (Date.now() < until) {
        expect(await page.getByTestId('screen-relay').count(), `★${at}で、札が消えない`).toBe(1)
        expect(await page.getByTestId('relay-fading-note').count(), `★${at}で、消えたとは言わない`).toBe(0)
        await page.waitForTimeout(100)
      }
    }
  }
})
