import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  expectTerminalToContain,
  fireHook,
  openDashboard,
  openSession,
  showTerminal,
  spawnSession,
  一時の置き場,
  見えている,
} from './helpers'

/**
 * PJT タブの列（`DESIGN.md` §63）。
 *
 * **裏に回して戻す**ことは実ブラウザでしか確かめきれない——`display: none` をまたいだ
 * 送り位置・端末の描き直し・列とサイドバーの重なりは、jsdom が持っていない。
 */

test.beforeEach(async ({ page }) => {
  // 他の試験が残した生きたセッションが、最初の並びに混ざらないようにする
  await page.addInitScript(() => {
    const key = 'agentdashboard.pjt-tabs'
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({ seeded: true }))
    }
  })
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

const 画像 = {
  name: 'a.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
}

const 名前 = (dir: string) => path.basename(dir)
const タブ = (page: Page, dir: string) =>
  page.getByTestId('pjt-tab').filter({ hasText: 名前(dir) })
const タブを閉じる = (page: Page, dir: string) => タブ(page, dir).getByTestId('pjt-tab-close')
/** 画面を開いている行。開いていない PJT の行（薄い字）は入らない */
const 開いた行 = (page: Page) => page.locator('[data-testid="pjt-tab"]:not([data-closed])')

/** 枠だけの PJT を順に開く。一覧へは列の「一覧」で戻る。 */
async function 枠を開く(page: Page, dirs: string[]) {
  await openDashboard(page)
  // 後から足した枠ほど上に並ぶので、逆順に足すと列が `dirs` の順になる
  const groups: Locator[] = []
  for (const dir of [...dirs].reverse()) {
    groups.unshift(await addProject(page, dir))
  }
  for (const [at, group] of groups.entries()) {
    if (at > 0) await page.getByTestId('pjt-tabs-home').click()
    await group.dblclick({ position: { x: 5, y: 5 } })
    await expect(タブ(page, dirs[at])).toHaveAttribute('data-selected', 'true')
  }
}

/** 見ていないセッションを、別のブラウザから動かす（手元の「見た印」に触れないため）。 */
async function 別の画面(browser: Browser, cardId: string) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await openDashboard(page)
  await page.goto(`/s/${cardId}`)
  await showTerminal(page)
  await expectTerminalToContain(page, '[fake-claude] ready')
  return { page, close: () => context.close() }
}

test('一覧から開いた PJT はアプリの中のタブに並び、ブラウザのタブは増えない', async ({ page }) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const a = await spawnSession(page, 一つ目)
  const b = await spawnSession(page, 二つ目)
  const 前の枚数 = page.context().pages().length

  await a.dblclick()
  await expect(見えている(page, 'session-view')).toBeVisible()
  await page.getByTestId('pjt-tabs-home').click()
  await b.dblclick()
  await expect(見えている(page, 'session-view')).toBeVisible()

  // 並びは枠の順（後から足した枠が上）
  await expect(開いた行(page)).toContainText([名前(二つ目), 名前(一つ目)])
  await expect(開いた行(page)).toHaveCount(2)
  await expect(タブ(page, 二つ目)).toHaveAttribute('data-selected', 'true')
  expect(page.context().pages().length).toBe(前の枚数)
})

