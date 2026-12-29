import fs from 'node:fs'
import path from 'node:path'

import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import {
  addProject,
  archiveAll,
  expectTerminalToContain,
  openDashboard,
  openSession,
  setTerminalView,
  showTerminal,
  showTranscript,
  spawnSession,
  terminalScroll,
  terminalText,
  typeLine,
  一時の置き場,
  見えている,
} from './helpers'

/**
 * PJT タブを移って戻った時に、離れた時のまま残る物（`DESIGN.md` §63）。
 *
 * 裏のタブは `display: none` になり effect が畳まれる。送り位置・元に戻す履歴・
 * 端末の遡りは、実ブラウザでしか確かめられない。
 */

let pageErrors: string[] = []

test.beforeEach(async ({ page }) => {
  pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.addInitScript(() => {
    const key = 'agentdashboard.pjt-tabs'
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({ seeded: true }))
    }
  })
})

test.afterEach(async ({ page }) => {
  await archiveAll(page)
  expect(pageErrors).toEqual([])
})

const 画像 = {
  name: 'a.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
}

const 名前 = (dir: string) => path.basename(dir)
const タブ = (page: Page, dir: string) => page.getByTestId('pjt-tab').filter({ hasText: 名前(dir) })

async function 移る(page: Page, dir: string) {
  await タブ(page, dir).click()
  await expect(タブ(page, dir)).toHaveAttribute('data-selected', 'true')
}

/** 移った先にしばらく居てから戻る。畳まれた後の非同期の処理が走る間をあける */
async function 往復(page: Page, 先: string, 元: string) {
  await 移る(page, 先)
  await page.waitForTimeout(800)
  await 移る(page, 元)
}

async function 枠を開く(page: Page, dir: string) {
  const group = await addProject(page, dir)
  await group.dblclick({ position: { x: 5, y: 5 } })
  await expect(タブ(page, dir)).toHaveAttribute('data-selected', 'true')
}

/** 行き先の PJT（枠だけ）を開いてから、一覧へ戻る。 */
async function 行き先を用意する(page: Page, dir: string) {
  await 枠を開く(page, dir)
  await page.getByTestId('pjt-tabs-home').click()
  await expect(page.getByTestId('project-add-open')).toBeVisible()
}

async function 別の画面(browser: Browser, cardId: string) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await openDashboard(page)
  await page.goto(`/s/${cardId}`)
  await showTerminal(page)
  await expectTerminalToContain(page, '[fake-claude] ready')
  return { page, close: () => context.close() }
}

/** 中で実際に縦へ送れる要素に印を付けて返す。作り直されると印が消えるので、気づける */
async function 送れる箱(root: Locator, 印: string): Promise<Locator> {
  await expect
    .poll(
      () =>
        root.evaluate((element, mark) => {
          const all = [element, ...element.querySelectorAll('*')] as HTMLElement[]
          const found = all.find(
            (one) =>
              one.scrollHeight - one.clientHeight > 100 &&
              ['auto', 'scroll'].includes(getComputedStyle(one).overflowY),
          )
          found?.setAttribute('data-keep-probe', mark)
          return found !== undefined
        }, 印),
      { message: `${印}：縦に送れる箱があること`, timeout: 20_000 },
    )
    .toBe(true)
  return root.page().locator(`[data-keep-probe="${印}"]`)
}

const 送り = (box: Locator) => box.evaluate((element) => Math.round(element.scrollTop))

/** 送り位置を置いて、落ち着いた値を返す。 */
async function 送る(box: Locator, top: number): Promise<number> {
  await box.evaluate((element, to) => (element.scrollTop = to), top)
  await box.page().waitForTimeout(300)
  const at = await 送り(box)
  expect(at, '先頭から離れた所へ送れていること').toBeGreaterThan(100)
  return at
}

async function サイドバーを開く(page: Page) {
  await 見えている(page, 'project-files-toggle').click()
  await expect(見えている(page, 'project-files-panel')).toBeVisible()
}

async function ファイルを開く(page: Page, 名: string) {
  await 見えている(page, 'project-files-panel')
    .getByTestId('folder-entry')
    .filter({ hasText: 名 })
    .click()
  await expect(見えている(page, 'file-view')).toContainText(名)
}

const 行たち = (n: number, 頭: string) =>
  Array.from({ length: n }, (_, i) => `${頭} ${i}`).join('\n') + '\n'

