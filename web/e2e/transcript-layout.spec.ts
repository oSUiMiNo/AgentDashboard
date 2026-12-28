import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import {
  archiveAll,
  enqueue,
  fireHook,
  openDashboard,
  openSession,
  showTerminal,
  showTranscript,
  spawnSession,
  writeTranscript,
} from './helpers'

/** 構造化ビューの余白と字の左端を、実物のブラウザの実寸で測る。 */

const 届くまで = { timeout: 30_000 }
const 幅の一覧 = [1280, 390]
const 撮り先 = process.env.LAYOUT_SHOTS
const 吹き出し = '[data-testid="user-bubble"], .body-shell-error'

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

type 中身 = Record<string, unknown>

function 記録の列() {
  const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000bb', version: '2.1.259' }
  const records: 中身[] = []
  let parent: string | null = null
  const push = (type: 'user' | 'assistant', content: unknown, extra: 中身 = {}) => {
    const at = records.length + 1
    const uuid = `bbbbbbbb-0000-4000-8000-${String(at).padStart(12, '0')}`
    records.push({
      type,
      uuid,
      parentUuid: parent,
      ...共通,
      timestamp: new Date(Date.UTC(2026, 8, 5, 0, 0, at)).toISOString(),
      message: { role: type, content },
      ...extra,
    })
    parent = uuid
  }
  const 人 = { origin: { kind: 'human' }, promptSource: 'typed' }
  const 知らせ = (summary: string, result: string) =>
    push(
      'user',
      ['<task-notification>', '<task-id>t1</task-id>', '<status>completed</status>', `<summary>${summary}</summary>`, `<result>${result}</result>`, '</task-notification>'].join('\n'),
      { origin: { kind: 'task-notification' }, promptSource: 'sdk' },
    )
  const text = (value: string) => [{ type: 'text', text: value }]
  const tool = (id: string, name: string, input: 中身) => {
    push('assistant', [{ type: 'tool_use', id, name, input }])
    push('user', [{ type: 'tool_result', tool_use_id: id, content: '出力の1行目\n出力の2行目' }])
  }
  return { records, push, 人, 知らせ, text, tool }
}

function 見本(画像: string) {
  const { records, push, 人, 知らせ, text, tool } = 記録の列()
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }
  push('user', '青い発言です。\n二行目の発言です。', 人)
  push('assistant', [{ type: 'thinking', thinking: '考えの1行目です。\n考えの2行目です。', signature: 'x' }])
  tool('toolu_bash', 'Bash', { command: 'ls -la', description: '一覧を見る' })
  push('assistant', text('畳みの中に残る途中の発言です。'))
  tool('toolu_read', 'Read', { file_path: '/tmp/sample.py' })
  push('assistant', text('途中の発言です。'))
  知らせ('Agent "確認" finished', '確認の結果です。')
  push('user', '［フックからの通知］作業を始める前に方針を確認してください。', { isMeta: true })
  push('user', '<cross-session-message from="sample">他のセッションからの連絡です。</cross-session-message>', {
    isMeta: true,
    promptSource: 'system',
    origin: { kind: 'peer', name: 'sample-session' },
  })
  push('assistant', [{ type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: '/tmp/sample.py', old_string: 'a = 1', new_string: 'a = 2' } }])
  push('user', [{ type: 'tool_result', tool_use_id: 'toolu_edit', content: '直しました' }], {
    toolUseResult: { filePath: '/tmp/sample.py', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a = 1', '+a = 2'] }] },
  })
  push('assistant', text('最終回答の本文です。\n\n二つ目の段落です。'))
  push('user', 'すぐ次の発言です。', 人)
  push('user', '続けて送った発言です。', 人)
  tool('toolu_bash2', 'Bash', { command: 'pwd' })
  push('user', '畳みの行のあとの発言です。', 人)
  tool('toolu_bash3', 'Bash', { command: 'date' })
  push('assistant', text('回答です。'))
  push('user', '<command-message>sample-skill</command-message>\n<command-name>/sample-skill</command-name>\n<command-args>calc.py</command-args>', {
    origin: { kind: 'human' },
  })
  push('assistant', text('了解しました。'))
  push('user', [{ type: 'text', text: '画像つきの発言です。' }, image], {
    ...人,
    promptId: '11111111-0000-4000-8000-000000000001',
    inlinedImagePaths: [画像],
  })
  push('assistant', text('見ました。'))
  push('user', [image], { ...人, promptId: '11111111-0000-4000-8000-000000000002', inlinedImagePaths: [画像] })
  push('assistant', text('画像を受け取りました。'))
  push('user', Array.from({ length: 30 }, (_, at) => `${at + 1} 行目の長い発言です。`).join('\n'), 人)
  push('assistant', text('API Error: 500 Internal server error. もう一度送ってください。'), { isApiErrorMessage: true })
  push('user', '取り消した発言です。', 人)
  push('user', '[Request interrupted by user]', {})
  push('user', '## Context Usage\n\n**Model:** claude-opus-5\n**Tokens:** 241.5k / 1m (24%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|----------|--------|------------|\n| Messages | 185.1k | 18.5% |\n| Free space | 758.5k | 75.9% |\n', {
    isMeta: true,
  })
  push('assistant', text('以上です。'))
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n'
}

