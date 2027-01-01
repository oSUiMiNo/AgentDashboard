import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  reply,
  showTerminal,
  setTerminalView,
  showTranscript,
  spawnSession,
  terminalScroll,
  typeLine,
  writeTranscript,
  WORK_DIR,
} from './helpers'

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

const 出ているつまみ = '.overlay-scroll-frame[data-shown] > .overlay-scroll-thumb[data-axis="y"][data-active]'

async function 会話を流す(page: Page) {
  await page.setViewportSize({ width: 1000, height: 480 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  for (let i = 1; i <= 14; i++) await reply(page, `${i}件目の報告です`)
  await showTranscript(page)
  const 箱 = page.getByTestId('transcript-tree')
  await expect
    .poll(() => 箱.evaluate((el) => el.scrollHeight - el.clientHeight), {
      message: '会話の箱が縦に送れるほど伸びること',
      timeout: 30_000,
    })
    .toBeGreaterThan(100)
  return 箱
}

/** 2枚のスクリーンショットで、色が大きく違う画素の割合 */
async function 違う画素の割合(page: Page, 一: Buffer, 二: Buffer): Promise<number> {
  return page.evaluate(
    async ([a, b]) => {
      const 画素 = async (base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
        const 絵 = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        const g = new OffscreenCanvas(絵.width, 絵.height).getContext('2d')!
        g.drawImage(絵, 0, 0)
        return g.getImageData(0, 0, 絵.width, 絵.height).data
      }
      const [x, y] = [await 画素(a), await 画素(b)]
      let 違う = 0
      for (let i = 0; i < x.length; i += 4) {
        if (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) > 100) 違う += 1
      }
      return 違う / (x.length / 4)
    },
    [一.toString('base64'), 二.toString('base64')],
  )
}

/**
 * 2枚の画面の絵の、帯の中で明るさ（0〜255）の差がいちばん大きい所の差。
 *
 * 画面を切り取って撮らない。切り取ると描く範囲も狭まり、場の見え方が利用者の画面と変わる
 */
async function 明るさの差の最大(
  page: Page,
  一: Buffer,
  二: Buffer,
  帯: { x: number; y: number; width: number; height: number },
): Promise<number> {
  return page.evaluate(
    async ({ a, b, 帯 }) => {
      const 画素 = async (base64: string) => {
        const 絵 = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
        const g = new OffscreenCanvas(絵.width, 絵.height).getContext('2d')!
        g.drawImage(絵, 0, 0)
        return g.getImageData(Math.round(帯.x), Math.round(帯.y), Math.round(帯.width), Math.round(帯.height)).data
      }
      const [x, y] = [await 画素(a), await 画素(b)]
      let 最大 = 0
      for (let i = 0; i < x.length; i += 4) 最大 = Math.max(最大, Math.abs(x[i] - y[i]))
      return 最大
    },
    { a: 一.toString('base64'), b: 二.toString('base64'), 帯 },
  )
}

test('送っている間は、つまみの後ろの映像が本当に曲がり、消えると元に戻る（修正ラッシュ_2026-1218-0925 問題23）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)
  await 箱.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  // 後ろを動かない縞だけにする。撮り比べの差が、場の曲げだけになる
  await page.addStyleTag({
    content: `[data-testid="transcript-tree"] { background: repeating-linear-gradient(45deg, #fff 0 3px, #000 3px 6px) !important; }
      [data-testid="transcript-tree"] * { visibility: hidden !important; }`,
  })
  await page.waitForTimeout(300)
  const 矩形 = (await 箱.boundingBox())!
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.wheel(0, -120)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  const 場 = つまみ.locator('ad-scroll-lens')
  const 位置 = (await つまみ.boundingBox())!
  await page.mouse.move(位置.x + 位置.width / 2, 位置.y + 位置.height / 2)
  await expect(場).toHaveCSS('opacity', '1')
  await page.waitForTimeout(500)
  // 光の糸は外す。後ろの画素を動かしているかだけを見る
  await page.evaluate(() => {
    for (const 糸 of document.querySelectorAll<HTMLElement>('ad-scroll-light')) {
      糸.style.setProperty('display', 'none', 'important')
    }
  })
  const 帯 = {
    x: 矩形.x + 矩形.width - 34,
    y: 位置.y + 6,
    width: 20,
    height: Math.max(8, 位置.height - 12),
  }
  const 出ている = await page.screenshot({ clip: 帯 })

  await page.mouse.move(5, 5)
  await expect(page.locator('.overlay-scroll-frame[data-shown]')).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('.overlay-scroll-thumb[data-axis="y"] > ad-scroll-lens')).toHaveCSS('opacity', '0')
  const 消えた = await page.screenshot({ clip: 帯 })
  await page.waitForTimeout(300)
  const もう一度 = await page.screenshot({ clip: 帯 })

  expect(await 違う画素の割合(page, 消えた, もう一度), '後ろは動いていないこと').toBe(0)
  expect(await 違う画素の割合(page, 出ている, 消えた), '場の左側の縞がずれていること').toBeGreaterThan(0.1)
})

