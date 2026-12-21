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
  watchSentFrames,
  writeTranscript,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = '/home/osuim/.cache/AgentDashboard-work/rewind-relay-shots'
const 見本の先頭 = '直してほしいファイルがあります'
const 二つ目 = 'ふたつ目の質問です'

function 見本を書く(編集の数 = 1): string {
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-rewind-'))
  const 見本 = join(置き場, 'session.jsonl')
  const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000cc', version: '2.1.220' }
  let n = 0
  let 前: string | null = null
  const 行: object[] = []
  const 足す = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
    n += 1
    const id = `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`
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
  足す('user', { role: 'user', content: `${見本の先頭}。README を1行直してください` }, { origin: { kind: 'human' } })
  for (let 番 = 1; 番 <= 編集の数; 番 += 1) {
    const 道具 = `toolu_e${番}`
    const 名前 = 番 === 1 ? 'README.md' : `src/部品${番}.ts`
    足す('assistant', {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 道具, name: 'Edit', input: { file_path: `/work/${名前}`, old_string: 'a', new_string: 'b' } }],
    })
    足す('user', {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 道具, content: 'edited' }],
    })
  }
  足す('assistant', { role: 'assistant', content: [{ type: 'text', text: '直しました' }] })
  足す('user', { role: 'user', content: 二つ目 }, { origin: { kind: 'human' } })
  足す('assistant', { role: 'assistant', content: [{ type: 'text', text: 'お答えします' }] })
  writeFileSync(見本, 行.map((one) => JSON.stringify(one)).join('\n') + '\n')
  return 見本
}

async function 撮る(page: Page, name: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(撮影先, `${name}.png`) })
}

async function installRewindTap(page: Page) {
  await page.addInitScript(() => {
    const box: { rewinds: string[]; relayKeys: string[]; sockets: WebSocket[]; relays: Map<string, unknown> } = {
      rewinds: [],
      relayKeys: [],
      sockets: [],
      relays: new Map(),
    }
    ;(window as unknown as { __rewindTap: typeof box }).__rewindTap = box
    const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage')!
    const keepInjected = (raw: string): string => {
      let message: { t?: string; card_id?: string; relay?: unknown; session?: { card_id?: string; screen_relay?: unknown } }
      try {
        message = JSON.parse(raw)
      } catch {
        return raw
      }
      if (message.t === 'session_upsert' && message.session?.card_id && box.relays.has(message.session.card_id)) {
        message.session.screen_relay = box.relays.get(message.session.card_id)
        return JSON.stringify(message)
      }
      if (message.t === 'screen_relay' && message.card_id && box.relays.has(message.card_id)) {
        message.relay = box.relays.get(message.card_id)
        return JSON.stringify(message)
      }
      return raw
    }
    Object.defineProperty(WebSocket.prototype, 'onmessage', {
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
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (this: WebSocket, data) {
      if (typeof data === 'string' && data.includes('"t":"rewind"')) {
        box.rewinds.push(data)
        return undefined
      }
      if (typeof data === 'string' && data.includes('"t":"relay_key"')) {
        box.relayKeys.push(data)
        return undefined
      }
      if (!box.sockets.includes(this)) {
        box.sockets.push(this)
      }
      return send.call(this, data)
    }
  })
}

async function deliver(page: Page, message: unknown) {
  await page.evaluate((body) => {
    const box = (window as unknown as { __rewindTap: { sockets: WebSocket[]; relays: Map<string, unknown> } }).__rewindTap
    const socket = box.sockets.find((entry) => entry.readyState === WebSocket.OPEN)
    if (!socket) {
      throw new Error('開いている線が無い')
    }
    const sent = body as { t?: string; card_id?: string; relay?: unknown }
    if (sent.t === 'screen_relay' && sent.card_id) {
      box.relays.set(sent.card_id, sent.relay)
    }
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(body) }))
  }, message)
}

async function deliverUntil(page: Page, messages: unknown[], check: () => Promise<void>) {
  await expect(async () => {
    for (const message of messages) {
      await deliver(page, message)
    }
    await check()
  }).toPass({ timeout: 30_000 })
}

async function showRelay(page: Page, cardId: string) {
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: RELAY }], () =>
    expect(page.getByTestId('screen-relay').first()).toBeVisible({ timeout: 3000 }),
  )
}

async function pressRelayKey(page: Page, cardId: string, key: string) {
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: RELAY })
  await page.getByTestId('screen-relay').locator(`[data-key="${key}"]`).click()
}