async function 開く(page: Page, info: TestInfo) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  const 画像 = info.outputPath('sample.png')
  await page.screenshot({ path: 画像, clip: { x: 0, y: 0, width: 320, height: 240 } })
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-layout-'))
  const file = join(置き場, 'session.jsonl')
  writeFileSync(file, 見本(画像))
  await writeTranscript(page, file)
  rmSync(置き場, { recursive: true, force: true })
  await enqueue(page, '待っている発言です。')
  await showTranscript(page)
  await expect(page.locator('[data-testid="user-bubble"][data-queued="true"]')).toBeVisible(届くまで)
}

/** 比べて見るための絵。背の高い窓にして、会話を頭から1枚で撮る。 */
async function 一枚で撮る(page: Page, 名前: string, 幅: number) {
  if (!撮り先) return
  await page.setViewportSize({ width: 幅, height: 6000 })
  await page.getByTestId('transcript-tree').first().evaluate((el) => el.scrollTo(0, 0))
  await page.waitForTimeout(800)
  await page.mouse.move(1, 1)
  await page.getByTestId('transcript-tree').first().screenshot({ path: join(撮り先, `${名前}-${幅}.png`) })
}

/** 開けるものが無くなるまで、畳みとまとめ行を開く。 */
async function 全部開く(page: Page) {
  const 閉じている = page.locator(
    '[data-testid="transcript-row"][data-kind="fold"][data-expanded="false"] button[aria-expanded], [data-testid="transcript-row"][data-kind="activity"][data-expanded="false"] button',
  )
  await 端から端まで(page, async () => {
    for (let guard = 0; guard < 40; guard++) {
      if (!(await 閉じている.count())) return
      await 閉じている.first().click()
    }
  })
}

/** 仮想化で描かれていない行があるので、上から下まで少しずつ送りながら繰り返す。 */
async function 端から端まで(page: Page, 一画面: () => Promise<void>) {
  const tree = page.getByTestId('transcript-tree').first()
  await tree.evaluate((el) => el.scrollTo(0, 0))
  for (let step = 0; step < 200; step++) {
    await page.waitForTimeout(250)
    await 一画面()
    const 末 = await tree.evaluate((el) => {
      const done = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      el.scrollBy(0, el.clientHeight / 2)
      return done
    })
    if (末) return
  }
}

type 箱 = { key: string; kind: string; L: number; T: number; R: number; B: number }

