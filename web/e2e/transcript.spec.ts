import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { BODY_FOLD_GRACE_LINES } from '../src/lib/markdown'
import {
  archiveAll,
  命令を送る,
  dequeue,
  enqueue,
  FIXTURES,
  fireHook,
  openDashboard,
  openSession,
  reply,
  say,
  setTerminalView,
  showTerminal,
  showTranscript,
  spawnSession,
  writeTranscript,
} from './helpers'

/**
 * 構造化ビューの通し確認（フェーズ3 / M3）。
 *
 * 実物のフィクスチャ（本物の claude が書いた JSONL）を擬似 claude に書かせ、
 * 「フック → パーサ → WebSocket → 画面」を端から端まで通す。単体テストは各層の中しか
 * 見ないので、経路が繋がっているかはここでしか分からない。
 */

/**
 * 履歴が届いたあとの判定に与える待ち（`積み残し_運用/要件.md` §8 の案A）。
 *
 * **`toBeVisible(届くまで)` の既定は5秒で、この画面ではそれでは足りない。** 履歴が届いた合図
 * （`data-row-count > 0`）が出た時点では**まだ行が流れ込んでいる最中**なので、重い通し
 * では後続の判定だけが間に合わない。7回落ちていて、失敗時のスナップショットには
 * **待っていた行が写っている**——出なかったのではなく、5秒を僅かに超えてから出た。
 *
 * **届く判定と同じ待ちを、行を見る判定にも与える。** 名前を付けてあるのは、次に足す人が
 * 揃えやすいようにするため。**素の `toBeVisible(届くまで)` をこのファイルへ足さないこと。**
 */
const 届くまで = { timeout: 30_000 }

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

/** セッションを起動し、トランスクリプトの場所を core に知らせるところまで。 */
async function startSession(page: Parameters<typeof openDashboard>[0]) {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  return tile
}

test('フィクスチャの履歴が構造化ビューに出る', async ({ page }) => {
  await startSession(page)

  // まだ何も書いていないので空
  await showTranscript(page)
  await expect(page.getByTestId('transcript-status')).toHaveAttribute('data-row-count', '0')

  // 打ち込む先は端末なので、書かせるときはターミナルへ戻す
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')

  await showTranscript(page)
  await expect
    .poll(
      async () =>
        Number(
          await page.getByTestId('transcript-status').getAttribute('data-row-count'),
        ),
      { message: '履歴が届くこと', timeout: 30_000 },
    )
    .toBeGreaterThan(0)

  // ユーザの指示とアシスタントの本文が根に並ぶ
  await expect(page.locator('[data-testid="transcript-row"][data-kind="user_message"]')).toHaveCount(
    1,
  )
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first(),
  ).toBeVisible(届くまで)
})

/**
 * まとめ行を、畳まれているものが無くなるまで開く。
 *
 * **ツールコールは1行ずつ並んでいない**（イシューグループ_2026-0820-2129 設計§2）。
 * 発言と発言の間の活動は**まとめ行1つ**に束ねられているので、開かないと `tool_call` の
 * 行は画面に1つも出ない。**開くと中から別のまとめ行が出てくることがある**（サブエージェント
 * の中など）ので、1周では足りない——「畳まれたまとめ行が無い」を条件に回す。
 */
async function openFolds(page: Parameters<typeof openDashboard>[0]) {
  const closed = page.locator('[data-kind="fold"][data-expanded="false"] button')
  await expect(page.locator('[data-kind="fold"], [data-kind="activity"]').first()).toBeVisible(届くまで)
  for (let guard = 0; guard < 30; guard++) {
    if (!await closed.count()) return
    await closed.first().click()
  }
  throw new Error('畳みを開き切れなかった')
}

async function openActivities(page: Parameters<typeof openDashboard>[0]) {
  await openFolds(page)
  const collapsed = page.locator(
    '[data-testid="transcript-row"][data-kind="activity"][data-expanded="false"]',
  )
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="activity"]').first(),
  ).toBeVisible(届くまで)

  // 上限は青天井にしない。開いても減らない形になったら、そこで止めて落とす
  for (let guard = 0; guard < 30; guard += 1) {
    await openFolds(page)
    if ((await collapsed.count()) === 0) {
      return
    }
    await collapsed.first().getByRole('button').first().click()
  }
  throw new Error('まとめ行を開き切れなかった（開いても畳まれたままの行が残っている）')
}

test('ツールコールを開くとコードの差分が出る', async ({ page }) => {
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)

  // Edit のツールコールを探して開く。**まず、それを抱えているまとめ行を開く**
  await openActivities(page)
  const editRow = page
    .locator('[data-testid="transcript-row"][data-kind="tool_call"]')
    .filter({ hasText: 'Edit' })
    .first()
  await expect(editRow).toBeVisible(届くまで)
  await editRow.getByRole('button').first().click()

  await expect(editRow.getByTestId('diff-view')).toBeVisible(届くまで)
  // 差分の中身（消えた行・増えた行）が実際に描かれている
  await expect(editRow.getByTestId('diff-view')).toContainText('TODO')
})

test('サブエージェントの中まで掘れる', async ({ page }) => {
  await startSession(page)

  await showTerminal(page)
  await writeTranscript(page, 'v2.1.220/subagent/session.jsonl')
  await fireHook(page, 'SessionStart')
  await showTranscript(page)

  await openActivities(page)
  const agentRow = page
    .locator('[data-testid="transcript-row"][data-kind="tool_call"]')
    .filter({ hasText: 'Agent' })
    .first()
  await expect(agentRow).toBeVisible(届くまで)
  await agentRow.getByRole('button').first().click()

  // サブエージェントの行が現れ、開くとその中の作業が見える
  await expect(page.locator('[data-kind="subagent"], [data-kind="fold"] button[aria-label*="サブエージェント"]').first()).toBeVisible(届くまで)
  await openFolds(page)
  const subagent = page.locator('[data-testid="transcript-row"][data-kind="subagent"]').first()
  await expect(subagent).toBeVisible(届くまで)
  await subagent.getByRole('button').first().click()
  // **中の作業も、また束ねられている。** ここを開き直さないと `Glob` は出てこない
  await openActivities(page)
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="tool_call"]').filter({
      hasText: 'Glob',
    }),
  ).toBeVisible(届くまで)
})

test('巻き戻し前のやりとりは畳まれ、開けば読める', async ({ page }) => {
  // `/rewind` は JSONL を物理的に巻き戻さず、同じファイルに2つ目の根として追記する
  // （設計§16 の実測）。そのまま全部並べると「巻き戻したのに前のやりとりが見えている」
  // という見え方になる
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/rewound/session.jsonl')
  await showTranscript(page)

  const rewound = page.locator('[data-testid="transcript-row"][data-kind="rewound"]')
  await expect(rewound).toBeVisible(届くまで)
  await expect(rewound).toContainText('取り消し・巻き戻し前のやりとり 2件')

  // 畳んでいる間は、最新の枝の発言だけが見える
  await expect(
    page.getByText('やっぱり2つ目の TODO のほうを書き換えて。').first(),
  ).toBeVisible(届くまで)
  await expect(page.getByText('notes.md の1つ目の TODO を DONE に書き換えて。')).toHaveCount(0)

  // 開けば読める（捨ててはいない）
  await page.getByTestId('rewound-toggle').click()
  await expect(
    page.getByText('notes.md の1つ目の TODO を DONE に書き換えて。').first(),
  ).toBeVisible(届くまで)
})

test('巻き戻して言い直すと、古い側だけが畳まれ、同じ発言が二重に並ばない', async ({ page }) => {
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/rewound-sibling/session.jsonl')
  await showTranscript(page)

  const rewound = page.locator('[data-testid="transcript-row"][data-kind="rewound"]')
  await expect(rewound).toBeVisible(届くまで)
  await expect(rewound).toContainText('巻き戻し前のやりとり')

  await expect(page.getByText('やっぱり挨拶だけして').first()).toBeVisible(届くまで)
  await expect(page.getByText('c.txt を読んで')).toHaveCount(0)
  await expect(page.getByText('b.txt も読んで')).toHaveCount(0)

  await page.getByTestId('rewound-toggle').click()
  await expect(page.getByText('b.txt も読んで').first()).toBeVisible(届くまで)
  await expect(page.getByText('c.txt を読んで')).toHaveCount(2)
})

/**
 * 本文の見せ方（イシューグループ_2026-0813-2208 テスト計画フェーズ5）。
 *
 * 単体では各層の中しか見ない。**パーサ → WebSocket → 画面が端から端まで繋がったこと**は
 * ここでしか分からない。使うのは狙って作った合成フィクスチャで、**切れ目が記法の途中へ
 * 来るように長さを合わせてある**（実物では境目を作れない）。
 */
async function loadBodies(page: Parameters<typeof openDashboard>[0], fixture: string) {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, fixture)
  await showTranscript(page)
  await expect
    .poll(
      async () =>
        Number(await page.getByTestId('transcript-status').getAttribute('data-row-count')),
      { message: '履歴が届くこと', timeout: 30_000 },
    )
    .toBeGreaterThan(0)
}

async function loadMarkdownBodies(page: Parameters<typeof openDashboard>[0]) {
  await loadBodies(page, 'synthetic/markdown-bodies/session.jsonl')
}

/**
 * 改行の形を1枚へ集めたフィクスチャ。**畳まれない長さにしてある**ので、数がぶれない
 * （畳むと切れ目の位置で `br` の数が変わる）。
 */
async function loadSoftBreaks(page: Parameters<typeof openDashboard>[0]) {
  await loadBodies(page, 'synthetic/softbreaks/session.jsonl')
}

/**
 * しきい値の境目を4本並べたフィクスチャ（実効行数 74／78／81／201）。
 *
 * **`markdown-bodies` は使えない。** あちらの最長は実効69行で、行数で測るようになってからは
 * **畳まれる側に入らない**（イシューグループ_2026-0820-2129 フェーズ2）。
 */
async function loadFoldLines(page: Parameters<typeof openDashboard>[0]) {
  await loadBodies(page, 'synthetic/fold-lines/session.jsonl')
}

/** 畳む相手の行（しきい値を超えた本文）。 */
function foldableRow(page: Parameters<typeof openDashboard>[0]) {
  return page.locator('[data-testid="transcript-row"][data-foldable="true"]').first()
}

test('1つ下がった箇条書きの上下も、同じ段どうしと同じ行間で並ぶ（修正ラッシュ_2026-1206-0342 要望36）', async ({ page }) => {
  await loadBodies(page, 'synthetic/nested-lists/session.jsonl')
  const 行 = page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first()
  await expect(行.getByText('1つ下がった項目')).toBeVisible(届くまで)

  const 空き = await 行.evaluate((row) => {
    const 字の箱 = (text: string) => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.textContent?.trim() === text) {
          const range = document.createRange()
          range.selectNodeContents(node)
          return range.getBoundingClientRect()
        }
      }
      throw new Error(`${text} が見つからない`)
    }
    const 間 = (上: string, 下: string) => Math.round(字の箱(下).top - 字の箱(上).bottom)
    return {
      同じ段: 間('同じ段の1つ目', '同じ段の2つ目'),
      下がる: 間('同じ段の2つ目', '1つ下がった項目'),
      戻る: 間('1つ下がった項目', '同じ段の3つ目'),
      番号の下: 間('番号の項目', '下の1つ目'),
      番号の下どうし: 間('下の1つ目', '下の2つ目'),
    }
  })
  expect(空き.同じ段).toBeGreaterThan(0)
  expect(Math.abs(空き.下がる - 空き.同じ段), JSON.stringify(空き)).toBeLessThanOrEqual(1)
  expect(Math.abs(空き.戻る - 空き.同じ段), JSON.stringify(空き)).toBeLessThanOrEqual(1)
  expect(Math.abs(空き.番号の下 - 空き.番号の下どうし), JSON.stringify(空き)).toBeLessThanOrEqual(1)
})

test('長い本文は畳まれて出て、押すと全文になる', async ({ page }) => {
  await loadFoldLines(page)

  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  await expect(row).toHaveAttribute('data-body-open', 'false')

  const folded = (await row.innerText()).length
  await row.getByTestId('body-toggle').click()

  await expect(row).toHaveAttribute('data-body-open', 'true')
  expect((await row.innerText()).length).toBeGreaterThan(folded)
})

/*
 * 畳んだ本文の末尾に敷くフェード（設計§6 / テスト計画フェーズ5「マスク」）。
 *
 * **jsdom では確かめられない。** `mask-image` は描かれて初めて効き、帯の高さも行の高さも
 * 実際に組版しないと出ない。ここは実物のブラウザでしか通らない道である。
 *
 * 土台は `synthetic/fold-lines`。本文が
 * **74行（しきい値の下）／78行（猶予の中）／81行（畳む・残り6行）／201行（2段目・残り191行）**
 * になっており、**出ない・出ない・浅い・深い**が1枚で揃う。
 *
 * **フェーズ8 で1本足した。** 囲みコードの直後で切れる本文（設計§6-5）で、畳まれる側なので
 * フェードの数が1つ増える。**中身の無い思考は別の土台（`synthetic/empty-thinking`）にした**
 * ——ここへ足すと末尾に付き、**仮想化で窓の外へ出て DOM に現れない**。
 */
test('フェードは畳んだ行にだけ出る（猶予に入った行には出ない）', async ({ page }) => {
  await loadFoldLines(page)
  await expect(foldableRow(page)).toBeVisible(届くまで)

  // 畳んだ本文にだけ付く
  const faded = page.locator('[data-testid="row-body"][data-fade]')
  await expect(faded).toHaveCount(3)

  // **畳んでいない行には、猶予に入ったものを含めて出ない。**
  // ここが崩れると「フェードしている＝まだ続きがある」が嘘になる（設計§6-4）
  const 畳まない行 = page.locator(
    '[data-testid="transcript-row"][data-kind="assistant_text"][data-foldable="false"]',
  )
  await expect(畳まない行).toHaveCount(2)
  await expect(畳まない行.locator('[data-testid="row-body"][data-fade]')).toHaveCount(0)
})

test('残りの量で段が変わり、変わるのはかかり始める位置だけ', async ({ page }) => {
  await loadFoldLines(page)
  await expect(foldableRow(page)).toBeVisible(届くまで)

  const 帯の高さ = async (depth: string) =>
    page.locator(`[data-testid="row-body"][data-fade="${depth}"]`).evaluate((el) => {
      const probe = document.createElement('div')
      probe.style.height = 'var(--fade-band)'
      el.append(probe)
      const height = probe.getBoundingClientRect().height
      probe.remove()
      return height
    })

  const 浅い = await 帯の高さ('shallow')
  const 深い = await 帯の高さ('deep')
  expect(深い).toBeGreaterThan(浅い)

  // **濃さも色も変えていない**こと（設計§6-3）。段で変わるのは帯の高さだけである
  const 濃さと色 = async (depth: string) =>
    page
      .locator(`[data-testid="row-body"][data-fade="${depth}"]`)
      .evaluate((el) => {
        const style = getComputedStyle(el)
        return { color: style.color, opacity: style.opacity }
      })
  expect(await 濃さと色('shallow')).toEqual(await 濃さと色('deep'))
})

