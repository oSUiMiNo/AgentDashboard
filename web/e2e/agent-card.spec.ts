import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  writeTranscript,
  一時の置き場,
} from './helpers'

const 届くまで = { timeout: 30_000 }
const 撮影先 = shotPath('agent-card')
const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000cc', version: '2.1.220', userType: 'external', entrypoint: 'sdk-cli', cwd: '/work/sample', gitBranch: 'HEAD' }

const 動いている = 'a1000000000000001'
const 終わった = 'a1000000000000002'
const 入れ子 = 'a1000000000000003'

test.afterEach(async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) < 640) await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

async function 撮る(page: Page, name: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.mouse.move(1, 1)
  await page.screenshot({ path: join(撮影先, `${name}.png`) })
}

let n = 0
function 列(extra: object, 始まり: number) {
  const lines: string[] = []
  let 前: string | null = null
  const 足す = (type: 'user' | 'assistant', content: unknown, more: object = {}) => {
    n += 1
    const uuid = `cccccccc-0000-4000-8000-${String(n).padStart(12, '0')}`
    lines.push(JSON.stringify({ type, uuid, parentUuid: 前, ...共通, timestamp: new Date(始まり + n * 1000).toISOString(), message: { role: type, content, ...(type === 'assistant' ? { model: 'claude-haiku-5-5' } : {}) }, ...extra, ...more }))
    前 = uuid
  }
  const 読む = (id: string, file: string) => {
    足す('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }])
    足す('user', [{ type: 'tool_result', tool_use_id: id, content: '1' }])
  }
  const 返す = (text: string) => 足す('assistant', [{ type: 'text', text }])
  return { lines, 足す, 読む, 返す }
}

interface 見本の形 { 長い?: boolean; 入れ子も?: boolean; 二体?: boolean }

function 見本を作る({ 長い = true, 入れ子も = false, 二体 = false }: 見本の形) {
  const 置き場 = 一時の置き場('agentdashboard-agent-card-')
  const 本体 = join(置き場, 'session.jsonl')
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })
  const 始まり = Date.now() - 1800_000
  const 親 = 列({ isSidechain: false }, 始まり)
  const 子を書く = (id: string, 名前: string, 中身: (子: ReturnType<typeof 列>) => void, meta: object = {}) => {
    const 子 = 列({ isSidechain: true, agentId: id }, 始まり)
    子.足す('user', `${名前}の指示です。\n対象は web/src の下の全部です。\n見つけた物は、ファイルの道と行の番号を添えて報告してください。`)
    中身(子)
    writeFileSync(join(子の置き場, `agent-${id}.jsonl`), 子.lines.join('\n') + '\n')
    writeFileSync(join(子の置き場, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', toolUseId: `toolu_${id}`, spawnDepth: 1, ...meta }))
  }
  const 起こす = (id: string, 名前: string) =>
    ({ type: 'tool_use', id: `toolu_${id}`, name: 'Agent', input: { description: 名前, effort: 'xhigh', model: 'haiku', prompt: `${名前}の指示です。\n合言葉は「むらさき」です。`, run_in_background: true } })
  const 起動の結果 = (at: ReturnType<typeof 列>, id: string, 名前: string) =>
    at.足す('user', [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${id} (internal ID)` }] }], {
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: id, description: 名前, prompt: `${名前}の指示です。`, outputFile: '/work/sample/out.txt', canReadOutputFile: true },
    })
  親.足す('user', '手分けして調べてください', { origin: { kind: 'human' } })
  親.返す('調べる係を起こします。')
  if (二体) {
    親.足す('assistant', [起こす(動いている, '部品を洗い出す'), 起こす(終わった, '短い確かめ')])
    起動の結果(親, 動いている, '部品を洗い出す')
    起動の結果(親, 終わった, '短い確かめ')
    子を書く(終わった, '短い確かめ', (子) => 子.返す('確かめました。問題はありません。'))
  } else {
    親.足す('assistant', [起こす(動いている, '部品を洗い出す')])
    起動の結果(親, 動いている, '部品を洗い出す')
  }
  子を書く(動いている, '部品を洗い出す', (子) => {
    if (長い) {
      for (let i = 1; i <= 6; i += 1) {
        子.返す(`途中の報告 ${i} です。区画の幅が変わると、中身の並びが変わります。`)
        子.読む(`toolu_r${i}`, `/work/sample/item-${i}.ts`)
      }
      if (入れ子も) {
        子.足す('assistant', [起こす(入れ子, '入れ子の係')])
        起動の結果(子, 入れ子, '入れ子の係')
      }
      子.返す(['ここまでの結果をまとめます。', ...Array.from({ length: 12 }, (_, i) => `${i + 1} 段落目です。呼び出している所と、直す順番の理由を書きます。`), '最後の段落です。'].join('\n\n'))
    } else {
      子.返す('1つだけ見つかりました。')
    }
  })
  if (入れ子も) 子を書く(入れ子, '入れ子の係', (子) => { 子.返す('入れ子の中の返答です。') }, { spawnDepth: 2, parentAgentId: 動いている })
  writeFileSync(本体, 親.lines.join('\n') + '\n')
  return 本体
}

async function 開く(page: Page, 形: 見本の形 = {}) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const card = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await fireHook(page, 'UserPromptSubmit')
  await writeTranscript(page, 見本を作る(形))
  await showTranscript(page)
  await expect(page.locator('[data-kind="activity"]').first()).toBeVisible(届くまで)
  return card
}

async function 子の記録へ足す(page: Page, card: string, id: string, text: string) {
  const sessions = (await (await page.request.get('/api/sessions')).json()) as { card_id: string; claude_session_id: string }[]
  const session = sessions.find((one) => one.card_id === card)!.claude_session_id
  const 子 = 列({ isSidechain: true, agentId: id }, Date.now())
  子.返す(text)
  appendFileSync(join(tmpdir(), 'fake-claude', session, 'subagents', `agent-${id}.jsonl`), 子.lines.join('\n') + '\n')
}

const まとめ行 = (page: Page) => page.locator('[data-kind="activity"]').first().getByRole('button').first()
const 面 = (page: Page | Locator) => page.getByTestId('agent-pane').first()
const 送る箱 = (pane: Locator) => pane.locator('[data-fold-scroll]').first()
const 量 = (box: Locator) => box.evaluate((el) => ({ top: Math.round(el.scrollTop), 全体: el.scrollHeight, 見える: el.clientHeight }))
const 下の残り = async (box: Locator) => { const 今 = await 量(box); return 今.全体 - 今.見える - 今.top }
const 見えている高さ = (page: Page) => page.getByTestId('transcript-tree').first().evaluate((box) =>
  box.clientHeight - parseFloat(box.style.getPropertyValue('--top-inset')) - parseFloat(getComputedStyle(box).paddingBottom))

async function 落ち着く(page: Page) {
  let 前 = ''
  await expect.poll(async () => {
    const 今 = JSON.stringify(await 面(page).boundingBox())
    const 同じ = 今 === 前
    前 = 今
    return 同じ
  }, { ...届くまで, intervals: [200] }).toBe(true)
}

test('まとめ行を開くと、サブエージェントの会話が上に、いつも開いた形で出て、入力と結果はその下の1行に畳まれている', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await 開く(page)
  await まとめ行(page).click()
  const pane = 面(page)
  await expect(pane).toBeVisible(届くまで)
  await 落ち着く(page)
  const 見出し = page.locator('[data-testid="transcript-row"][data-kind="subagent"]').first()
  await expect(見出し).toHaveAttribute('data-expandable', 'false')
  const 詳しく = page.locator('[data-testid="transcript-row"][data-kind="agent-detail"]')
  await expect(詳しく).toHaveAttribute('data-expanded', 'false')
  const [上, 中, 下] = [(await 見出し.boundingBox())!, (await pane.boundingBox())!, (await 詳しく.boundingBox())!]
  expect(上.y + 上.height).toBeLessThanOrEqual(中.y + 1)
  expect(中.y + 中.height).toBeLessThanOrEqual(下.y + 1)
  await expect(pane.getByText('最後の段落です。')).toBeInViewport()
  await expect(page.getByTestId('copy-tool-input')).toHaveCount(0)
  await 撮る(page, 'open-1400')

  const 外の箱 = page.locator('[data-fold-body] [data-fold-scroll]').first()
  expect(await 下の残り(外の箱), 'カードは二重に送る形にならない').toBeLessThanOrEqual(1)
  const カード = (await page.locator('[data-fold-plane="outer"]').first().boundingBox())!
  expect(カード.height).toBeLessThanOrEqual((await 見えている高さ(page)) * 2 / 3 + 1)
  expect((await 量(送る箱(pane))).全体).toBeGreaterThan((await 量(送る箱(pane))).見える + 100)
  expect(await 下の残り(送る箱(pane)), '最新から見せる').toBeLessThanOrEqual(2)

  await 詳しく.getByRole('button').first().click()
  await expect(page.getByTestId('copy-tool-input')).toBeVisible()
  await expect(page.getByTestId('copy-tool-result')).toHaveCount(1)
  await expect(page.getByTestId('copy-tool-result'), '開いた中身が見える所まで寄る').toBeInViewport()
  await 撮る(page, 'detail-1400')
  await 詳しく.getByRole('button').first().click()
  await expect(page.getByTestId('copy-tool-input')).toHaveCount(0)
  await expect(pane).toBeVisible()
})

test('サブエージェントの会話は、末尾を見ている間は新しい行を追い、上を読んでいる間は動かさない', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  const card = await 開く(page)
  await まとめ行(page).click()
  const pane = 面(page)
  await expect(pane).toBeVisible(届くまで)
  await 落ち着く(page)
  // 開いた直後に末尾へ保つ間（約0.5秒）が過ぎてから足す。早いと、行を追う処理が無くても通る
  await page.waitForTimeout(1500)
  await 子の記録へ足す(page, card, 動いている, 'あとから届いた返答 A です。')
  await expect(pane.getByText('あとから届いた返答 A です。')).toBeInViewport(届くまで)
  await expect.poll(async () => 下の残り(送る箱(pane))).toBeLessThanOrEqual(2)

  await 送る箱(pane).hover()
  await page.mouse.wheel(0, -260)
  await expect.poll(async () => 下の残り(送る箱(pane))).toBeGreaterThan(150)
  await page.waitForTimeout(400)
  const 読んでいる行 = pane.getByText('8 段落目です。', { exact: false }).first()
  await expect(読んでいる行).toBeInViewport()
  const 前 = (await 読んでいる行.boundingBox())!.y
  const 前の全体 = (await 量(送る箱(pane))).全体
  await 子の記録へ足す(page, card, 動いている, 'あとから届いた返答 B です。')
  await expect.poll(async () => (await 量(送る箱(pane))).全体, 届くまで).toBeGreaterThan(前の全体 + 10)
  await page.waitForTimeout(800)
  await expect(pane.getByText('あとから届いた返答 B です。')).not.toBeInViewport()
  expect(Math.abs((await 読んでいる行.boundingBox())!.y - 前)).toBeLessThanOrEqual(2)
})

test('短いサブエージェントの会話は、中身の高さだけを使い、中で送らない', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await 開く(page, { 長い: false })
  await まとめ行(page).click()
  await expect(面(page).getByText('1つだけ見つかりました。')).toBeVisible(届くまで)
  await 落ち着く(page)
  const 中 = await 量(送る箱(面(page)))
  expect(中.全体).toBeLessThanOrEqual(中.見える)
  await 撮る(page, 'short-1400')
})

test('2体を並べて起こした時は、見出しごとに開け閉めでき、開いた物だけが会話を見せる', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await 開く(page, { 二体: true })
  await まとめ行(page).click()
  const 呼び出し = page.locator('[data-testid="transcript-row"][data-kind="tool_call"]')
  await expect(呼び出し).toHaveCount(2, 届くまで)
  await expect(page.getByTestId('agent-pane')).toHaveCount(0)
  await 呼び出し.nth(1).getByRole('button').first().click()
  await expect(page.getByTestId('agent-pane')).toHaveCount(1)
  await expect(面(page).getByText('確かめました。問題はありません。')).toBeVisible()
  await 呼び出し.nth(0).getByRole('button').first().click()
  await expect(page.getByTestId('agent-pane')).toHaveCount(2)
  await 落ち着く(page)
  await 撮る(page, 'two-1400')
})

test('サブエージェントの中から起こした係の会話も、同じ形の面の中に出る', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await 開く(page, { 入れ子も: true })
  await まとめ行(page).click()
  const pane = 面(page)
  await expect(pane).toBeVisible(届くまで)
  await 送る箱(pane).evaluate((el) => { el.scrollTop = 0 })
  const 閉じた = pane.locator(':is([data-kind="fold"], [data-kind="activity"], [data-kind="subagent"])[data-expanded="false"]')
  for (let i = 0; i < 12 && (await page.getByTestId('agent-pane').count()) < 2; i += 1) {
    if ((await 閉じた.count()) === 0) break
    await 閉じた.first().getByRole('button').first().click()
    await page.waitForTimeout(250)
  }
  await pane.locator('[data-kind="tool_call"][data-expanded="false"]').filter({ hasText: '入れ子の係' }).getByRole('button').first().click()
  await expect(page.getByTestId('agent-pane')).toHaveCount(2)
  await expect(page.getByTestId('agent-pane').nth(1).getByText('入れ子の中の返答です。')).toBeVisible()
  await page.getByTestId('agent-pane').nth(1).evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(300)
  await 撮る(page, 'nested-1400')
})

test('検索は、サブエージェントの会話の上のほうの言葉にも、畳んである入力の言葉にも届く', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await 開く(page)
  await page.getByTestId('history-search-toggle').click()
  const 欄 = page.getByTestId('history-search-input')
  await 欄.fill('途中の報告 2')
  await expect(page.getByTestId('agent-pane').getByText('途中の報告 2 です。', { exact: false }).first()).toBeInViewport(届くまで)
  await 欄.fill('むらさき')
  await expect(page.locator('[data-kind="agent-detail"]').getByText('むらさき', { exact: false }).first()).toBeInViewport(届くまで)
  await 撮る(page, 'search-1400')
})

test('スマホの幅でも、サブエージェントの会話と下の1行が、カードからも画面からもはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await 開く(page)
  await まとめ行(page).click()
  const pane = 面(page)
  await expect(pane).toBeVisible(届くまで)
  await 落ち着く(page)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  const カード = (await page.locator('[data-fold-plane="outer"]').first().boundingBox())!
  const 箱 = (await pane.boundingBox())!
  expect(箱.x).toBeGreaterThanOrEqual(カード.x)
  expect(箱.x + 箱.width).toBeLessThanOrEqual(カード.x + カード.width)
  expect(箱.height).toBeGreaterThanOrEqual(140)
  await 撮る(page, 'open-390')
})
