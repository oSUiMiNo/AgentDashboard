import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  fireHook,
  keyPayload,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
  takeSentFrames,
  watchSentFrames,
} from './helpers'

/**
 * 答えを待つ質問・許可・計画の確認の台を、実物のブラウザで通す。
 *
 * サーバの `prompt` 便は**画面の中から偽の便として注入**する（サーバ側の作り込みに依らず、
 * 画面だけで「便が届く → 台が出る → 押す → `answer_prompt` が出る」を通すため）。
 * 送る側の `answer_prompt` はサーバへ流さず、ここで受けて中身を見る。
 */

interface Captured {
  sent: string[]
}

async function installSocketTap(page: Page) {
  await page.addInitScript(() => {
    const box: { sent: string[]; sockets: WebSocket[]; prompts: Map<string, unknown> } = {
      sent: [],
      sockets: [],
      prompts: new Map(),
    }
    ;(window as unknown as { __tap: typeof box }).__tap = box
    const NativeWebSocket = window.WebSocket
    const onmessage = Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, 'onmessage')!
    const keepInjected = (raw: string): string => {
      let message: { t?: string; card_id?: string; prompt?: unknown; session?: { card_id?: string; pending_prompt?: unknown } }
      try {
        message = JSON.parse(raw)
      } catch {
        return raw
      }
      if (message.t === 'session_upsert' && message.session?.card_id && box.prompts.has(message.session.card_id)) {
        message.session.pending_prompt = box.prompts.get(message.session.card_id)
        return JSON.stringify(message)
      }
      if (message.t === 'prompt' && message.card_id && box.prompts.has(message.card_id)) {
        message.prompt = box.prompts.get(message.card_id)
        return JSON.stringify(message)
      }
      return raw
    }
    Object.defineProperty(NativeWebSocket.prototype, 'onmessage', {
      configurable: true,
      get(this: WebSocket) {
        return onmessage.get!.call(this)
      },
      set(this: WebSocket, handler: ((event: MessageEvent) => unknown) | null) {
        if (typeof handler !== 'function') {
          onmessage.set!.call(this, handler)
          return
        }
        onmessage.set!.call(this, function (this: WebSocket, event: MessageEvent) {
          if (event.isTrusted && typeof event.data === 'string') {
            const data = keepInjected(event.data)
            if (data !== event.data) {
              return handler.call(this, new MessageEvent('message', { data }))
            }
          }
          return handler.call(this, event)
        })
      },
    })
    const send = NativeWebSocket.prototype.send
    NativeWebSocket.prototype.send = function (this: WebSocket, data) {
      if (typeof data === 'string' && data.includes('"t":"answer_prompt"')) {
        box.sent.push(data)
        return undefined
      }
      if (!box.sockets.includes(this)) {
        box.sockets.push(this)
      }
      return send.call(this, data)
    }
  })
}

async function acceptAnswer(page: Page, cardId: string) {
  await page.evaluate((card) => {
    const box = (window as unknown as { __tap: { sent: string[]; sockets: WebSocket[] } }).__tap
    const socket = box.sockets.find((entry) => entry.readyState === WebSocket.OPEN)
    if (!socket) {
      throw new Error('開いている線が無い')
    }
    const op = JSON.parse(box.sent[box.sent.length - 1]).op
    socket.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ t: 'prompt_result', card_id: card, op, ok: true }),
      }),
    )
  }, cardId)
}

async function deliverPrompt(page: Page, cardId: string, prompt: unknown) {
  await page.evaluate(
    ([card, body]) => {
      const box = (window as unknown as { __tap: { sockets: WebSocket[]; prompts: Map<string, unknown> } }).__tap
      const socket = box.sockets.find((entry) => entry.readyState === WebSocket.OPEN)
      if (!socket) {
        throw new Error('開いている線が無い')
      }
      box.prompts.set(card, body)
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ t: 'prompt', card_id: card, prompt: body }),
        }),
      )
    },
    [cardId, prompt] as const,
  )
}

async function captured(page: Page): Promise<Captured> {
  return page.evaluate(
    () => ({ sent: (window as unknown as { __tap: { sent: string[] } }).__tap.sent }),
  )
}

