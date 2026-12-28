import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { expect, type Page, type TestInfo } from '@playwright/test'
import { 命令を送る, fireHook, openDashboard, openSession, showTranscript, spawnSession, writeTranscript, WORK_DIR } from './helpers'

export const arrived = { timeout: 30_000 }
export const thought = (thinking: string) => ({ type: 'thinking', thinking })
export const answer = (text: string) => ({ type: 'text', text })
export const toolUse = (id: string, name = 'Edit', file = 'src/total.ts') => ({ type: 'tool_use', id, name, input: { file_path: file } })
export const result = (tool_use_id: string) => ({ type: 'tool_result', tool_use_id, content: 'ok' })
export const failure = (tool_use_id: string, content = 'Exit code 1') => ({ type: 'tool_result', tool_use_id, content, is_error: true })
export const edit = (lines: string[], filePath = 'src/total.ts') => ({
  filePath, originalFile: 'previous', structuredPatch: [{ oldStart: 41, newStart: 41,
    oldLines: lines.filter(l => !l.startsWith('+')).length,
    newLines: lines.filter(l => !l.startsWith('-')).length, lines }],
})

export function records() {
  const lines: string[] = []
  let parentUuid: string | null = null
  function push(content: { type: string }[], toolUseResult?: unknown, time = Date.now(), human = false, extra: object = {}) {
    const uuid = randomUUID()
    const type = human || content[0]?.type === 'tool_result' ? 'user' : 'assistant'
    lines.push(JSON.stringify({ type, uuid, parentUuid, timestamp: new Date(time).toISOString(),
      message: { role: type, content }, toolUseResult, ...extra }))
    parentUuid = uuid
    return uuid
  }
  return { push, lines }
}

export async function live(page: Page, info: TestInfo, project = WORK_DIR) {
  await openDashboard(page)
  const tile = await spawnSession(page, project)
  const card = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await fireHook(page, 'SessionStart')
  await fireHook(page, 'UserPromptSubmit')
  const input = records()
  const file = info.outputPath('session.jsonl')
  input.push([answer('合計金額の計算を直して、変更点を教えて。')], undefined, Date.now() - 60000, true)
  await writeFile(file, input.lines.join('\n') + '\n')
  await writeTranscript(page, file)
  await showTranscript(page)
  await expect(page.locator('[data-kind="user_message"]')).toBeVisible(arrived)
  await page.mouse.move(1, 1)
  async function send() {
    await writeFile(file, input.lines.join('\n') + '\n')
    await 命令を送る(page, card, `jsonl ${file}`)
  }
  return { ...input, send }
}
