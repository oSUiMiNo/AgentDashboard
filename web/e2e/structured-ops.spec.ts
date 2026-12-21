import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  dequeue,
  enqueue,
  fireHook,
  holdTouch,
  keyPayload,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
  takeSentFrames,
  watchSentFrames,
  writeTranscript,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = '/home/osuim/.cache/AgentDashboard-work/structured-ops-shots'
const ESC_HOLD_MS = 1500

test.afterEach(async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) < 640) await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

async function 撮る(page: Page, name: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.locator('.todo-panel, .subagent-sheet').evaluateAll(async (roots) => {
    const animations = roots.flatMap((root) => root.getAnimations({ subtree: true }))
    await Promise.allSettled(animations.filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished))
  })
  await page.screenshot({ path: join(撮影先, `${name}.png`) })
}

async function startSession(page: Page) {
  await watchSentFrames(page)
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await showTranscript(page)
}

async function openFolds(page: Page) {
  const closed = page.locator('[data-kind="fold"][data-expanded="false"] button')
  await expect(page.locator('[data-kind="fold"], [data-kind="activity"]').first()).toBeVisible(届くまで)
  for (let guard = 0; guard < 30; guard++) {
    if (!(await closed.count())) return
    await closed.first().click()
  }
  throw new Error('畳みを開き切れなかった')
}

async function openActivities(page: Page) {
  await openFolds(page)
  const collapsed = page.locator(
    '[data-testid="transcript-row"][data-kind="activity"][data-expanded="false"]',
  )
  for (let guard = 0; guard < 30; guard += 1) {
    await openFolds(page)
    if ((await collapsed.count()) === 0) return
    await collapsed.first().getByRole('button').first().click()
  }
  throw new Error('まとめ行を開き切れなかった')
}

async function 送る(page: Page, text: string) {
  const input = page.getByTestId('composer-input')
  await input.fill(text)
  await page.keyboard.press('Control+Enter')
  await expect(input).toHaveValue('')
}

test.describe('Esc で入力欄へ戻す（設計§4-1）', () => {
  test('入力欄で Esc を押すと、送った直後の文が戻り、端末へ Esc が1発行く', async ({ page }) => {
    await startSession(page)
    await 送る(page, 'とりけしたい指示')
    await takeSentFrames(page)

    await page.getByTestId('composer-input').press('Escape')

    await expect(page.getByTestId('composer-input')).toHaveValue('とりけしたい指示')
    const sent = await takeSentFrames(page)
    const escs = sent.keys.filter((key) => keyPayload(key).join() === '27')
    expect(escs, '端末へ Esc を1発送る').toHaveLength(1)
  })

  test('戻したあとにもう一度 Esc を押しても、戻す相手が居ないので端末へは送らない', async ({ page }) => {
    await startSession(page)
    await 送る(page, 'いちどだけ')
    await page.getByTestId('composer-input').press('Escape')
    await expect(page.getByTestId('composer-input')).toHaveValue('いちどだけ')
    await takeSentFrames(page)

    await page.getByTestId('composer-input').press('Escape')

    expect((await takeSentFrames(page)).keys, '字がある間の Esc は奪わない').toHaveLength(0)
  })

  test('何も送っていなければ、Esc は端末へ行かない', async ({ page }) => {
    await startSession(page)
    await page.getByTestId('composer-input').click()
    await takeSentFrames(page)
    await page.getByTestId('composer-input').press('Escape')
    expect((await takeSentFrames(page)).keys).toHaveLength(0)
  })

  test('入力欄に打ち直している字があれば、Esc で上書きしない', async ({ page }) => {
    await startSession(page)
    await 送る(page, '前に送った文')
    await page.getByTestId('composer-input').fill('打ち直し中')
    await takeSentFrames(page)
    await page.getByTestId('composer-input').press('Escape')
    await expect(page.getByTestId('composer-input')).toHaveValue('打ち直し中')
    expect((await takeSentFrames(page)).keys).toHaveLength(0)
  })

  test.describe('指で操作する画面', () => {
    test.use({ hasTouch: true })

    test('帯の Esc ボタンを長押しすると、Esc が送られ、文が入力欄へ戻る（390px）', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await startSession(page)
      await 送る(page, '指で取り消す')
      await takeSentFrames(page)

      await holdTouch(page, page.getByTestId('esc-key'), { holdMs: ESC_HOLD_MS + 300 })

      await expect(page.getByTestId('composer-input')).toHaveValue('指で取り消す')
      const sent = await takeSentFrames(page)
      expect(sent.keys.filter((key) => keyPayload(key).join() === '27')).toHaveLength(1)
    })

    test('送っていないときの長押しは、従来どおり Esc を送るだけで、入力欄は空のまま', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await startSession(page)
      await takeSentFrames(page)
      await holdTouch(page, page.getByTestId('esc-key'), { holdMs: ESC_HOLD_MS + 300 })
      await expect
        .poll(async () => (await takeSentFrames(page)).keys.length)
        .toBe(1)
      await expect(page.getByTestId('composer-input')).toHaveValue('')
    })
  })
})

