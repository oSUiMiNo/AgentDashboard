import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import {
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  shotPath,
  showTerminal,
  showTranscript,
  spawnSession,
  watchSentFrames,
  writeTranscript,
  一時の置き場,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = shotPath('rewind-relay-shots')
const 見本の先頭 = '直してほしいファイルがあります'
const 二つ目 = 'ふたつ目の質問です'

function 見本を書く(編集の数 = 1): string {
  const 置き場 = 一時の置き場('agentdashboard-rewind-')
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
    const box: {
      rewinds: string[]
      relayKeys: string[]
      sockets: WebSocket[]
      relays: Map<string, unknown>
      prompts: Map<string, unknown>
    } = {
      rewinds: [],
      relayKeys: [],
      sockets: [],
      relays: new Map(),
      prompts: new Map(),
    }
    ;(window as unknown as { __rewindTap: typeof box }).__rewindTap = box
    const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage')!
    const keepInjected = (raw: string): string => {
      let message: {
        t?: string
        card_id?: string
        relay?: unknown
        prompt?: unknown
        session?: { card_id?: string; screen_relay?: unknown; pending_prompt?: unknown }
      }
      try {
        message = JSON.parse(raw)
      } catch {
        return raw
      }
      if (message.t === 'session_upsert' && message.session?.card_id) {
        const id = message.session.card_id
        if (!box.relays.has(id) && !box.prompts.has(id)) return raw
        if (box.relays.has(id)) message.session.screen_relay = box.relays.get(id)
        if (box.prompts.has(id)) message.session.pending_prompt = box.prompts.get(id)
        return JSON.stringify(message)
      }
      if (message.t === 'screen_relay' && message.card_id && box.relays.has(message.card_id)) {
        message.relay = box.relays.get(message.card_id)
        return JSON.stringify(message)
      }
      if (message.t === 'prompt' && message.card_id && box.prompts.has(message.card_id)) {
        message.prompt = box.prompts.get(message.card_id)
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
    const box = (
      window as unknown as { __rewindTap: { sockets: WebSocket[]; relays: Map<string, unknown>; prompts: Map<string, unknown> } }
    ).__rewindTap
    const socket = box.sockets.find((entry) => entry.readyState === WebSocket.OPEN)
    if (!socket) {
      throw new Error('開いている線が無い')
    }
    const sent = body as { t?: string; card_id?: string; relay?: unknown; prompt?: unknown }
    if (sent.t === 'screen_relay' && sent.card_id) {
      box.relays.set(sent.card_id, sent.relay)
    }
    if (sent.t === 'prompt' && sent.card_id) {
      box.prompts.set(sent.card_id, sent.prompt)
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

async function 出し直す(page: Page, cardId: string, relay: object) {
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
  const dock = await 中継を出す(page, cardId, relay)
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  return dock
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
  text: ' Do you trust the files in this folder?\n\n ❯ 1. Yes, proceed\n   2. No, exit\n\n Enter to confirm · Esc to cancel',
  requested_at: 1,
}

const 撮り直し先 = shotPath('relay-redo')
const 本物の画面 = (name: string) => readFileSync(join('..', 'fixtures/v2.1.354/screens', `${name}.txt`), 'utf8')
const MODEL = 本物の画面('select-model')
const MODEL_RELAY = { text: MODEL, requested_at: 5, rev: 1 }

const 出たばかりの間 = 1_000
const 打ち止めを待つ間 = 600
const 生の窓 = { text: ' Status\n\n  Version: 1\n\n Esc to cancel', requested_at: 2 }
const 探す窓 = { text: 本物の画面('resume'), requested_at: 6, rev: 1 }
const 許可の窓 = {
  text: readFileSync(join('..', 'fixtures/v2.1.358/screens', 'permission-bash-safety.txt'), 'utf8'),
  requested_at: 7,
  rev: 1,
  decides: true,
}

async function 選択画面を自分で開く(page: Page) {
  const 欄 = page.getByTestId('composer-input')
  await 欄.click()
  await 欄.fill('/model')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+Enter')
  await expect(欄).toHaveValue('')
  await expect(欄).toBeFocused()
}

async function 中継を出す(page: Page, cardId: string, relay: object) {
  const dock = page.getByTestId('screen-relay')
  await deliverUntil(page, [{ t: 'screen_relay', card_id: cardId, relay }], () =>
    expect(dock).toBeVisible({ timeout: 3000 }),
  )
  await dock.evaluate(async (el) => {
    const ending = el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
    await Promise.allSettled(ending.map((a) => a.finished))
  })
  return dock
}

async function 絵にする(page: Page, name: string) {
  mkdirSync(撮り直し先, { recursive: true })
  await page.waitForTimeout(500)
  await page.screenshot({ path: join(撮り直し先, `${name}.png`) })
}

async function 溢れを確かめる(page: Page, dock: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  const outside = await dock.evaluate((el) => {
    const box = el.getBoundingClientRect()
    return [...el.querySelectorAll('button, p, h2, pre')]
      .filter((node) => !node.classList.contains('sr-only') && !node.closest('.relay-pad'))
      .map((node) => ({ rect: node.getBoundingClientRect(), text: node.textContent?.slice(0, 30) }))
      .filter(({ rect }) => rect.left < box.left - 1 || rect.right > box.right + 1)
      .map(({ text }) => text)
  })
  expect(outside).toEqual([])
  const over = await dock
    .locator('.decision-body, [data-testid="relay-options"]')
    .evaluateAll((nodes) => nodes.map((el) => el.scrollWidth - el.clientWidth))
  expect(Math.max(...over)).toBeLessThanOrEqual(1)
}

async function 一覧の中にある(dock: Locator) {
  await expect(async () => {
    const [row, body] = await dock.evaluate((el) =>
      ['[data-testid="relay-option"][data-on="true"]', '.decision-body'].map((selector) => {
        const rect = el.querySelector(selector)!.getBoundingClientRect()
        return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }
      }),
    )
    expect(row.top).toBeGreaterThanOrEqual(body.top)
    expect(row.bottom).toBeLessThanOrEqual(body.bottom)
    expect(row.left).toBeGreaterThanOrEqual(body.left)
    expect(row.right).toBeLessThanOrEqual(body.right)
  }).toPass({ timeout: 5000 })
}

async function 操作は1段(dock: Locator) {
  await expect(dock.locator('.decision-btn')).toHaveCount(2)
  for (const 段 of ['.decision-btn', '[data-testid="relay-actions"] button']) {
    const middles = await dock
      .locator(段)
      .evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top + node.getBoundingClientRect().height / 2)))
    if (middles.length > 0) expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(2)
  }
}

function 行の位置つき(text: string, word: string, 鍵: 'pick' | 'decide' = 'pick') {
  const at = text.split('\n').findIndex((line) => line.includes(word))
  return `${鍵}@${at}:${text.split('\n')[at].trim().replace(/^❯\s*/u, '')}`
}

const 送られたキー = async (page: Page, 溜まり: string[]) => {
  溜まり.push(...(await takeRelayKeys(page)).map((one) => one.key))
  return 溜まり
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
    await expect(dock.getByTestId('relay-title')).toHaveText('このフォルダを信用しますか？', { timeout: 3000 })
    await expect(dock.getByTestId('relay-option')).toHaveCount(2, { timeout: 3000 })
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
  await dock.locator('.decision-btn[data-side="yes"]').click()
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual(['enter'])
  await expect(dock.getByTestId('relay-sent')).toContainText('選んだ内容を送っています')
  await expect(dock.getByTestId('relay-option')).toHaveCount(0)

  await 出し直す(page, cardId, RELAY)
  await dock.getByTestId('relay-title').click()
  await page.keyboard.press('Escape')
  await expect
    .poll(async () => (await takeRelayKeys(page)).map((sent) => [sent.key, sent.requested_at]), 届くまで)
    .toEqual([['esc', RELAY.requested_at]])

  await showTerminal(page)
  await expect(page.getByTestId('screen-relay')).toBeVisible()
  await 出し直す(page, cardId, RELAY)
  await dock.getByTestId('relay-title').click()
  await page.keyboard.press('3')
  await expect
    .poll(async () => (await takeRelayKeys(page)).map((sent) => [sent.key, sent.requested_at]))
    .toEqual([['3', RELAY.requested_at]])

  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
})

