import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { addProject, archiveAll, openDashboard, 一時の置き場 } from './helpers'

/**
 * 一覧の PJT のグループと、箱の形。位置から落とし先が決まることと、箱の幅は
 * jsdom では測れないので、ここで見る。
 */

async function 後片付け(page: Page) {
  await page.evaluate(async () => {
    const groups = (await (await fetch('/api/project-groups')).json()) as { id: string }[]
    for (const group of groups) await fetch(`/api/project-groups/${group.id}`, { method: 'DELETE' })
  })
}

async function グループを作る(page: Page, name: string, projectIds: string[] = []) {
  await page.evaluate(
    async (body) => {
      await fetch('/api/project-groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
    { name, project_ids: projectIds },
  )
  await expect(区切り(page, name)).toBeVisible()
}

/** 枠を足して、その ID を返す。 */
async function 枠(page: Page, 印: string): Promise<{ id: string; box: Locator }> {
  const dir = path.join(一時の置き場(`pjt-groups-${印}-`), 印)
  const { mkdirSync } = await import('node:fs')
  mkdirSync(dir)
  const box = await addProject(page, dir)
  const id = await box.getAttribute('data-project-id')
  return { id: id!, box: page.locator(`[data-testid="project-group"][data-project-id="${id}"]`) }
}

const 区切り = (page: Page, name: string) =>
  page.getByTestId('pjt-section').filter({
    has: page.getByTestId('pjt-group-name').getByText(name, { exact: true }),
  })

const 見出しの順 = (page: Page) => page.getByTestId('pjt-group-name').allTextContents()

async function 掴んで運ぶ(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / 12,
      from.y + ((to.y - from.y) * step) / 12,
    )
    await page.evaluate(() => new Promise(requestAnimationFrame))
  }
  await page.mouse.up()
}

async function 中心(target: Locator) {
  const box = (await target.boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** 枠の余白（左上）。中心はカードなので */
async function 角(target: Locator) {
  const box = (await target.boundingBox())!
  return { x: box.x + 6, y: box.y + 6 }
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1700, height: 1000 })
  await openDashboard(page)
  await 後片付け(page)
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
  await 後片付け(page)
})

test('カードが1枚だけの枠は、窓の幅いっぱいに伸びない', async ({ page }) => {
  const dir = 一時の置き場('pjt-groups-width-')
  const box = await addProject(page, dir)
  await box.getByTestId('spawn-open').click()
  await box.getByTestId('spawn-button').click()
  await expect(box.getByTestId('session-tile')).toHaveCount(1)
  const width = (await box.boundingBox())!.width
  expect(width).toBeLessThan(500)
  expect(width).toBeGreaterThanOrEqual(318)
})

test('箱で開いた起動の欄は、箱からはみ出さない', async ({ page }) => {
  const box = await addProject(page, 一時の置き場('pjt-groups-panel-'))
  await box.getByTestId('spawn-open').click()
  const outer = (await box.boundingBox())!
  const panel = (await box.getByTestId('spawn-panel').boundingBox())!
  expect(panel.x).toBeGreaterThanOrEqual(outer.x)
  expect(panel.x + panel.width).toBeLessThanOrEqual(outer.x + outer.width + 0.5)
})

test('畳んだ箱は、出すカードが入れ替わる間も2枚ぶんから伸びない', async ({ page }) => {
  const box = await addProject(page, 一時の置き場('pjt-groups-swap-'))
  const spawn = async () => {
    await box.getByTestId('spawn-open').click()
    await box.getByTestId('spawn-button').click()
  }
  await spawn()
  await expect(box.getByTestId('session-tile')).toHaveCount(1)
  await spawn()
  await expect(box.getByTestId('session-tile')).toHaveCount(2)
  await page.evaluate(() => {
    const w = window as unknown as { __most: number }
    w.__most = 0
    const look = () => {
      for (const tiles of document.querySelectorAll('[data-testid="pjt-box-cards"]')) {
        const shown = [...tiles.children].filter((child) => (child as HTMLElement).offsetParent)
        w.__most = Math.max(w.__most, shown.length)
      }
      requestAnimationFrame(look)
    }
    look()
  })
  await spawn()
  await expect(box.getByTestId('pjt-box-more')).toHaveText('ほか 1')
  await page.waitForTimeout(600)
  expect(await page.evaluate(() => (window as unknown as { __most: number }).__most)).toBe(2)
})

