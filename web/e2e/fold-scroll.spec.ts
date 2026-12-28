import { test, expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { archiveAll } from './helpers'
import { answer, arrived, edit, live, records, result, thought, toolUse } from './fold-input'

const fold = '[data-kind="fold"]'
const scroller = '[data-fold-scroll]'

test.afterEach(async ({ page }) => { await archiveAll(page) })

function 長い作業(input: ReturnType<typeof records>, past: number, 回数 = 16) {
  for (let i = 0; i < 回数; i++) {
    input.push([thought(`段取り ${i} を考えます。`)], undefined, past)
    input.push([toolUse(`r-${i}`, 'Read', `src/item-${i}.ts`)], undefined, past)
    input.push([result(`r-${i}`)], {}, past)
    input.push([answer(i === 回数 - 3 ? '目印の合言葉を確かめました。' : `途中の報告 ${i} です。`), toolUse(`e-${i}`)], undefined, past)
    input.push([result(`e-${i}`)], edit([' const a = 1', `-const b = ${i}`, `+const b = ${i + 1}`]), past)
  }
  input.push([answer('全部通りました。これが最終回答です。')], undefined, past)
}

async function 畳みを開く(page: Page, info: TestInfo, 用意: (input: ReturnType<typeof records>, past: number) => void) {
  await page.setViewportSize({ width: 1100, height: 760 })
  const input = await live(page, info)
  用意(input, Date.now() - 120000)
  await input.send()
  await expect(page.locator(fold)).toHaveCount(1, arrived)
  return input
}

const 見えている高さ = (page: Page) => page.getByTestId('transcript-tree').evaluate(box =>
  box.clientHeight - parseFloat(box.style.getPropertyValue('--top-inset')) - parseFloat(getComputedStyle(box).paddingBottom))

const 中の量 = (box: Locator) => box.evaluate(el => ({ top: el.scrollTop, 全体: el.scrollHeight, 見える: el.clientHeight }))

test('長い畳みを開くと、カード全体が見えている高さの2/3までになり、超えた分はカードの中で送る。見出しは動かない', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => 長い作業(input, past))
  await 三分の二に収まる(page)
})

test('低い画面（高さ390px）で長い畳みを開いても、カード全体が見えている高さの2/3を超えない', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => 長い作業(input, past))
  await page.setViewportSize({ width: 1100, height: 390 })
  let 直前 = -1
  await expect.poll(async () => {
    const y = Math.round((await page.locator(`${fold} [data-fold-target]`).boundingBox())!.y)
    const 止まった = y === 直前
    直前 = y
    return 止まった
  }, { ...arrived, intervals: [300] }).toBe(true)
  await 三分の二に収まる(page)
})

test('会話の見える高さがとても低い（画面の高さ270px）ときも、開いた畳みの中身が2行分は読める', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => 長い作業(input, past))
  await page.locator(fold).getByRole('button').click()
  const 箱 = page.locator(scroller)
  await expect.poll(async () => (await 中の量(箱)).見える, arrived).toBeGreaterThan(100)
  await page.setViewportSize({ width: 1100, height: 270 })
  await expect.poll(async () => (await 中の量(箱)).見える, arrived).toBeLessThan(60)
  expect((await 中の量(箱)).見える).toBeGreaterThanOrEqual(36)
})

async function 三分の二に収まる(page: Page) {
  const 要約 = page.locator(`${fold} [data-fold-target]`)
  const 前 = (await 要約.boundingBox())!
  await page.locator(fold).getByRole('button').click()
  const 箱 = page.locator(scroller)
  await expect.poll(async () => (await 中の量(箱)).全体 - (await 中の量(箱)).見える, arrived).toBeGreaterThan(200)
  expect((await 中の量(箱)).見える, '中を送れる場所を残す').toBeGreaterThan(30)
  const 高さ = (await 見えている高さ(page)) * 2 / 3
  const カード = (await page.locator('[data-fold-plane="outer"]').boundingBox())!
  expect(カード.height).toBeLessThanOrEqual(高さ + 1)
  expect(カード.height, '上限まで使う').toBeGreaterThan(高さ - 40)
  expect((await 中の量(箱)).top, '中身の先頭から見せる').toBe(0)
  const 後 = (await 要約.boundingBox())!
  expect([後.x, 後.y].map(Math.round)).toEqual([前.x, 前.y].map(Math.round))
  await expect(page.locator('[data-kind="fold-end"]')).toBeInViewport()
  await page.locator('[data-kind="fold-end"]').getByRole('button').click()
  await expect(箱).toHaveCount(0)
}