test('HTML のプレビューは縮めて見せるが、つまみの端に離れた所の絵が混ざらない（修正ラッシュ_2026-1218-0925 問題23）', async ({
  page,
}) => {
  // 縦に 80px ごとに明るくなって暗くなる坂にする。明るさの差が、そのまま縦へ動いた量になる
  const 置き場 = path.join(WORK_DIR, 'adash-e2e-scroll-lens')
  fs.mkdirSync(置き場, { recursive: true })
  fs.writeFileSync(
    path.join(置き場, '坂.html'),
    '<!doctype html><title>坂</title><div style="position:fixed;inset:0;background:repeating-linear-gradient(#000,#fff 80px,#000 160px)"></div><div style="height:4000px"></div>',
  )
  await page.setViewportSize({ width: 1200, height: 700 })
  await openDashboard(page)
  await (await addProject(page, 置き場)).dblclick({ position: { x: 5, y: 5 } })
  await page.getByTestId('project-files-toggle').click()
  await page.getByTestId('project-files-panel').getByTestId('folder-entry').filter({ hasText: '坂.html' }).click()
  const 枠 = page.getByTestId('file-column').locator('iframe')
  await expect(枠).toBeVisible()
  const 矩形 = (await 枠.boundingBox())!
  const 中 = (await (await 枠.elementHandle())!.contentFrame())!
  await expect.poll(() => 中.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(3000)

  await page.mouse.move(矩形.x + 200, 矩形.y + 200)
  await page.mouse.wheel(0, 900)
  const 場 = 中.locator('ad-scroll-thumb[data-axis="y"] > ad-scroll-lens')
  await expect(場).toHaveCSS('opacity', '1')
  const つまみ = (await 中.locator('ad-scroll-thumb[data-axis="y"]').boundingBox())!
  await page.mouse.move(つまみ.x + つまみ.width / 2, つまみ.y + つまみ.height / 2)
  // 光の糸は外す。自分の指定が inline の !important なので、同じ強さで上書きする
  await 中.evaluate(() => {
    for (const 糸 of document.querySelectorAll<HTMLElement>('ad-scroll-light')) 糸.style.setProperty('display', 'none', 'important')
  })
  await page.waitForTimeout(700)
  const 帯 = { x: 矩形.x + 矩形.width - 90, y: つまみ.y - 20, width: 88, height: つまみ.height + 40 }
  const 出ている = await page.screenshot()
  await page.mouse.move(5, 5)
  await expect(場).toHaveCSS('opacity', '0', { timeout: 5_000 })
  const 消えた = await page.screenshot()

  const 動いた量 = (await 明るさの差の最大(page, 出ている, 消えた, 帯)) * (80 / 255) * (矩形.width / (await 中.evaluate(() => innerWidth)))
  expect(動いた量, '後ろが曲がっていること').toBeGreaterThan(0.5)
  expect(動いた量, '離れた所の絵が混ざっていないこと').toBeLessThan(6)
})

test('つまみの絵は手の空いた時に用意し、見えている糸はつかめる幅の中に収まる（修正ラッシュ_2026-1218-0925 問題23）', async ({
  page,
}) => {
  // 絵を作った時刻を控える。最初に送った瞬間に作ると、そのコマが数十〜数百 ms 遅れる
  await page.addInitScript(() => {
    const 元 = HTMLCanvasElement.prototype.toDataURL
    const 窓 = window as unknown as { 絵の数: number }
    窓.絵の数 = 0
    HTMLCanvasElement.prototype.toDataURL = function (...a) {
      窓.絵の数 += 1
      return 元.apply(this, a)
    }
  })
  const 数 = () => page.evaluate(() => (window as unknown as { 絵の数: number }).絵の数)
  const 箱 = await 会話を流す(page)
  await expect.poll(数, { message: '送る前に、縦と横の絵がそろうこと' }).toBeGreaterThanOrEqual(12)
  const 前 = await 数()
  await 箱.hover()
  await page.mouse.wheel(0, -120)
  await expect(page.locator(出ているつまみ)).toBeVisible()
  expect(await 数(), '送った時に、絵を作り直さないこと').toBe(前)

  // 糸の絵の行ごとに、いちばん明るい所が、つまみ（右端から1〜11px）の中に在るか
  const 外れ = await page.locator(`${出ているつまみ} ad-scroll-light`).evaluate(async (糸) => {
    const 像 = new Image()
    像.src = /url\("?(data:[^")]+)/.exec(getComputedStyle(糸).backgroundImage)![1]
    await 像.decode()
    const 板 = new OffscreenCanvas(像.width, 像.height).getContext('2d')!
    板.drawImage(像, 0, 0)
    const 色 = 板.getImageData(0, 0, 像.width, 像.height).data
    const 倍 = 像.width / 糸.getBoundingClientRect().width
    let 外れた行 = 0
    for (let y = 0; y < 像.height; y += 1) {
      let 山 = 0
      for (let x = 1; x < 像.width; x += 1) {
        if (色[(y * 像.width + x) * 4 + 3] > 色[(y * 像.width + 山) * 4 + 3]) 山 = x
      }
      const 右から = (像.width - 山 - 0.5) / 倍
      if (右から < 1 || 右から > 11) 外れた行 += 1
    }
    return 外れた行
  })
  expect(外れ, 'いちばん明るい所が、つかめる幅の外へ出た行').toBe(0)
})