const QUESTION = {
  request_id: 'req-q-1',
  kind: 'question',
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: [
      {
        question: '好きな果物を1つ選んでください。',
        header: '好きな果物',
        multiSelect: false,
        options: [
          { label: 'りんご', description: '赤い' },
          { label: 'みかん', description: '橙' },
        ],
      },
    ],
  },
  suggestions: [],
  requested_at: 1,
}

const PERMISSION = {
  request_id: 'req-p-1',
  kind: 'permission',
  tool_name: 'Bash',
  tool_input: { command: 'npm test\nnpm run build' },
  suggestions: [
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
      behavior: 'allow',
      destination: 'session',
    },
  ],
  requested_at: 1,
}

const PLAN = {
  request_id: 'req-pl-1',
  kind: 'plan',
  tool_name: 'ExitPlanMode',
  tool_input: { plan: '# 計画\n\n- 手順1\n- 手順2' },
  suggestions: [],
  requested_at: 1,
}

test.beforeEach(async ({ page }) => {
  await installSocketTap(page)
})

test.afterEach(async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) < 640) await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

test('単独画面：質問の台が入力欄の真上に出て、答えが answer_prompt で出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)

  await deliverPrompt(page, cardId, QUESTION)
  const dock = page.getByTestId('prompt-dock')
  await expect(dock).toBeVisible()
  await expect(dock).toHaveAttribute('data-kind', 'question')

  const composer = page.getByTestId('composer-input')
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const dockBox = (await dock.boundingBox())!
  const composerBox = (await composer.boundingBox())!
  expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(composerBox.y + 1)

  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-question.png' })

  const choice = dock.getByRole('radio', { name: /みかん/ })
  const initial = await choice.evaluate((el) => getComputedStyle(el).backgroundColor)
  await choice.hover()
  await expect.poll(() => choice.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(initial)
  await page.mouse.down()
  await expect.poll(() => choice.evaluate((el) => parseFloat(getComputedStyle(el).scale))).toBeLessThan(1)
  await page.mouse.up()
  await expect(choice).toBeChecked()
  await dock.getByTestId('prompt-submit').click()
  await expect
    .poll(async () => (await captured(page)).sent.length)
    .toBe(1)
  expect(JSON.parse((await captured(page)).sent[0])).toEqual({
    t: 'answer_prompt',
    card_id: cardId,
    request_id: 'req-q-1',
    op: expect.any(String),
    answer: {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    },
  })

  await deliverPrompt(page, cardId, null)
  await expect(dock).toHaveCount(0)
  await expect(page.locator('.prompt-release')).toBeHidden()
  await expect(page.locator('.prompt-release')).toHaveText('')
})

