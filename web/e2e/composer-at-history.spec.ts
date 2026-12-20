import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  archiveAll,
  expectTerminalToContain,
  openDashboard,
  openSession,
  say,
  showTranscript,
  spawnSession,
  WORK_DIR,
} from './helpers'

const PROJECT_DIR = path.join(WORK_DIR, 'adash-e2e-at')
const 候補の行 = '[data-testid="at-menu"] [role="option"]'

test.beforeAll(() => {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true })
  const put = (relative: string, body = 'x\n') => {
    const target = path.join(PROJECT_DIR, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  put('README.md')
  put('docs/guide.md')
  put('docs/deep/notes with space.md')
  put('src/main.rs')
  put('node_modules/dep.js')
  put('.git/config')
})

test.afterAll(() => {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true })
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

async function 開く(page: Page): Promise<Locator> {
  await openDashboard(page)
  const tile = await spawnSession(page, PROJECT_DIR)
  await openSession(page, tile)
  return page.getByTestId('composer-input')
}

async function 値たち(page: Page): Promise<(string | null)[]> {
  return page.locator(候補の行).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-value')))
}

test('@ を打つと作業フォルダの直下が出る。.git は出ず、重いフォルダは最後', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  const values = await 値たち(page)
  expect(values.slice(0, 3)).toEqual(['docs/', 'src/', 'README.md'])
  expect(values.some((value) => value?.startsWith('.git'))).toBe(false)
  expect(values.at(-1)).toBe('node_modules/')
})

test('名前だけで深いところのファイルも探せて、Tab で入り、そのまま送れて PTY まで届く', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@guide')
  await expect(page.locator(候補の行)).toHaveCount(1)
  await expect(page.locator(候補の行).first()).toHaveAttribute('data-value', 'docs/guide.md')
  await page.keyboard.press('Tab')
  await expect(input).toHaveValue('@docs/guide.md ')
  await expect(page.getByTestId('at-menu')).toBeHidden()

  await page.keyboard.press('Control+Enter')
  await expectTerminalToContain(page, '[fake-claude] received: @docs/guide.md')
})

test('フォルダを選ぶと末尾 / で止まり、続けて中の候補が出る。空白入りの名前は引用符で入る', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@do')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(input).toHaveValue('@docs/')
  await expect(page.locator(候補の行)).toHaveCount(2)
  expect(await 値たち(page)).toEqual(['docs/deep/', 'docs/guide.md'])

  await page.keyboard.type('deep/no')
  await expect(page.locator(候補の行)).toHaveCount(1)
  await page.keyboard.press('Tab')
  await expect(input).toHaveValue('@"docs/deep/notes with space.md" ')
})

test('↑↓で選んでから Enter で入る。選ぶ前の Enter は改行のまま', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('@\n')
})

test('↓ を押して選ぶと Enter で入る', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(page.locator(`${候補の行}[data-selected="true"]`)).toHaveAttribute('data-value', 'src/')
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('@src/')
})

test('当たるものが無ければ何も出ない。Esc で閉じても打った文字は残る', async ({ page }) => {
  const input = await 開く(page)
  await input.fill('@zzzzzz')
  await page.waitForTimeout(400)
  await expect(page.getByTestId('at-menu')).toBeHidden()

  await input.fill('@re')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('at-menu')).toBeHidden()
  await expect(input).toHaveValue('@re')
})

test('候補が出ても、入力欄の器の高さが変わらない', async ({ page }) => {
  const input = await 開く(page)
  const composer = page.getByTestId('composer')
  const 出す前 = (await composer.boundingBox())!.height
  await input.fill('@')
  await expect(page.getByTestId('at-menu')).toBeVisible()
  expect((await composer.boundingBox())!.height).toBe(出す前)
})

test('入力履歴：↑ で新しい順に出て、↓ で戻り、最後は空へ戻る', async ({ page }) => {
  const input = await 開く(page)
  await say(page, '履歴の一つ目')
  await say(page, '履歴の二つ目')
  await showTranscript(page)
  await expect(page.getByText('履歴の二つ目').first()).toBeVisible({ timeout: 20_000 })

  await input.click()
  await expect
    .poll(
      async () => {
        await page.keyboard.press('ArrowUp')
        return input.inputValue()
      },
      { timeout: 20_000 },
    )
    .toBe('履歴の二つ目')
  await page.keyboard.press('ArrowUp')
  await expect(input).toHaveValue('履歴の一つ目')
  await page.keyboard.press('ArrowDown')
  await expect(input).toHaveValue('履歴の二つ目')
  await page.keyboard.press('ArrowDown')
  await expect(input).toHaveValue('')
})

test('入力履歴：書きかけの文の中の ↑ は履歴を呼ばない', async ({ page }) => {
  const input = await 開く(page)
  await say(page, '履歴にある文')
  await input.click()
  await input.fill('書きかけ')
  await page.keyboard.press('ArrowUp')
  await expect(input).toHaveValue('書きかけ')
})

test('送った直後の ↑ は、履歴ではなく今までどおり取り消して入力欄へ戻す', async ({ page }) => {
  const input = await 開く(page)
  await say(page, '履歴にある文')
  await input.click()
  await input.fill('いま送る文')
  await page.keyboard.press('Control+Enter')
  await expectTerminalToContain(page, '[fake-claude] received: いま送る文')
  await expect(input).toHaveValue('')
  await page.keyboard.press('ArrowUp')
  await expect(input).toHaveValue('いま送る文')
})

test.describe('指で触る端末', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('候補が窓の中に収まり、行は48px以上で、指で押して選べる', async ({ page }) => {
    const input = await 開く(page)
    await input.fill('@')
    await expect(page.getByTestId('at-menu')).toBeVisible()

    const box = (await page.getByTestId('at-menu').boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.y + box.height).toBeLessThanOrEqual(844)

    const 行 = page.locator(候補の行)
    for (let i = 0; i < (await 行.count()); i += 1) {
      expect((await 行.nth(i).boundingBox())!.height).toBeGreaterThanOrEqual(48)
    }

    await page.locator(`${候補の行}[data-value="README.md"]`).tap()
    await expect(input).toHaveValue('@README.md ')
  })
})
