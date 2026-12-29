import path from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  fireHook,
  openDashboard,
  openSession,
  spawnSession,
  一時の置き場,
} from './helpers'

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

const 列の区切り = (page: Page, name: string) =>
  page.getByTestId('pjt-col-section').filter({
    has: page.getByTestId('pjt-col-group-name').getByText(name, { exact: true }),
  })
const 列の見出し = (page: Page, name: string) =>
  列の区切り(page, name).getByTestId('pjt-col-toggle')
const 列の見出しの順 = (page: Page) => page.getByTestId('pjt-col-group-name').allTextContents()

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

/**
 * 画面の中の上端。掴んだ物は指への追従・縮み・傾きが掛かるので、それを含まない配置の位置で測る
 */
const 配置の上端 = (target: Locator) =>
  target.evaluate((element) => {
    let top = 0
    for (let e = element as HTMLElement | null; e; e = e.offsetParent as HTMLElement | null) {
      top += e.offsetTop
    }
    for (let e = element.parentElement; e; e = e.parentElement) top -= e.scrollTop
    return top
  })

async function 掴んだ直後のずれ(page: Page, heading: Locator, 掴んだ印: Locator) {
  const before = await 配置の上端(heading)
  const from = await 中心(heading)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 8, from.y, { steps: 4 })
  await expect(掴んだ印).toHaveAttribute('data-dragging', 'true')
  const moved = (await 配置の上端(heading)) - before
  await page.mouse.up()
  return Math.abs(moved)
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

