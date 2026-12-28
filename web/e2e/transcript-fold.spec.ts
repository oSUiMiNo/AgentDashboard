import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { archiveAll, fireHook, openDashboard, openSession, showTerminal, showTranscript, spawnSession, WORK_DIR, 一時の置き場, 見えている } from './helpers'
import { answer, arrived, edit, failure, live, records, result, thought, toolUse } from './fold-input'

const changes = [' export function total(items: Item[]) {', '-  return items.reduce((sum, item) => sum + item.price, 0)', '+  return items.reduce((sum, item) => sum + item.price * item.quantity, 0)', ' }']
const fold = '[data-kind="fold"]'
const thinking = '[data-kind="thinking"]'
const preview = '[data-kind="diff-preview"]'
const activity = '[data-kind="activity"]'
const record = '[data-testid="transcript-row"]'
const saved = process.env.FOLD_SHOTS

declare global {
  interface Window {
    foldAnimations: { name: string; when: number; transform: boolean; duration: number }[]
    foldPaused: Animation[]
    seenSockets: WebSocket[]
  }
}

async function instrument(page: Page, freeze = false) {
  await page.addInitScript((pause) => {
    window.foldAnimations = []
    window.foldPaused = []
    window.seenSockets = []
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        window.seenSockets.push(this)
      }
    }
    const native = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const a = native.call(this, frames, options)
      if (a.id.startsWith('fold-')) {
        const effect = a.effect as KeyframeEffect
        window.foldAnimations.push({ name: a.id, when: performance.now(),
          transform: effect.getKeyframes().some(k => !!k.transform), duration: Number(effect.getTiming().duration) })
        if (pause && !['fold-enter', 'fold-unveil'].includes(a.id)) { a.pause(); window.foldPaused.push(a) }
      }
      return a
    }
  }, freeze)
}

async function runUntilGather(page: Page) {
  const early = await page.evaluate(() => Math.ceil(window.foldAnimations.at(-1)!.when + 3500 - performance.now()))
  await page.clock.runFor(early)
  for (let i = 0; i < 80 && !await page.locator('[data-fold-ghost]').count(); i++) await page.clock.runFor(10)
}

async function shot(page: Page, name: string) {
  if (saved) await page.screenshot({ path: `${saved}/${name}.png` })
}

test.beforeEach(async ({ page }) => {
  await page.request.put('/api/settings', { data: { motion_quiet: 'lively' } })
  await page.setViewportSize({ width: 990, height: 750 })
})

test.afterEach(async ({ page }) => {
  await page.request.put('/api/settings', { data: { motion_quiet: 'lively' } })
  await archiveAll(page)
})

test('未完了を残し、新着の思考も編集差分も、同じ4秒だけ見せてから一度だけしまう', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  input.push([answer('数量が計算に入っているか、合計を出す関数を確認します。')])
  input.push([thought('単価だけでなく、各商品の数量も掛け合わせます。'), toolUse('edit')])
  await input.send()
  await expect(page.locator(thinking)).toBeVisible(arrived)
  await expect(page.locator(activity)).toContainText('実行中')
  await expect(page.locator(preview)).toHaveCount(0)
  await page.waitForTimeout(3300)
  await expect(page.locator(thinking)).toBeVisible()
  await expect(page.locator(thinking)).toHaveCount(0, { timeout: 3000 })
  await expect(page.locator(activity)).toContainText('実行中')
  await page.waitForTimeout(550)
  input.push([result('edit')], edit(changes))
  input.push([answer('合計を **単価 × 数量** の合算に直しました。')])
  await input.send()
  await expect(page.locator(preview)).toBeVisible(arrived)
  const removed = page.locator('[data-line-kind="delete"]')
  const added = page.locator('[data-line-kind="insert"]')
  await expect(removed).toContainText('42−')
  await expect(added).toContainText('42+')
  const background = (el: Element) => getComputedStyle(el).backgroundColor
  expect(await added.evaluate(background)).not.toBe(await removed.evaluate(background))
  await page.waitForTimeout(500)
  await shot(page, '01-差分のプレビュー')
  await page.waitForTimeout(2000)
  await expect(page.locator(preview)).toBeVisible()
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '3', { timeout: 4000 })
  await page.waitForTimeout(550)
  await expect(page.locator(fold)).toContainText('編集 1')
  await expect(page.locator(fold)).toContainText('+1 −1')
  await expect(page.locator('[data-fold-ghost], [data-fold-previous], [data-fold-light], [data-fold-lit]')).toHaveCount(0)
  await shot(page, '02-収納後')
  const animations = await page.evaluate(() => window.foldAnimations)
  console.log('実時間の動き', JSON.stringify(animations))
  for (const name of ['enter', 'travel', 'condense']) expect(animations.filter(a => a.name === `fold-${name}`)).toHaveLength(2)
  expect(animations.filter(a => a.name === 'fold-unveil').map(a => a.duration)).toEqual([104])
  expect(animations.filter(a => a.name === 'fold-highlight').map(a => a.duration)).toEqual([188, 188])
  expect(animations.filter(a => a.name === 'fold-gather').map(a => a.duration)).toEqual([128, 128, 128, 128])
  expect(animations.filter(a => a.name === 'fold-travel').map(a => a.duration)).toEqual([200, 200])
  expect(animations.some(a => a.name === 'fold-receive')).toBeTruthy()
  await page.locator(fold).getByRole('button').press('Enter')
  await expect(page.locator(preview)).toBeVisible()
  await expect(page.locator(thinking)).toBeVisible()
  await page.locator(fold).getByRole('button').press('Space')
  await expect(page.locator(preview)).toHaveCount(0)
  await page.reload()
  await showTranscript(page)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '3', arrived)
  await expect(page.locator(preview)).toHaveCount(0)
  await page.waitForTimeout(450)
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([])
  input.push([thought('最後にテストします。')])
  await input.send()
  await expect(page.locator(thinking)).toBeVisible(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.map(a => a.name))).toEqual(['fold-enter'])
})

test('縮ませた見出しを増えた数字で受け取る。実寸で止めても回答を飛び越えない', async ({ page }, info) => {
  await instrument(page, true)
  await page.clock.install()
  const input = await live(page, info)
  input.push([answer('金額の計算を見直します。')])
  input.push([thought('以前の計算を確認します。')], undefined, Date.now() - 60000)
  input.push([toolUse('first')], undefined, Date.now() - 60000)
  input.push([result('first')], edit(['-  const rate = 0', '+  const rate = 1']), Date.now() - 60000)
  input.push([toolUse('second')])
  input.push([result('second')], edit(changes))
  input.push([answer('**数量を掛けた金額** を合算するように直しました。')])
  await input.send()
  await expect(page.locator(preview)).toBeVisible(arrived)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '2', arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.length)).toBeGreaterThan(0)
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  await runUntilGather(page)
  await expect(page.locator('[data-fold-ghost]')).toHaveCount(1)
  const seek = async (t: number) => {
    await page.evaluate(ms => {
      for (const a of window.foldPaused) a.currentTime = ['fold-condense', 'fold-gather'].includes(a.id) ? ms : ms - 128
    }, t)
    await shot(page, `03-${String(t).padStart(3, '0')}ms`)
  }
  await seek(0)
  await seek(86)
  const gathering = await page.locator(preview).evaluate(el => {
    const surface = el.closest('[data-fold-motion]')!
    const parent = surface.parentElement!.getBoundingClientRect()
    const rect = surface.getBoundingClientRect()
    return { scale: rect.height / parent.height, gap: rect.top - parent.top, opacity: Number(getComputedStyle(surface).opacity) }
  })
  expect(gathering.scale).toBeGreaterThan(.38)
  expect(gathering.scale).toBeLessThan(.5)
  expect(gathering.opacity).toBeCloseTo(.7, 2)
  expect(gathering.gap).toBeLessThan(10)
  await expect(page.locator('[data-fold-ghost]')).toHaveAttribute('data-fold-patch', 'both')
  await seek(100)
  const fading = await page.locator(preview).evaluate(el => Number(getComputedStyle(el.closest('[data-fold-motion]')!).opacity))
  expect(fading).toBeGreaterThan(.3)
  expect(fading).toBeLessThan(.65)
  await seek(128)
  const closed = await page.locator(preview).evaluate(el => {
    const rect = el.closest('[data-fold-motion]')!.getBoundingClientRect()
    const ghost = document.querySelector('[data-fold-ghost]')!.getBoundingClientRect()
    return [rect.height, ghost.height, rect.left - ghost.left, rect.top - ghost.top]
  })
  for (const [i, expected] of [22, 22, 0, 0].entries()) expect(closed[i]).toBeCloseTo(expected, 1)
  await page.clock.runFor(128)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '4')
  await expect(page.locator(preview)).toHaveCount(0)
  await seek(128)
  await seek(268)
  const traveling = await page.locator('[data-fold-ghost]').evaluate(el => Number(getComputedStyle(el).opacity))
  expect(traveling).toBeCloseTo(.92, 2)
  await expect(page.locator('[data-fold-previous]').first()).toBeAttached()
  const geometry = await page.evaluate(() => {
    const rect = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().toJSON()
    return { trail: rect('[data-fold-ghost]'), layer: rect('[data-fold-layer]'),
      answer: Array.from(document.querySelectorAll('[data-kind="assistant_text"]')).at(-1)!.getBoundingClientRect().toJSON(),
      destination: rect('[data-fold-count="edited"]') }
  })
  expect(geometry.trail.x).toBeGreaterThanOrEqual(geometry.layer.x)
  expect(geometry.trail.right).toBeLessThanOrEqual(geometry.layer.right)
  expect(geometry.trail.bottom).toBeLessThanOrEqual(geometry.answer.top + 1)
  const gaps = await page.evaluate(() => {
    const copy = document.querySelector('[data-fold-ghost]')!
    const reply = Array.from(document.querySelectorAll('[data-kind="assistant_text"]')).at(-1)!
    const gaps = []
    for (let t = 0; t <= 200; t += 5) {
      for (const a of window.foldPaused) if (a.id === 'fold-travel' || a.id === 'fold-shift') a.currentTime = t
      gaps.push(copy.getBoundingClientRect().bottom - reply.getBoundingClientRect().top)
    }
    return gaps
  })
  expect(Math.max(...gaps)).toBeLessThanOrEqual(1)
  await seek(332)
  const landing = await page.evaluate(() => {
    const light = getComputedStyle(document.querySelector('[data-fold-light]')!)
    const plus = getComputedStyle(document.querySelector('[data-fold-count="added"]')!)
    return { opacity: Number(light.opacity), glow: plus.textShadow, zoom: new DOMMatrix(plus.transform).a,
      unchanged: document.querySelector('[data-fold-count="thinking"] [data-fold-lit]') !== null }
  })
  expect(landing.opacity).toBeGreaterThan(.8)
  expect(landing.glow).not.toBe('none')
  expect(landing.zoom).toBeGreaterThan(1.15)
  expect(landing.unchanged).toBe(false)
  await seek(436)
  await page.clock.runFor(500)
  await expect(page.locator('[data-fold-ghost], [data-fold-previous], [data-fold-light], [data-fold-lit]')).toHaveCount(0)
  await shot(page, '03-500ms')
  await page.clock.resume()
})