/** 吹き出しの器の端から、字の箱（em の四角）と画像の札までの空き。画面の実寸。 */
function 吹き出しの空き(page: Page): Promise<箱[]> {
  return page.locator(吹き出し).evaluateAll((all) =>
    all.map((bubble) => {
      const el = bubble as HTMLElement
      const outer = el.getBoundingClientRect()
      const boxes: { left: number; top: number; right: number; bottom: number }[] = []
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const node = walker.currentNode
        const parent = node.parentElement!
        if (!node.textContent?.trim() || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
        const range = document.createRange()
        range.selectNodeContents(node)
        const size = parseFloat(getComputedStyle(parent).fontSize) * (parent.currentCSSZoom ?? 1)
        for (const rect of range.getClientRects()) {
          const middle = (rect.top + rect.bottom) / 2
          let clipped = false
          for (let up: HTMLElement | null = parent; up && up !== el; up = up.parentElement) {
            const style = getComputedStyle(up)
            const around = up.getBoundingClientRect()
            if (style.overflowY !== 'visible' && (middle < around.top || middle > around.bottom)) clipped = true
          }
          if (!clipped && rect.width > 0) boxes.push({ left: rect.left, right: rect.right, top: middle - size / 2, bottom: middle + size / 2 })
        }
      }
      for (const tile of el.querySelectorAll('[data-testid="transcript-image"], [data-testid="transcript-image-blank"]')) {
        boxes.push(tile.getBoundingClientRect())
      }
      const kind = [
        el.dataset.origin ?? (el.classList.contains('body-shell-error') ? 'error' : 'human'),
        el.dataset.queued ? 'queued' : '',
        el.querySelector('.slash-command') ? 'command' : '',
        el.querySelector('[data-testid="context-usage-card"]') ? 'context' : '',
        el.querySelector('.bubble-images, [data-testid="transcript-image"]') ? 'image' : '',
        el.querySelector('[data-testid="body-toggle"]') ? 'fold' : '',
      ].join(' ')
      return {
        key: (el.closest('[data-row-id]') as HTMLElement).dataset.rowId!,
        kind: kind.replace(/ +/g, ' ').trim(),
        L: Math.min(...boxes.map((b) => b.left)) - outer.left,
        T: Math.min(...boxes.map((b) => b.top)) - outer.top,
        R: parseFloat(getComputedStyle(el).paddingRight) * (el.currentCSSZoom ?? 1),
        B: outer.bottom - Math.max(...boxes.map((b) => b.bottom)),
      }
    }),
  )
}

test('吹き出しは種類が違っても、器の端から字の箱までの空きが同じになる', async ({ page }, info) => {
  await 開く(page, info)
  await 全部開く(page)

  for (const 幅 of 幅の一覧) {
    await page.setViewportSize({ width: 幅, height: 900 })
    const 全部 = new Map<string, 箱>()
    await 端から端まで(page, async () => {
      for (const one of await 吹き出しの空き(page)) 全部.set(one.key, one)
    })
    await 一枚で撮る(page, 'open', 幅)
    const list = [...全部.values()]
    console.log(`余白 ${幅} ${JSON.stringify(list.map((v) => [v.kind, v.L, v.T, v.R, v.B].map((x) => typeof x === 'number' ? Math.round(x * 10) / 10 : x)))}`)
    for (const 種類 of ['human', 'queued', 'task_notification', 'peer', 'injected', 'command', 'context', 'image', 'error', 'fold']) {
      expect(list.some((v) => v.kind.includes(種類)), `${幅}: ${種類} の吹き出しが見本に無い`).toBe(true)
    }
    for (const 辺 of ['L', 'T', 'R', 'B'] as const) {
      const values = list.map((v) => v[辺])
      expect.soft(Math.max(...values) - Math.min(...values), `${幅}: ${辺} の差`).toBeLessThanOrEqual(1.05)
    }
  }
})

type すき間 = { pair: string; gap: number }