test('フェードは色を持たず、文字のマスクだけで薄れる', async ({ page }) => {
  // **色をやめた**（細かい修正_2026-0905 項目9）。もとは器の `::before` に半透明の膜を
  // 敷いてシアンで色づけていたが、**機械の吹き出しを鮮やかな茶にしたときに異物として
  // 浮いた**。利用者の指定は「色をやめ、『続きを読む』の帯そのものに任せる」。
  //
  // **この検査が守っているのは、いまも「地の色を決め打って、それに溶けようとして
  // いないこと」である。** 色を1つも塗らなくなった以上それは自明に満たされるので、
  // **膜が無いこと**と、**薄れさせる仕事がマスクに残っていること**の2つを見る。
  await loadFoldLines(page)
  await expect(foldableRow(page)).toBeVisible()

  const body = page.locator('[data-testid="row-body"][data-fade]').first()
  const 帯 = await body.evaluate((el) => {
    const shell = el.parentElement
    if (!shell) {
      throw new Error('帯の器が見つからない')
    }
    return {
      image: getComputedStyle(shell, '::before').backgroundImage,
      器にある: shell.classList.contains('body-fade'),
      本文の箱にない: !el.classList.contains('body-fade'),
    }
  })
  // 器と本文の役割分担は変えていない（マスクは本文、帯の高さは器が持つ）
  expect(帯.器にある).toBe(true)
  expect(帯.本文の箱にない).toBe(true)
  // **膜が無いこと。** ここが `none` でなくなったら、色が戻っている
  expect(帯.image).toBe('none')

  // 文字を消すのは内側の層である（マスクは擬似要素も消すので、同じ要素に置けない）。
  // **色をやめても、字が薄れること自体はこちらの仕事なので変わらない**——
  // 「畳まれているのか、ただの余白なのか」を見分けられるのはこれが在るからである。
  const 内側にマスク = await body.evaluate((el) => {
    const inner = el.querySelector('.body-fade-text')
    if (!inner) {
      return false
    }
    const style = getComputedStyle(inner)
    return style.maskImage !== 'none' || style.webkitMaskImage !== 'none'
  })
  expect(内側にマスク).toBe(true)
})

test('吹き出しは、突き出るしっぽを持たず、話し手の側の角だけ丸みが小さい', async ({ page }) => {
  // **`clip-path` を使っていないこと**を押せることで見る（設計§5-4-1）。
  // 当たり判定に効くのは `clip-path` であって `mask` ではないので、`clip-path` で
  // 形を切ると**角の周りだけ反応しない吹き出し**になる。
  //
  // **2026-12-02 に、突き出るしっぽをやめた**（利用者の指定「飛び出ている形状ではなく、
  // 他の3隅よりは丸くない（角ばっている）くらいの形で」）。いまは `::after` を描かず、
  // 話し手の側（右上）の半径だけを小さくする（`--bubble-square`）。
  await loadFoldLines(page)
  const bubble = page.getByTestId('user-bubble').first()
  await expect(bubble).toBeVisible()

  const 見た目 = await bubble.evaluate((el) => {
    const self = getComputedStyle(el)
    const tail = getComputedStyle(el, '::after')
    return {
      clip: self.clipPath,
      半径: parseFloat(self.borderTopLeftRadius),
      右上の半径: parseFloat(self.borderTopRightRadius),
      tailContent: tail.content,
    }
  })

  expect(見た目.clip).toBe('none')
  // しっぽの層は描かない
  expect(見た目.tailContent).toBe('none')
  // 右上だけ丸みを落とす。**`0` にはしない**（切り落とした四角い箱に見える）
  expect(見た目.右上の半径).toBeGreaterThan(0)
  expect(見た目.右上の半径).toBeLessThan(見た目.半径)
})

test('フェードは行の高さを変えない', async ({ page }) => {
  // 仮想化は行の高さを実測して覚えている。マスクが高さを動かすと、覚えた値が全部ずれる
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const 高さ = async () => (await row.boundingBox())?.height ?? 0
  const 敷いたまま = await 高さ()

  // **器から外す。** 帯は器に敷いてあるので、本文の箱から外しても何も起きない
  // （フェーズ11 以前の書き方のまま残すと、この検査は空振りになる）
  await row
    .locator('[data-testid="row-body"]')
    .evaluate((el) => el.parentElement?.classList.remove('body-fade'))
  expect(await 高さ()).toBe(敷いたまま)
})

test('開いた行でも、吹き出しの色は変わらず、左の縦線も出ない', async ({ page }) => {
  await loadFoldLines(page)
  await expect(page.locator('[data-testid="transcript-row"]').first()).toBeVisible(届くまで)
  const 器の見た目 = (行: Locator) =>
    行.locator('.row-shell').first().evaluate((el) => {
      const 様 = getComputedStyle(el)
      return { 影: 様.boxShadow, 重ねた地: 様.backgroundImage, 地: 様.backgroundColor }
    })
  const 行 = foldableRow(page)
  const 開く前 = await 器の見た目(行)
  await 行.getByTestId('body-toggle').click()
  await expect(行).toHaveAttribute('data-body-open', 'true')
  expect(await 器の見た目(行)).toEqual({ ...開く前, 影: 'none', 重ねた地: 'none' })
})