test('同じ見出しに実行中の作業が残るときも、最初のコマから札を出す', async ({ page }, info) => {
  await instrument(page, true)
  await page.clock.install()
  const input = await live(page, info)
  input.push([toolUse('read', 'Read')])
  input.push([result('read')], {})
  input.push([toolUse('pending')])
  await input.send()
  await expect(page.locator(activity)).toContainText('実行中', arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.length)).toBeGreaterThan(0)
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 400)))
  await runUntilGather(page)
  await expect(page.locator('[data-fold-ghost]')).toHaveCount(1)
  const alpha = await page.evaluate(() => {
    const copy = window.foldPaused.find(a => a.id === 'fold-condense')!
    return [0, 12.5, 25, 100, 112.5, 125].map(t => {
      copy.currentTime = t
      return Number(getComputedStyle(document.querySelector('[data-fold-ghost]')!).opacity)
    })
  })
  expect(alpha[0]).toBe(0)
  for (let i = 1; i < alpha.length; i++) expect(alpha[i]).toBeGreaterThan(alpha[i - 1])
  await page.clock.runFor(128)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1')
  await expect(page.locator(activity)).toContainText('実行中')
  await page.clock.resume()
})

test('横に遠い編集の数へ着地し、その他のツールと開閉記号は飛ばずに場所を空ける', async ({ page }, info) => {
  await instrument(page, true)
  await page.clock.install()
  await page.setViewportSize({ width: 1280, height: 780 })
  const input = await live(page, info)
  const past = Date.now() - 120000
  input.push([answer('合計の動作を確かめています。')], undefined, past)
  for (let i = 0; i < 100; i++) {
    input.push([thought(`確認中 ${i}`)], undefined, past)
    for (const name of ['Bash', 'Read']) {
      const id = `${name}-${i}`
      input.push([toolUse(id, name)], undefined, past)
      input.push([result(id)], {}, past)
    }
  }
  for (const name of ['Grep', 'WebSearch']) {
    input.push([toolUse(name, name)], undefined, past)
    input.push([result(name)], {}, past)
  }
  input.push([toolUse('last')])
  input.push([result('last')], edit(changes))
  await input.send()
  await expect(page.locator(preview)).toBeVisible(arrived)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '303', arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.length)).toBeGreaterThan(0)
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 400)))
  await runUntilGather(page)
  const positions = () => page.evaluate(() => ['[data-fold-count="used"]', '.fold-header .chevron-mark'].map(s => document.querySelector(s)!.getBoundingClientRect().left))
  const start = await positions()
  await page.clock.runFor(128)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '304')
  const seek = (ms: number) => page.evaluate(t => {
    for (const a of window.foldPaused) a.currentTime = ['fold-condense', 'fold-gather'].includes(a.id) ? 128 : t
  }, ms)
  await seek(0)
  const from = await positions()
  const ghost = page.locator('[data-fold-ghost]')
  const origin = await ghost.boundingBox()
  await seek(135)
  const middle = await positions()
  await seek(200)
  const end = await positions()
  for (const i of [0, 1]) {
    expect(Math.abs(from[i] - start[i])).toBeLessThanOrEqual(1)
    expect(middle[i]).toBeGreaterThan(start[i] + 3)
    expect(middle[i]).toBeLessThan(end[i] - 3)
    expect(end[i]).toBeGreaterThan(start[i] + 25)
  }
  const target = await page.locator('[data-fold-count="edited"] [data-fold-number]').boundingBox()
  const landed = await ghost.boundingBox()
  expect(target!.x - origin!.x).toBeGreaterThan(150)
  expect(landed!.x).toBeLessThan(target!.x + target!.width)
  expect(landed!.x + landed!.width).toBeGreaterThan(target!.x)
  expect(landed!.y).toBeLessThan(target!.y + target!.height)
  expect(landed!.y + landed!.height).toBeGreaterThan(target!.y)
  await page.clock.resume()
})

test('失敗した作業は、畳みを開いた先の行にも見出しと同じ赤い失敗の数で出る', async ({ page }, info) => {
  const input = await live(page, info)
  const past = Date.now() - 120000
  input.push([answer('1つ目を確かめました。')], undefined, past)
  input.push([toolUse('ok-1', 'Bash')], undefined, past)
  input.push([result('ok-1')], {}, past)
  input.push([answer('1つ目は問題ありませんでした。')], undefined, past)
  input.push([answer('2つ目もお願い。')], undefined, past, true)
  input.push([answer('2つ目を確かめています。')], undefined, past)
  input.push([toolUse('bad-1', 'Bash')], undefined, past)
  input.push([failure('bad-1')], {}, past)
  input.push([toolUse('bad-2', 'Read', 'src/missing.ts')], undefined, past)
  input.push([failure('bad-2', 'File does not exist')], {}, past)
  input.push([answer('2つ目は失敗しました。')], undefined, past)
  await input.send()
  await expect(page.locator(fold)).toHaveCount(2, arrived)
  await expect(page.locator(fold).last().locator('[data-fold-count="failed"]')).toHaveText('失敗 2')
  await expect(page.locator(fold).first().locator('[data-fold-count="failed"]')).toHaveCount(0)
  await shot(page, '05-失敗-収納後')
  await page.locator(fold).first().getByRole('button').click()
  await page.locator(fold).last().getByRole('button').click()
  await expect(page.locator(activity)).toHaveCount(2)
  await expect(page.locator(activity).first().getByTestId('activity-failed')).toHaveCount(0)
  await expect(page.locator(activity).last().getByTestId('activity-failed')).toHaveText('失敗 2')
  const color = (selector: string) => page.locator(selector).first().evaluate(el => getComputedStyle(el).color)
  expect(await color('[data-testid="activity-failed"]')).toBe(await color('[data-fold-slot="failed"]'))
  await shot(page, '05-失敗-開いた先')
})

