import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  openDashboard,
  setTerminalView,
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

/** 面の右寄りの何も無い所を、高さの割合ごとに読む（8px 四方のまん中の色） */
async function 地の色(page: Page, pane: Locator, 高さ: number[]) {
  const 矩形 = (await pane.boundingBox())!
  const 絵 = (await page.screenshot({ clip: 矩形, animations: 'disabled' })).toString('base64')
  return page.evaluate(
    async ({ 絵, 高さ }) => {
      const 像 = await createImageBitmap(await (await fetch(`data:image/png;base64,${絵}`)).blob())
      const 板 = new OffscreenCanvas(像.width, 像.height).getContext('2d')!
      板.drawImage(像, 0, 0)
      return 高さ.map((h) => {
        const d = 板.getImageData(像.width - 70, Math.round(像.height * h), 8, 8).data
        const 並び = [0, 1, 2].map((c) => Array.from({ length: 64 }, (_, i) => d[i * 4 + c]).sort((a, b) => a - b)[32])
        return 並び
      })
    },
    { 絵, 高さ },
  )
}

test('選んだ面の色は、構造化ビューとターミナルで同じになる（修正ラッシュ_2026-1218-0925 問題24）', async ({ page }) => {
  await PJTを開く(page, 2)
  const [左, 右] = [page.getByTestId('session-view').nth(0), page.getByTestId('session-view').nth(1)]
  const 高さ = [0.3, 0.5, 0.7]

  await 左.getByTestId('session-ops').click({ position: { x: 300, y: 10 } })
  await 光っているのは(page, 左)
  await setTerminalView(左, false)
  await page.waitForTimeout(600)
  const 会話 = await 地の色(page, 左, 高さ)
  const 光らない = await 地の色(page, 右, 高さ)
  expect(会話[1][1], '光っている面は、光っていない面より緑が強いこと').toBeGreaterThan(光らない[1][1] + 3)

  await setTerminalView(左, true)
  await expect(左.getByTestId('terminal-status')).toHaveAttribute('data-renderer', /webgl|dom/)
  await page.waitForTimeout(600)
  const 端末 = await 地の色(page, 左, 高さ)
  for (let i = 0; i < 高さ.length; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      expect(Math.abs(端末[i][c] - 会話[i][c]), `高さ ${高さ[i]} の色：端末 ${端末[i]}・会話 ${会話[i]}`).toBeLessThanOrEqual(2)
    }
  }
})