test('シンプルへ寄せた5件が、実物で成り立っている', async ({ page }) => {
  // フェーズ13（要望5件・設計§12）。**変えたものはどれも「無いこと」が正しい状態**
  // （枠が無い・線が無い）なので、**壊しても静かに通る**。落ちる形にしてある。
  //
  // **jsdom では測れない**——縁も角丸も色も、解決するのはカスケードの先である。
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const 実測 = await page.evaluate(() => {
    // **色の字面を正規表現で解かないこと。** `getComputedStyle` は `oklch()` を返すことが
    // あり、`rgb()` 前提で読むと**解けずに黒として扱われる**（実際にこれで比が 1.99 と
    // 出て、10.13 のはずが床を割ったように見えた）。**キャンバスに塗って読めば**、
    // ブラウザが解ける書式はすべて同じ手で扱える
    const 画 = document.createElement('canvas')
    画.width = 1
    画.height = 1
    const 筆 = 画.getContext('2d', { willReadFrequently: true })
    const 明度 = (c: string) => {
      if (!筆) return null
      筆.clearRect(0, 0, 1, 1)
      筆.fillStyle = c
      筆.fillRect(0, 0, 1, 1)
      const [r0, g0, b0] = 筆.getImageData(0, 0, 1, 1).data
      const [r, g, b] = [r0, g0, b0].map((n) => {
        const v = n / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const 比 = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    const q = (s: string) => document.querySelector(s) as HTMLElement | null

    const 行 = Array.from(
      document.querySelectorAll('[data-testid="transcript-row"]'),
    ) as HTMLElement[]
    const 器 = q('.body-shell')
    const 吹き出し = q('[data-testid="user-bubble"]')
    const 本文 = q('[data-testid="row-body"]')

    return {
      // 要望4：3種の行に境目の線が無い
      線の太さ: [...new Set(行.map((el) => getComputedStyle(el).borderBottomWidth))],
      // 要望2（案B）：器の縁と角丸が見えない。**箱そのものは残っている**
      器がある: !!器,
      器の縁: 器 ? getComputedStyle(器).borderTopWidth : null,
      器の地: 器 ? getComputedStyle(器).backgroundColor : null,
      // §8 の崩し②：左上の角丸ゼロは生きている
      器の左上: 器 ? getComputedStyle(器).borderTopLeftRadius : null,
      // 崩し①：しっぽ（吹き出しの右上）
      吹き出しの右上: 吹き出し ? getComputedStyle(吹き出し).borderTopRightRadius : null,
      // 要望3：吹き出しの地と、文字とのコントラスト
      吹き出しの地: 吹き出し ? getComputedStyle(吹き出し).backgroundColor : null,
      吹き出しの比:
        吹き出し && 本文
          ? 比(
              明度(getComputedStyle(吹き出し).backgroundColor) ?? 0,
              明度(getComputedStyle(本文).color) ?? 0,
            )
          : null,
      発言の明度: 本文 ? 明度(getComputedStyle(本文).color) : null,
    }
  })

  // 要望4：**境目の線が無い**（3種とも 0px の1種類だけ）
  expect(実測.線の太さ).toEqual(['0px'])
  // 要望2（案B）：**箱は残し、見た目だけ消す**。役目（帯の敷き場所・崩し②）が要る
  expect(実測.器がある).toBe(true)
  expect(実測.器の縁).toBe('0px')
  expect(実測.器の地).toMatch(/rgba\(0, 0, 0, 0\)|transparent/)
  // §8 の崩し2つが別々の部品に生きている。
  // **2026-12-02 に、吹き出しの右上は `0px` ではなく「他より小さい半径」になった**
  // （突き出るしっぽをやめ、話し手の側の角だけ丸みを落とす）
  expect(実測.器の左上).toBe('0px')
  expect(parseFloat(実測.吹き出しの右上)).toBeGreaterThan(0)
  expect(parseFloat(実測.吹き出しの右上)).toBeLessThan(16)
  // 要望3：利用者の指定した青と、床を割らないコントラスト
  expect(実測.吹き出しの地).toBe('rgb(19, 54, 105)')
  expect(実測.吹き出しの比).toBeGreaterThanOrEqual(4.5)
  // 要望1（活動を暗く）は、**活動の行があるフィクスチャで別に測る**（下のテスト）
  expect(実測.発言の明度).not.toBeNull()
})

test('活動の行は、発言の行より暗い', async ({ page }) => {
  // 要望1・§5-3 の主従。**同じ明るさへ戻すと落ちる。**
  // このフィクスチャにしか活動の行が無いので、上のテストから分けてある
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)
  // **活動はまとめ行の中に束ねてある**（設計§2）ので、開かないと出てこない
  await openActivities(page)
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="tool_call"]').first(),
  ).toBeVisible(届くまで)

  const 明るさ = await page.evaluate(() => {
    const 画 = document.createElement('canvas')
    画.width = 1
    画.height = 1
    const 筆 = 画.getContext('2d', { willReadFrequently: true })
    const 明度 = (c: string) => {
      if (!筆) return null
      筆.clearRect(0, 0, 1, 1)
      筆.fillStyle = c
      筆.fillRect(0, 0, 1, 1)
      const [r0, g0, b0] = 筆.getImageData(0, 0, 1, 1).data
      const [r, g, b] = [r0, g0, b0].map((n) => {
        const v = n / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const 活動 = document.querySelector(
      '[data-kind="tool_call"] span',
    ) as HTMLElement | null
    const 発言 = document.querySelector('[data-testid="row-body"]') as HTMLElement | null
    // **不透明度も見る。** 「発言より暗い」だけだと、種別の色（violet）はもともと白より
    // 暗いので、**暗くする指定を外しても通ってしまう**（実際にこれで壊し方が落ちなかった）。
    //
    // **ここも字面を正規表現で解かないこと。** Tailwind の `/60` は
    // `oklab(… / 0.6)` に解決されるので、`rgba()` 前提で読むと**不透明として扱われる**
    // （これで一度、直したはずの見張りがまた素通しした）。**キャンバスの α を読む。**
    const 不透明度 = (c: string) => {
      if (!筆) return 1
      筆.clearRect(0, 0, 1, 1)
      筆.fillStyle = c
      筆.fillRect(0, 0, 1, 1)
      return 筆.getImageData(0, 0, 1, 1).data[3] / 255
    }
    return {
      活動: 活動 ? 明度(getComputedStyle(活動).color) : null,
      発言: 発言 ? 明度(getComputedStyle(発言).color) : null,
      活動の不透明度: 活動 ? 不透明度(getComputedStyle(活動).color) : null,
    }
  })

  expect(明るさ.活動).not.toBeNull()
  expect(明るさ.発言).not.toBeNull()
  // **はっきり暗いこと。** 「少し違う」では主従にならない
  expect(明るさ.活動 ?? 1).toBeLessThan((明るさ.発言 ?? 1) * 0.75)
  // **暗くしてあること。** 種別の色はもともと白より暗いので、上だけでは
  // 「暗くする指定を外した」が捕まらない（要望1・設計§12-1）
  expect(明るさ.活動の不透明度 ?? 1).toBeLessThan(1)
})

test('狭い窓とハイコントラストでも壊れない', async ({ page }) => {
  // §4.5 が「狭い幅を一度も確かめていない」と書いている。**スマホからも触る道具である。**
  await page.setViewportSize({ width: 390, height: 780 })
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  // 横にはみ出していないこと
  const はみ出し = await page.getByTestId('transcript-tree').evaluate((el) => ({
    中身: el.scrollWidth,
    窓: el.clientWidth,
  }))
  expect(はみ出し.中身).toBeLessThanOrEqual(はみ出し.窓 + 1)

  // **`forced-colors` で消えないこと。** 色を奪われても、行と操作は残る
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(row).toBeVisible()
  await expect(row.getByTestId('body-toggle')).toBeVisible()
  // 見出しは**画面の帯**が持つ（「履歴」の帯を外したため。細かい修正 設計§5-2）
  await expect(page.getByTestId('project-name')).toBeVisible()
})

test('文字のど真ん中を押しても開き、押下中に横へ動かない', async ({ page }) => {
  // 要望12（設計§12-7）。**`locator.click()` で確かめないこと**——あれは要素の位置を
  // 追いかけるので、**逃げても通ってしまう**。`page.mouse` で押して離す。
  //
  // **`transform` は取り合う。** 行のボタン共通の Pressed が `.body-toggle:active` に
  // 勝って中央寄せを消し、押した瞬間に幅の半分（35px）右へ飛んでいた。
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  const toggle = row.getByTestId('body-toggle')
  await toggle.scrollIntoViewIfNeeded()
  await expect(toggle).toHaveText('続きを読む')

  const 前 = (await toggle.boundingBox())!
  await page.mouse.move(前.x + 前.width / 2, 前.y + 前.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(150)
  const 押下 = (await toggle.boundingBox())!
  const 変換 = await toggle.evaluate((el) => {
    const s = getComputedStyle(el)
    return { transform: s.transform, translate: s.translate }
  })
  await page.mouse.up()

  // **横へ動かない。** 1px は丸めのぶん
  expect(Math.abs(押下.x - 前.x)).toBeLessThanOrEqual(1)
  // **文字の上を押して開く**（要望12 の本体）
  await expect(toggle).toHaveText('畳む')
  // **取り合っていないこと。** 縮みは `transform`、中央寄せは `translate` が持つ
  expect(変換.transform).not.toBe('none')
  expect(変換.translate).not.toBe('none')
})

test('「畳む」も左右中央にあり、上の余白が倍', async ({ page }) => {
  // 要望11。**開閉で位置が変わらない**こと。**浮かせない**（帯が無いので重ねる相手が無い）
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  const toggle = row.getByTestId('body-toggle')
  await toggle.scrollIntoViewIfNeeded()

  const 畳んだとき = await toggle.evaluate((el) => ({
    上の余白: getComputedStyle(el).marginTop,
  }))
  await toggle.click()
  await expect(toggle).toHaveText('畳む')

  const 開いたとき = await toggle.evaluate((el) => {
    const s = getComputedStyle(el)
    const 箱 = el.getBoundingClientRect()
    const 親 = (el.parentElement as HTMLElement).getBoundingClientRect()
    return {
      position: s.position,
      上の余白: s.marginTop,
      左の余白: 箱.left - 親.left,
      右の余白: 親.right - 箱.right,
    }
  })

  // **浮かせない**（流れの中に居る）
  expect(開いたとき.position).not.toBe('absolute')
  // **左右中央**（丸めのぶん 1px は許す）
  expect(Math.abs(開いたとき.左の余白 - 開いたとき.右の余白)).toBeLessThanOrEqual(1)
  // **上の余白が倍。** 畳んでいるときは浮いていて余白を持たないので、絶対値で見る
  expect(parseFloat(開いたとき.上の余白)).toBeGreaterThanOrEqual(8)
  void 畳んだとき
})

test('長いパスと URL は折り返され、会話の箱に横スクロールバーが出ない', async ({ page }) => {
  // 折り返さない文字が1つあるだけで、会話の箱全体に横スクロールバーが出る。
  // コードブロックだけは、自分の横スクロールを持つ（利用者の指定）ので残る
  await page.setViewportSize({ width: 390, height: 900 })
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/long-unbreakable-text/session.jsonl')
  await showTranscript(page)
  const bubble = page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first()
  await expect(bubble).toBeVisible(届くまで)

  const 測り = await page.getByTestId('transcript-tree').evaluate((panel) => {
    const code = panel.querySelector('.prose-dashboard pre code') as HTMLElement | null
    return {
      はみ出し: panel.scrollWidth - panel.clientWidth,
      コードブロックの横スクロール: code === null ? null : code.scrollWidth - code.clientWidth,
    }
  })
  expect(測り.はみ出し, '会話の箱に横スクロールが出ていない').toBeLessThanOrEqual(1)
  expect(測り.コードブロックの横スクロール, 'コードブロックは自分の横スクロールを持つ').toBeGreaterThan(1)
})

test('吹き出しの中は、青基調で揃っている', async ({ page }) => {
  // 要望13。囲みコードや表が**無彩色の灰のまま**だと、青の上でそこだけ色が変わって
  // 見え、読みにくい。**色相で見る**——「灰でないこと」を数字で言うには彩度が要る
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  // **`basic-tools` は使えない。** あのフィクスチャは `claude -p` で採ったので
  // 1通目が `promptSource: "sdk"` になり、**機械の吹き出し（琥珀）**として出る
  // （`人が打っていないものを、人の発言として出さない` 設計§1-1 の #6）。
  // ここで測りたいのは**人の青い吹き出し**なので、人の発言を持つほうを使う
  await writeTranscript(page, 'synthetic/message-origin/session.jsonl')
  await showTranscript(page)
  const bubble = page.locator('[data-testid="user-bubble"]:not(.speech-bubble-machine)').first()
  await expect(bubble).toBeVisible(届くまで)
  await openFolds(page)

  const 色 = await bubble.evaluate((el) => {
    const 画 = document.createElement('canvas')
    画.width = 1
    画.height = 1
    const 筆 = 画.getContext('2d', { willReadFrequently: true })!
    const rgb = (c: string) => {
      筆.clearRect(0, 0, 1, 1)
      筆.fillStyle = c
      筆.fillRect(0, 0, 1, 1)
      const d = 筆.getImageData(0, 0, 1, 1).data
      return [d[0], d[1], d[2]]
    }
    // 青みの強さ＝青が赤より十分に大きいこと
    const 青み = (c: string) => {
      const [r, , b] = rgb(c)
      return b - r
    }
    const 地 = getComputedStyle(el).backgroundColor
    // 吹き出しの中へ囲みコードを1つ差し込んで測る（フィクスチャに無いことがある）
    const 中 = el.querySelector('.prose-dashboard') as HTMLElement
    const 印 = document.createElement('code')
    印.textContent = 'x'
    中.append(印)
    const コード = getComputedStyle(印).backgroundColor
    印.remove()
    return { 吹き出しの青み: 青み(地), コードの青み: 青み(コード) }
  })

  // 吹き出しは青い
  expect(色.吹き出しの青み).toBeGreaterThan(40)
  // **囲みコードも青い。** 無彩色（青み ≒ 0）へ戻すと落ちる
  expect(色.コードの青み).toBeGreaterThan(15)

  // **線を両側から挟む。** 人が青いだけでは「機械も青いまま」を捕まえられない
  // ——琥珀に塗り替えてよいのは機械の側だけ、という線がここで守られる
  // （`人が打っていないものを、人の発言として出さない` 設計§6-2）
  const 機械の青み = await page
    .locator('[data-testid="user-bubble"].speech-bubble-machine')
    .first()
    .evaluate((el) => {
      const 画 = document.createElement('canvas')
      画.width = 1
      画.height = 1
      const 筆 = 画.getContext('2d', { willReadFrequently: true })!
      筆.fillStyle = getComputedStyle(el).backgroundColor
      筆.fillRect(0, 0, 1, 1)
      const d = 筆.getImageData(0, 0, 1, 1).data
      return d[2] - d[0]
    })
  // 琥珀は**赤が青より強い**ので、青みは負になる
  expect(機械の青み).toBeLessThan(0)
})

test('帯の下9割は、どこを押しても開く', async ({ page }) => {
  // **要望10 の本体**（設計§6-7-5）。「続きを読む」をピンポイントで突かなくても開く。
  // **左寄り・中央・右寄りの3点**で見る——1点だけだと、たまたま文字の上を突いていても通る
  await loadFoldLines(page)

  for (const frac of [0.2, 0.5, 0.8]) {
    const row = foldableRow(page)
    await expect(row).toBeVisible(届くまで)
    await expect(row.getByTestId('body-toggle')).toHaveText('続きを読む')
    await row.getByTestId('body-toggle').scrollIntoViewIfNeeded()

    const 点 = await row.locator('[data-testid="body-hitbox"]').evaluate((el, f) => {
      const box = el.getBoundingClientRect()
      return { x: box.left + box.width * f, y: box.top + box.height / 2 }
    }, frac)
    await page.mouse.click(点.x, 点.y)
    await expect(row.getByTestId('body-toggle')).toHaveText('畳む')

    // 次の点のために畳み直す
    await row.getByTestId('body-toggle').click()
    await expect(row.getByTestId('body-toggle')).toHaveText('続きを読む')
  }
})

test('帯の上1割を押しても開かない', async ({ page }) => {
  // **上端はほぼ透明で本文と見分けが付かない。** ここまで押せるようにすると、
  // 本文を読むためのクリックが開く操作になる（要望10・利用者の指定）
  // **深い段で測る。** いちばん浅い段は帯が1行（19.5px）しかなく、**大きくした文字の
  // ほうが背が高い**ので、除いてある1割まで文字が覆う——そこを押せば当然開く。
  // 除外が意味を持つのは、帯が文字より高い段である
  await loadFoldLines(page)
  const row = page.locator('[data-testid="transcript-row"]', {
    has: page.locator('[data-fade="deep"]'),
  }).first()
  await expect(row).toBeVisible(届くまで)
  await row.getByTestId('body-toggle').scrollIntoViewIfNeeded()

  // **点は帯基準で採ること。** 押す面を基準にすると、**面が伸びたときに点も一緒に動く**
  // ので、除外を壊しても常に面の外を測ることになる（実際にこれで壊し方②が落ちなかった）
  const 点 = await row.locator('[data-testid="body-hitbox"]').evaluate((el) => {
    const 器 = el.parentElement as HTMLElement
    const 器の箱 = 器.getBoundingClientRect()
    // **帯の高さは値の持ち主（`--fade-band`）から読む。** 以前は `::before` の高さを
    // 読んで `|| 20` で受けていたが、**擬似要素を消したら `NaN` から 20 へ落ちて、
    // 通ったまま実際の高さを1つも見ない状態になった**（項目9）。読めなければ落ちるべき。
    //
    // **`getPropertyValue` は使わない。** 変数の計算値は `calc(…)` の字面のまま返る
    // ことがあり、`parseFloat` が `NaN` になる。**長さとして解決させてから測る。**
    const 帯の高さ = (() => {
      const probe = document.createElement('div')
      probe.style.height = 'var(--fade-band)'
      probe.style.position = 'absolute'
      probe.style.visibility = 'hidden'
      器.append(probe)
      const 値 = probe.getBoundingClientRect().height
      probe.remove()
      return 値
    })()
    if (!Number.isFinite(帯の高さ) || 帯の高さ <= 0) {
      throw new Error(`帯の高さが読めない: ${帯の高さ}`)
    }
    const 帯の上端 = 器の箱.bottom - 帯の高さ
    const 文字の箱 = (
      器.querySelector('[data-testid="body-toggle"]') as HTMLElement
    ).getBoundingClientRect()
    // 帯の上から5%の高さ（＝除いてある1割の中）で、文字にかからない横位置
    return { x: 文字の箱.left - 20, y: 帯の上端 + 帯の高さ * 0.05 }
  })
  await page.mouse.click(点.x, 点.y)

  await expect(row.getByTestId('body-toggle')).toHaveText('続きを読む')
})

test('帯の外の本文は、いままでどおり選べる', async ({ page }) => {
  // 押す面を重ねた代わりに、**その範囲だけ**文字が選べなくなる。**それ以外は失わない**
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const 選べた = await row.locator('[data-testid="row-body"]').evaluate((el) => {
    const 段落 = el.querySelector('p, li')
    if (!段落) {
      return false
    }
    const range = document.createRange()
    range.selectNodeContents(段落)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    const 取れた = (sel?.toString() ?? '').length
    sel?.removeAllRanges()
    return 取れた > 0
  })
  expect(選べた).toBe(true)
})

test('「続きを読む」はただの文字で、中央のやや下に居る', async ({ page }) => {
  // 要望10。**地・枠・影を持たない**（クラスの有無ではなく計算値で見る）。
  // **いままでより大きい**（`text-xs` = 12px より上）
  // **いちばん浅い段で測る。** 帯が1行（19.5px）しかない段が最も厳しく、ここで収まれば
  // 他の段でも収まる。**文字の行送りを詰めていないと、ここで帯からはみ出す**——
  // 既定の行送りだと箱が 20px になり、狭い窓でフェード中の最終行と重なった
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  await row.getByTestId('body-toggle').scrollIntoViewIfNeeded()

  const 見た目 = await row.getByTestId('body-toggle').evaluate((el) => {
    const s = getComputedStyle(el)
    const 文字 = el.getBoundingClientRect()
    const 器 = (el.parentElement as HTMLElement).getBoundingClientRect()
    // **帯の高さは値の持ち主（`--fade-band`）から読む。** `::before` の高さを `|| 20` で
    // 受ける形は、擬似要素を消したときに**通ったまま何も測らなくなる**（項目9）。
    // **長さとして解決させてから測る**——変数の計算値は `calc(…)` の字面で返りうる
    const 帯 = (() => {
      const probe = document.createElement('div')
      probe.style.height = 'var(--fade-band)'
      probe.style.position = 'absolute'
      probe.style.visibility = 'hidden'
      ;(el.parentElement as HTMLElement).append(probe)
      const 値 = probe.getBoundingClientRect().height
      probe.remove()
      return 値
    })()
    if (!Number.isFinite(帯) || 帯 <= 0) {
      throw new Error('帯の高さが読めない')
    }
    return {
      地: s.backgroundColor,
      枠: s.borderTopWidth,
      影: s.boxShadow,
      字の大きさ: parseFloat(s.fontSize),
      左の余白: 文字.left - 器.left,
      右の余白: 器.right - 文字.right,
      // 帯の上端から文字の中心までの距離が、帯の高さの半分より下か
      帯の上端から: 文字.top + 文字.height / 2 - (器.bottom - 帯),
      帯の高さ: 帯,
      文字の高さ: 文字.height,
    }
  })

  // **ただの文字**
  expect(見た目.地).toMatch(/rgba\(0, 0, 0, 0\)|transparent/)
  expect(見た目.枠).toBe('0px')
  expect(見た目.影).toBe('none')
  // **いままでより大きい**（12px は `text-xs`）
  expect(見た目.字の大きさ).toBeGreaterThan(12)
  // **左右中央**（余白が等しい。丸めのぶん 1px は許す）
  expect(Math.abs(見た目.左の余白 - 見た目.右の余白)).toBeLessThanOrEqual(1)
  // **帯の中央より下**
  expect(見た目.帯の上端から).toBeGreaterThan(見た目.帯の高さ / 2)
  // **帯からはみ出さない。** いちばん浅い段（19.5px）でも収まること——
  // 行送りを詰めていないと 20px になって、ここで落ちる
  expect(見た目.文字の高さ).toBeLessThan(見た目.帯の高さ)
})

test('画面の主題を示す見出しがある', async ({ page }) => {
  // `DESIGN.md` §8 の床。**構造化ビューは UI 自身の見出しを1つも持っていなかった**
  // ——いちばん大きい文字が 14px/500 で、階層が実質2段しかなかった。
  //
  // **【2026-09-04】受け皿が「履歴」の帯から画面の帯へ移った**（細かい修正 設計§5-2）。
  // 帯は件数以外に何も出しておらず、場所を取る割に何も言っていない面だったので外し、
  // **床は既にある面で満たす**ことにした——見出しは PJT 名、物質感は電源ボタンと
  // 履歴の器の縁。**新しい帯を建てないこと**（建てると、消したかったものが戻る）。
  //
  // §8 の不合格例は「**既定のUIフォントを太字にしただけ**」なので、**大きさとウェイトの
  // 両方**を見る（§13.2 の Section Title＝15〜18px / Semibold）。
  await loadFoldLines(page)
  const 見出し = page.getByTestId('project-name')
  await expect(見出し).toBeVisible(届くまで)

  const 見た目 = await 見出し.evaluate((el) => {
    const t = getComputedStyle(el)
    const 本文 = document.querySelector('[data-testid="row-body"]') as HTMLElement
    const 電源 = document.querySelector('[data-testid="power-card"]') as HTMLElement
    const 器 = document.querySelector('.transcript-panel') as HTMLElement
    return {
      大きさ: parseFloat(t.fontSize),
      太さ: Number(t.fontWeight),
      本文の大きさ: parseFloat(getComputedStyle(本文).fontSize),
      // **物質を持つ面が2つ**（§8 の床・§12.3）。電源は「主要操作ボタン＝プレート」で
      // **ステッカー以外**にあたり、履歴の器の縁は「パネルの縁＝弱」
      電源の影: 電源 === null ? 'none' : getComputedStyle(電源).boxShadow,
      器の影: 器 === null ? 'none' : getComputedStyle(器).boxShadow,
    }
  })

  // §13.2 の Section Title
  expect(見た目.大きさ).toBeGreaterThanOrEqual(15)
  expect(見た目.大きさ).toBeLessThanOrEqual(18)
  expect(見た目.太さ).toBeGreaterThanOrEqual(600)
  // **本文より上**であること
  expect(見た目.大きさ).toBeGreaterThan(見た目.本文の大きさ)
  // **物質を持つ面が、平らな塗りではないこと**（電源＝プレート）
  expect(見た目.電源の影).not.toBe('none')
  /*
    **履歴の器の影は、2026-12-02 に利用者の指定で外した**（「個の枠線要らない。消す分、
    内容の表示を少し広くして」「隣り合ってるターミナルどうし（構造化ビューどうし）の
    区切り線は残しといてね」）。前はここを「パネルの縁＝弱」（§12.3）の受け皿にしていたが、
    区画の区切り線と二重になり、読む面の左右も細っていた。**床は電源が引き受ける。**

    **空振りにしないため、影が「無い」ことも見る。** 消したはずの縁が戻ったら、
    この行で落ちる。
  */
  expect(見た目.器の影, '履歴の器に縁が戻っている').toBe('none')
})

test('帯は器の端まで届く', async ({ page }) => {
  // **要望①の本体**（設計§6-7-2）。帯を本文の箱に敷いていた頃は、吹き出しの内側余白
  // のぶんだけ左右と下が届かず、**器の中に貼った紙**に見えていた。
  //
  // **クラスが付いているかでは見ない。** この群は2度それで素通しした——実際に塗られた
  // 矩形の幅と、器の幅を突き合わせる。
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const 帯と器 = await row.locator('[data-testid="row-body"]').evaluate((el) => {
    const shell = el.parentElement
    if (!shell) {
      throw new Error('帯の器が見つからない')
    }
    const 器 = shell.getBoundingClientRect()
    const 本文 = el.getBoundingClientRect()
    return { 器の幅: 器.width, 本文の幅: 本文.width, 器の下: 器.bottom, 本文の下: 本文.bottom }
  })

  // 器は本文より広い（内側余白があるので、本文の箱に敷くと届かない）
  expect(帯と器.器の幅).toBeGreaterThan(帯と器.本文の幅)
  // 帯は器に敷いてあるので、器の幅と下端がそのまま帯の幅と下端になる
  expect(帯と器.器の下).toBeGreaterThanOrEqual(帯と器.本文の下)
})

test('「続きを読む」が帯の前面に居る', async ({ page }) => {
  // **要望②**（設計§6-7-3）。「マスクの中に書いてある感じ」にする。
  // **帯の `pointer-events: none` は動かさず、重ね順だけ上げる**ので、ボタンの上の点は
  // ボタン自身を返す——外すとここだけが落ちる。
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const toggle = row.getByTestId('body-toggle')
  await toggle.scrollIntoViewIfNeeded()
  await expect(toggle).toHaveClass(/body-toggle-float/)

  const ボタンの上に居るもの = await toggle.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const found = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return found === el || el.contains(found)
  })
  expect(ボタンの上に居るもの).toBe(true)
})

test('帯は押す面になり、「続きを読む」はその上から押せる', async ({ page }) => {
  // **要望10 で前提が裏返った。** フェーズ11 までは「帯がクリックを吸わないこと」を見て
  // いたが、いまは**帯を押したら開くのが正しい**。見るのは重なりの順序である——
  // 帯の面は本文より上、「続きを読む」は面より上。
  //
  // 帯そのもの（`::before`）は擬似要素のままなので当たり判定を持たない。押しているのは
  // **その上に重ねた実要素**（`body-hitbox`）である（設計§6-7-5）。
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  await row.getByTestId('body-toggle').scrollIntoViewIfNeeded()

  // 帯の中の一点が、押す面を返すこと（本文ではなく）
  const 帯の上に居るもの = await row.locator('[data-testid="body-hitbox"]').evaluate((el) => {
    const box = el.getBoundingClientRect()
    const found = document.elementFromPoint(box.left + box.width * 0.2, box.top + box.height / 2)
    return found === el
  })
  expect(帯の上に居るもの).toBe(true)

  // それでも「続きを読む」は押せる（面が文字を覆っていない）
  const toggle = row.getByTestId('body-toggle')
  await expect(toggle).toHaveText('続きを読む')
  await toggle.click()
  await expect(toggle).toHaveText('畳む')

  // 開けば面は消える
  await expect(row.locator('[data-testid="body-hitbox"]')).toHaveCount(0)
})
test('畳んだ末尾に、薄れる相手が残っている', async ({ page }) => {
  await loadFoldLines(page)
  await expect(foldableRow(page)).toBeVisible(届くまで)

  // 囲みコードの直後で切れる本文（フェーズ8 で足した土台）
  const 本文 = page
    .locator('[data-testid="row-body"][data-fade]')
    .filter({ hasText: '囲みコードの直後で切れる' })
  await expect(本文).toHaveCount(1)

  // **末尾が空のコードブロックになっていない。** `closeFence` が足した閉じフェンスだけが
  // 残ると、帯はその上に乗って**ただの矩形**になる
  const 末尾 = await 本文.evaluate((el) => {
    const last = el.lastElementChild
    return { tag: last?.tagName ?? '', text: (last?.textContent ?? '').trim() }
  })
  expect(末尾.tag).not.toBe('PRE')
  expect(末尾.text).not.toBe('')
})

/**
 * 中身の無い思考は行にならず、前後の活動がひと続きになること（設計§8-2・§8-3）。
 *
 * **落とす場所が「束ねるより前」であることを、実物で見る。** 描くときに隠すだけだと
 * 行は消えるが、**まとめ行が2つに割れる**。
 */
test('中身の無い思考は出ず、前後の活動がひと続きになる', async ({ page }) => {
  // **専用の土台を使う。** `fold-lines` へ足すと末尾に付き、**仮想化で窓の外へ出て
  // DOM に現れない**——数えるものが最初から0になり、テストが何も見なくなる
  await loadBodies(page, 'synthetic/empty-thinking/session.jsonl')
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]'),
  ).toHaveCount(1)

  await expect(page.locator('[data-testid="transcript-row"][data-kind="thinking"]')).toHaveCount(0)

  // 思考を挟んだ2件が、1つのまとめ行に入っている
  await openFolds(page)
  const まとめ行 = page.locator('[data-testid="transcript-row"][data-kind="activity"]')
  await expect(まとめ行).toHaveCount(1)
  await expect(まとめ行).toHaveAttribute('data-member-count', '2')
})