test('幅で切れた1行も全文を開ける。新規書き込みの16行はプレビューと詳細に重複しない', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 780 })
  const input = await live(page, info)
  const long = 'const message = "' + '調整'.repeat(70) + '末尾"'
  input.push([toolUse('edit')])
  input.push([result('edit')], edit([`+${long}`]))
  await input.send()
  const more = page.getByTestId('diff-preview-more')
  await expect(more).toBeVisible(arrived)
  await expect(page.locator('.diff-preview-code')).toHaveCount(1)
  expect(await page.locator('.diff-preview-code').evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
  await more.click()
  await expect(page.getByTestId('diff-view')).toContainText('末尾')
  await expect(page.locator('.diff-preview-lines')).toHaveCount(0)
  await page.waitForTimeout(6200)
  await expect(page.getByTestId('diff-view')).toBeVisible()
  await page.getByTestId('diff-preview-collapse').click()
  await page.mouse.move(1, 1)
  input.push([toolUse('new', 'Write', 'src/rates.ts')])
  input.push([result('new')], { type: 'create', filePath: 'src/rates.ts', content: Array.from({length: 20}, (_, i) => `const rate${i} = ${i}`).join('\n') })
  await input.send()
  await expect(page.locator(preview)).toHaveCount(2, arrived)
  const second = page.locator(preview).last()
  await expect(second.locator('[data-line-kind="insert"]')).toHaveCount(16)
  await expect(second.locator('[data-line-kind="delete"]')).toHaveCount(0)
  await expect(second.getByTestId('diff-preview-count')).toHaveText('+20 −0')
  await shot(page, '04-狭い画面-新規ファイル')
  await page.locator(activity).getByRole('button').click()
  const details = page.locator('[data-kind="tool_call"]').last()
  await details.getByRole('button').first().click()
  await expect(details.getByTestId('diff-view')).toHaveCount(1)
  await expect(page.locator(preview)).toHaveCount(1)
  await details.getByRole('button').first().click()
  await expect(page.locator(preview)).toHaveCount(2)
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(second.locator('.diff-preview-sign').first()).toHaveText('+')
})

test('選択範囲の途中、焦点、接触の間は読んでいた行を取り上げず、ターミナルへ切り替えている間に期限を過ぎた行は戻ると畳まれている', async ({ page }, info) => {
  await instrument(page)
  await page.clock.install()
  const input = await live(page, info)
  input.push([answer('変更の前に内容を確認します。')])
  input.push([thought('まだ読んでいる記録です。'), toolUse('start','Read')])
  input.push([result('start')], {})
  input.push([answer('処理を続けます。')])
  await input.send()
  await expect(page.locator(thinking)).toBeVisible(arrived)
  await expect(page.locator(activity)).toContainText('読み取り')
  await page.locator(thinking).hover()
  await page.clock.pauseAt(new Date(Date.now() + 600))
  await page.evaluate(() => {
    const answers = document.querySelectorAll('[data-kind="assistant_text"]')
    const range = document.createRange()
    range.setStartBefore(answers[0]); range.setEndAfter(answers[1])
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
  })
  await page.mouse.move(1, 1)
  await page.clock.fastForward(8000)
  await expect(page.locator(thinking)).toBeVisible()
  await expect(page.locator(activity)).toBeVisible()
  await page.locator(activity).getByRole('button').press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(page.locator(activity).getByRole('button')).toBeFocused()
  await page.locator(thinking).dispatchEvent('pointerdown', { pointerId: 12, pointerType: 'touch' })
  await page.evaluate(() => getSelection()!.removeAllRanges())
  await page.clock.fastForward(8000)
  await expect(page.locator(thinking)).toBeVisible()
  await expect(page.locator(activity)).toBeVisible()
  await page.locator(thinking).dispatchEvent('pointercancel', { pointerId: 12, pointerType: 'touch' })
  await page.getByTestId('terminal-toggle').press('Enter')
  await expect(page.getByTestId('transcript-tree')).toBeHidden()
  await page.clock.fastForward(8000)
  await page.evaluate(() => { window.foldAnimations.length = 0 })
  await page.getByTestId('terminal-toggle').press('Enter')
  await expect(page.getByTestId('transcript-tree')).toBeVisible()
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '3')
  await expect(page.locator(thinking)).toHaveCount(0)
  await expect(page.locator(activity)).toHaveCount(0)
  await expect(page.getByText('変更の前に内容を確認します。')).toHaveCount(0)
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([])
})

async function suppressedMotion(quiet: 'reduce' | 'calm' | 'still', page: Page, info: TestInfo) {
  if (quiet === 'reduce') await page.emulateMedia({ reducedMotion: 'reduce' })
  else await page.request.put('/api/settings', { data: { motion_quiet: quiet } })
  await instrument(page)
  const input = await live(page, info)
  input.push([thought('表示を保つ内容です。')])
  await input.send()
  await expect(page.locator(thinking)).toBeVisible(arrived)
  await page.waitForTimeout(3200)
  await expect(page.locator(thinking)).toBeVisible()
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1', { timeout: 4000 })
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([
    expect.objectContaining({ name: 'fold-gather', transform: false, duration: quiet === 'calm' ? 100 : 80 }),
  ])
  await page.locator(fold).getByRole('button').press('Enter')
  input.push([thought('開いたまま受け取りました。')])
  await input.send()
  await expect(page.locator(thinking)).toHaveCount(2, arrived)
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '2')
  await page.locator(fold).getByRole('button').press('Space')
  await expect(page.locator(thinking)).toHaveCount(0)
  expect(await page.evaluate(() => window.foldAnimations.length)).toBe(1)
}

test('動きの抑制 reduce は時計だけ残して移動と縮小を省く', async ({ page }, info) => {
  await suppressedMotion('reduce', page, info)
})

test('動きの抑制 calm は時計だけ残して移動と縮小を省く', async ({ page }, info) => {
  await suppressedMotion('calm', page, info)
})

test('動きの抑制 still は時計だけ残して移動と縮小を省く', async ({ page }, info) => {
  await suppressedMotion('still', page, info)
})

test('作業中も上下のぼかしは送れる側の32pxだけで、本文全体はマスクしない', async ({ page }, info) => {
  const input = await live(page, info)
  const tree = page.getByTestId('transcript-tree')
  const edges = () => tree.evaluate(el => {
    const edge = el.parentElement!.querySelector('.transcript-edges')!
    const styles = ['::before', '::after'].map(p => getComputedStyle(edge, p))
    return {
      mask: getComputedStyle(el).maskImage,
      pointer: getComputedStyle(edge).pointerEvents,
      strips: styles.map(s => s.backgroundImage.includes('linear-gradient') ? s.height : null),
    }
  })
  const expected = (start: boolean, end: boolean) => ({
    mask: 'none', pointer: 'none', strips: [start ? '32px' : null, end ? '32px' : null],
  })
  await expect.poll(edges).toEqual(expected(false, false))
  for (let i = 0; i < 48; i++) input.push([answer(`確認した記録 ${i}`)])
  await input.send()
  await expect.poll(edges, arrived).toEqual(expected(true, false))
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight / 2 })
  await expect.poll(edges).toEqual(expected(true, true))
  await tree.evaluate(el => { el.scrollTop = 0 })
  await expect.poll(edges).toEqual(expected(false, true))
})

test('上端の長い差分をしまっても次の回答の位置を守り、読み終えたら最新へ戻れる', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  for (let i = 0; i < 36; i++) input.push([answer(`前の回答 ${i}`)])
  input.push([toolUse('tall')])
  input.push([result('tall')], edit(Array.from({ length: 22 }, (_, i) => `${i % 2 ? '+' : '-'}const price${i} = ${i};`)))
  const id = input.push([answer('この回答の位置を固定する')]) + '.0'
  for (let i = 0; i < 28; i++) input.push([answer(`続きの回答 ${i}`)])
  await input.send()
  const tree = page.getByTestId('transcript-tree')
  await expect.poll(() => page.getByTestId('transcript-status').getAttribute('data-row-count'), arrived).toBe('69')
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight * .48 })
  await expect(page.locator(preview)).toBeAttached(arrived)
  await page.locator(preview).evaluate(el => {
    const box = el.closest('[data-testid="transcript-tree"]')!
    box.scrollTop += el.getBoundingClientRect().bottom - box.getBoundingClientRect().top - 70
  })
  await page.waitForTimeout(350)
  const row = page.locator(`[data-row-id="${id}"]`)
  const top = () => row.evaluate(el => el.getBoundingClientRect().top - el.closest('[data-testid="transcript-tree"]')!.getBoundingClientRect().top)
  const before = await top()
  expect(before).toBeGreaterThan(0)
  expect(before).toBeLessThan(120)
  await expect(page.getByTestId('transcript-to-latest')).toBeVisible()
  await expect(page.locator(preview)).toHaveCount(0, { timeout: 10000 })
  await page.waitForTimeout(600)
  expect(Math.abs(await top() - before)).toBeLessThanOrEqual(2)
  expect((await page.evaluate(() => window.foldAnimations)).some(a => a.name === 'fold-gather')).toBe(true)
  await page.getByTestId('transcript-to-latest').click()
  await expect.poll(() => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
  await page.getByTestId('composer-input').fill('入力欄を\n伸ばす\n試験')
  await expect.poll(() => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
  const overlap = await page.locator(record).evaluateAll(list => list.slice(1).some((row, i) =>
    list[i].getBoundingClientRect().bottom - row.getBoundingClientRect().top > 1))
  expect(overlap).toBe(false)
})

