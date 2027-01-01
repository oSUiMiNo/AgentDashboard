import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  absorb,
  archiveAll,
  dequeue,
  popAll,
  enqueue,
  fireHook,
  holdTouch,
  keyPayload,
  openDashboard,
  openSession,
  shotPath,
  showTerminal,
  showTranscript,
  spawnSession,
  takeSentFrames,
  watchSentFrames,
  writeTranscript,
  一時の置き場,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = shotPath('structured-ops-shots')
const 閲覧の撮影先 = shotPath('viewer-redo')
const ESC_HOLD_MS = 1500

test.afterEach(async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) < 640) await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

async function 撮る(page: Page, name: string, 置き場 = 撮影先) {
  mkdirSync(置き場, { recursive: true })
  await page.locator('.todo-panel, .viewer, .viewer-picker').evaluateAll(async (roots) => {
    const animations = roots.flatMap((root) => root.getAnimations({ subtree: true }))
    await Promise.allSettled(animations.filter((a) => a.effect?.getTiming().iterations === 1).map((a) => a.finished))
  })
  await page.screenshot({ path: join(置き場, `${name}.png`) })
}

const 閲覧を撮る = (page: Page, name: string) => 撮る(page, name, 閲覧の撮影先)

async function 知らせが消える(page: Page) {
  await expect(page.getByTestId('toast')).toHaveCount(0, 届くまで)
}