/** 吹き出しと、その上下の行との間の見た目の空き。相手が面（カード・開いた範囲）を持てば、面の端から測る。 */
function 行の間(page: Page): Promise<(すき間 & { key: string })[]> {
  return page.locator('[data-testid="transcript-tree"]').first().evaluate((tree) => {
    const rows = [...tree.querySelectorAll<HTMLElement>('[data-row-id]')].sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
    const 測る = (row: HTMLElement) => {
      const bubble = row.querySelector('[data-testid="user-bubble"], .body-shell-error')
      const meta = row.querySelector('[data-testid="reply-meta"]')
      const ems = (root: Element) => {
        const out: { top: number; bottom: number }[] = []
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          const node = walker.currentNode
          const parent = node.parentElement!
          if (!node.textContent?.trim() || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
          const range = document.createRange()
          range.selectNodeContents(node)
          const size = parseFloat(getComputedStyle(parent).fontSize) * (parent.currentCSSZoom ?? 1)
          for (const rect of range.getClientRects()) {
            const middle = (rect.top + rect.bottom) / 2
            if (rect.width > 1) out.push({ top: middle - size / 2, bottom: middle + size / 2 })
          }
        }
        return out
      }
      if (bubble) {
        const rect = bubble.getBoundingClientRect()
        const below = meta ? ems(meta) : []
        return { kind: bubble.classList.contains('body-shell-error') ? 'error' : 'bubble', top: rect.top, bottom: below.length ? Math.max(...below.map((b) => b.bottom)) : rect.bottom }
      }
      const boxes = ems(row)
      const kind = meta ? 'answer' : (row.querySelector('[data-kind]') as HTMLElement | null)?.dataset.kind ?? 'other'
      return { kind, top: Math.min(...boxes.map((b) => b.top)), bottom: Math.max(...boxes.map((b) => b.bottom)) }
    }
    const 面の矩形 = (row: HTMLElement, 吹き出し: HTMLElement) => {
      const 高さの中 = (el: Element, at: Element) => {
        const rect = el.getBoundingClientRect()
        const point = at.getBoundingClientRect()
        const middle = (point.top + point.bottom) / 2
        return middle > rect.top && middle < rect.bottom
      }
      const planes = [...tree.querySelectorAll('[data-fold-plane]')]
        .filter((plane) => 高さの中(plane, row.firstElementChild!) && !高さの中(plane, 吹き出し.querySelector('[data-testid="user-bubble"], .body-shell-error')!))
        .map((plane) => plane.getBoundingClientRect())
        .sort((a, b) => b.height - a.height)
      if (planes[0]) return planes[0]
      return row.hasAttribute('data-fold-card') ? row.firstElementChild!.getBoundingClientRect() : undefined
    }
    const out: { key: string; pair: string; gap: number }[] = []
    for (let at = 1; at < rows.length; at++) {
      if (Number(rows[at].dataset.index) !== Number(rows[at - 1].dataset.index) + 1) continue
      const above = 測る(rows[at - 1])
      const below = 測る(rows[at])
      const 吹き出し = (kind: string) => kind === 'bubble' || kind === 'error'
      if (!吹き出し(above.kind) && !吹き出し(below.kind)) continue
      const 上の面 = 吹き出し(above.kind) ? undefined : 面の矩形(rows[at - 1], rows[at])
      const 下の面 = 吹き出し(below.kind) ? undefined : 面の矩形(rows[at], rows[at - 1])
      out.push({
        key: `${rows[at - 1].dataset.rowId} ${rows[at].dataset.rowId}`,
        pair: `${上の面 ? '面' : above.kind}→${下の面 ? '面' : below.kind}`,
        gap: (下の面?.top ?? below.top) - (上の面?.bottom ?? above.bottom),
      })
    }
    return out
  })
}