test('見えていない間も時計は進み、過ぎた物は動きなしでしまう。回収中に触れば読み直せる', async ({ page, context }, info) => {
  await instrument(page)
  await page.clock.install()
  const input = await live(page, info)
  for (let i = 0; i < 54; i++) input.push([answer(`確認した内容 ${i}`)])
  input.push([thought('最後に届いた思考')])
  await input.send()
  await expect(page.locator(thinking)).toBeVisible(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.some(a => a.name === 'fold-enter'))).toBe(true)
  const tree = page.getByTestId('transcript-tree')
  await tree.hover({ position: { x: 32, y: 50 } })
  await page.mouse.wheel(0, -10000)
  await page.mouse.move(1, 1)
  await expect(tree).toHaveAttribute('data-edge-y', 'end')
  await expect(page.locator(thinking)).toHaveCount(0)
  const gathers = () => page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-gather'))
  const top = await tree.evaluate(el => el.scrollTop)
  await page.waitForTimeout(4400)
  await expect(tree).toHaveAttribute('data-edge-y', 'end')
  expect(Math.abs(await tree.evaluate(el => el.scrollTop) - top)).toBeLessThanOrEqual(2)
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(tree.getByText('確認した内容 53', { exact: true })).toBeInViewport()
  await expect(page.locator(thinking)).toHaveCount(0)
  await expect(page.locator(fold).last()).toHaveAttribute('data-filed-count', '1')
  expect(await gathers()).toEqual([])
  input.push([thought('裏へ回る前の思考')])
  await input.send()
  await expect(page.locator(thinking)).toBeInViewport(arrived)
  await page.locator(thinking).hover()
  const cdp = await context.newCDPSession(page)
  await page.evaluate(() => { document.addEventListener('visibilitychange', () => {
    if (document.hidden) document.body.dataset.wasHidden = 'yes'
  }) })
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  const other = await context.newPage()
  await other.bringToFront()
  const actual = await page.evaluate(() => document.hidden)
  if (!actual) {
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }
  console.log('裏タブの入力', actual ? '実タブ切替' : 'headless：visibilitychange の模擬')
  await page.waitForTimeout(4500)
  await other.close()
  await page.bringToFront()
  if (!actual) await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await expect(page.locator('body')).toHaveAttribute('data-was-hidden', 'yes')
  await expect(page.locator(thinking)).toHaveCount(0)
  await page.mouse.move(1, 1)
  expect(await gathers()).toEqual([])
  await expect.poll(() => tree.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(2)
  input.push([thought('回収の途中で触る思考')])
  await input.send()
  await expect(page.locator(thinking)).toBeInViewport(arrived)
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 300)))
  for (let i = 0; i < 90 && !await page.locator('[data-fold-ghost]').count(); i++) await page.clock.runFor(50)
  await expect(page.locator('[data-fold-ghost]')).toHaveCount(1)
  await page.locator(thinking).dispatchEvent('pointerover', { pointerType: 'mouse' })
  await expect(page.locator('[data-fold-ghost]')).toHaveCount(0)
  await page.clock.fastForward(8000)
  await expect(page.locator(thinking)).toBeVisible()
  await page.locator(thinking).dispatchEvent('pointerout', { pointerType: 'mouse' })
  await page.clock.runFor(550)
  await expect(page.locator(thinking)).toBeVisible()
  await page.clock.runFor(177)
  await expect(page.locator(thinking)).toHaveCount(1)
  await expect(page.locator('[data-fold-ghost]')).toHaveCount(1)
  await page.clock.runFor(2)
  await expect(page.locator(thinking)).toHaveCount(0)
  await page.clock.resume()
  await expect.poll(() => tree.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(2)
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-enter').length)).toBe(3)
})

test('再接続でも枝分かれ後の再読でも動かさず、その後の新着は見せる', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  input.push([thought('過去の作業'), answer('ここまでを引き継ぎます。')], undefined, Date.now() - 60000)
  await input.send()
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1', arrived)
  await page.locator(fold).getByRole('button').click()
  await expect(page.locator(thinking)).toBeVisible()
  await page.evaluate(() => window.seenSockets.at(-1)!.close())
  await expect.poll(() => page.evaluate(() => window.seenSockets.length), arrived).toBeGreaterThan(1)
  await expect(page.locator(fold)).toHaveAttribute('data-expanded', 'false', arrived)
  await showTerminal(page)
  await fireHook(page, 'Stop', '{"last_assistant_message":"ここまでを引き継ぎます。"}')
  await page.getByTestId('zoom-toggle').click()
  const branch = page.getByTestId('branch-card')
  await expect(branch).toBeEnabled(arrived)
  await branch.click()
  await expect(page.getByTestId('session-view')).toHaveCount(2, { timeout: 60000 })
  const pane = page.getByTestId('session-view').filter({ has: page.getByTestId('branch-badge') })
  await expect(pane).toHaveCount(1, arrived)
  const send = async () => {
    await writeFile(info.outputPath('session.jsonl'), input.lines.join('\n') + '\n')
    const box = pane.getByTestId('composer-input')
    await box.fill(`jsonl ${info.outputPath('session.jsonl')}`)
    await box.press('Control+Enter')
  }
  await send()
  await expect(pane.locator(fold)).toHaveAttribute('data-filed-count', '1', arrived)
  await expect(pane.locator(thinking)).toHaveCount(0)
  expect(await page.evaluate(() => window.foldAnimations)).toHaveLength(0)
  input.push([thought('枝で初めての新着')])
  await send()
  await expect(pane.locator(thinking)).toBeVisible(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-enter').length)).toBe(1)
})

const spoken = '[data-kind="assistant_text"]'
const bubble = '[data-kind="user_message"]'

async function colorOf(page: Page, text: string) {
  return page.getByText(text, { exact: true }).first().evaluate(el => getComputedStyle(el).color)
}

test('途中の発言は思考・コマンドと一緒に1つの畳みに入り、最終回答だけが外に残る。開くと最終回答と同じ字の色で出る', async ({ page }, info) => {
  const input = await live(page, info)
  const past = Date.now() - 120000
  input.push([thought('手順を考えます。')], undefined, past)
  input.push([answer('まず合計の関数を確認します。'), toolUse('look', 'Read')], undefined, past)
  input.push([result('look')], {}, past)
  input.push([thought('次は直し方です。')], undefined, past)
  input.push([answer('数量を掛ける形に直します。'), toolUse('fix', 'Bash')], undefined, past)
  input.push([result('fix')], {}, past)
  input.push([answer('結論です。数量を掛けて合算するように直しました。')], undefined, past)
  await input.send()
  await expect(page.locator(fold)).toHaveCount(1, arrived)
  await expect(page.locator(fold)).toContainText('思考 2')
  await expect(page.locator(fold)).toContainText('発言 2')
  await expect(page.locator(fold)).toContainText('コマンド 1')
  await expect(page.locator(fold)).toContainText('読み取り 1')
  await expect(page.locator(spoken)).toHaveCount(1)
  await expect(page.locator(spoken)).toContainText('結論です')
  await expect(page.locator(thinking)).toHaveCount(0)
  await shot(page, '06-途中の発言-閉じた畳み')
  await page.locator(fold).getByRole('button').click()
  await expect(page.locator(spoken)).toHaveCount(3)
  await expect(page.locator(thinking)).toHaveCount(2)
  await expect(page.locator(activity)).toHaveCount(2)
  const order = await page.locator(record).evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.kind))
  expect(order.slice(order.indexOf('fold'))).toEqual(['fold', 'thinking', 'assistant_text', 'activity', 'thinking', 'assistant_text', 'activity', 'assistant_text'])
  await expect(page.locator(spoken).first().locator('[data-expandable="true"], button:not([data-testid="copy-message"])')).toHaveCount(0)
  const midColor = await colorOf(page, 'まず合計の関数を確認します。')
  expect(midColor).toBe(await colorOf(page, '結論です。数量を掛けて合算するように直しました。'))
  expect(midColor).not.toBe(await colorOf(page, '手順を考えます。'))
  await shot(page, '06-途中の発言-開いた畳み')
})

test('ストリームで届いた途中の発言は、読める間だけ外に出てから畳みへしまわれ、最終回答は外に残る', async ({ page }, info) => {
  const input = await live(page, info)
  input.push([answer('先に中身を確認します。'), toolUse('look', 'Read')])
  input.push([result('look')], {})
  input.push([answer('確認できました。これが最終回答です。')])
  await input.send()
  const mid = page.locator(spoken).filter({ hasText: '先に中身を確認します。' })
  await expect(mid).toBeVisible(arrived)
  await expect(page.locator(spoken).filter({ hasText: 'これが最終回答です' })).toBeVisible()
  await shot(page, '07-ストリーム-見せている間')
  await page.waitForTimeout(2000)
  await expect(mid).toBeVisible()
  await expect(mid).toHaveCount(0, { timeout: 6000 })
  await expect(page.locator(fold)).toContainText('発言 1')
  await expect(page.locator(spoken)).toHaveCount(1)
  await expect(page.locator(spoken)).toContainText('これが最終回答です')
  await shot(page, '07-ストリーム-しまった後')
})

const 完了 = (task: string) => `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n<summary>裏の作業 ${task} が終わりました</summary>\n</task-notification>`

const 道具 = toolUse