async function 横に溢れない(page: Page, target: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  expect(await target.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
}

function 長い見本を作る(): string {
  const 置き場 = 一時の置き場('agentdashboard-viewer-')
  const 見本 = join(置き場, 'session.jsonl')
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })
  const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000dd', version: '2.1.220', userType: 'external', entrypoint: 'sdk-cli', cwd: '/work/sample', gitBranch: 'HEAD' }
  let n = 0
  const 列 = (extra: object) => {
    const lines: object[] = []
    let 前: string | null = null
    return {
      足す(type: 'user' | 'assistant', message: object, more: object = {}) {
        n += 1
        const uuid = `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
        const timestamp = new Date(Date.UTC(2026, 11, 20, 1, 0, n)).toISOString()
        lines.push({ type, uuid, parentUuid: 前, ...共通, timestamp, message, ...extra, ...more })
        前 = uuid
      },
      書く(path: string) {
        writeFileSync(path, lines.map((one) => JSON.stringify(one)).join('\n') + '\n')
      },
    }
  }
  const 親 = 列({ isSidechain: false })
  const 返答 = (at: ReturnType<typeof 列>, 本文: string) => at.足す('assistant', { role: 'assistant', content: [{ type: 'text', text: 本文 }] })
  親.足す('user', { role: 'user', content: '画面の作りを調べてください' }, { origin: { kind: 'human' } })
  for (let i = 1; i <= 16; i += 1) {
    親.足す('user', { role: 'user', content: `親の質問 ${i}` }, { origin: { kind: 'human' } })
    返答(親, `親の返答 ${i}：調べた内容を順に書いていきます。\n\n2段落目の文です。`)
  }

  const 仕事 = [
    { key: 'a1111111111111111', name: '設定画面の部品を洗い出す', done: true },
    { key: 'b2222222222222222', name: '長い名前のサブエージェント：通知まわりの呼び出し元をすべて数えて、直す順番を決めるための一覧を作る', done: true },
    { key: 'c3333333333333333', name: 'テストの抜けを探す', done: false },
  ]
  for (const [index, job] of 仕事.entries()) {
    const id = `toolu_v${index}`
    const prompt = `${job.name}。\n対象は web/src の下の全部です。\n見つけた物は、ファイルの道と行の番号を添えて報告してください。\n推測と確かめたことを分けて書いてください。\n最後に、残った疑問を箇条書きにしてください。`
    親.足す('assistant', { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: job.name, prompt } }] })
    if (job.done) {
      親.足す(
        'user',
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: '終わりました' }] }] },
        { toolUseResult: { status: 'completed', prompt, agentId: job.key, agentType: 'general-purpose', content: [{ type: 'text', text: '終わりました' }] } },
      )
    }
    const 子 = 列({ isSidechain: true, agentId: job.key })
    子.足す('user', { role: 'user', content: prompt })
    for (let step = 1; step <= 10; step += 1) {
      返答(子, `${index + 1}体目の調べ ${step}：\`web/src/components/SessionView/SessionView.tsx\` を読みました。この区画は幅が変わると中身の並びが変わります。`)
      const call = `toolu_s${index}_${step}`
      子.足す('assistant', { role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Bash', input: { command: `rg session-view web/src | head -${step}`, description: '使っている所を探す' } }] })
      子.足す(
        'user',
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: 'web/src/index.css:12' }] },
        { toolUseResult: { stdout: 'web/src/index.css:12', stderr: '' } },
      )
    }
    const 報告 = Array.from({ length: 30 }, (_, at) => `報告の ${at + 1} 段落目です。呼び出している所と、直す順番の理由を書きます。`)
    返答(子, [...報告, `${index + 1}体目のまとめ：ここが最後の行です。`].join('\n\n'))
    子.書く(join(子の置き場, `agent-${job.key}.jsonl`))
    writeFileSync(
      join(子の置き場, `agent-${job.key}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', description: job.name, toolUseId: id, spawnDepth: 1 }),
    )
  }
  返答(親, '親の最後の返答です')
  親.書く(見本)
  return 見本
}

async function 長い履歴を作る(page: Page) {
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 長い見本を作る())
  await showTranscript(page)
  await expect(page.getByTestId('subagent-toggle').first()).toBeVisible(届くまで)
  await expect(page.getByTestId('transcript-tree').first().getByText('親の最後の返答です')).toBeVisible(届くまで)
  await 知らせが消える(page)
}

async function 開いた一覧から選ぶ(page: Page, at: Page | Locator, name: string) {
  await at.getByTestId('subagent-toggle').click()
  await page.getByTestId('subagent-picker').getByTestId('subagent-entry').filter({ hasText: name }).click()
}

async function startSession(page: Page) {
  await watchSentFrames(page)
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await showTranscript(page)
}

async function openFolds(page: Page | Locator) {
  const closed = page.locator('[data-kind="fold"][data-expanded="false"] button')
  await expect(page.locator('[data-kind="fold"], [data-kind="activity"]').first()).toBeVisible(届くまで)
  for (let guard = 0; guard < 30; guard++) {
    if (!(await closed.count())) return
    await closed.first().click()
  }
  throw new Error('畳みを開き切れなかった')
}

async function openActivities(page: Page | Locator) {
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
    await popAll(page)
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
    await popAll(page)
    await showTranscript(page)
    await expect(page.getByTestId('composer-input')).toHaveValue('書きかけ\nあとで直して')
  })

  test('今送る：端末へ Ctrl+X のあと Ctrl+S が行く', async ({ page }) => {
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

  test('作業の途中に読まれたら、灰色の行が青い吹き出しに変わって残る', async ({ page }) => {
    await startSession(page)
    await 待ちを作る(page)
    const 待ち = page.locator('[data-testid="transcript-row"][data-kind="queued_message"]')
    const 灰色 = await 待ち.getByTestId('user-bubble').evaluate((el) => getComputedStyle(el).backgroundColor)
    await showTerminal(page)
    await absorb(page, 'あとで直して')
    await showTranscript(page)
    const 発言 = page.locator('[data-testid="transcript-row"][data-kind="user_message"]').filter({ hasText: 'あとで直して' })
    await expect(発言).toHaveCount(1, 届くまで)
    await expect(発言).toBeVisible()
    await expect(待ち).toHaveCount(0)
    await expect
      .poll(() => 発言.getByTestId('user-bubble').evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe(灰色)
    await page.reload()
    await showTranscript(page)
    await expect(発言).toHaveCount(1, 届くまで)
  })

  test('貼り付けの前後に付く目印の行は、吹き出しに出ない', async ({ page }) => {
    await startSession(page)
    await showTerminal(page)
    await fireHook(page, 'SessionStart')
    await absorb(page, '見て\\n<pasted_content id="e5e9">\\n貼った文\\n</pasted_content id="e5e9">')
    await showTranscript(page)
    const 発言 = page.locator('[data-testid="transcript-row"][data-kind="user_message"]').filter({ hasText: '貼った文' })
    await expect(発言).toHaveCount(1, 届くまで)
    await expect(発言).not.toContainText('pasted_content')
  })

  test('390px：2つの操作が同じ幅で並び、画面からはみ出さない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await 待ちを作る(page)
    const cancel = (await page.getByTestId('queued-cancel').boundingBox())!
    const sendNow = (await page.getByTestId('queued-send-now').boundingBox())!
    expect(Math.abs(cancel.width - sendNow.width), '並列の2つは同じ幅').toBeLessThan(1)
    expect(cancel.width, '文字より大きく空けない幅').toBeLessThan(100)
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

test.describe('サブエージェントの一覧と中身（閲覧の作り直し §4）', () => {
  async function 履歴を作る(page: Page, fixture = 'v2.1.220/subagent/session.jsonl') {
    await showTerminal(page)
    await writeTranscript(page, fixture)
    await fireHook(page, 'SessionStart')
    await showTranscript(page)
    await expect(page.getByTestId('subagent-toggle')).toBeVisible(届くまで)
    await 知らせが消える(page)
  }

  test('入口を押すと一覧が出て、1つ選ぶと中身が構造化ビューのまま出る。戻る・閉じるも効く', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 履歴を作る(page)
    const 履歴 = page.getByTestId('transcript-tree').first()
    const 区画の幅 = (await 履歴.boundingBox())!

    await page.getByTestId('subagent-toggle').click()
    const 一覧 = page.getByTestId('subagent-picker')
    await expect(一覧.getByTestId('subagent-entry').first()).toBeVisible(届くまで)
    await expect(一覧.getByTestId('subagent-kind').first()).not.toHaveText('')
    await expect(一覧.getByTestId('subagent-elapsed').first()).toContainText('経過')
    await expect(一覧.getByTestId('subagent-tools').first()).toContainText('ツール')
    await expect(一覧.getByTestId('subagent-state').first()).toHaveText(/実行中|完了/)
    await expect(履歴, '一覧は履歴を隠さない').toBeVisible()
    expect((await 履歴.boundingBox())!.width, '一覧は履歴の幅を削らない').toBe(区画の幅.width)
    await expect(page.getByTestId('branch-overlay')).toHaveCount(0)

    await 一覧.getByTestId('subagent-entry').first().click()
    await expect(一覧).toHaveCount(0)
    const 中身 = page.getByTestId('subagent-viewer')
    const 中 = 中身.getByTestId('subagent-content')
    await expect(中.getByTestId('transcript-row').first()).toBeVisible(届くまで)
    await expect(中).not.toContainText('起動時に渡された指示')
    await expect(中身.getByTestId('subagent-prompt')).toContainText('渡した指示')
    await expect(page.getByTestId('subagent-input-note')).toBeVisible()
    const 中身の箱 = (await 中身.boundingBox())!
    expect(Math.abs(中身の箱.width - 区画の幅.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(中身の箱.x - 区画の幅.x)).toBeLessThanOrEqual(1)
    await 横に溢れない(page, 中身)

    await 中身.getByTestId('subagent-back').click()
    await expect(中身).toHaveCount(0)
    await expect(page.getByTestId('subagent-toggle')).toBeFocused()
    await expect(履歴).toBeVisible()

    await page.getByTestId('subagent-toggle').click()
    await expect(一覧).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(一覧).toHaveCount(0)
    await expect(page.getByTestId('subagent-toggle')).toBeFocused()
  })

  test('キーだけで、入口→一覧→選ぶ→次の1体→戻る。親の履歴は読んでいた位置のまま', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 長い履歴を作る(page)
    const 履歴 = page.getByTestId('transcript-tree').first()
    await 履歴.hover()
    await page.mouse.wheel(0, -500)
    await page.waitForTimeout(800)
    const 読んでいた位置 = await 履歴.evaluate((el) => el.scrollTop)
    expect(読んでいた位置).toBeGreaterThan(100)
    expect(await 履歴.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(200)

    await page.getByTestId('subagent-toggle').focus()
    await page.keyboard.press('Enter')
    const 行 = page.getByTestId('subagent-picker').getByTestId('subagent-entry')
    await expect(行).toHaveCount(3, 届くまで)
    await expect(行.nth(0), '実行中が先').toBeFocused()
    await expect(行.nth(0)).toContainText('テストの抜けを探す')
    await expect(行.nth(1)).toContainText('長い名前')
    await 閲覧を撮る(page, 'subagent-picker-1400')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await expect(行.nth(2)).toBeFocused()
    await page.keyboard.press('Home')
    await expect(行.nth(0)).toBeFocused()
    await page.keyboard.press('End')
    await expect(行.nth(2)).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')

    const 見出し = page.getByTestId('viewer-head')
    await expect(見出し).toContainText('長い名前')
    await expect(page.getByTestId('viewer-position')).toHaveText('2 / 3')
    const 面 = page.getByTestId('subagent-content').getByTestId('transcript-tree')
    await expect(面).toBeFocused()
    await expect(面.getByText('2体目のまとめ：ここが最後の行です。')).toBeInViewport(届くまで)
    await 閲覧を撮る(page, 'subagent-viewer-1400')
    await page.keyboard.press('Home')
    await expect.poll(() => 面.evaluate((el) => el.scrollTop)).toBeLessThan(5)
    await page.keyboard.press('PageDown')
    await expect.poll(() => 面.evaluate((el) => el.scrollTop)).toBeGreaterThan(50)

    await page.keyboard.press('Alt+ArrowDown')
    await expect(page.getByTestId('viewer-position')).toHaveText('3 / 3')
    await expect(見出し).toContainText('設定画面の部品を洗い出す')
    await expect(面).toBeFocused()
    await page.keyboard.press('Alt+ArrowUp')
    await expect(page.getByTestId('viewer-position')).toHaveText('2 / 3')

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('subagent-viewer')).toHaveCount(0)
    await expect(page.getByTestId('subagent-toggle')).toBeFocused()
    expect(await 履歴.evaluate((el) => el.scrollTop)).toBe(読んでいた位置)
  })

  test('渡した指示は3行で出て、押すと全部が出る。末尾は浮いた入力欄に隠れない', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 長い履歴を作る(page)
    await 開いた一覧から選ぶ(page, page, '設定画面')
    const 指示 = page.getByTestId('subagent-prompt')
    const 開閉 = 指示.getByRole('button')
    const 畳んだ高さ = (await 指示.boundingBox())!.height
    await 開閉.click()
    await expect(開閉).toHaveAttribute('aria-expanded', 'true')
    expect((await 指示.boundingBox())!.height).toBeGreaterThan(畳んだ高さ + 20)
    await 開閉.click()

    const 末尾 = page.getByTestId('subagent-content').getByText('1体目のまとめ：ここが最後の行です。')
    await expect(末尾).toBeInViewport(届くまで)
    await expect
      .poll(async () => {
        const 行 = (await 末尾.boundingBox())!
        const 注 = (await page.getByTestId('subagent-input-note').boundingBox())!
        return 行.y + 行.height - 注.y
      })
      .toBeLessThanOrEqual(1)
    await 閲覧を撮る(page, 'subagent-viewer-bottom-1400')
  })

  test('PJT 専用画面の横並びでも区画の幅いっぱいで、キーは隣の区画へ漏れない', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 900 })
    await openDashboard(page)
    for (let i = 0; i < 2; i += 1) {
      const tile = await spawnSession(page)
      await openSession(page, tile)
      await 長い履歴を作る(page)
      await page.goBack()
    }
    const group = page.getByTestId('project-group').first()
    const project = await group.getAttribute('data-project')
    const host = await group.getAttribute('data-host')
    await page.goto(`/p/${encodeURIComponent(host ?? 'local')}/${encodeURIComponent(project ?? '')}`)
    const 区画 = page.getByTestId('session-view')
    await expect(区画).toHaveCount(2, 届くまで)
    await 知らせが消える(page)
    const 区画の幅 = (await 区画.nth(1).getByTestId('transcript-tree').boundingBox())!
    for (let i = 0; i < 2; i += 1) {
      await 開いた一覧から選ぶ(page, 区画.nth(i), 'テストの抜け')
      await expect(区画.nth(i).getByTestId('subagent-content').getByTestId('transcript-row').first()).toBeVisible(届くまで)
    }
    const 左 = 区画.nth(0).getByTestId('subagent-viewer')
    const 右 = 区画.nth(1).getByTestId('subagent-viewer')
    expect(Math.abs((await 右.boundingBox())!.width - 区画の幅.width)).toBeLessThanOrEqual(1)
    await 横に溢れない(page, 右)
    await 閲覧を撮る(page, 'subagent-viewer-side-by-side')
    await page.keyboard.press('Alt+ArrowDown')
    await expect(右.getByTestId('viewer-position')).toHaveText('2 / 3')
    await expect(左.getByTestId('viewer-position')).toHaveText('1 / 3')
    await page.keyboard.press('Escape')
    await expect(右).toHaveCount(0)
    await expect(左).toBeVisible()
  })

  test('390px：一覧は画面に収まり、中身は区画の幅いっぱい。横に溢れない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await startSession(page)
    await 長い履歴を作る(page)
    const 区画の幅 = (await page.getByTestId('transcript-tree').first().boundingBox())!
    await page.getByTestId('subagent-toggle').click()
    const 一覧 = page.getByTestId('subagent-picker')
    await expect(一覧.getByTestId('subagent-entry')).toHaveCount(3, 届くまで)
    const 窓 = (await 一覧.boundingBox())!
    expect(窓.x).toBeGreaterThanOrEqual(0)
    expect(窓.x + 窓.width).toBeLessThanOrEqual(390)
    await 横に溢れない(page, 一覧)
    await 閲覧を撮る(page, 'subagent-picker-390')
    await 一覧.getByTestId('subagent-entry').filter({ hasText: '長い名前' }).click()
    const 中身 = page.getByTestId('subagent-viewer')
    await expect(中身.getByTestId('subagent-content').getByTestId('transcript-row').first()).toBeVisible(届くまで)
    expect(Math.abs((await 中身.boundingBox())!.width - 区画の幅.width)).toBeLessThanOrEqual(1)
    await 横に溢れない(page, 中身)
    for (const id of ['subagent-back', 'viewer-prev', 'viewer-next', 'viewer-list']) {
      const box = (await 中身.getByTestId(id).boundingBox())!
      expect(box.x + box.width, id).toBeLessThanOrEqual(390)
    }
    await 閲覧を撮る(page, 'subagent-viewer-390')
    await 中身.getByTestId('subagent-back').click()
    await expect(中身).toHaveCount(0)
  })

  test('親の履歴のサブエージェントの行にも「開く」があり、入れ子の中まで開いて見られる', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 履歴を作る(page, 'v2.1.220/nested-subagent/session.jsonl')
    await openActivities(page)
    const agentRow = page
      .locator('[data-testid="transcript-row"][data-kind="tool_call"]')
      .filter({ hasText: 'Agent' })
      .first()
    await expect(agentRow).toBeVisible(届くまで)
    if ((await agentRow.getAttribute('data-expanded')) === 'false') await agentRow.getByRole('button').first().click()
    await expect(page.getByTestId('subagent-open').first()).toBeVisible(届くまで)
    await page.getByTestId('subagent-open').first().click()
    const 中身 = page.getByTestId('subagent-viewer')
    const 中 = 中身.getByTestId('subagent-content')
    await expect(中.getByTestId('transcript-row').first()).toBeVisible(届くまで)
    await expect(中身.getByTestId('viewer-head')).toContainText('別のサブエージェントを起動して')

    await openActivities(中)
    const 子の行 = 中.locator('[data-testid="transcript-row"][data-kind="tool_call"]').filter({ hasText: 'Agent' }).first()
    if ((await 子の行.getAttribute('data-expanded')) === 'false') await 子の行.getByRole('button').first().click()
    await 中.getByTestId('subagent-open').first().click()
    await expect(中身.getByTestId('viewer-head')).toContainText('notes.md ファイルの内容を読んで報告')
    await expect(中身.getByTestId('subagent-content').getByTestId('transcript-row').first()).toBeVisible(届くまで)
    await expect(中身.getByTestId('subagent-back')).toHaveAccessibleName(/「.*別のサブエージェントを起動して.*」へ戻る/)
    await 閲覧を撮る(page, 'subagent-viewer-nested-1400')
    await 中身.getByTestId('subagent-back').click()
    await expect(中身.getByTestId('viewer-head')).toContainText('別のサブエージェントを起動して')
    await expect(中身.getByTestId('subagent-back')).toHaveAccessibleName('メインの会話へ戻る')
  })

  test('中身の中を Ctrl+F と虫めがねで探せる。Esc は1回目で検索を閉じ、2回目で戻る', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 長い履歴を作る(page)
    await 開いた一覧から選ぶ(page, page, '長い名前')
    const 中身 = page.getByTestId('subagent-viewer')
    const 面 = 中身.getByTestId('subagent-content').getByTestId('transcript-tree')
    await expect(面).toBeFocused()
    await page.keyboard.press('Control+f')
    const 欄 = 中身.getByTestId('history-search-input')
    await expect(欄).toBeFocused()
    await 欄.fill('報告の 3 段落目')
    await expect(中身.getByTestId('history-search-count')).toHaveText('1 / 1', 届くまで)
    await expect(面.getByText('報告の 3 段落目です。')).toBeInViewport(届くまで)
    const 検索の枠 = (await 中身.getByTestId('history-search').boundingBox())!
    expect(検索の枠.y).toBeGreaterThanOrEqual((await 面.boundingBox())!.y - 1)
    await 閲覧を撮る(page, 'subagent-search-1400')
    await page.keyboard.press('Escape')
    await expect(中身.getByTestId('history-search')).toHaveCount(0)
    await expect(面).toBeFocused()

    await page.getByTestId('history-search-toggle').click()
    await expect(中身.getByTestId('history-search-input')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(中身.getByTestId('history-search')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(中身).toHaveCount(0)
  })

  test('書く欄に焦点がある間も Alt+↓ で次の1体へ移り、書きかけと焦点は動かない', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 })
    await startSession(page)
    await 長い履歴を作る(page)
    await 開いた一覧から選ぶ(page, page, '長い名前')
    await expect(page.getByTestId('viewer-position')).toHaveText('2 / 3')
    const 欄 = page.getByTestId('composer-input')
    await 欄.fill('書きかけ')
    await page.keyboard.press('Alt+ArrowDown')
    await expect(page.getByTestId('viewer-position')).toHaveText('3 / 3')
    await expect(欄).toBeFocused()
    await expect(欄).toHaveValue('書きかけ')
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
    const 置き場 = 一時の置き場('agentdashboard-todo-')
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
      const height = await page.getByTestId(id).evaluate((el) => {
        const { left, width, top, bottom } = el.getBoundingClientRect()
        const x = left + width / 2
        const 当たる = (y: number) => el.contains(document.elementFromPoint(x, y))
        let from = (top + bottom) / 2
        let to = from
        while (当たる(from - 0.5)) from -= 0.5
        while (当たる(to + 0.5)) to += 0.5
        return to - from
      })
      expect(height, `${id} の押せる高さ`).toBeGreaterThanOrEqual(44)
    }
  })
})