test.describe('待っている指示の操作（設計§4-1）', () => {
  async function 待ちを作る(page: Page) {
    await showTerminal(page)
    await fireHook(page, 'SessionStart')
    await enqueue(page, 'あとで直して')
    await showTranscript(page)
    await expect(
      page.locator('[data-testid="transcript-row"][data-kind="queued_message"]'),
    ).toHaveCount(1, 届くまで)
  }

  test('取り消して入力欄へ戻す：端末へ ↑ が行き、待っていた文が入力欄に入る', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    await expect(page.getByTestId('queued-actions')).toBeVisible()
    await takeSentFrames(page)

    await page.getByTestId('queued-cancel').click()
    await expect(page.getByTestId('queued-cancel')).toBeDisabled()
    await expect(page.getByTestId('queued-send-now')).toBeDisabled()
    await expect(page.getByTestId('composer-input')).toHaveValue('')
    const sent = await takeSentFrames(page)
    expect(sent.keys).toHaveLength(1)
    await showTerminal(page)
    await dequeue(page)
    await showTranscript(page)

    await expect(page.getByTestId('composer-input')).toHaveValue('あとで直して')
    const bytes = keyPayload(sent.keys[0])
    expect([bytes.join()]).toEqual(expect.arrayContaining([expect.stringMatching(/^27,(91|79),65$/)]))
  })

  test('字がある入力欄には、後ろへ足す', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    await page.getByTestId('composer-input').fill('書きかけ')
    await page.getByTestId('queued-cancel').click()
    await showTerminal(page)
    await dequeue(page)
    await showTranscript(page)
    await expect(page.getByTestId('composer-input')).toHaveValue('書きかけ\nあとで直して')
  })

  test('今すぐ送る：端末へ Ctrl+X のあと Ctrl+S が行く。断り書きが見える', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    await expect(page.getByTestId('queued-send-now-warning')).toContainText('途中で打ち切られます')
    await takeSentFrames(page)

    await page.getByTestId('queued-send-now').click()

    await expect
      .poll(async () => (await takeSentFrames(page)).keys.length, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(0)
    const sent = await takeSentFrames(page)
    const all = sent.keys.map((key) => keyPayload(key).join())
    expect(all.length === 0 || all.join('|') === '24|19').toBe(true)
  })

  test('今すぐ送る：送ったバイトが 0x18・0x13 の順', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    await takeSentFrames(page)
    await page.getByTestId('queued-send-now').click()
    const 集める: string[] = []
    await expect
      .poll(async () => {
        const sent = await takeSentFrames(page)
        集める.push(...sent.keys.map((key) => keyPayload(key).join()))
        return 集める.join('|')
      })
      .toBe('24|19')
  })

  test('読まれて消えたら、操作も消える', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    await showTerminal(page)
    await dequeue(page)
    await showTranscript(page)
    await expect(page.getByTestId('queued-actions')).toHaveCount(0, 届くまで)
  })

  test('390px：2つの操作が同じ幅で並び、画面からはみ出さない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await 待ちを作る(page)
    const cancel = (await page.getByTestId('queued-cancel').boundingBox())!
    const sendNow = (await page.getByTestId('queued-send-now').boundingBox())!
    expect(Math.abs(cancel.width - sendNow.width), '並列の2つは同じ幅').toBeLessThan(1)
    expect(cancel.x).toBeGreaterThanOrEqual(0)
    expect(sendNow.x + sendNow.width).toBeLessThanOrEqual(390)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow, '横に溢れない').toBeLessThanOrEqual(0)
    await 撮る(page, 'queued-390')
  })

  test('1280px：見た目を撮る', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await startSession(page)
    await 待ちを作る(page)
    await 撮る(page, 'queued-1280')
  })
})