test('畳む仕掛けの高さが、猶予の行数を下回っている', async ({ page }) => {
  // **設計§4-4 の原則そのもの**——「畳んで縮む量が仕掛けの高さを上回らないなら畳まない」。
  // 猶予（`BODY_FOLD_GRACE_LINES`）は仕掛けの高さから決めた数なので、**実物を測って
  // 上回っていることを確かめないと、根拠が見込みのままになる。**
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const 実測 = await row.evaluate((el) => {
    const body = el.querySelector('[data-testid="row-body"]') as HTMLElement
    const toggle = el.querySelector('[data-testid="body-toggle"]') as HTMLElement
    const probe = document.createElement('div')
    probe.style.height = 'var(--fade-band)'
    body.append(probe)
    const band = probe.getBoundingClientRect().height
    probe.style.height = '1lh'
    const line = probe.getBoundingClientRect().height
    probe.remove()
    const scale = line / Number.parseFloat(getComputedStyle(body).lineHeight)
    const toggleStyle = getComputedStyle(toggle)
    const button =
      toggle.getBoundingClientRect().height + Number.parseFloat(toggleStyle.marginTop) * scale
    return { band, line, button }
  })

  // 実測値をログへ残す。**次に触る人が測り直さずに済むのはこの1行**
  console.log(
    `畳む仕掛けの実測：1行=${実測.line}px 帯=${実測.band}px ボタン=${実測.button}px ` +
      `→ ${((実測.band + 実測.button) / 実測.line).toFixed(2)}行`,
  )

  const 仕掛けの行数 = (実測.band + 実測.button) / 実測.line
  expect(仕掛けの行数).toBeLessThan(BODY_FOLD_GRACE_LINES)
  // 帯そのものは、設計が言う「約2行」の一番浅い段なので1行ぶん
  expect(実測.band / 実測.line).toBeCloseTo(1, 1)
})

/**
 * `markdown-bodies` の1本目。**表・箇条書き・囲みコードを1つの本文に全部持つ。**
 *
 * **「畳む相手の行」で引いてはいけない。** 行数で測るようになってから、この本文は
 * 実効69行で**畳まれる側に入らない**（イシューグループ_2026-0820-2129 フェーズ2）。
 * 確かめたいのは整形であって折りたたみではないので、本文そのもので引く。
 */
function markdownRow(page: Parameters<typeof openDashboard>[0]) {
  return page
    .locator('[data-testid="transcript-row"][data-kind="assistant_text"]')
    .filter({ hasText: 'フォルダの決まり' })
    .first()
}

test('行のどこを押しても開く（記号だけが押せるのではない）', async ({ page }) => {
  // 記号は小さい。**スマホでは記号だけが的だと押せない**（テスト計画フェーズ5）
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)

  await openFolds(page)
  const まとめ行 = page.locator('[data-testid="transcript-row"][data-kind="activity"]').first()
  await expect(まとめ行).toBeVisible(届くまで)
  await expect(まとめ行).toHaveAttribute('data-expanded', 'false')

  // **左端でも記号でもない、行の中ほどを押す**
  const box = await まとめ行.boundingBox()
  if (!box) {
    throw new Error('まとめ行の位置が取れない')
  }
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(まとめ行).toHaveAttribute('data-expanded', 'true')
})

async function 畳みを開いて見出しの動きを測る(page: Page, 高さ: number) {
  await page.setViewportSize({ width: 1280, height: 高さ })
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)
  const 畳み = page.locator('[data-kind="fold"]').first()
  await expect(畳み).toBeVisible(届くまで)
  const 上端 = () => 畳み.evaluate((el) => el.getBoundingClientRect().top)
  const 前 = await 上端()
  await 畳み.locator('button').first().click()
  await expect(畳み).toHaveAttribute('data-expanded', 'true')
  await page.waitForTimeout(600)
  return Math.abs((await 上端()) - 前)
}

test('履歴が画面に収まっているときに畳みを開いても、押した見出しは同じ場所に残る', async ({ page }) => {
  expect(await 畳みを開いて見出しの動きを測る(page, 720)).toBeLessThanOrEqual(4)
})

test('履歴が画面より長いときに、いちばん下で畳みを開いても、押した見出しは同じ場所に残る', async ({ page }) => {
  expect(await 畳みを開いて見出しの動きを測る(page, 420)).toBeLessThanOrEqual(4)
})

test('本文を選んでも、行が開いてしまわない', async ({ page }) => {
  // **押して開く**と**選んでコピーする**は両立しないといけない。本文をドラッグした
  // だけで開くと、読んだところを引用できなくなる（テスト計画フェーズ5）
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  const body = row.locator('[data-testid="row-body"]')
  // **畳んでも本文は窓より高い。** 素朴に上端を取ると画面の外を指すので、
  // 窓と重なっているところから点を拾う（実際に外を指して選べなかった）
  await row.getByTestId('body-toggle').scrollIntoViewIfNeeded()
  const point = await body.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const top = Math.max(rect.top, 8)
    const bottom = Math.min(rect.bottom, window.innerHeight - 8)
    return { x: rect.left + 8, y: (top + bottom) / 2 }
  })
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.move(point.x + 200, point.y, { steps: 8 })
  await page.mouse.up()

  expect(await page.evaluate(() => window.getSelection()?.toString().length ?? 0)).toBeGreaterThan(0)
  await expect(row).toHaveAttribute('data-body-open', 'false')
})

test('長い出力は、箱の中でスクロールする（外へ伸びない）', async ({ page }) => {
  // 伸ばすと1件のツールコールで画面が埋まる。**箱に閉じ込めて中でスクロールさせる**
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)

  await openActivities(page)
  const tool = page.locator('[data-testid="transcript-row"][data-kind="tool_call"]').first()
  await expect(tool).toBeVisible(届くまで)
  await tool.getByRole('button').first().click()

  const 箱 = await tool.locator('pre').first().evaluate((el) => ({
    client: el.clientHeight,
    scroll: el.scrollHeight,
    overflow: getComputedStyle(el).overflowY,
  }))
  expect(箱.overflow).toBe('auto')
  // 中身が箱より高いなら、外へ伸びずに中でスクロールしている
  expect(箱.client).toBeLessThanOrEqual(256)
})

test('表と箇条書きが要素として出る', async ({ page }) => {
  // 記号のまま並んでいたら、この画面の存在理由（読みやすさ）が立たない
  await loadMarkdownBodies(page)

  const body = markdownRow(page).getByTestId('row-body')
  await expect(body.locator('table')).toHaveCount(1)
  await expect(body.locator('li')).toHaveCount(3)
  await expect(body.locator('pre code')).toHaveCount(1)
  // **アシスタントの発言には見出しの行そのものが無い**（イシューグループ_2026-0820-2129
  // 設計§5-3）。要約を横に出す形が消えたので、「二重に出ていない」は
  // **見出しが無く、本文が1度だけ出る**という形で見る
  // コピーのボタン（発言の `copy-message` とコードブロックの `copy-code`）は数えない。見ているのは
  // 見出しの行が無いこと
  await expect(
    markdownRow(page).locator('button:not([data-testid="copy-message"]):not([data-testid="copy-code"])'),
  ).toHaveCount(0)
  await expect(markdownRow(page).getByTestId('row-body')).toHaveCount(1)
})

test('表・コード・引用の直後の箇条書きは、段落と同じかそれより広く開き、表は線なしの1行おきの面で分ける', async ({ page }) => {
  await loadMarkdownBodies(page)
  const report = await markdownRow(page)
    .getByTestId('row-body')
    .evaluate((body) => {
      const root = body.closest('.prose-dashboard') ?? body.querySelector('.prose-dashboard')!
      const made = document.createElement('div')
      made.className = root.className
      const list = '<ul><li>下の箇条書き</li></ul>'
      const table =
        '<table><thead><tr><th>場所</th><th>値</th></tr></thead><tbody>' +
        '<tr><td>1行目</td><td>1</td></tr><tr><td>2行目</td><td><code>a</code></td></tr><tr><td>3行目</td><td>3</td></tr></tbody></table>'
      made.innerHTML = `<p>前</p><p>後</p>${table}${list}<pre><code>x</code></pre>${list}<blockquote>引用</blockquote>${list}<h3>題</h3>${table}`
      root.parentElement!.appendChild(made)
      const box = (el: Element) => el.getBoundingClientRect()
      const gap = (el: Element) => box(el).top - box(el.previousElementSibling!).bottom
      const paint = (el: Element) => getComputedStyle(el).backgroundColor
      const rows = [...made.querySelector('table')!.querySelectorAll('tr')]
      const found = {
        paragraphs: gap(made.children[1]),
        lists: [...made.querySelectorAll('ul')].map(gap),
        underHead: gap(made.lastElementChild!),
        lines: [...made.querySelectorAll('th, td')].map((cell) => getComputedStyle(cell).borderTopWidth),
        rows: rows.map((row) => paint(row.children[0])),
        corner: getComputedStyle(made.querySelector('table')!).borderRadius,
        code: paint(made.querySelector('td code')!),
      }
      made.remove()
      return found
    })
  expect(report.lists).toHaveLength(3)
  for (const one of report.lists) expect(one).toBeGreaterThanOrEqual(report.paragraphs)
  expect(report.underHead).toBeLessThan(report.lists[0])
  expect(new Set(report.lines)).toEqual(new Set(['0px']))
  const clear = 'rgba(0, 0, 0, 0)'
  const [head, first, second, third] = report.rows
  expect(third).toBe(first)
  expect(second).toBe(head)
  expect([clear, head]).not.toContain(first)
  expect(head).not.toBe(clear)
  expect(report.corner).toBe('0px')
  expect(report.code).not.toBe(second)
})

test('`<br/>` を含む本文でも行が消えない', async ({ page }) => {
  // このリポジトリのドキュメントの作法を引用した応答が、行ごと消えて見えないこと
  await loadMarkdownBodies(page)

  const row = page
    .locator('[data-testid="transcript-row"][data-kind="assistant_text"]')
    .filter({ hasText: '区切りの作法' })
  await expect(row.getByTestId('row-body').locator('br')).toHaveCount(2)
  await expect(row).toContainText('つぎの見出し')
})

test('行が空いていなくても、改行が改行として見える', async ({ page }) => {
  // **単体では木の形しか見ていない。** 実際に `br` として画面へ出るのは、
  // 「フック → パーサ → WebSocket → 整形」が全部繋がって初めて分かる
  await loadSoftBreaks(page)

  // 利用者の本文（`あいう` / `かきく`）
  const user = page
    .locator('[data-testid="transcript-row"][data-kind="user_message"]')
    .filter({ hasText: 'あいう' })
  await expect(user.getByTestId('row-body').locator('br')).toHaveCount(1)

  // アシスタントの本文。素の改行2つ ＋ ハード改行1つ ＋ 行頭の `<br/>` 2つ ＝ 5
  const row = page
    .locator('[data-testid="transcript-row"][data-kind="assistant_text"]')
    .filter({ hasText: '改行の見え方' })
  const body = row.getByTestId('row-body')
  await expect(body.locator('br')).toHaveCount(5)

  // **囲みコードと表の中では増えない**（`text` ノードを通らないため）
  await expect(body.locator('pre br')).toHaveCount(0)
  await expect(body.locator('table br')).toHaveCount(0)
  await expect(body.locator('table')).toHaveCount(1)
  await expect(body.locator('pre code')).toHaveCount(1)
})