test('単独画面：行の無い画面では矢印・Tab・Enter・Esc・数字が、押した中継の時刻を添えて押した順にサーバへ送られ、行のある画面の数字は印を動かす', async ({ page }) => {
  const cardId = await startSession(page)
  const dock = await 中継を出す(page, cardId, 生の窓)
  await dock.getByTestId('relay-title').click()
  await expect(dock.getByTestId('relay-input')).toBeFocused()
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowDown', 'Tab', '1', '9', 'Enter']) {
    await page.keyboard.press(key)
  }
  const sent: Array<[string, number]> = []
  await expect
    .poll(async () => {
      sent.push(...(await takeRelayKeys(page)).map((one): [string, number] => [one.key, one.requested_at]))
      return sent.length
    }, 届くまで)
    .toBe(7)
  expect(sent).toEqual(
    ['up', 'down', 'down', 'tab', '1', '9', 'enter'].map((key) => [key, 生の窓.requested_at]),
  )

  await 出し直す(page, cardId, 生の窓)
  await dock.getByTestId('relay-title').click()
  await page.keyboard.press('Escape')
  await expect
    .poll(async () => (await takeRelayKeys(page)).map((one) => [one.key, one.requested_at]), 届くまで)
    .toEqual([['esc', 生の窓.requested_at]])

  await 出し直す(page, cardId, { ...MODEL_RELAY, decides: true })
  await dock.getByTestId('relay-title').click()
  await page.keyboard.press('2')
  await expect(dock.getByTestId('relay-option').nth(1)).toHaveAttribute('data-on', 'true')
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual([行の位置つき(MODEL_RELAY.text, '2.  Opus')])
})