test('1. 未保存の編集は、中身・キャレット・元に戻す履歴ごと残る（コードの編集面）', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  const 元 = 行たち(20, '行')
  fs.writeFileSync(path.join(a, 'code.txt'), 元)
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await 枠を開く(page, a)
  await サイドバーを開く(page)
  await ファイルを開く(page, 'code.txt')

  const editor = 見えている(page, 'file-editor')
  await expect(editor).toHaveValue(元)
  await editor.click()
  await editor.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(3, 3))
  await page.keyboard.type('XYZ')
  const 編集後 = 元.slice(0, 3) + 'XYZ' + 元.slice(3)
  await expect(editor).toHaveValue(編集後)

  await 往復(page, b, a)

  await expect(editor).toHaveValue(編集後)
  await expect(editor).toBeFocused()
  expect(await editor.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(6)
  // ブラウザの元に戻すは1字ずつのことがある。打った3字ぶん押す
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Control+z')
  await expect(editor).toHaveValue(元)
  expect(fs.readFileSync(path.join(a, 'code.txt'), 'utf8')).toBe(元)
})

test('1. 未保存の編集は、中身・キャレット・元に戻す履歴ごと残る（Markdown の編集面）', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  fs.writeFileSync(path.join(a, 'doc.md'), '# 見出し\n\n本文の目印\n\n次の段落\n')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await 枠を開く(page, a)
  await サイドバーを開く(page)
  await ファイルを開く(page, 'doc.md')

  const editor = 見えている(page, 'file-markdown-editor')
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  const 段落 = editor.locator('p').filter({ hasText: '本文の目印' })
  await 段落.click()
  await page.keyboard.press('End')
  await page.keyboard.type('XYZ')
  await expect(段落).toHaveText('本文の目印XYZ')

  await 往復(page, b, a)

  await expect(段落).toHaveText('本文の目印XYZ')
  await expect(editor).toBeFocused()
  await page.keyboard.type('!')
  await expect(段落).toHaveText('本文の目印XYZ!')
  await page.keyboard.press('Control+z')
  await expect(段落).not.toContainText('!')
  await expect
    .poll(async () => {
      await page.keyboard.press('Control+z')
      return 段落.innerText()
    })
    .toBe('本文の目印')
})

test('2. ファイルの本文の送り位置と、開いているファイルのタブの並びが残る', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  fs.writeFileSync(path.join(a, 'code.txt'), 行たち(400, '行'))
  fs.writeFileSync(
    path.join(a, 'long.md'),
    Array.from({ length: 150 }, (_, i) => `段落 ${i}`).join('\n\n') + '\n',
  )
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await 枠を開く(page, a)
  await サイドバーを開く(page)
  await ファイルを開く(page, 'long.md')
  await ファイルを開く(page, 'code.txt')
  const 並び = () => 見えている(page, 'file-tab').allInnerTexts()
  const 開いた順 = await 並び()
  expect(開いた順).toHaveLength(2)

  const editor = 見えている(page, 'file-editor')
  await expect(editor).toHaveValue(/行 399/)
  const コード = await 送る(editor, 1500)
  await 往復(page, b, a)
  await expect(editor).toBeVisible()
  await page.waitForTimeout(300)
  expect(await 送り(editor), 'コードの送り位置').toBe(コード)
  expect(await 並び()).toEqual(開いた順)

  await 見えている(page, 'file-tab').filter({ hasText: 'long.md' }).click()
  await expect(見えている(page, 'file-markdown-editor')).toContainText('段落 149')
  const 本文 = await 送れる箱(見えている(page, 'file-view'), 'md')
  const 整形 = await 送る(本文, 1200)
  await 往復(page, b, a)
  await expect(見えている(page, 'file-markdown-editor')).toBeVisible()
  await page.waitForTimeout(500)
  expect(await 送り(本文), 'Markdown の送り位置').toBe(整形)
  expect(await 並び()).toEqual(開いた順)
})

/**
 * 親子をつないだ長い会話の記録。つながないと、別々の枝（巻き戻し前）に畳まれる。
 *
 * `jsonl` は書き済みの行数を飛ばして追記するので、1本に書いて区切って流す。
 */
