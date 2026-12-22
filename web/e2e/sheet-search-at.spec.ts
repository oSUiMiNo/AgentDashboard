import fs from 'node:fs'
import path from 'node:path'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
  WORK_DIR,
  writeTranscript,
} from './helpers'
import { 届くまで, 始める, 探す語 } from './history-sample'

const PROJECT_DIR = path.join(WORK_DIR, 'adash-e2e-r2-view')
const 候補の行 = '[data-testid="at-menu"] [role="option"]'

test.beforeAll(() => {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true })
  const put = (relative: string) => {
    const target = path.join(PROJECT_DIR, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'x\n')
  }
  put('README.md')
  put('my docs/myfind.ts')
  put('src/main.rs')
})

test.afterAll(() => {
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true })
})

test.afterEach(async ({ page }) => {
  await page.request.put('/api/settings', { data: { motion_quiet: 'lively' } })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await archiveAll(page)
})

async function 小さな履歴で始める(page: Page, lines: object[]) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  const dir = mkdtempSync(path.join(tmpdir(), 'agentdashboard-r2-'))
  const file = path.join(dir, 'session.jsonl')
  const common = {
    sessionId: '00000000-0000-4000-8000-0000000000dd',
    version: '2.1.220',
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd: '/work/sample',
    gitBranch: 'HEAD',
  }
  let before: string | null = null
  const body = lines.map((entry, index) => {
    const id = `eeeeeeee-1111-4000-8000-${String(index + 1).padStart(12, '0')}`
    const row = {
      ...(entry as object),
      uuid: id,
      parentUuid: before,
      isSidechain: false,
      ...common,
      timestamp: `2026-12-21T01:00:${String(index).padStart(2, '0')}.000Z`,
    }
    before = id
    return JSON.stringify(row)
  })
  writeFileSync(file, body.join('\n') + '\n')
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, file)
  await showTranscript(page)
}

async function 現在の当たりの位置(page: Page) {
  return await page.evaluate(() => {
    const highlight = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('history-find-current')
    const range = highlight ? [...highlight][0] : undefined
    const bar = document.querySelector('[data-testid="history-search"]')!.getBoundingClientRect()
    if (!range) {
      return null
    }
    const rect = range.getBoundingClientRect()
    return { top: rect.top, barBottom: bar.bottom }
  })
}

test.describe('中身の表示と入力欄', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('390px：変更ファイルの中身の末尾は入力欄に隠れず、Tab で一周しても、隠れて押せるものが残らない', async ({ page }) => {
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    await page.getByTestId('changed-files-picker').locator('[data-testid="changed-file-entry"][data-path$="/a.ts"]').click()
    const 面 = page.getByTestId('changed-files-detail')
    await expect(面.getByTestId('file-change')).toHaveCount(2)
    await expect
      .poll(async () => {
        await 面.evaluate((el) => {
          el.scrollTop = el.scrollHeight
        })
        const 末尾 = (await 面.getByTestId('file-change').last().boundingBox())!
        const composerBox = (await page.getByTestId('composer-input').boundingBox())!
        return 末尾.y + 末尾.height - composerBox.y
      })
      .toBeLessThanOrEqual(1)

    const covered: string[] = []
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab')
      const verdict = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null
        if (el === null || el === document.body || el.closest('[data-testid="session-view"]') === null) {
          return null
        }
        const rect = el.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) {
          return null
        }
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
          return null
        }
        const top = document.elementFromPoint(x, y)
        const ok = top !== null && (top === el || el.contains(top) || top.contains(el))
        return ok ? null : `${el.tagName}[${el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? ''}] の上に ${top?.tagName}[${top?.getAttribute('data-testid') ?? ''}]`
      })
      if (verdict !== null) {
        covered.push(verdict)
      }
    }
    expect(covered, '隠れているのに Tab で入れるもの').toEqual([])
  })

  test('390px：変更ファイルの中身を開いたまま虫めがねを押すと、中身が閉じて検索の枠が出て入力に入る', async ({ page }) => {
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    await page.getByTestId('changed-file-entry').first().click()
    await expect(page.getByTestId('changed-files-viewer')).toBeVisible()
    const toggle = page.getByTestId('history-search-toggle')
    await toggle.click()
    await expect(page.getByTestId('changed-files-viewer')).toHaveCount(0)
    await expect(page.getByTestId('history-search')).toBeVisible()
    await expect(page.getByTestId('history-search-input')).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  })
})