test('/model の選択画面：台へ焦点が入り、キーと行の押下が送られ、狭い窓でも横に溢れない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await 選択画面を自分で開く(page)
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await expect(dock.getByTestId('relay-option')).toHaveCount(10)
  await expect(dock).toBeFocused()
  await expect(dock).toHaveAttribute('data-keys', 'true')
  await expect(dock.getByTestId('relay-pad')).toHaveCount(0)
  await 溢れを確かめる(page, dock)
  await 絵にする(page, 'model-1280-focused')

  await takeRelayKeys(page)
  await page.keyboard.press('ArrowDown')
  await expect(dock.getByTestId('relay-option').nth(5)).toHaveAttribute('data-on', 'true')
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual([行の位置つき(MODEL_RELAY.text, '6.  Astra')])

  await dock.getByTestId('relay-option').filter({ hasText: 'Sonnet 5.6' }).click()
  const 押した後: string[] = []
  await expect
    .poll(() => 送られたキー(page, 押した後), 届くまで)
    .toEqual([行の位置つき(MODEL_RELAY.text, '4.  Sonnet')])
  await expect(dock.getByTestId('relay-option').nth(3)).toHaveAttribute('data-pending', 'true')
  await expect(dock).toHaveAttribute('data-keys', 'true')
  await 絵にする(page, 'model-1280-pending')
  const moved = MODEL.replace('    4.  Sonnet ', '  ❯ 4.  Sonnet ').replace('  ❯ 5.  Haiku', '    5.  Haiku')
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: { ...MODEL_RELAY, text: moved, rev: 2 } })
  await expect(dock.getByTestId('relay-option').nth(3)).toHaveAttribute('data-pending', 'false')
  await expect(dock.getByTestId('relay-option').nth(3)).toHaveAttribute('data-on', 'true')

  await 操作は1段(dock)

  await takeRelayKeys(page)
  await page.getByTestId('composer-input').focus()
  await expect(dock).toHaveAttribute('data-keys', 'false')
  await page.keyboard.type('x')
  await expect(page.getByTestId('composer-input')).toHaveValue('x')
  await page.getByTestId('composer-input').fill('')
  expect(await takeRelayKeys(page)).toEqual([])
  await 絵にする(page, 'model-1280-unfocused')

  await page.setViewportSize({ width: 390, height: 780 })
  await 溢れを確かめる(page, dock)
  await 絵にする(page, 'model-390')
  await expect(dock.getByTestId('relay-option').nth(3)).toBeInViewport({ ratio: 1 })
  await page.setViewportSize({ width: 1280, height: 720 })

  await dock.getByTestId('relay-title').click()
  await page.keyboard.press('s')
  const 最後の: string[] = []
  await expect.poll(() => 送られたキー(page, 最後の), 届くまで).toEqual(['text:s'])
  await expect(dock.getByTestId('relay-sent')).toBeVisible()
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toBeFocused()
})

