import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { addProject, archiveAll, openDashboard, WORK_DIR } from './helpers'

const FILE = '長い合成文書.md'
// 直す前は約370ms、直した後は数十ms。混んだ機械でも分かれる線
const LIMIT = 100

/** 見出し・段落・箇条書き・チェック・表・コードを混ぜた約46KB の文書 */
function document46kb() {
  let text = '# 合成した試験文書\n\n'
  for (let n = 1; Buffer.byteLength(text) < 46 * 1024; n += 1) {
    text += `## 節${n} 見出しの例\n\n目印${n} これは打鍵の速さを測るための段落で、**太字**と\`コード\`と[リンク](https://example.com/${n})を含む。ふつうの長さの文が二つ続く。\n「括弧で始まる行」もある。\n\n`
    text += `- 箇条書き${n}-1\n- 箇条書き${n}-2\n  - 入れ子の項目\n- [ ] 確かめること${n}\n- [x] 済んだこと${n}\n\n`
    if (n % 2 === 0) text += `| 項目 | 状態 | 備考 |\n| --- | --- | --- |\n| 値${n} | 未確認 | なし |\n| 値${n}b | 済み | あり |\n\n`
    if (n % 3 === 0) text += `\`\`\`typescript\nconst value = ${n}\nconsole.log(value)\n\`\`\`\n\n`
    if (n % 5 === 0) text += '---\n\n<br/>\n<br/>\n\n'
  }
  return text
}

let projectDir = ''

test.beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-mdtype-'))
  fs.writeFileSync(path.join(projectDir, FILE), document46kb(), 'utf8')
})

test.afterEach(async ({ page }) => { await archiveAll(page) })

test.afterAll(() => {
  if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true })
})

/** 1打ごとに「押した瞬間 → 次の絵が出た後」を画面の中で測り、中央の値を返す */
async function medianLatency(page: Page, keys: string[]) {
  await page.evaluate(() => {
    const w = window as unknown as { __latency: number[], __listening?: boolean }
    w.__latency = []
    if (w.__listening) return
    w.__listening = true
    window.addEventListener('keydown', () => {
      const start = performance.now()
      requestAnimationFrame(() => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => w.__latency.push(performance.now() - start)
        channel.port2.postMessage(0)
      })
    }, true)
  })
  for (const key of keys) {
    await page.keyboard.press(key)
    await page.waitForTimeout(90)
  }
  const read = () => page.evaluate(() => (window as unknown as { __latency: number[] }).__latency)
  await expect.poll(async () => (await read()).length).toBe(keys.length)
  return [...await read()].sort((a, b) => a - b)[Math.floor(keys.length / 2)]!
}

test('長い Markdown を整形した面で打っても、打鍵が待たされない', async ({ page }) => {
  test.setTimeout(120_000)
  await openDashboard(page)
  const project = await addProject(page, projectDir)
  await project.dblclick({ position: { x: 5, y: 5 } })
  await page.getByTestId('project-files-toggle').click()
  await page.getByTestId('project-files-panel').getByTestId('folder-entry').filter({ hasText: FILE }).click()
  const editor = page.getByTestId('file-markdown-editor')
  await expect(editor).toHaveAttribute('contenteditable', 'true', { timeout: 60_000 })
  const paragraph = editor.locator('p').filter({ hasText: '目印3 ' }).first()
  await paragraph.click()
  await page.keyboard.press('End')

  const letters = [...'abcdefghijklmnopqrst']
  const typing = await medianLatency(page, letters)
  // 打った字が本当に入っていないと、速くても意味が無い
  await expect(editor).toContainText(letters.join(''))
  await expect(page.getByTestId('file-save')).toBeEnabled()
  expect(typing, `字を打って絵が出るまでの中央値 ${typing.toFixed(0)}ms`).toBeLessThan(LIMIT)

  const blocks = await editor.locator(':scope > *').count()
  const enter = await medianLatency(page, Array.from({ length: 6 }, () => 'Enter'))
  expect(await editor.locator(':scope > *').count()).toBeGreaterThan(blocks)
  expect(enter, `改行して絵が出るまでの中央値 ${enter.toFixed(0)}ms`).toBeLessThan(LIMIT)
})
