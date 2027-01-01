/**
 * **押して本当に切り替わる**（`手元の新しい版をGUIだけで効かせる` 設計§7・§9）。
 *
 * # なぜこの土台だけ乗り換えを封じていないのか
 *
 * 他の土台は `AGENTDASHBOARD_VERSION_HANDED_OVER=1` で乗り換えを塞いでいる。塞がないと
 * E2E のサーバが別の実行ファイルへ化けてしまうためだが、**その結果「押して本当に
 * 切り替わる」経路が一度も通っていなかった**。
 *
 * ここでは行き先を**自分の複製**（同じ中身・別の時刻）にしてあるので、化けても同じ
 * ものが同じポートで戻ってくる。時刻だけが違うので「手元が新しい」と判定される——
 * **ソースビルドの機械で `make build` した直後と同じ形**を、実物で作れる。
 *
 * # 何をいちばん確かめたいか
 *
 * **予約を1つも作らずにボタンが出て、押すと本当に入れ替わること。** いまの画面が
 * 役に立っていなかったのは、この1点が成立していなかったためである。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  fireHook,
  openDashboard,
  openSession,
  spawnSession,
  一時の置き場,
  ダッシュボードのPID,
  プロセス表を読める,
  引き取られていない子,
} from './helpers'

/** この土台の記録の置き場所（`playwright.config.ts` の `AGENTDASHBOARD_STATE_DIR`）。 */
const 記録の置き場所 = '.e2e-state/handover-state'

/** 応答の `started_at` を読む。**入れ替わったかは、これが動いたかで見る。** */
async function startedAt(request: {
  get: (url: string) => Promise<{ json: () => Promise<{ started_at: number }> }>
}): Promise<number> {
  const response = await request.get('/api/versions')
  return (await response.json()).started_at
}

test('予約が1つも無いのに、押すボタンが出る', async ({ page }) => {
  await openDashboard(page)
  await page.goto('/settings')

  // **走っている版が「不明」にならない。** 一覧の行から探していたころは、
  // ソースビルドの機械で必ずここへ落ちていた
  await expect(page.getByTestId('versions-running')).not.toHaveText(/不明/)

  // 予約は無い
  await expect(page.getByTestId('versions-picker')).toHaveValue('')
  await expect(page.getByTestId('versions-reservation')).toHaveCount(0)

  // それでも「ディスクに新しい版があります」と押すボタンが出る
  await expect(page.getByTestId('versions-disk-update')).toBeVisible()
  await expect(page.getByTestId('versions-restart')).toBeVisible()
  // 押す前に、何が失われるかが出る
  await expect(page.getByTestId('versions-stranded')).toBeVisible()
})

test('入れる側が置いた版も一覧に並ぶが、消せない', async ({ page }) => {
  await openDashboard(page)
  await page.goto('/settings')

  const list = page.getByTestId('versions-stored')
  await expect(list).toBeVisible()
  // 保管庫の版だけを出していたころは、ビルドした版がどこにも現れなかった
  await expect(page.getByTestId('versions-installed-mark')).toBeVisible()

  // 走ってきた場所なので消させない。**行そのものは出す**（在ることと消せることは別）
  const installedRow = list.locator('li', {
    has: page.getByTestId('versions-installed-mark'),
  })
  await expect(installedRow.getByRole('button', { name: '消す' })).toHaveCount(0)
})

test('押すと本当に入れ替わり、同じ入口で戻ってくる', async ({ page, request }) => {
  await openDashboard(page)

  // **抱えている子が1本も無いと、この検査は何も見ていない**（ゾンビ設計§5-4）。
  // 入れ替えで道連れになる相手を1本作ってから押す
  const 数えられる = プロセス表を読める()
  if (数えられる) {
    await spawnSession(page)
  }
  const pid = 数えられる ? ダッシュボードのPID(記録の置き場所) : 0
  const 入れ替える前のゾンビ = 数えられる ? 引き取られていない子(pid) : 0

  await page.goto('/settings')

  const before = await startedAt(request)

  await page.getByTestId('versions-restart').click()

  // **`started_at` が動いたかで見る。** 押した直後は古いサーバが応答を返し続けるので、
  // 「繋がるか」で待つと入れ替わる前の値を読んでしまう（実測で踏んだ）
  await expect
    .poll(async () => {
      try {
        return await startedAt(request)
      } catch {
        // 入れ替わっている最中は繋がらない瞬間がある
        return before
      }
    }, { timeout: 60_000, intervals: [500] })
    .not.toBe(before)

  // 同じ入口で戻ってきている
  const response = await request.get('/api/me')
  expect(response.ok()).toBe(true)

  // **ブラウザは自分で繋ぎ直す。** 読み込み直しを促す前に、まず線が戻ることを見る
  // ——戻らないなら「押したら画面が死んだ」と同じ体験になる
  await expect(page.getByTestId('connection-status')).toHaveAttribute(
    'data-status',
    'open',
    { timeout: 30_000 },
  )

  if (!数えられる) {
    return
  }
  // **`exec` なので PID は変わらない。** 変わっていたら入れ替えではなく起こし直しで、
  // 以降の突き合わせは別のプロセスを見ていることになる
  expect(ダッシュボードのPID(記録の置き場所)).toBe(pid)
  // **ここがこのイシューの本丸。** 入れ替えは抱えている子を道連れにするが、
  // 落とす前に引き取っていれば、引き取られていない子は1体も増えない
  await expect
    .poll(() => 引き取られていない子(pid), { timeout: 15_000, intervals: [200] })
    .toBe(入れ替える前のゾンビ)
})

