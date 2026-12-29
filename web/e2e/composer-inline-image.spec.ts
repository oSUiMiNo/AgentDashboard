import { statSync } from 'node:fs'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { archiveAll, openDashboard, openSession, spawnSession } from './helpers'


test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

const 印 = /[\ue900-\ue9ff]/u
const thumb = '[data-testid="composer-inline-image"]'

interface 便 {
  t: string
  text: string
  attachments?: string[]
  attachments_at?: (number | null)[]
}

function 送った便を集める(page: Page) {
  const sent: 便[] = []
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      const one = JSON.parse(payload) as 便
      if (one.t === 'send_input') sent.push(one)
    })
  })
  return sent
}

async function 開いて画像を付ける(page: Page, info: TestInfo, 枚数: number) {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  const files: string[] = []
  for (let at = 0; at < 枚数; at += 1) {
    const path = info.outputPath(`pic${at}.png`)
    await page.screenshot({ path, clip: { x: 0, y: at * 100, width: 320, height: 200 } })
    files.push(path)
  }
  await page.getByTestId('composer-file').setInputFiles(files)
  await expect(page.getByTestId('composer-attachment')).toHaveCount(枚数)
  return page.getByTestId('composer-input')
}

function 字の場所(page: Page, index: number) {
  return page.getByTestId('composer-input').evaluate((el: HTMLTextAreaElement, index) => {
    const style = getComputedStyle(el)
    const probe = document.createElement('div')
    for (const name of ['font', 'letter-spacing', 'line-height', 'padding', 'white-space', 'overflow-wrap', 'word-break', 'line-break']) {
      probe.style.setProperty(name, style.getPropertyValue(name))
    }
    const box = el.getBoundingClientRect()
    Object.assign(probe.style, {
      position: 'fixed',
      left: `${box.left}px`,
      top: `${box.top - el.scrollTop}px`,
      width: `${el.clientWidth}px`,
      boxSizing: 'border-box',
      visibility: 'hidden',
    })
    probe.textContent = `${el.value}x`
    document.body.append(probe)
    const range = document.createRange()
    range.setStart(probe.firstChild!, index)
    range.setEnd(probe.firstChild!, index + 1)
    const rect = range.getBoundingClientRect()
    probe.remove()
    return { x: rect.left + 1, y: rect.top + rect.height / 2 }
  }, index)
}

async function 札を運ぶ(page: Page, nth: number, to: { x: number; y: number }) {
  const card = (await page.getByTestId('composer-attachment').nth(nth).boundingBox())!
  await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await expect(page.getByTestId('composer-inline-line')).toBeVisible()
  await expect(page.getByTestId('composer-inline-ghost')).toBeVisible()
  await page.mouse.up()
  await expect(page.getByTestId('composer-inline-ghost')).toHaveCount(0)
}

async function 本当の字の位置に重なる(page: Page) {
  const input = page.getByTestId('composer-input')
  const value = await input.inputValue()
  const 印の場所 = [...value.matchAll(new RegExp(印, 'gu'))].map((found) => found.index)
  const font = await input.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize))
  await expect(page.locator(thumb)).toHaveCount(印の場所.length)
  for (const [nth, at] of 印の場所.entries()) {
    const box = (await page.locator(thumb).nth(nth).boundingBox())!
    expect(Math.abs(box.width - font), '字と同じ幅').toBeLessThanOrEqual(1)
    expect(Math.abs(box.height - font), '字と同じ高さ').toBeLessThanOrEqual(1)
    const layer = page.getByTestId('composer-inline-layer')
    for (const [寄り, 期待] of [[0.2, at], [0.8, at + 1]] as const) {
      await layer.evaluate((el: HTMLElement) => (el.style.visibility = 'hidden'))
      await page.mouse.click(box.x + box.width * 寄り, box.y + box.height / 2)
      await layer.evaluate((el: HTMLElement) => (el.style.visibility = ''))
      expect(await input.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(期待)
    }
  }
}

test('マウスで札を文の途中へ運び、移して、位置を付けて送る', async ({ page }, info) => {
  await page.setViewportSize({ width: 600, height: 800 })
  const sent = 送った便を集める(page)
  const input = await 開いて画像を付ける(page, info, 2)
  const text = 'ここの画面の境目の感じを直してほしいです。それからこの一覧の並びも見てください。右の方はそのままで大丈夫です。'
  await input.fill(text)

  await 札を運ぶ(page, 0, await 字の場所(page, 3))
  await expect(input).toHaveValue(new RegExp(`^ここの${印.source}画面`, 'u'))
  await expect(input).toBeFocused()
  await 札を運ぶ(page, 1, await 字の場所(page, 45))
  const 二行目 = (await page.locator(thumb).nth(1).boundingBox())!
  const 一行目 = (await page.locator(thumb).nth(0).boundingBox())!
  expect(二行目.y, '折り返した下の行').toBeGreaterThan(一行目.y + 10)
  await 本当の字の位置に重なる(page)

  const 小さい絵 = (await page.locator(thumb).first().boundingBox())!
  const 先 = await 字の場所(page, 10)
  await page.mouse.move(小さい絵.x + 小さい絵.width / 2, 小さい絵.y + 小さい絵.height / 2)
  await page.mouse.down()
  await page.mouse.move(先.x, 先.y, { steps: 8 })
  await page.mouse.up()
  await expect(input).toHaveValue(new RegExp(`^ここの画面の境目の${印.source}感じ`, 'u'))
  await expect(page.getByTestId('composer-preview')).toHaveCount(0)

  await page.keyboard.press('Control+Enter')
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]!.text).toBe(text)
  expect(sent[0]!.attachments).toHaveLength(2)
  expect(sent[0]!.attachments_at![0]).toBe(9)
  expect(sent[0]!.attachments_at![1]).toBeGreaterThan(30)
  await expect(input).toHaveValue('')
})

