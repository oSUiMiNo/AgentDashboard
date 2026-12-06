import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { addProject, archiveAll, openDashboard, WORK_DIR } from './helpers'

let projectDir = ''
let pageErrors: string[] = []

const CODE = Array.from({ length: 80 }, (_, i) => `def handler_${i}():\n    total = ${i}\n    return total\n`).join('\n')

test.beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-viewer-'))
  fs.mkdirSync(path.join(projectDir, 'docs'))
})

test.beforeEach(({ page }) => {
  fs.writeFileSync(path.join(projectDir, 'app.py'), CODE, 'utf8')
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# 読む\n\n[概要](docs/概要.md) を見る。\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, 'docs', '概要.md'), '# 概要\n\n本文\n', 'utf8')
  fs.writeFileSync(path.join(projectDir, 'data.bin'), Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256)))
  for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(projectDir, `長いタブの名前_${i}.txt`), `${i}\n`, 'utf8')
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
  expect(pageErrors).toEqual([])
})

test.afterAll(() => {
  if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true })
})

async function openProject(page: Page) {
  await openDashboard(page)
  const project = await addProject(page, projectDir)
  await project.dblclick({ position: { x: 5, y: 5 } })
  await page.getByTestId('project-files-toggle').click()
  return page.getByTestId('project-files-panel')
}

async function closeSidebar(page: Page) {
  const closeButton = page.getByTestId('project-files-close')
  if (await closeButton.isVisible()) await closeButton.click()
  else if (await page.getByTestId('project-files-panel').isVisible()) await page.getByTestId('project-files-toggle').click()
}

test('探す欄で Enter を押し続けても、焦点は探す欄に残り本文は変わらない', async ({ page }) => {
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'app.py' }).click()
  await closeSidebar(page)
  const editor = page.getByTestId('file-editor')
  await expect(editor).toHaveValue(CODE)
  await page.getByTestId('file-find-open').click()
  await page.getByTestId('file-find-input').fill('total')
  await expect(page.getByTestId('file-find-count')).toHaveText('1 / 160')
  for (let i = 0; i < 4; i++) await page.keyboard.press('Enter')
  await page.keyboard.press('Shift+Enter')
  await expect(page.getByTestId('file-find-input')).toBeFocused()
  await expect(page.getByTestId('file-find-count')).toHaveText('4 / 160')
  await expect(editor).toHaveValue(CODE)
  await expect(page.getByTestId('file-save')).toBeDisabled()
  const marks = page.getByTestId('file-editor-marks').locator('mark')
  await expect(marks).toHaveCount(160)
  const current = page.getByTestId('file-editor-marks').locator('mark[data-current]')
  await expect(current).toHaveCount(1)
  const box = (await current.boundingBox())!
  const body = (await page.getByTestId('file-body').boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(body.y)
  expect(box.y + box.height).toBeLessThanOrEqual(body.y + body.height)
  expect(await current.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('file-editor-marks')).toHaveCount(0)
  await expect(editor).toBeFocused()
  expect(fs.readFileSync(path.join(projectDir, 'app.py'), 'utf8')).toBe(CODE)
})