test('カードは、全部が出ている箱でだけ掴める', async ({ page }) => {
  const box = await addProject(page, 一時の置き場('pjt-groups-grab-'))
  for (let n = 1; n <= 3; n += 1) {
    await box.getByTestId('spawn-open').click()
    await box.getByTestId('spawn-button').click()
    if (n < 3) await expect(box.getByTestId('session-tile')).toHaveCount(n)
  }
  const more = box.getByTestId('pjt-box-more')
  await expect(more).toHaveText('ほか 1')
  await expect(box.getByTestId('session-tile')).toHaveCount(2)
  const 引く = async () => {
    const card = box.getByTestId('tile-shell').first()
    const from = await 中心(card)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 24, from.y, { steps: 4 })
    const dragging = await card.getAttribute('data-dragging')
    await page.mouse.up()
    return dragging
  }
  expect(await 引く()).toBe('false')
  await more.click()
  await expect(box.getByTestId('session-tile')).toHaveCount(3)
  expect(await 引く()).toBe('true')
})

test('枠を掴んで別のグループへ運ぶと入り、読み込み直しても残る', async ({ page }) => {
  const a = await 枠(page, 'move-a')
  const b = await 枠(page, 'move-b')
  await グループを作る(page, '移し元', [a.id])
  await グループを作る(page, '移し先', [b.id])

  const 保存 = page.waitForResponse((response) => response.url().includes('/api/projects/layout'))
  await 掴んで運ぶ(page, await 角(a.box), await 中心(b.box))
  await expect(区切り(page, '移し先').getByTestId('project-group')).toHaveCount(2)
  expect((await 保存).ok()).toBe(true)

  await page.reload()
  await openDashboard(page)
  await expect(区切り(page, '移し先').getByTestId('project-group')).toHaveCount(2)
  await expect(区切り(page, '移し元').getByTestId('project-group')).toHaveCount(0)
})

test('畳んだ見出しの上へ運んでも入る', async ({ page }) => {
  const a = await 枠(page, 'closed-a')
  await グループを作る(page, '畳み先')
  const toggle = 区切り(page, '畳み先').getByTestId('pjt-group-toggle')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')

  const 保存 = page.waitForResponse((response) => response.url().includes('/api/projects/layout'))
  await 掴んで運ぶ(page, await 角(a.box), await 中心(toggle))
  expect((await 保存).ok()).toBe(true)
  await expect(区切り(page, '畳み先').getByTestId('pjt-group-count')).toHaveText('1')
  await expect(a.box).toHaveCount(0)
})

test('見出しを掴んでグループの順を変えると、読み込み直しても残る', async ({ page }) => {
  const a = await 枠(page, 'order-a')
  await グループを作る(page, '一番目', [a.id])
  await グループを作る(page, '二番目')
  expect((await 見出しの順(page)).slice(0, 2)).toEqual(['一番目', '二番目'])

  const 保存 = page.waitForResponse((response) => response.url().includes('/api/projects/layout'))
  const first = 区切り(page, '一番目').getByTestId('pjt-group-toggle')
  const second = 区切り(page, '二番目').getByTestId('pjt-group-toggle')
  const from = await 中心(second)
  const to = await 中心(first)
  await 掴んで運ぶ(page, from, { x: from.x, y: to.y - 20 })
  expect((await 保存).ok()).toBe(true)
  // 運び終えたら、中身は戻る
  await expect(区切り(page, '一番目').getByTestId('project-group')).toHaveCount(1)

  await page.reload()
  await openDashboard(page)
  expect((await 見出しの順(page)).slice(0, 2)).toEqual(['二番目', '一番目'])
})

test.describe('指で触る画面', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('長押しで掴んで、別のグループへ運べる', async ({ page }) => {
    const a = await 枠(page, 'touch-a')
    const b = await 枠(page, 'touch-b')
    await グループを作る(page, '指の元', [a.id])
    await グループを作る(page, '指の先', [b.id])

    const from = await 角(a.box)
    const to = await 中心(b.box)
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: string, x?: number, y?: number) =>
      cdp.send('Input.dispatchTouchEvent', {
        type: type as 'touchStart',
        touchPoints: x === undefined ? [] : [{ x, y: y! }],
      })
    await touch('touchStart', from.x, from.y)
    // 長押しが成立するまで動かさない（動かすと縦に流れる）
    await page.waitForTimeout(700)
    for (let step = 1; step <= 12; step += 1) {
      await touch(
        'touchMove',
        from.x + ((to.x - from.x) * step) / 12,
        from.y + ((to.y - from.y) * step) / 12,
      )
      await page.evaluate(() => new Promise(requestAnimationFrame))
    }
    await touch('touchEnd')
    await cdp.detach()

    await expect(区切り(page, '指の先').getByTestId('project-group')).toHaveCount(2)
  })
})