function 待ちながらの依頼(input: ReturnType<typeof records>, past: number) {
  for (const [n, 待ち] of [[1, 'サーバ側の試験の終わりを待っています。'], [2, '画面の試験の終わりを待っています。'], [3, '本物での通しの終わりを待っています。']] as const) {
    input.push([thought(`段取り ${n} を考えます。`)], undefined, past)
    input.push([道具(`run-${n}`, 'Bash')], undefined, past)
    input.push([result(`run-${n}`)], { stdout: '', backgroundTaskId: `w${n}` }, past)
    input.push([answer(待ち)], undefined, past)
    input.push([answer(完了(`w${n}`))], undefined, past, true, { origin: { kind: 'task-notification' }, isMeta: true })
  }
  input.push([道具('last', 'Bash')], undefined, past)
  input.push([result('last')], {}, past)
}

async function 待つ間の報告も1つの畳みに入る(page: Page, info: TestInfo, 幅: number, 高さ: number) {
  await page.setViewportSize({ width: 幅, height: 高さ })
  const input = await live(page, info)
  const past = Date.now() - 120000
  待ちながらの依頼(input, past)
  input.push([answer('全部通りました。これが最終回答です。')], undefined, past)
  await input.send()
  const 並び = () => page.locator(record).evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.kind))
  await expect.poll(並び, arrived).toEqual(['user_message', 'fold', 'assistant_text'])
  await expect(page.locator(spoken)).toContainText('これが最終回答です')
  await shot(page, `09-1つの畳み-閉じた-${幅}`)
  await page.locator(fold).getByRole('button').click()
  await expect.poll(並び).toEqual([
    'user_message', 'fold', 'fold', 'assistant_text', 'fold', 'assistant_text', 'fold', 'assistant_text', 'fold', 'fold-end', 'assistant_text',
  ])
  await expect(page.getByText('画面の試験の終わりを待っています。')).toBeVisible()
  expect(await colorOf(page, '画面の試験の終わりを待っています。')).toBe(await colorOf(page, '全部通りました。これが最終回答です。'))
  await shot(page, `09-1つの畳み-開いた-${幅}`)
  await page.locator(fold).nth(2).getByRole('button').click()
  await expect(page.locator(bubble).filter({ hasText: '裏の作業 w1 が終わりました' })).toBeVisible()
  await shot(page, `09-1つの畳み-中も開いた-${幅}`)
  await page.locator('[data-kind="fold-end"]').getByRole('button').click()
  await expect.poll(並び).toEqual(['user_message', 'fold', 'assistant_text'])
  await expect(page.locator(fold)).toBeVisible()
}

test('パソコンの幅で、裏の作業を待つ間の報告も1つの畳みに入り、開くと中が今までどおりの並びになる', async ({ page }, info) => {
  await 待つ間の報告も1つの畳みに入る(page, info, 990, 750)
})

test('スマホの幅で、裏の作業を待つ間の報告も1つの畳みに入り、開くと中が今までどおりの並びになる', async ({ page }, info) => {
  await 待つ間の報告も1つの畳みに入る(page, info, 390, 844)
})

async function 面の並び(page: Page) {
  return page.locator('[data-fold-plane]').evaluateAll(planes => {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
    const 明るさ = (color: string) => {
      canvas.fillStyle = color
      canvas.fillRect(0, 0, 1, 1)
      const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3)
        .map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const 地 = 明るさ(getComputedStyle(document.body).backgroundColor)
    return planes.map(plane => {
      const { left, right, top, bottom } = plane.getBoundingClientRect()
      return { left, right, top, bottom, 地との比: (明るさ(getComputedStyle(plane).backgroundColor) + 0.05) / (地 + 0.05) }
    })
  })
}

