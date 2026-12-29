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
 * 送る側の `answer_prompt` はサーバへ流さず、ここで受けて中身を見る。サーバはこの確認を知らないので、
 * 全体像（`/api/sessions`）にも同じ確認を足して返す。足さないと、張り直しの全体像で確認が消える。
 */

interface Captured {
  sent: string[]
}

const injected = new WeakMap<Page, Map<string, unknown>>()

async function installSocketTap(page: Page) {
  const prompts = new Map<string, unknown>()
  injected.set(page, prompts)
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const list = (await response.json()) as { card_id: string; pending_prompt?: unknown }[]
    for (const meta of list) {
      if (prompts.has(meta.card_id)) meta.pending_prompt = prompts.get(meta.card_id)
    }
    await route.fulfill({ response, json: list })
  })
  await page.addInitScript(() => {
    const box: { sent: string[]; sockets: WebSocket[]; prompts: Map<string, unknown>; down: boolean } = {
      sent: [],
      sockets: [],
      prompts: new Map(),
      down: false,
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
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(box.down ? new URL('/__line_down__', url) : url, protocols)
      }
    }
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

async function cutLine(page: Page) {
  await page.evaluate(() => {
    const box = (window as unknown as { __tap: { sockets: WebSocket[]; down: boolean } }).__tap
    box.down = true
    for (const socket of box.sockets) socket.close()
  })
}

async function restoreLine(page: Page) {
  await page.evaluate(() => {
    ;(window as unknown as { __tap: { down: boolean } }).__tap.down = false
  })
}

async function answers(page: Page) {
  return (await captured(page)).sent.map((raw) => JSON.parse(raw) as { op: string; request_id: string; answer: { kind: string } })
}

async function settled(page: Page) {
  await page.getByTestId('prompt-dock').evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((a) => a.finished))
  })
}

const PAST_GUARD_MS = 900
const PAST_FIRST_PRESS_MS = 450

async function openPermission(page: Page, prompt: unknown = PERMISSION) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)
  await deliverPrompt(page, cardId, prompt)
  await expect(page.getByTestId('prompt-dock')).toBeVisible()
  return cardId
}

async function deliverPrompt(page: Page, cardId: string, prompt: unknown) {
  injected.get(page)!.set(cardId, prompt)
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

  await expect(dock).toHaveCount(0)
  await expect(page.getByTestId('prompt-sent')).toContainText('答えを送っています')
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, null)
  await expect(page.getByTestId('prompt-sent')).toHaveCount(0)
})

test('質問の登場・数字での選択・送った後の1行と、動きを減らす設定', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTranscript(page)
  const dock = page.getByTestId('prompt-dock')
  const paused = await page.addStyleTag({
    content: '.decision-card, .decision-card *, .decision-card::after { animation-play-state: paused !important; }',
  })
  await deliverPrompt(page, cardId, QUESTION)
  await expect(dock).toBeVisible()
  const names = await dock.evaluate((el) => el.getAnimations({ subtree: true }).map((a) => (a as CSSAnimation).animationName))
  expect(names).toContain('decision-in')
  for (const ms of [30, 105, 180]) {
    await dock.evaluate((el, time) => {
      for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = time
    }, ms)
    await page.screenshot({ path: testInfo.outputPath(`question-${ms}.png`) })
  }
  await paused.evaluate((el) => (el as unknown as Element).remove())
  await page.waitForTimeout(PAST_GUARD_MS)
  await dock.focus()
  await page.keyboard.press('2')
  await expect(dock.getByRole('radio', { name: /みかん/ })).toBeChecked()
  expect((await captured(page)).sent).toHaveLength(0)
  await page.keyboard.press('Enter')
  await expect(dock).toHaveCount(0)
  const strip = page.getByTestId('prompt-sent')
  await expect(strip).toBeVisible()
  await expect.poll(async () => (await captured(page)).sent.length).toBe(1)
  await page.screenshot({ path: testInfo.outputPath('question-sending.png') })
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, null)
  await expect(strip).toHaveCount(0)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await deliverPrompt(page, cardId, { ...QUESTION, request_id: 'req-q-2' })
  await expect(dock).toBeVisible()
  await page.waitForTimeout(PAST_GUARD_MS * 2)
  await dock.focus()
  await page.keyboard.press('1')
  await expect(dock.getByRole('radio', { name: /りんご/ })).toBeChecked()
  expect(await dock.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0)
  await page.screenshot({ path: testInfo.outputPath('question-still.png') })
  await page.keyboard.press('Enter')
  await expect(strip).toBeVisible()
  expect(await strip.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => (a as CSSAnimation).animationName === undefined).length)).toBe(0)
  await deliverPrompt(page, cardId, null)
  await expect(strip).toHaveCount(0)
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

