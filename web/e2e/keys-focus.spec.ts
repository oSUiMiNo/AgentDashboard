import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { addProject, archiveAll, openDashboard, spawnSession, 見えている, WORK_DIR } from './helpers'

const ROOT = path.join(WORK_DIR, 'adash-e2e-keys-focus')

test.beforeAll(() => {
  fs.mkdirSync(path.join(ROOT, 'docs', 'inner'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'docs', 'note.md'), '# note\n')
  fs.writeFileSync(path.join(ROOT, 'last.md'), '# last\n')
})

test.afterEach(async ({ page }) => {
  await page.evaluate(() => globalThis.localStorage.clear()).catch(() => {})
  await page.keyboard.press('Escape')
  await archiveAll(page)
})

const focused = (page: Page, attribute: string) =>
  page.evaluate((name) => document.activeElement?.closest(`[${name}]`)?.getAttribute(name) ?? null, attribute)

const openGroup = async (page: Page) => {
  const group = await addProject(page, ROOT)
  await group.dblclick({ position: { x: 5, y: 5 } })
  await expect(page.getByTestId('group-view')).toBeVisible()
}

test('一覧のカードは矢印で隣へ移り、Enter で開く。PJT を足す窓は、開くと探す欄に焦点が入り、Esc で閉じて元のボタンへ戻る', async ({ page }) => {
  await openDashboard(page)
  await spawnSession(page, ROOT)
  await spawnSession(page, ROOT)
  const ids = await page
    .locator(`[data-testid="project-group"][data-project="${ROOT}"] [data-testid="session-tile"]`)
    .evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute('data-card-id')))
  await page.locator(`[data-testid="session-tile"][data-card-id="${ids[0]}"]`).focus()
  await page.keyboard.press('ArrowRight')
  expect(await focused(page, 'data-card-id')).toBe(ids[1])
  await page.keyboard.press('ArrowLeft')
  expect(await focused(page, 'data-card-id')).toBe(ids[0])

  await page.getByTestId('project-add-open').focus()
  await page.keyboard.press('Enter')
  const field = page.getByTestId('project-add-path')
  await expect(field).toBeFocused()
  await page.keyboard.type('zz')
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('')
  await page.keyboard.press('ArrowDown')
  await expect(field).not.toBeFocused()
  expect(await page.evaluate(() => document.activeElement?.closest('[data-testid="project-add-sheet"]') !== null)).toBe(true)
  await field.focus()
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press('Tab')
    expect(await focused(page, 'role'), `Tab ${i + 1} 回目に、焦点が窓の外へ出ないこと`).not.toBeNull()
    expect(await page.evaluate(() => document.activeElement?.closest('[data-testid="project-add-sheet"]') !== null)).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('project-add-sheet')).toHaveCount(0)
  await expect(page.getByTestId('project-add-open')).toBeFocused()

  await page.locator(`[data-testid="session-tile"][data-card-id="${ids[0]}"]`).focus()
  await page.keyboard.press('Enter')
  await expect(見えている(page, 'session-view')).toBeVisible()
})

test('フォルダの一覧は、↑↓ で行を動き、→ で開いて中へ入り、← で閉じて親へ戻る', async ({ page }) => {
  await openDashboard(page)
  await openGroup(page)
  const row = (relative: string) => page.locator(`[data-testid="folder-entry"][data-path="${path.join(ROOT, relative)}"]`)
  if ((await row('docs').count()) === 0) await page.getByTestId('project-files-toggle').click()
  await row('docs').focus()

  await page.keyboard.press('ArrowRight')
  await expect(row('docs')).toHaveAttribute('aria-expanded', 'true')
  await expect(row('docs/note.md')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(row('docs/inner')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(row('docs/note.md')).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(row('docs')).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(row('docs')).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('End')
  await expect(row('last.md')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('file-view').first()).toBeVisible()
})

test('横に並べたセッションは、つまみに焦点を置いた矢印で入れ替わり、つまみの焦点が残って、並びが保存される', async ({ page }) => {
  await openDashboard(page)
  await spawnSession(page, ROOT)
  await spawnSession(page, ROOT)
  await openGroup(page)
  const order = () =>
    page.getByTestId('session-view').evaluateAll((panes) => panes.map((pane) => pane.getAttribute('data-card-id')))
  await expect.poll(async () => (await order()).length).toBe(2)
  const before = await order()
  await page.getByTestId('session-view').first().getByTestId('reorder-handle').focus()
  const saved = page.waitForResponse((response) => response.url().includes('/api/sessions/order'))
  await page.keyboard.press('ArrowRight')
  expect((await saved).ok()).toBe(true)
  await expect.poll(order).toEqual([before[1], before[0]])
  expect(await focused(page, 'data-card-id')).toBe(before[0])
  expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('reorder-handle')

  await page.reload()
  await expect.poll(order).toEqual([before[1], before[0]])
})