async function 開いた範囲が面で包まれる(page: Page, info: TestInfo, 幅: number, 高さ: number) {
  await page.setViewportSize({ width: 幅, height: 高さ })
  const input = await live(page, info)
  const past = Date.now() - 120000
  待ちながらの依頼(input, past)
  input.push([answer('全部通りました。これが最終回答です。')], undefined, past)
  await input.send()
  await expect(page.locator(spoken)).toContainText('これが最終回答です', arrived)
  expect(await 面の並び(page)).toEqual([])
  const 読む面 = (await page.getByTestId('transcript-tree').boundingBox())!
  const 札 = page.locator('[data-fold-card="outer"] > [data-fold-motion]')
  await expect(札).toHaveCount(1)
  const 畳んだ札 = (await 札.boundingBox())!
  expect(畳んだ札.x, '畳んだ1行のカードも左端から').toBeCloseTo(読む面.x, 0)
  expect(畳んだ札.width / 読む面.width, '畳んだ1行のカードも読む面の9割').toBeCloseTo(0.9, 2)
  expect(畳んだ札.height, '1行ぶんの高さ').toBeLessThan(32)
  expect(await 札.evaluate(el => getComputedStyle(el, '::before').backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  const 要約 = page.locator('[data-fold-target]').first()
  const 畳んだ要約 = (await 要約.boundingBox())!

  await page.mouse.click(畳んだ札.x + 畳んだ札.width - 8, 畳んだ札.y + 2)
  await expect(page.locator(fold)).toHaveCount(5)
  const 開いた要約 = (await 要約.boundingBox())!
  expect([開いた要約.x, 開いた要約.y].map(Math.round), '開いても要約の字は動かない').toEqual([畳んだ要約.x, 畳んだ要約.y].map(Math.round))
  const [外だけ, ...ほか] = await 面の並び(page)
  expect(ほか).toEqual([])
  expect(外だけ!.地との比, '地と見分けられる濃さ').toBeGreaterThan(1.15)
  expect(外だけ!.left).toBeCloseTo(読む面.x, 0)
  expect((外だけ!.right - 外だけ!.left) / 読む面.width, '幅は読む面の9割').toBeCloseTo(0.9, 2)
  const 中の行 = page.locator('[data-inside-fold] .transcript-scaled > *')
  for (const 右 of await 中の行.evaluateAll(all => all.map(el => el.getBoundingClientRect().right)))
    expect(右, '中の行も面からはみ出さない').toBeLessThanOrEqual(外だけ!.right + 0.5)
  const 見出し = (await page.locator(fold).first().boundingBox())!
  const 終わり = (await page.locator('[data-kind="fold-end"]').boundingBox())!
  const 最終回答 = (await page.locator(spoken).last().boundingBox())!
  expect(外だけ!.top).toBeLessThanOrEqual(見出し.y)
  expect(外だけ!.bottom).toBeGreaterThanOrEqual(終わり.y + 終わり.height)
  expect(外だけ!.bottom).toBeLessThanOrEqual(最終回答.y + 1)

  const 中の札 = page.locator('[data-fold-card="inner"] > [data-fold-motion]').first()
  const 札の端 = await 中の札.evaluate(el => {
    const { left, right, top, bottom } = el.getBoundingClientRect()
    const 地 = getComputedStyle(el, '::before')
    return { left: left + parseFloat(地.left), right: right - parseFloat(地.right), top, bottom }
  })
  for (const [x, y, 所] of [
    [札の端.left + 1, (札の端.top + 札の端.bottom) / 2, '左の端'], [札の端.right - 1, (札の端.top + 札の端.bottom) / 2, '右の端'],
    [札の端.left + 60, 札の端.top + 1, '上の端'], [札の端.left + 60, 札の端.bottom - 1, '下の端'],
  ] as const) {
    expect(await 中の札.evaluate((el, at) => el.querySelector('button')!.contains(document.elementFromPoint(at.x, at.y)), { x, y }), `中のカードは${所}でも押せる`).toBe(true)
  }
  const 中の見出し = page.locator(fold).nth(1)
  const 中の要約 = 中の見出し.locator('[data-fold-target]')
  const 閉じた中の要約 = (await 中の要約.boundingBox())!
  await 中の札.getByRole('button').click()
  await expect(中の見出し).toHaveAttribute('data-expanded', 'true')
  expect(Math.abs((await 中の要約.boundingBox())!.y - 閉じた中の要約.y), '中のカードも、開いて要約の字が動かない').toBeLessThanOrEqual(0.5)
  await 中の見出し.getByRole('button').click()
  await expect(page.locator('[data-fold-plane]')).toHaveCount(1)

  await page.locator(fold).nth(2).getByRole('button').click()
  await page.locator(activity).first().getByRole('button').first().click()
  await expect(page.locator('[data-fold-plane]')).toHaveCount(3)
  await shot(page, `10-開いた範囲の面-${幅}`)
  const 面 = await 面の並び(page)
  for (const [n, 内] of 面.slice(1).entries()) {
    const 外 = 面[n]!
    expect(内.left).toBeGreaterThan(外.left)
    expect(内.right).toBeLessThan(外.right)
    expect(内.top).toBeGreaterThan(外.top)
    expect(内.bottom, `${n + 2}段目の面の下の端が、外の面の内側にある`).toBeLessThan(外.bottom - 2)
    expect(Math.max(内.地との比, 外.地との比) / Math.min(内.地との比, 外.地との比), `${n + 2}段目が外の面と見分けられる`).toBeGreaterThan(1.1)
  }
  await page.locator('[data-kind="fold-end"]').getByRole('button').click()
  await expect(page.locator('[data-fold-plane]')).toHaveCount(0)
}

test('パソコンの幅で、畳みを開いたとき、開いた範囲が地と見分けられる濃さの面で包まれ、中の畳みとまとめ行を開いた範囲も、その内側に収まる別の濃さの面になる', async ({ page }, info) => {
  await 開いた範囲が面で包まれる(page, info, 990, 900)
})

test('スマホの幅で、畳みを開いたとき、開いた範囲が地と見分けられる濃さの面で包まれ、中の畳みとまとめ行を開いた範囲も、その内側に収まる別の濃さの面になる', async ({ page }, info) => {
  await 開いた範囲が面で包まれる(page, info, 390, 900)
})

test('作業が続いている間も、前の待ちの報告は次の作業が始まるとしまわれ、外には最新の1つだけが残る', async ({ page }, info) => {
  const input = await live(page, info)
  input.push([toolUse('run', 'Bash')])
  input.push([result('run')], { stdout: '', backgroundTaskId: 'w1' })
  input.push([answer('試験の終わりを待っています。')])
  await input.send()
  const 待ち = page.locator(spoken).filter({ hasText: '試験の終わりを待っています。' })
  await expect(待ち).toBeVisible(arrived)
  await page.waitForTimeout(6000)
  await expect(待ち, '次の作業が始まるまでは外に残る').toBeVisible()
  input.push([answer(完了('w1'))], undefined, Date.now(), true, { origin: { kind: 'task-notification' }, isMeta: true })
  input.push([answer('終わりました。最終回答です。')])
  await input.send()
  await expect(page.locator(spoken).filter({ hasText: '最終回答です' })).toBeVisible(arrived)
  await expect(待ち).toHaveCount(0, { timeout: 15000 })
  await expect(page.locator(fold)).toHaveCount(1, { timeout: 15000 })
  await expect(page.locator(fold)).toContainText('発言 1')
  await expect(page.locator(fold)).toContainText('吹き出し 1')
})

test('他セッションからの吹き出しは、見せた後に畳みへしまわれ、開くと外にいたときと同じ見た目で出る', async ({ page }, info) => {
  const input = await live(page, info)
  const note = '別のセッションからの連絡です。ビルドが終わりました。'
  input.push([answer(note)], undefined, Date.now(), true, { origin: { kind: 'peer', name: 'sample-peer' }, promptSource: 'system', isMeta: true })
  input.push([answer('連絡を受け取りました。')])
  await input.send()
  const peer = page.locator(bubble).filter({ hasText: note })
  await expect(peer).toBeVisible(arrived)
  const look = (row: Locator) => row.evaluate(el => {
    const surfaces = [el, ...el.querySelectorAll('*')].map(node => {
      const style = getComputedStyle(node)
      return [style.backgroundColor, style.borderTopColor, style.borderTopWidth, style.color, style.fontSize, style.borderTopLeftRadius].join('|')
    })
    return [...new Set(surfaces)].sort()
  })
  const outside = await look(peer)
  await shot(page, '08-吹き出し-見せている間')
  await expect(peer).toHaveCount(0, { timeout: 7000 })
  await expect(page.locator(fold)).toContainText('吹き出し 1')
  await shot(page, '08-吹き出し-しまった後')
  await page.locator(fold).getByRole('button').click()
  await expect(peer).toBeVisible()
  expect(await look(peer)).toEqual(outside)
  await expect(peer.locator('button:not([data-testid="copy-message"])')).toHaveCount(0)
  await shot(page, '08-吹き出し-開いた畳み')
})

async function 長い吹き出しがしまわれるまで(page: Page, info: TestInfo, 右端から: number | null) {
  const input = await live(page, info)
  const last = (await page.locator('[data-kind="user_message"]').last().boundingBox())!
  const pane = (await page.getByTestId('transcript-tree').boundingBox())!
  const spot = { x: pane.x + 120, y: last.y + last.height + 70 }
  if (右端から === null) await page.mouse.move(spot.x, spot.y)
  input.push([answer('見本の連絡です。' + '長めの知らせを何行か書いた見本の文です。'.repeat(20))], undefined, Date.now(), true,
    { origin: { kind: 'peer', name: 'sample-peer' }, promptSource: 'system', isMeta: true })
  await input.send()
  const peer = page.locator(bubble).filter({ hasText: '見本の連絡です。' })
  await expect(peer).toBeVisible(arrived)
  const box = (await peer.boundingBox())!
  const at = 右端から === null ? spot : { x: box.x + box.width - 右端から, y: box.y + box.height / 2 }
  if (右端から !== null) await page.mouse.move(at.x, at.y)
  expect(await peer.evaluate((row, { x, y }) => row.contains(document.elementFromPoint(x, y)), at)).toBe(true)
  await expect(peer).toHaveCount(0, { timeout: 7000 })
}

test('長い吹き出しも、止まっているマウスの下へ流れてきただけなら、思考やコマンドと同じ時間でしまう', async ({ page }, info) => {
  await 長い吹き出しがしまわれるまで(page, info, null)
})

test('長い吹き出しも、横の余白にマウスが在るだけなら、思考やコマンドと同じ時間でしまう', async ({ page }, info) => {
  await 長い吹き出しがしまわれるまで(page, info, 8)
})

test('長い吹き出しも、ホイールで送ってマウスの下へ来ただけなら、思考やコマンドと同じ時間でしまう', async ({ page }, info) => {
  const input = await live(page, info)
  const past = Date.now() - 60000
  for (let i = 0; i < 24; i++) input.push([answer(`前の説明 ${i}`)], undefined, past)
  input.push([answer('見本の連絡です。' + '長めの知らせを何行か書いた見本の文です。'.repeat(20))], undefined, Date.now(), true,
    { origin: { kind: 'peer', name: 'sample-peer' }, promptSource: 'system', isMeta: true })
  const pane = (await page.getByTestId('transcript-tree').boundingBox())!
  const spot = { x: pane.x + 120, y: pane.y + 60 }
  await page.mouse.move(spot.x, spot.y)
  await input.send()
  const peer = page.locator(bubble).filter({ hasText: '見本の連絡です。' })
  await expect(peer).toBeVisible(arrived)
  const box = (await peer.boundingBox())!
  await page.mouse.wheel(0, -Math.max(120, spot.y + 40 - box.y))
  await expect.poll(async () => (await peer.boundingBox())!.y).toBeGreaterThan(box.y + 60)
  const now = (await peer.boundingBox())!
  await page.mouse.move(spot.x, now.y - 12)
  await page.mouse.wheel(0, 60)
  await expect.poll(() => peer.evaluate((row, { x, y }) => row.contains(document.elementFromPoint(x, y)), { x: spot.x, y: now.y - 12 })).toBe(true)
  await expect(peer).toHaveCount(0, { timeout: 7000 })
})

test('横並びの外でも時計は進み、戻ると畳まれていて動かない', async ({ page }, info) => {
  await instrument(page)
  await page.setViewportSize({ width: 620, height: 780 })
  await openDashboard(page)
  await spawnSession(page)
  await spawnSession(page)
  await page.goto(`/p/local/${encodeURIComponent(WORK_DIR)}`)
  const panes = page.getByTestId('session-view')
  await expect(panes).toHaveCount(2)
  const target = panes.first()
  const input = target.getByTestId('composer-input')
  const file = info.outputPath('session.jsonl')
  for (const line of ['hook SessionStart', 'hook UserPromptSubmit']) {
    await input.fill(line)
    await input.press('Control+Enter')
  }
  await expect(target).toHaveAttribute('data-status', 'working', arrived)
  await writeFile(file, JSON.stringify({ uuid: 'new-thought', type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [thought('横並びの新着')] } }) + '\n')
  await input.fill(`jsonl ${file}`)
  await input.press('Control+Enter')
  const rail = page.getByTestId('group-rail')
  await expect(target.locator(thinking)).toBeInViewport(arrived)
  await page.waitForTimeout(900)
  await rail.evaluate(el => { el.scrollLeft = el.scrollWidth })
  await expect(target.locator(thinking)).not.toBeInViewport()
  await page.waitForTimeout(4500)
  await expect(target.locator(thinking)).toHaveCount(0)
  await rail.evaluate(el => { el.scrollLeft = 0 })
  await expect(target.locator(fold)).toBeInViewport()
  await expect(target.locator(thinking)).toHaveCount(0)
  await expect(target.locator(fold)).toHaveAttribute('data-filed-count', '1')
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-enter').length)).toBe(1)
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-gather'))).toEqual([])
})

test('差分から実際のファイルを開き、表示の途中で動きの設定を変えても収納できる', async ({ page }, info) => {
  await instrument(page)
  const file = info.outputPath('total.ts')
  await writeFile(file, 'export const total = 42;\n')
  const input = await live(page, info, info.outputDir)
  input.push([toolUse('file', 'Edit', file)])
  input.push([result('file')], edit(['-export const total = 0;', '+export const total = 42;'], file))
  await input.send()
  await expect(page.locator(preview)).toBeInViewport(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.map(a => a.name))).toContain('fold-enter')
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1', { timeout: 8200 })
  expect(await page.evaluate(() => window.foldAnimations.map(a => [a.name, a.transform, a.duration]))).toEqual([
    ['fold-enter', true, 208], ['fold-unveil', false, 80], ['fold-gather', false, 80], ['fold-gather', false, 80],
  ])
  await page.locator(fold).getByRole('button').click()
  await page.getByTestId('diff-preview-file').click()
  await expect(page.getByTestId('file-column')).toBeVisible(arrived)
  await expect(page.getByTestId('file-column')).toContainText('42', arrived)
})