async function takeRelayKeys(page: Page): Promise<Array<{ t: string; card_id: string; key: string; requested_at: number }>> {
  const raw = await page.evaluate(() => {
    const box = (window as unknown as { __rewindTap: { relayKeys: string[] } }).__rewindTap
    return box.relayKeys.splice(0)
  })
  return raw.map((line) => JSON.parse(line))
}

async function rewinds(page: Page): Promise<unknown[]> {
  const raw = await page.evaluate(
    () => (window as unknown as { __rewindTap: { rewinds: string[] } }).__rewindTap.rewinds,
  )
  return raw.map((line) => JSON.parse(line))
}

const RELAY = {
  text: ' Do you trust the files in this folder?\n\n ❯ 1. Yes, proceed\n   2. No, exit',
  requested_at: 1,
}

async function startSession(page: Page) {
  await installRewindTap(page)
  await watchSentFrames(page)
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  return cardId
}

async function 履歴を作る(page: Page, 編集の数 = 1) {
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 見本を書く(編集の数))
  await fireHook(page, 'Stop')
  await showTranscript(page)
  await expect(page.getByTestId('rewind-open')).toHaveCount(2, 届くまで)
}

async function openMenu(page: Page, index: number): Promise<Locator> {
  await page.getByTestId('rewind-open').nth(index).click()
  const menu = page.getByTestId('rewind-menu')
  await expect(menu).toBeVisible()
  return menu
}

test.afterEach(async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) < 640) await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

test('単独画面：編集のある発言から巻き戻し、頼みが rewind で出て、結果が入力欄へ戻る', async ({ page }) => {
  const cardId = await startSession(page)
  await 履歴を作る(page)

  const menu = await openMenu(page, 0)
  await expect(menu.getByRole('radio')).toHaveCount(5)
  await expect(menu.getByTestId('rewind-run')).toBeDisabled()
  await 撮る(page, 'single-menu-with-edits')

  await menu.getByRole('radio', { name: /会話だけ戻す/ }).click()
  await expect(menu.getByTestId('rewind-files')).toHaveCount(0)
  await menu.getByRole('radio', { name: /会話もコードも戻す/ }).click()
  await expect(menu.getByTestId('rewind-files')).toBeVisible()
  await expect(menu.getByTestId('rewind-files')).toContainText('この後に、あなたや他のセッションが変えた分も消えます')
  await 撮る(page, 'single-menu-picked')
  await menu.getByTestId('rewind-run').click()

  await expect.poll(async () => (await rewinds(page)).length).toBe(1)
  expect((await rewinds(page))[0]).toEqual({
    t: 'rewind',
    card_id: cardId,
    target: { nth_from_latest: 1, text_head: expect.stringContaining(見本の先頭), same_text_after: 0 },
    action: 'restore_both',
    op: expect.stringMatching(/^[0-9a-f-]{36}$/),
  })
  const op = ((await rewinds(page))[0] as { op: string }).op
  await expect(page.getByTestId('rewind-running')).toHaveText('巻き戻しています…')
  await 撮る(page, 'single-running')

  await deliver(page, {
    t: 'rewind_outcome',
    card_id: cardId,
    outcome: { ok: true, message: '別の画面の結果', restored_text: '別の画面の本文', stopped_screen: null },
    op: '00000000-0000-4000-8000-000000000000',
  })
  await expect(page.getByTestId('rewind-running')).toHaveText('巻き戻しています…')
  await expect(page.getByTestId('composer-input')).toHaveValue('')
  await deliver(page, {
    t: 'rewind_outcome',
    card_id: cardId,
    outcome: { ok: true, message: '会話とコードを戻しました', restored_text: 'もとの発言', stopped_screen: null },
    op,
  })
  await expect(page.getByTestId('rewind-running')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toHaveValue('もとの発言')
  await expect(page.getByTestId('rewind-outcome-message')).toHaveText('会話とコードを戻しました')
  await 撮る(page, 'single-outcome-restored')
})

test('単独画面：編集の無い発言は3択で理由が出る。入力欄が使用中なら上書きしない', async ({ page }) => {
  const cardId = await startSession(page)
  await 履歴を作る(page)

  const menu = await openMenu(page, 1)
  await expect(menu.getByRole('radio')).toHaveCount(3)
  await expect(menu.getByTestId('rewind-no-code')).toBeVisible()
  await 撮る(page, 'single-menu-no-edits')
  await menu.getByRole('radio', { name: /ここより前を要約/ }).click()
  await expect(menu.getByTestId('rewind-run')).toHaveText('要約する')
  await menu.getByTestId('rewind-run').click()
  await expect.poll(async () => (await rewinds(page)).length).toBe(1)
  expect((await rewinds(page))[0]).toMatchObject({
    target: { nth_from_latest: 0, text_head: 二つ目 },
    action: 'summarize_up_to',
  })
  const op = ((await rewinds(page))[0] as { op: string }).op

  await page.getByTestId('composer-input').fill('いま打っている途中')
  await deliver(page, {
    t: 'rewind_outcome',
    card_id: cardId,
    outcome: { ok: true, message: '戻しました', restored_text: '戻る本文', stopped_screen: null },
    op,
  })
  await expect(page.getByTestId('rewind-kept-note')).toHaveText('入力欄は使用中なので、戻していません')
  await expect(page.getByTestId('composer-input')).toHaveValue('いま打っている途中')
  await expect(page.getByTestId('rewind-copy-text')).toBeVisible()
  await 撮る(page, 'single-outcome-kept')
})

test('単独画面：中継の台が出ているあいだは巻き戻せず理由が出る', async ({ page }) => {
  const cardId = await startSession(page)
  await 履歴を作る(page)
  const menu = await openMenu(page, 0)
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: RELAY }], () =>
    expect(menu.getByTestId('rewind-blocked')).toBeVisible({ timeout: 3000 }),
  )
  await expect(menu.getByTestId('rewind-run')).toBeDisabled()
  await 撮る(page, 'single-menu-blocked')
})