test('タブを行き来しても、入力欄・添付・端末の表示がそのまま残る', async ({ page }) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const a = await spawnSession(page, 一つ目)
  const b = await spawnSession(page, 二つ目)

  await openSession(page, a)
  const aPath = new URL(page.url()).pathname
  const view = 見えている(page, 'session-view')
  const 文 = Array.from({ length: 30 }, (_, n) => `書きかけ ${n}`).join('\n')
  const 入力 = view.getByTestId('composer-input')
  await 入力.fill(文)
  await 入力.evaluate((element) => (element.scrollTop = 60))
  await view.getByTestId('composer-file').setInputFiles(画像)
  await expect(view.getByTestId('composer-attachment-remove')).toHaveCount(1)
  const 描き方 = await view.getByTestId('terminal-status').getAttribute('data-renderer')
  await 入力.focus()

  await page.getByTestId('pjt-tabs-home').click()
  await b.dblclick()
  await expect(見えている(page, 'composer-input')).toHaveValue('')
  const 裏 = page.getByTestId('session-view').filter({ visible: false })
  await expect(裏).toHaveCount(1)
  await expect(裏.getByTestId('terminal-status')).toHaveAttribute('data-renderer', 'dom')

  await タブ(page, 一つ目).click()
  await expect(page).toHaveURL(new RegExp(`${aPath}$`))
  await expect(入力).toHaveValue(文)
  await expect(入力).toBeFocused()
  await expect(view.getByTestId('composer-attachment-remove')).toHaveCount(1)
  expect(await 入力.evaluate((element) => element.scrollTop)).toBe(60)
  await expect(view).toHaveAttribute('data-view', 'terminal')
  await expect(view.getByTestId('terminal-status')).toHaveAttribute('data-renderer', 描き方!)
  await expect(page).toHaveTitle(`${名前(一つ目)} | AgentDashboard`)
})

test('初めて開いた時は、生きたセッションがある PJT が並んでいる', async ({ page, browser }) => {
  await openDashboard(page)
  const 動く = 一時の置き場('pjt-tab-a-')
  const 枠だけ = 一時の置き場('pjt-tab-b-')
  await spawnSession(page, 動く)
  await addProject(page, 枠だけ)

  const context = await browser.newContext()
  try {
    const 初めて = await context.newPage()
    await openDashboard(初めて)
    await expect(開いた行(初めて)).toContainText([名前(動く)])
    await expect(タブ(初めて, 枠だけ)).toHaveAttribute('data-closed', 'true')
    await expect(初めて).toHaveURL(/\/$/)
    // 閉じた物は、読み込み直しても勝手に戻らない
    await タブを閉じる(初めて, 動く).click()
    await 初めて.reload()
    await expect(初めて.getByTestId('pjt-tabs')).toBeVisible()
    await expect(タブ(初めて, 動く)).toHaveAttribute('data-closed', 'true')
  } finally {
    await context.close()
  }
})

test('✕ と中クリックで閉じると隣へ移り、添付のあるタブは確かめを挟む', async ({ page }) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const 三つ目 = 一時の置き場('pjt-tab-c-')
  // 後から足した枠ほど上に並ぶので、逆順に足して列を一・二・三にする
  const 三の枠 = await addProject(page, 三つ目)
  const 二の枠 = await addProject(page, 二つ目)
  const a = await spawnSession(page, 一つ目)
  await openSession(page, a)
  for (const 枠 of [二の枠, 三の枠]) {
    await page.getByTestId('pjt-tabs-home').click()
    await 枠.dblclick({ position: { x: 5, y: 5 } })
  }
  await expect(開いた行(page)).toHaveCount(3)

  await タブ(page, 二つ目).click()
  await expect(タブ(page, 二つ目)).toHaveAttribute('data-selected', 'true')
  await タブを閉じる(page, 二つ目).click()
  await expect(タブ(page, 三つ目)).toHaveAttribute('data-selected', 'true')
  await expect(開いた行(page)).toHaveCount(2)
  // 閉じても、登録した PJT の行は残る
  await expect(タブ(page, 二つ目)).toHaveAttribute('data-closed', 'true')

  await タブ(page, 三つ目).click({ button: 'middle' })
  await expect(タブ(page, 一つ目)).toHaveAttribute('data-selected', 'true')
  await expect(開いた行(page)).toHaveCount(1)

  await 見えている(page, 'composer-file').setInputFiles(画像)
  await タブを閉じる(page, 一つ目).click()
  await expect(page.getByTestId('pjt-tab-close-ask')).toBeVisible()
  await page.getByTestId('pjt-tab-close-cancel').click()
  await expect(開いた行(page)).toHaveCount(1)

  await タブを閉じる(page, 一つ目).click()
  await page.getByTestId('pjt-tab-close-confirm').click()
  await expect(開いた行(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/$/)
})