test('高さの違う行が混ざっていても、末尾に居るかどうかを正しく判定する', async ({ page }) => {
  // 本文を常に出すようになって行の高さがばらけた（29px の行と 1,000px 超の行が混ざる）。
  // **数万ノードは確かめていない**（フェーズ1 の判断。数万件は `flatten` の単体で通す）
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')

  await tree.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(page.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'true')

  await tree.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(page.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'false')
})

test('上へ遡ると「最新へ」が浮き、押すと末尾へ戻る', async ({ page }) => {
  // 2026-12-13・利用者の指定「構造化ビューで、『最新へ』ボタン（一番下へ遷移するボタン）を付けて」
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const status = page.getByTestId('transcript-status')
  const ボタン = page.getByTestId('transcript-to-latest')

  // 末尾から離れられる材料があることを先に確かめる（収まっていると素通りする）
  const あふれ = await tree.evaluate((el) => el.scrollHeight - el.clientHeight)
  expect(あふれ).toBeGreaterThan(80)

  // 末尾を見ている間は出さない
  await expect(ボタン).toHaveCount(0)

  await tree.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(status).toHaveAttribute('data-at-end', 'false')
  await expect(ボタン).toBeVisible()

  await ボタン.click()
  await expect(status).toHaveAttribute('data-at-end', 'true', { timeout: 15_000 })
  await expect(ボタン).toHaveCount(0)
})

test('遡っている最中に履歴が増えても、引き戻されない', async ({ page }) => {
  // 読んでいる途中で勝手に飛ぶのが、この画面でいちばん困る挙動（初期実装設計§10）
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const status = page.getByTestId('transcript-status')

  await tree.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(status).toHaveAttribute('data-at-end', 'false')
  const before = Number(await status.getAttribute('data-row-count'))

  // **構造化ビューを見たまま**追記する（ターミナルへ切り替えると、隠れている間の
  // 追記になって「引き戻されるか」を確かめられない）
  const [card] = (await (await page.request.get('/api/sessions')).json()) as { card_id: string }[]
  await 命令を送る(page, card!.card_id, `jsonl ${FIXTURES}/v2.1.220/basic-tools/session.jsonl`)

  await expect
    .poll(async () => Number(await status.getAttribute('data-row-count')), {
      message: '行が増えること',
      timeout: 30_000,
    })
    .toBeGreaterThan(before)
  // 増えたあとも、見ている場所は動かない
  expect(await tree.evaluate((el) => el.scrollTop)).toBe(0)
})

test('開いた直後に上へ送っても、末尾へ引き戻されない', async ({ page }) => {
  await page.addInitScript(() => {
    const 待つ = () => {
      const 箱 = document.querySelector<HTMLElement>('[data-testid="transcript-tree"]')
      if (!箱 || 箱.scrollHeight < 5000 || 箱.clientHeight === 0) {
        requestAnimationFrame(待つ)
        return
      }
      setTimeout(() => {
        箱.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }))
        箱.scrollTop = 3000
        箱.dataset.sent = 'true'
      }, 100)
    }
    requestAnimationFrame(待つ)
  })
  await loadFoldLines(page)
  const 箱 = page.getByTestId('transcript-tree')
  await expect(箱).toHaveAttribute('data-sent', 'true', { timeout: 20_000 })
  await page.waitForTimeout(500)
  expect(await 箱.evaluate((el) => el.scrollTop)).toBeLessThan(4000)
})

test('タブを往復してもターミナルの内容が残る', async ({ page }) => {
  // 切り替えのたびに端末を作り直すと、スクロールバックが消えて操作の続きができなくなる
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')

  await showTranscript(page)
  await expect(page.getByTestId('session-view')).toHaveAttribute('data-view', 'transcript')

  await showTerminal(page)
  await expect(page.getByTestId('session-view')).toHaveAttribute('data-view', 'terminal')
  // 戻ってきても、それまでの出力がそのまま残っている
  await expect(page.getByTestId('terminal-status')).toHaveAttribute('data-flow', 'running')
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const container = document.querySelector('[data-testid="terminal"]') as
          | (HTMLDivElement & { __terminal?: { buffer: { active: { length: number } } } })
          | null
        return container?.__terminal?.buffer.active.length ?? 0
      }),
    )
    .toBeGreaterThan(0)
})

/*
 * 開いたら、いちばん下（最新）から見せる（設計§3・テスト計画フェーズ3）。
 *
 * **末尾追従（`followOnAppend`）では届かない。** あちらの判定は
 * `prevOptions !== undefined && this.scrollElement !== null` を通った先にあり、
 * `scrollElement` が入るのはレイアウトエフェクトの中なので、マウントの2回の
 * `setOptions` はどちらも門を通れない（設計§2-1）。加えて履歴ストアはモジュール変数で
 * unmount しても消えないため、戻ってきたときは**最初から N 件**で「増えた」ことすら
 * 観測されない（設計§2-2）。
 *
 * **位置はここでしか測れない。** jsdom は `scrollHeight` を持たないので、単体では
 * 「寄せる指示が何回出たか」しか見られない（設計§10-1）。
 */

test('開いたら、いちばん下（最新）から見せる', async ({ page }) => {
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const status = page.getByTestId('transcript-status')

  // **材料が画面を超えていること**を先に確かめる（設計§10-2）。収まってしまうと
  // 上と下の区別が付かず、この先の判定が素通りする
  const あふれ = await tree.evaluate((el) => el.scrollHeight - el.clientHeight)
  expect(あふれ).toBeGreaterThan(80)

  // 手でスクロールしていないのに、末尾に居る
  await expect(status).toHaveAttribute('data-at-end', 'true')
})

test('入力欄は履歴の上に浮き、末尾まで送ると最後の行が隠れない', async ({ page }) => {
  /*
    **利用者の指定（2026-12-02）**「メッセージ入力欄や上のタイトルやメニューやボタンの
    背面にセッションの内容が表示される…まさにこれを目指してほしい」（手本は ChatGPT の
    スマホアプリ）。要件の「⚠ 最重要」は**末尾まで送ったとき、最後の行が入力欄の裏に
    入らないこと**——浮かせる前に必ず見る。
  */
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const dock = page.getByTestId('input-dock')
  const layer = page.locator('[data-dock-layer]')

  // **浮いている**（流れの中に居ない）。区画の下端に貼り付き、履歴の面と縦に重なる
  await expect(layer).toHaveClass(/session-dock-float/)
  const 箱 = await layer.boundingBox()
  const 履歴 = await tree.boundingBox()
  expect(箱, '入力欄の層が画面に出ていること').not.toBeNull()
  expect(履歴, '履歴の面が画面に出ていること').not.toBeNull()
  expect(箱!.y + 箱!.height, '層は区画の下端に居ること').toBeGreaterThan(履歴!.y + 履歴!.height - 40)

  // **末尾まで送ると、最後の行が入力欄の上で止まる**（`--dock-h` の余白が効いている）
  await tree.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.waitForTimeout(300)
  const 入力 = await dock.boundingBox()
  const 最後 = await page
    .locator('[data-testid="transcript-row"]')
    .last()
    .boundingBox()
  expect(入力, '入力欄が画面に出ていること').not.toBeNull()
  expect(最後, '最後の行が画面に出ていること').not.toBeNull()
  expect(
    最後!.y + 最後!.height,
    '最後の行の下端が、入力欄の上端より上にあること（裏に入らない）',
  ).toBeLessThanOrEqual(入力!.y + 1)

  /*
    **入力欄が伸びても、末尾に居た人は裏へ隠れない**（2026-12-02 のレビュー対応）。

    高さが変わると入力欄の上端が上がるので、末尾の位置をそのままにすると最後の行が
    潜る。伸びる前に末尾に居たときだけ追い直す（上を読んでいる人は引き戻さない）。
  */
  await page.getByTestId('composer-input').fill('1\n2\n3\n4\n5\n6')
  await page.waitForTimeout(250)
  const 伸びた入力 = await dock.boundingBox()
  const 伸びた最後 = await page
    .locator('[data-testid="transcript-row"]')
    .last()
    .boundingBox()
  expect(伸びた入力, '伸びた入力欄が画面に出ていること').not.toBeNull()
  expect(伸びた最後, '最後の行が画面に出ていること').not.toBeNull()
  expect(
    伸びた最後!.y + 伸びた最後!.height,
    '入力欄が伸びても、最後の行は裏に入らないこと',
  ).toBeLessThanOrEqual(伸びた入力!.y + 1)
})

test('狭い窓でも、浮かせた入力欄は面の左右の余白の内側に収まる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await loadMarkdownBodies(page)
  const layer = page.locator('[data-dock-layer]')
  await expect(layer).toHaveClass(/session-dock-float/)
  const 入力 = await page.getByTestId('input-dock').boundingBox()
  expect(入力, '入力欄が画面に出ていること').not.toBeNull()
  expect(入力!.x, '左の端に接しないこと').toBeGreaterThanOrEqual(12)
  expect(入力!.x + 入力!.width, '右の端に接しないこと').toBeLessThanOrEqual(390 - 12)
})

test('別のページへ行って戻ってきても、最新から始まる', async ({ page }) => {
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const status = page.getByTestId('transcript-status')
  await expect(status).toHaveAttribute('data-at-end', 'true')

  // 上まで遡ってから離れる。**戻ったときにその位置が残っていない**ことを見る
  await tree.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(status).toHaveAttribute('data-at-end', 'false')

  // PJT 専用画面を経由して戻る（`dashboard.spec.ts` と同じ導線）。
  // **この経路では履歴ストアが生き残っている**ので、戻った時点で最初から N 件ある
  await page.getByTestId('zoom-toggle').click()
  const view = page.getByTestId('session-view').first()
  await view.getByTestId('zoom-toggle').click()
  await showTranscript(page)

  await expect(status).toHaveAttribute('data-at-end', 'true')
})

test('リロードしても、最新から始まる', async ({ page }) => {
  await loadMarkdownBodies(page)
  const tree = page.getByTestId('transcript-tree')
  const status = page.getByTestId('transcript-status')
  await tree.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(status).toHaveAttribute('data-at-end', 'false')

  // **こちらは履歴ストアごと作り直される**ので、本当に0件から始まる経路になる
  await page.reload()
  await showTranscript(page)
  await expect
    .poll(async () => Number(await status.getAttribute('data-row-count')), {
      message: '履歴が届くこと',
      timeout: 30_000,
    })
    .toBeGreaterThan(0)

  await expect(status).toHaveAttribute('data-at-end', 'true')
})

test('横並びでは、構造化ビューへ切り替えたときに末尾から見える', async ({ page }) => {
  await loadMarkdownBodies(page)

  // PJT 専用画面の既定も構造化ビュー（単独画面と同じ）
  await page.getByTestId('zoom-toggle').click()
  const view = page.getByTestId('session-view').first()
  await expect(view).toHaveAttribute('data-view', 'transcript')
  // 最初から見えている構造化ビューも、末尾から見える
  await expect(view.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'true')

  // **構造化ビューは隠れたまま履歴を受け取る**ので、その間は寄せない（寄せても効かない
  // のに印だけが立つ。設計§7）。いったんターミナルへ切り替えて隠してから戻し、
  // 切り替えて箱に高さが付いた、その描画で初めて寄せる
  await setTerminalView(view, true)
  await expect(view).toHaveAttribute('data-view', 'terminal')
  await setTerminalView(view, false)
  await expect(view).toHaveAttribute('data-view', 'transcript')
  await expect(view.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'true')
})

test('ターミナルへ切り替えて戻っても、読んでいた位置のまま', async ({ page }) => {
  await loadMarkdownBodies(page)
  const view = page.getByTestId('session-view').first()
  const tree = view.getByTestId('transcript-tree')
  const 位置 = () => tree.evaluate((el) => Math.round(el.scrollTop))
  const 行って戻る = async () => {
    await setTerminalView(view, true)
    await expect(view).toHaveAttribute('data-view', 'terminal')
    await page.waitForTimeout(300)
    await setTerminalView(view, false)
    await expect(view).toHaveAttribute('data-view', 'transcript')
    await page.waitForTimeout(300)
  }
  await expect(view.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'true')
  await page.waitForTimeout(800)

  const 末尾 = await 位置()
  await 行って戻る()
  expect(Math.abs((await 位置()) - 末尾), '末尾のまま').toBeLessThanOrEqual(2)
  await expect(view.getByTestId('transcript-status')).toHaveAttribute('data-at-end', 'true')

  await tree.hover()
  await page.mouse.wheel(0, -900)
  await expect.poll(位置).toBeLessThan(末尾 - 600)
  await page.waitForTimeout(300)
  const 途中 = await 位置()
  await 行って戻る()
  expect(Math.abs((await 位置()) - 途中), '途中を読んでいたなら、その位置のまま').toBeLessThanOrEqual(2)
})

test('待っている指示があるままターミナルへ切り替え、その間に回答が届いても、戻ると末尾から見える', async ({ page }) => {
  await loadMarkdownBodies(page)
  await showTerminal(page)
  await enqueue(page, 'あとで直して')
  await showTranscript(page)
  const tree = page.getByTestId('transcript-tree')
  const 残り = () => tree.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))
  await expect(page.locator('[data-testid="transcript-row"][data-kind="queued_message"]')).toHaveCount(1, 届くまで)
  await expect.poll(残り).toBeLessThanOrEqual(2)
  await page.waitForTimeout(800)

  await showTerminal(page)
  for (let i = 1; i <= 6; i += 1) await reply(page, `隠れている間の回答 ${i}`)
  await showTranscript(page)
  await expect(tree.getByText('隠れている間の回答 6')).toBeVisible(届くまで)
  await expect.poll(残り).toBeLessThanOrEqual(2)
})

/**
 * まだ読まれていない追加メッセージ（作業中に送った追加メッセージ テスト計画フェーズ5）。
 *
 * **単体では届かない鎖がここにある。** 擬似 claude が JSONL へ書き、フックが読ませ、
 * パーサが行列を再現して行を出し、WebSocket を通って画面へ届く——この鎖の全部が
 * 一度に通るのはここだけである。
 */