test('タブが帯からあふれても、開いたタブは ✕ まで見えるところへ送られる', async ({ page }) => {
  const sidebar = await openProject(page)
  for (let i = 0; i < 9; i++) {
    await sidebar.getByTestId('folder-entry').filter({ hasText: `長いタブの名前_${i}.txt` }).click()
    const selected = page.getByRole('tab', { selected: true })
    await expect(selected).toHaveText(`長いタブの名前_${i}.txt`)
    await expect.poll(async () => page.evaluate(() => {
      const tab = document.querySelector('[role="tab"][aria-selected="true"]')!
      const whole = tab.parentElement!.getBoundingClientRect()
      const strip = tab.closest('.overflow-x-auto')!.getBoundingClientRect()
      return whole.left >= strip.left - 1 && whole.right <= strip.right + 1
    })).toBe(true)
  }
  const strip = page.getByRole('tab', { selected: true }).locator('xpath=ancestor::*[contains(@class,"overflow-x-auto")][1]')
  expect(await strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
})

test('タブの帯の上でガラスのつまみが出ても、ホイールで帯を横へ送り続けられる（修正ラッシュ_2026-1206-0342 要望20 のレビュー）', async ({
  page,
}) => {
  const sidebar = await openProject(page)
  for (let i = 0; i < 9; i++) {
    await sidebar.getByTestId('folder-entry').filter({ hasText: `長いタブの名前_${i}.txt` }).click()
    await expect(page.getByRole('tab', { selected: true })).toHaveText(`長いタブの名前_${i}.txt`)
  }
  await closeSidebar(page)
  const strip = page.locator('.file-tabs')
  await strip.evaluate((element) => {
    element.scrollLeft = 0
  })
  const 帯 = (await strip.boundingBox())!
  await page.mouse.move(帯.x + 帯.width / 2, 帯.y + 帯.height / 2)
  await page.mouse.wheel(0, 100)
  const つまみ = page.locator('.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-axis="x"][data-active]')
  await expect(つまみ).toHaveCount(1)
  const 位置 = (await つまみ.boundingBox())!
  await page.mouse.move(位置.x + 位置.width / 2, 位置.y + 位置.height / 2)
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.classList.contains('overlay-scroll-thumb'), {
    x: 位置.x + 位置.width / 2,
    y: 位置.y + 位置.height / 2,
  })).toBe(true)
  const 前 = await strip.evaluate((element) => element.scrollLeft)
  await page.mouse.wheel(0, 100)
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(前 + 20)
})

test('文書の中の相対リンクは、ファイルのタブで開く', async ({ page }) => {
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'README.md' }).click()
  await closeSidebar(page)
  const editor = page.getByTestId('file-markdown-editor')
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  const pages = page.context().pages().length
  await editor.locator('a', { hasText: '概要' }).click({ modifiers: ['ControlOrMeta'] })
  await expect(page.getByRole('tab', { selected: true })).toHaveText('概要.md')
  await expect(page.getByTestId('file-markdown-editor').locator('h1')).toHaveText('概要')
  await page.getByRole('tab', { name: 'README.md' }).click()
  await page.getByTestId('file-markdown-editor').locator('a', { hasText: '概要' }).click()
  const preview = page.locator('.milkdown-link-preview[data-show="true"] a.link-display')
  await expect(preview).toHaveText('docs/概要.md')
  await preview.click()
  await expect(page.getByRole('tab', { selected: true })).toHaveText('概要.md')
  expect(page.context().pages().length).toBe(pages)
})

test('テキストでないファイルは、落ち着いた案内とブラウザで開く道を出す', async ({ page }) => {
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'data.bin' }).click()
  const notice = page.getByTestId('file-unsupported')
  await expect(notice).toContainText('テキストではないので、ここでは中身を表示できません。')
  await expect(notice.getByRole('link', { name: 'ブラウザで開く' })).toHaveAttribute('href', /as=raw/)
  await expect(page.getByTestId('file-error')).toHaveCount(0)
  await expect(page.getByTestId('file-zoom')).toBeHidden()
  await expect(page.getByTestId('file-zoom')).toHaveCount(1)
})

test('サイドバーはパンくずの行を出さず、根の段のメニューは PJT の名を右クリックすると出る（2026-12-06 の要望）', async ({ page }) => {
  const sidebar = await openProject(page)
  const crumbs = sidebar.getByTestId('folder-crumbs')
  await expect(crumbs, 'パンくずは出さない').toBeHidden()
  const 題 = page.getByTestId('project-name').first()
  await 題.click({ button: 'right' })
  const メニュー = page.getByRole('menu')
  await expect(メニュー, 'PJT の名の右クリックで、根のフォルダのメニューが出る').toBeVisible()
  await expect(メニュー.getByTestId('folder-name-full')).toHaveText(path.basename(projectDir))
  await page.keyboard.press('Escape')
  await expect(メニュー).toHaveCount(0)
})