test('自分で開いたのではない選択画面は、入力欄に居る人から焦点を奪わず、打った字は入力欄に入る。行は2回押して決まる', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await page.getByTestId('composer-input').click()
  await page.waitForTimeout(出たばかりの間)
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await expect(page.getByTestId('composer-input')).toBeFocused()
  await expect(dock).toHaveAttribute('data-keys', 'false')
  await takeRelayKeys(page)
  await page.keyboard.type('1 next')
  await expect(page.getByTestId('composer-input')).toHaveValue('1 next')

  const いまの行 = dock.locator('[data-testid="relay-option"][data-on="true"]')
  await いまの行.click()
  await expect(いまの行.getByTestId('relay-confirm-hint')).toHaveText('もう一度押すと決定')
  await 絵にする(page, 'model-1280-armed')
  expect(await takeRelayKeys(page)).toEqual([])
  await いまの行.click()
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual(['enter'])
  await expect(page.getByTestId('composer-input')).toHaveValue('1 next')
})

test('Enter のすぐ後に打ち始めた字は、台が消えると入力欄に残り、端末へは送られない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await dock.getByTestId('relay-title').click()
  await expect(dock).toBeFocused()
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  await page.keyboard.press('Enter')
  await page.keyboard.type('next')
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: { ...MODEL_RELAY, fading: true, rev: 2 } })
  await page.keyboard.type(' step')
  await expect(page.getByTestId('composer-input')).toHaveValue('next step')
  await expect(page.getByTestId('composer-input')).toBeFocused()
  const 溜まり: string[] = []
  expect(await 送られたキー(page, 溜まり)).toEqual(['enter'])
})

test('変換の途中で台が消えかけても、打ちかけの字は入力欄に残り、二重にならない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const dock = await 中継を出す(page, cardId, 探す窓)
  await dock.getByTestId('relay-title').click()
  await expect(dock.getByTestId('relay-input')).toBeFocused()
  await takeRelayKeys(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'つぎのしじ', selectionStart: 5, selectionEnd: 5 })
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: { ...探す窓, fading: true, rev: 2 } })
  await expect(page.getByTestId('composer-input')).toBeFocused()
  await expect(page.getByTestId('composer-input')).toHaveValue('つぎのしじ')
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toHaveValue('つぎのしじ')
  const 溜まり: string[] = []
  expect(await 送られたキー(page, 溜まり)).toEqual([])
})

test('決めた直後の1行の間に日本語入力で打った字は、台が消えると入力欄へ入る', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await dock.getByTestId('relay-title').click()
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  await page.keyboard.press('Enter')
  await expect(dock.getByTestId('relay-sent')).toBeVisible()
  await expect(dock.getByTestId('relay-input')).toBeFocused()
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'つぎ', selectionStart: 2, selectionEnd: 2 })
  await cdp.send('Input.insertText', { text: '次' })
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: null })
  await expect(page.getByTestId('screen-relay')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toHaveValue('次')
  await expect(page.getByTestId('composer-input')).toBeFocused()
  const 溜まり: string[] = []
  expect(await 送られたキー(page, 溜まり)).toEqual(['enter'])
})

test('入力欄に焦点があって空のままでも、↓ を押すと、サーバーが黙ったままで印がすぐ動く', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await page.getByTestId('composer-input').click()
  const dock = await 中継を出す(page, cardId, { ...MODEL_RELAY, decides: true })
  await expect(page.getByTestId('composer-input')).toBeFocused()
  await expect(dock.getByTestId('relay-option').nth(4)).toHaveAttribute('data-on', 'true')
  await page.keyboard.press('ArrowDown')
  await expect(dock.getByTestId('relay-option').nth(5)).toHaveAttribute('data-on', 'true', { timeout: 1000 })
  await expect(dock.getByTestId('relay-option').nth(4)).toHaveAttribute('data-on', 'false')
  await expect(page.getByTestId('composer-input')).toBeFocused()
})

test('入力欄が空なら、↓↓ のあと Enter で、決めるキーは decide@ の1つだけ送られる', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await page.getByTestId('composer-input').click()
  const dock = await 中継を出す(page, cardId, { ...MODEL_RELAY, decides: true })
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  for (const key of ['ArrowDown', 'ArrowDown', 'Enter']) {
    await page.keyboard.press(key)
  }
  await expect(dock.getByTestId('relay-sent')).toBeVisible()
  await page.waitForTimeout(打ち止めを待つ間)
  const 送った = (await takeRelayKeys(page)).map((one) => one.key)
  expect(送った.filter((key) => !key.startsWith('pick@'))).toEqual([行の位置つき(MODEL_RELAY.text, '7.  Sol', 'decide')])
  expect(送った.filter((key) => key.startsWith('pick@')).length).toBeLessThanOrEqual(1)
})

