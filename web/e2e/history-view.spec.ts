import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { archiveAll, openDashboard, openSession, shotPath, spawnSession } from './helpers'
import { 届くまで, 当たりの数, 探す語, 始める, 履歴を作る, 変更したファイルの一覧を開く } from './history-sample'

const 撮影先 = shotPath('history-view-shots')

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

async function 撮る(page: Page, name: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.screenshot({ path: join(撮影先, `${name}.png`) })
}

async function はみ出していない(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
}

async function 現在の当たり(page: Page, 木: Locator) {
  return await 木.evaluate(() => {
    const highlight = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('history-find-current')
    const range = highlight ? [...highlight][0] : undefined
    if (!range) {
      return null
    }
    const rect = range.getBoundingClientRect()
    const row = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)?.closest('[data-row-id]')
    const box = document.querySelector('[data-testid="transcript-tree"]')!.getBoundingClientRect()
    return {
      text: range.toString(),
      rowId: row?.getAttribute('data-row-id') ?? null,
      inside: rect.height > 0 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1,
    }
  })
}

async function 全部届いてから探す(区画: Page | Locator) {
  const 欄 = 区画.getByTestId('history-search-input')
  const 件数 = 区画.getByTestId('history-search-count')
  await 欄.fill(探す語)
  await expect(件数).toContainText(`/ ${当たりの数}`, 届くまで)
  await 欄.fill('')
  await expect(件数).toHaveText('')
  await 欄.fill(探す語)
  await expect(件数).toHaveText(`${当たりの数} / ${当たりの数}`, 届くまで)
}

test.describe('履歴の検索（設計§4-7）', () => {
  test('履歴の中の Ctrl+F で開き、畳み・サブエージェントの中の当たりも順に出して、印を見える所へ運ぶ', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    const 木 = page.getByTestId('transcript-tree').first()
    await 木.click({ position: { x: 20, y: 20 } })
    await page.keyboard.press('Control+f')
    const 入力 = page.getByTestId('history-search-input')
    await expect(入力).toBeFocused()

    await 入力.fill(探す語)
    const 件数 = page.getByTestId('history-search-count')
    await expect(件数).toHaveText(new RegExp(`/ ${当たりの数}$`), 届くまで)
    await 入力.fill('')
    await expect(件数).toHaveText('')
    await 入力.fill(探す語)
    await expect(件数).toHaveText(`${当たりの数} / ${当たりの数}`, 届くまで)

    const 見えた語 = new Set<string>()
    for (let i = 0; i < 当たりの数; i += 1) {
      await expect.poll(async () => (await 現在の当たり(page, 木))?.inside ?? false, 届くまで).toBe(true)
      const 今 = (await 現在の当たり(page, 木))!
      expect(今.text).toBe(探す語)
      見えた語.add(今.rowId ?? '')
      if (i === 0) {
        await 撮る(page, 'search-newest-1280')
      }
      await page.keyboard.press('Enter')
    }
    expect(見えた語.size, '当たりごとに別の行へ跳ぶ').toBeGreaterThanOrEqual(4)
    await expect(page.getByTestId('subagent-toggle').first()).toBeVisible()

    await page.keyboard.press('Shift+Enter')
    await expect(件数).toContainText(`/ ${当たりの数}`)
    await 撮る(page, 'search-stepped-1280')

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('history-search')).toHaveCount(0)
  })

  test('履歴の外では Ctrl+F を奪わない。入口のボタンからは開ける', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    await page.getByTestId('composer').first().click()
    await page.keyboard.press('Control+f')
    await expect(page.getByTestId('history-search')).toHaveCount(0)
    await page.getByTestId('history-search-toggle').click()
    await expect(page.getByTestId('history-search-input')).toBeFocused()
    await page.getByTestId('history-search-input').fill('これは無い語です')
    await expect(page.getByTestId('history-search-count')).toHaveText('見つかりません')
    await 撮る(page, 'search-empty-1280')
    await page.getByTestId('history-search-toggle').click()
    await expect(page.getByTestId('history-search')).toHaveCount(0)
  })

  test('390px：入口の並びも検索の枠も画面に収まる', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await 始める(page)
    await はみ出していない(page)
    await page.getByTestId('history-search-toggle').click()
    const 枠 = page.getByTestId('history-search')
    await expect(枠).toBeVisible()
    await 全部届いてから探す(page)
    const 箱 = (await 枠.boundingBox())!
    expect(箱.x).toBeGreaterThanOrEqual(0)
    expect(箱.x + 箱.width).toBeLessThanOrEqual(390)
    await はみ出していない(page)
    await 撮る(page, 'search-390')
  })

  test('PJT 専用画面の横並びでも、その区画の履歴を探せる', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await openDashboard(page)
    const 最初 = await spawnSession(page)
    await openSession(page, 最初)
    await 履歴を作る(page)
    await page.goBack()
    const group = page.getByTestId('project-group').first()
    const project = await group.getAttribute('data-project')
    const host = await group.getAttribute('data-host')
    await page.goto(`/p/${encodeURIComponent(host ?? 'local')}/${encodeURIComponent(project ?? '')}`)
    const 区画 = page.getByTestId('session-view').first()
    await expect(区画).toBeVisible(届くまで)
    await 区画.getByTestId('history-search-toggle').click()
    await 全部届いてから探す(区画)
    await 撮る(page, 'search-pjt-side-by-side')
  })
})

