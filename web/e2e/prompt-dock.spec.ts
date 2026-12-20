import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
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
    const box: { sent: string[]; sockets: WebSocket[] } = { sent: [], sockets: [] }
    ;(window as unknown as { __tap: typeof box }).__tap = box
    const NativeWebSocket = window.WebSocket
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

async function deliverPrompt(page: Page, cardId: string, prompt: unknown) {
  await page.evaluate(
    ([card, body]) => {
      const box = (window as unknown as { __tap: { sockets: WebSocket[] } }).__tap
      const socket = box.sockets.find((entry) => entry.readyState === WebSocket.OPEN)
      if (!socket) {
        throw new Error('開いている線が無い')
      }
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
  const dockBox = (await dock.boundingBox())!
  const composerBox = (await composer.boundingBox())!
  expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(composerBox.y + 1)

  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/prompt-dock-question.png' })

  await dock.getByRole('radio', { name: /みかん/ }).click()
  await dock.getByTestId('prompt-submit').click()
  await expect
    .poll(async () => (await captured(page)).sent.length)
    .toBe(1)
  expect(JSON.parse((await captured(page)).sent[0])).toEqual({
    t: 'answer_prompt',
    card_id: cardId,
    request_id: 'req-q-1',
    answer: {
      kind: 'question',
      answers: [{ question: '好きな果物を1つ選んでください。', values: ['みかん'] }],
    },
  })

  await deliverPrompt(page, cardId, null)
  await expect(dock).toHaveCount(0)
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