test('2つ目の見出しを掴んでも、見出しは指の下から動かない', async ({ page }) => {
  const a = await 枠(page, 'hold-a')
  await グループを作る(page, '上の段', [a.id])
  await グループを作る(page, '下の段')
  const 段 = 区切り(page, '下の段')

  expect(await 掴んだ直後のずれ(page, 段.getByTestId('pjt-group-toggle'), 段)).toBeLessThanOrEqual(2)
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

test.describe('左の列', () => {
  const 行 = (scope: Locator, dir: string) =>
    scope.getByTestId('pjt-tab').filter({ hasText: path.basename(dir) })

  test('一覧と同じグループと順で全部の PJT が出て、畳みは列で別に覚える', async ({ page }) => {
    const a = await 枠(page, 'col-a')
    const b = await 枠(page, 'col-b')
    await グループを作る(page, '列の一', [a.id])
    await グループを作る(page, '列の二', [b.id])

    expect((await 列の見出しの順(page)).slice(0, 2)).toEqual(['列の一', '列の二'])
    await expect(行(列の区切り(page, '列の一'), 'col-a')).toHaveAttribute('data-closed', 'true')

    await 列の見出し(page, '列の一').click()
    await expect(列の区切り(page, '列の一').getByTestId('pjt-tab')).toHaveCount(0)
    await expect(区切り(page, '列の一').getByTestId('project-group')).toHaveCount(1)
    await page.reload()
    await openDashboard(page)
    await expect(列の見出し(page, '列の一')).toHaveAttribute('aria-expanded', 'false')
    await 列の見出し(page, '列の一').click()
  })

  test('行を別のグループの見出しへ運ぶと入り、一覧にも出て、読み込み直しても残る', async ({
    page,
  }) => {
    const a = await 枠(page, 'col-move-a')
    const b = await 枠(page, 'col-move-b')
    await グループを作る(page, '列の元', [a.id])
    await グループを作る(page, '列の先', [b.id])

    const 保存 = page.waitForResponse((response) => response.url().includes('/api/projects/layout'))
    const 相手 = 行(列の区切り(page, '列の元'), 'col-move-a')
    await 掴んで運ぶ(page, await 中心(相手), await 中心(列の見出し(page, '列の先')))
    expect((await 保存).ok()).toBe(true)
    await expect(列の区切り(page, '列の先').getByTestId('pjt-tab')).toHaveCount(2)
    await expect(区切り(page, '列の先').getByTestId('project-group')).toHaveCount(2)
    // 運んだだけでは開かない
    await expect(page).toHaveURL(/\/$/)

    await page.reload()
    await openDashboard(page)
    await expect(列の区切り(page, '列の先').getByTestId('pjt-tab')).toHaveCount(2)
  })

  test('画面を開いた時、選んでいる行は端のぼかしに掛からない位置に出る', async ({ page }) => {
    const 組: { id: string; box: Locator }[] = []
    for (let i = 0; i < 12; i += 1) 組.push(await 枠(page, `col-reveal-${i}`))
    const 相手 = 行(page.getByTestId('pjt-tabs'), 'col-reveal-3').first()
    await 相手.locator('.pjt-tab-main').click()
    await expect(相手).toHaveAttribute('data-selected', 'true')

    await page.setViewportSize({ width: 1280, height: 360 })
    await page.reload()
    await expect(相手).toHaveAttribute('data-selected', 'true')
    const 列 = page.locator('.pjt-list')
    await expect.poll(() => 列.evaluate((e) => e.scrollTop)).toBeGreaterThan(0)
    await expect
      .poll(async () => {
        const 枠の下 = await 列.evaluate((e) => e.getBoundingClientRect().bottom)
        const 行の下 = await 相手.evaluate((e) => e.getBoundingClientRect().bottom)
        return 枠の下 - 行の下
      })
      .toBeGreaterThanOrEqual(31)
  })

  test('見出しを掴んで順を変えると、一覧も同じ順になる', async ({ page }) => {
    const a = await 枠(page, 'col-order-a')
    await グループを作る(page, '上の組', [a.id])
    await グループを作る(page, '下の組')

    const 保存 = page.waitForResponse((response) => response.url().includes('/api/projects/layout'))
    const from = await 中心(列の見出し(page, '下の組'))
    const to = await 中心(列の見出し(page, '上の組'))
    await 掴んで運ぶ(page, from, { x: from.x, y: to.y - 10 })
    expect((await 保存).ok()).toBe(true)
    await expect.poll(() => 見出しの順(page)).toEqual(expect.arrayContaining(['下の組']))
    expect((await 列の見出しの順(page)).slice(0, 2)).toEqual(['下の組', '上の組'])
    expect((await 見出しの順(page)).slice(0, 2)).toEqual(['下の組', '上の組'])
    await expect(列の区切り(page, '上の組').getByTestId('pjt-tab')).toHaveCount(1)
  })

  test('2つ目の見出しを掴んでも、見出しは指の下から動かない', async ({ page }) => {
    const a = await 枠(page, 'col-hold-a')
    await グループを作る(page, '列の上の段', [a.id])
    await グループを作る(page, '列の下の段')

    expect(
      await 掴んだ直後のずれ(
        page,
        列の見出し(page, '列の下の段'),
        列の区切り(page, '列の下の段'),
      ),
    ).toBeLessThanOrEqual(2)
  })

  test('見出しは矢印で止まり、左右で畳んで開く', async ({ page }) => {
    const a = await 枠(page, 'col-key-a')
    await グループを作る(page, '鍵の組', [a.id])

    await page.getByTestId('pjt-tabs-home').focus()
    await page.keyboard.press('ArrowDown')
    await expect(列の見出し(page, '鍵の組')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(列の見出し(page, '鍵の組')).toHaveAttribute('aria-expanded', 'false')
    await page.keyboard.press('ArrowRight')
    await expect(列の見出し(page, '鍵の組')).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('ArrowDown')
    await expect(行(列の区切り(page, '鍵の組'), 'col-key-a').locator('.pjt-tab-main')).toBeFocused()
  })

  test('畳んだ中の状態は、見出しの印が行の印と同じ右端の列に出る。選んでいる行は残る', async ({
    page,
  }) => {
    test.slow()
    const 中 = path.join(一時の置き場('pjt-groups-mark-'), 'naka')
    const 外 = path.join(一時の置き場('pjt-groups-mark-'), 'soto')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(中)
    mkdirSync(外)
    const ids: string[] = []
    for (const dir of [中, 外]) {
      await openSession(page, await spawnSession(page, dir))
      await fireHook(page, 'UserPromptSubmit')
      await page.getByTestId('pjt-tabs-home').click()
      ids.push((await (await addProject(page, dir)).getAttribute('data-project-id'))!)
    }
    await グループを作る(page, '印の組', [ids[0]])
    const 区 = 列の区切り(page, '印の組')
    await 列の見出し(page, '印の組').click()
    await expect(区.getByTestId('pjt-tab')).toHaveCount(0)
    const 見出しの印 = 区.locator('.pjt-head .state-mark')
    const 行の印 = 行(page.getByTestId('pjt-tabs'), 外).locator('.state-mark')
    const 右端 = async (mark: Locator) => Math.round((await mark.boundingBox())!.x + (await mark.boundingBox())!.width)
    expect(await 右端(見出しの印)).toBe(await 右端(行の印))

    // 中の PJT を開いて畳むと、その1行だけが残る
    await 列の見出し(page, '印の組').click()
    await 行(区, 中).click()
    await 列の見出し(page, '印の組').click()
    await expect(区.getByTestId('pjt-tab')).toHaveCount(1)
    await expect(区.getByTestId('pjt-tab')).toHaveAttribute('data-selected', 'true')
    await 列の見出し(page, '印の組').click()
  })

  test('未登録のフォルダは下の畳んだ見出しに入り、掴めない。閉じると消える', async ({
    page,
  }) => {
    const dir = 一時の置き場('pjt-groups-loose-')
    await page.goto(`/p/local/${encodeURIComponent(dir)}`)
    const 区 = 列の区切り(page, '未登録のフォルダ')
    // 畳んであっても、居る所の1行は出る
    await expect(区.getByTestId('pjt-tab')).toHaveCount(1)
    await expect(列の見出し(page, '未登録のフォルダ')).toHaveAttribute('aria-expanded', 'false')
    await page.getByTestId('pjt-tabs-home').click()
    await expect(区.getByTestId('pjt-tab')).toHaveCount(0)
    await 列の見出し(page, '未登録のフォルダ').click()
    const 相手 = 行(区, dir)
    const from = await 中心(相手)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x, from.y - 40, { steps: 6 })
    expect(await 相手.getAttribute('data-dragging')).toBeNull()
    await page.mouse.up()
    await 相手.getByTestId('pjt-tab-close').click()
    await expect(区).toHaveCount(0)
    await page.evaluate(() => localStorage.removeItem('agentdashboard.pjt-sections'))
  })

  test('ハーネスは固定の1つで、行を運び込むことも運び出すこともできない', async ({ page }) => {
    const a = await 枠(page, 'col-harness-a')
    await グループを作る(page, '外の組', [a.id])
    await グループを作る(page, '隣の組')
    await page.getByTestId('section-link-harness').click()
    const dir = path.join(一時の置き場('pjt-groups-harness-'), '.codex-sample')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(dir)
    await page.getByTestId('project-add-open').click()
    await page.getByTestId('project-add-path').fill(dir)
    await page.getByTestId('project-add-submit').click()
    await expect(page.getByTestId('project-add-sheet')).toHaveCount(0)
    await page.getByTestId('section-link-project').click()

    const ハーネス = 列の区切り(page, 'ハーネス')
    const 組 = 列の区切り(page, '外の組')
    await expect(行(ハーネス, dir)).toHaveCount(1)
    // ほかの試験が残した行を畳んで、ハーネスを画面の中へ入れる
    const なし = 列の見出し(page, 'グループなし')
    if ((await なし.count()) > 0) await なし.click()

    await 掴んで運ぶ(page, await 中心(行(ハーネス, dir)), await 中心(列の見出し(page, '外の組')))
    await expect(行(ハーネス, dir)).toHaveCount(1)
    await expect(組.getByTestId('pjt-tab')).toHaveCount(1)

    // 離した行は、元の場所へ戻る途中で次に掴む行の上を通る。通り過ぎる前に押すと、そちらを掴む
    await expect(page.locator('[data-reorder-settling]')).toHaveCount(0)
    // 落とせる区切りの上では面が出て、ハーネスの上では出ない
    const 相手 = 行(組, 'col-harness-a')
    const from = await 中心(相手)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    const 隣 = await 中心(列の見出し(page, '隣の組'))
    await page.mouse.move(隣.x, 隣.y, { steps: 12 })
    await expect(列の区切り(page, '隣の組')).toHaveAttribute('data-drop', 'true')
    const 先 = await 中心(列の見出し(page, 'ハーネス'))
    await page.mouse.move(先.x, 先.y, { steps: 12 })
    await expect(列の区切り(page, '隣の組')).not.toHaveAttribute('data-drop', 'true')
    await expect(ハーネス).not.toHaveAttribute('data-drop', 'true')
    await page.mouse.up()
    await expect(組.getByTestId('pjt-tab')).toHaveCount(1)
    await expect(行(ハーネス, 'col-harness-a')).toHaveCount(0)

    await page.reload()
    await openDashboard(page)
    await expect(組.getByTestId('pjt-tab')).toHaveCount(1)
    await expect(行(ハーネス, dir)).toHaveCount(1)
    await page.evaluate(() => localStorage.removeItem('agentdashboard.pjt-sections'))
  })
})
