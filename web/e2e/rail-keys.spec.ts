import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  openDashboard,
  spawnSession,
  WORK_DIR,
  フォルダを展開した状態にする,
} from './helpers'

/**
 * レールの面を、キーボードと読み上げで行き来する（`レールを払う以外の道が無く、読み上げにも出ない`
 * テスト計画。作法は `DESIGN.md` §39.8）。
 *
 * # ここでしか確かめられないこと
 *
 * 単体テストは jsdom で、**スクロールもフォーカスの輪も実際には起きない**。次の3つは
 * 実ブラウザでしか分からない。
 *
 * | 確かめたいこと | なぜ単体では分からないか |
 * |---|---|
 * | → で面へ移ると、その面の左端がレールの左端へ運ばれる | `scrollTo` の結果は layout が決める |
 * | 払って見ている面が変わると、Tab で入る面もそれに付いてくる | `scroll` の確定は実際のスクロールでしか起きない |
 * | 面の中の入力欄の ← → は、面の移動に化けない | 実際の `keydown` の届き方（`target`）を見る |
 */

const PROJECT_DIR = path.join(WORK_DIR, 'adash-e2e-rail-keys')
const NOTE = 'メモ.md'
const 札の数 = 3

test.beforeAll(() => {
  const docs = path.join(PROJECT_DIR, 'MyDocs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, NOTE), '# メモ\n\n本文\n'.repeat(20), 'utf8')
})

test.afterEach(async ({ page }) => {
  // 狭い窓の試験が開いたままのサイドバーの幕は、電源ボタンを覆って後片付けを止める。
  // 試験本体の途中で落ちても戻るよう、ここで開閉の記憶を消して窓を戻す
  await page.evaluate(() => globalThis.localStorage.clear()).catch(() => {})
  await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

async function 三本並べて開く(page: Page): Promise<Locator> {
  await openDashboard(page)
  for (let i = 0; i < 札の数; i += 1) {
    await spawnSession(page, PROJECT_DIR)
  }
  const group = page.locator(
    `[data-testid="project-group"][data-project="${PROJECT_DIR}"]`,
  )
  await group.dblclick({ position: { x: 5, y: 5 } })
  await expect(page.getByTestId('group-view')).toBeVisible()
  await expect(page.getByTestId('session-view')).toHaveCount(札の数)

  const rail = page.getByTestId('group-rail')
  const 溢れ = await rail.evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(
    溢れ,
    'レールが実際に溢れていること（溢れていないと、動かないのが正しいに化ける）',
  ).toBeGreaterThan(200)
  return rail
}

const 面 = (rail: Locator) => rail.locator('> [data-rail-pane]')

/**
 * キーボードの利用者と同じ道で面へ入る。**焦点が「キーボードで入った」（`:focus-visible`）
 * ことが、キーを面の移動として扱う条件**なので、`focus()` だけでは足りない（直前のマウスの
 * 操作が残っていると輪の対象にならない）。1つ戻って、Tab で入り直す。
 */
async function キーボードで面へ入る(page: Page, pane: Locator) {
  await pane.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(pane).toBeFocused()
}

async function 焦点のある面の番号(rail: Locator): Promise<number> {
  return rail.evaluate((el) => {
    const panes = [...el.children].filter((c) => c.hasAttribute('data-rail-pane'))
    return panes.findIndex((p) => p === document.activeElement)
  })
}

test('PJT 専用画面：面に「N面中のM面目」が付き、Tab で入る面は1つだけ', async ({ page }) => {
  const rail = await 三本並べて開く(page)

  await expect(rail).toHaveAttribute('role', 'group')
  await expect(rail).toHaveAttribute('aria-label', /横に並んだ面/)
  await expect(面(rail)).toHaveCount(札の数)
  for (let i = 0; i < 札の数; i += 1) {
    const pane = 面(rail).nth(i)
    await expect(pane).toHaveAttribute('role', 'group')
    await expect(pane).toHaveAttribute('aria-label', new RegExp(`^${札の数}面中の${i + 1}面目`))
  }
  await expect(rail.locator('> [data-rail-pane][tabindex="0"]')).toHaveCount(1)
})

test('PJT 専用画面：面へ移って ← → Home End で、隣の面・端の面へ移る', async ({ page }) => {
  const rail = await 三本並べて開く(page)

  // 起こしたばかりの区画の入力欄が焦点を持っていると、その面が「いまの面」になる。
  // Tab で入るのは「いまの面」なので、どれであっても Home で最初の面へそろえてから始める
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await キーボードで面へ入る(page, rail.locator('> [data-rail-pane][tabindex="0"]'))
  await page.keyboard.press('Home')
  expect(await 焦点のある面の番号(rail)).toBe(0)

  await page.keyboard.press('ArrowRight')
  expect(await 焦点のある面の番号(rail), '→ で2面目へ').toBe(1)
  // 2面目の左端がレールの左端へ運ばれる（スクロールは滑らかなので待つ）
  await expect
    .poll(async () =>
      rail.evaluate((el) => {
        const pane = [...el.children].filter((c) => c.hasAttribute('data-rail-pane'))[1]!
        return Math.round(pane.getBoundingClientRect().left - el.getBoundingClientRect().left)
      }),
    )
    .toBeLessThanOrEqual(2)

  await page.keyboard.press('End')
  expect(await 焦点のある面の番号(rail), 'End で最後の面へ').toBe(札の数 - 1)

  await page.keyboard.press('ArrowRight')
  expect(await 焦点のある面の番号(rail), '最後の面の → は動かない').toBe(札の数 - 1)

  await page.keyboard.press('Home')
  expect(await 焦点のある面の番号(rail), 'Home で最初の面へ').toBe(0)
  await expect.poll(async () => rail.evaluate((el) => el.scrollLeft)).toBe(0)
})

test('PJT 専用画面：面の中の入力欄の ← → は、面の移動に化けない', async ({ page }) => {
  const rail = await 三本並べて開く(page)
  const 入力 = page.getByTestId('session-view').first().getByTestId('composer').locator('textarea, [contenteditable]').first()
  await 入力.click()
  await page.keyboard.type('abc')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowRight')

  expect(await 焦点のある面の番号(rail), '焦点は入力欄のまま（面へ移っていない）').toBe(-1)
  expect(await rail.evaluate((el) => el.scrollLeft), 'レールが動いていない').toBe(0)
  await expect(入力).toBeFocused()
})

test('PJT 専用画面：マウスで面の中を押したあとの End・Home は、面の移動に化けない', async ({ page }) => {
  const rail = await 三本並べて開く(page)
  // マウスで押すと、焦点を取れない文字の所は祖先の「いまの面」へ焦点が入る
  const いまの面 = rail.locator('> [data-rail-pane][tabindex="0"]')
  await いまの面.getByText('まだ履歴がありません').first().click()
  expect(await 焦点のある面の番号(rail), '押した面へ焦点が入ること').toBeGreaterThanOrEqual(0)
  const 前 = await rail.evaluate((el) => el.scrollLeft)
  const 面の番号 = await 焦点のある面の番号(rail)

  // 面の移動に化けるなら動く1本だけを押す（4本を続けると、行って戻って釣り合い、見分けが付かない）
  await page.keyboard.press(面の番号 === 札の数 - 1 ? 'Home' : 'End')
  await page.waitForTimeout(500)
  expect(await rail.evaluate((el) => el.scrollLeft), 'レールが動いていない').toBe(前)
  expect(await 焦点のある面の番号(rail), '焦点が別の面へ移っていない').toBe(面の番号)
})

test('PJT 専用画面：払って見ている面が変わると、Tab で入る面もそれに付いてくる', async ({ page }) => {
  const rail = await 三本並べて開く(page)
  await expect(rail.locator('> [data-rail-pane][tabindex="0"]')).toHaveCount(1)

  // 起こしたばかりの区画の入力欄が焦点を持っていると、その面が見えている間はその面のまま
  // になる（単体試験が見ている規則）。位置で決まる場面を作るため、焦点を外してから払う
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  // 2面目の左端がレールの左端に来る位置まで、指で払ったのと同じように動かす
  await rail.evaluate((el) => {
    const pane = [...el.children].filter((c) => c.hasAttribute('data-rail-pane'))[1]!
    el.scrollLeft += pane.getBoundingClientRect().left - el.getBoundingClientRect().left
  })

  await expect(面(rail).nth(1)).toHaveAttribute('tabindex', '0')
  await expect(rail.locator('> [data-rail-pane][tabindex="0"]')).toHaveCount(1)
})

test('セッション専用画面：狭い窓のページ送りを ← → で行き来できる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await openDashboard(page)
  await addProject(page, PROJECT_DIR)
  await page.getByTestId('spawn-open').click()
  await page.getByTestId('spawn-button').click()
  await page.getByTestId('session-tile').first().dblclick()
  await expect(page.getByTestId('session-view')).toBeVisible()

  await page.getByTestId('project-files-toggle').click()
  const panel = page.getByTestId('project-files-panel')
  await expect(panel).toBeVisible()
  await フォルダを展開した状態にする(panel, 'MyDocs')
  await panel.getByTestId('folder-entry').filter({ hasText: NOTE }).click()
  await expect(page.getByTestId('file-view')).toBeVisible()

  const rail = page.getByTestId('session-rail')
  await expect(rail).toHaveAttribute('role', 'group')
  await expect(面(rail)).toHaveCount(2)
  await expect(面(rail).nth(0)).toHaveAttribute('aria-label', /^2面中の1面目：ファイル/)
  await expect(面(rail).nth(1)).toHaveAttribute('aria-label', /^2面中の2面目：セッション/)

  // ファイルの面が先頭へ差し込まれた。見えている面（ファイル）が、Tab で入る面になる
  await expect(面(rail).nth(0)).toHaveAttribute('tabindex', '0')
  await キーボードで面へ入る(page, 面(rail).first())
  await page.keyboard.press('ArrowRight')
  expect(await 焦点のある面の番号(rail)).toBe(1)
  await expect
    .poll(async () => rail.evaluate((el) => Math.round(el.scrollLeft)), {
      message: '2面目（セッション）の頭までページが送られること',
    })
    .toBeGreaterThan(300)

  await page.keyboard.press('ArrowLeft')
  expect(await 焦点のある面の番号(rail)).toBe(0)
  await expect.poll(async () => rail.evaluate((el) => el.scrollLeft)).toBeLessThan(2)
})