test('短い畳みは、開いても中で送らない', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => {
    input.push([thought('手順を考えます。')], undefined, past)
    input.push([toolUse('look', 'Read')], undefined, past)
    input.push([result('look')], {}, past)
    input.push([answer('結論です。')], undefined, past)
  })
  await page.locator(fold).getByRole('button').click()
  const 箱 = page.locator(scroller)
  await expect(箱.locator('[data-row-id]').first()).toBeVisible()
  const 量 = await 中の量(箱)
  expect(量.全体).toBeLessThanOrEqual(量.見える)
})

test('中を送った位置は、カードが画面の外へ出て作り直されても残る', async ({ page }, info) => {
  await page.setViewportSize({ width: 1100, height: 760 })
  const input = await live(page, info)
  const past = Date.now() - 120000
  長い作業(input, past)
  for (let i = 0; i < 24; i++) {
    input.push([answer(`次の依頼 ${i}`)], undefined, past, true)
    input.push([answer(`次の回答 ${i}\n\n二つ目の段落です。`)], undefined, past)
  }
  await input.send()
  const tree = page.getByTestId('transcript-tree')
  await expect(tree.getByText('次の回答 23')).toBeInViewport(arrived)
  await tree.evaluate(el => { el.scrollTop = 0 })
  await page.locator(fold).getByRole('button').click()
  const 箱 = page.locator(scroller)
  await expect.poll(async () => (await 中の量(箱)).全体 - (await 中の量(箱)).見える, arrived).toBeGreaterThan(300)
  await 箱.hover()
  await page.mouse.wheel(0, 240)
  await expect.poll(async () => (await 中の量(箱)).top).toBeGreaterThan(150)
  await page.waitForTimeout(300)
  const 前 = (await 中の量(箱)).top
  await tree.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(箱).toHaveCount(0)
  await tree.evaluate(el => { el.scrollTop = 0 })
  await expect(箱).toHaveCount(1)
  await expect.poll(async () => Math.abs((await 中の量(箱)).top - 前)).toBeLessThan(2)
})

test('中の末尾を見ている間に行が増えたら中だけ末尾を追い、上を読んでいる間は読んでいる行を動かさない', async ({ page }, info) => {
  await page.setViewportSize({ width: 1100, height: 760 })
  const input = await live(page, info)
  let 番号 = 0
  const 足す = (数: number) => {
    for (let i = 0; i < 数; i++, 番号++) {
      input.push([toolUse(`t-${番号}`, 'Read', `src/item-${番号}.ts`)])
      input.push([result(`t-${番号}`)], {})
    }
  }
  足す(40)
  await input.send()
  // 作業が続いている間は、古い方から畳みへしまわれる
  const 畳み = page.locator(fold)
  const 数 = async () => Number((await 畳み.innerText()).match(/読み取り\s*(\d+)/)?.[1] ?? 0)
  await expect(畳み).toHaveCount(1, arrived)
  await expect.poll(数, arrived).toBeGreaterThan(30)
  await 畳み.getByRole('button').click()
  const 箱 = page.locator(scroller)
  await 箱.locator('[data-kind="activity"]').getByRole('button').click()
  const 残り = () => 箱.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(残り, arrived).toBeGreaterThan(300)
  expect((await 中の量(箱)).top).toBe(0)

  await 箱.hover()
  await page.mouse.wheel(0, 100000)
  await expect.poll(残り).toBeLessThan(2)
  const 外の位置 = () => 畳み.evaluate(el => el.getBoundingClientRect().top)
  const 見出し = await 外の位置()
  let 前の数 = await 数()
  const 中の高さ = (await 中の量(箱)).全体
  足す(8)
  await input.send()
  await expect.poll(数, arrived).toBeGreaterThanOrEqual(前の数 + 8)
  await expect.poll(async () => (await 中の量(箱)).全体).toBeGreaterThan(中の高さ + 100)
  await expect.poll(残り).toBeLessThan(2)
  expect(Math.abs((await 外の位置()) - 見出し), '外は動かない').toBeLessThan(1)

  await page.mouse.wheel(0, -200)
  await expect.poll(残り).toBeGreaterThan(150)
  await page.waitForTimeout(300)
  const 前 = (await 中の量(箱)).top
  前の数 = await 数()
  足す(8)
  await input.send()
  await expect.poll(数, arrived).toBeGreaterThanOrEqual(前の数 + 8)
  await page.waitForTimeout(500)
  expect(Math.abs((await 中の量(箱)).top - 前)).toBeLessThan(2)
})