test('「＋」の窓で探して足し、開いているものを選ぶとそのタブへ移る', async ({ page }) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const 一の枠 = await addProject(page, 一つ目)
  await addProject(page, 二つ目)
  await 一の枠.dblclick({ position: { x: 5, y: 5 } })
  await expect(開いた行(page)).toHaveCount(1)

  await page.getByTestId('pjt-tabs-add').click()
  const 候補 = page.getByTestId('pjt-tabs-finder-item')
  await expect(候補.filter({ hasText: 名前(二つ目) })).toBeVisible()
  await expect(候補.filter({ hasText: 名前(一つ目) })).toHaveCount(0)
  await page.getByTestId('pjt-tabs-finder-input').fill(名前(二つ目))
  await page.getByTestId('pjt-tabs-finder-input').press('Enter')
  await expect(page.getByTestId('pjt-tabs-finder')).toHaveCount(0)
  await expect(タブ(page, 二つ目)).toHaveAttribute('data-selected', 'true')
  await expect(開いた行(page)).toHaveCount(2)

  await page.getByTestId('pjt-tabs-add').click()
  await page.getByTestId('pjt-tabs-finder-input').fill(名前(一つ目))
  await 候補.filter({ hasText: 名前(一つ目) }).click()
  await expect(タブ(page, 一つ目)).toHaveAttribute('data-selected', 'true')
  await expect(開いた行(page)).toHaveCount(2)
})

test('掴んで並べ替えた順は、読み込み直しても残る', async ({ page }) => {
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const 三つ目 = 一時の置き場('pjt-tab-c-')
  await 枠を開く(page, [一つ目, 二つ目, 三つ目])

  const from = (await タブ(page, 三つ目).boundingBox())!
  const to = (await タブ(page, 一つ目).boundingBox())!
  const x = from.x + from.width / 3
  const 始め = from.y + from.height / 2
  const 終わり = to.y + to.height / 2
  await page.mouse.move(x, 始め)
  await page.mouse.down()
  for (let step = 1; step <= 8; step += 1) {
    await page.mouse.move(x, 始め + ((終わり - 始め) * step) / 8)
  }
  await page.mouse.up()

  const 並び = [名前(三つ目), 名前(一つ目), 名前(二つ目)]
  await expect(page.getByTestId('pjt-tab')).toContainText(並び)
  await page.reload()
  await expect(page.getByTestId('pjt-tab')).toContainText(並び)
  // 覚え先は記録なので、一覧も同じ順
  await page.getByTestId('pjt-tabs-home').click()
  await expect(page.getByTestId('project-group')).toContainText(並び)
})

test('開いていない PJT の行は薄い字で ✕ が無く、中ボタンは何もせず、押すと開く', async ({
  page,
}) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const 一の枠 = await addProject(page, 一つ目)
  await addProject(page, 二つ目)
  await 一の枠.dblclick({ position: { x: 5, y: 5 } })

  const 開 = タブ(page, 一つ目)
  const 閉 = タブ(page, 二つ目)
  await expect(閉).toHaveAttribute('data-closed', 'true')
  await expect(閉.getByTestId('pjt-tab-close')).toHaveCount(0)
  const 色 = (row: Locator) => row.evaluate((el) => getComputedStyle(el).color)
  const 名前の幅 = (row: Locator) =>
    row.locator('.pjt-tab-main').evaluate((el) => {
      const style = getComputedStyle(el)
      return el.getBoundingClientRect().width - parseFloat(style.paddingRight)
    })
  // 開いている方は選んでいる行なので、ほかの行どうしで比べる
  await page.getByTestId('pjt-tabs-home').click()
  expect(await 色(閉)).not.toBe(await 色(開))
  expect((await 閉.boundingBox())!.height).toBe((await 開.boundingBox())!.height)
  // ✕ の場所は空けたまま（名前の置ける幅は同じ）
  expect(await 名前の幅(閉)).toBeCloseTo(await 名前の幅(開), 0)

  const 前 = page.url()
  await 閉.click({ button: 'middle' })
  await expect(閉).toHaveAttribute('data-closed', 'true')
  expect(page.url()).toBe(前)
  await 閉.click()
  await expect(閉).toHaveAttribute('data-selected', 'true')
  await expect(閉.getByTestId('pjt-tab-close')).toHaveCount(1)
})