test('質問の登場・数字での選択・送信中と、動きを減らす設定', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)
  const dock = page.getByTestId('prompt-dock')
  await page.addStyleTag({ content: '.prompt-dock, .prompt-dock * { animation-play-state: paused !important; }' })
  await deliverPrompt(page, cardId, QUESTION)
  await expect(dock).toBeVisible()
  const names = await dock.evaluate((el) => el.getAnimations({ subtree: true }).map((a) => (a as CSSAnimation).animationName))
  expect(names).toContain('prompt-dock-in')
  expect(names.filter((name) => name === 'operation-advance')).toHaveLength(3)
  for (const ms of [30, 105, 250]) {
    await dock.evaluate((el, time) => {
      for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = time
    }, ms)
    await page.screenshot({ path: testInfo.outputPath(`question-${ms}.png`) })
  }
  await dock.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('2')
  const selected = dock.getByRole('radio', { name: /みかん/ })
  await expect(selected).toBeChecked()
  await selected.locator('.prompt-mark').evaluate((el) => {
    const settle = el.getAnimations().find((a) => (a as CSSAnimation).animationName === 'operation-settle')
    if (!settle) throw new Error('選んだ印に動きがありません')
    settle.currentTime = 124
  })
  await page.screenshot({ path: testInfo.outputPath('question-selected-124.png') })
  expect((await captured(page)).sent).toHaveLength(0)
  await page.keyboard.press('Enter')
  await expect(dock.getByTestId('prompt-sending')).toBeVisible()
  expect((await captured(page)).sent).toHaveLength(1)
  await page.screenshot({ path: testInfo.outputPath('question-sending.png') })
  const release = page.locator('.prompt-release')
  await expect(release).not.toBeVisible()
  const composer = page.getByTestId('composer')
  const before = (await composer.boundingBox())!
  await release.evaluate((el) => {
    const observer = new MutationObserver(() => {
      const exit = el.getAnimations().find((animation) => animation.id === 'prompt-release')
      if (exit) {
        exit.pause()
        exit.currentTime = 85
        observer.disconnect()
      }
    })
    observer.observe(el.parentElement!, { childList: true })
  })
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, null)
  await expect(dock).toHaveCount(0)
  await expect(release).toBeVisible()
  expect(await release.evaluate((el) => el.querySelectorAll('button, input, textarea').length)).toBe(0)
  await page.screenshot({ path: testInfo.outputPath('question-release-85.png') })
  expect(await release.textContent()).toBe('みかん')
  await expect(release).toHaveAttribute('inert', '')
  await expect(release).toHaveAttribute('aria-hidden', 'true')
  const receipt = (await release.boundingBox())!
  expect(receipt.y + receipt.height).toBeLessThanOrEqual(before.y)
  expect(receipt.y).toBeGreaterThanOrEqual(before.y - 64)
  expect((await composer.boundingBox())!.y).toBe(before.y)
  const fold = await release.evaluate((el) => {
    const exit = el.getAnimations().find((animation) => animation.id === 'prompt-release')!
    const middle = el.getBoundingClientRect().top
    const clip = getComputedStyle(el).clipPath
    exit.currentTime = 0
    const start = el.getBoundingClientRect().top
    const open = getComputedStyle(el).clipPath
    exit.currentTime = 175
    return { start, middle, end: el.getBoundingClientRect().top, clip, open }
  })
  expect(fold.start).toBeLessThan(fold.middle)
  expect(fold.middle).toBeLessThan(fold.end)
  expect(fold.clip).not.toBe(fold.open)
  await deliverPrompt(page, cardId, PERMISSION)
  await expect(dock).toHaveAttribute('data-kind', 'permission')
  await expect(release).toBeHidden()
  await expect(release).toHaveText('')
  await deliverPrompt(page, cardId, null)
  await expect(dock).toHaveCount(0)
  expect(await release.evaluate((el) => el.getAnimations().length)).toBe(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await deliverPrompt(page, cardId, { ...QUESTION, request_id: 'req-q-2' })
  await expect(dock).toBeVisible()
  await expect(release).not.toBeVisible()
  await dock.focus()
  await page.keyboard.press('1')
  await expect(dock.getByRole('radio', { name: /りんご/ })).toBeChecked()
  expect(await dock.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0)
  await page.screenshot({ path: testInfo.outputPath('question-still.png') })
  await page.keyboard.press('Enter')
  await expect(dock.getByTestId('prompt-sending')).toBeVisible()
  await deliverPrompt(page, cardId, null)
  await expect(dock).toHaveCount(0)
  await expect(release).not.toBeVisible()
  expect(await release.evaluate((el) => el.getAnimations().length)).toBe(0)
  expect(await release.textContent()).toBe('')
})

test('単独画面：ターミナル表示でも台が出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTerminal(page)

  await deliverPrompt(page, cardId, PERMISSION)
  await expect(page.getByTestId('prompt-dock')).toBeVisible()
  await expect(page.getByTestId('prompt-command')).toHaveText('npm test\nnpm run build')
  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-permission-terminal.png' })

  await page.getByTestId('prompt-allow-suggestion').click()
  await expect
    .poll(async () => (await captured(page)).sent.length)
    .toBe(1)
  expect(JSON.parse((await captured(page)).sent[0]).answer).toEqual({
    kind: 'allow',
    suggestion: 0,
  })
})

