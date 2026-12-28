import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  openDashboard,
  spawnSession,
  WORK_DIR,
  フォルダを展開した状態にする,
} from './helpers'

/**
 * 横に並んだ面のうち、最後に触った1つが光る（`DESIGN.md` §66）。
 *
 * メニューを閉じたときの焦点の戻り・iframe の中のクリック・色の効きは、jsdom では起きない。
 */

const PROJECT_DIR = path.join(WORK_DIR, 'adash-e2e-active-pane')
const NOTE = 'メモ.md'
const PREVIEW = '見本.html'

test.beforeAll(() => {
  const docs = path.join(PROJECT_DIR, 'MyDocs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, NOTE), '# メモ\n\n本文\n', 'utf8')
  fs.writeFileSync(
    path.join(docs, PREVIEW),
    '<!doctype html><title>見本</title><p style="font-size:40px">見本の本文</p>',
    'utf8',
  )
})

test.afterEach(async ({ page }) => {
  await page.evaluate(() => globalThis.localStorage.clear()).catch(() => {})
  await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

const 光 = (pane: Locator) => pane.evaluate((el) => getComputedStyle(el).backgroundImage)

async function 光っているのは(page: Page, pane: Locator) {
  await expect(pane).toHaveAttribute('data-pane-active', '')
  await expect(page.locator('[data-rail-pane][data-pane-active]')).toHaveCount(1)
  expect(await 光(pane)).toContain('gradient')
}

async function PJTを開く(page: Page, 本数: number) {
  await page.setViewportSize({ width: 1700, height: 900 })
  await openDashboard(page)
  if (本数 === 0) await addProject(page, PROJECT_DIR)
  for (let i = 0; i < 本数; i += 1) await spawnSession(page, PROJECT_DIR)
  await page
    .locator(`[data-testid="project-group"][data-project="${PROJECT_DIR}"]`)
    .dblclick({ position: { x: 5, y: 5 } })
  await expect(page.getByTestId('group-view')).toBeVisible()
  await expect(page.getByTestId('session-view')).toHaveCount(本数)
}

async function ファイルを開く(page: Page, name: string) {
  const panel = page.getByTestId('project-files-panel')
  if (!(await panel.isVisible())) await page.getByTestId('project-files-toggle').click()
  await フォルダを展開した状態にする(panel, 'MyDocs')
  await panel.getByTestId('folder-entry').filter({ hasText: name }).click()
  await expect(page.getByTestId('file-column')).toBeVisible()
}

test('最後に触った面だけが光り、ファイルを開いたらファイルの面へ移る', async ({ page }) => {
  await PJTを開く(page, 2)
  const [左, 右] = [page.getByTestId('session-view').nth(0), page.getByTestId('session-view').nth(1)]

  await 左.getByTestId('session-ops').click({ position: { x: 300, y: 10 } })
  await 光っているのは(page, 左)
  expect(await 光(右)).toBe('none')

  await 右.getByTestId('composer-input').click()
  await 光っているのは(page, 右)

  await page.getByTestId('project-files-toggle').click()
  await 光っているのは(page, 右)

  await ファイルを開く(page, NOTE)
  await 光っているのは(page, page.getByTestId('file-column'))

  await 左.getByTestId('composer-input').click()
  await 光っているのは(page, 左)
})

test('左のメニューを開いたまま右を押してメニューが閉じた後、光る面と焦点の持ち主が食い違わない', async ({ page }) => {
  await PJTを開く(page, 2)
  const [左, 右] = [page.getByTestId('session-view').nth(0), page.getByTestId('session-view').nth(1)]

  await 左.getByTestId('model-picker').click()
  await expect(page.getByRole('listbox')).toBeVisible()
  await 光っているのは(page, 左)
  const 欄 = (await 右.getByTestId('composer-input').boundingBox())!
  await page.mouse.click(欄.x + 欄.width / 2, 欄.y + 欄.height / 2)
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await page.waitForTimeout(400)
  const { 持ち主, 光る面 } = await page.evaluate(() => ({
    持ち主: document.activeElement?.closest('[data-rail-pane]')?.getAttribute('data-card-id') ?? null,
    光る面: Array.from(document.querySelectorAll('[data-rail-pane][data-pane-active]'), (pane) =>
      pane.getAttribute('data-card-id'),
    ),
  }))
  if (持ち主 === null) expect(光る面).toHaveLength(1)
  else expect(光る面).toEqual([持ち主])

  await 右.getByTestId('composer-input').click()
  await 光っているのは(page, 右)
})

test('HTML のプレビューの中を押したときも、ファイルの面が光る', async ({ page }) => {
  await PJTを開く(page, 1)
  await ファイルを開く(page, PREVIEW)
  const セッション = page.getByTestId('session-view')
  await セッション.getByTestId('composer-input').click()
  await 光っているのは(page, セッション)

  const 枠 = page.getByTestId('file-column').locator('iframe')
  await expect(枠).toBeVisible()
  const box = (await 枠.boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + 60)
  await 光っているのは(page, page.getByTestId('file-column'))
})

test('面が1つだけのときと、狭い窓では光らない', async ({ page }) => {
  await PJTを開く(page, 1)
  const セッション = page.getByTestId('session-view')
  await セッション.getByTestId('composer-input').click()
  await expect(page.locator('[data-pane-active]')).toHaveCount(0)

  await ファイルを開く(page, NOTE)
  await 光っているのは(page, page.getByTestId('file-column'))
  await page.setViewportSize({ width: 400, height: 860 })
  expect(await 光(page.getByTestId('file-column'))).toBe('none')
})
