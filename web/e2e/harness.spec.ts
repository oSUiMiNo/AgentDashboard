import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { archiveAll, openDashboard, WORK_DIR } from './helpers'

const SAMPLE_ROOT = path.join(WORK_DIR, 'adash-e2e-harness')
const HARNESS_DIR = path.join(SAMPLE_ROOT, '.codex-sample')
const PROJECT_DIR = path.join(SAMPLE_ROOT, 'work-app')

test.beforeAll(() => {
  fs.mkdirSync(HARNESS_DIR, { recursive: true })
  fs.mkdirSync(PROJECT_DIR, { recursive: true })
})

test.afterAll(() => {
  fs.rmSync(SAMPLE_ROOT, { recursive: true, force: true })
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

const groupOf = (page: import('@playwright/test').Page, dir: string) =>
  page.locator(`[data-testid="project-group"][data-project="${dir}"]`)

async function addHarness(page: import('@playwright/test').Page, dir: string) {
  await page.getByTestId('project-add-open').click()
  const sheet = page.getByTestId('project-add-sheet')
  await expect(sheet).toBeVisible()
  await sheet.getByTestId('project-add-path').fill(dir)
  await sheet.getByTestId('project-add-submit').click()
  await expect(sheet).toHaveCount(0)
}

test('ハーネスへ足した設定フォルダは、ハーネスの一覧にだけ出る', async ({ page }) => {
  await openDashboard(page)

  const switcher = page.getByTestId('section-switch')
  await expect(switcher).toBeVisible()
  await expect(page.getByTestId('section-link-project')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('section-link-harness')).not.toHaveAttribute('aria-current', 'page')

  await page.getByTestId('section-link-harness').click()
  await expect(page).toHaveURL('/harness')
  await expect(page.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText('設定フォルダはまだありません')).toBeVisible()

  await page.getByTestId('project-add-open').click()
  const sheet = page.getByTestId('project-add-sheet')
  await expect(sheet).toHaveAttribute('aria-label', 'ハーネスに設定フォルダを追加')
  await expect(sheet.getByRole('heading')).toHaveText('ハーネスに設定フォルダを追加')
  await expect(sheet.getByTestId('harness-candidates')).toBeVisible()
  await expect(sheet.getByTestId('harness-candidates')).toHaveAttribute('aria-busy', 'false')
  await expect(sheet.getByTestId('project-add-recent')).toHaveCount(0)
  await sheet.getByTestId('project-add-path').fill(HARNESS_DIR)
  await sheet.getByTestId('project-add-submit').click()
  await expect(sheet).toHaveCount(0)

  await expect(groupOf(page, HARNESS_DIR)).toBeVisible()
  await expect(page.getByTestId('section-link-harness')).toContainText('1')

  await page.getByTestId('section-link-project').click()
  await expect(page).toHaveURL('/')
  await expect(groupOf(page, HARNESS_DIR)).toHaveCount(0)
})

test('ハーネスの枠の画面は読み込み直しても開き、✕ でハーネスの一覧へ戻る', async ({ page }) => {
  await openDashboard(page)
  await page.getByTestId('section-link-harness').click()
  await addHarness(page, HARNESS_DIR)

  await groupOf(page, HARNESS_DIR).dblclick({ position: { x: 5, y: 5 } })
  const url = `/p/local/${encodeURIComponent(HARNESS_DIR)}`
  await expect(page).toHaveURL(url)
  await expect(page.getByTestId('group-view')).toBeVisible()

  const framesLoaded = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/projects' && response.ok(),
  )
  await page.reload()
  await framesLoaded
  await expect(page).toHaveURL(url)
  await expect(page.getByTestId('group-view')).toBeVisible()
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open')

  await page.getByTestId('close-group').click()
  await expect(page).toHaveURL('/harness')
  await expect(groupOf(page, HARNESS_DIR)).toBeVisible()
})

test('枠の画面を直接開いた直後、枠の一覧が届く前に ✕ を押しても、届くまで待ってからハーネスの一覧へ戻る', async ({
  page,
}) => {
  await openDashboard(page)
  await page.getByTestId('section-link-harness').click()
  await addHarness(page, HARNESS_DIR)

  await groupOf(page, HARNESS_DIR).dblclick({ position: { x: 5, y: 5 } })
  const url = `/p/local/${encodeURIComponent(HARNESS_DIR)}`
  await expect(page).toHaveURL(url)
  await expect(page.getByTestId('group-view')).toBeVisible()

  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    await gate
    await route.fallback()
  })
  try {
    await page.goto('about:blank')
    await page.goto(url)
    await expect(page.getByTestId('close-group')).toBeVisible()

    await page.getByTestId('close-group').click()
    await expect(page).toHaveURL(url)

    release()
    await expect(page).toHaveURL('/harness')
    await expect(groupOf(page, HARNESS_DIR)).toBeVisible()
  } finally {
    release()
    await page.unroute('**/api/projects')
  }
})

