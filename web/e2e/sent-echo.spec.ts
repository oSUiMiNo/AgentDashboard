import { writeFileSync } from 'node:fs'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { 命令を送る, archiveAll, fireHook, openDashboard, openSession, shotPath, showTerminal, showTranscript, spawnSession, writeTranscript } from './helpers'

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

interface コマ {
  ms: number
  queued: boolean[]
  top: number[]
  blank: number
}

/** 送信を押した瞬間から、`文` の吹き出しを毎コマ控える。 */
async function 毎コマ見る(page: Page, 文: string) {
  await page.evaluate((文) => {
    const frames: コマ[] = []
    ;(window as unknown as { frames_: コマ[] }).frames_ = frames
    document.addEventListener(
      'submit',
      () => {
        const from = performance.now()
        const look = () => {
          const bubbles = [...document.querySelectorAll<HTMLElement>('[data-testid="user-bubble"]')].filter((el) =>
            el.textContent?.includes(文),
          )
          frames.push({
            ms: performance.now() - from,
            queued: bubbles.map((el) => el.dataset.queued === 'true'),
            top: bubbles.map((el) => el.getBoundingClientRect().top),
            blank: document.querySelectorAll('[data-testid="transcript-image-blank"]').length,
          })
          if (frames.length < 3000) requestAnimationFrame(look)
        }
        requestAnimationFrame(look)
      },
      { capture: true, once: true },
    )
  }, 文)
}

const コマを読む = (page: Page) => page.evaluate(() => (window as unknown as { frames_: コマ[] }).frames_.slice())

const 残り = (page: Page) =>
  page.getByTestId('transcript-tree').evaluate((box) => box.scrollHeight - box.clientHeight - box.scrollTop)

const 履歴の行数 = 16

/** 親子でつながった往復（ふつうは8往復）と、そのあとに送る指示の記録。 */
function 記録を作る(info: TestInfo, 次の指示: string, 前に続く返事 = 0, 行数 = 履歴の行数): string {
  const lines: string[] = []
  let parent: string | null = null
  const add = (type: 'user' | 'assistant', content: unknown) => {
    const uuid = `echo-${lines.length}`
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, lines.length)).toISOString()
    lines.push(JSON.stringify({ type, uuid, parentUuid: parent, timestamp, message: { content } }))
    parent = uuid
  }
  for (let at = 1; at <= 行数 / 2; at += 1) {
    add('user', `前の指示 ${at}`)
    add('assistant', [{ type: 'text', text: `前の返事 ${at}` }])
  }
  for (let at = 1; at <= 前に続く返事; at += 1) add('assistant', [{ type: 'text', text: `作業の続き ${at}` }])
  add('user', 次の指示)
  const path = info.outputPath('history.jsonl')
  writeFileSync(path, `${lines.join('\n')}\n`)
  return path
}

async function 開く(page: Page, 記録: string, 行数 = 履歴の行数) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  const card = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 記録, 行数)
  await showTranscript(page)
  await expect(page.getByTestId('user-bubble').filter({ hasText: `前の指示 ${行数 / 2}` })).toBeVisible()
  await expect.poll(() => 残り(page)).toBeLessThanOrEqual(1)
  return card
}

test('押した瞬間に未読の吹き出しが出て、記録が届くと同じ場所で読まれた色になる', async ({ page }, info) => {
  const 文 = 'すぐ出てほしい指示'
  const 記録 = 記録を作る(info, 文)
  const card = await 開く(page, 記録)
  await page.getByTestId('composer-input').fill(文)
  await 毎コマ見る(page, 文)
  await page.getByRole('button', { name: '送信' }).click()

  const 吹き出し = page.getByTestId('user-bubble').filter({ hasText: 文 })
  await expect(吹き出し).toHaveAttribute('data-queued', 'true')
  await expect(page.locator('[data-testid="transcript-row"][data-echo="true"]')).toHaveCount(1)
  await page.screenshot({ path: shotPath('echo-1229-queued.png') })

  await 命令を送る(page, card, `jsonl ${記録}`)

  await expect(吹き出し).not.toHaveAttribute('data-queued', 'true')
  await expect(page.locator('[data-echo="true"]')).toHaveCount(0)
  await page.waitForTimeout(500)
  await page.screenshot({ path: shotPath('echo-1229-read.png') })

  const frames = await コマを読む(page)
  console.log(`最初の描画まで ${frames[0]!.ms.toFixed(1)}ms・${frames.length} コマ`)
  expect(frames.filter((frame) => frame.queued.length !== 1)).toEqual([])
  expect(frames[0]!.queued).toEqual([true])
  expect(frames.at(-1)!.queued).toEqual([false])
  // 出た直後の行の実測が済んでから、入れ替わりをまたいで上端を見る
  const tops = frames.slice(3).map((frame) => frame.top[0]!)
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1)
  expect(await 残り(page)).toBeLessThanOrEqual(1)
})