test('入力欄に1字でもあれば、↓ も Enter も中継の台に届かない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await page.getByTestId('composer-input').fill('a')
  await page.getByTestId('composer-input').click()
  const dock = await 中継を出す(page, cardId, { ...MODEL_RELAY, decides: true })
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(打ち止めを待つ間)
  expect(await takeRelayKeys(page)).toEqual([])
  await expect(dock.getByTestId('relay-option').nth(4)).toHaveAttribute('data-on', 'true')
  await expect(dock.getByTestId('relay-sent')).toHaveCount(0)
  await expect(page.getByTestId('composer-input')).toHaveValue(/a/)
})

test('decides の無い古いホストの写しでは、印が着くまで Enter を送らない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  await page.getByTestId('composer-input').click()
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await page.waitForTimeout(出たばかりの間)
  await takeRelayKeys(page)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(打ち止めを待つ間)
  expect((await takeRelayKeys(page)).map((one) => one.key)).toEqual([行の位置つき(MODEL_RELAY.text, '6.  Astra')])
  const moved = MODEL.replace('    6.  Astra', '  ❯ 6.  Astra').replace('  ❯ 5.  Haiku', '    5.  Haiku')
  await deliver(page, { t: 'screen_relay', card_id: cardId, relay: { ...MODEL_RELAY, text: moved, rev: 2 } })
  await expect(dock.getByTestId('relay-option').nth(5)).toHaveAttribute('data-pending', 'false')
  await page.keyboard.press('Enter')
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual(['enter'])
})

test('許可の窓は端末の罫線と英語の決まり文句を出さず、どの幅でも横に溢れず、決める段が見える', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const dock = await 中継を出す(page, cardId, 許可の窓)
  await expect(dock.getByTestId('relay-command')).toContainText('note.md')
  await expect(dock.locator('.decision-btn[data-side="yes"]')).toContainText('許可')
  await expect(dock.locator('.decision-btn[data-side="no"]')).toContainText('拒否')
  for (const [width, height] of [
    [390, 780],
    [420, 780],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height })
    const shown = await dock.evaluate((el) => (el as HTMLElement).innerText)
    for (const 写し of [/│/u, /╌/u, /Do you want to proceed/u, /\bYes\b/u, /\bNo\b/u]) {
      expect(shown).not.toMatch(写し)
    }
    const 縦の柱 = await dock.evaluate(
      (el) =>
        [...el.querySelectorAll('*')]
          .filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && (child.textContent?.trim().length ?? 0) >= 4))
          .map((node) => node.getBoundingClientRect())
          .filter((rect) => rect.width > 1 && rect.width < 32 && rect.height > 48).length,
    )
    expect(縦の柱).toBe(0)
    await 溢れを確かめる(page, dock)
    for (const side of ['yes', 'no']) {
      await expect(dock.locator(`.decision-btn[data-side="${side}"]`)).toBeInViewport({ ratio: 1 })
    }
    await 絵にする(page, `permission-${width}`)
  }
})

test('390px で開いた直後も、選んでいる行が一覧の中に見える', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await showTranscript(page)
  const dock = await 中継を出す(page, cardId, MODEL_RELAY)
  await 一覧の中にある(dock)
  await 操作は1段(dock)
  await 絵にする(page, 'model-390')
})