test.describe('一覧と中身の動きとタッチ操作', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('2つの一覧で開く動き・中身の動き・見出しのボタンの大きさが揃う', async ({ page }) => {
    await 始める(page)
    const motion = (target: Locator) => target.evaluate((el) => {
      const style = getComputedStyle(el)
      return [style.animationName, style.animationDuration]
    })
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      await page.emulateMedia({ reducedMotion })
      const still = reducedMotion === 'reduce'
      for (const [kind, entry, detail] of [
        ['subagent', 'subagent-entry', 'subagent-content'],
        ['changed-files', 'changed-file-entry', 'changed-files-detail'],
      ]) {
        if (kind === 'changed-files') await page.getByTestId('session-info').tap()
        await page.getByTestId(`${kind}-toggle`).tap()
        const picker = page.getByTestId(`${kind}-picker`)
        const item = picker.getByTestId(entry).first()
        await expect(item).toBeVisible(届くまで)
        expect.soft(await motion(picker)).toEqual(still ? ['none', '0s'] : ['viewer-picker-reveal', '0.2s'])
        const row = (await item.boundingBox())!
        expect.soft(Math.min(row.width, row.height)).toBeGreaterThanOrEqual(44)
        await item.tap()
        const viewer = page.getByTestId(`${kind}-viewer`)
        const back = viewer.getByTestId(`${kind}-back`)
        await expect(back).toBeVisible()
        expect.soft(await motion(viewer.getByTestId(detail))).toEqual(still ? ['none', '0s'] : ['operation-advance', '0.16s'])
        for (const control of [back, viewer.getByTestId('viewer-prev'), viewer.getByTestId('viewer-next'), viewer.getByTestId('viewer-list')]) {
          const box = (await control.boundingBox())!
          expect.soft(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
          expect.soft(box.x + box.width).toBeLessThanOrEqual(390)
        }
        await back.tap()
        await expect(viewer).toHaveCount(0)
      }
    }
  })
})