test('待っている指示が出て、読まれると消える', async ({ page }) => {
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await enqueue(page, 'あとで直して')

  await showTranscript(page)
  const 待ち = page.locator('[data-testid="transcript-row"][data-kind="queued_message"]')
  await expect(待ち).toHaveCount(1, 届くまで)
  // **利用者の発言と同じ吹き出しで出る**（設計§7-1・2026-09-05 に作り直し）。
  // 「待機中」という語は出さず、**状態は地の色だけ**で言う（要件1-4）
  await expect(待ち.getByTestId('user-bubble')).toHaveAttribute('data-queued', 'true', 届くまで)
  await expect(page.getByText('待機中')).toHaveCount(0)
  // **何が待っているのかが読めること**（設計§7-3 の床）
  await expect(page.getByText('あとで直して').first()).toBeVisible(届くまで)

  // **地の色は、吹き出しの青を暗くしたもの**（2026-12-29 の利用者の指定「暗い青に変更」）。
  // `oklch(from …)` の派生は jsdom が解けないので、**実物のブラウザで測るのはここだけ**。
  // 暗くする向きなので、**文字とのコントラストの床は割れない**
  const 地 = await page.evaluate(() => {
    const 器 = document.querySelector(
      '[data-kind="queued_message"] [data-testid="user-bubble"]',
    )
    if (!器) return null
    // **文字列を自分で読まない。** 派生は `oklch(from …)` で書いてあるので、
    // Chromium は計算値を `rgb()` ではなく **`oklch()` のまま**返すことがある。
    // canvas に一度塗ると、**どんな記法でも RGBA へ正規化される**
    // ——この画面の他の色の実測（`吹き出しの地` ほか）と同じ手である
    const 画 = document.createElement('canvas')
    画.width = 1
    画.height = 1
    const 筆 = 画.getContext('2d', { willReadFrequently: true })
    const 読む = (c: string): [number, number, number] | null => {
      if (!筆) return null
      筆.clearRect(0, 0, 1, 1)
      筆.fillStyle = c
      筆.fillRect(0, 0, 1, 1)
      const [r, g, b] = 筆.getImageData(0, 0, 1, 1).data
      return [r, g, b]
    }
    // 彩度は「いちばん明るい成分と暗い成分の開き」で見る（HSL の S と同じ向き）
    const 彩度 = ([r, g, b]: [number, number, number]) => (Math.max(r, g, b) - Math.min(r, g, b)) / 255
    const 明度 = ([r, g, b]: [number, number, number]) => (Math.max(r, g, b) + Math.min(r, g, b)) / 2 / 255
    const 待ち = 読む(getComputedStyle(器).backgroundColor)
    const 青: [number, number, number] = [19, 54, 105]
    return 待ち && {
      生の値: getComputedStyle(器).backgroundColor,
      待ちの彩度: 彩度(待ち),
      青の彩度: 彩度(青),
      待ちの明度: 明度(待ち),
      青の明度: 明度(青),
    }
  })
  expect(地, '待機中の吹き出しの地が読めない').not.toBeNull()
  // **読まれた後の青より暗い**（見分けが付く差）
  expect(地!.待ちの明度).toBeLessThan(地!.青の明度 * 0.85)
  // **灰色ではなく青**（青の成分がいちばん強く、開きが残っている）
  expect(地!.待ちの彩度).toBeGreaterThan(地!.青の彩度 * 0.6)

  // 読まれた（待ち行列から出た）
  await showTerminal(page)
  await dequeue(page)

  await showTranscript(page)
  // **消える。** 単一ノードを消す経路は無いので、`taken` を立てて行から落としている
  await expect(待ち).toHaveCount(0, 届くまで)
})

test('あとから履歴が届いても、待っている指示はいちばん下に残る', async ({ page }) => {
  // **要件1-5。** 届いた順に積むと、待っているあいだに来たエージェントの発言が
  // 待ちの**下**に付いてしまう。抜いて末尾へ回しているかを、実物の鎖で見る
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await enqueue(page, 'あとで直して')

  await showTranscript(page)
  const 待ち = page.locator('[data-testid="transcript-row"][data-kind="queued_message"]')
  await expect(待ち).toHaveCount(1, 届くまで)

  // 待っているあいだに、エージェント側の発言が2件届く。
  //
  // **フィクスチャを流してはいけない。** 手持ちのフィクスチャには `queue-operation` が
  // 入っており、その `dequeue` は**行列の先頭を落とす**ので、いま待たせている
  // 「あとで直して」が巻き添えで畳まれる（`retire_front`）。発言だけを書く口を使う
  await showTerminal(page)
  await reply(page, 'まず調べています')
  await reply(page, 'つぎに直します')

  await showTranscript(page)
  const 全部 = page.locator('[data-testid="transcript-row"]')
  await expect
    .poll(async () => await 全部.count(), { message: '発言が届くこと', timeout: 30_000 })
    .toBeGreaterThanOrEqual(3)
  // **末尾に寄せてあるので、最後に描かれている行が並びの最後**である
  await expect(全部.last()).toHaveAttribute('data-kind', 'queued_message', 届くまで)
  // 待ちは1件のまま（エージェントの発言に押し出されて消えたりしない）
  await expect(待ち).toHaveCount(1, 届くまで)
})

test('読まれたあと、同じ本文が2つ並ばない', async ({ page }) => {
  // **このイシューがいちばん避けたい形。** 待ちを出したまま本物が並ぶと、送った文が
  // 画面に2回出る。パーサは同じ本文の発言が出た時点で畳む（設計§4-1 の合図(a)）
  await startSession(page)

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await enqueue(page, 'イシューの設計を進めて')
  // **取り出しを挟まずに本物が先に来る道**を通す。実データにこの順序が実在する
  await say(page, 'イシューの設計を進めて')

  await showTranscript(page)
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="user_message"]'),
  ).toHaveCount(1, 届くまで)
  await expect(
    page.locator('[data-testid="transcript-row"][data-kind="queued_message"]'),
  ).toHaveCount(0, 届くまで)
  // **見えている字だけを数える。** 裏に回した端末は WebGL を手放して DOM で描くので、
  // 打ち込んだ文が隠れた端末の中にも残る
  await expect(page.getByText('イシューの設計を進めて').filter({ visible: true })).toHaveCount(1, 届くまで)
})

/**
 * 人が打っていないものの見分けが、実ブラウザで出ること
 * （`人が打っていないものを、人の発言として出さない` テスト計画フェーズ7）。
 *
 * **単体だけでは配線を見ていない。** 判定はパーサ（Rust）、名乗りと器は画面（React）で、
 * その間を `protocol` の欄が渡っている——**3層とも繋がっていることは、ここでしか分からない。**
 */
test('人が打っていないものが、逆側の吹き出しで並ぶ', async ({ page }) => {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/message-origin/session.jsonl')

  await showTranscript(page)
  await expect
    .poll(
      async () =>
        Number(await page.getByTestId('transcript-status').getAttribute('data-row-count')),
      { message: '履歴が届くこと', timeout: 30_000 },
    )
    .toBeGreaterThan(0)
  await openFolds(page)

  // 人が3枚（素の指示・スラッシュコマンド・印が1つも無い `/clear`）、機械が2枚。
  // **`hasNot` は子孫を見る**ので、要素自身のクラスは `:not()` で選ぶ
  await expect(
    page.locator('[data-testid="user-bubble"]:not(.speech-bubble-machine)'),
  ).toHaveCount(3, 届くまで)
  await expect(page.locator('[data-testid="user-bubble"].speech-bubble-machine')).toHaveCount(
    2,
    届くまで,
  )

  // **名乗りが出る。** 送り主のセッション名まで含めて出ること
  await expect(page.getByTestId('origin-label').first()).toBeVisible(届くまで)
  await expect(page.getByText('他セッションから（sample-peer-session）')).toBeVisible(届くまで)
})

test('スラッシュコマンドは打った形で出て、生のタグが1文字も出ない', async ({ page }) => {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/message-origin/session.jsonl')

  await showTranscript(page)
  await expect(page.getByText('/sample-skill-1 calc.py')).toBeVisible(届くまで)

  // **画面のどこにも生のタグが出ていないこと。** 本文を丸ごと拾って字面で見る
  const 全文 = await page.getByTestId('transcript-tree').innerText()
  expect(全文).not.toContain('command-name')
  expect(全文).not.toContain('command-message')
  expect(全文).not.toContain('command-args')
})

test('短いコマンドの展開は、畳まずに同じ吹き出しの中に出る', async ({ page }) => {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/message-origin/session.jsonl')

  await showTranscript(page)
  const コマンド行 = page
    .locator('[data-testid="transcript-row"][data-kind="user_message"]')
    .filter({ hasText: '/sample-skill-1 calc.py' })
  await expect(コマンド行).toHaveCount(1, 届くまで)

  await expect(コマンド行.getByText('指定されたファイルを読み')).toBeVisible(届くまで)
  await expect(コマンド行.getByTestId('body-toggle')).toHaveCount(0)
})


/*
  **この2本は緑である**（細かい修正 項目10）。**赤かった経緯を残す。**

  **(1) 最初の測り方は汚れていた。** `foldableRow()` は `.first()`＝いちばん上の畳める行を
  返すが、**末尾へ送るとその行は画面の外（y = −1376）にある**。Playwright の `click()` は
  押す前に要素を可視域へ運ぶので、**当初報告の 1783px はテスト自身が上へスクロールしたぶん**
  だった。`click()` を呼んだ直後にはもう動いていた——押した結果ではない。

  **(2) しかし症状そのものは実在した。** 下の `見えている畳める行()` で
  **画面に見えている行**に押し替えて測り直すと、位置は総高の増分ぶんそのまま動いた。

  | | 総高 | 位置 | 末尾からの距離 |
  |---|---|---|---|
  | 直す前・押す前 | 7489 | 7013 | 0 |
  | 直す前・押したあと | 10438 | **9962** | 0 |
  | **直したあと・押したあと** | 10438 | **7013** | **2949** |

  **直す前の増分 2949 は、総高の増分と1pxまで一致する。** 末尾に貼り付いたまま、
  伸びたぶんだけ下へ引かれていた——**錨（`anchorTo: 'end'`）が効いている姿**である。

  **人から見た症状はこうだった。** 押した行の「畳む」印は画面のほぼ同じ高さに留まる
  （624 → 633）が、それは印が本文の**下端**に浮いているためで、
  **開いた本文の頭は画面のはるか上へ流れていた。** 読もうとして押したのに、
  **その文章の末尾に着く。**

  **(3) 効かなかった手当てが1つある。** 案B（押す直前の位置を控えて戻す）は、
  2フレーム後に1回戻しても、12フレームのあいだ戻し続けても残った——`resizeItem` は
  `ResizeObserver` から何度も呼ばれ、**そのつどその瞬間の位置で条件を評価して書き換える**ため。
  **あとから戻す形は、戻す回数を増やしても結末が変わらない。**

  **(4) 効いた手当て**は `lib/tailAnchor.ts`——**押している間だけ `scrollEndThreshold` を
  負にして、錨が発火する条件そのものを偽にする。** 比べる相手（末尾からの距離）は
  必ず 0 以上なので、負にすれば必ず落ちる。**実装を外して測り直すと 9962 に戻る**ことを
  確かめてある（この2本が、その差を見張っている）。

  **教訓：位置を測るテストで `.first()` を押してはいけない。**
  `click()` が要素を可視域へ運ぶので、掴んだ相手が画面外なら、
  **測っているのは自分が動かしたぶんになる。**
  このファイルは `foldableRow()` を多くの箇所で使っているが、
  **位置を測らない箇所では無害**である。位置を測る箇所だけ `見えている畳める行()` を使うこと。

  **(5) 直したら、今度は「畳むと迷子になる」が見えるようになった**（2026-09-08・利用者の指摘）。
  跳ねが消えたぶん、**開く前の位置に留まったまま本文だけが消える**——読み終えて畳むと、
  下の行が迫り上がってくるので、**さっきまで読んでいた行が画面のどこにも無い。**
  手当ては `lib/tailAnchor.ts` の `planBodyToggle`——**開くときに位置を控え、畳むときにそこへ戻す。**
  (3) で効かなかった「あとから戻す」がここでは効く。抑制が効いているあいだは
  位置を書き換えてくる相手が1つも居ないからで、**止める代わりではなく、止めた上に乗せている。**

  **末尾で測っても、この違いは出ない。** 末尾では「控えた位置へ戻す」と
  「縮んだ末尾へ切り詰める」が同じ数字になるので、戻す実装を外しても緑のままである
  ——下の『「畳む」を押しても末尾に留まる』がまさにそれで、あれは戻しを見張っていない。
  **見張るのは3本目**で、条件は2つ。**末尾から遠い行**で開くこと（近いと切り詰めに紛れる）と、
  **開いた本文の中へ読み進んでから**畳むこと（動かずに畳めば、戻す先といまの位置が同じになる）。

  **E2E で緑になっても、実機で起きない証明にはならない。**
  このフィクスチャは畳める行が数本しか無く、実物の履歴はもっと長い。
  実機での確認は `テスト計画.md` のフェーズ8（【要人間】）に置いてある。
*/
async function 末尾の近くまで送る(page: Parameters<typeof openDashboard>[0]) {
  const box = page.getByTestId('transcript-tree').first()
  await box.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight
  })
  // 末尾に貼り付いた状態＝しきい値（80px）の内側であることを確かめてから押す。
  // ここより上で押すと、錨（anchorTo: 'end'）が元々働かないので、
  // 壊れていても緑になる
  const 末尾からの距離 = await box.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  )
  expect(末尾からの距離, '末尾から 80px 以内で押さないと、直っていなくても緑になる').toBeLessThan(80)
  return box
}

/**
 * いま画面に見えている畳める行を返す。
 *
 * **位置を測るテストは、これを使うこと。** `foldableRow()`（`.first()`）を押すと、
 * その行が画面外だったときに **Playwright 自身が可視域まで運ぶ**ので、
 * 測った移動量が製品の振る舞いと混ざる（項目10で 1783px を読み違えた）。
 */
async function 見えている畳める行(page: Parameters<typeof openDashboard>[0]) {
  const 枠 = page.getByTestId('transcript-tree').first()
  const 枠の矩形 = await 枠.boundingBox()
  expect(枠の矩形, 'スクロール容器が見つからない').not.toBeNull()

  const 候補 = page.locator('[data-testid="transcript-row"][data-foldable="true"]')
  const 数 = await 候補.count()
  for (let i = 0; i < 数; i += 1) {
    const 行 = 候補.nth(i)
    const 印 = 行.getByTestId('body-toggle')
    if ((await 印.count()) === 0) continue
    const 矩形 = await 印.boundingBox()
    if (!矩形 || !枠の矩形) continue
    if (矩形.y >= 枠の矩形.y && 矩形.y + 矩形.height <= 枠の矩形.y + 枠の矩形.height) {
      return 行
    }
  }
  throw new Error('画面に見えている畳める行が無い（測り方を見直すこと）')
}

test('末尾に居るとき、見えている「続きを読む」を押しても読んでいる位置が動かない', async ({
  page,
}) => {
  await loadFoldLines(page)
  await expect(foldableRow(page)).toBeVisible(届くまで)

  const box = await 末尾の近くまで送る(page)
  const row = await 見えている畳める行(page)
  const 押す前 = await box.evaluate((el) => el.scrollTop)

  await row.getByTestId('body-toggle').click()
  await expect(row).toHaveAttribute('data-body-open', 'true')

  // 総高が増えたことを確かめてから位置を見る。増えていなければ、
  // そもそも伸びていないので「動かない」ことに意味が無い
  await expect
    .poll(async () => box.evaluate((el) => el.scrollHeight), { timeout: 5_000 })
    .toBeGreaterThan(押す前)

  const 押したあと = await box.evaluate((el) => el.scrollTop)
  expect(Math.abs(押したあと - 押す前), '開いても読んでいる位置は動かない').toBeLessThan(2)
})

test('末尾に居るとき、「畳む」を押しても末尾に留まる', async ({ page }) => {
  // **開くときと畳むときで、製品側に分岐は無い。**
  //
  // ただし**畳むときは位置が動く**——末尾に貼り付いている人の下から中身が減るので、
  // 縮んだあとの末尾へ切り詰められる。これは飛びではなく正しい振る舞いなので、
  // 「動かないこと」ではなく**「末尾に留まること」**を見る
  await loadFoldLines(page)
  const 最初の行 = foldableRow(page)
  await expect(最初の行).toBeVisible(届くまで)

  await 末尾の近くまで送る(page)
  const 開く行 = await 見えている畳める行(page)
  await 開く行.getByTestId('body-toggle').click()
  await expect(開く行).toHaveAttribute('data-body-open', 'true')

  const box = await 末尾の近くまで送る(page)
  const 畳む行 = await 見えている畳める行(page)
  await 畳む行.getByTestId('body-toggle').click()
  await expect(畳む行).toHaveAttribute('data-body-open', 'false')

  await expect
    .poll(
      async () =>
        box.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      { timeout: 5_000 },
    )
    .toBeLessThan(80)
})