function 会話を書く(file: string, 組: readonly [頭: string, 数: number][]) {
  const lines: string[] = []
  let parentUuid: string | undefined
  const 足す = (type: 'user' | 'assistant', uuid: string, content: unknown) => {
    lines.push(JSON.stringify({ type, uuid, parentUuid, message: { content } }))
    parentUuid = uuid
  }
  for (const [頭, 数] of 組) {
    for (let i = 0; i < 数; i += 1) {
      足す('user', `${頭}-u${i}`, `${頭}の指示 ${i}`)
      足す('assistant', `${頭}-a${i}`, [{ type: 'text', text: `${頭}の返事 ${i}\n\nつづきの段落 ${i}` }])
    }
  }
  fs.writeFileSync(file, lines.join('\n') + '\n')
}

/** いま上端に見えている行と、その上端からのずれ。 */
const 読んでいる行 = (tree: Locator) =>
  tree.evaluate((element) => {
    const top = element.getBoundingClientRect().top
    const rows = [...element.querySelectorAll<HTMLElement>('[data-row-id]')]
      .map((row) => ({ row, box: row.getBoundingClientRect() }))
      .filter((one) => one.box.bottom > top + 40)
      .sort((x, y) => x.box.top - y.box.top)
    return { id: rows[0].row.dataset.rowId!, at: Math.round(rows[0].box.top - top) }
  })

const 行のずれ = (tree: Locator, id: string) =>
  tree.evaluate((element, rowId) => {
    const row = [...element.querySelectorAll<HTMLElement>('[data-row-id]')].find(
      (one) => one.dataset.rowId === rowId,
    )
    return row
      ? Math.round(row.getBoundingClientRect().top - element.getBoundingClientRect().top)
      : null
  }, id)

const 末尾まで = (tree: Locator) =>
  tree.evaluate((element) =>
    Math.round(element.scrollHeight - element.clientHeight - element.scrollTop),
  )

test('3. 会話を上へ送った位置は裏で返事が足されても動かず、末尾に居た時は新しい末尾が見える', async ({
  page,
  browser,
}) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  const 会話 = path.join(a, 'talk.jsonl')
  会話を書く(会話, [['元', 60], ['裏一', 2], ['裏二', 2]])
  await openDashboard(page)
  await 行き先を用意する(page, b)
  const tile = await spawnSession(page, a)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  await typeLine(page, 'hook SessionStart')
  await expectTerminalToContain(page, '[fake-claude] hook-sent: SessionStart')
  await typeLine(page, `jsonl ${会話} 120`)
  await expectTerminalToContain(page, '[fake-claude] jsonl-appended: 120')
  await typeLine(page, 'hook Stop')
  await showTranscript(page)
  const tree = 見えている(page, 'transcript-tree')
  await expect(tree).toContainText('元の返事 59')

  const 別 = await 別の画面(browser, cardId)
  try {
    await tree.hover()
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.wheel(0, -500)
      await page.waitForTimeout(100)
    }
    await page.waitForTimeout(500)
    expect(await 末尾まで(tree)).toBeGreaterThan(500)
    const 前 = await 読んでいる行(tree)

    await 移る(page, b)
    const 続きを流す = async () => {
      await typeLine(別.page, `jsonl ${会話} 4`)
      await typeLine(別.page, 'hook Stop')
    }
    await 続きを流す()
    await expectTerminalToContain(別.page, '[fake-claude] jsonl-appended: 4')
    await page.waitForTimeout(2500)
    await 移る(page, a)
    await page.waitForTimeout(800)

    await expect.poll(() => 行のずれ(tree, 前.id), { message: '読んでいた行が同じ所にある' }).toBe(前.at)

    await 見えている(page, 'transcript-to-latest').click()
    await expect(tree).toContainText('裏一の返事 1')
    await expect.poll(() => 末尾まで(tree)).toBeLessThan(5)
    await page.waitForTimeout(500)

    await 移る(page, b)
    await 続きを流す()
    await page.waitForTimeout(2500)
    await 移る(page, a)

    await expect(tree.getByText('裏二の返事 1')).toBeInViewport()
    await expect.poll(() => 末尾まで(tree)).toBeLessThan(5)
  } finally {
    await 別.close()
  }
})