test('ほかの本物の画面：一覧に読めるものは行に、読めないものは等幅のまま、どちらも溢れない', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  let 時刻 = 100
  for (const [name, 行の数, 題] of [
    ['theme', 8, '見た目のテーマを選ぶ'],
    ['resume', 9, '再開する会話を選ぶ'],
    ['select-effort', 0, '考える深さを選ぶ'],
    ['settings-config', 0, '設定'],
    ['permissions', 0, '許可のきまり'],
    ['memory', 0, '覚えておく指示'],
    ['tasks-empty', 0, '裏で動いている作業'],
    ['mcp', 0, 'MCP サーバー'],
  ] as const) {
    時刻 += 1
    const relay = { text: 本物の画面(name), requested_at: 時刻, rev: 1 }
    const dock = await 中継を出す(page, cardId, relay)
    await deliver(page, { t: 'screen_relay', card_id: cardId, relay })
    await expect(dock.getByTestId('relay-title')).toHaveText(題)
    await expect(dock.getByTestId('relay-option')).toHaveCount(行の数)
    await 溢れを確かめる(page, dock)
    await 絵にする(page, `screen-${name}`)
    if (name === 'resume') await 操作は1段(dock)
    if (name === 'select-effort') {
      await takeRelayKeys(page)
      await dock.getByTestId('relay-level').filter({ hasText: 'xhigh' }).click()
      const 溜まり: string[] = []
      await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual(['right', 'right'])
      await page.setViewportSize({ width: 390, height: 780 })
      await 溢れを確かめる(page, dock)
      const 決める側 = await dock
        .locator('.decision-btn')
        .evaluateAll((nodes) => nodes.map((node) => [node.getBoundingClientRect().top, node.getBoundingClientRect().height]))
      expect(決める側).toHaveLength(2)
      expect(new Set(決める側.map(([top]) => Math.round(top))).size).toBe(1)
      expect(Math.max(...決める側.map(([, height]) => height))).toBeLessThanOrEqual(48)
      await 絵にする(page, 'screen-select-effort-390')
      await page.setViewportSize({ width: 1280, height: 720 })
    }
    if (name === 'mcp') {
      await page.setViewportSize({ width: 390, height: 640 })
      await expect(async () => {
        const [row, body] = await dock.evaluate((el) =>
          ['.relay-line[data-on="true"]', '.decision-body'].map((selector) => {
            const rect = el.querySelector(selector)!.getBoundingClientRect()
            return { top: rect.top, bottom: rect.bottom }
          }),
        )
        expect(row.top).toBeGreaterThanOrEqual(body.top)
        expect(row.bottom).toBeLessThanOrEqual(body.bottom)
      }).toPass({ timeout: 5000 })
      await page.setViewportSize({ width: 1280, height: 720 })
      await takeRelayKeys(page)
      await dock.getByTestId('relay-line').filter({ hasText: 'other-mcp' }).click()
      const 溜まり: string[] = []
      await expect
        .poll(() => 送られたキー(page, 溜まり), 届くまで)
        .toEqual([行の位置つき(本物の画面('mcp'), 'other-mcp')])
    }
    if (name === 'memory') await expect(dock.getByTestId('relay-line')).toHaveCount(0)
    if (name === 'settings-config') {
      await takeRelayKeys(page)
      await dock.getByTestId('relay-line').filter({ hasText: '使い方の助言を出す' }).click()
      const 溜まり: string[] = []
      await expect
        .poll(() => 送られたキー(page, 溜まり), 届くまで)
        .toEqual([行の位置つき(本物の画面('settings-config'), 'Show tips')])
    }
  }
})