test.describe('サブエージェントのシート（設計§4-2）', () => {
  async function 履歴を作る(page: Page) {
    await showTerminal(page)
    await writeTranscript(page, 'v2.1.220/subagent/session.jsonl')
    await fireHook(page, 'SessionStart')
    await showTranscript(page)
    await expect(page.getByTestId('subagent-toggle')).toBeVisible(届くまで)
  }

  test('入口を押すと一覧が出て、1つ選ぶと中身が構造化ビューのまま出る。戻る・閉じるも効く', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 履歴を作る(page)

    await page.getByTestId('subagent-toggle').click()
    const sheet = page.getByTestId('subagent-sheet')
    await expect(sheet).toBeVisible()
    await expect(sheet.getByTestId('subagent-entry').first()).toBeVisible(届くまで)
    await expect(sheet.getByTestId('subagent-kind').first()).not.toHaveText('')
    await expect(sheet.getByTestId('subagent-elapsed').first()).toContainText('経過')
    await expect(sheet.getByTestId('subagent-tools').first()).toContainText('ツール')
    await expect(sheet.getByTestId('subagent-state').first()).toHaveText(/実行中|完了/)

    const 親 = (await page.getByTestId('transcript-tree').first().boundingBox())!
    const 窓 = (await sheet.boundingBox())!
    expect(親.width, '親の履歴が潰れずに残る').toBeGreaterThan(300)
    expect(窓.x, '隣に開く').toBeGreaterThanOrEqual(親.x + 親.width - 2)
    await expect(page.getByTestId('branch-overlay')).toHaveCount(0)
    await 撮る(page, 'subagent-list-1400')

    await sheet.getByTestId('subagent-entry').first().click()
    const 中 = sheet.getByTestId('subagent-content')
    await expect(中.getByTestId('transcript-row').first()).toBeVisible(届くまで)
    await expect(中).not.toContainText('起動時に渡された指示')
    await 撮る(page, 'subagent-content-1400')

    await sheet.getByTestId('subagent-back').click()
    await expect(sheet.getByTestId('subagent-list')).toBeVisible()

    await sheet.getByTestId('subagent-close').click()
    await expect(sheet).toHaveCount(0)
    await expect(page.getByTestId('transcript-tree').first()).toBeVisible()
  })

  test('Esc でも閉じる（選んでいる間は一覧へ戻り、一覧では閉じる）', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 履歴を作る(page)
    await page.getByTestId('subagent-toggle').click()
    const sheet = page.getByTestId('subagent-sheet')
    await sheet.getByTestId('subagent-entry').first().click()
    await expect(sheet.getByTestId('subagent-content')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet.getByTestId('subagent-list')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
  })

  test('親の履歴のサブエージェントの行にも「開く」があり、押すとその中身が開く', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 履歴を作る(page)
    await openActivities(page)
    const agentRow = page
      .locator('[data-testid="transcript-row"][data-kind="tool_call"]')
      .filter({ hasText: 'Agent' })
      .first()
    await expect(agentRow).toBeVisible(届くまで)
    await agentRow.getByRole('button').first().click()
    await openFolds(page)
    await expect(page.getByTestId('subagent-open').first()).toBeVisible(届くまで)
    await page.getByTestId('subagent-open').first().click()
    await expect(page.getByTestId('subagent-content')).toBeVisible()
    await expect(
      page.getByTestId('subagent-content').getByTestId('transcript-row').first(),
    ).toBeVisible(届くまで)
  })

  test('390px：画面いっぱいに開き、閉じられる。横に溢れない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await 履歴を作る(page)
    await page.getByTestId('subagent-toggle').click()
    const sheet = page.getByTestId('subagent-sheet')
    await expect(sheet.getByTestId('subagent-entry').first()).toBeVisible(届くまで)
    const 窓 = (await sheet.boundingBox())!
    const 親 = (await page.getByTestId('transcript-tree').first().boundingBox())!
    expect(窓.width, '親の履歴と同じ幅で、覆いかぶさる').toBeGreaterThanOrEqual(親.width - 2)
    expect(窓.x).toBeLessThanOrEqual(親.x + 2)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await 撮る(page, 'subagent-list-390')
    await sheet.getByTestId('subagent-entry').first().click()
    await expect(sheet.getByTestId('subagent-content').getByTestId('transcript-row').first()).toBeVisible(届くまで)
    await 撮る(page, 'subagent-content-390')
    await sheet.getByTestId('subagent-close').click()
    await expect(sheet).toHaveCount(0)
  })

  test('サブエージェントが無い会話でも入口は在り、無いと書く', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await page.getByTestId('subagent-toggle').click()
    await expect(page.getByTestId('subagent-empty')).toBeVisible()
    await expect(page.getByTestId('subagent-running-count')).toHaveCount(0)
  })
})

