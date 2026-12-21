import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { archiveAll, fireHook, openDashboard, openSession, showTerminal, showTranscript, spawnSession, writeTranscript } from './helpers'

const 撮影先 = '/home/osuim/.cache/AgentDashboard-work/ops-info-row'
const 届くまで = { timeout: 30_000 }
const 走っている数 = 12
const 入口 = ['history-search-toggle', 'changed-files-toggle', 'subagent-toggle']

test.afterEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await archiveAll(page)
})

function 走っている見本(): string {
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-ops-info-'))
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })
  const 共通 = {
    sessionId: '00000000-0000-4000-8000-0000000000dd',
    version: '2.1.220',
    userType: 'external',
    entrypoint: 'sdk-cli',
    cwd: '/work/sample',
    gitBranch: 'HEAD',
    timestamp: '2026-12-20T01:00:00.000Z',
  }
  const uuid = (n: number) => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
  const 親: object[] = [
    { type: 'user', uuid: uuid(0), parentUuid: null, isSidechain: false, ...共通, message: { role: 'user', content: '手分けして' }, origin: { kind: 'human' } },
  ]
  for (let i = 1; i <= 走っている数; i += 1) {
    const agentId = `b1b2c3d4e5f6a7${String(i).padStart(3, '0')}`
    const toolUseId = `toolu_r${i}`
    親.push({
      type: 'assistant',
      uuid: uuid(i),
      parentUuid: uuid(i - 1),
      isSidechain: false,
      ...共通,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: `係${i}`, prompt: '調べて' } }] },
    })
    writeFileSync(
      join(子の置き場, `agent-${agentId}.jsonl`),
      JSON.stringify({ type: 'user', uuid: uuid(100 + i), parentUuid: null, isSidechain: true, agentId, ...共通, message: { role: 'user', content: '調べて' } }) + '\n',
    )
    writeFileSync(
      join(子の置き場, `agent-${agentId}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', description: `係${i}`, toolUseId, spawnDepth: 1 }),
    )
  }
  const 見本 = join(置き場, 'session.jsonl')
  writeFileSync(見本, 親.map((one) => JSON.stringify(one)).join('\n') + '\n')
  return 見本
}

async function 始める(page: Page) {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 走っている見本())
  await showTranscript(page)
  await expect(page.getByTestId('subagent-running-count')).toHaveText(String(走っている数), 届くまで)
}

async function 確かめる(page: Page, 区画: Locator) {
  await expect(page.getByTestId('toast')).toHaveCount(0, 届くまで)
  const 箱 = async (id: string) => (await 区画.getByTestId(id).boundingBox())!
  const 電源 = await 箱('power-card')
  const 列 = await 箱('session-ops')
  for (const id of 入口) {
    const b = await 箱(id)
    expect(b.y, `${id} は1行目より下`).toBeGreaterThanOrEqual(電源.y + 電源.height)
    expect(b.x + b.width, `${id} が列からはみ出さない`).toBeLessThanOrEqual(列.x + 列.width + 0.5)
    expect(b.height).toBeCloseTo(28, 0)
  }
  const 見え方 = await 区画.getByTestId('subagent-running-count').evaluate((札) => {
    const 器 = 札.closest('button')!.getBoundingClientRect()
    const 印 = 札.closest('button')!.querySelector('svg')!.getBoundingClientRect()
    const r = 札.getBoundingClientRect()
    const 点 = [
      [r.left + 3, r.top + 3],
      [r.right - 3, r.top + 3],
      [r.left + 3, r.bottom - 3],
      [r.right - 3, r.bottom - 3],
    ]
    return {
      器の中: r.top >= 器.top && r.bottom <= 器.bottom && r.left >= 器.left && r.right <= 器.right,
      印と重ならない: r.left >= 印.right,
      四隅が見える: 点.every(([x, y]) => document.elementFromPoint(x!, y!)?.closest('button')?.contains(札)),
      文字が収まる: 札.scrollWidth <= 札.clientWidth && 札.scrollHeight <= 札.clientHeight,
    }
  })
  expect(見え方).toEqual({ 器の中: true, 印と重ならない: true, 四隅が見える: true, 文字が収まる: true })
  for (const n of ['1', '2']) {
    const 溢れ = await 区画.locator(`[data-testid="session-ops"] [data-row="${n}"]`).evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(溢れ, `${n}行目が溢れない`).toBeLessThanOrEqual(0)
  }
}

async function 撮る(page: Page, 区画: Locator, 名前: string) {
  mkdirSync(撮影先, { recursive: true })
  await page.mouse.move(0, 0)
  await 区画.getByTestId('session-ops').screenshot({ path: join(撮影先, `${名前}.png`) })
}

test('情報を見る3つの入口は下の段に並び、走っている数が2桁でも欠けずに読める（単独・狭い画面・横並び）', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await 始める(page)
  const 区画 = page.getByTestId('session-view').first()
  for (const 幅 of [1280, 768, 640, 390]) {
    await page.setViewportSize({ width: 幅, height: 800 })
    await 確かめる(page, 区画)
    await 撮る(page, 区画, `solo-${幅}`)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByTestId('zoom-toggle').click()
  await expect(page).toHaveURL(/\/p\//)
  await expect(区画.getByTestId('subagent-running-count')).toHaveText(String(走っている数), 届くまで)
  await 確かめる(page, 区画)
  await 撮る(page, 区画, 'side-by-side')
})
