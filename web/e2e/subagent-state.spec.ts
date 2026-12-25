import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  expectTerminalToContain,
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

const 届くまで = { timeout: 60_000 }
const 撮影先 = shotPath('subagent-state')
const 埋める行 = 2200

const 動いている = 'a0000000000000001'
const 止められた = 'a0000000000000002'
const 落ちた一人目 = 'a0000000000000003'
const 落ちた二人目 = 'a0000000000000004'
const 途中で終わった = 'a0000000000000005'
const 入れ子 = 'a0000000000000006'

const 始まり = Date.now() - 3 * 3600_000
const 共通 = {
  sessionId: '00000000-0000-4000-8000-0000000000ee',
  version: '2.1.220',
  userType: 'external',
  entrypoint: 'sdk-cli',
  cwd: '/work/sample',
  gitBranch: 'HEAD',
}

let 通し = 0
function 列(秒: () => number, extra: object = {}) {
  const lines: object[] = []
  let 前: string | null = null
  const 足す = (type: 'user' | 'assistant', content: unknown, more: object = {}) => {
    通し += 1
    const uuid = `dddddddd-0000-4000-8000-${String(通し).padStart(12, '0')}`
    lines.push({
      type,
      uuid,
      parentUuid: 前,
      isSidechain: false,
      ...共通,
      timestamp: new Date(始まり + 秒() * 1000).toISOString(),
      message: { role: type, content },
      ...extra,
      ...more,
    })
    前 = uuid
  }
  return { lines, 足す, 書く: (path: string) => writeFileSync(path, lines.map((one) => JSON.stringify(one)).join('\n') + '\n') }
}

const 起動の文 = (id: string) => `Async agent launched successfully.\nagentId: ${id} (internal ID)`
const 知らせ = (ids: string[], status: string) =>
  `<task-notification>\n${ids.map((id) => `<task-id>${id}</task-id>`).join('\n')}\n<status>${status}</status>\n<summary>見本</summary>\n</task-notification>`

function 見本を作る() {
  const 置き場 = 一時の置き場('agentdashboard-subagent-state-')
  const 本体 = join(置き場, 'session.jsonl')
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })

  let 今 = 0
  const 親 = 列(() => (今 += 1))
  const 起こす = (id: string, 名前: string) => {
    親.足す('assistant', [{ type: 'tool_use', id: `toolu_${id}`, name: 'Agent', input: { description: 名前, prompt: `${名前}の指示`, run_in_background: true } }])
    親.足す('user', [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: [{ type: 'text', text: 起動の文(id) }] }], {
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: id, description: 名前, prompt: `${名前}の指示` },
    })
  }
  親.足す('user', '手分けして調べてください', { origin: { kind: 'human' } })
  起こす(動いている, 'まだ動いている相手')
  起こす(止められた, '途中で止めた相手')
  起こす(落ちた一人目, '前の回に落ちた一人目')
  起こす(落ちた二人目, '前の回に落ちた二人目')
  起こす(途中で終わった, '作業の途中に終わった相手')
  今 = 600
  親.足す('user', 知らせ([止められた], 'killed'), { origin: { kind: 'task-notification' } })
  親.足す('user', 知らせ([落ちた一人目, 落ちた二人目], 'stopped'), { origin: { kind: 'task-notification' } })
  通し += 1
  親.lines.push({
    type: 'attachment',
    uuid: `dddddddd-0000-4000-8000-${String(通し).padStart(12, '0')}`,
    parentUuid: null,
    isSidechain: false,
    ...共通,
    timestamp: new Date(始まり + 700_000).toISOString(),
    attachment: { type: 'queued_command', prompt: 知らせ([途中で終わった], 'completed'), commandMode: 'task-notification', origin: { kind: 'task-notification' } },
  })
  今 = 800
  for (let i = 0; i < 埋める行; i += 1) {
    親.足す('assistant', [{ type: 'text', text: `経過の行 ${i}` }])
  }
  親.足す('assistant', [{ type: 'text', text: '最後の行です' }])
  親.書く(本体)

  const 子を書く = (id: string, 名前: string, meta: object, 中身: (足す: ReturnType<typeof 列>['足す']) => void, 秒: number) => {
    let 時 = 秒
    const 子 = 列(() => (時 += 1), { isSidechain: true, agentId: id })
    子.足す('user', `${名前}の指示`)
    中身(子.足す)
    子.書く(join(子の置き場, `agent-${id}.jsonl`))
    writeFileSync(join(子の置き場, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1, toolUseId: `toolu_${id}`, ...meta }))
  }
  const 読む = (足す: ReturnType<typeof 列>['足す'], id: string) => {
    足す('assistant', [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/work/sample/a.ts' } }])
    足す('user', [{ type: 'tool_result', tool_use_id: id, content: '1' }])
  }
  子を書く(動いている, 'まだ動いている相手', {}, (足す) => {
    足す('assistant', [{ type: 'text', text: '古い相手の最初の報告です' }])
    読む(足す, 'toolu_r1')
    読む(足す, 'toolu_r2')
    足す('assistant', [{ type: 'text', text: '続けて、もう1体に頼みます' }])
    足す('assistant', [{ type: 'tool_use', id: `toolu_${入れ子}`, name: 'Agent', input: { description: '入れ子で動いている相手', prompt: '入れ子で動いている相手の指示' } }])
    足す('user', [{ type: 'tool_result', tool_use_id: `toolu_${入れ子}`, content: [{ type: 'text', text: 起動の文(入れ子) }] }])
  }, 20)
  子を書く(入れ子, '入れ子で動いている相手', { spawnDepth: 2, parentAgentId: 動いている }, (足す) => 読む(足す, 'toolu_n1'), 40)
  for (const id of [止められた, 落ちた一人目, 落ちた二人目, 途中で終わった]) {
    子を書く(id, '終わった相手', {}, (足す) => 読む(足す, `toolu_x${id}`), 30)
  }
  return {
    本体,
    続きの知らせを作る: (ids: string[], status: string) => {
      const 続き = join(置き場, 'more.jsonl')
      通し += 1
      writeFileSync(
        続き,
        readFileSync(本体, 'utf8') + JSON.stringify({
          type: 'user',
          uuid: `dddddddd-0000-4000-8000-${String(通し).padStart(12, '0')}`,
          parentUuid: null,
          isSidechain: false,
          ...共通,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: 知らせ(ids, status) },
          origin: { kind: 'task-notification' },
        }) + '\n',
      )
      return 続き
    },
  }
}