test('吹き出しと上下の行の間は、相手が何の行でも同じだけ空く', async ({ page }, info) => {
  await 開く(page, info)

  for (const 状態 of ['closed', 'open']) {
    if (状態 === 'open') await 全部開く(page)
    for (const 幅 of 幅の一覧) {
      await page.setViewportSize({ width: 幅, height: 900 })
      const 全部 = new Map<string, すき間>()
      await 端から端まで(page, async () => {
        for (const one of await 行の間(page)) 全部.set(one.key, one)
      })
      if (状態 === 'closed') await 一枚で撮る(page, 'closed', 幅)
      const list = [...全部.values()]
      console.log(`行の間 ${状態} ${幅} ${JSON.stringify(list.map((v) => [v.pair, Math.round(v.gap * 10) / 10]))}`)
      expect(list.length, `${状態} ${幅}: 測れた組が少ない`).toBeGreaterThan(8)
      for (const 向き of ['面→bubble', 'bubble→面']) {
        expect(list.some((v) => v.pair === 向き), `${状態} ${幅}: ${向き} の組が見本に無い`).toBe(true)
      }
      const values = list.map((v) => v.gap)
      expect.soft(Math.max(...values) - Math.min(...values), `${状態} ${幅}: 間の差`).toBeLessThanOrEqual(1.05)
      expect.soft(Math.min(...values), `${状態} ${幅}: 間が狭い`).toBeGreaterThanOrEqual(19)
      expect.soft(Math.max(...values), `${状態} ${幅}: 間が広い`).toBeLessThanOrEqual(21)
    }
  }
})

test('開いた畳みの中の発言・思考・まとめ行・ツールの中身・差分の見出しは、字の左端がそろう', async ({ page }, info) => {
  await 開く(page, info)
  await 全部開く(page)
  const 道具 = page.locator('[data-testid="transcript-row"][data-kind="tool_call"][data-expanded="false"] button')
  const 全部幅 = new Map<number, Map<string, number>>(幅の一覧.map((幅) => [幅, new Map()]))
  // 差分の見出しはツールの行を閉じている間、中身は開いている間にだけ出るので、2回測る
  for (const 段 of ['閉じた道具', '開いた道具']) {
    if (段 === '開いた道具') {
      await 端から端まで(page, async () => {
        for (let guard = 0; guard < 10; guard++) {
          if (!(await 道具.count())) return
          await 道具.first().click()
        }
      })
    }
    for (const 幅 of 幅の一覧) {
      await page.setViewportSize({ width: 幅, height: 900 })
      const 全部 = 全部幅.get(幅)!
      await 端から端まで(page, async () => {
        const found = await page.locator('[data-testid="transcript-tree"]').first().evaluate((tree) => {
          const 左端 = (el: Element | null) => {
            if (!el) return undefined
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
            while (walker.nextNode()) {
              if (!walker.currentNode.textContent?.trim()) continue
              const range = document.createRange()
              range.selectNodeContents(walker.currentNode)
              const rect = range.getClientRects()[0]
              if (rect && rect.width > 0) return rect.left
            }
            return undefined
          }
          const 的: [string, string][] = [
            ['発言', '[data-inside-fold] [data-kind="assistant_text"] [data-testid="row-body"]'],
            ['思考', '[data-inside-fold] [data-kind="thinking"] [data-testid="row-body"]'],
            ['まとめ行', '[data-inside-fold] [data-kind="activity"] > button'],
            ['ツールの行', '[data-inside-fold] [data-kind="tool_call"] button'],
            ['ツールの中身', '[data-inside-fold] [data-kind="tool_call"] .row-shell'],
            ['差分の見出し', '[data-inside-fold] [data-testid="diff-preview-file"]'],
          ]
          const out: [string, number][] = []
          for (const [name, selector] of 的) {
            const x = 左端(tree.querySelector(selector))
            if (x !== undefined) out.push([name, x])
          }
          for (const bubble of tree.querySelectorAll('[data-inside-fold] [data-testid="user-bubble"][data-origin]')) {
            out.push(['吹き出しの器', bubble.getBoundingClientRect().left])
          }
          return out
        })
        for (const [name, x] of found) 全部.set(name, x)
      })
    }
  }
  for (const [幅, 全部] of 全部幅) {
    console.log(`左端 ${幅} ${JSON.stringify([...全部].map(([k, v]) => [k, Math.round(v * 10) / 10]))}`)
    expect([...全部.keys()].sort()).toEqual(['ツールの中身', 'ツールの行', 'まとめ行', '吹き出しの器', '差分の見出し', '発言', '思考'].sort())
    const values = [...全部.values()]
    expect(Math.max(...values) - Math.min(...values), `${幅}: 左端の差`).toBeLessThanOrEqual(1)
  }
})