test('端末でも、ホイールで送っている間だけ曲げる場が xterm のつまみの上に重なる（修正ラッシュ_2026-1218-0925 問題23）', async ({
  page,
}) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await setTerminalView(page, true)
  await typeLine(page, 'flood 4000')
  await expect.poll(async () => (await terminalScroll(page)).baseY, { timeout: 20_000 }).toBeGreaterThan(0)

  const 台 = page.getByTestId('overlay-scroll-terminal')
  const 場 = 台.locator('ad-scroll-lens')
  await page.getByTestId('terminal').hover()
  await page.mouse.wheel(0, -200)
  await expect(場).toHaveCSS('opacity', '1')
  const つまみ = page.locator('[data-testid="terminal"] .xterm-scrollable-element > .scrollbar.vertical > .slider')
  await expect
    .poll(async () => {
      const a = (await 台.boundingBox())!
      const b = (await つまみ.boundingBox())!
      return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.width - b.width), Math.abs(a.height - b.height))
    })
    .toBeLessThanOrEqual(1)

  await page.mouse.move(5, 5)
  await expect(場).toHaveCSS('opacity', '0', { timeout: 5_000 })
})

test('スクロールバーは場所を取らず、ホイールで送っている間だけつまみが重なる（修正ラッシュ_2026-1206-0342 要望20）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)

  const 帯の幅 = await 箱.evaluate((el) => {
    const 様 = getComputedStyle(el)
    return el.offsetWidth - el.clientWidth - parseFloat(様.borderLeftWidth) - parseFloat(様.borderRightWidth)
  })
  expect(帯の幅, 'スクロールバーが幅を取っていないこと').toBe(0)

  await 箱.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.waitForTimeout(300)
  await expect(page.locator(出ているつまみ), '自動で動いただけでは出ないこと').toHaveCount(0)

  const 矩形 = (await 箱.boundingBox())!
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.move(矩形.x + 矩形.width - 4, 矩形.y + 40)
  await page.waitForTimeout(300)
  await expect(page.locator(出ているつまみ), '載せただけでは出ないこと').toHaveCount(0)

  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.wheel(0, -120)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  await expect(つまみ.locator('ad-scroll-lens')).toHaveCSS('opacity', '1')
  const 位置 = (await つまみ.boundingBox())!
  expect(位置.width).toBe(10)
  expect(Math.abs(位置.x + 位置.width - (矩形.x + 矩形.width - 2))).toBeLessThanOrEqual(1)
  expect(await つまみ.locator('ad-scroll-lens').evaluate((el) => getComputedStyle(el).backdropFilter)).toContain('url(')

  await page.mouse.move(5, 5)
  await expect(page.locator('.overlay-scroll-frame[data-shown]')).toHaveCount(0, { timeout: 5_000 })
})

test('構造化ビューでは、つまみは入力欄の上で止まる（修正ラッシュ_2026-1206-0342 要望39）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)
  const 矩形 = (await 箱.boundingBox())!
  const 入力欄 = (await page.getByTestId('session-view').getByTestId('composer-input').boundingBox())!
  expect(入力欄.y, '入力欄は履歴の下に浮いていること').toBeLessThan(矩形.y + 矩形.height)

  await 箱.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.waitForTimeout(300)
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2 - 20)
  await page.waitForTimeout(300)
  await page.mouse.wheel(0, -120)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  const 位置 = (await つまみ.boundingBox())!
  const 枠 = (await page.locator('.overlay-scroll-frame').boundingBox())!
  expect(位置.y + 位置.height, 'つまみが入力欄の横まで落ちないこと').toBeLessThanOrEqual(入力欄.y + 1)
  expect(枠.y + 枠.height, 'つまみの枠も入力欄の上で終わること').toBeLessThanOrEqual(入力欄.y + 1)
})

test('出ているつまみを掴んで動かすと、その分だけ送られる（修正ラッシュ_2026-1206-0342 要望20）', async ({
  page,
}) => {
  const 箱 = await 会話を流す(page)
  const 矩形 = (await 箱.boundingBox())!
  await page.mouse.move(矩形.x + 矩形.width / 2, 矩形.y + 矩形.height / 2)
  await page.mouse.wheel(0, -40)
  const つまみ = page.locator(出ているつまみ)
  await expect(つまみ).toHaveCount(1)
  const 位置 = (await つまみ.boundingBox())!
  const 前 = await 箱.evaluate((el) => el.scrollTop)
  await page.mouse.move(位置.x + 4, 位置.y + 位置.height / 2)
  await page.mouse.down()
  await page.mouse.move(位置.x + 4, 位置.y + 位置.height / 2 - 60, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => 箱.evaluate((el) => el.scrollTop)).toBeLessThan(前 - 20)
})