test('/harness を直接開いても、読み込み直しても、ハーネスの一覧が出る', async ({ page }) => {
  await openDashboard(page)
  await page.getByTestId('section-link-harness').click()
  await addHarness(page, HARNESS_DIR)

  await page.goto('/harness')
  await expect(page.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
  await expect(groupOf(page, HARNESS_DIR)).toBeVisible()

  await page.reload()
  await expect(page.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
  await expect(groupOf(page, HARNESS_DIR)).toBeVisible()
  await expect(groupOf(page, PROJECT_DIR)).toHaveCount(0)
})

test('PJT の枠はハーネスの一覧に出ず、同じフォルダを足し直すと一覧が移る', async ({ page }) => {
  await openDashboard(page)
  await page.getByTestId('project-add-open').click()
  const sheet = page.getByTestId('project-add-sheet')
  await sheet.getByTestId('project-add-path').fill(PROJECT_DIR)
  await sheet.getByTestId('project-add-submit').click()
  await expect(sheet).toHaveCount(0)
  await expect(groupOf(page, PROJECT_DIR)).toBeVisible()

  await page.getByTestId('section-link-harness').click()
  await expect(groupOf(page, PROJECT_DIR)).toHaveCount(0)
  await addHarness(page, PROJECT_DIR)
  await expect(groupOf(page, PROJECT_DIR)).toBeVisible()

  await page.getByTestId('section-link-project').click()
  await expect(groupOf(page, PROJECT_DIR)).toHaveCount(0)
})

test.describe('狭い窓（タッチ）', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('切り替えは指で押せる高さで、画面の幅に収まる', async ({ page }) => {
    await openDashboard(page)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)

    for (const section of ['/', '/harness']) {
      await page.goto(section)
      await expect(page.getByTestId('section-switch')).toBeVisible()
      for (const id of ['section-link-project', 'section-link-harness', 'project-add-open']) {
        const box = await page.getByTestId(id).boundingBox()
        expect(box, id).not.toBeNull()
        expect(box!.height, `${section} ${id} の高さ`).toBeGreaterThanOrEqual(44)
      }
      const outside = await page.evaluate(() => {
        const width = window.visualViewport?.width ?? window.innerWidth
        return ['section-link-project', 'section-link-harness', 'project-add-open']
          .map((id) => {
            const box = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect()
            return { id, left: box.left, right: box.right, width }
          })
          .filter((entry) => entry.left < 0 || entry.right > entry.width + 0.5)
          .map((entry) => entry.id)
      })
      expect(outside, `${section} で画面の幅から出た部品`).toEqual([])
    }
  })

  test('追加シートは狭い窓でもはみ出さない', async ({ page }) => {
    await openDashboard(page)
    await page.goto('/harness')
    await page.getByTestId('project-add-open').click()
    const sheet = page.getByTestId('project-add-sheet')
    await expect(sheet.getByTestId('harness-candidates')).toHaveAttribute('aria-busy', 'false')

    const outside = await sheet.evaluate((root) => {
      const frame = root.getBoundingClientRect()
      return Array.from(root.querySelectorAll('*'))
        .filter((node) => {
          const box = node.getBoundingClientRect()
          return (
            box.width > 0 && (box.right > frame.right + 0.5 || box.left < frame.left - 0.5)
          )
        })
        .map((node) => (node as HTMLElement).dataset.testid ?? node.tagName)
    })
    expect(outside).toEqual([])
  })
})