test('844×390 の横向きのターミナル表示でも、許可・拒否・ほかの答え方が切れずに全部見える', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTerminal(page)
  await deliverPrompt(page, cardId, { ...PERMISSION, tool_input: { command: 'npm test\n'.repeat(12) } })
  const dock = page.getByTestId('prompt-dock')
  await expect(dock.getByTestId('decision-more')).toBeVisible()
  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const card = (await dock.boundingBox())!
  for (const name of ['prompt-allow', 'prompt-deny', 'decision-more']) {
    const button = dock.getByTestId(name)
    await expect(button).toBeInViewport({ ratio: 1 })
    const box = (await button.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual(card.y + card.height)
  }
  const ops = (await page.getByTestId('session-ops').boundingBox())!
  expect(card.y, '台が操作の行に重ならない').toBeGreaterThanOrEqual(ops.y + ops.height)
  await page.screenshot({ path: 'test-results/prompt-dock-844x390.png' })
  await dock.getByTestId('decision-more').click()
  await page.waitForTimeout(400)
  for (const name of ['prompt-allow', 'prompt-deny', 'prompt-allow-suggestion']) {
    await expect(dock.getByTestId(name), name).toBeInViewport({ ratio: 1 })
  }
  await page.screenshot({ path: 'test-results/prompt-dock-844x390-open.png' })
  await dock.getByTestId('decision-more').click()
  await expect(dock.getByTestId('prompt-command')).toBeVisible()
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
  const area = dock.locator('.decision-body')
  await expect.poll(() => area.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  expect(await dock.evaluate((el) => el.offsetHeight)).toBeLessThanOrEqual(312)
  await expect(dock.getByTestId('prompt-plan-manual')).toHaveCount(0)
  const confirm = dock.getByTestId('decision-more')
  await expect(confirm).toHaveText('ほかの答え方')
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
  const title = dock.getByTestId('prompt-title')
  await expect(title).toHaveText(operation)
  await expect(dock.getByTestId('decision-kind-detail')).toContainText('plugin_google_workspace')
  expect(await title.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await title.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  expect(await title.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(30)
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
  await expect(edits.nth(0).locator('.decision-diff-line span[style]').first()).toBeAttached()
  await expect(edits.nth(1).locator('.decision-diff-line span[style]').first()).toBeAttached()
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
  const area = dock.locator('.decision-body')
  await expect.poll(() => area.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  await area.evaluate((el) => { el.scrollTop = el.scrollHeight })
  expect(await area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await dock.getByRole('radio', { name: /案6/ }).click()
  expect(await area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await dock.getByTestId('prompt-next').click()
  await expect(dock.getByTestId('prompt-title')).toHaveText('2つ目の質問の文')
  await expect.poll(() => area.evaluate((el) => el.scrollTop)).toBe(0)
  await expect(dock.getByTestId('prompt-title')).toBeInViewport()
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
    await page.waitForTimeout(PAST_FIRST_PRESS_MS)
    const deny = (await page.getByTestId('prompt-deny').boundingBox())!
    await page.touchscreen.tap(deny.x + deny.width / 2, deny.y + deny.height / 2)

    await expect.poll(async () => (await captured(page)).sent.length).toBe(1)
    expect(JSON.parse((await captured(page)).sent[0]).answer).toMatchObject({ kind: 'deny' })
    const sent = await takeSentFrames(page)
    expect(sent.keys.map((key) => keyPayload(key).join())).not.toContain('13')
  })
})

test('入力欄に焦点があって空のままなら、→ で印が動き、Enter で送る', async ({ page }) => {
  const cardId = await openPermission(page)
  const dock = page.getByTestId('prompt-dock')
  await expect(dock.getByTestId('prompt-allow')).toHaveAttribute('data-on', 'true')
  await page.waitForTimeout(PAST_GUARD_MS)
  await page.getByTestId('composer-input').click()
  await page.keyboard.press('ArrowRight')
  await expect(dock.getByTestId('prompt-deny')).toHaveAttribute('data-on', 'true')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await answers(page)).map((sent) => sent.answer.kind)).toEqual(['deny'])
  await acceptAnswer(page, cardId)
})

test('入力欄に1字あると、Enter は台に届かない', async ({ page }) => {
  await openPermission(page)
  await page.waitForTimeout(PAST_GUARD_MS)
  const composer = page.getByTestId('composer-input')
  await composer.fill('あ')
  await composer.press('Enter')
  await page.waitForTimeout(500)
  expect((await captured(page)).sent).toHaveLength(0)
  await expect(page.getByTestId('prompt-dock')).toBeVisible()
})

test('押した瞬間に1行へたたみ、サーバーが黙ったままでも60秒戻らない', async ({ page }) => {
  await page.clock.install()
  await openPermission(page)
  await page.waitForTimeout(PAST_FIRST_PRESS_MS)
  await page.getByTestId('prompt-allow').click()
  const strip = page.getByTestId('prompt-sent')
  await expect(page.getByTestId('prompt-dock')).toHaveCount(0)
  await expect(strip).toContainText('許可を送っています')
  await page.clock.runFor(60_000)
  await expect(strip).toBeVisible()
  await expect(page.getByTestId('prompt-dock')).toHaveCount(0)
  const ops = (await answers(page)).map((sent) => sent.op)
  expect(new Set(ops).size).toBe(1)
})

test('線が切れているあいだの答えは、つながりしだい同じ op で届く', async ({ page }) => {
  const cardId = await openPermission(page)
  await page.waitForTimeout(PAST_FIRST_PRESS_MS)
  await cutLine(page)
  await page.getByTestId('prompt-allow').click()
  const strip = page.getByTestId('prompt-sent')
  await expect(strip).toContainText('つながりしだい届けます')
  await expect(strip.getByTestId('prompt-cancel')).toBeVisible()
  expect((await captured(page)).sent).toHaveLength(0)
  await restoreLine(page)
  await expect.poll(async () => (await captured(page)).sent.length, { timeout: 30_000 }).toBe(1)
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, null)
  await expect(strip).toHaveCount(0)
  expect((await captured(page)).sent).toHaveLength(1)

  await deliverPrompt(page, cardId, { ...PERMISSION, request_id: 'req-p-2' })
  await page.waitForTimeout(PAST_GUARD_MS * 2)
  await page.getByTestId('prompt-allow').click()
  await expect.poll(async () => (await captured(page)).sent.length).toBe(2)
  await cutLine(page)
  await restoreLine(page)
  await expect.poll(async () => (await captured(page)).sent.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(3)
  const [, first, ...resent] = await answers(page)
  expect(first.request_id).toBe('req-p-2')
  for (const again of resent) expect(again.op).toBe(first.op)
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, null)
  await expect(strip).toHaveCount(0)
})

test('次の確認がすぐ出ても、続けて押しただけでは2件目は送られない', async ({ page }) => {
  const cardId = await openPermission(page)
  await page.waitForTimeout(PAST_GUARD_MS)
  await page.getByTestId('composer-input').click()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await captured(page)).sent.length).toBe(1)
  await acceptAnswer(page, cardId)
  await page.evaluate(() => {
    const box = window as unknown as { __pressed: number }
    box.__pressed = 0
    const press = () => {
      const allow = document.querySelector<HTMLElement>('[data-request="req-p-2"] [data-testid="prompt-allow"]')
      if (!allow) return requestAnimationFrame(press)
      for (const type of ['keydown', 'keyup']) {
        ;(document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }),
        )
      }
      allow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
      allow.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }))
      allow.click()
      box.__pressed += 1
    }
    press()
  })
  await deliverPrompt(page, cardId, { ...PERMISSION, request_id: 'req-p-2' })
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pressed: number }).__pressed)).toBe(1)
  const allow = page.getByTestId('prompt-allow')
  await page.waitForTimeout(300)
  expect((await captured(page)).sent).toHaveLength(1)
  await page.waitForTimeout(PAST_GUARD_MS * 2)
  await allow.click()
  await expect.poll(async () => (await answers(page)).map((sent) => sent.request_id)).toEqual(['req-p-1', 'req-p-2'])
  await acceptAnswer(page, cardId)
})

