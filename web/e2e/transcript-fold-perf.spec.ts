import { expect, test, type Page } from '@playwright/test'
import { appendFile, readFile, readdir, writeFile } from 'node:fs/promises'
import { loadavg, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { archiveAll, openDashboard, spawnSession, WORK_DIR } from './helpers'
import { answer, edit, records, result, thought, toolUse } from './fold-input'

const output = process.env.FOLD_PERF
const baseline = process.env.FOLD_BEFORE
const original = process.env.FOLD_ORIGINAL
const firstRound = Number(process.env.FOLD_FIRST_ROUND ?? 0)
const rounds = Number(process.env.FOLD_ROUNDS ?? 3)
const seconds = Number(process.env.FOLD_SECONDS ?? 30)
const profile = process.env.FOLD_PROFILE

test.skip(!output, '実測を頼んだときにだけ流す')

async function monitor(page: Page) {
  await page.addInitScript(diagnose => {
    const nodes = new WeakSet<Element>()
    const ids = new Set<string>()
    const breakdown: Record<string, number> = {}
    const windows: number[] = [], intervals: [number, number][] = [], inputs: number[] = []
    const tasks: { start: number; end: number; duration: number }[] = []
    const origins = new Map<Element, { id: string; top: number }>()
    const identity = (el: HTMLElement) => el.dataset.rowId ?? el.dataset.index
    let rich = 0, calm = 0, shifts = 0, still = 0, flights = 0, unveils = 0, lights = 0
    let enters = 0, measurements = 0, copies = 0, panes = 0, minPanes = Infinity, gathers = 0, maxTail = 0, maxDrift = 0
    let since = Infinity, last = 0, moving = 0, active = false, latestInput = -Infinity
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      const a = animate.call(this, frames, options)
      if (active && a.id === 'fold-enter') enters++
      if (active && a.id === 'fold-shift') shifts++
      if (active && a.id === 'fold-condense') flights++
      if (active && a.id === 'fold-unveil') unveils++
      if (active && a.id === 'fold-highlight') lights++
      if (active && a.id === 'fold-gather') {
        const duration = a.effect?.getTiming().duration
        if (duration === 96 || duration === 128 || duration === 180) rich++
        if (duration === 100) calm++
        if (duration === 80) still++
        const t = performance.now()
        gathers++
        windows.push(t)
        moving = t + 450
        copies = Math.max(copies, document.querySelectorAll('[data-fold-ghost]').length)
      }
      return a
    }
    const resize = window.ResizeObserver
    window.ResizeObserver = class extends resize {
      constructor(callback: ResizeObserverCallback) {
        super((changes, observer) => {
          for (const { target } of changes) {
            if (!target.hasAttribute('data-index')) continue
            if (active) measurements++
            if (!diagnose) continue
            const id = `${target.closest('[data-card-id]')?.getAttribute('data-card-id')}/${target.getAttribute('data-row-id') ?? target.getAttribute('data-index')}`
            const kind = target.querySelector('[data-kind]')?.getAttribute('data-kind') ?? 'other'
            const reason = nodes.has(target) ? 'resize' : ids.has(id) ? 'remount' : 'new'
            if (active) breakdown[`${reason}-${kind}`] = (breakdown[`${reason}-${kind}`] ?? 0) + 1
            ids.add(id)
            nodes.add(target)
          }
          callback(changes, observer)
        })
      }
    }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.startTime >= since) tasks.push({ start: entry.startTime, end: entry.startTime + entry.duration, duration: entry.duration })
    }).observe({ type: 'longtask' })
    document.addEventListener('wheel', e => {
      if (!active) return
      latestInput = performance.now()
      origins.clear()
      requestAnimationFrame(() => { if (active) inputs.push(performance.now() - e.timeStamp) })
    }, { passive: true, capture: true })
    const track = () => {
      const trees = [...document.querySelectorAll<HTMLElement>('[data-testid="transcript-tree"]')]
      let visible = 0
      for (const tree of trees) {
        const rect = tree.getBoundingClientRect()
        if (rect.left >= innerWidth || rect.right <= 0 || !rect.height) continue
        visible++
        if (performance.now() - latestInput < 500 || tree.scrollHeight <= tree.clientHeight) continue
        const remaining = tree.scrollHeight - tree.scrollTop - tree.clientHeight
        if (remaining <= 80 && performance.now() > moving) maxTail = Math.max(maxTail, remaining)
        if (remaining > 80 && tree.scrollTop > 0) {
          const previous = origins.get(tree)
          const children = [...tree.querySelectorAll<HTMLElement>('[data-index]')]
          const node = previous && children.find(el => identity(el) === previous.id)
          if (previous && node) maxDrift = Math.max(maxDrift, Math.abs(node.getBoundingClientRect().top - previous.top))
          else {
            const row = children.find(el => el.getBoundingClientRect().bottom > rect.top && el.querySelector('[data-kind="assistant_text"]'))
            if (row) origins.set(tree, { id: identity(row)!, top: row.getBoundingClientRect().top })
          }
        } else origins.delete(tree)
      }
      panes = Math.max(panes, visible)
      minPanes = Math.min(minPanes, visible)
    }
    let lastCheck = 0
    function sample(t: number) {
      if (!active) return
      if (last) intervals.push([t, t - last])
      last = t
      if (t > lastCheck + 400) { track(); lastCheck = t }
      requestAnimationFrame(sample)
    }
    function percentile(data: number[], p: number) {
      return data.length ? +[...data].sort((a,b) => a-b)[Math.ceil(data.length * p) - 1].toFixed(2) : null
    }
    Object.assign(window, {
      beginFoldMeasurement() { active = true; since = performance.now(); requestAnimationFrame(sample) },
      finishFoldMeasurement() {
        active = false
        const all = intervals.map(([, dt]) => dt)
        const during = intervals.filter(([t, dt]) => windows.some(w => t >= w && t - dt <= w + 450)).map(([,dt]) => dt)
        if (diagnose) console.log('fold-measures', JSON.stringify(breakdown))
        return { frames: all.length, p50: percentile(all,.5), p95: percentile(all,.95), p99: percentile(all,.99),
          gatherFrames: during.length, gather95: percentile(during,.95), gather99: percentile(during,.99),
          over50: tasks.length, over100During: tasks.filter(task => task.duration > 100 && windows.some(w => task.end >= w && task.start <= w + 450)).length,
          inputs: inputs.length, input95: percentile(inputs,.95), enters, measurements, copies, minPanes, panes, gathers, rich, calm, still, flights, unveils, lights, shifts, maxTail, maxDrift,
          active: document.querySelectorAll('[data-testid="session-view"][data-status="working"]').length }
      },
    })
  }, Boolean(profile))
}