test('浮いた入力欄の下に隠れた新着も、期限が来たら読んでいる位置を動かさず、動きなしでしまう', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  for (let i = 0; i < 22; i++) input.push([answer(`計算した行 ${i}`)])
  input.push([thought('入力欄の下に隠す記録')])
  await input.send()
  const tree = page.getByTestId('transcript-tree')
  const row = page.locator(thinking)
  await expect(row).toBeInViewport(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.length)).toBeGreaterThan(0)
  await tree.evaluate(el => { el.scrollTop -= 105 })
  await page.waitForTimeout(400)
  const covered = await row.evaluate(el => {
    const clip = document.querySelector('[data-fold-layer]')!.getBoundingClientRect()
    const line = el.getBoundingClientRect()
    return { top: line.top, bottom: clip.bottom, viewport: innerHeight }
  })
  expect(covered.top).toBeGreaterThan(covered.bottom)
  expect(covered.top).toBeLessThan(covered.viewport)
  const read = tree.getByText('計算した行 18', { exact: true })
  const top = (await read.boundingBox())!.y
  await page.waitForTimeout(4400)
  await expect(row).toHaveCount(0)
  expect(Math.abs((await read.boundingBox())!.y - top)).toBeLessThanOrEqual(2)
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-gather'))).toEqual([])
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1')
  await expect.poll(() => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
})

test('ポインタが行内の別の要素へ移っても、離すまで回収せず、離したら残りだけ進む', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  input.push([thought('名前や数量の表示も確認します。')])
  await input.send()
  const row = page.locator(thinking)
  await expect(row).toBeInViewport(arrived)
  await expect.poll(() => page.evaluate(() => window.foldAnimations.length)).toBeGreaterThan(0)
  await page.waitForTimeout(1700)
  await row.hover({ position: { x: 8, y: 8 } })
  await page.waitForTimeout(2400)
  await row.hover({ position: { x: 100, y: 10 } })
  await page.waitForTimeout(2200)
  await expect(row).toBeVisible()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(900)
  await expect(row).toBeVisible()
  await expect(page.locator(fold)).toHaveAttribute('data-filed-count', '1', { timeout: 2300 })
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-travel'))).toHaveLength(1)
})

test('末尾で読んでいるとき、後着の長い差分とその収納で走る人が入力欄に潜らない', async ({ page }, info) => {
  await instrument(page)
  const input = await live(page, info)
  for (let i = 0; i < 45; i++) input.push([answer(`手順 ${i} を確かめました。`)])
  input.push([thought('計算を確かめます。')])
  await input.send()
  const tree = page.getByTestId('transcript-tree')
  const tail = () => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect(page.locator(thinking)).toBeInViewport(arrived)
  await expect.poll(tail).toBeLessThanOrEqual(2)
  input.push([toolUse('patch')])
  await input.send()
  await expect(page.locator(activity)).toContainText('実行中', arrived)
  input.push([result('patch')], edit(Array.from({ length: 20 }, (_, i) => `${i % 2 ? '+' : '-'}const value${i} = ${i};`)))
  await input.send()
  await expect(page.locator(preview)).toBeVisible(arrived)
  await page.waitForTimeout(450)
  expect(await tail()).toBeLessThanOrEqual(2)
  const footer = page.getByTestId('transcript-working')
  await expect(footer).toBeVisible()
  const checkFooter = async () => {
    const a = await footer.boundingBox()
    const b = await page.getByTestId('input-dock').boundingBox()
    expect(a!.y + a!.height).toBeLessThanOrEqual(b!.y + 1)
  }
  await checkFooter()
  await expect(page.locator(preview)).toHaveCount(0, { timeout: 8500 })
  await page.waitForTimeout(450)
  expect(await tail()).toBeLessThanOrEqual(2)
  await checkFooter()
  await expect(page.getByTestId('transcript-to-latest')).toHaveCount(0)
  expect(await page.evaluate(() => window.foldAnimations.filter(a => a.name === 'fold-travel').length)).toBeGreaterThan(0)
})


test('横に隠れた区画では新着を受け取り続け、戻ると期限内の最新4件だけを見せ、期限を過ぎた物は畳んで出す', async ({ page }, info) => {
  await instrument(page)
  await page.setViewportSize({ width: 620, height: 780 })
  await openDashboard(page)
  await spawnSession(page)
  await spawnSession(page)
  const received = new Set<string>()
  const wanted = new Set<string>()
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (typeof payload !== 'string' || !payload.includes('transcript_append')) return
    for (const item of JSON.parse(payload).nodes ?? []) if (wanted.has(item.id)) received.add(item.id)
  }))
  await page.goto(`/p/local/${encodeURIComponent(WORK_DIR)}`)
  const target = page.getByTestId('session-view').first()
  const input = target.getByTestId('composer-input')
  const tree = target.getByTestId('transcript-tree')
  const rail = page.getByTestId('group-rail')
  const batch = records()
  for (let i = 0; i < 32; i++) batch.push([answer(`既読 ${i}`)], undefined, Date.now() - 60000)
  const file = info.outputPath('initial.jsonl')
  const body = batch.lines.join('\n') + '\n'
  await writeFile(file, body)
  for (const command of ['hook SessionStart', 'hook UserPromptSubmit', `jsonl ${file}`]) {
    await input.fill(command)
    await input.press('Control+Enter')
  }
  await expect(target.getByText('既読 31', { exact: true })).toBeInViewport(arrived)
  const id = await target.getAttribute('data-card-id')
  const meta = await (await page.request.get('/api/sessions')).json() as { card_id: string; claude_session_id: string }[]
  const sid = meta.find(card => card.card_id === id)!.claude_session_id
  expect(sid).toMatch(/^[a-f0-9-]{36}$/)
  const dest = path.join(tmpdir(), 'fake-claude', `${sid}.jsonl`)
  expect(await readFile(dest, 'utf8')).toBe(body)
  await rail.evaluate(el => { el.scrollLeft = el.scrollWidth })
  await expect(tree).not.toBeInViewport()
  await page.mouse.move(1, 1)
  const start = batch.lines.length
  for (let i = 0; i < 9; i++) wanted.add(`${batch.push([thought(`未読 ${i}`)])}.0`)
  await appendFile(dest, batch.lines.slice(start).join('\n') + '\n')
  await expect.poll(() => received.size, arrived).toBe(9)
  await expect(target.locator(thinking)).toHaveCount(0)
  expect(await page.evaluate(() => window.foldAnimations)).toHaveLength(0)
  await rail.evaluate(el => { el.scrollLeft = 0 })
  await expect(target.locator(thinking)).toHaveCount(4)
  await expect(target.locator(fold)).toHaveAttribute('data-filed-count', '5')
  await expect(target.locator(thinking).first()).toContainText('未読 5')
  await expect(target.locator(thinking).last()).toContainText('未読 8')
  await expect.poll(() => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
  await expect(target.locator(fold)).toHaveAttribute('data-filed-count', '9', { timeout: 6500 })
  await rail.evaluate(el => { el.scrollLeft = el.scrollWidth })
  await expect(tree).not.toBeInViewport()
  const next = batch.lines.length
  for (let i = 9; i < 18; i++) wanted.add(`${batch.push([thought(`未読 ${i}`)])}.0`)
  await appendFile(dest, batch.lines.slice(next).join('\n') + '\n')
  await expect.poll(() => received.size, arrived).toBe(18)
  await page.waitForTimeout(4300)
  await page.evaluate(() => { window.foldAnimations.length = 0 })
  await rail.evaluate(el => { el.scrollLeft = 0 })
  await expect(tree).toBeInViewport()
  await expect(target.locator(thinking)).toHaveCount(0)
  await expect(target.locator(fold)).toHaveAttribute('data-filed-count', '18')
  await expect.poll(() => tree.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([])
})

type 離れ方 = 'PJT のタブ' | 'ブラウザのタブ'