test('次の確認が同じ場所に出た後、押し続けても必ず決まり、止めた時は理由が出る', async ({ page }) => {
  const cardId = await openPermission(page)
  await page.waitForTimeout(PAST_FIRST_PRESS_MS)
  const allow = (await page.getByTestId('prompt-allow').boundingBox())!
  const press = () => page.mouse.click(allow.x + allow.width / 2, allow.y + allow.height / 2)
  await press()
  await expect.poll(async () => (await captured(page)).sent.length).toBe(1)
  await page.evaluate(() => {
    const box = window as unknown as { __notes: string[] }
    box.__notes = []
    new MutationObserver(() => {
      const note = document.querySelector('[data-testid="decision-held"]')?.textContent
      if (note && !box.__notes.includes(note)) box.__notes.push(note)
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  await acceptAnswer(page, cardId)
  await deliverPrompt(page, cardId, { ...PERMISSION, request_id: 'req-p-2' })
  await page.locator('[data-request="req-p-2"]').waitFor()
  for (let count = 0; count < 25 && (await captured(page)).sent.length < 2; count += 1) {
    await press()
    await page.waitForTimeout(120)
  }
  expect((await answers(page)).map((sent) => sent.request_id)).toEqual(['req-p-1', 'req-p-2'])
  expect(await page.evaluate(() => (window as unknown as { __notes: string[] }).__notes)).toEqual([
    '次の確認に替わったばかりなので、送っていません。もう一度押すと決まります',
  ])
  await acceptAnswer(page, cardId)
})

test('390・420・1280px：長い命令でも横にはみ出さず、決める段がいつも見えている', async ({ page }, testInfo) => {
  const command = Array.from({ length: 40 }, (_, index) => `echo step-${index} ${'x'.repeat(160)}`).join('\n')
  await openPermission(page, { ...PERMISSION, tool_input: { command } })
  const dock = page.getByTestId('prompt-dock')
  for (const width of [390, 420, 1280]) {
    await page.setViewportSize({ width, height: 780 })
    await settled(page)
    const box = (await dock.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    expect(await dock.locator('.decision-code').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    for (const id of ['prompt-allow', 'prompt-deny']) {
      await expect(dock.getByTestId(id)).toBeInViewport({ ratio: 1 })
    }
    await page.screenshot({ path: testInfo.outputPath(`long-command-${width}.png`) })
  }
  await dock.getByTestId('code-all').click()
  await dock.locator('.decision-body').evaluate((el) => { el.scrollTop = el.scrollHeight })
  for (const id of ['prompt-allow', 'prompt-deny']) {
    await expect(dock.getByTestId(id)).toBeInViewport({ ratio: 1 })
  }
})
