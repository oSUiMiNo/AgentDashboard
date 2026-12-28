import path from 'node:path'

import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  attachImage,
  openDashboard,
  spawnSession,
  一時の置き場,
  見えている,
} from './helpers'

/**
 * PJT 専用画面は、見えている区画だけ中身を作る（`DESIGN.md` §63.4）。
 *
 * どの区画が窓に掛かるかは配置が決めるので、実ブラウザでしか確かめられない。
 */

const 本数 = 8
const 置き場 = 一時の置き場('adash-e2e-rail-near-')
const 行き先 = 一時の置き場('adash-e2e-rail-near-other-')

let pageErrors: string[] = []

test.beforeEach(async ({ page }) => {
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.addInitScript(() => {
    const key = 'agentdashboard.pjt-tabs'
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({ seeded: true }))
    }
  })
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
  expect(pageErrors).toEqual([])
})

const タブ = (page: Page, dir: string) =>
  page.getByTestId('pjt-tab').filter({ hasText: path.basename(dir) })
const 区画 = (page: Page) => 見えている(page, 'session-view')
const 作られていない = (pane: Locator) => pane.getByTestId('session-stub')
const 欄 = (pane: Locator) => pane.getByTestId('composer-input')

async function 枠を開く(page: Page, dir: string) {
  const group = await addProject(page, dir)
  await group.dblclick({ position: { x: 5, y: 5 } })
  await expect(タブ(page, dir)).toHaveAttribute('data-selected', 'true')
}

const 送る = (page: Page, to: 'start' | 'end') =>
  見えている(page, 'group-rail').evaluate((rail, to) => {
    rail.scrollLeft = to === 'end' ? rail.scrollWidth : 0
  }, to)

test('見えていない区画の中身は作らず、送ると作り、打ちかけと添付は残る', async ({ page }) => {
  test.setTimeout(180_000)
  await openDashboard(page)
  await 枠を開く(page, 行き先)
  await page.getByTestId('pjt-tabs-home').click()
  for (let i = 0; i < 本数; i += 1) await spawnSession(page, 置き場)
  await 枠を開く(page, 置き場)

  const panes = 区画(page)
  await expect(panes).toHaveCount(本数)
  const 先頭 = panes.first()
  const 末尾 = panes.last()
  await expect(欄(先頭)).toBeVisible()
  await expect(作られていない(末尾)).toHaveCount(1)
  await expect(欄(末尾)).toHaveCount(0)
  await expect(末尾.getByTestId('transcript-tree')).toHaveCount(0)

  // 打っている間に、隣の区画が作られても焦点は動かない
  await 欄(先頭).click()
  await page.keyboard.type('打ちかけの文')
  await attachImage(先頭)
  await expect(先頭.getByTestId('composer-attachment')).toHaveCount(1)
  await 欄(先頭).focus()
  await page.waitForTimeout(1500)
  await expect(欄(先頭)).toBeFocused()

  await 送る(page, 'end')
  await expect(作られていない(末尾)).toHaveCount(0)
  await expect(欄(末尾)).toBeVisible()

  await 送る(page, 'start')
  await expect(欄(先頭)).toHaveValue('打ちかけの文')
  await expect(先頭.getByTestId('composer-attachment')).toHaveCount(1)

  // ほかの PJT へ移って戻っても残る
  await タブ(page, 行き先).click()
  await expect(タブ(page, 行き先)).toHaveAttribute('data-selected', 'true')
  await タブ(page, 置き場).click()
  await expect(タブ(page, 置き場)).toHaveAttribute('data-selected', 'true')
  await expect(欄(先頭)).toHaveValue('打ちかけの文')
  await expect(先頭.getByTestId('composer-attachment')).toHaveCount(1)
})

test('PJT タブは、押している間だけ面が濃くなる', async ({ page }) => {
  await openDashboard(page)
  await 枠を開く(page, 行き先)
  await page.getByTestId('pjt-tabs-home').click()
  await 枠を開く(page, 置き場)
  const 面 = () => タブ(page, 行き先).evaluate((el) => getComputedStyle(el).backgroundColor)

  await タブ(page, 行き先).hover()
  await page.waitForTimeout(300)
  const 乗せた時 = await 面()
  await page.mouse.down()
  await expect.poll(面).not.toBe(乗せた時)
  await page.mouse.up()
  await expect(タブ(page, 行き先)).toHaveAttribute('data-selected', 'true')
})