test('タブは押すと差の数だけ左右が送られ、カーソルの無い画面は先頭から見せて↓で台の中を送る', async ({ page }) => {
  const cardId = await startSession(page)
  await showTranscript(page)
  const rows = Array.from({ length: 40 }, (_, at) => `  Item ${at + 1}:        value ${at + 1}`)
  const text = ['  Settings  Status   Config   Usage', '', '  Version: 1', ...rows, '', '  ←/→ to switch · esc to close'].join('\n')
  const styled = text.split('\n').map((line, at) =>
    at === 0 ? [{ t: '  Settings  ' }, { t: 'Status', v: true }, { t: '   Config   Usage' }] : [{ t: line }],
  )
  const relay = { text, styled, requested_at: 300, rev: 1 }
  const dock = await 中継を出す(page, cardId, relay)
  const body = dock.locator('.decision-body')
  await expect(dock.getByText('Version: 1')).toBeInViewport()
  await expect(dock.getByTestId('relay-adjust')).toHaveCount(0)
  expect(await body.evaluate((el) => el.scrollTop)).toBe(0)
  await takeRelayKeys(page)
  await dock.getByTestId('relay-title').click()
  await expect(dock.getByTestId('relay-input')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('PageDown')
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(40)
  await 絵にする(page, 'screen-status')
  await dock.getByTestId('relay-tab').filter({ hasText: '使った量' }).click()
  const 溜まり: string[] = []
  await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toEqual(['right', 'right'])
})

test.describe('指で触る端末', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('行を押せる画面にはキーの段を出さず、一覧が5行以上見える。行と左右を押すと送られる', async ({ page }) => {
    const cardId = await startSession(page)
    await showTranscript(page)
    const dock = await 中継を出す(page, cardId, MODEL_RELAY)
    await expect(dock.getByTestId('relay-pad')).toHaveCount(0)
    await 溢れを確かめる(page, dock)
    await 一覧の中にある(dock)
    await 操作は1段(dock)
    await 絵にする(page, 'model-touch-390')
    const 見える行 = await dock.evaluate((el) => {
      const body = el.querySelector('.decision-body')!.getBoundingClientRect()
      return [...el.querySelectorAll('[data-testid="relay-option"]')].filter((row) => {
        const rect = row.getBoundingClientRect()
        return rect.top >= body.top - 1 && rect.bottom <= body.bottom + 1
      }).length
    })
    expect(見える行).toBeGreaterThanOrEqual(5)
    const heights = await dock.locator('button').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(44)
    await takeRelayKeys(page)
    await dock.getByTestId('relay-option').filter({ hasText: 'Fable 5.2' }).tap()
    await dock.locator('[data-key="right"]').tap()
    const 溜まり: string[] = []
    await expect
      .poll(() => 送られたキー(page, 溜まり), 届くまで)
      .toEqual([行の位置つき(MODEL_RELAY.text, '3.  Fable'), 'right'])
  })

  test('探す欄のある画面では、押すと文字を打てる欄へ焦点が入り、打った文字が送られる', async ({ page }) => {
    const cardId = await startSession(page)
    await showTranscript(page)
    let 時刻 = 200
    for (const [name, 押す] of [
      ['resume', '[data-testid="relay-search"]'],
      ['settings-config', '[data-testid="relay-search"]'],
      ['permissions', '[data-key="text:/"]'],
    ] as const) {
      時刻 += 1
      const relay = { text: 本物の画面(name), requested_at: 時刻, rev: 1 }
      const dock = await 中継を出す(page, cardId, relay)
      await deliver(page, { t: 'screen_relay', card_id: cardId, relay })
      await page.waitForTimeout(出たばかりの間)
      await takeRelayKeys(page)
      await dock.locator(押す).first().tap()
      await expect(dock.getByTestId('relay-input')).toBeFocused()
      await page.keyboard.type('a')
      const 溜まり: string[] = []
      await expect.poll(() => 送られたキー(page, 溜まり), 届くまで).toContain('text:a')
    }
  })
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
  await page.getByTestId('screen-relay').locator('.decision-btn[data-side="yes"]').click()
  await expect.poll(async () => (await takeRelayKeys(page)).map((one) => [one.card_id, one.key])).toEqual([[cardId, 'enter']])
})

test('390px：桁のそろった表は折り返さず、台の中で横に送って読める', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await showTranscript(page)
  const text = `Status\n\n  name     file\n  one      /work/${'a'.repeat(120)}.txt\n  two      /work/b.txt\n\n  Esc to cancel`
  const dock = await 中継を出す(page, cardId, { ...RELAY, text })
  const screen = dock.getByTestId('relay-screen')
  await expect(screen).toHaveCSS('white-space', 'pre')
  expect(await screen.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await 溢れを確かめる(page, dock)
  await expect(dock.getByTestId('relay-key')).toHaveCount(1)
})

test('390px：長い一覧でも、選んでいる行と操作のボタンが同時に見える所へ運ばれる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const cardId = await startSession(page)
  await showTranscript(page)
  const rows = Array.from({ length: 40 }, (_, index) => `${index === 33 ? ' ❯' : '  '} ${index + 1}. とても長い選択肢の文言がここに入ります`)
  const text = `Rewind\n${rows.join('\n')}\n\n  Enter to confirm · Esc to cancel`
  const dock = await 中継を出す(page, cardId, { ...RELAY, text })
  await expect(async () => {
    const inside = await dock.evaluate((el) => {
      const row = el.querySelector('[data-testid="relay-option"][data-on="true"]')!.getBoundingClientRect()
      const scroller = el.querySelector('.decision-body')!.getBoundingClientRect()
      return row.top >= scroller.top - 1 && row.bottom <= scroller.bottom + 1
    })
    expect(inside).toBe(true)
  }).toPass({ timeout: 5000 })
  for (const id of ['relay-decide', 'relay-cancel']) {
    await expect(dock.getByTestId(id)).toBeInViewport({ ratio: 1 })
  }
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
  await expect(dock.locator('.decision-btn')).toHaveCount(2)
  const keys = await dock.locator('.decision-btn').evaluateAll((nodes) =>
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
