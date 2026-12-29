import { expect, test, type Page } from '@playwright/test'

import { archiveAll, fireHook, openDashboard, openSession, reply, showTranscript, spawnSession } from './helpers'

/**
 * マウスを載せた時の説明（共通の吹き出し。`lib/tips.ts`）。
 * 位置・重なり・本物のマウスの出来事は、jsdom では確かめられない。
 */
const 吹き出し = (page: Page) => page.locator('#app-tip')

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

test('ボタンに載せると、部品のすぐそばに名前が出て、離れると消える', async ({ page }) => {
  await openDashboard(page)
  const memo = page.getByRole('button', { name: '全体のメモ' })
  await memo.hover()
  await expect(吹き出し(page)).toBeVisible()
  await expect(吹き出し(page)).toHaveText('全体のメモ')
  const tip = (await 吹き出し(page).boundingBox())!
  const box = (await memo.boundingBox())!
  const view = page.viewportSize()!
  expect(tip.x).toBeGreaterThanOrEqual(0)
  expect(tip.x + tip.width).toBeLessThanOrEqual(view.width)
  expect(tip.y).toBeGreaterThanOrEqual(0)
  const 上下の空き = tip.y > box.y ? tip.y - (box.y + box.height) : box.y - (tip.y + tip.height)
  expect(上下の空き).toBeGreaterThan(2)
  expect(上下の空き).toBeLessThan(14)
  await page.mouse.move(view.width / 2, view.height - 4)
  await expect(吹き出し(page)).toBeHidden()
})

test('窓の中のボタンでも、窓の手前に出る。Escape で窓ごと消えて残らない', async ({ page }) => {
  await openDashboard(page)
  await page.getByTestId('project-add-open').click()
  const close = page.getByTestId('project-add-sheet').getByRole('button', { name: '閉じる' })
  await close.hover()
  await expect(吹き出し(page)).toHaveText('閉じる')
  const 手前 = await 吹き出し(page).evaluate((tip) => tip.matches(':popover-open'))
  expect(手前).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('project-add-sheet')).toHaveCount(0)
  await expect(吹き出し(page)).toBeHidden()
})

test('キーで移った時はすぐ出て、押したら消える', async ({ page }) => {
  await openDashboard(page)
  await page.mouse.move(2, 700)
  const memo = page.getByRole('button', { name: '全体のメモ' })
  for (let i = 0; i < 30 && !(await memo.evaluate((one) => one === document.activeElement)); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(memo).toBeFocused()
  await expect(吹き出し(page)).toHaveText('全体のメモ')
  await page.keyboard.press('Enter')
  await expect(吹き出し(page)).toBeHidden()
})

test('会話の画面で、送信のキーを名前と分けて添え、ブラウザ任せの説明は1つも無い', async ({ page }) => {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  await page.locator('[data-tip="送信"]').hover()
  await expect(吹き出し(page).locator('kbd')).toHaveText('Ctrl+Enter')
  await expect(page.locator('body [title]:not(iframe)')).toHaveCount(0)
})

test('左の列のタブは、マウスでは場所だけ、キーではキーの案内も出す', async ({ page }) => {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  const tab = page.getByTestId('pjt-tab').locator('[data-pjt-row]').first()
  await tab.hover({ position: { x: 20, y: 8 } })
  await expect(吹き出し(page)).toBeVisible()
  await expect(吹き出し(page).locator('p')).toHaveCount(0)
  await page.mouse.move(700, 500)
  await expect(吹き出し(page)).toBeHidden()
  await page.keyboard.press('Shift')
  await tab.focus()
  await expect(吹き出し(page).locator('p')).toContainText('閉じる：Delete')
})

test('押せないボタンでも、押せない理由が出る', async ({ page }) => {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  await fireHook(page, 'SessionStart')
  await fireHook(page, 'Stop', '{"last_assistant_message":"はい"}')
  await fireHook(page, 'Notification', '{"notification_type":"permission_prompt"}')
  // 枝分かれのボタンは、セッションが横に並ぶ PJT の画面にだけ出る
  await page.getByTestId('zoom-toggle').click()
  const branch = page.getByTestId('branch-card')
  await expect(branch).toBeDisabled()
  const box = (await branch.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(吹き出し(page)).toHaveText('権限確認に答えてから枝分かれしてください')
})

test('本文のリンクの説明も、共通の吹き出しで出る', async ({ page }) => {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  await fireHook(page, 'SessionStart')
  await reply(page, '[資料](https://example.com "補足の説明") を見てください')
  await showTranscript(page)
  const link = page.getByTestId('transcript-tree').getByRole('link', { name: '資料' })
  await link.hover()
  await expect(吹き出し(page)).toHaveText('補足の説明')
  await expect(link).not.toHaveAttribute('title')
})

test.describe('指の画面', () => {
  test.use({ hasTouch: true, viewport: { width: 412, height: 839 } })

  test('指で触っても、吹き出しは出ない', async ({ page }) => {
    await openDashboard(page)
    await page.getByTestId('project-add-open').tap()
    await expect(page.getByTestId('project-add-sheet')).toBeVisible()
    await page.waitForTimeout(600)
    await expect(吹き出し(page)).toBeHidden()
  })
})