test.describe('指で触る画面', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', '指を運ぶ操作は CDP で送る')
  test.use({ hasTouch: true, viewport: { width: 1200, height: 330 } })

  /** 指を置き、`待つ` ミリ秒おいてから `縦` px 運んで離す。 */
  async function 指で運ぶ(page: Page, 相手: Locator, 縦: number, 待つ: number) {
    const box = (await 相手.boundingBox())!
    const x = box.x + box.width / 3
    const y = box.y + box.height / 2
    const cdp = await page.context().newCDPSession(page)
    const 送る = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: at === undefined ? [] : [{ x, y: at }],
      })
    await 送る('touchStart', y)
    await page.waitForTimeout(待つ)
    for (let step = 1; step <= 8; step += 1) {
      await 送る('touchMove', y + (縦 * step) / 8)
      await page.waitForTimeout(30)
    }
    await 送る('touchEnd')
    await cdp.detach()
  }

  test('長押しで掴むと並べ替わり、長押しの前に動かすと列が送られるだけ', async ({ page }) => {
    const 置き場 = ['a', 'b', 'c', 'd', 'e'].map((字) => 一時の置き場(`pjt-tab-${字}-`))
    await 枠を開く(page, 置き場)
    const 元の並び = 置き場.map(名前)
    const 全部 = page.getByTestId('pjt-tab')
    const 送る箱 = 全部.first().locator('xpath=ancestor::*[contains(@class,"pjt-list")][1]')
    const 送り = () => 送る箱.evaluate((el) => el.scrollTop)
    await 送る箱.evaluate((el) => (el.scrollTop = 0))
    const 前の場所 = page.url()

    await 指で運ぶ(page, 全部.nth(2), -70, 0)
    await expect.poll(送り).toBeGreaterThan(20)
    await expect(全部).toContainText(元の並び)
    expect(page.url(), '送っただけでは開かない').toBe(前の場所)

    await 送る箱.evaluate((el) => (el.scrollTop = 0))
    await 指で運ぶ(page, 全部.nth(1), -50, 700)
    await expect(全部).toContainText([元の並び[1], 元の並び[0], ...元の並び.slice(2)])
    expect(page.url(), '運んだだけでは開かない').toBe(前の場所)
  })
})

test('列は隠せて幅も変えられ、読み込み直しても残り、サイドバーは列のぶん右へずれる', async ({
  page,
}) => {
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  await openSession(page, await spawnSession(page, 一つ目))
  await 見えている(page, 'project-files-toggle').click()

  const 列 = page.getByTestId('pjt-tabs')
  const 列の幅 = async () => Math.round((await 列.boundingBox())!.width)
  const サイドバーの左 = async () =>
    Math.round((await 見えている(page, 'project-files-panel').boundingBox())!.x)
  await expect.poll(列の幅).toBe(200)
  await expect.poll(サイドバーの左).toBeGreaterThanOrEqual(200)

  const 縁 = (await page.getByTestId('pjt-tabs-resizer').boundingBox())!
  const x = 縁.x + 縁.width / 2
  const y = 縁.y + 縁.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 60, y, { steps: 6 })
  await page.mouse.up()
  await expect.poll(列の幅).toBe(260)
  await expect.poll(サイドバーの左).toBeGreaterThanOrEqual(260)
  const 出ているとき = await サイドバーの左()

  await page.getByTestId('pjt-tabs-toggle').click()
  await expect(列).toHaveCount(0)
  await expect.poll(サイドバーの左).toBe(出ているとき - 260)

  await page.reload()
  await expect(見えている(page, 'session-view')).toBeVisible()
  await expect(列).toHaveCount(0)
  await page.getByTestId('pjt-tabs-toggle').click()
  await expect.poll(列の幅).toBe(260)
})