async function 三本の面を開く(page: Page, dir: string) {
  for (let i = 0; i < 3; i += 1) {
    await spawnSession(page, dir)
  }
  await 枠を開く(page, dir)
  await expect(見えている(page, 'session-view')).toHaveCount(3)
  const rail = 見えている(page, 'group-rail')
  expect(await rail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(400)
  return rail
}

const 横 = (rail: Locator) => rail.evaluate((el) => Math.round(el.scrollLeft))

test('4. 横に並んだセッションの面の、横の送り位置が残る', async ({ page }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  const rail = await 三本の面を開く(page, a)
  await rail.evaluate((el) => (el.scrollLeft = 400))
  await page.waitForTimeout(600)
  const 前 = await 横(rail)
  expect(前).toBeGreaterThan(100)

  await 往復(page, b, a)
  await page.waitForTimeout(500)

  expect(await 横(rail)).toBe(前)
})

const 端末の上端の字 = (page: Page) =>
  page.evaluate(() => {
    const all = [...document.querySelectorAll('[data-testid="terminal"]')]
    const container = all.find((one) => one.checkVisibility()) as unknown as {
      __terminal: import('@xterm/xterm').Terminal
    }
    const buffer = container.__terminal.buffer.active
    return Array.from(
      { length: 3 },
      (_, i) => buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '',
    ).join('\n')
  })

test('5. 端末を上へ送った位置が残り、裏で出た出力も欠けない', async ({ page, browser }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  const tile = await spawnSession(page, a)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  // 1行ごとに違う字で、遡れるだけ流す（打った行と出た行で2行ずつ増える）。
  // 先に `tree Esc to` で選ぶ画面と見なさせ、擬似 claude に入力欄を描かせない。描かせると、画面の上端の
  // 3行を毎回消して描き直すので、上へ流れた行が全部罫線になり、遡っても字が残らない
  await typeLine(page, 'tree Esc to')
  for (let i = 0; i < 40; i += 1) {
    await typeLine(page, `paint 目印${i}`)
  }
  await expectTerminalToContain(page, '目印39')

  const 別 = await 別の画面(browser, cardId)
  try {
    await page.waitForTimeout(1000)
    await 見えている(page, 'terminal').hover()
    for (let i = 0; i < 5; i += 1) {
      await page.mouse.wheel(0, -200)
      await page.waitForTimeout(100)
    }
    await page.waitForTimeout(500)
    const 前 = await terminalScroll(page)
    expect(前.viewportY, '上へ遡れていること').toBeLessThan(前.baseY)
    const 字 = await 端末の上端の字(page)

    await 移る(page, b)
    for (const n of [1, 2, 3]) await typeLine(別.page, `paint 裏の出力${n}`)
    await expectTerminalToContain(別.page, '裏の出力3')
    await page.waitForTimeout(1500)
    await 移る(page, a)
    await page.waitForTimeout(800)

    await expectTerminalToContain(page, '裏の出力3')
    const 後 = await terminalScroll(page)
    expect(後.viewportY).toBe(前.viewportY)
    expect(await 端末の上端の字(page)).toBe(字)
    const 全部 = await terminalText(page)
    for (const 印 of ['目印0', '目印39', '裏の出力1', '裏の出力2']) {
      expect(全部).toContain(印)
    }

    // 画面の上でも遡った所が出ていて、そこから下へ送れる（内部の位置と DOM がずれていない）
    await 見えている(page, 'terminal').hover()
    await page.mouse.wheel(0, 100)
    await expect.poll(async () => (await terminalScroll(page)).viewportY).toBeGreaterThan(前.viewportY)
    expect((await terminalScroll(page)).viewportY).toBeLessThan(前.viewportY + 15)

    // xterm は1回のホイールで数行しか送らない
    await expect
      .poll(
        async () => {
          await page.mouse.wheel(0, 1000)
          const at = await terminalScroll(page)
          return at.baseY - at.viewportY
        },
        { timeout: 30_000, intervals: [200] },
      )
      .toBe(0)
    await 移る(page, b)
    await typeLine(別.page, 'paint 末尾の出力')
    await expectTerminalToContain(別.page, '末尾の出力')
    await page.waitForTimeout(1500)
    await 移る(page, a)
    await expectTerminalToContain(page, '末尾の出力')
    await expect
      .poll(async () => {
        const at = await terminalScroll(page)
        return at.baseY - at.viewportY
      })
      .toBe(0)
  } finally {
    await 別.close()
  }
})

test('6. サイドバーのフォルダの開き方と送り位置が残る', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  fs.mkdirSync(path.join(a, 'docs', 'inner'), { recursive: true })
  fs.writeFileSync(path.join(a, 'docs', 'inner', 'deep.txt'), 'x')
  for (let i = 0; i < 60; i += 1) {
    fs.writeFileSync(path.join(a, `file-${String(i).padStart(2, '0')}.txt`), 'x')
  }
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await 枠を開く(page, a)
  await サイドバーを開く(page)
  const panel = 見えている(page, 'project-files-panel')
  const 行 = (名: string) => panel.getByTestId('folder-entry').filter({ hasText: 名 }).first()
  await 行('docs').click()
  await 行('inner').click()
  await expect(行('deep.txt')).toBeVisible()
  const box = await 送れる箱(panel, 'tree')
  const 前 = await 送る(box, 500)

  await 往復(page, b, a)
  await page.waitForTimeout(500)

  expect(await 送り(box)).toBe(前)
  await expect(行('deep.txt')).toHaveCount(1)
  await expect(行('docs')).toHaveAttribute('aria-expanded', 'true')
  await expect(行('inner')).toHaveAttribute('aria-expanded', 'true')
})