test('本文の中へ読み進んでから畳むと、開く前に居た位置へ戻る', async ({ page }) => {
  // **末尾では測れない。** 末尾で畳むと、戻していなくても
  // ブラウザが縮んだ末尾へ切り詰めるので同じ数字になる（上の2本目がそれ）。
  // ここは**先頭の畳める行**＝末尾から遠いところで測る
  await loadFoldLines(page)
  const 行 = foldableRow(page)
  await expect(行).toBeVisible(届くまで)

  const box = page.getByTestId('transcript-tree').first()
  const 印 = 行.getByTestId('body-toggle')
  await 印.scrollIntoViewIfNeeded()

  const 開く前 = await box.evaluate((el) => el.scrollTop)
  const 畳んだ総高 = await box.evaluate((el) => el.scrollHeight)
  const 窓 = await box.evaluate((el) => el.clientHeight)
  expect(
    畳んだ総高 - 窓 - 開く前,
    '末尾に近いところで測ると、戻していなくても緑になる',
  ).toBeGreaterThan(1_000)

  await 印.click()
  await expect(行).toHaveAttribute('data-body-open', 'true')
  await expect
    .poll(async () => box.evaluate((el) => el.scrollHeight), { timeout: 5_000 })
    .toBeGreaterThan(畳んだ総高)

  // 開いた本文の中へ読み進む。**ここで動かないと、戻す先といまの位置が同じになり、
  // 戻していなくても緑になる**
  const 読み進んだ = 開く前 + 400
  await box.evaluate((el, 先) => {
    el.scrollTop = 先
  }, 読み進んだ)
  expect(await box.evaluate((el) => el.scrollTop)).toBe(読み進んだ)

  // **`click()` で押さない。** 「畳む」印は開いた本文の下端に浮いていて
  // いま画面の外にあるので、`click()` を呼ぶと Playwright 自身がそこまで運び、
  // 測っている位置が動く（上の (1) で読み違えたのと同じ罠）
  const 開いた行 = page.locator('[data-testid="transcript-row"][data-body-open="true"]')
  await expect(開いた行).toHaveCount(1)
  await 開いた行.getByTestId('body-toggle').dispatchEvent('click')
  await expect(開いた行).toHaveCount(0)

  await expect
    .poll(
      async () => box.evaluate((el, 先) => Math.abs(el.scrollTop - 先), 開く前),
      { timeout: 5_000 },
    )
    .toBeLessThan(2)
})

/*
 * 発言のコピーのボタン（`構造化ビューの発言をコピーできるようにする`）。
 *
 * **配置は jsdom では測れない**ので、実物のブラウザで測る。見るのは4つ：
 * 乗せなくても出ている（指の画面には乗せる操作が無い）／行の高さを変えていない（仮想化は
 * 実測の高さを覚えているので、動くと画面が跳ねる）／本文と吹き出しに重なっていない／
 * 既存の操作（続きを読む）が押せる。
 */
async function コピーのボタンの配置(page: Parameters<typeof openDashboard>[0]) {
  await page.mouse.move(0, 0)
  const 行 = [
    page.locator('[data-testid="transcript-row"][data-kind="user_message"]').first(),
    page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first(),
    foldableRow(page),
  ]
  const 結果: { 見えている: boolean; 高さの差: number; 本文との重なり: number; 吹き出しとの重なり: number }[] = []
  for (const row of 行) {
    await expect(row).toBeVisible(届くまで)
    await row.scrollIntoViewIfNeeded()
    const ボタン = row.getByTestId('copy-message')
    await expect(ボタン).toBeVisible()
    結果.push(
      await row.evaluate((element) => {
        const button = element.querySelector('[data-testid="copy-message"]') as HTMLElement
        const 高さ = () => element.getBoundingClientRect().height
        const 付いたまま = 高さ()
        const 控え = button.style.display
        button.style.display = 'none'
        const 外した = 高さ()
        button.style.display = 控え
        const 矩形 = button.getBoundingClientRect()
        const 重なる = (a: DOMRect, b: DOMRect) =>
          Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
        // **文字の矩形だけを集める。** 要素の `Range` は段落や見出しの箱（行いっぱいの幅）まで
        // 返すので、浮かせたボタンと必ず重なって見える
        const 本文 = element.querySelector('[data-testid="row-body"]')!
        const 文字: DOMRect[] = []
        const 歩く = document.createTreeWalker(本文, NodeFilter.SHOW_TEXT)
        for (let 節 = 歩く.nextNode(); 節 !== null; 節 = 歩く.nextNode()) {
          const 範囲 = document.createRange()
          範囲.selectNodeContents(節)
          for (const rect of Array.from(範囲.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) 文字.push(rect)
          }
        }
        const 吹き出し = element.querySelector('[data-testid="user-bubble"]')
        return {
          見えている: 矩形.width > 0,
          高さの差: Math.abs(付いたまま - 外した),
          本文との重なり: Math.max(0, ...文字.map((rect) => 重なる(rect, 矩形))),
          吹き出しとの重なり: 吹き出し ? 重なる(吹き出し.getBoundingClientRect(), 矩形) : 0,
        }
      }),
    )
  }
  return 結果
}

test('発言のコピーのボタンは、乗せなくても出ていて、行の高さも本文も動かさない', async ({ page }) => {
  await loadFoldLines(page)
  for (const 一行 of await コピーのボタンの配置(page)) {
    expect(一行.見えている, '乗せなくても出ていること').toBe(true)
    expect(一行.高さの差, 'ボタンを外しても行の高さが変わらないこと').toBeLessThan(0.5)
    expect(一行.本文との重なり, '本文の文字に重ならないこと').toBeLessThan(1)
    expect(一行.吹き出しとの重なり, '吹き出しの中へ入らないこと').toBe(0)
  }
})

test('狭い窓でも、発言のコピーのボタンは出ていて、行の高さも本文も動かさない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await loadFoldLines(page)
  for (const 一行 of await コピーのボタンの配置(page)) {
    expect(一行.見えている).toBe(true)
    expect(一行.高さの差).toBeLessThan(0.5)
    expect(一行.本文との重なり).toBeLessThan(1)
    expect(一行.吹き出しとの重なり).toBe(0)
  }
})

test('コピーのボタンがあっても、「続きを読む」は押せて、ボタンも押せる', async ({ page }) => {
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  await row.scrollIntoViewIfNeeded()
  const 当たる = async (testId: string) =>
    row.evaluate((element, id) => {
      const target = element.querySelector(`[data-testid="${id}"]`) as HTMLElement
      target.scrollIntoView({ block: 'center' })
      const rect = target.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return hit === target || target.contains(hit)
    }, testId)
  expect(await 当たる('copy-message'), '押す点にコピーのボタンが当たる').toBe(true)
  expect(await 当たる('body-toggle'), '押す点に「続きを読む」が当たる').toBe(true)

  await row.getByTestId('body-toggle').click()
  await expect(row).toHaveAttribute('data-body-open', 'true')
})

test('コピーのボタンを押すと、畳まれた本文の全文がクリップボードへ入る', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)
  await expect(row).toHaveAttribute('data-body-open', 'false')
  expect(await row.innerText(), '畳まれていて、末尾の行は出ていない').not.toContain('81行目')

  await row.getByTestId('copy-message').click()

  await expect(row.getByTestId('copy-message')).toHaveAttribute('data-state', 'done')
  const 写し = await page.evaluate(() => navigator.clipboard.readText())
  expect(写し, '見えているぶんではなく全文').toContain('81行目。ここは折り返さない長さに収めてある。')
  expect(写し).toContain('## 猶予のすぐ上')
  await expect(row).toHaveAttribute('data-body-open', 'false')
})

test('クリップボードが使えないときは、全文を選べる枠が出る', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    document.execCommand = () => false
  })
  await loadFoldLines(page)
  const row = foldableRow(page)
  await expect(row).toBeVisible(届くまで)

  await row.getByTestId('copy-message').click()

  const 枠 = page.getByTestId('copy-message-fallback-text')
  await expect(枠).toBeVisible()
  expect(await 枠.inputValue()).toContain('81行目。ここは折り返さない長さに収めてある。')
})

test('PJT 専用画面の横並びの区画にも、発言のコピーのボタンが出る', async ({ page }) => {
  // 置き場は `SessionView` の下の `TranscriptRow` なので、どちらの画面にも出るはず。
  // 片方だけで確かめて「入れた」と言わない
  await loadFoldLines(page)
  await page.goto('/')
  await page.locator('[data-testid="project-group"]').first().dblclick({ position: { x: 5, y: 5 } })
  await expect(page.getByTestId('group-view')).toBeVisible()
  const 区画 = page.getByTestId('session-view').first()
  await setTerminalView(区画, false)
  await expect(区画.locator('[data-testid="transcript-row"][data-kind="user_message"]').first()).toBeVisible(届くまで)
  await expect(区画.locator('[data-testid="transcript-row"][data-kind="user_message"] [data-testid="copy-message"]').first()).toBeVisible()
  await expect(区画.locator('[data-testid="transcript-row"][data-kind="assistant_text"] [data-testid="copy-message"]').first()).toBeVisible()
})

test('1行の短い本文でも、コピーのボタンは行の高さを変えず、隣の行の押す所を奪わない', async ({ page }) => {
  // 発言と発言のあいだに活動の行（全幅の見出しのボタン）が挟まる実物の履歴で見る。
  // 当たり判定を見た目より広げているので、行の上端に近いボタンが1つ上の行へ食い込みうる
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)
  await expect
    .poll(async () => Number(await page.getByTestId('transcript-status').getAttribute('data-row-count')), {
      timeout: 30_000,
    })
    .toBeGreaterThan(0)
  await expect(page.locator('[data-testid="transcript-row"][data-kind="assistant_text"] [data-testid="copy-message"]').first()).toBeVisible(届くまで)
  await openFolds(page)
  const 結果 = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="transcript-row"]')].flatMap((row) => {
      const button = row.querySelector('[data-testid="copy-message"]') as HTMLElement | null
      if (button === null) return []
      const 高さ = row.getBoundingClientRect().height
      button.style.display = 'none'
      const 外した = row.getBoundingClientRect().height
      button.style.display = ''
      const 矩形 = button.getBoundingClientRect()
      const 上 = document.elementFromPoint(矩形.left + 矩形.width / 2, 矩形.top - 3)
      return [{ 高さの差: Math.abs(高さ - 外した), 上がボタン: 上 !== null && button.contains(上) }]
    }),
  )
  expect(結果.length, 'ボタンのある行を測っている').toBeGreaterThan(2)
  for (const 一行 of 結果) {
    expect(一行.高さの差).toBeLessThan(0.5)
    expect(一行.上がボタン, '上の行の押す所をボタンが奪っていないこと').toBe(false)
  }
})

/*
 * 思考の行とコードブロックのコピー（2026-12-03・利用者の指定）。
 *
 * - 思考：「『思考 >』っていうの要らない」「長い吹き出しをおりたたんでいる仕組みと同じように、それぞれの
 *   思考文の下部に、展開トグルボタンみたいなのを付ければシンプルに済む」
 * - コード：「構造化ビューに表示するコードブロックには、右上にコピーボタンを表示してほしい」
 *
 * **どちらも位置の話なので jsdom では測れない**（単体の試験はクラスと数までを見る）。
 */
async function loadThinkingAndCode(page: Parameters<typeof openDashboard>[0]) {
  await loadBodies(page, 'synthetic/thinking-and-code/session.jsonl')
  await openFolds(page)
  await expect(page.locator('[data-testid="transcript-row"][data-kind="thinking"]')).toHaveCount(2, 届くまで)
}

test('思考は札の無い本文で出て、長い思考は思考の箱の中で畳まれ、押すと開いて「畳む」になる', async ({ page }) => {
  await loadThinkingAndCode(page)
  const 長い = page.locator('[data-testid="transcript-row"][data-kind="thinking"][data-foldable="true"]')
  const 短い = page.locator('[data-testid="transcript-row"][data-kind="thinking"][data-foldable="false"]')
  await expect(長い).toHaveCount(1)
  await expect(短い).toHaveCount(1)

  // 札も見出しも持たない（2026-12-28 の利用者の指定）
  await expect(長い.getByText('思考', { exact: true })).toHaveCount(0)
  await expect(長い.locator('.chevron-mark')).toHaveCount(0)

  // 短い思考は全文が出て、「続きを読む」は無い
  await expect(短い.getByText('これは畳まれない。')).toBeVisible()
  await expect(短い.getByTestId('body-toggle')).toHaveCount(0)

  // **「続きを読む」と押す面は、思考の箱の中に収まる**（`.body-fade` を器なしの箱に付け忘れると、
  // 押す面と「続きを読む」の基準が行の外の箱になり、思考の外へ飛ぶ）
  await 長い.scrollIntoViewIfNeeded()
  const 位置 = await 長い.evaluate((row) => {
    const 箱 = row.querySelector('[data-testid="row-body"]')!.parentElement!.getBoundingClientRect()
    const 開閉 = row.querySelector('[data-testid="body-toggle"]')!.getBoundingClientRect()
    const 面 = row.querySelector('[data-testid="body-hitbox"]')!.getBoundingClientRect()
    const 中 = (r: DOMRect) =>
      r.left >= 箱.left - 0.5 && r.right <= 箱.right + 0.5 && r.top >= 箱.top - 0.5 && r.bottom <= 箱.bottom + 0.5
    return {
      開閉が中: 中(開閉),
      面が中: 中(面),
      // 「続きを読む」は箱の左右の真ん中
      中央からのずれ: Math.abs((開閉.left + 開閉.right) / 2 - (箱.left + 箱.right) / 2),
    }
  })
  expect(位置.開閉が中, '「続きを読む」が思考の箱の中にある').toBe(true)
  expect(位置.面が中, '押す面が思考の箱の中にある').toBe(true)
  expect(位置.中央からのずれ).toBeLessThan(2)
  await expect(長い.getByText('考えの20行目')).toHaveCount(0)

  await 長い.getByTestId('body-toggle').click()
  await expect(長い).toHaveAttribute('data-body-open', 'true')
  await expect(長い.getByText('考えの20行目')).toBeVisible()
  await expect(長い.getByTestId('body-toggle')).toHaveText('畳む')
})