test('単独画面：画面の中継の台が出て、キーが端末へ送られる（構造化ビューでもターミナル表示でも）', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)

  const dock = page.getByTestId('screen-relay')
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: RELAY }], async () => {
    await expect(dock).toBeVisible({ timeout: 3000 })
    await expect(dock.getByTestId('relay-title')).toHaveText('ターミナルが選択を待っています', { timeout: 3000 })
    await expect(dock.getByTestId('relay-screen')).toContainText('Yes, proceed', { timeout: 3000 })
  })
  await expect(page.getByTestId('tile-tag')).toHaveCount(0)

  await dock.evaluate(async (el) => { await Promise.allSettled(el.getAnimations().map((a) => a.finished)) })
  const composer = (await page.getByTestId('composer-input').boundingBox())!
  const box = (await dock.boundingBox())!
  expect(box.y + box.height).toBeLessThanOrEqual(composer.y + 1)
  await page.waitForTimeout(400)
  await showRelay(page, cardId)
  await expect(dock).toBeVisible()
  await 撮る(page, 'single-relay')

  await takeRelayKeys(page)
  for (const key of ['up', 'tab', 'enter', 'esc', '2']) {
    await pressRelayKey(page, cardId, key)
  }
  await expect
    .poll(async () => (await takeRelayKeys(page)).length, 届くまで)
    .toBeGreaterThan(0)

  await showTerminal(page)
  await expect(page.getByTestId('screen-relay')).toBeVisible()
  await takeRelayKeys(page)
  await pressRelayKey(page, cardId, '3')
  await expect
    .poll(async () => (await takeRelayKeys(page)).map((sent) => [sent.key, sent.requested_at]))
    .toEqual([['3', RELAY.requested_at]])

  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
})

test('単独画面：キーの並びは矢印・Tab・Enter・Esc・数字が、押した中継の時刻を添えて押した順にサーバへ送られる', async ({ page }) => {
  const cardId = await startSession(page)
  await showRelay(page, cardId)
  const dock = page.getByTestId('screen-relay')
  await expect(dock).toBeVisible()
  await takeRelayKeys(page)
  for (const key of ['up', 'down', 'tab', 'enter', 'esc', '1', '9']) {
    await pressRelayKey(page, cardId, key)
  }
  const sent: Array<[string, number]> = []
  await expect
    .poll(async () => {
      sent.push(...(await takeRelayKeys(page)).map((one): [string, number] => [one.key, one.requested_at]))
      return sent.length
    }, 届くまで)
    .toBe(7)
  expect(sent).toEqual(
    ['up', 'down', 'tab', 'enter', 'esc', '1', '9'].map((key) => [key, RELAY.requested_at]),
  )
})