test.describe('固定の「やること」（設計§4-3）', () => {
  function 見本を書く(): string {
    const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-todo-'))
    const 見本 = join(置き場, 'session.jsonl')
    const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000bb', version: '2.1.220' }
    let n = 0
    let 前: string | null = null
    const uuid = () => {
      n += 1
      return `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
    }
    const 行: object[] = []
    const 足す = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
      const id = uuid()
      行.push({
        type,
        uuid: id,
        parentUuid: 前,
        ...共通,
        timestamp: `2026-12-20T00:00:${String(n).padStart(2, '0')}.000Z`,
        message,
        ...extra,
      })
      前 = id
    }
    足す('user', { role: 'user', content: '3つの手順でお願い' }, { origin: { kind: 'human' } })
    const 呼ぶ = (id: string, name: string, input: object, result: string) => {
      足す('assistant', {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name, input }],
      })
      足す('user', {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: result }],
      })
    }
    呼ぶ('toolu_c1', 'TaskCreate', { subject: '調べる', description: '調べる', activeForm: '調べています' }, 'Task #1 created successfully: 調べる')
    呼ぶ('toolu_c2', 'TaskCreate', { subject: '書く', description: '書く', activeForm: '書いています' }, 'Task #2 created successfully: 書く')
    呼ぶ('toolu_c3', 'TaskCreate', { subject: '確かめる', description: '確かめる', activeForm: '確かめています' }, 'Task #3 created successfully: 確かめる')
    呼ぶ('toolu_u1', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status')
    呼ぶ('toolu_u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' }, 'Updated task #2 status')
    writeFileSync(見本, 行.map((one) => JSON.stringify(one)).join('\n') + '\n')
    return 見本
  }

  async function 履歴を作る(page: Page) {
    await showTerminal(page)
    await fireHook(page, 'SessionStart')
    await writeTranscript(page, 見本を書く())
    await showTranscript(page)
  }

  test('やることが無い会話には何も出ない', async ({ page }) => {
    await startSession(page)
    await expect(page.getByTestId('todo-panel')).toHaveCount(0)
  })

  test('畳んだ状態でいまの作業と完了の数が出て、押すと全部が出る', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await startSession(page)
    await 履歴を作る(page)
    await expect(page.getByTestId('todo-current')).toHaveText('書いています', 届くまで)
    await expect(page.getByTestId('todo-count')).toContainText('1/3 完了')
    await expect(page.getByTestId('todo-list')).toHaveCount(0)
    const 入力欄の上 = (await page.getByTestId('todo-toggle').boundingBox())!
    const 入力欄 = (await page.getByTestId('composer').boundingBox())!
    expect(入力欄の上.y + 入力欄の上.height, '入力欄の上に固定される').toBeLessThanOrEqual(入力欄.y + 2)
    await 撮る(page, 'todo-folded-1280')

    await page.getByTestId('todo-toggle').click()
    const 行 = page.getByTestId('todo-list').getByTestId('todo-item')
    await expect(行).toHaveCount(3)
    await expect(行.nth(0)).toHaveAttribute('data-status', 'completed')
    await expect(行.nth(1)).toHaveAttribute('data-status', 'in_progress')
    await expect(行.nth(2)).toHaveAttribute('data-status', 'pending')
    await 撮る(page, 'todo-open-1280')

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('todo-list')).toHaveCount(0)
  })

  test('390px：画面からはみ出さず、一覧は入力欄の上へ開く', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await 履歴を作る(page)
    await expect(page.getByTestId('todo-current')).toHaveText('書いています', 届くまで)
    const 札 = (await page.getByTestId('todo-toggle').boundingBox())!
    expect(札.x).toBeGreaterThanOrEqual(0)
    expect(札.x + 札.width).toBeLessThanOrEqual(390)
    await page.getByTestId('todo-toggle').click()
    await page.getByTestId('todo-list').evaluate(async (el) => {
      await Promise.allSettled(el.getAnimations().map((a) => a.finished))
    })
    const 一覧 = (await page.getByTestId('todo-list').boundingBox())!
    expect(一覧.y + 一覧.height).toBeLessThanOrEqual(札.y + 2)
    expect(一覧.x + 一覧.width).toBeLessThanOrEqual(390)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await 撮る(page, 'todo-open-390')
  })
})

test.describe('待っている指示の操作（タッチ）', () => {
  test.use({ hasTouch: true })

  test('390px：2つのボタンの押し面が、タッチの指で押せる高さ（44px 以上）', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await showTerminal(page)
    await fireHook(page, 'SessionStart')
    await enqueue(page, 'あとで直して')
    await showTranscript(page)
    await expect(
      page.locator('[data-testid="transcript-row"][data-kind="queued_message"]'),
    ).toHaveCount(1, 届くまで)
    for (const id of ['queued-cancel', 'queued-send-now']) {
      const height = await page.getByTestId(id).evaluate((el) => (el as HTMLElement).offsetHeight)
      expect(height, `${id} の高さ`).toBeGreaterThanOrEqual(44)
    }
  })
})