test('コードブロックのコピーのボタンは右上に出て、横に送っても残り、押すとそのコードが写る', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await loadThinkingAndCode(page)
  const 行 = page
    .locator('[data-testid="transcript-row"][data-kind="assistant_text"]')
    .filter({ hasText: 'コードの説明の文' })
  await expect(行.locator('pre')).toHaveCount(2, 届くまで)
  await expect(行.getByTestId('copy-code')).toHaveCount(2)
  await 行.scrollIntoViewIfNeeded()
  await page.mouse.move(0, 0)

  const 測る = () =>
    行.evaluate((row) => {
      const pre = row.querySelector('pre')!
      const button = pre.querySelector('[data-testid="copy-code"]') as HTMLElement
      const 枠 = pre.getBoundingClientRect()
      const 矩形 = button.getBoundingClientRect()
      const 中心 = document.elementFromPoint(矩形.left + 矩形.width / 2, 矩形.top + 矩形.height / 2)
      const 発言 = row.querySelector('[data-testid="copy-message"]')?.getBoundingClientRect()
      const 重なり = 発言
        ? Math.max(0, Math.min(発言.right, 矩形.right) - Math.max(発言.left, 矩形.left)) *
          Math.max(0, Math.min(発言.bottom, 矩形.bottom) - Math.max(発言.top, 矩形.top))
        : 0
      const 高さ = row.getBoundingClientRect().height
      button.style.display = 'none'
      const 外した = row.getBoundingClientRect().height
      button.style.display = ''
      return {
        右の余白: 枠.right - 矩形.right,
        上の余白: 矩形.top - 枠.top,
        左: 矩形.left,
        押せる: 中心 !== null && button.contains(中心),
        発言のボタンとの重なり: 重なり,
        高さの差: Math.abs(高さ - 外した),
      }
    })

  const 前 = await 測る()
  expect(前.右の余白, '右上（右端から少し内側）').toBeGreaterThanOrEqual(0)
  expect(前.右の余白).toBeLessThan(12)
  expect(前.上の余白).toBeGreaterThanOrEqual(0)
  expect(前.上の余白).toBeLessThan(12)
  expect(前.押せる, '上に何も被っていない').toBe(true)
  expect(前.発言のボタンとの重なり, '発言のコピーのボタンと重ならない').toBe(0)
  expect(前.高さの差, 'ボタンを外しても行の高さが変わらない').toBeLessThan(0.5)

  // 横に送るのは中の `code`。ボタンは `pre` に付いているので動かない
  const 送れた = await 行.evaluate((row) => {
    const code = row.querySelector('pre > code') as HTMLElement
    code.scrollLeft = 200
    return code.scrollLeft
  })
  expect(送れた, '1行目が長く、横に送れる見本になっている').toBeGreaterThan(0)
  const 後 = await 測る()
  expect(Math.abs(後.左 - 前.左), '横に送ってもボタンが動かない').toBeLessThan(0.5)
  expect(後.押せる).toBe(true)

  await 行.getByTestId('copy-code').first().click()
  await expect(行.getByTestId('copy-code').first()).toHaveAttribute('data-state', 'done')
  const 写った = await page.evaluate(() => navigator.clipboard.readText())
  expect(写った.startsWith("const 長い行 = '")).toBe(true)
  expect(写った.endsWith('const b = 2')).toBe(true)
})

test('アシスタントの本文はわずかに細く、太字は縁で少し太く描かれ、利用者の吹き出しは据え置き（修正ラッシュ_2026-1206-0342 要望32）', async ({ page }) => {
  // **利用者の指定（2026-12-03）**「ChatGPT の細字と同じか、わずかに細く」。jsdom は CSS を
  // 当てないので、組み上がった字の太さは実物のブラウザで測る
  await loadThinkingAndCode(page)
  const 返事 = page
    .locator('[data-testid="transcript-row"][data-kind="assistant_text"]')
    .filter({ hasText: 'コードの説明の文' })
  const 発言 = page.locator('[data-testid="transcript-row"][data-kind="user_message"]')
  await expect(返事).toHaveCount(1, 届くまで)
  await expect(発言).toHaveCount(1)
  const 太さ = (行: typeof 返事) =>
    行.evaluate((row) => getComputedStyle(row.querySelector('.prose-body p')!).fontWeight)
  expect(await 太さ(返事)).toBe('350')
  expect(await 太さ(発言)).toBe('500')
  const 太字 = (行: typeof 返事) =>
    行.evaluate((row) => {
      const 字 = document.createElement('strong')
      字.textContent = '太字'
      row.querySelector('.prose-body p')!.appendChild(字)
      const cs = getComputedStyle(字)
      const 答え = [cs.fontWeight, cs.getPropertyValue('-webkit-text-stroke-width')]
      字.remove()
      return 答え
    })
  expect(await 太字(返事)).toEqual(['700', '0.3px'])
  expect((await 太字(発言))[1]).toBe('0px')
})

test('吹き出しとアシスタントの本文に送られた時刻が出て、1行の吹き出しの行は時刻のぶん高くならない（修正ラッシュ_2026-1206-0342 要望16）', async ({
  page,
}) => {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await writeTranscript(page, 'synthetic/message-origin/session.jsonl')
  await writeTranscript(page, 'v2.1.220/basic-tools/session.jsonl')
  await showTranscript(page)

  const 人 = page.locator('[data-testid="user-bubble"]:not(.speech-bubble-machine)').first()
  const 機械 = page.locator('[data-testid="user-bubble"].speech-bubble-machine').first()
  await expect(人).toBeVisible(届くまで)
  await openFolds(page)
  await expect(機械).toBeVisible(届くまで)
  for (const 吹き出し of [人, 機械]) {
    const 行 = 吹き出し.locator('xpath=..')
    await expect(行.getByTestId('sent-at')).toHaveText(/^\d{1,2}(\/\d{1,2})? ?\d{2}:\d{2}$|^\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}$/)
  }
  const 本文 = page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first()
  await expect(本文.getByTestId('sent-at')).toBeVisible()
  await expect(page.locator('[data-testid="transcript-row"][data-kind="thinking"] [data-testid="sent-at"]')).toHaveCount(0)

  const 高さ = await page.locator('[data-testid="user-bubble"]').evaluateAll((all) =>
    all.map((吹き出し) => {
      const 行 = 吹き出し.parentElement!.getBoundingClientRect().height
      const 箱 = 吹き出し.getBoundingClientRect().height
      return { 行, 箱 }
    }),
  )
  for (const { 行, 箱 } of 高さ) {
    expect(行).toBeLessThanOrEqual(箱 + 4.5)
  }
})

test('時刻とコピーは、右の吹き出しは左下・左の吹き出しは右下・回答は左下に置かれる', async ({
  page,
}) => {
  await startSession(page)
  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  const 置き場 = mkdtempSync(join(tmpdir(), 'agentdashboard-placement-'))
  const 見本 = join(置き場, 'session.jsonl')
  const 長い人 = '右の吹き出しの時刻とコピーが左下に来ることを確かめるための、長い長い発言です。'.repeat(3)
  const 長い返事 = '回答の時刻とコピーが右下に来ることを確かめるための、長い長い返事です。'.repeat(3)
  const 機械の本文 = [
    '<task-notification>',
    '<task-id>t1</task-id>',
    '<status>completed</status>',
    '<summary>Agent "確認" finished</summary>',
    '<result>確認の結果です。\n1行目\n2行目\n3行目</result>',
    '</task-notification>',
  ].join('\n')
  const 共通 = { sessionId: '00000000-0000-4000-8000-0000000000aa', version: '2.1.220' }
  writeFileSync(
    見本,
    [
      {
        type: 'user',
        uuid: 'cccccccc-0000-4000-8000-000000000101',
        parentUuid: null,
        ...共通,
        timestamp: '2026-09-05T00:00:00.000Z',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 長い人 },
      },
      {
        type: 'assistant',
        uuid: 'cccccccc-0000-4000-8000-000000000102',
        parentUuid: 'cccccccc-0000-4000-8000-000000000101',
        ...共通,
        timestamp: '2026-09-05T00:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 長い返事 }] },
      },
      {
        type: 'user',
        uuid: 'cccccccc-0000-4000-8000-000000000103',
        parentUuid: 'cccccccc-0000-4000-8000-000000000102',
        ...共通,
        timestamp: '2026-09-05T00:00:02.000Z',
        origin: { kind: 'task-notification' },
        promptSource: 'sdk',
        message: { role: 'user', content: 機械の本文 },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  )
  await writeTranscript(page, 見本)
  rmSync(置き場, { recursive: true, force: true })
  await showTranscript(page)

  const 吹き出しの位置 = async (選択: string) =>
    page.locator(選択).first().evaluate((bubble) => {
      const row = bubble.parentElement!
      const meta = row.querySelector('[data-testid="sent-at"]')!.parentElement!
      const 吹き出し = bubble.getBoundingClientRect()
      const 時計 = meta.getBoundingClientRect()
      return {
        左の空き: 吹き出し.left - 時計.right,
        右の空き: 時計.left - 吹き出し.right,
        上端の差: 時計.top - 吹き出し.top,
        下端の差: 吹き出し.bottom - 時計.bottom,
        高さ: 吹き出し.height,
      }
    })

  const 人の吹き出し = page.locator('[data-testid="user-bubble"]:not(.speech-bubble-machine)').first()
  await expect(人の吹き出し).toBeVisible(届くまで)
  await openFolds(page)
  const 人 = await 吹き出しの位置('[data-testid="user-bubble"]:not(.speech-bubble-machine)')
  expect(人.左の空き, '右の吹き出しの左に置かれる').toBeGreaterThanOrEqual(-0.5)
  expect(人.高さ, '複数行の吹き出しで上下を確かめる').toBeGreaterThan(50)
  expect(人.上端の差, '右の吹き出しの下半分にある').toBeGreaterThan(人.高さ / 2)
  expect(人.下端の差, '右の吹き出しの下端にそろう').toBeGreaterThanOrEqual(-0.5)
  expect(人.下端の差).toBeLessThan(16)

  const 機械の吹き出し = page.locator('[data-testid="user-bubble"].speech-bubble-machine').first()
  await expect(機械の吹き出し).toBeVisible(届くまで)
  const 機械 = await 吹き出しの位置('[data-testid="user-bubble"].speech-bubble-machine')
  expect(機械.右の空き, '左の吹き出しの右に置かれる').toBeGreaterThanOrEqual(-0.5)
  expect(機械.高さ, '複数行の吹き出しで上下を確かめる').toBeGreaterThan(50)
  expect(機械.上端の差, '左の吹き出しの下半分にある').toBeGreaterThan(機械.高さ / 2)
  expect(機械.下端の差, '左の吹き出しの下端にそろう').toBeGreaterThanOrEqual(-0.5)
  expect(機械.下端の差).toBeLessThan(16)

  const 本文の行 = page.locator('[data-testid="transcript-row"][data-kind="assistant_text"]').first()
  await expect(本文の行).toBeVisible(届くまで)
  const 本文 = await 本文の行.evaluate((row) => {
      const meta = row.querySelector('[data-testid="sent-at"]')!.parentElement!
      const body = row.querySelector('[data-testid="row-body"]')!
      const 絵 = meta.querySelector('[data-testid="copy-message"] svg')!.getBoundingClientRect()
      const 時刻 = meta.querySelector('[data-testid="sent-at"]')!.getBoundingClientRect()
      const 字 = document.createRange()
      字.selectNodeContents(document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode()!)
      const m = meta.getBoundingClientRect()
      const b = body.getBoundingClientRect()
      const r = row.getBoundingClientRect()
      return { 上端の差: m.top - b.bottom, 左端の差: 絵.left - 字.getBoundingClientRect().left, 時刻まで: 時刻.left - 絵.right, 下端の差: r.bottom - m.bottom }
    })
  expect(本文.上端の差, '回答の本文の下に置かれる').toBeGreaterThanOrEqual(-0.5)
  expect(Math.abs(本文.左端の差), 'コピーの絵が、回答の本文の字の左端にそろう').toBeLessThan(2)
  expect(本文.時刻まで, '時刻はコピーの右').toBeGreaterThan(0)
  expect(本文.下端の差, '行の下端にある').toBeGreaterThanOrEqual(-0.5)
  expect(本文.下端の差).toBeLessThan(16)
})

test('作業中のあいだだけ、履歴のいちばん下に走る人が出る', async ({ page }) => {
  await startSession(page)
  const view = page.getByTestId('session-view')

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  await reply(page, '調べています')
  await fireHook(page, 'UserPromptSubmit')
  await expect(view).toHaveAttribute('data-status', 'working')

  await showTranscript(page)
  const 走る人 = page.getByTestId('transcript-working')
  await expect(走る人).toBeVisible(届くまで)
  const 字 = (await 走る人.getByText('作業中').boundingBox())!
  expect(字.width * 字.height, '絵だけを出し、言葉は読み上げにだけ渡す').toBeLessThanOrEqual(1)

  const 箱 = (await page.getByTestId('transcript-tree').boundingBox())!
  const 人 = (await 走る人.boundingBox())!
  const 最後 = (await page.locator('[data-testid="transcript-row"]').last().boundingBox())!
  expect(人.y + 人.height, '走る人が下に隠れていないこと').toBeLessThanOrEqual(箱.y + 箱.height + 1)
  expect(人.y, '最後の行より下にあること').toBeGreaterThanOrEqual(最後.y + 最後.height - 1)
  expect(
    await 走る人.locator('.transcript-working-run i').first().evaluate((el) => getComputedStyle(el).animationName),
    'カードの走る人と同じ動きで走っていること',
  ).toBe('tile-run')

  await showTerminal(page)
  await fireHook(page, 'Stop', '{"last_assistant_message":"終わりました"}')
  await expect(view).toHaveAttribute('data-status', 'waiting_input')
  await showTranscript(page)
  await expect(走る人).toHaveCount(0)
})

test('作業が始まったとき、末尾に居れば走る人まで見せ、上を読んでいれば動かさない', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await startSession(page)
  const view = page.getByTestId('session-view')

  await showTerminal(page)
  await fireHook(page, 'SessionStart')
  for (let i = 1; i <= 16; i++) {
    await reply(page, `${i} 件目の返事です。`)
  }
  await showTranscript(page)
  const 木 = page.getByTestId('transcript-tree')
  const 走る人 = page.getByTestId('transcript-working')
  await expect(page.locator('[data-testid="transcript-row"]')).toHaveCount(16, 届くまで)

  const 打つ = async (line: string) => {
    await page.getByTestId('composer-input').fill(line)
    await page.keyboard.press('Control+Enter')
    await expect(page.getByTestId('composer-input')).toHaveValue('')
  }
  const 末尾までの距離 = () =>
    木.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  const 走る人が箱の中 = async () => {
    const 箱 = (await 木.boundingBox())!
    const 人 = (await 走る人.boundingBox())!
    return 人.y + 人.height <= 箱.y + 箱.height + 1
  }

  expect(await 木.evaluate((el) => el.scrollHeight > el.clientHeight + 100), '履歴があふれていること').toBe(true)
  await expect.poll(末尾までの距離, 届くまで).toBeLessThanOrEqual(1)

  await 打つ('hook UserPromptSubmit')
  await expect(view).toHaveAttribute('data-status', 'working', 届くまで)
  await expect(走る人).toBeVisible()
  await expect.poll(末尾までの距離, 届くまで).toBeLessThanOrEqual(1)
  await expect.poll(走る人が箱の中, { message: '末尾に居たので、走る人まで見えていること' }).toBe(true)

  await 打つ('hook Notification {"notification_type":"permission_prompt"}')
  await expect(view).toHaveAttribute('data-status', 'waiting_permission', 届くまで)
  await expect(走る人).toHaveCount(0)
  await 打つ('hook PreToolUse')
  await expect(view).toHaveAttribute('data-status', 'working', 届くまで)
  await expect(走る人).toBeVisible()
  await expect.poll(末尾までの距離, 届くまで).toBeLessThanOrEqual(1)
  await expect.poll(走る人が箱の中, { message: '消えて戻っても、末尾に居続けること' }).toBe(true)

  await 打つ('hook Stop {"last_assistant_message":"終わりました"}')
  await expect(view).toHaveAttribute('data-status', 'waiting_input', 届くまで)
  await 木.evaluate((el) => {
    el.scrollTop = 0
  })
  await page.waitForTimeout(300)
  await 打つ('hook UserPromptSubmit')
  await expect(view).toHaveAttribute('data-status', 'working', 届くまで)
  await expect(走る人).toHaveCount(1)
  await page.waitForTimeout(500)
  expect(await 木.evaluate((el) => el.scrollTop), '上を読んでいたので、引き戻さないこと').toBe(0)
})