test('応答の台の待ちが優先で、中継の台は同時には出ない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const relay = { t: 'screen_relay', card_id: cardId, relay: RELAY }
  const prompt = {
    t: 'prompt',
    card_id: cardId,
    prompt: {
      request_id: 'req-1',
      kind: 'permission',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      suggestions: [],
      requested_at: 1,
    },
  }
  await deliverUntil(page, [relay], () =>
    expect(page.getByTestId('screen-relay')).toBeVisible({ timeout: 3000 }),
  )
  await deliverUntil(page, [relay, prompt], () =>
    expect(page.getByTestId('prompt-dock')).toBeVisible({ timeout: 3000 }),
  )
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
  await deliver(page, { t: 'prompt', card_id: cardId, prompt: null })
  await deliverUntil(page, [relay], () =>
    expect(page.getByTestId('screen-relay')).toBeVisible({ timeout: 3000 }),
  )
})

test('状態の言葉：中継のあいだは「選択待ち」', async ({ page }) => {
  const cardId = await startSession(page)
  await page.getByRole('link', { name: 'AgentDashboard' }).click()
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: RELAY }], () =>
    expect(page.getByTestId('tile-tag').first()).toContainText('選択待ち', { timeout: 3000 }),
  )
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('tile-tag').first()).not.toContainText('選択待ち')
})

test('途中で止まった巻き戻しは、止めた時点の記録として画面を出す。キーは送れず、閉じられる', async ({ page }) => {
  const cardId = await startSession(page)
  await 履歴を作る(page)
  const menu = await openMenu(page, 1)
  await menu.getByRole('radio', { name: /会話だけ戻す/ }).click()
  await menu.getByTestId('rewind-run').click()
  await expect.poll(async () => (await rewinds(page)).length).toBe(1)
  const op = ((await rewinds(page))[0] as { op: string }).op
  await deliver(page, {
    t: 'rewind_outcome',
    card_id: cardId,
    outcome: {
      ok: false,
      message: '想定と違う画面だったので、途中で止めました',
      restored_text: null,
      stopped_screen: ' Rewind\n ❯ 1. Restore conversation\n   2. Never mind',
    },
    op,
  })
  const dock = page.getByTestId('screen-relay-stopped')
  await expect(dock).toBeVisible()
  await expect(dock.getByTestId('relay-note')).toContainText('想定と違う画面')
  await expect(dock).toContainText('止めた時点の画面')
  await expect(dock).not.toContainText('選択待ち')
  await expect(dock.getByTestId('relay-key')).toHaveCount(0)
  await 撮る(page, 'single-stopped')
  await dock.getByTestId('relay-close').click()
  await expect(dock).toHaveCount(0)
})

test('始める前に断られた巻き戻しも、印つきの結果で「巻き戻しています」を解く', async ({ page }) => {
  const cardId = await startSession(page)
  await 履歴を作る(page)
  const menu = await openMenu(page, 1)
  await menu.getByRole('radio', { name: /会話だけ戻す/ }).click()
  await menu.getByTestId('rewind-run').click()
  await expect.poll(async () => (await rewinds(page)).length).toBe(1)
  const op = ((await rewinds(page))[0] as { op: string }).op
  await expect(page.getByTestId('rewind-running')).toBeVisible()
  await deliver(page, {
    t: 'rewind_outcome',
    card_id: cardId,
    outcome: { ok: false, message: 'そのセッションは見つかりません', restored_text: null, stopped_screen: null },
    op,
  })
  await expect(page.getByTestId('rewind-running')).toHaveCount(0)
  await expect(page.getByTestId('rewind-outcome-message')).toHaveText('そのセッションは見つかりません')
})

test('PJT 専用画面の横並び：区画ごとに入口と台が出る', async ({ page }) => {
  await installRewindTap(page)
  await watchSentFrames(page)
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

  await showRelay(page, cardId)
  await expect(page.getByTestId('screen-relay')).toHaveCount(1)
  await expect(views.locator('[data-testid="screen-relay"]')).toHaveCount(1)
  await showRelay(page, cardId)
  await expect(page.getByTestId('screen-relay')).toHaveCount(1)
  await page.waitForTimeout(400)
  await 撮る(page, 'compact-relay')

  await takeRelayKeys(page)
  await pressRelayKey(page, cardId, 'enter')
  await expect.poll(async () => (await takeRelayKeys(page)).length).toBeGreaterThan(0)
})