test('吹き出しより上に続きが届いても、末尾を見ていれば末尾のまま', async ({ page }, info) => {
  const 文 = '作業中に送る指示'
  const 記録 = 記録を作る(info, 文, 3)
  const card = await 開く(page, 記録)
  await page.getByTestId('composer-input').fill(文)
  await page.getByRole('button', { name: '送信' }).click()
  const 吹き出し = page.getByTestId('user-bubble').filter({ hasText: 文 })
  await expect(吹き出し).toBeInViewport()

  await 命令を送る(page, card, `jsonl ${記録} ${履歴の行数 + 3}`)

  await expect(page.getByText('作業の続き 3', { exact: true })).toBeAttached()
  await expect.poll(() => 残り(page)).toBeLessThanOrEqual(1)
  await expect(吹き出し).toBeInViewport()
})

test('上を読んでいる間に、吹き出しより上へ続きが届いても、読んでいる所は動かない', async ({ page }, info) => {
  const 文 = '作業中に送る指示'
  const 記録 = 記録を作る(info, 文, 3)
  const card = await 開く(page, 記録)
  await page.getByTestId('composer-input').fill(文)
  await page.getByRole('button', { name: '送信' }).click()
  await expect(page.getByTestId('user-bubble').filter({ hasText: 文 })).toBeInViewport()
  const 箱 = page.getByTestId('transcript-tree')
  await 箱.hover()
  await page.mouse.wheel(0, -400)
  await expect.poll(() => 残り(page)).toBeGreaterThan(300)
  await page.waitForTimeout(400)
  const 前 = await 箱.evaluate((box) => box.scrollTop)

  await 命令を送る(page, card, `jsonl ${記録} ${履歴の行数 + 3}`)

  await expect(page.getByText('作業の続き 3', { exact: true })).toBeAttached()
  await page.waitForTimeout(600)
  expect(Math.abs((await 箱.evaluate((box) => box.scrollTop)) - 前)).toBeLessThanOrEqual(1)
})

test('画像つきは押した瞬間に入力欄が空になり、絵は読み込み中に戻らない', async ({ page }, info) => {
  const 文 = '画像つきの指示'
  await 開く(page, 記録を作る(info, 文))
  const path = info.outputPath('pic.png')
  await page.screenshot({ path, clip: { x: 0, y: 0, width: 320, height: 200 } })
  await page.getByTestId('composer-file').setInputFiles([path])
  await expect(page.getByTestId('composer-attachment')).toHaveCount(1)
  await page.getByTestId('composer-input').fill(文)
  await 毎コマ見る(page, 文)
  await page.getByRole('button', { name: '送信' }).click()

  await expect(page.getByTestId('composer-input')).toHaveValue('')
  const 吹き出し = page.getByTestId('user-bubble').filter({ hasText: 文 })
  await expect(吹き出し).not.toHaveAttribute('data-queued', 'true')
  await page.waitForTimeout(800)
  await page.screenshot({ path: shotPath('echo-1229-image.png') })

  const frames = await コマを読む(page)
  expect(frames.filter((frame) => frame.queued.length !== 1 || frame.blank !== 0)).toEqual([])
  expect(frames[0]!.queued).toEqual([true])
  expect(await 残り(page)).toBeLessThanOrEqual(1)
})

for (const 往復 of [3, 4, 5]) {
  test(`会話がまだ短い時（${往復}往復）に、画像と数行の文を送っても、末尾が見えている`, async ({ page }, info) => {
    await 開く(page, 記録を作る(info, '次', 0, 往復 * 2), 往復 * 2)
    const path = info.outputPath('pic.png')
    await page.screenshot({ path, clip: { x: 0, y: 0, width: 200, height: 200 } })
    await page.getByTestId('composer-file').setInputFiles([path])
    await expect(page.getByTestId('composer-attachment')).toHaveCount(1)
    await page.getByTestId('composer-input').fill('一行目です。\n二行目です。\n\n    字下げの四行目です。\n五行目です。')
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: '送信' }).click()
    await expect(page.getByTestId('composer-input')).toHaveValue('')
    await page.waitForTimeout(1500)
    expect(await 残り(page)).toBeLessThanOrEqual(1)
    await expect(page.getByTestId('transcript-to-latest')).toHaveCount(0)
  })
}

test('待っている指示の下に後から出る「取消」「今送る」が、入力欄の後ろに隠れない', async ({ page }, info) => {
  const 文 = '作業中に送る指示'
  const card = await 開く(page, 記録を作る(info, 文))
  await page.getByTestId('composer-input').fill(文)
  await page.getByRole('button', { name: '送信' }).click()
  await expect(page.getByTestId('user-bubble').filter({ hasText: 文 })).toBeInViewport()
  await page.waitForTimeout(1200)

  await 命令を送る(page, card, `queue ${文}`)

  await expect(page.getByTestId('queued-cancel')).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => 残り(page)).toBeLessThanOrEqual(1)
  const 取消 = (await page.getByTestId('queued-cancel').boundingBox())!
  const 入力欄 = (await page.getByTestId('composer').boundingBox())!
  expect(取消.y + 取消.height).toBeLessThanOrEqual(入力欄.y)
})
