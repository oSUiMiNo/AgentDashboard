import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { fireHook, openDashboard, openSession, showTerminal, showTranscript, spawnSession, writeTranscript } from './helpers'

export const 届くまで = { timeout: 30_000 }
export const 探す語 = 'ほたる'
export const 当たりの数 = 5

export function 見本を作る(): string {
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-history-'))
  const 見本 = join(置き場, 'session.jsonl')
  const 子の置き場 = join(置き場, 'session', 'subagents')
  mkdirSync(子の置き場, { recursive: true })
  const sessionId = '00000000-0000-4000-8000-0000000000cc'
  const agentId = 'a1b2c3d4e5f6a7b8c'
  const 共通 = { sessionId, version: '2.1.220', userType: 'external', entrypoint: 'sdk-cli', cwd: '/work/sample', gitBranch: 'HEAD' }
  let n = 0
  const uuid = () => {
    n += 1
    return `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`
  }
  const 時刻 = () => `2026-12-20T01:00:${String(n).padStart(2, '0')}.000Z`

  const 親: object[] = []
  let 親の前: string | null = null
  const 親へ = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
    const id = uuid()
    親.push({ type, uuid: id, parentUuid: 親の前, isSidechain: false, ...共通, timestamp: 時刻(), message, ...extra })
    親の前 = id
  }
  const 親の呼び出し = (id: string, name: string, input: object, result: unknown, toolUseResult?: object, isError = false) => {
    親へ('assistant', { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] })
    親へ(
      'user',
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, ...(isError ? { is_error: true } : {}) }] },
      toolUseResult ? { toolUseResult } : {},
    )
  }
  const 編集 = (path: string, 消す: string, 足す: string) => ({
    filePath: path,
    oldString: 消す,
    newString: 足す,
    originalFile: `${消す}\n他の行\n`,
    structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [`-${消す}`, `+${足す}`, ' 他の行'] }],
    userModified: false,
    replaceAll: false,
  })

  親へ('user', { role: 'user', content: `まず ${探す語} という語を探してください` }, { origin: { kind: 'human' } })
  親へ('assistant', { role: 'assistant', content: [{ type: 'text', text: '調べます' }] })
  親の呼び出し('toolu_h1', 'Bash', { command: 'grep -rn needle .' }, `./a.ts:3: ${探す語} の出力`, { stdout: `./a.ts:3: ${探す語} の出力`, stderr: '' })
  親の呼び出し('toolu_h2', 'Edit', { file_path: '/work/sample/src/a.ts', old_string: 'one', new_string: 'two' }, 'updated', 編集('/work/sample/src/a.ts', 'let one = 1', 'let two = 2'))
  親の呼び出し('toolu_h3', 'Edit', { file_path: '/work/sample/src/a.ts', old_string: 'two', new_string: 'three' }, 'updated', 編集('/work/sample/src/a.ts', 'let two = 2', 'let three = 3'))
  親の呼び出し('toolu_h4', 'Edit', { file_path: '/work/sample/src/b.ts', old_string: 'x', new_string: 'y' }, 'File has not been read yet', undefined, true)
  親の呼び出し(
    'toolu_h5',
    'Agent',
    { description: '子に任せる', prompt: '別のファイルを直して', run_in_background: false },
    [
      { type: 'text', text: `子が ${探す語} を見つけて直しました` },
      { type: 'text', text: `agentId: ${agentId} (use SendMessage with to: '${agentId}', summary: '<5-10 word recap>' to continue this agent)` },
    ],
    {
      status: 'completed',
      prompt: '別のファイルを直して',
      agentId,
      agentType: 'general-purpose',
      content: [{ type: 'text', text: `子が ${探す語} を見つけて直しました` }],
    },
  )
  親へ('assistant', { role: 'assistant', content: [{ type: 'text', text: `${探す語} がすべて見つかりました` }] })
  writeFileSync(見本, 親.map((one) => JSON.stringify(one)).join('\n') + '\n')

  const 子: object[] = []
  let 子の前: string | null = null
  const 子へ = (type: 'user' | 'assistant', message: object, extra: object = {}) => {
    const id = uuid()
    子.push({ type, uuid: id, parentUuid: 子の前, isSidechain: true, agentId, ...共通, timestamp: 時刻(), message, ...extra })
    子の前 = id
  }
  子へ('user', { role: 'user', content: '別のファイルを直して' })
  子へ('assistant', {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Edit', input: { file_path: '/work/sample/src/sub.ts', old_string: 'a', new_string: 'b' } }],
  })
  子へ(
    'user',
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'updated' }] },
    { toolUseResult: 編集('/work/sample/src/sub.ts', 'const a = 1', 'const b = 2') },
  )
  子へ('assistant', { role: 'assistant', content: [{ type: 'text', text: `子の中で ${探す語} を見つけて直しました` }] })
  writeFileSync(join(子の置き場, `agent-${agentId}.jsonl`), 子.map((one) => JSON.stringify(one)).join('\n') + '\n')
  writeFileSync(
    join(子の置き場, `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: '子に任せる', toolUseId: 'toolu_h5', spawnDepth: 1 }),
  )
  return 見本
}

export async function 履歴を作る(page: Page) {
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 見本を作る())
  await showTranscript(page)
  await expect(page.getByTestId('session-info').first()).toBeVisible(届くまで)
  await expect(page.getByTestId('transcript-tree').first().getByText(`${探す語} がすべて見つかりました`)).toBeVisible(届くまで)
}


export async function 変更したファイルの一覧を開く(page: Page, 区画: Page | Locator = page) {
  await 区画.getByTestId('session-info').click()
  await page.getByTestId('session-info-card').getByTestId('changed-files-toggle').click()
}

export async function 始める(page: Page) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await 履歴を作る(page)
}