test('付けた順と逆に隣り合わせた2枚は、見えている順で送る', async ({ page }, info) => {
  const sent = 送った便を集める(page)
  const 置いた大きさ = new Map<string, number>()
  page.on('response', async (response) => {
    if (!response.url().includes('/attachments?card=')) return
    const written = (await response.json()) as { path: string; bytes: number }
    置いた大きさ.set(written.path, written.bytes)
  })
  const input = await 開いて画像を付ける(page, info, 2)
  const 大きさ = [0, 1].map((at) => statSync(info.outputPath(`pic${at}.png`)).size)
  expect(大きさ[0], '2枚を大きさで見分ける').not.toBe(大きさ[1])
  await input.fill('前後')
  for (const [nth, at] of [[1, 1], [0, 2]] as const) {
    await input.evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(at, at), at)
    await page.getByTestId('composer-attachment-open').nth(nth).press('Alt+Enter')
  }
  await expect(input).toHaveValue(new RegExp(`^前${印.source}${印.source}後$`, 'u'))

  await input.press('Control+Enter')
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]!.text).toBe('前後')
  expect(sent[0]!.attachments_at).toEqual([1, 1])
  await expect
    .poll(() => sent[0]!.attachments!.map((path) => 置いた大きさ.get(path)))
    .toEqual([大きさ[1], 大きさ[0]])
})

test('長い文をスクロールしても、小さい絵は字に付いていく', async ({ page }, info) => {
  await page.setViewportSize({ width: 600, height: 700 })
  const input = await 開いて画像を付ける(page, info, 1)
  await input.fill(Array.from({ length: 40 }, (_, at) => `${at + 1}行目の長いお願いです。`).join('\n'))
  const value = await input.inputValue()
  const 狙い = value.indexOf('37行目') + 3
  await input.evaluate((el) => (el.scrollTop = el.scrollHeight))

  await 札を運ぶ(page, 0, await 字の場所(page, 狙い))
  await expect.poll(async () => (await input.inputValue()).search(印)).toBe(狙い)
  await 本当の字の位置に重なる(page)

  await input.evaluate((el) => (el.scrollTop -= 60))
  await 本当の字の位置に重なる(page)
})

test.describe('指', () => {
  test.use({ hasTouch: true })

  test('札を押さえてから運ぶと入り、すぐ動かしたら入らない', async ({ page }, info) => {
    const input = await 開いて画像を付ける(page, info, 1)
    await page.setViewportSize({ width: 390, height: 844 })
    await input.fill('ここのを直してください。')
    const cdp = await page.context().newCDPSession(page)
    const 触る = (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number; y: number }) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] })
    const 札の場所 = async () => {
      const card = (await page.getByTestId('composer-attachment').boundingBox())!
      return { x: card.x + card.width / 2, y: card.y + card.height / 2 }
    }
    const 運ぶ = async (from: { x: number; y: number }) => {
      const to = await 字の場所(page, 3)
      for (let at = 1; at <= 8; at += 1) {
        await 触る('touchMove', { x: from.x + ((to.x - from.x) * at) / 8, y: from.y + ((to.y - from.y) * at) / 8 })
      }
      await 触る('touchEnd')
    }

    const はじめ = await 札の場所()
    await 触る('touchStart', はじめ)
    await 運ぶ(はじめ)
    await expect(input).toHaveValue('ここのを直してください。')

    // 素早くなぞった直後は、画面が慣性で流れている。その間に触ると、ブラウザは止められない操作として扱い、
    // 運んでいる途中で打ち切る（間が 0.13 秒を切ると落ちた）。流れが止まってから触る
    await page.waitForTimeout(500)
    const もう一度 = await 札の場所()
    await 触る('touchStart', もう一度)
    await expect(page.getByTestId('composer-inline-ghost')).toBeVisible()
    await 運ぶ(もう一度)
    await expect(input).toHaveValue(new RegExp(`^ここの${印.source}を直して`, 'u'))
    await expect(page.locator(thumb)).toHaveCount(1)
    await expect(page.getByTestId('composer-preview')).toHaveCount(0)
  })
})