test('7. メモの面の書きかけが残り、続きが打てる', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await openSession(page, await spawnSession(page, a))
  await 見えている(page, 'memo-toggle').click()
  const 欄 = 見えている(page, 'memo-compose').locator('[contenteditable="true"]').first()
  await 欄.click()
  await page.keyboard.type('書きかけのメモ')
  await expect(欄).toHaveText('書きかけのメモ')

  await 往復(page, b, a)

  await expect(欄).toHaveText('書きかけのメモ')
  await expect(欄).toBeFocused()
  await page.keyboard.type('の続き')
  await expect(欄).toHaveText('書きかけのメモの続き')
  await expect(見えている(page, 'memo-bubble')).toHaveCount(0)
  // 元に戻すは、移る前に打った字まで遡れる
  await expect
    .poll(async () => {
      await page.keyboard.press('Control+z')
      return (await 欄.innerText()).trim()
    })
    .toBe('')
})

test('8. 添付つきで送った直後に移っても、送り終えていて、二重に送られない', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await openSession(page, await spawnSession(page, a))
  // 会話の記録の場所をサーバへ知らせる
  await typeLine(page, 'hook SessionStart')
  await expectTerminalToContain(page, '[fake-claude] hook-sent: SessionStart')
  let 運んだ回数 = 0
  await page.route('**/attachments?card=*', async (route) => {
    運んだ回数 += 1
    await new Promise((done) => setTimeout(done, 1500))
    await route.continue()
  })
  const view = 見えている(page, 'session-view')
  await view.getByTestId('composer-file').setInputFiles(画像)
  await expect(view.getByTestId('composer-attachment-remove')).toHaveCount(1)
  await view.getByTestId('composer-input').fill('keep-send-one')
  await view.getByTestId('composer-send').click()

  // 運んでいる最中に移る
  await 移る(page, b)
  await page.waitForTimeout(5000)
  await 移る(page, a)

  await expect(view.getByTestId('composer-input')).toHaveValue('')
  await expect(view.getByTestId('composer-attachment-remove')).toHaveCount(0)
  await expect(view.getByTestId('composer-send')).toBeEnabled()
  const 受け取った回数 = async () =>
    (await terminalText(page)).split('received: keep-send-one').length - 1
  await expect.poll(受け取った回数).toBe(1)
  await showTranscript(page)
  // 擬似 claude の記録は、吹き出しに画像が出る形。送ったぶんが1つだけであること
  const 吹き出し = 見えている(page, 'transcript-tree').getByTestId('user-bubble')
  await expect(吹き出し.getByTestId('transcript-image')).toHaveCount(1)
  await expect(吹き出し).toHaveCount(1)
  await 往復(page, b, a)
  await page.waitForTimeout(1000)
  await setTerminalView(page, true)
  expect(await 受け取った回数()).toBe(1)
  expect(運んだ回数).toBe(1)
})