test('390px：端末の長い計画は台の内側で送り、差分のパスは左にそろえる', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTerminal(page)
  await deliverPrompt(page, cardId, { ...PLAN, tool_input: { plan: '# 計画\n\n' + '- 確認作業\n'.repeat(50) } })
  const dock = page.getByTestId('prompt-dock')
  await expect(dock).toBeVisible()
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const area = dock.locator('.prompt-body')
  await expect.poll(() => area.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  expect(await dock.evaluate((el) => el.offsetHeight)).toBeLessThanOrEqual(312)
  const confirm = dock.getByTestId('prompt-plan-manual')
  await expect(confirm).toBeInViewport()
  await area.evaluate((el) => { el.scrollTop = el.scrollHeight })
  expect(await area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect(confirm).toBeInViewport()
  await page.screenshot({ path: testInfo.outputPath('plan-terminal-390.png') })
  await deliverPrompt(page, cardId, {
    ...PERMISSION, tool_name: 'Edit', suggestions: [],
    tool_input: { file_path: `/work/${'long_path_'.repeat(7)}note.txt`, old_string: '前', new_string: '後' },
  })
  const path = dock.getByTestId('diff-open-file')
  await expect(path).toHaveCSS('text-align', 'left')
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  expect(await path.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('edit-terminal-390.png') })
})

test('単独画面：計画の台。承認と修正の依頼', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)

  await deliverPrompt(page, cardId, PLAN)
  await expect(page.getByTestId('prompt-plan').getByRole('heading', { name: '計画' })).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-plan.png' })

  await page.getByTestId('prompt-plan-revise-toggle').click()
  await page.getByTestId('prompt-plan-revise-message').fill('手順2を先に')
  await page.getByTestId('prompt-plan-revise-send').click()
  await expect
    .poll(async () => (await captured(page)).sent.length)
    .toBe(1)
  expect(JSON.parse((await captured(page)).sent[0]).answer).toEqual({
    kind: 'plan_revise',
    message: '手順2を先に',
  })
})

test('状態の言葉が種類の言葉に変わる', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!

  await deliverPrompt(page, cardId, PLAN)
  const tag = page.getByTestId('tile-tag')
  await expect(tag).toContainText('計画の確認待ち')
  await deliverPrompt(page, cardId, null)
  await expect(tag).not.toContainText('計画の確認待ち')
})

test('PJT 専用画面の横並びでも、そのセッションの区画に台が出る', async ({ page }) => {
  await openDashboard(page)
  const first = await spawnSession(page)
  await spawnSession(page)
  const cardId = (await first.getAttribute('data-card-id'))!

  const group = page.getByTestId('project-group').first()
  const project = await group.getAttribute('data-project')
  const host = await group.getAttribute('data-host')
  await page.goto(`/p/${encodeURIComponent(host ?? 'local')}/${encodeURIComponent(project ?? '')}`)
  const views = page.getByTestId('session-view')
  await expect(views).toHaveCount(2)

  await deliverPrompt(page, cardId, QUESTION)
  const docks = page.getByTestId('prompt-dock')
  await expect(docks).toHaveCount(1)
  await expect(views.locator('[data-testid="prompt-dock"]')).toHaveCount(1)
  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-compact.png' })

  await docks.getByRole('radio', { name: /りんご/ }).click()
  await docks.getByTestId('prompt-submit').click()
  await expect
    .poll(async () => (await captured(page)).sent.length)
    .toBe(1)
  expect(JSON.parse((await captured(page)).sent[0]).card_id).toBe(cardId)
})

test('390px の幅でも台が横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)

  await deliverPrompt(page, cardId, PERMISSION)
  const dock = page.getByTestId('prompt-dock')
  await expect(dock).toBeVisible()
  const box = (await dock.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-390.png' })
})

