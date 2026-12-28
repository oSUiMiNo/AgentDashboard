import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import { answer, arrived, live } from './fold-input'
import { addProject, archiveAll, openDashboard, WORK_DIR } from './helpers'
import { lineInks } from './ink'

const BODY = [
  '「実行中」の行に、回る輪を付けました。',
  '全体を直しています。',
  '',
  '（括弧で始まる段落です。）',
  '',
  '普通の字で始まる段落です。',
  '',
  '- 「一つ目」の項目です。',
  '- 目の前の項目です。',
  '',
  '> 『引用』の1行目です。',
  '> 国の話の2行目です。',
  '',
  ...[1, 2, 3, 4].flatMap((段) => [`${'#'.repeat(段)} 「見出し${段}」の行`, '', '国の話の段落です。', '']),
  '| 「左」の列 | 中の列 |',
  '| --- | --- |',
  '| 「値」です | 「値」です |',
  '| 国の値です | 国の値です |',
].join('\n')
let projectDir = ''

test.use({ deviceScaleFactor: 2 })

test.beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-bracket-'))
  fs.writeFileSync(path.join(projectDir, '括弧.md'), `${BODY}\n`, 'utf8')
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

test.afterAll(() => {
  if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true })
})

async function そろう(target: Locator, 括弧の行: number) {
  await target.page().setViewportSize({ width: 1280, height: 1800 })
  await target.scrollIntoViewIfNeeded()
  const lines = await lineInks(target)
  const 括弧か = ({ text }: { text: string }) => /^[「『（【]/u.test(text)
  const 漢字か = ({ text }: { text: string }) => /^\p{Script=Han}/u.test(text)
  expect(lines.filter(括弧か).length, '括弧で始まる行が在る').toBeGreaterThanOrEqual(括弧の行)
  for (const [at, line] of lines.entries()) {
    if (!括弧か(line)) continue
    const 隣 = lines.slice(at + 1).find(漢字か) ?? lines.slice(0, at).findLast(漢字か)
    expect(隣, `「${line.text}」と比べる普通の行が在る`).toBeDefined()
    expect(Math.abs(line.ink - 隣!.ink), `「${line.text}」と「${隣!.text}」の、線の左端の差`).toBeLessThanOrEqual(2.3)
  }
}

async function ファイルを開く(page: Page) {
  await openDashboard(page)
  const project = await addProject(page, projectDir)
  await project.dblclick({ position: { x: 5, y: 5 } })
  await page.getByTestId('project-files-toggle').click()
  await page.getByTestId('project-files-panel').getByTestId('folder-entry').filter({ hasText: '括弧.md' }).click()
  const body = page.getByTestId('file-markdown')
  await expect(body).toContainText('普通の字で始まる段落です。')
  return body
}

async function 返事と吹き出しがそろう(page: Page, info: TestInfo) {
  const input = await live(page, info)
  input.push([answer('「取消」を押した所です。\n国の話を続けます。\n（見本）の行です。')], undefined, Date.now() - 30000, true)
  input.push([answer(BODY)], undefined, Date.now() - 1000)
  await input.send()
  const 返事 = page.locator('[data-kind="assistant_text"]').last()
  await expect(返事).toContainText('普通の字で始まる段落です。', arrived)
  await page.mouse.move(1, 1)
  await そろう(返事.getByTestId('row-body').first(), 10)
  await そろう(page.locator('[data-testid="user-bubble"]').nth(1).getByTestId('row-body'), 2)
}

async function 詰める指定を効かなくする(page: Page) {
  await page.addInitScript(() => {
    const 止める = () => document.documentElement?.style.setProperty('text-spacing-trim', 'normal')
    止める()
    document.addEventListener('readystatechange', 止める)
  })
}

test('括弧で始まる行の頭が、返事と吹き出しの中で、普通の字の行とそろう', async ({ page }, info) => {
  await 返事と吹き出しがそろう(page, info)
})

test('括弧で始まる行の頭が、ファイルの Markdown の中で、普通の字の行とそろう', async ({ page }) => {
  await そろう(await ファイルを開く(page), 10)
})

test('詰める指定が効かないブラウザでも、返事と吹き出しの行の頭がそろう', async ({ page }, info) => {
  await 詰める指定を効かなくする(page)
  await 返事と吹き出しがそろう(page, info)
  await expect(page.locator('html')).toHaveAttribute('data-lead-marks', '')
})

test('詰める指定が効かないブラウザでも、ファイルの Markdown の行の頭がそろう', async ({ page }) => {
  await 詰める指定を効かなくする(page)
  await そろう(await ファイルを開く(page), 10)
  await expect(page.locator('html')).toHaveAttribute('data-lead-marks', '')
})

test('桁をそろえて読む所の括弧は、詰めない', async ({ page }) => {
  await openDashboard(page)
  const widths = await page.evaluate(() => {
    const box = document.createElement('div')
    box.innerHTML = '<p>「あ</p><pre>「あ</pre><p class="font-mono">「あ</p><div class="xterm"><span>「あ</span></div><p class="decision-code">「あ</p><table class="diff"><tbody><tr><td class="diff-code">「あ</td></tr></tbody></table>'
    document.body.append(box)
    const ratio = [...box.children].map((el) => {
      const range = document.createRange()
      const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!
      range.setStart(text, 0)
      range.setEnd(text, 1)
      return range.getBoundingClientRect().width / parseFloat(getComputedStyle(text.parentElement!).fontSize)
    })
    box.remove()
    return ratio
  })
  expect(widths[0], '地の文は半字').toBeCloseTo(0.5, 1)
  for (const width of widths.slice(1)) expect(width, '桁をそろえる所は1字').toBeCloseTo(1, 1)
})
