import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
  writeTranscript,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = '/home/osuim/.cache/AgentDashboard-work/history-view-shots'
const 探す語 = 'ほたる'
const 当たりの数 = 5

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

async function 撮る(page: Page, name: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.screenshot({ path: join(撮影先, `${name}.png`) })
}

function 見本を作る(): string {
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-history-'))
  const 見本 = join(置き場, 'session.jsonl')
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })
  const sessionId = '00000000-0000-4000-8000-0000000000cc'
  const agentId = 'a1b2c3d4e5f6a7b8c'
  const 共通 = { sessionId, version: '2.1.220', userType: 'external', entrypoint: 'sdk-cli', cwd: '/work/sample', gitBranch: 'HEAD' }
  let n = 0
  const uuid = () => {
    n += 1
    return `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`
  }
  const 時刻 = () => `2026-12-20T01:00:${String(n).padStart(2, '0')}.000Z`

  const 親: object[] = []
  let 親の前: string | null = null
  const 親へ = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
    const id = uuid()
    親.push({ type, uuid: id, parentUuid: 親の前, isSidechain: false, ...共通, timestamp: 時刻(), message, ...extra })
    親の前 = id
  }
  const 親の呼び出し = (id: string, name: string, input: object, result: unknown, toolUseResult?: object, isError = false) => {
    親へ('assistant', { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] })
    親へ(
      'user',
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, ...(isError ? { is_error: true } : {}) }] },
      toolUseResult ? { toolUseResult } : {},
    )
  }
  const 編集 = (path: string, 消す: string, 足す: string) => ({
    filePath: path,
    oldString: 消す,
    newString: 足す,
    originalFile: `${消す}\n他の行\n`,
    structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [`-${消す}`, `+${足す}`, ' 他の行'] }],
    userModified: false,
    replaceAll: false,
  })

  親へ('user', { role: 'user', content: `まず ${探す語} という語を探してください` }, { origin: { kind: 'human' } })
  親へ('assistant', { role: 'assistant', content: [{ type: 'text', text: '調べます' }] })
  親の呼び出し('toolu_h1', 'Bash', { command: 'grep -rn needle .' }, `./a.ts:3: ${探す語} の出力`, { stdout: `./a.ts:3: ${探す語} の出力`, stderr: '' })
  親の呼び出し('toolu_h2', 'Edit', { file_path: '/work/sample/src/a.ts', old_string: 'one', new_string: 'two' }, 'updated', 編集('/work/sample/src/a.ts', 'let one = 1', 'let two = 2'))
  親の呼び出し('toolu_h3', 'Edit', { file_path: '/work/sample/src/a.ts', old_string: 'two', new_string: 'three' }, 'updated', 編集('/work/sample/src/a.ts', 'let two = 2', 'let three = 3'))
  親の呼び出し('toolu_h4', 'Edit', { file_path: '/work/sample/src/b.ts', old_string: 'x', new_string: 'y' }, 'File has not been read yet', undefined, true)
  親の呼び出し(
    'toolu_h5',
    'Agent',
    { description: '子に任せる', prompt: '別のファイルを直して', run_in_background: false },
    [
      { type: 'text', text: `子が ${探す語} を見つけて直しました` },
      { type: 'text', text: `agentId: ${agentId} (use SendMessage with to: '${agentId}', summary: '<5-10 word recap>' to continue this agent)` },
    ],
    {
      status: 'completed',
      prompt: '別のファイルを直して',
      agentId,
      agentType: 'general-purpose',
      content: [{ type: 'text', text: `子が ${探す語} を見つけて直しました` }],
    },
  )
  親へ('assistant', { role: 'assistant', content: [{ type: 'text', text: `${探す語} がすべて見つかりました` }] })
  writeFileSync(見本, 親.map((one) => JSON.stringify(one)).join('\n') + '\n')

  const 子: object[] = []
  let 子の前: string | null = null
  const 子へ = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
    const id = uuid()
    子.push({ type, uuid: id, parentUuid: 子の前, isSidechain: true, agentId, ...共通, timestamp: 時刻(), message, ...extra })
    子の前 = id
  }
  子へ('user', { role: 'user', content: '別のファイルを直して' })
  子へ('assistant', {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Edit', input: { file_path: '/work/sample/src/sub.ts', old_string: 'a', new_string: 'b' } }],
  })
  子へ(
    'user',
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'updated' }] },
    { toolUseResult: 編集('/work/sample/src/sub.ts', 'const a = 1', 'const b = 2') },
  )
  子へ('assistant', { role: 'assistant', content: [{ type: 'text', text: `子の中で ${探す語} を見つけて直しました` }] })
  writeFileSync(join(子の置き場, `agent-${agentId}.jsonl`), 子.map((one) => JSON.stringify(one)).join('\n') + '\n')
  writeFileSync(
    join(子の置き場, `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: '子に任せる', toolUseId: 'toolu_h5', spawnDepth: 1 }),
  )
  return 見本
}

async function 履歴を作る(page: Page) {
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 見本を作る())
  await showTranscript(page)
  await expect(page.getByTestId('changed-files-toggle').first()).toBeVisible(届くまで)
  await expect(page.getByTestId('transcript-tree').first().getByText(`${探す語} がすべて見つかりました`)).toBeVisible(届くまで)
}

async function はみ出していない(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
}

async function 始める(page: Page) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await 履歴を作る(page)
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
    await page.getByTestId('history-search-input').fill(探す語)
    await expect(page.getByTestId('history-search-count')).toHaveText(`${当たりの数} / ${当たりの数}`, 届くまで)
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
    await 区画.getByTestId('history-search-input').fill(探す語)
    await expect(区画.getByTestId('history-search-count')).toHaveText(`${当たりの数} / ${当たりの数}`, 届くまで)
    await 撮る(page, 'search-pjt-side-by-side')
  })
})

test.describe('シートの動きとタッチ操作', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('2つのシートで開く動き・詳細の動き・戻ると閉じるの大きさが揃う', async ({ page }) => {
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
        await page.getByTestId(`${kind}-toggle`).click()
        const sheet = page.getByTestId(`${kind}-sheet`)
        const close = sheet.getByTestId(`${kind}-close`)
        await expect(close).toBeVisible()
        expect.soft(await motion(sheet)).toEqual(still ? ['none', '0s'] : ['session-sheet-reveal', '0.2s'])
        const item = sheet.getByTestId(entry).first()
        await expect(item).toBeVisible(届くまで)
        const row = (await item.boundingBox())!
        expect.soft(Math.min(row.width, row.height)).toBeGreaterThanOrEqual(44)
        await item.tap()
        const back = sheet.getByTestId(`${kind}-back`)
        await expect(back).toBeVisible()
        expect.soft(await motion(sheet.getByTestId(detail))).toEqual(still ? ['none', '0s'] : ['operation-advance', '0.16s'])
        for (const control of [back, close]) {
          const box = (await control.boundingBox())!
          expect.soft(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
          expect.soft(box.x + box.width).toBeLessThanOrEqual(390)
        }
        await back.tap()
        await expect(sheet.getByTestId(entry).first()).toBeVisible()
        await close.tap()
        await expect(sheet).toHaveCount(0)
      }
    }
  })
})

test.describe('変更したファイルの一覧（設計§4-7）', () => {
  test('ファイルごとの回数・追加と削除の合計が出て、1つ選ぶと差分が時刻順に出る。失敗は含めない', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    const シート = page.getByTestId('changed-files-sheet')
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

    await a.click()
    const 変更 = シート.getByTestId('file-change')
    await expect(変更).toHaveCount(2)
    await expect(変更.nth(0)).toContainText('let two = 2')
    await expect(変更.nth(1)).toContainText('let three = 3')
    await 撮る(page, 'changed-files-detail-1280')

    await page.keyboard.press('Escape')
    await expect(シート.getByTestId('changed-files-list')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(シート).toHaveCount(0)
  })

  test('「履歴で見る」で、その変更の行へ跳ぶ。サブエージェントのシートとは同時に開かない', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    const シート = page.getByTestId('changed-files-sheet')
    await シート.locator('[data-testid="changed-file-entry"][data-path$="/sub.ts"]').click()
    await シート.getByTestId('file-change-show').click()
    const 木 = page.getByTestId('transcript-tree').first()
    await expect(木.getByText('sub.ts').first()).toBeVisible(届くまで)
    await 撮る(page, 'changed-files-show-in-history-1280')

    await page.getByTestId('subagent-toggle').click()
    await expect(page.getByTestId('subagent-sheet')).toBeVisible()
    await expect(page.getByTestId('changed-files-sheet')).toHaveCount(0)
    await page.getByTestId('changed-files-toggle').click()
    await expect(page.getByTestId('changed-files-sheet')).toBeVisible()
    await expect(page.getByTestId('subagent-sheet')).toHaveCount(0)
  })

  test('390px：画面いっぱいに開き、閉じられる。横に溢れない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await 始める(page)
    await page.getByTestId('changed-files-toggle').click()
    const シート = page.getByTestId('changed-files-sheet')
    await expect(シート.getByTestId('changed-file-entry').first()).toBeVisible(届くまで)
    const 窓 = (await シート.boundingBox())!
    const 親 = (await page.getByTestId('transcript-tree').first().boundingBox())!
    expect(窓.width).toBeGreaterThanOrEqual(親.width - 2)
    await はみ出していない(page)
    await 撮る(page, 'changed-files-list-390')
    await シート.getByTestId('changed-file-entry').first().click()
    await expect(シート.getByTestId('file-change').first()).toBeVisible()
    await はみ出していない(page)
    await 撮る(page, 'changed-files-detail-390')
    await シート.getByTestId('changed-files-close').click()
    await expect(シート).toHaveCount(0)
  })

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
    await 区画.getByTestId('changed-files-toggle').click()
    await expect(区画.getByTestId('changed-file-entry')).toHaveCount(2, 届くまで)
    await 撮る(page, 'changed-files-pjt-side-by-side')
  })
})