test('ファイルの上部は1段で、器を持つのは選んだタブだけ', async ({ page }) => {
  const sidebar = await openProject(page)
  for (let i = 0; i < 9; i++) await sidebar.getByTestId('folder-entry').filter({ hasText: `長いタブの名前_${i}.txt` }).click()
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'README.md' }).click()
  await closeSidebar(page)
  const strip = page.getByTestId('file-tabs')
  await expect(strip).toHaveAttribute('data-overflow', /start|both/)
  /*
    **区切り線の1pxは、帯の中身に数えない**（2026-12-02）。`6e21d2e3`（帯を詰める工事）で、
    区切り線を器の `border-t` から**タブ帯の `header` の `border-b`** へ移したため、
    `header` の外形は中身28px＋線1px＝29px になる。見たいのは「中身が1段か」なので、
    線を引いて比べる（帯そのものは次の検査が 28px ちょうどで見ている）。
  */
  const 上部 = await page.getByTestId('file-view').locator('header').evaluate((el) => ({
    外形: el.getBoundingClientRect().height,
    線: parseFloat(getComputedStyle(el).borderBottomWidth) || 0,
  }))
  expect(上部.外形 - 上部.線).toBeLessThanOrEqual(28)
  expect(await strip.evaluate((element) => {
    const style = getComputedStyle(element)
    return element.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom)
  })).toBe(28)
  expect(await strip.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true)
  const faces = await page.locator('[data-tab-slot]').evaluateAll((slots) => slots.map((slot) => [slot.hasAttribute('data-selected'), getComputedStyle(slot).backgroundColor]))
  for (const [selected, color] of faces) {
    if (selected) expect(color).not.toBe('rgba(0, 0, 0, 0)')
    else expect(color).toBe('rgba(0, 0, 0, 0)')
  }
  expect(faces.filter(([selected]) => selected)).toHaveLength(1)
  const selectedFace = faces.find(([selected]) => selected)![1] as string
  const [r, g, b] = selectedFace.replace(/^color\(srgb /, '').match(/[\d.]+/g)!.map(Number)
  const scale = selectedFace.startsWith('color(') ? 1 : 255
  expect(g! / scale).toBeGreaterThan(r! / scale + 0.04)
  expect(b! / scale).toBeGreaterThan(r! / scale + 0.04)
  const save = page.getByTestId('file-save')
  await expect(save).toHaveAccessibleName('保存する')
  expect((await save.innerText()).trim()).toBe('')
  const editor = page.getByTestId('file-markdown-editor')
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await expect(page.locator('.md-editor-history')).toHaveCount(0)
  const header = (await page.getByTestId('file-view').locator('header').boundingBox())!
  const body = (await page.getByTestId('file-body').boundingBox())!
  expect(body.y - (header.y + header.height)).toBeLessThanOrEqual(10)
  await editor.locator('h1').click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('追記')
  await expect(save).toHaveAttribute('data-unsaved', 'true')
  const undo = page.locator('.md-editor-history').getByRole('button', { name: '元に戻す' })
  await expect(undo).toBeVisible()
  const undoBox = (await undo.boundingBox())!
  expect(undoBox.y + undoBox.height).toBeLessThanOrEqual(body.y + body.height)
  expect(body.y + body.height - (undoBox.y + undoBox.height)).toBeLessThanOrEqual(16)
  expect(undoBox.x + undoBox.width).toBeLessThanOrEqual(body.x + body.width)
  await undo.click()
  await expect(editor.locator('h1')).toHaveText('読む')
  const before = await strip.evaluate((element) => element.scrollLeft)
  await strip.hover()
  await page.mouse.wheel(0, -300)
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeLessThan(before)
})

test('テキストのエディタも、横に長い行は横スクロールバーを出さずにぼかす', async ({ page }) => {
  fs.writeFileSync(path.join(projectDir, '長い行.txt'), `${'y'.repeat(500)}\n短い\n`, 'utf8')
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: '長い行.txt' }).click()
  await closeSidebar(page)
  const editor = page.getByTestId('file-editor')
  await expect(editor).toBeVisible()
  const stack = page.locator('.file-editor-stack')
  await expect(stack).toHaveAttribute('data-edge', 'end')
  expect(await editor.evaluate((element) => element.offsetHeight - element.clientHeight)).toBe(0)
  await editor.evaluate((element) => { element.scrollLeft = element.scrollWidth })
  await expect(stack).toHaveAttribute('data-edge', 'start')
})