test('狭い窓では帯のボタンで被せて出し、行き先・幕・Esc で閉じる', async ({ page }) => {
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  await 枠を開く(page, [一つ目, 二つ目])

  const 列 = page.getByTestId('pjt-tabs')
  const 出す = page.getByTestId('pjt-tabs-toggle')
  for (const 幅 of [1000, 390]) {
    await page.setViewportSize({ width: 幅, height: 800 })
    await expect(列).toHaveCount(0)

    await 出す.click()
    await expect(列).toHaveAttribute('data-overlay', 'true')
    const 行き先 = (await タブ(page, 一つ目).getAttribute('data-selected')) ? 二つ目 : 一つ目
    await タブ(page, 行き先).click()
    await expect(列).toHaveCount(0)

    await 出す.click()
    const 幕 = page.getByTestId('pjt-tabs-veil')
    const 箱 = (await 幕.boundingBox())!
    await 幕.click({ position: { x: 箱.width - 8, y: 箱.height / 2 } })
    await expect(列).toHaveCount(0)

    await 出す.click()
    await expect(列).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(列).toHaveCount(0)
  }
})

test('裏のタブのセッションが返事を終えると「新着」、開くと消え、許可を待つと「確認待ち」', async ({
  page,
  browser,
}) => {
  test.slow()
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const 二つ目 = 一時の置き場('pjt-tab-b-')
  const a = await spawnSession(page, 一つ目)
  const b = await spawnSession(page, 二つ目)
  const bId = (await b.getAttribute('data-card-id'))!
  await openSession(page, b)
  await page.getByTestId('pjt-tabs-home').click()
  await openSession(page, a)

  const 裏のタブ = タブ(page, 二つ目)
  const 別 = await 別の画面(browser, bId)
  try {
    await fireHook(別.page, 'UserPromptSubmit')
    await expect(裏のタブ).toHaveAttribute('data-state', 'running')
    await fireHook(別.page, 'Stop', '{"last_assistant_message":"返事その1"}')
    await expect(裏のタブ).toHaveAttribute('data-state', 'new')
    await expect(裏のタブ).toContainText('新着')

    await 裏のタブ.click()
    await expect(見えている(page, 'session-view')).toBeVisible()
    await タブ(page, 一つ目).click()
    await expect(裏のタブ).not.toHaveAttribute('data-state')

    await fireHook(別.page, 'Notification', '{"notification_type":"permission_prompt"}')
    await expect(裏のタブ).toHaveAttribute('data-state', 'ask')
    await expect(裏のタブ).toContainText('確認待ち')
  } finally {
    await 別.close()
  }
})

test('同じ名前の PJT に番号が付いても、状態の印は右端の1列にそろう', async ({ page }) => {
  test.slow()
  await openDashboard(page)
  const 置き場 = 一時の置き場('pjt-tab-same-')
  const dirs = ['a/onaji', 'b/onaji', 'c/betsu'].map((dir) => path.join(置き場, dir))
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true })
    await openSession(page, await spawnSession(page, dir))
    await showTerminal(page)
    await expectTerminalToContain(page, '[fake-claude] ready')
    await fireHook(page, 'UserPromptSubmit')
    await page.getByTestId('pjt-tabs-home').click()
  }
  const 印 = page.getByTestId('pjt-tab').locator('.state-mark')
  await expect(印).toHaveCount(3)
  await expect(page.locator('.pjt-tab .pjt-number')).not.toHaveCount(0)
  const 右端 = await 印.evaluateAll((marks) => marks.map((mark) => Math.round(mark.getBoundingClientRect().right)))
  expect(new Set(右端).size, `右端：${右端.join('・')}`).toBe(1)
})

test('選んでいるタブには、画面に出ていないセッションの「確認待ち」だけが出る', async ({
  page,
  browser,
}) => {
  test.slow()
  await openDashboard(page)
  const 一つ目 = 一時の置き場('pjt-tab-a-')
  const a = await spawnSession(page, 一つ目)
  const b = await spawnSession(page, 一つ目)
  const bId = (await b.getAttribute('data-card-id'))!
  await openSession(page, a)

  const 選んでいる = タブ(page, 一つ目)
  await expect(選んでいる).not.toHaveAttribute('data-state')
  const 別 = await 別の画面(browser, bId)
  try {
    await fireHook(別.page, 'Notification', '{"notification_type":"permission_prompt"}')
    await expect(選んでいる).toHaveAttribute('data-state', 'ask')
    await expect(選んでいる).toContainText('確認待ち')
  } finally {
    await 別.close()
  }
})