test('390px：番号の無い中継は制御キーだけで、改行のない長い文字も右端で読める', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await showTranscript(page)
  const text = `Do you trust this folder?\n /work/${'a'.repeat(120)}.txt\n ❯ Yes, proceed\n   No, exit`
  const dock = page.getByTestId('screen-relay')
  const screen = dock.getByTestId('relay-screen')
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: { ...RELAY, text } }], () =>
    expect(screen).toHaveText(text, { timeout: 3000 }),
  )
  await expect(dock.getByTestId('relay-keys-digit')).toHaveCount(0)
  await expect(dock.getByTestId('relay-key')).toHaveCount(7)
  expect(await screen.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect(screen).toHaveCSS('white-space', 'pre-wrap')
  await dock.evaluate(async (el) => { await Promise.all(el.getAnimations().map((a) => a.finished)) })
  await page.screenshot({ path: testInfo.outputPath('relay-unnumbered-390.png') })
})

test('390px：長い中継でも、選んでいる行（❯）とキーが同時に見える所へ運ばれる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await showTranscript(page)
  const rows = Array.from({ length: 40 }, (_, index) => `${index === 33 ? ' ❯' : '  '} ${index + 1}. とても長い選択肢の文言がここに入ります`)
  const text = `Rewind\n${rows.join('\n')}`
  const dock = page.getByTestId('screen-relay')
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay: { ...RELAY, text } }], () =>
    expect(dock.getByTestId('relay-cursor-line')).toBeVisible({ timeout: 3000 }),
  )
  await expect(async () => {
    const inside = await dock.evaluate((el) => {
      const row = el.querySelector('[data-testid="relay-cursor-line"]')!.getBoundingClientRect()
      const scroller = el.querySelector('[data-edge-fade]')!.getBoundingClientRect()
      return row.top >= scroller.top - 1 && row.bottom <= scroller.bottom + 1
    })
    expect(inside).toBe(true)
  }).toPass({ timeout: 5000 })
  await expect(dock.getByTestId('relay-key').first()).toBeVisible()
})

test('390px：入口のメニューも中継の台も横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await 履歴を作る(page)

  const menu = await openMenu(page, 0)
  const menuBox = (await menu.boundingBox())!
  expect(menuBox.x).toBeGreaterThanOrEqual(0)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390)
  await 撮る(page, 'narrow-menu')
  await page.keyboard.press('Escape')

  await showRelay(page, cardId)
  const dock = page.getByTestId('screen-relay')
  await expect(dock).toBeVisible()
  const box = (await dock.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
  const keys = await dock.getByTestId('relay-key').evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect()
      return { x: rect.x, w: rect.width, h: rect.height }
    }),
  )
  for (const key of keys) {
    expect(key.x).toBeGreaterThanOrEqual(0)
    expect(key.x + key.w).toBeLessThanOrEqual(390)
    expect(key.h).toBeGreaterThanOrEqual(40)
  }
  await showRelay(page, cardId)
  await expect(dock).toBeVisible()
  await page.waitForTimeout(400)
  await 撮る(page, 'narrow-relay')
})

for (const 画面 of [
  { name: '横向き 844×390', width: 844, height: 390 },
  { name: '縦向き 390×844', width: 390, height: 844 },
]) {
  test(`${画面.name}：編集ファイルが7件でも、確定ボタンは画面の中に見え、説明とファイルの一覧は中でスクロールする`, async ({ page }) => {
    await page.setViewportSize({ width: 画面.width, height: 画面.height })
    await startSession(page)
    await 履歴を作る(page, 7)

    const menu = await openMenu(page, 0)
    await menu.getByRole('radio', { name: /会話もコードも戻す/ }).click()
    const files = menu.getByTestId('rewind-files')
    await expect(files).toBeVisible()
    await expect(files.getByTestId('rewind-files-list').getByRole('listitem')).toHaveCount(6)
    const run = menu.getByTestId('rewind-run')
    await expect(run).toBeInViewport({ ratio: 1 })
    const runBox = (await run.boundingBox())!
    expect(runBox.y + runBox.height).toBeLessThanOrEqual(画面.height)
    const scroll = menu.getByTestId('rewind-scroll')
    const overflow = await scroll.evaluate((node) => ({
      scrollable: node.scrollHeight > node.clientHeight,
      overflowY: getComputedStyle(node).overflowY,
    }))
    expect(overflow.overflowY).toBe('auto')
    if (画面.height < 500) {
      expect(overflow.scrollable).toBe(true)
      await scroll.evaluate((node) => node.scrollTo({ top: node.scrollHeight }))
      await expect(files.getByTestId('rewind-files-rest')).toBeInViewport()
      await expect(run).toBeInViewport({ ratio: 1 })
    }
    await 撮る(page, `landscape-${画面.width}x${画面.height}`)
  })
}