test('9. 権限の確認のカードは移って戻っても残り、答えが claude へ届く', async ({ page, browser }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  const tile = await spawnSession(page, a)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  const 別 = await 別の画面(browser, cardId)
  const 頼む = (command: string) =>
    typeLine(
      別.page,
      `hook PermissionRequest {"tool_name":"Bash","tool_input":{"command":"${command}"}}`,
    )
  // 擬似 claude は、フックの標準出力（claude へ渡る答え）を引用符付きで画面に出す
  const 届いた答え = async () =>
    (await terminalText(別.page)).replace(/[\n\\"]/g, '').split('behavior:allow').length - 1
  try {
    // 出ている時に移る
    await showTranscript(page)
    await 頼む('echo one')
    const dock = 見えている(page, 'prompt-dock')
    await expect(dock).toContainText('echo one')
    await 往復(page, b, a)
    await expect(dock).toContainText('echo one')
    // 戻った直後の押下は、確認のカードが受け付けない（`lib/dockKeys.ts`）
    await page.waitForTimeout(1000)
    await dock.getByTestId('prompt-allow').click()
    await expect(page.getByTestId('prompt-dock')).toHaveCount(0)
    await expect.poll(届いた答え, { timeout: 30_000 }).toBe(1)

    // 裏に居る間に届く
    await 移る(page, b)
    await 頼む('echo two')
    await expect(タブ(page, a)).toHaveAttribute('data-state', 'ask')
    await 移る(page, a)
    await expect(dock).toContainText('echo two')
    await page.waitForTimeout(1000)
    await dock.getByTestId('prompt-allow').click()
    await expect(page.getByTestId('prompt-dock')).toHaveCount(0)
    await expect.poll(届いた答え, { timeout: 30_000 }).toBe(2)
  } finally {
    await 別.close()
  }
})

const 中身の数 = (page: Page, key: string) =>
  page.evaluate(
    (want) =>
      [...document.querySelectorAll<HTMLElement>('[data-pjt-tab]')].filter(
        (one) => one.dataset.pjtTab === want,
      ).length,
    key,
  )

test('10. 9枚開くと1枚目は畳まれ、戻ると作り直される。添付があれば畳まない', async ({ page }) => {
  test.slow()
  const 一 = 一時の置き場('keep-first-')
  const 他 = Array.from({ length: 8 }, (_, i) => 一時の置き場(`keep-other${i}-`))
  const 元 = 行たち(10, '行')
  fs.writeFileSync(path.join(一, 'code.txt'), 元)
  await openDashboard(page)
  await openSession(page, await spawnSession(page, 一))
  const 一の場所 = page.url()
  await showTerminal(page)
  await 見えている(page, 'composer-input').fill('一枚目の書きかけ')
  await サイドバーを開く(page)
  await ファイルを開く(page, 'code.txt')
  await 見えている(page, 'file-editor').fill('書き換えた\n')
  // 書きかけがブラウザの控えに入るまで待つ
  await expect
    .poll(() => page.evaluate(() => JSON.stringify(localStorage).includes('書き換えた')))
    .toBe(true)
  const key = (await タブ(page, 一).getAttribute('data-pjt-key'))!
  expect(await 中身の数(page, key)).toBeGreaterThan(0)

  for (const dir of 他) {
    await page.getByTestId('pjt-tabs-home').click()
    await 枠を開く(page, dir)
  }
  await expect(page.getByTestId('pjt-tab')).toHaveCount(9)
  await expect.poll(() => 中身の数(page, key)).toBe(0)

  await 移る(page, 一)
  await expect(page).toHaveURL(一の場所)
  await expect(見えている(page, 'composer-input')).toHaveValue('一枚目の書きかけ')
  await expect(見えている(page, 'file-editor')).toHaveValue('書き換えた\n')
  // 端末と会話の切替は覚えない（読み直しと同じく会話へ戻る）。開けば端末が描き直される
  await setTerminalView(見えている(page, 'session-view'), true)
  await expectTerminalToContain(page, '[fake-claude] ready')

  await 見えている(page, 'composer-file').setInputFiles(画像)
  await expect(見えている(page, 'composer-attachment-remove')).toHaveCount(1)
  for (const dir of 他) {
    await 移る(page, dir)
  }
  expect(await 中身の数(page, key)).toBeGreaterThan(0)
  await 移る(page, 一)
  await expect(見えている(page, 'composer-attachment-remove')).toHaveCount(1)
  await expect(見えている(page, 'composer-input')).toHaveValue('一枚目の書きかけ')
})

/** 見えている端末の上で横へ回して、レールがその量だけ動くことを確かめる。 */
async function 横へ回す(page: Page, rail: Locator) {
  await rail.evaluate((el) => (el.scrollLeft = 0))
  await page.waitForTimeout(600)
  await 見えている(page, 'terminal').first().hover()
  await page.mouse.wheel(200, 0)
  await page.waitForTimeout(600)
  expect(await 横(rail), '見えている方が、回した量だけ動く').toBe(200)
}

test('11. タブが2枚ある時、ホイールの横送りは見えている方だけに効く', async ({ page }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  const railA = await 三本の面を開く(page, a)
  for (let i = 0; i < 3; i += 1) {
    await setTerminalView(見えている(page, 'session-view').nth(i), true)
  }
  await page.getByTestId('pjt-tabs-home').click()
  for (let i = 0; i < 3; i += 1) {
    await spawnSession(page, b)
  }
  await 枠を開く(page, b)
  await expect(見えている(page, 'session-view')).toHaveCount(3)
  const railB = 見えている(page, 'group-rail')
  for (let i = 0; i < 3; i += 1) {
    await setTerminalView(見えている(page, 'session-view').nth(i), true)
  }
  // `見えている` は引き直すので、移った後は別の PJT のレールを指す。要素へ印を付けて固定する
  await railB.evaluate((el) => el.setAttribute('data-keep-probe', 'rail-b'))
  const 固定B = page.locator('[data-keep-probe="rail-b"]')
  await 移る(page, a)
  await railA.evaluate((el) => el.setAttribute('data-keep-probe', 'rail-a'))
  const 固定A = page.locator('[data-keep-probe="rail-a"]')
  await 固定A.evaluate((el) => (el.scrollLeft = 120))
  await page.waitForTimeout(600)
  const Aの位置 = await 横(固定A)

  await 移る(page, b)
  await 横へ回す(page, 固定B)
  await 移る(page, a)
  await page.waitForTimeout(500)
  expect(await 横(固定A), '裏の PJT は動いていない').toBe(Aの位置)

  await 横へ回す(page, 固定A)
  await 移る(page, b)
  await page.waitForTimeout(500)
  expect(await 横(固定B), '裏の PJT は動いていない').toBe(200)
})

/** このタブがサーバへ名乗った端末の大きさを集める。**開く前に**仕掛ける */
function 大きさの便りを集める(page: Page) {
  const sent: { t: string; card_id: string; rows: number }[] = []
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      const one = JSON.parse(payload) as (typeof sent)[number]
      if (one.t === 'resize' || one.t === 'sub_pty') sent.push(one)
    })
  })
  return {
    消す: () => void sent.splice(0),
    最後の行: (cardId: string) => sent.filter((one) => one.card_id === cardId).at(-1)?.rows,
  }
}