declare global {
  interface Window { beginFoldMeasurement(): void; finishFoldMeasurement(): Record<string, number> }
}

for (const count of [1, 12]) {
  test(`構造化ビューの実測・${count}区画`, async ({ page }, info) => {
    test.setTimeout(2_400_000)
    page.on('pageerror', err => console.log('page-error', err.message.slice(0, 180)))
    page.on('websocket', sock => sock.on('socketerror', e => console.log('socket-error', e)))
    await monitor(page)
    await openDashboard(page)
    const ids: (string | null)[] = []
    for (let i = 0; i < count; i++) ids.push(await (await spawnSession(page)).getAttribute('data-card-id'))
    const url = `/p/local/${encodeURIComponent(WORK_DIR)}`
    await page.goto(url)
    const panes = page.getByTestId('session-view')
    await expect(panes).toHaveCount(count)
    const command = async (i: number, text: string) => {
      const input = panes.nth(i).getByTestId('composer-input')
      await input.fill(text)
      await input.press('Control+Enter')
    }
    const initial = records()
    for (let i = 0; i < 2000; i++) initial.push([i % 4 === 1 ? thought('変更の範囲を確認します。') : answer(`処理 ${i} の確認が終わりました。`)], undefined, Date.now() - 60000)
    const source = info.outputPath('history.jsonl')
    const body = initial.lines.join('\n') + '\n'
    await writeFile(source, body)
    for (let i = 0; i < count; i++) {
      await command(i, 'hook SessionStart')
      await command(i, 'hook UserPromptSubmit')
      await command(i, `jsonl ${source}`)
    }
    await expect.poll(() => page.locator('[data-testid="transcript-status"][data-row-count="2000"]').count(), { timeout: 90000 }).toBe(count)
    const meta = await (await page.request.get('/api/sessions')).json() as { card_id: string; claude_session_id: string }[]
    const files = await Promise.all(ids.map(async id => {
      const sid = meta.find(card => card.card_id === id)!.claude_session_id
      expect(sid).toMatch(/^[a-f0-9-]{36}$/)
      const file = path.join(tmpdir(), 'fake-claude', `${sid}.jsonl`)
      expect((await readFile(file, 'utf8')) === body).toBe(true)
      return file
    }))
    const batches = files.map(() => records())
    const cdp = profile ? await page.context().newCDPSession(page) : undefined
    if (cdp) page.on('console', msg => { if (msg.text().startsWith('fold-measures')) console.log(msg.text()) })
    let costs: Record<string, number[]> = {}
    cdp?.on('Tracing.dataCollected', event => {
      for (const entry of event.value) {
        if (entry.ph !== 'X' || !entry.dur) continue
        const ms = Number(entry.dur) / 1000
        if (!(String(entry.name) in costs)) costs[String(entry.name)] = []
        costs[String(entry.name)].push(ms)
      }
    })
    let archive: string | undefined
    let script = ''
    if (baseline || original) {
      const builds = new Map<string, string[]>()
      for (const root of [baseline, original]) if (root) builds.set(root, await readdir(path.join(root, 'assets')))
      await page.route('**/assets/*', async route => {
        const name = path.basename(new URL(route.request().url()).pathname)
        if (!archive) {
          if (/^index-[^.]+\.js$/.test(name)) script = name
          return route.continue()
        }
        const assets = path.join(archive, 'assets')
        const archived = builds.get(archive)!
        const file = /^index-[^.]+\.(js|css)$/.test(name)
          ? archived.find(f => f.startsWith('index-') && f.endsWith(path.extname(name))) : name
        if (file && /^index-[^.]+\.js$/.test(file)) script = file
        if (file && archived.includes(file)) await route.fulfill({ path: path.join(assets, file) })
        else await route.continue()
      })
    }
    const seen = new Map<string, Set<string>>()
    const wanted = new Set<string>()
    const sent = new Map<string, number[]>()
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('transcript_append')) return
      const data = JSON.parse(payload)
      for (const item of data.nodes ?? []) if (wanted.has(item.id)) seen.get(data.card_id)?.add(item.id)
    }))
    for (let round = firstRound; round < firstRound + rounds; round++) {
      for (const width of count === 1 ? [1280] : [1280, 8560]) {
        if (process.env.FOLD_WIDTH && width !== Number(process.env.FOLD_WIDTH)) continue
        const modes = [...(baseline ? ['before'] : []), 'lively', ...(original ? ['original-still'] : []), 'still', ...(original ? ['original-lively'] : [])]
        for (let index = 0; index < modes.length; index++) {
          const mode = modes[(round + index) % modes.length]
          while (loadavg()[0] > 15) await wait(5000)
          costs = {}
          const before = mode === 'before'
          archive = before ? baseline : mode.startsWith('original-') ? original : undefined
          await page.request.put('/api/settings', { data: { motion_quiet: mode.endsWith('still') ? 'still' : 'lively' } })
          await page.setViewportSize({ width, height: 780 })
          script = ''
          await page.goto(url)
          await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', { timeout: 12000 })
          await expect(panes).toHaveCount(count)
          await expect(page.locator('[data-testid="transcript-status"]:not([data-row-count="0"])')).toHaveCount(count, { timeout: 60000 })
          await expect(page.locator('[data-fold-layer]')).toHaveCount(before ? 0 : count)
          for (let i = 0; i < count; i++) await command(i, 'hook UserPromptSubmit')
          await expect(page.locator('[data-testid="session-view"][data-status="working"]')).toHaveCount(count, { timeout: 30000 })
          await page.getByTestId('group-rail').evaluate(el => { el.scrollLeft = 0 })
          await page.mouse.move(303, 343)
          wanted.clear()
          seen.clear()
          sent.clear()
          for (const id of ids) seen.set(id!, new Set())
          if (baseline || original) expect(script).toMatch(/^index-[^.]+\.js$/)
          while (loadavg()[0] > 15) await wait(5000)
          const load = loadavg()[0]
          const origin = performance.now()
          for (let tick = -5; tick < seconds; tick++) {
            await wait(Math.max(0, origin + (tick + 5) * 1000 - performance.now()))
            if (tick === 0) {
              await cdp?.send('Tracing.start', { categories: 'devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.frame' })
              await page.evaluate(() => window.beginFoldMeasurement())
            }
            await Promise.all(files.map(async (file, i) => {
              if (tick % 2 !== 0) await wait(i * 18 + (tick % 3 === 0 ? 190 : 0))
              const set = batches[i]
              const marker = `patch-${i}-${set.lines.length}`
              const length = set.lines.length
              const key = tick % 4 === 0 ? set.push([toolUse(marker)]) : set.push([thought(`差分を調べています ${marker}`)])
              if (tick % 4 === 0) set.push([result(marker)], edit(Array.from({ length: 18 }, (_, n) => `${n % 2 ? '+' : '-'}const x${n} = ${n};`)))
              if (tick >= 0) {
                wanted.add(`${key}.0`)
                sent.set(`${key}.0`, [i, tick])
              }
              await appendFile(file, set.lines.slice(length).join('\n') + '\n')
            }))
            if (cdp) {
              const stats = await page.getByTestId('transcript-tree').evaluateAll(nodes => nodes.map(el => ({
                remaining: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
                visible: el.querySelectorAll('[data-kind="thinking"], [data-kind="activity"]').length,
                active: el.querySelectorAll('[data-fold-ghost]').length,
                items: el.querySelectorAll('[data-index]').length,
              })))
              console.log('fold-sample', tick, JSON.stringify(stats[0]), JSON.stringify(stats[5]))
            }
            if (tick < 0) continue
            if (tick % 10 === 3 || tick % 10 === 7) {
              await page.getByTestId('group-rail').evaluate((el, right) => { el.scrollLeft = right ? el.scrollWidth : 0 }, tick % 10 === 3)
            }
            const dy = [0, 0, -310, -245, 0, 0, 210, 1800, 0, 0][tick % 10]
            if (dy) {
              const start = performance.now()
              for (let step = 0; step < 7; step++) {
                await wait(Math.max(0, start + step * 80 - performance.now()))
                await page.mouse.wheel(0, Math.round((step + 1) * dy / 7) - Math.round(step * dy / 7))
              }
            }
          }
          await wait(Math.max(0, origin + (seconds + 5) * 1000 - performance.now()))
          const metrics = await page.evaluate(() => window.finishFoldMeasurement())
          if (cdp) {
            await wait(6800)
            const check = await page.getByTestId('transcript-tree').evaluateAll(nodes => nodes.map(el => ({
              remaining: el.scrollHeight - el.scrollTop - el.clientHeight,
              pending: el.querySelectorAll('[data-kind="thinking"], [data-kind="activity"]').length,
            })))
            console.log('fold-settled', JSON.stringify(check))
            const finished = new Promise<void>(resolve => cdp.once('Tracing.tracingComplete', () => resolve()))
            await cdp.send('Tracing.end')
            await finished
            const summary = Object.entries(costs).map(([name, values]) => ({ name, count: values.length,
              total: Math.round(values.reduce((x,y) => x+y, 0)), worst: Math.round(Math.max(...values)) }))
            console.log('fold-trace', JSON.stringify(summary.sort((a,b) => b.total - a.total).slice(0, 24)))
          }
          const received = [...seen.values()].map(ids => ids.size)
          if (Math.min(...received) < seconds) {
            const missing = [...sent].filter(([key, [i]]) => !seen.get(ids[i]!)?.has(key)).map(([, point]) => point)
            console.log('fold-missing-pane-tick', JSON.stringify(missing))
          }
          const data = { count, round, index, width, mode, script, load, loadEnd: loadavg()[0], received, ...metrics }
          console.log('fold-perf', JSON.stringify(data))
          await appendFile(output!, `${JSON.stringify(data)}\n`)
          expect(metrics.panes).toBe(width === 8560 ? 12 : Math.min(2, count))
          expect(metrics.copies).toBeLessThanOrEqual(3)
          expect(metrics.rich + metrics.calm + metrics.still).toBe(metrics.gathers)
          if (mode.endsWith('still')) expect(metrics.still).toBe(metrics.gathers)
          if (mode.endsWith('lively')) expect.soft(metrics.rich).toBeGreaterThan(0)
          expect(Math.min(...received)).toBeGreaterThanOrEqual(seconds - 1)
          if (seconds >= 30) expect(metrics.inputs).toBeGreaterThanOrEqual(60)
          if (!before) expect.soft(metrics.gathers).toBeGreaterThan(0)
        }
      }
    }
  })
}

test.afterEach(async ({ page }) => {
  await page.request.put('/api/settings', { data: { motion_quiet: 'lively' } })
  await page.unrouteAll()
  await archiveAll(page)
})