test('履歴の検索から、開いた畳みの中で隠れている行へ飛べる', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => 長い作業(input, past))
  await page.locator(fold).getByRole('button').click()
  const 箱 = page.locator(scroller)
  await expect.poll(async () => (await 中の量(箱)).全体 - (await 中の量(箱)).見える, arrived).toBeGreaterThan(200)
  await page.getByTestId('history-search-toggle').click()
  await page.getByTestId('history-search-input').fill('目印の合言葉')
  await expect(page.getByTestId('history-search-count')).toContainText('1')
  await page.getByTestId('history-search-input').press('Enter')
  await expect.poll(async () => {
    const 枠 = await 箱.boundingBox()
    const 行 = await 箱.getByText('目印の合言葉を確かめました。').boundingBox().catch(() => null)
    return !!枠 && !!行 && 行.y >= 枠.y - 1 && 行.y + 行.height <= 枠.y + 枠.height + 1
  }, arrived).toBe(true)
  await expect(箱.getByText('目印の合言葉を確かめました。')).toBeInViewport()
})

async function 面の形(見出しの器: Locator) {
  return 見出しの器.evaluate(motion => {
    const rect = motion.getBoundingClientRect()
    const face = getComputedStyle(motion, '::before')
    return {
      left: rect.left + parseFloat(face.left),
      right: rect.right - parseFloat(face.right),
      top: rect.top + parseFloat(face.top),
      bottom: rect.bottom,
      radius: face.borderTopLeftRadius,
    }
  })
}

async function 帯が面にそろう(page: Page, 見出しの器: Locator, 面: { x: number; y: number; width: number }, 所: string) {
  const 帯 = await 面の形(見出しの器)
  expect(Math.abs(帯.left - 面.x), `${所}の左の端`).toBeLessThanOrEqual(1)
  expect(Math.abs(帯.right - (面.x + 面.width)), `${所}の右の端`).toBeLessThanOrEqual(1)
  expect(Math.abs(帯.top - 面.y), `${所}の上の端`).toBeLessThanOrEqual(1)
  expect(帯.radius, `${所}の上の角`).toBe('10px')
  const 中ほど = (帯.top + 帯.bottom) / 2
  const 真ん中 = 面.x + 面.width / 2
  for (const [x, y] of [[面.x + 2, 中ほど], [面.x + 面.width - 2, 中ほど], [真ん中, 面.y + 1]] as const) {
    expect(await 見出しの器.evaluate((el, at) => el.querySelector('button')!.contains(document.elementFromPoint(at.x, at.y)), { x, y }), `${所}は帯の端でも押せる`).toBe(true)
  }
  const 釦 = 見出しの器.getByRole('button')
  await 釦.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(釦).toBeFocused()
  expect(await 釦.evaluate(el => [getComputedStyle(el).outlineStyle, getComputedStyle(el, '::after').outlineStyle]), `${所}の焦点の枠はカードの形`).toEqual(['none', 'solid'])
}