/** 作業中・確認待ちの2枚を作り、止めてから戻ってきた画面に「動いている」「確認待ち」「エラー」が残らないこと。 */
async function 止まった後の見え方(page: Page, 止めて起こす: () => Promise<void>) {
  await openDashboard(page)
  const 二枚: { 小窓: Locator; 列の行: Locator }[] = []
  for (const [前置き, 印, 合図] of [
    ['adash-stopped-run-', 'running', ''],
    ['adash-stopped-ask-', 'ask', '{"notification_type":"permission_prompt"}'],
  ] as const) {
    const 置き場 = 一時の置き場(前置き)
    await page.goto('/')
    const カード = await spawnSession(page, 置き場)
    const cardId = await カード.getAttribute('data-card-id')
    await openSession(page, カード)
    await fireHook(page, 'UserPromptSubmit')
    if (合図) await fireHook(page, 'Notification', 合図)
    await page.goto('/')
    const 小窓 = page.locator(`[data-testid="tile-shell"][data-card-id="${cardId}"]`)
    const 列の行 = page
      .getByTestId('pjt-tabs')
      .getByTestId('pjt-tab')
      .filter({ hasText: path.basename(置き場) })
    // 止める前は、本当に動いている・本当に待っている
    await expect(列の行).toHaveAttribute('data-state', 印)
    二枚.push({ 小窓, 列の行 })
  }
  await expect(二枚[0]!.小窓.getByTestId('tile-run')).toBeVisible()
  await expect(二枚[1]!.小窓.getByTestId('tile-sticker')).toBeVisible()

  await 止めて起こす()
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
    timeout: 30_000,
  })

  for (const 読み直す of [false, true]) {
    if (読み直す) await page.reload()
    for (const { 小窓, 列の行 } of 二枚) {
      await expect(小窓.getByTestId('tile-zzz')).toBeVisible()
      await expect(小窓.getByTestId('tile-run')).toHaveCount(0)
      await expect(小窓.getByTestId('tile-sticker')).toHaveCount(0)
      await expect(列の行).toHaveCount(1)
      await expect(列の行).not.toHaveAttribute('data-state', /./)
    }
  }
  await expect(二枚[0]!.小窓.getByTestId('disconnected-badge')).toHaveAttribute(
    'data-tip',
    '作業中のまま止まりました',
  )
  // 道連れにする相手が居ないので、もう一度入れ替えても失う物は無い
  expect((await (await page.request.get('/api/versions')).json()).stranded_cards).toBe(0)
}

test('作業中に入れ替えると、止まったセッションを動いているともエラーとも出さない', async ({ page, request }) => {
  await 止まった後の見え方(page, async () => {
    const before = await startedAt(request)
    expect((await request.post('/api/versions/restart')).ok()).toBe(true)
    await expect
      .poll(() => startedAt(request).catch(() => before), { timeout: 60_000, intervals: [500] })
      .not.toBe(before)
  })
})

test.describe('急に落ちたとき', () => {
  // 落とす相手は、この試験だけが使うもう1つのダッシュボード。土台の方を落とすと後の試験が全部落ちる
  const PORT = 4172
  test.use({ baseURL: `http://127.0.0.1:${PORT}` })

  const 根 = path.resolve(import.meta.dirname, '../..')
  const 記録 = '.e2e-state/crash-state'
  let 走っている: ChildProcess | null = null

  async function 起こす() {
    走っている = spawn(path.join(根, 'server/target/debug/agentdashboard'), ['--config', 'e2e/config.toml'], {
      cwd: path.join(根, 'web'),
      env: {
        ...process.env,
        AGENTDASHBOARD_CLAUDE_BIN: path.join(根, 'server/target/debug/fake-claude'),
        AGENTDASHBOARD_PORT: String(PORT),
        AGENTDASHBOARD_STATE_DIR: 記録,
        AGENTDASHBOARD_CLAUDE_SETTINGS_PATH: `${記録}/claude-settings.json`,
        AGENTDASHBOARD_CLAUDE_HOME: '.e2e-state/claude-home',
        AGENTDASHBOARD_VERSION_HANDED_OVER: '1',
        AGENTDASHBOARD_VERSION_SUPPORTED: '0',
        AGENTDASHBOARD_OPEN_IN: 'off',
      },
      stdio: 'ignore',
    })
    await expect
      .poll(() => fetch(`http://127.0.0.1:${PORT}/api/versions`).then((got) => got.ok, () => false), { timeout: 30_000 })
      .toBe(true)
  }

  async function 急に落とす() {
    const 相手 = 走っている
    走っている = null
    if (!相手 || 相手.exitCode !== null) return
    const 落ちた = once(相手, 'exit')
    相手.kill('SIGKILL')
    await 落ちた
  }

  test.beforeEach(async () => {
    fs.rmSync(path.join(根, 'web', 記録), { recursive: true, force: true })
    await 起こす()
  })
  test.afterEach(急に落とす)

  test('作業中に急に落ちても、起こし直した画面に動いているとも確認待ちとも出さない', async ({ page }) => {
    await 止まった後の見え方(page, async () => {
      await 急に落とす()
      await 起こす()
    })
  })
})