const 面 = (page: Page, cardId: string) => page.locator(`[data-testid="session-view"][data-card-id="${cardId}"]`).filter({ visible: true })
const 行数 = async (page: Page, cardId: string) =>
  Number(await 面(page, cardId).getByTestId('terminal').getAttribute('data-rows'))

test('12. 端末を操作中のまま移り、窓の高さが変わってから戻ると、行数が送られる', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  const 便り = 大きさの便りを集める(page)
  await openDashboard(page)
  // 移る先は、端末に焦点を置いて離れる（戻った時に焦点が端末へ戻る）
  await openSession(page, await spawnSession(page, b))
  await 見えている(page, 'terminal').click()
  await page.getByTestId('pjt-tabs-home').click()
  const tile = await spawnSession(page, a)
  const cardId = (await tile.getAttribute('data-card-id'))!
  await openSession(page, tile)
  // こちらは端末を触ってから、焦点を指示の入力欄へ置く（端末は操作中のまま）
  await 見えている(page, 'terminal').click()
  await 見えている(page, 'composer-input').click()
  await page.waitForTimeout(600)
  const 前 = await 行数(page, cardId)

  await 移る(page, b)
  await page.setViewportSize({ width: 1280, height: 540 })
  await page.waitForTimeout(600)
  便り.消す()
  await 移る(page, a)

  await expect.poll(() => 行数(page, cardId)).toBeLessThan(前)
  await expect.poll(async () => 便り.最後の行(cardId) === (await 行数(page, cardId))).toBe(true)
})