test.describe('検索の当たりの見せ方', () => {
  test('短い会話の最初の発言を探すと、当たりは検索の枠の下に出る', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await 始める(page)
    await page.getByTestId('history-search-toggle').click()
    await page.getByTestId('history-search-input').fill('まず')
    await expect(page.getByTestId('history-search-count')).toHaveText('1 / 1', 届くまで)
    await expect
      .poll(async () => {
        const at = await 現在の当たりの位置(page)
        return at !== null && at.top >= at.barBottom
      }, 届くまで)
      .toBe(true)
  })

  test('リンク先にしか無い語は、件数に数えたうえで、表示していない部分に当たったことと原文の抜粋を出す', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await 小さな履歴で始める(page, [
      { type: 'user', message: { role: 'user', content: 'リンクを見せて' }, origin: { kind: 'human' } },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '[ここを見て](https://example.com/ひみつの語) です' }] },
      },
    ])
    await page.getByTestId('history-search-toggle').click()
    await page.getByTestId('history-search-input').fill('ひみつの語')
    await expect(page.getByTestId('history-search-count')).toHaveText('1 / 1', 届くまで)
    const note = page.getByTestId('history-search-hidden-hit')
    await expect(note).toBeVisible(届くまで)
    await expect(page.getByTestId('history-search-hidden-hit-excerpt')).toContainText('example.com')
    await page.getByTestId('history-search-input').fill(探す語 + 'は無い')
    await expect(note).toHaveCount(0)
  })
})

test.describe('入力欄の補完', () => {
  test('空白入りのフォルダを文の途中で選び、続けてファイルを選んでも、後ろの文の引用符を巻き込まない', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page, PROJECT_DIR)
    await openSession(page, tile)
    const input = page.getByTestId('composer-input')
    await input.fill('見て @myd この後の注意："消さない" を守る')
    await input.press('Control+Home')
    for (let i = 0; i < 7; i += 1) {
      await input.press('ArrowRight')
    }
    await expect(page.locator(候補の行).first()).toHaveAttribute('data-value', 'my docs/')
    await page.keyboard.press('Tab')
    await expect(input).toHaveValue('見て @"my docs/" この後の注意："消さない" を守る')
    await page.keyboard.type('myf')
    await expect(page.locator(候補の行).first()).toHaveAttribute('data-value', 'my docs/myfind.ts')
    await page.keyboard.press('Tab')
    await expect(input).toHaveValue('見て @"my docs/myfind.ts" この後の注意："消さない" を守る')
  })

  test('低い画面で、候補を開いたまま入力欄が伸びても、候補が画面の上端からはみ出さない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 480 })
    await openDashboard(page)
    const tile = await spawnSession(page, PROJECT_DIR)
    await openSession(page, tile)
    const input = page.getByTestId('composer-input')
    await input.fill('@')
    const menu = page.getByTestId('at-menu')
    await expect(menu).toBeVisible()
    const before = (await menu.boundingBox())!
    await input.fill(`${'長い文の行です\n'.repeat(14)}@`)
    await expect(menu).toBeVisible()
    await expect
      .poll(async () => {
        const box = await menu.boundingBox()
        return box === null ? -1 : box.y
      })
      .toBeGreaterThanOrEqual(0)
    expect(before.y).toBeGreaterThanOrEqual(0)
  })
})

test.describe('動きを減らす設定', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('アプリ側で動きを止めているとき、押している間も縮まない。止めていなければ縮む', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    const entry = page.getByTestId('changed-files-picker').getByTestId('changed-file-entry').first()
    await expect(entry).toBeVisible(届くまで)
    const pressedScale = async () => {
      await entry.hover()
      await page.mouse.down()
      const value = await entry.evaluate((el) => getComputedStyle(el).scale)
      await page.mouse.move(0, 0)
      await page.mouse.up()
      return value
    }
    await page.request.put('/api/settings', { data: { motion_quiet: 'lively' } })
    await expect.poll(pressedScale).not.toBe('none')
    await page.request.put('/api/settings', { data: { motion_quiet: 'still' } })
    await page.reload()
    await expect(page.getByTestId('session-view')).toHaveAttribute('data-quiet', 'still', 届くまで)
    await page.getByTestId('changed-files-toggle').click()
    await expect(entry).toBeVisible(届くまで)
    await expect.poll(pressedScale).toBe('none')
  })
})
