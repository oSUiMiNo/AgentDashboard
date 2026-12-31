import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { addProject, archiveAll, openDashboard, WORK_DIR } from './helpers'

const FILE = '長い原文.md'

/** 約46KB の合成した文書。見出し・段落・箇条書き・表・コードを混ぜる */
function makeText() {
  let text = '# 合成した試験文書\n\n'
  for (let n = 1; Buffer.byteLength(text) < 46 * 1024; n += 1) {
    text += `## 節${n} 見出しの例\n\n目印${n} これは打鍵の速さを測るための段落で、**太字**と\`コード\`と[リンク](https://example.com/${n})を含む。\n\n`
    text += `- 箇条書き${n}-1\n  - 入れ子の項目\n- [ ] 確かめること${n}\n\n`
    if (n % 2 === 0) text += `| 項目 | 状態 |\n| --- | --- |\n| 値${n} | 未確認 |\n\n`
    if (n % 3 === 0) text += '```typescript\nconst value = ' + n + '\nconsole.log(value)\n```\n\n'
  }
  return text
}

let projectDir = ''
let pageErrors: string[] = []

test.beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-rawtype-'))
  fs.mkdirSync(path.join(projectDir, 'MyDocs'))
})

test.beforeEach(({ page }) => {
  fs.writeFileSync(path.join(projectDir, 'MyDocs', FILE), makeText(), 'utf8')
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

async function openRaw(page: Page) {
  await page.setViewportSize({ width: 1500, height: 950 })
  await openDashboard(page)
  const project = await addProject(page, projectDir)
  await project.dblclick({ position: { x: 5, y: 5 } })
  await page.getByTestId('project-files-toggle').click()
  const sidebar = page.getByTestId('project-files-panel')
  await sidebar.getByTestId('folder-entry').filter({ hasText: 'MyDocs' }).click()
  await sidebar.getByTestId('folder-entry').filter({ hasText: FILE }).click()
  await expect(page.getByTestId('file-markdown-editor')).toHaveAttribute('contenteditable', 'true', { timeout: 60_000 })
  await page.getByTestId('file-toggle-mode').click()
  const area = page.getByTestId('file-editor')
  await expect(area).toBeVisible()
  // 色が付いた後でないと、打った字が出ない不具合は起きない
  await expect.poll(() => page.locator('.file-editor-paint span').count(), { timeout: 60_000 }).toBeGreaterThan(20)
  return area
}

/** 見えている行が、打つ層の同じ行の位置に、同じ字と行番号で出ているか */
function misplaced(page: Page) {
  return page.evaluate(() => {
    const area = document.querySelector<HTMLTextAreaElement>('[data-testid="file-editor"]')!
    const lines = area.value.split('\n')
    const height = (area.scrollHeight - parseFloat(getComputedStyle(area).paddingBottom)) / lines.length
    const top = area.getBoundingClientRect().top
    const rows = (selector: string) => [...document.querySelectorAll<HTMLElement>(`${selector} > div:not([style])`)]
    const numbers = rows('.file-editor-gutter')
    const painted = rows('.file-editor-paint')
    const wrong: string[] = []
    const first = Math.ceil(area.scrollTop / height)
    const last = Math.min(lines.length, Math.floor((area.scrollTop + area.clientHeight) / height)) - 1
    for (let at = first; at <= last; at += 1) {
      const where = top + at * height - area.scrollTop
      const number = numbers.find((row) => row.textContent === String(at + 1))
      const paint = painted.find((row) => Math.abs(row.getBoundingClientRect().top - where) < 2)
      if (!number || Math.abs(number.getBoundingClientRect().top - where) >= 2) wrong.push(`${at + 1} 行目の番号`)
      if (!paint || paint.textContent!.replace(/\n$/, '') !== lines[at]) wrong.push(`${at + 1} 行目の字`)
    }
    return { wrong, checked: last - first + 1, drawn: painted.length, total: lines.length }
  })
}

test('原文の面で打った字は、すぐ色の層に出る', async ({ page }) => {
  const area = await openRaw(page)
  await area.evaluate((el: HTMLTextAreaElement) => {
    const at = el.value.indexOf('目印3 ') + 4
    el.focus()
    el.setSelectionRange(at, at)
    const seen: number[] = []
    Object.assign(window, { rawSeen: seen })
    el.addEventListener('input', () => {
      const from = performance.now()
      const start = el.value.lastIndexOf('\n', el.selectionStart - 1) + 1
      // 行の頭からカーソルまで。後の打鍵が済んだ行も、この字で始まる
      const typed = el.value.slice(start, el.selectionStart)
      const look = () => {
        const shown = [...document.querySelectorAll('.file-editor-paint > div')].some(
          (row) => row.textContent!.startsWith(typed) && row.querySelector('span') !== null,
        )
        if (shown) seen.push(performance.now() - from)
        else requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    })
  })
  const letters = [...'abcdefghijklmnopqrst']
  for (const letter of letters) {
    await page.keyboard.press(letter)
    await page.waitForTimeout(90)
  }
  const measured = () => page.evaluate(() => (window as unknown as { rawSeen: number[] }).rawSeen)
  await expect.poll(async () => (await measured()).length).toBe(letters.length)
  const sorted = (await measured()).sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  console.log(`打った字が見えるまで：中央 ${median.toFixed(0)}ms・最大 ${sorted.at(-1)!.toFixed(0)}ms`)
  expect(median).toBeLessThan(100)

  // 下の行へ送っても、字と行番号が打つ層の行に重なる（行の高さの端数は下の行ほど積もる）
  const followsScroll = async (label: string) => {
    for (const ratio of [0.5, 1, 0, 0.8]) {
      await area.evaluate((el: HTMLTextAreaElement, to) => {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * to
      }, ratio)
      await expect.poll(async () => (await misplaced(page)).wrong, { message: `${label}・送り ${ratio}` }).toEqual([])
      const now = await misplaced(page)
      expect(now.checked).toBeGreaterThan(20)
      expect(now.drawn, '全部の行は描かない').toBeLessThan(now.total / 3)
    }
  }
  await followsScroll('既定の倍率')
  // 倍率を変えると行の高さが変わる。描く行と上の箱の高さを取り直す
  await page.getByTestId('file-zoom-in').click()
  await page.getByTestId('file-zoom-in').click()
  await followsScroll('拡大')
})