const 行 = (page: Page, 名前: string) => page.getByTestId('subagent-picker').getByRole('button', { name: new RegExp(`^\\S+\\s+${名前}`) })

async function 状態が合う(page: Page) {
  const 期待: [string, string][] = [
    ['まだ動いている相手', '実行中'],
    ['入れ子で動いている相手', '実行中'],
    ['途中で止めた相手', '停止'],
    ['前の回に落ちた一人目', '停止'],
    ['前の回に落ちた二人目', '停止'],
    ['作業の途中に終わった相手', '完了'],
  ]
  for (const [名前, 状態] of 期待) {
    await expect(行(page, 名前).getByTestId('subagent-state'), 名前).toContainText(状態, 届くまで)
  }
}

async function 溢れない(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
}

test.afterEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

for (const { 幅, 高さ } of [
  { 幅: 1280, 高さ: 800 },
  { 幅: 390, 高さ: 844 },
]) {
  test(`長い会話の最初に起こした相手も、一覧に正しい状態で出て、中身が読め、カードの札の数も合う（${幅}px）`, async ({ page }) => {
    test.setTimeout(240_000)
    mkdirSync(撮影先, { recursive: true })
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    await showTerminal(page)
    await fireHook(page, 'SessionStart')
    const 見本 = 見本を作る()
    await writeTranscript(page, 見本.本体)
    await showTranscript(page)
    await expect(page.getByTestId('transcript-tree').first().getByText('最後の行です')).toBeVisible(届くまで)

    await page.reload()
    await page.setViewportSize({ width: 幅, height: 高さ })
    await showTranscript(page)
    await expect(page.getByTestId('transcript-tree').first().getByText('最後の行です')).toBeVisible(届くまで)
    const 入口 = page.getByTestId('subagent-toggle')
    await expect(入口).toContainText('2', 届くまで)
    await page.goto('/')
    const 札 = page.getByTestId('session-tile').first().getByTestId('subagent-badge')
    await expect(札).toHaveText('サブエージェント 2', 届くまで)
    await openSession(page, page.getByTestId('session-tile').first())
    await showTranscript(page)

    await 入口.click()
    await expect(page.getByTestId('subagent-picker').getByTestId('subagent-entry')).toHaveCount(6, 届くまで)
    await 状態が合う(page)
    await expect(行(page, '入れ子で動いている相手')).toContainText('「まだ動いている相手」の中')
    await 溢れない(page)
    await page.screenshot({ path: join(撮影先, `一覧-${幅}.png`) })

    await 行(page, 'まだ動いている相手').click()
    const 中身 = page.getByTestId('subagent-viewer')
    await expect(中身.getByTestId('subagent-prompt')).toContainText('まだ動いている相手の指示', 届くまで)
    await 中身.getByRole('button', { name: /を開く$/ }).first().click()
    await expect(中身.getByText('古い相手の最初の報告です')).toBeVisible(届くまで)
    await expect(中身.getByText('続けて、もう1体に頼みます')).toBeVisible()
    await 溢れない(page)
    await page.screenshot({ path: join(撮影先, `中身-${幅}.png`) })
    await 中身.getByTestId('subagent-back').click()

    await page.setViewportSize({ width: 1280, height: 高さ })
    await showTerminal(page)
    await writeTranscript(page, 見本.続きの知らせを作る([入れ子, 動いている], 'completed'))
    await expectTerminalToContain(page, '[fake-claude] jsonl-appended: 1')
    await showTranscript(page)
    await page.setViewportSize({ width: 幅, height: 高さ })
    await 入口.click()
    await expect(行(page, 'まだ動いている相手').getByTestId('subagent-state')).toContainText('完了', 届くまで)
    await expect(行(page, '入れ子で動いている相手').getByTestId('subagent-state')).toContainText('完了', 届くまで)
    await expect(入口).not.toContainText(/\d/)
    await page.goto('/')
    await expect(page.getByTestId('session-tile').first()).toBeVisible()
    await expect(札).toHaveCount(0)
  })
}