test('13. 添付を付けたまま専用画面へ移って戻ると、PJT の画面の端末の大きさで取り直す', async ({ page }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  const 便り = 大きさの便りを集める(page)
  await openDashboard(page)
  const 一本目 = (await (await spawnSession(page, a)).getAttribute('data-card-id'))!
  const cardId = (await (await spawnSession(page, a)).getAttribute('data-card-id'))!
  await 枠を開く(page, a)
  await expect(見えている(page, 'session-view')).toHaveCount(2)
  for (const id of [一本目, cardId]) {
    await setTerminalView(面(page, id), true)
    await expect(面(page, id).getByTestId('terminal')).toHaveAttribute('data-rows', /\d+/)
  }
  // 操作中でない方の面から専用画面へ行く（操作中の面は、戻れば必ず行数を送る）
  await 面(page, 一本目).getByTestId('terminal').click()
  await 面(page, cardId).getByTestId('composer-file').setInputFiles(画像)
  await expect(面(page, cardId).getByTestId('composer-attachment-remove')).toHaveCount(1)
  await page.waitForTimeout(600)
  const 前 = await 行数(page, cardId)

  await 面(page, cardId).getByTestId('zoom-toggle').click()
  await expect(page).toHaveURL(new RegExp(`/s/${cardId}`))
  // 住所は画面より先に替わる
  await expect(見えている(page, 'session-view')).toHaveCount(1)
  await showTerminal(page)
  await expect.poll(() => 便り.最後の行(cardId), '専用画面は別の行数を名乗る').not.toBe(前)

  await page.goBack()
  await expect(見えている(page, 'session-view')).toHaveCount(2)
  await expect(面(page, cardId).getByTestId('composer-attachment-remove')).toHaveCount(1)

  await expect.poll(async () => 便り.最後の行(cardId) === (await 行数(page, cardId))).toBe(true)
})

test('14. 裏に居る間に運び終わったメモの画像も、書きかけに残る', async ({ page }) => {
  const a = 一時の置き場('keep-a-')
  const b = 一時の置き場('keep-b-')
  await openDashboard(page)
  await 行き先を用意する(page, b)
  await openSession(page, await spawnSession(page, a))
  let 答える: () => void = () => {}
  const 待ち = new Promise<void>((resolve) => (答える = resolve))
  let 届いた = false
  await page.route('**/attachments?card=*', async (route) => {
    届いた = true
    await 待ち
    await route.continue()
  })
  await 見えている(page, 'memo-toggle').click()
  const 欄 = 見えている(page, 'memo-compose').locator('[contenteditable="true"]').first()
  await 欄.click()
  await 欄.evaluate((element, base64) => {
    const data = new DataTransfer()
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    data.items.add(new File([bytes], 'a.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, 画像.buffer.toString('base64'))
  await expect.poll(() => 届いた).toBe(true)
  const 画像の入った書きかけ = () =>
    page.evaluate(() =>
      Object.entries(localStorage).some(
        ([key, value]) => key.startsWith('agentdashboard.drafts.') && String(value).includes('as=raw'),
      ),
    )
  expect(await 画像の入った書きかけ()).toBe(false)

  await 移る(page, b)
  const 運び終わり = page.waitForResponse('**/attachments?card=*')
  答える()
  await 運び終わり

  // **裏のまま**確かめる
  await expect.poll(画像の入った書きかけ).toBe(true)
  await expect(タブ(page, b)).toHaveAttribute('data-selected', 'true')
})

test('15. 添付を付けて裏に残した PJT の画面は、専用画面で開いたファイルを取り込み、消さない', async ({ page }) => {
  test.slow()
  const a = 一時の置き場('keep-a-')
  for (const 名 of ['一.md', '二.md', '三.md']) {
    fs.writeFileSync(path.join(a, 名), `${名}\n`)
  }
  const タブの並び = () => 見えている(page, 'file-tab')
  await openDashboard(page)
  await spawnSession(page, a)
  const cardId = (await (await spawnSession(page, a)).getAttribute('data-card-id'))!
  await 枠を開く(page, a)
  await expect(見えている(page, 'session-view')).toHaveCount(2)
  await サイドバーを開く(page)
  await ファイルを開く(page, '一.md')
  await 面(page, cardId).getByTestId('composer-file').setInputFiles(画像)
  await expect(面(page, cardId).getByTestId('composer-attachment-remove')).toHaveCount(1)

  await 面(page, cardId).getByTestId('zoom-toggle').click()
  await expect(page).toHaveURL(new RegExp(`/s/${cardId}`))
  // 住所は画面より先に替わる
  await expect(見えている(page, 'session-view')).toHaveCount(1)
  await ファイルを開く(page, '二.md')
  await expect(タブの並び()).toHaveText(['一.md', '二.md'])

  await page.goBack()
  await expect(見えている(page, 'session-view')).toHaveCount(2)
  // 添付が残っていれば、画面は作り直されず裏から戻ったもの
  await expect(面(page, cardId).getByTestId('composer-attachment-remove')).toHaveCount(1)
  await expect(タブの並び()).toHaveText(['一.md', '二.md'])

  await ファイルを開く(page, '三.md')
  await expect(タブの並び()).toHaveText(['一.md', '二.md', '三.md'])
})