test('テキストのエディタも、縦に長ければ上下の端をぼかす（横と重なるときは2枚重ねる）', async ({ page }) => {
  /*
    **2026-12-02 の利用者の指定**（「スクロールされうる全てのビューの上端と下端…」）。

    ファイルのエディタは**文字が透明な `<textarea>`** で、見えているのは下の色付きの層。
    だから印は親（`.file-editor-stack`）へ付ける。**横にも長い行があると、横と縦の
    2枚が同じ箱に要る**——`mask-image` は1枚しか効かないので、重ねて交差させる。
  */
  const 行 = Array.from({ length: 120 }, (_, i) => `${'z'.repeat(300)} ${i}`).join('\n')
  fs.writeFileSync(path.join(projectDir, '縦長.txt'), `${行}\n`, 'utf8')
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: '縦長.txt' }).click()
  await closeSidebar(page)
  const editor = page.getByTestId('file-editor')
  await expect(editor).toBeVisible()
  const stack = page.locator('.file-editor-stack')

  // **先頭に居る**（上へは送れない）→ 下端だけ。横にも長いので横の印も付く
  await expect(stack).toHaveAttribute('data-edge-y', 'end')
  await expect(stack).toHaveAttribute('data-edge', 'end')

  // 横と縦の2枚が、交差で重なっていること
  const 見た目 = await stack.evaluate((element) => ({
    mask: getComputedStyle(element).maskImage,
    composite: getComputedStyle(element).maskComposite,
  }))
  expect(
    見た目.mask.split('linear-gradient').length - 1,
    '横と縦の2枚が当たること',
  ).toBeGreaterThanOrEqual(2)
  expect(見た目.composite).toMatch(/intersect|source-in/)

  // 少し下げると両端、いちばん下で上端だけ
  await editor.evaluate((element) => { element.scrollTop = 20 })
  await expect(stack).toHaveAttribute('data-edge-y', 'both')
  await editor.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(stack).toHaveAttribute('data-edge-y', 'start')
})

test('開いているファイルが外で書き換わると、見に行って読み直し、そのことを知らせる', async ({ page }) => {
  const sidebar = await openProject(page)
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'app.py' }).click()
  await closeSidebar(page)
  const editor = page.getByTestId('file-editor')
  await expect(editor).toHaveValue(CODE)
  fs.writeFileSync(path.join(projectDir, 'app.py'), `${CODE}# 外で足した行\n`, 'utf8')
  await expect(editor).toHaveValue(`${CODE}# 外で足した行\n`, { timeout: 10_000 })
  await expect(page.getByTestId('file-external-reload')).toBeVisible()
  await expect(page.getByTestId('file-save')).toBeDisabled()
})

test('書きかけのあるタブに点が付き、一覧から保存済みのタブだけをまとめて閉じられる', async ({ page }) => {
  const sidebar = await openProject(page)
  for (let i = 0; i < 9; i++) await sidebar.getByTestId('folder-entry').filter({ hasText: `長いタブの名前_${i}.txt` }).click()
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'app.py' }).click()
  await expect(sidebar.getByRole('link', { name: 'app.py' })).toHaveAttribute('aria-current', 'page')
  await closeSidebar(page)
  const editor = page.getByTestId('file-editor')
  await editor.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('# 書きかけ')
  const app = page.getByRole('tab', { name: 'app.py（未保存）' })
  await expect(app).toHaveAttribute('data-unsaved', 'true')
  await page.getByRole('tab', { name: '長いタブの名前_3.txt' }).click()
  await expect(page.getByTestId('file-editor')).toHaveValue('3\n')
  const open = page.getByTestId('file-tab-list-open')
  await expect(open).toHaveText(/10/)
  await open.click()
  const list = page.getByTestId('file-tab-list')
  await expect(list.getByTestId('file-tab-list-item')).toHaveCount(10)
  await list.getByTestId('file-tab-close-saved').click()
  await expect(page.getByTestId('file-tab')).toHaveCount(2)
  expect(await page.getByTestId('file-tab').allInnerTexts()).toEqual(expect.arrayContaining(['長いタブの名前_3.txt', 'app.py']))
})
