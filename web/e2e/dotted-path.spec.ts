import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { addProject, openDashboard, WORK_DIR } from './helpers'

/**
 * 点を含むパスの PJT 専用画面を、読み込み直しても開けること。
 *
 * PJT 専用画面の URL は `/p/<host>/<符号化したパス>` で、パスは丸ごと1つの区切りに入る。
 * サーバが「最後の区切りに点があればファイルの取り寄せ」と判定していたころは、
 * `.claude` のようなフォルダの画面だけ、サーバへ URL を聞き直した瞬間（読み込み直し・
 * ブックマーク・版が変わったときの自動の読み直し）に「見つかりません」になった。
 * 一覧から押して開く道はブラウザの中の切り替えで済むので、**読み込み直しでしか踏めない**。
 */

const DOTTED_DIR = path.join(WORK_DIR, 'adash-e2e-dotted', '.sample.d')

test.beforeAll(() => {
  fs.mkdirSync(DOTTED_DIR, { recursive: true })
})

test.afterAll(() => {
  fs.rmSync(path.dirname(DOTTED_DIR), { recursive: true, force: true })
})

test('点を含むパスの専用画面は、読み込み直しても開く', async ({ page }) => {
  await openDashboard(page)
  const group = await addProject(page, DOTTED_DIR)

  await group.dblclick({ position: { x: 5, y: 5 } })
  const url = `/p/local/${encodeURIComponent(DOTTED_DIR)}`
  await expect(page).toHaveURL(url)
  await expect(page.getByTestId('group-view')).toBeVisible()

  const response = await page.request.get(url)
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toContain('text/html')

  await page.reload()
  await expect(page).toHaveURL(url)
  await expect(page.getByTestId('group-view')).toBeVisible()
})

test('画面の部品が本当に無いときは、見つかりませんを返す', async ({ page }) => {
  const response = await page.request.get('/assets/no-such-file.js')
  expect(response.status()).toBe(404)
  expect(await response.text()).toContain('見つかりません')
})