test('390px：長い MCP の道具の名前は2段で全部読め、MultiEdit は編集ごとに自分の中身を出す', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)
  const dock = page.getByTestId('prompt-dock')

  const operation = 'manage_calendar_event_with_a_very_long_operation_name__and_more'
  await deliverPrompt(page, cardId, {
    ...PERMISSION,
    tool_name: `mcp__plugin_google_workspace__${operation}`,
    tool_input: { calendar: 'primary' },
    suggestions: [],
  })
  await expect(dock).toBeVisible()
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const main = dock.getByTestId('prompt-title-main')
  await expect(main).toHaveText(operation)
  expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await main.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(
    await dock.getByTestId('prompt-title-lead').evaluate((el) => el.getBoundingClientRect().height),
  )
  const box = (await dock.boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  await expect(dock.getByTestId('prompt-allow')).toBeInViewport()
  await expect(dock.getByTestId('prompt-deny')).toBeInViewport()
  await page.screenshot({ path: testInfo.outputPath('mcp-title-390.png') })

  await deliverPrompt(page, cardId, {
    ...PERMISSION,
    request_id: 'req-p-multi',
    tool_name: 'MultiEdit',
    suggestions: [],
    tool_input: {
      file_path: '/work/a.ts',
      edits: [
        { old_string: 'const limit = 1', new_string: 'const limit = 2' },
        { old_string: 'updateA()', new_string: 'updateB()', replace_all: true },
      ],
    },
  })
  const edits = dock.getByTestId('prompt-diff-edit')
  await expect(edits).toHaveCount(2)
  await expect(edits.nth(0).getByTestId('diff-view')).toHaveAttribute('data-highlighted', 'true')
  await expect(edits.nth(1).getByTestId('diff-view')).toHaveAttribute('data-highlighted', 'true')
  await expect(edits.nth(0)).toContainText('const limit = 2')
  await expect(edits.nth(0)).not.toContainText('updateB()')
  await expect(edits.nth(1)).toContainText('updateA()')
  await expect(edits.nth(1)).toContainText('updateB()')
  await expect(edits.nth(1)).not.toContainText('const limit')
  await expect(edits.nth(1).getByTestId('prompt-diff-replace-all')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('multiedit-390.png') })
})

test('390px：複数の質問で長い選択肢を下まで読んで「次へ」を押すと、次の質問は先頭から出る', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)
  const long = '長い説明です。'.repeat(40)
  await deliverPrompt(page, cardId, {
    ...QUESTION,
    request_id: 'req-q-long',
    tool_input: {
      questions: [
        {
          question: '1つ目の質問',
          header: '一つ目',
          multiSelect: false,
          options: Array.from({ length: 6 }, (_, index) => ({ label: `案${index + 1}`, description: long })),
        },
        {
          question: '2つ目の質問の文',
          header: '二つ目',
          multiSelect: false,
          options: [{ label: 'はい', description: '' }, { label: 'いいえ', description: '' }],
        },
      ],
    },
  })
  const dock = page.getByTestId('prompt-dock')
  await expect(dock).toBeVisible()
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const area = dock.locator('.prompt-body')
  await expect.poll(() => area.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  await area.evaluate((el) => { el.scrollTop = el.scrollHeight })
  expect(await area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await dock.getByRole('radio', { name: /案6/ }).click()
  expect(await area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await dock.getByTestId('prompt-next').click()
  await expect(dock.getByTestId('prompt-question')).toHaveText('2つ目の質問の文')
  await expect.poll(() => area.evaluate((el) => el.scrollTop)).toBe(0)
  await expect(dock.getByTestId('prompt-question')).toBeInViewport()
})

test.describe('タッチ', () => {
  test.use({ hasTouch: true })

  test('390px・ターミナル表示：許可待ちで台が出ているあいだは十字を出さず、拒否の押下が Enter にならない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 })
    await watchSentFrames(page)
    await openDashboard(page)
    const tile = await spawnSession(page)
    const cardId = (await tile.getAttribute('data-card-id'))!
    await openSession(page, tile)
    await showTerminal(page)
    await fireHook(page, 'Notification', '{"notification_type":"permission_prompt"}')
    await expect(page.getByTestId('dpad-slot')).toHaveAttribute('data-shown', 'true')

    await deliverPrompt(page, cardId, PERMISSION)
    const dock = page.getByTestId('prompt-dock')
    await expect(dock).toBeVisible()
    await expect(page.getByTestId('dpad-slot')).toHaveAttribute('data-shown', 'false')
    await expect(page.getByTestId('dpad')).toHaveCount(0)

    await takeSentFrames(page)
    const deny = (await page.getByTestId('prompt-deny').boundingBox())!
    await page.touchscreen.tap(deny.x + deny.width / 2, deny.y + deny.height / 2)

    await expect.poll(async () => (await captured(page)).sent.length).toBe(1)
    expect(JSON.parse((await captured(page)).sent[0]).answer).toMatchObject({ kind: 'deny' })
    const sent = await takeSentFrames(page)
    expect(sent.keys.map((key) => keyPayload(key).join())).not.toContain('13')
  })
})