test('開いた見出しの明るい帯と焦点の枠は、外の畳みも中の小さい畳みもまとめ行も、面の左右と上の端にそろう', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => {
    for (const n of [1, 2]) {
      input.push([thought(`段取り ${n} を考えます。`)], undefined, past)
      input.push([toolUse(`run-${n}`, 'Bash')], undefined, past)
      input.push([result(`run-${n}`)], { stdout: '', backgroundTaskId: `w${n}` }, past)
      input.push([answer(`試験 ${n} の終わりを待っています。`)], undefined, past)
      input.push([answer(`<task-notification>\n<task-id>w${n}</task-id>\n<status>completed</status>\n<summary>裏の作業 w${n} が終わりました</summary>\n</task-notification>`)], undefined, past, true, { origin: { kind: 'task-notification' }, isMeta: true })
    }
    input.push([toolUse('a', 'Read')], undefined, past)
    input.push([result('a')], {}, past)
    input.push([toolUse('b', 'Read')], undefined, past)
    input.push([result('b')], {}, past)
    input.push([answer('全部通りました。これが最終回答です。')], undefined, past)
  })
  const 外の見出し = page.locator('[data-fold-face]:has([data-kind="fold"]) > [data-fold-motion]').first()
  const 閉じた外 = await 面の形(外の見出し)
  await 外の見出し.getByRole('button').click()
  await expect(page.locator('[data-fold-plane]')).toHaveCount(1)
  const 外の面 = (await page.locator('[data-fold-plane="outer"]').boundingBox())!
  expect(閉じた外.right, '閉じたカードと開いた面は同じ幅').toBeCloseTo(外の面.x + 外の面.width, 0)
  await 帯が面にそろう(page, 外の見出し, 外の面, '外の畳み')

  const 中の見出し = page.locator('[data-fold-scroll] [data-fold-face]:has([data-kind="fold"]) > [data-fold-motion]').first()
  const 閉じた中 = await 面の形(中の見出し)
  expect(閉じた中.left - 外の面.x, '閉じた中のカードは1段内側').toBeCloseTo(4, 0)
  expect(外の面.x + 外の面.width - 閉じた中.right).toBeCloseTo(4, 0)
  await 中の見出し.getByRole('button').click()
  const 中の面 = page.locator('[data-fold-scroll] [data-fold-plane="inner"]')
  await expect(中の面).toHaveCount(1)
  await 帯が面にそろう(page, 中の見出し, (await 中の面.boundingBox())!, '中の小さい畳み')

  const まとめの器 = page.locator('[data-fold-scroll] [data-row-id]:has([data-kind="activity"]) > [data-fold-motion]').first()
  await まとめの器.getByRole('button').click()
  const 三段目 = page.locator('[data-fold-scroll] [data-fold-plane="outer"]')
  await expect(三段目).toHaveCount(1)
  await 帯が面にそろう(page, まとめの器, (await 三段目.boundingBox())!, 'まとめ行')
})

test('畳みの下の「途中の作業を畳む」は、マウスを載せた時の明るい帯も焦点の枠も、面の左右と下の端にそろう', async ({ page }, info) => {
  await 畳みを開く(page, info, (input, past) => {
    for (const n of [1, 2]) {
      input.push([toolUse(`run-${n}`, 'Bash')], undefined, past)
      input.push([result(`run-${n}`)], { stdout: '', backgroundTaskId: `w${n}` }, past)
      input.push([answer(`試験 ${n} の終わりを待っています。`)], undefined, past)
      input.push([answer(`<task-notification>\n<task-id>w${n}</task-id>\n<status>completed</status>\n<summary>裏の作業 w${n} が終わりました</summary>\n</task-notification>`)], undefined, past, true, { origin: { kind: 'task-notification' }, isMeta: true })
    }
    input.push([answer('全部通りました。これが最終回答です。')], undefined, past)
  })
  await page.locator('[data-kind="fold"]').first().getByRole('button').click()
  const 面 = (await page.locator('[data-fold-plane="outer"]').boundingBox())!
  const 器 = page.locator('[data-inside-fold="end"] > [data-fold-motion]')
  const 帯 = await 器.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const f = getComputedStyle(el, '::before')
    return { left: r.left + parseFloat(f.left), right: r.right - parseFloat(f.right), bottom: r.bottom - parseFloat(f.bottom), 角: [f.borderTopLeftRadius, f.borderBottomLeftRadius] }
  })
  expect(Math.abs(帯.left - 面.x), '左の端').toBeLessThanOrEqual(1)
  expect(Math.abs(帯.right - (面.x + 面.width)), '右の端').toBeLessThanOrEqual(1)
  expect(Math.abs(帯.bottom - (面.y + 面.height)), '下の端').toBeLessThanOrEqual(1)
  expect(帯.角).toEqual(['0px', '10px'])
  const 釦 = 器.getByRole('button')
  for (const [x, y] of [[面.x + 2, 面.y + 面.height - 14], [面.x + 面.width / 2, 面.y + 面.height - 1]] as const)
    expect(await 釦.evaluate((el, at) => el.contains(document.elementFromPoint(at.x, at.y)), { x, y }), '帯の端でも押せる').toBe(true)
  await 釦.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(釦).toBeFocused()
  expect(await 釦.evaluate(el => [getComputedStyle(el).outlineStyle, getComputedStyle(el, '::after').outlineStyle])).toEqual(['none', 'solid'])
})