async function 離れて戻れる画面(page: Page, info: TestInfo, how: 離れ方) {
  await page.addInitScript(() => {
    if (localStorage.getItem('agentdashboard.pjt-tabs') === null) localStorage.setItem('agentdashboard.pjt-tabs', JSON.stringify({ seeded: true }))
  })
  await instrument(page)
  await page.setViewportSize({ width: 1280, height: 780 })
  const received = new Set<string>()
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (typeof payload === 'string' && payload.includes('transcript_append'))
      for (const item of JSON.parse(payload).nodes ?? []) received.add(item.id)
  }))
  const dir = 一時の置き場('fold-away-a-')
  const input = await live(page, info, dir)
  const view = 見えている(page, 'session-view')
  const id = await view.getAttribute('data-card-id')
  const meta = await (await page.request.get('/api/sessions')).json() as { card_id: string; claude_session_id: string }[]
  const dest = path.join(tmpdir(), 'fake-claude', `${meta.find(card => card.card_id === id)!.claude_session_id}.jsonl`)
  let sent = input.lines.length
  const arrive = async () => {
    await appendFile(dest, input.lines.slice(sent).join('\n') + '\n')
    sent = input.lines.length
  }
  let other: string | undefined
  if (how === 'PJT のタブ') {
    other = 一時の置き場('fold-away-b-')
    const tile = async () => {
      await page.getByTestId('pjt-tabs-home').click()
      await openSession(page, await spawnSession(page, other!))
    }
    await tile()
    await page.getByTestId('pjt-tab').filter({ hasText: path.basename(dir) }).locator('[data-pjt-row]').click()
    await expect(見えている(page, 'transcript-tree')).toBeVisible()
  }
  const leave = async () => {
    if (other) {
      await page.getByTestId('pjt-tab').filter({ hasText: path.basename(other) }).locator('[data-pjt-row]').click()
      await expect(page.locator(`[data-card-id="${id}"]`)).toBeHidden()
      return
    }
    await page.evaluate(() => {
      const native = window.requestAnimationFrame
      const held: FrameRequestCallback[] = []
      window.requestAnimationFrame = callback => held.push(callback)
      Object.assign(window, { 戻す: () => {
        window.requestAnimationFrame = native
        for (const callback of held) native(callback)
        Reflect.deleteProperty(document, 'hidden')
        document.dispatchEvent(new Event('visibilitychange'))
      } })
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
  }
  const back = async (frames: number) => page.evaluate(async ({ card, tab, count }) => {
    const seen: { rows: string[]; tail: number; top: Record<string, number> }[] = []
    const done = new Promise<void>(resolve => {
      const look = () => {
        const tree = document.querySelector<HTMLElement>(`[data-card-id="${card}"] [data-testid="transcript-tree"]`)
        if (tree && !document.hidden && tree.clientHeight > 0) {
          const box = tree.getBoundingClientRect()
          const top: Record<string, number> = {}
          const rows = [...tree.querySelectorAll<HTMLElement>('[data-testid="transcript-row"]')].map(row => {
            const rect = row.getBoundingClientRect()
            if (rect.bottom > box.top && rect.top < box.bottom) top[row.closest<HTMLElement>('[data-row-id]')!.dataset.rowId!] = rect.top - box.top
            return `${row.dataset.kind}:${row.textContent}`
          })
          seen.push({ rows, tail: tree.scrollHeight - tree.clientHeight - tree.scrollTop, top })
        }
        if (seen.length < count) requestAnimationFrame(look)
        else resolve()
      }
      if (tab === null) (window as unknown as { 戻す: () => void }).戻す()
      else [...document.querySelectorAll<HTMLElement>('[data-testid="pjt-tab"]')].find(el => el.textContent?.includes(tab))!.querySelector<HTMLElement>('[data-pjt-row]')!.click()
      requestAnimationFrame(look)
    })
    await done
    return seen
  }, { card: id, tab: other ? path.basename(dir) : null, count: frames })
  return { input, arrive, received, leave, back, tree: page.locator(`[data-card-id="${id}"] [data-testid="transcript-tree"]`) }
}

async function 裏で届いた物は畳んで戻る(page: Page, info: TestInfo, how: 離れ方) {
  const { input, arrive, received, leave, back, tree } = await 離れて戻れる画面(page, info, how)
  const past = Date.now() - 60000
  for (let i = 0; i < 30; i++) input.push([answer(`前の説明 ${i}`)], undefined, past)
  await arrive()
  await expect(tree.getByText('前の説明 29', { exact: true })).toBeInViewport(arrived)
  await leave()
  const start = input.lines.length
  for (let i = 0; i < 4; i++) input.push([thought(`裏の思考 ${i}`)])
  input.push([answer('裏の途中の発言です。'), toolUse('away-read', 'Read')])
  input.push([result('away-read')], {})
  input.push([answer('裏の吹き出しの知らせです。')], undefined, Date.now(), true,
    { origin: { kind: 'peer', name: 'sample-peer' }, promptSource: 'system', isMeta: true })
  input.push([thought('裏の最後の思考')])
  input.push([answer('裏の最終回答です。')])
  const last = JSON.parse(input.lines.at(-1)!).uuid as string
  expect(input.lines.length - start).toBe(9)
  await arrive()
  await expect.poll(() => received.has(`${last}.0`), arrived).toBe(true)
  await page.waitForTimeout(4500)
  await page.evaluate(() => { window.foldAnimations.length = 0 })
  const seen = await back(8)
  for (const frame of seen) {
    expect(frame.rows.filter(row => /^(thinking|activity):|裏の思考|裏の途中の発言|裏の吹き出し|裏の最後の思考/.test(row))).toEqual([])
    expect(frame.tail).toBeLessThanOrEqual(2)
  }
  expect(seen.at(-1)!.rows.some(row => row.includes('裏の最終回答です'))).toBe(true)
  await page.waitForTimeout(600)
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([])
}

async function 裏でしまっても読む行は動かない(page: Page, info: TestInfo, how: 離れ方) {
  const { input, arrive, received, leave, back, tree } = await 離れて戻れる画面(page, info, how)
  input.push([answer('上の作業を始めます。')], undefined, Date.now() - 60000, true)
  for (let i = 0; i < 4; i++) input.push([toolUse(`up-${i}`, 'Read', `/sample/上の記録${i}.ts`)])
  for (let i = 0; i < 40; i++) input.push([answer(`読む行 ${i}`)], undefined, Date.now() - 60000)
  await arrive()
  await expect(tree.getByText('読む行 39', { exact: true })).toBeInViewport(arrived)
  await tree.hover({ position: { x: 32, y: 50 } })
  await page.mouse.wheel(0, -100000)
  await expect(tree.locator(activity)).toHaveCount(1)
  await tree.evaluate(el => {
    const row = el.querySelector('[data-kind="activity"]')!
    el.scrollTop += row.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 60
  })
  await page.mouse.move(1, 1)
  await page.waitForTimeout(400)
  const before = await tree.evaluate(el => {
    const box = el.getBoundingClientRect()
    const row = [...el.querySelectorAll<HTMLElement>('[data-testid="transcript-row"]')].find(row => row.getBoundingClientRect().top >= box.top)!
    return { id: row.closest<HTMLElement>('[data-row-id]')!.dataset.rowId!, top: row.getBoundingClientRect().top - box.top }
  })
  for (let i = 0; i < 4; i++) input.push([result(`up-${i}`)], {})
  input.push([answer('上の作業が終わりました。')])
  const last = JSON.parse(input.lines.at(-1)!).uuid as string
  await arrive()
  await expect.poll(() => received.has(`${last}.0`), arrived).toBe(true)
  await leave()
  await page.waitForTimeout(4500)
  await page.evaluate(() => { window.foldAnimations.length = 0 })
  const seen = await back(8)
  for (const frame of seen) expect(Math.abs(frame.top[before.id]! - before.top)).toBeLessThanOrEqual(2)
  expect(await page.evaluate(() => window.foldAnimations)).toEqual([])
  await tree.evaluate(el => { el.scrollTop = 0 })
  await expect(tree.getByText('上の作業を始めます。', { exact: true })).toBeInViewport()
  await expect(tree.locator(activity)).toHaveCount(0)
  await expect(tree.locator(fold).first()).toHaveAttribute('data-filed-count', '4')
}

test('PJT のタブを裏へ回している間に届いた思考・途中の発言・吹き出しは、戻った最初のコマから畳まれていて、動かない', async ({ page }, info) => {
  await 裏で届いた物は畳んで戻る(page, info, 'PJT のタブ')
})

test('PJT のタブを裏へ回している間に上の行がしまわれても、読んでいた行は同じ高さに在る', async ({ page }, info) => {
  await 裏でしまっても読む行は動かない(page, info, 'PJT のタブ')
})

test('ブラウザのタブを裏へ回している間に届いた思考・途中の発言・吹き出しは、戻った最初のコマから畳まれていて、動かない', async ({ page }, info) => {
  await 裏で届いた物は畳んで戻る(page, info, 'ブラウザのタブ')
})

test('ブラウザのタブを裏へ回している間に上の行がしまわれても、読んでいた行は同じ高さに在る', async ({ page }, info) => {
  await 裏でしまっても読む行は動かない(page, info, 'ブラウザのタブ')
})