test.describe('変更したファイルの一覧（設計§4-7）', () => {
  test('ファイルごとの回数・追加と削除の合計が出て、1つ選ぶと差分が時刻順に出る。失敗は含めない', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    await 変更したファイルの一覧を開く(page)
    const シート = page.getByTestId('changed-files-picker')
    await expect(シート.getByTestId('changed-file-entry')).toHaveCount(2, 届くまで)
    const 名前 = await シート.getByTestId('changed-file-name').allTextContents()
    expect(名前.sort()).toEqual(['a.ts', 'sub.ts'])
    const a = シート.locator('[data-testid="changed-file-entry"][data-path$="/a.ts"]')
    await expect(a.getByTestId('changed-file-count')).toHaveText('2 回')
    await expect(a.getByTestId('changed-file-delta')).toContainText('+2')
    const sub = シート.locator('[data-testid="changed-file-entry"][data-path$="/sub.ts"]')
    await expect(sub.getByTestId('changed-file-subagent')).toBeVisible()
    await expect(シート.getByTestId('changed-files-failed')).toContainText('1 件')
    await 撮る(page, 'changed-files-list-1280')

    const 履歴の幅 = (await page.getByTestId('transcript-tree').first().boundingBox())!.width
    await a.click()
    const 中身 = page.getByTestId('changed-files-viewer')
    const 変更 = 中身.getByTestId('file-change')
    await expect(変更).toHaveCount(2)
    await expect(変更.nth(0)).toContainText('let two = 2')
    await expect(変更.nth(1)).toContainText('let three = 3')
    await 撮る(page, 'changed-files-detail-1280')

    await expect(page.getByTestId('changed-files-detail')).toBeFocused()
    expect(Math.abs((await 中身.boundingBox())!.width - 履歴の幅)).toBeLessThanOrEqual(1)
    await page.keyboard.press('Alt+ArrowDown')
    await expect(中身.getByTestId('viewer-position')).toHaveText('2 / 2')
    await page.keyboard.press('Alt+ArrowUp')
    await expect(中身.getByTestId('viewer-position')).toHaveText('1 / 2')
    await page.keyboard.press('Escape')
    await expect(中身).toHaveCount(0)
    await expect(page.getByTestId('session-info')).toBeFocused()
  })

  test('「履歴で見る」で、その変更の行へ跳ぶ。サブエージェントの中身とは同時に出さない', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    await 変更したファイルの一覧を開く(page)
    const 中身 = page.getByTestId('changed-files-viewer')
    await page.getByTestId('changed-files-picker').locator('[data-testid="changed-file-entry"][data-path$="/sub.ts"]').click()
    await 中身.getByTestId('file-change-show').click()
    await expect(中身).toHaveCount(0)
    const 木 = page.getByTestId('transcript-tree').first()
    await expect(木.getByText('sub.ts').first()).toBeVisible(届くまで)
    await 撮る(page, 'changed-files-show-in-history-1280')

    await page.getByTestId('subagent-toggle').click()
    await page.getByTestId('subagent-entry').first().click()
    await expect(page.getByTestId('subagent-viewer')).toBeVisible()
    await expect(中身).toHaveCount(0)
    await 変更したファイルの一覧を開く(page)
    await page.getByTestId('changed-file-entry').first().click()
    await expect(中身).toBeVisible()
    await expect(page.getByTestId('subagent-viewer')).toHaveCount(0)
  })

  test('390px：一覧から中身へ、区画の幅いっぱいに開き、戻れる。横に溢れない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await 始める(page)
    await 変更したファイルの一覧を開く(page)
    const 区画の幅 = (await page.getByTestId('transcript-tree').first().boundingBox())!.width
    const 一覧 = page.getByTestId('changed-files-picker')
    await expect(一覧.getByTestId('changed-file-entry').first()).toBeVisible(届くまで)
    await はみ出していない(page)
    await 撮る(page, 'changed-files-list-390')
    await 一覧.getByTestId('changed-file-entry').first().click()
    const 中身 = page.getByTestId('changed-files-viewer')
    await expect(中身.getByTestId('file-change').first()).toBeVisible()
    expect(Math.abs((await 中身.boundingBox())!.width - 区画の幅)).toBeLessThanOrEqual(1)
    await はみ出していない(page)
    await expect(page.getByTestId('toast')).toHaveCount(0, 届くまで)
    await page.screenshot({ path: shotPath('viewer-redo/changed-files-viewer-390.png') })
    await 中身.getByTestId('changed-files-back').click()
    await expect(中身).toHaveCount(0)
  })

  for (const 幅 of [1280, 390]) {
    test(`${幅}px：「i」の窓の中に件数つきの入口があり、押すと窓と入れ替わりに「i」の下へ一覧が開く`, async ({ page }) => {
      await page.setViewportSize({ width: 幅, height: 844 })
      await 始める(page)
      await expect(page.getByTestId('session-ops').getByTestId('changed-files-toggle')).toHaveCount(0)
      const 印 = page.getByTestId('session-info')
      await 印.click()
      const 窓 = page.getByTestId('session-info-card')
      const 入口 = 窓.getByTestId('changed-files-toggle')
      await expect(入口.getByTestId('changed-files-count')).toHaveText('2 件')
      const 窓の箱 = (await 窓.boundingBox())!
      expect(窓の箱.x).toBeGreaterThanOrEqual(7)
      expect(窓の箱.x + 窓の箱.width, '画面の端に付かない').toBeLessThanOrEqual(幅 - 7)
      expect(await 窓.evaluate((el) => el.scrollHeight - el.clientHeight), '窓の中で送らずに全部見える').toBeLessThanOrEqual(1)
      await 撮る(page, `session-info-window-${幅}`)
      await 入口.click()
      await expect(窓).toHaveCount(0)
      const 一覧 = page.getByTestId('changed-files-picker')
      await expect(一覧.getByTestId('changed-file-entry')).toHaveCount(2)
      const 印の箱 = (await 印.boundingBox())!
      const 一覧の箱 = (await 一覧.boundingBox())!
      expect(一覧の箱.y).toBeGreaterThanOrEqual(印の箱.y + 印の箱.height)
      expect(一覧の箱.y - (印の箱.y + 印の箱.height)).toBeLessThanOrEqual(12)
      await page.keyboard.press('Escape')
      await expect(一覧).toHaveCount(0)
      await expect(印).toBeFocused()
    })
  }

  test('PJT 専用画面の横並びでも、入口があり一覧が開く', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await openDashboard(page)
    const 最初 = await spawnSession(page)
    await openSession(page, 最初)
    await 履歴を作る(page)
    await page.goBack()
    const group = page.getByTestId('project-group').first()
    const project = await group.getAttribute('data-project')
    const host = await group.getAttribute('data-host')
    await page.goto(`/p/${encodeURIComponent(host ?? 'local')}/${encodeURIComponent(project ?? '')}`)
    const 区画 = page.getByTestId('session-view').first()
    await expect(区画).toBeVisible(届くまで)
    const 区画の幅 = (await 区画.getByTestId('transcript-tree').first().boundingBox())!.width
    await 変更したファイルの一覧を開く(page, 区画)
    await expect(page.getByTestId('changed-file-entry')).toHaveCount(2, 届くまで)
    await 撮る(page, 'changed-files-pjt-side-by-side')
    await page.getByTestId('changed-file-entry').first().click()
    const 中身 = 区画.getByTestId('changed-files-viewer')
    await expect(中身.getByTestId('file-change').first()).toBeVisible()
    expect(Math.abs((await 中身.boundingBox())!.width - 区画の幅)).toBeLessThanOrEqual(1)
  })
})
