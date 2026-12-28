import { expect, test } from '@playwright/test'
import {
  archiveAll,
  attachImage,
  attachImageOfSize,
  attachPngOfPixels,
  expectTerminalToContain,
  openDashboard,
  openSession,
  showTranscript,
  spawnSession,
  terminalText,
  typeLine,
} from './helpers'

/**
 * Composer からの指示送信の通し確認（設計§4/§6）。
 *
 * ブラウザの入力欄 → WebSocket（`send_input`）→ core → PTY、という経路がつながって
 * いることを確かめる。相手は擬似 claude なので**バイトが届いたこと**までが範囲で、
 * 「複数行が本物の TUI で1つの指示として解釈されるか」は実 CLI テスト
 * （`server/crates/core/tests/real_cli.rs`）が担う。擬似 claude は TUI ではなく、
 * bracketed paste を解釈しないため、ここで確かめても意味が無い。
 */

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

test('入力欄から送った指示が PTY まで届く', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await page.getByTestId('composer-input').fill('こんにちは')
  // 送信は Ctrl+Enter（端末と同じ割り当て。`lib/keys.ts`）
  await page.keyboard.press('Control+Enter')

  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  // 送ったら入力欄は空に戻る（同じ指示を二重に送る事故を防ぐ）
  await expect(page.getByTestId('composer-input')).toHaveValue('')
})

test('スラッシュコマンドも加工せずそのまま届く', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await page.getByTestId('composer-input').fill('/status')
  await page.keyboard.press('Control+Enter')

  await expectTerminalToContain(page, '[fake-claude] received: /status')
})

test('複数行の指示は bracketed paste で包まれて届く', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  const input = page.getByTestId('composer-input')
  await input.fill('1行目')
  // **素の Enter は送信ではなく改行**。ここで送信されていれば入力欄は空になるので、
  // 次の検査がそのまま「Enter で送らない」ことの回帰になる
  await page.keyboard.press('Enter')
  await page.keyboard.type('2行目')
  await expect(input).toHaveValue('1行目\n2行目')

  await page.keyboard.press('Control+Enter')

  // 貼り付けの開始記号が端末まで届いていれば、サーバが包んだことが分かる。
  // 包まないと1行目だけが確定してしまう
  await expectTerminalToContain(page, '[200~1行目')
  await expectTerminalToContain(page, '2行目')
})

test('長い指示を書いても、入力欄は画面の4割で止まり、中でスクロールする', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  const input = page.getByTestId('composer-input')
  await input.fill(Array.from({ length: 40 }, (_, i) => `${i + 1}行目`).join('\n'))

  const 測る = () =>
    input.evaluate((el) => ({
      高さ: el.getBoundingClientRect().height,
      上: el.getBoundingClientRect().top,
      中身: el.scrollHeight,
      見える: el.clientHeight,
    }))
  await expect.poll(async () => (await 測る()).高さ).toBeLessThanOrEqual(720 * 0.4 + 1)
  const 測った = await 測る()
  expect(測った.上).toBeGreaterThan(0)
  expect(測った.中身).toBeGreaterThan(測った.見える)
  await expect(page.getByTestId('composer-send')).toBeInViewport()
})

test('Esc は入力欄の箱の外に離れて、1行の箱と同じ高さで並び、箱が伸びても下の縁がそろう', async ({ page }) => {
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  const 測る = async () => {
    const esc = (await page.getByTestId('esc-key').boundingBox())!
    const 箱 = (await page.getByTestId('composer-box').boundingBox())!
    return { esc, 箱 }
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await page.getByTestId('composer-input').fill('')
    const 空 = await 測る()
    expect(空.箱.x - (空.esc.x + 空.esc.width), `幅 ${width}：間が空いている`).toBeGreaterThanOrEqual(6)
    expect(Math.abs(空.esc.height - 空.箱.height), `幅 ${width}：高さが同じ`).toBeLessThan(0.6)
    expect(Math.abs(空.esc.y - 空.箱.y), `幅 ${width}：上の縁が同じ`).toBeLessThan(0.6)
    await page.getByTestId('composer-input').fill('1\n2\n3\n4')
    const 伸びた = await 測る()
    expect(伸びた.箱.height).toBeGreaterThan(空.箱.height + 40)
    expect(Math.abs(伸びた.esc.y + 伸びた.esc.height - 伸びた.箱.y - 伸びた.箱.height), `幅 ${width}：下の縁が同じ`).toBeLessThan(0.6)
  }
})

test('高い窓でも、入力欄は15行で止まり、16行目からは中でスクロールする', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 })
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  const input = page.getByTestId('composer-input')
  const 測る = async (行: number) => {
    await input.fill(Array.from({ length: 行 }, (_, i) => `${i + 1}行目`).join('\n'))
    return input.evaluate((el) => {
      const 形 = getComputedStyle(el)
      const 中 = el.clientHeight - parseFloat(形.paddingTop) - parseFloat(形.paddingBottom)
      return { 行: 中 / parseFloat(形.lineHeight), 溢れ: el.scrollHeight - el.clientHeight }
    })
  }
  expect(await 測る(15)).toEqual({ 行: 15, 溢れ: 0 })
  expect(await 測る(16)).toEqual({ 行: 15, 溢れ: 20 })
  expect((await 測る(60)).行).toBe(15)
})

test('終了したセッションでは指示を送れない', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // **ボタンでは作れなくなった。** 「終了」を押すとカードごと一覧から外れるので
  // （帯の設計§5）、`ended` のまま残るカードは**こちらが頼んでいない終わり方**を
  // したものだけになる。擬似 claude は入力行 `exit` で自分から終わるので、それで作る
  await typeLine(page, 'exit')
  await expect(page.getByTestId('session-view')).toHaveAttribute(
    'data-status',
    'ended',
    { timeout: 20_000 },
  )
  // 残ったカードは「スリープ」と出る（設計§6）
  await expect(page.getByTestId('session-view')).toContainText('スリープ')
  await expect(page.getByTestId('composer-input')).toBeDisabled()
})

/**
 * 画像を添付して送ると、履歴に画像の行が出ること（画像添付 テスト計画フェーズ6）。
 *
 * **ここが「端から端まで」の唯一の場所である。** ブラウザで付ける → REST で PC へ置く
 * → 本文へパスを混ぜて PTY へ書く → 印を待って確定する → claude が JSONL を書く
 * → パーサが相棒レコードから置き場所を取る → 画面に絵が出る、という鎖の全部が
 * ここでしか一度に通らない。
 */
test('添付した画像が、送った文と同じ吹き出しの中に出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImage(page)
  // 送信を押すまではブラウザの中にしかない（設計§2）
  await expect(page.getByTestId('composer-attachments')).toBeVisible()

  await page.getByTestId('composer-input').fill('これを見て')
  await page.keyboard.press('Control+Enter')

  // 送れたら添付の列は畳まれる
  await expect(page.getByTestId('composer-attachments')).toBeHidden()
  await expectTerminalToContain(page, '[fake-claude] received: これを見て')

  // 履歴に画像の行（正方形の札）が出ること。**絵そのものは生ファイルの口から
  // 取り返す**ので、ここで見るのは「行が出たか」まで（2026-12-07 の要望58で
  // 「画像」の文字は消し、要望64で正方形の札にした）
  await showTranscript(page)
  await expect(page.getByTestId('transcript-image').first()).toBeVisible({ timeout: 30_000 })
  // **送った文と同じ吹き出しの中に出る**（外の別の行にしない）
  await expect(page.getByTestId('user-bubble').getByTestId('transcript-image')).toHaveCount(1)
  await expect(page.locator('[data-testid="transcript-row"][data-kind^="image"]')).toHaveCount(0)
})

test('付けてから外すと、添付なしの送信になる', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImage(page)
  await page.getByTestId('composer-attachment-remove').first().click()
  await expect(page.getByTestId('composer-attachments')).toBeHidden()

  await page.getByTestId('composer-input').fill('添付なし')
  await page.keyboard.press('Control+Enter')

  await expectTerminalToContain(page, '[fake-claude] received: 添付なし')
  // 外したものが運ばれていないこと＝印が出ていないこと
  const text = await terminalText(page)
  expect(text).not.toContain('[Image #')
})

test('2枚付けると、2枚とも履歴に出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImage(page, 'one.png')
  await attachImage(page, 'two.png')
  await expect(page.getByTestId('composer-attachment-remove')).toHaveCount(2)

  await page.getByTestId('composer-input').fill('2枚見て')
  await page.keyboard.press('Control+Enter')

  // **印で見る。本文で見ない。**
  //
  // 端末は120桁で折り返すので、**本文の後ろに続く長いパスが行を割る**——実際に
  // `received: 2` と `枚見て` に割れて、素直な部分一致では当たらなかった。印は短く、
  // 割れる余地が無い。しかも `[Image #2]` が出たこと自体が「2枚ぶん揃うまで
  // 確定しなかった」ことの証明になる（設計§7-1）
  await expectTerminalToContain(page, '[Image #2]')

  await showTranscript(page)
  await expect(page.getByTestId('transcript-image')).toHaveCount(2, { timeout: 30_000 })

  // **押すと、画面いっぱいの窓が開く**（2026-12-07 の要望64・レビュー第1回）。
  // 履歴の行は仮想化で `transform` を持つので、窓を `body` へ出していないと
  // 行の箱を基準にした細い帯になる——jsdom では分からない
  await page.getByTestId('transcript-image').first().click()
  const 窓 = page.getByTestId('transcript-image-preview')
  await expect(窓).toBeVisible()
  const 枠 = (await 窓.boundingBox())!
  const 画面 = page.viewportSize()!
  expect(枠.width, '窓は広い（行の幅に閉じ込められていない）').toBeGreaterThan(600)
  expect(枠.height).toBeGreaterThan(400)
  // **画面の真ん中に出る**（行の箱が基準なら、横の位置がずれる）
  expect(Math.abs(枠.x + 枠.width / 2 - 画面.width / 2)).toBeLessThan(8)
  await page.getByTestId('transcript-image-preview-close').click()
  await expect(窓).toHaveCount(0)
})

/**
 * 2 MiB を超える画像が、本物のサーバの受け口を通って届くこと
 * （`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
 *
 * サーバの部品（axum）は本文の上限を書かないと 2 MiB で切る。今までここは「8 MiB を超える
 * 画像を画面が断る」しか見ておらず、2〜8 MiB の画像が受け口で英語のまま断られていることに
 * 気づけなかった。**画面の上限の内側で、サーバの壁の外側**の大きさで通す。
 */
test('2 MiB を超える画像（3 MiB）も、本物のサーバを通って届く', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImageOfSize(page, 3 * 1024 * 1024)
  await expect(page.getByTestId('composer-attachments')).toBeVisible()

  await page.getByTestId('composer-input').fill('大きい画像を見て')
  await page.keyboard.press('Control+Enter')

  // 送れたら添付の列は畳まれる。**断られたら列も赤字も残る**ので、ここで落ちる
  await expect(page.getByTestId('composer-attachments')).toBeHidden()
  await expectTerminalToContain(page, '[Image #')
  await expectTerminalToContain(page, '[fake-claude] received: 大きい画像を見て')
})

test('上限ちょうど（10 MiB）の画像も届く', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImageOfSize(page, 10 * 1024 * 1024)
  await expect(page.getByTestId('composer-attachments')).toBeVisible()

  await page.getByTestId('composer-input').fill('上限の画像を見て')
  await page.keyboard.press('Control+Enter')

  await expect(page.getByTestId('composer-attachments')).toBeHidden()
  await expectTerminalToContain(page, '[Image #')
  await expectTerminalToContain(page, '[fake-claude] received: 上限の画像を見て')
})

test('大きすぎる画像は、運ぶ前に断られて理由が出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // 上限は 10 MiB（設計§8-1。2026-11-29 に 8 MiB から広げた）。**運ばせてから断らない**ので、ここで止まる
  await page
    .getByTestId('composer-file')
    .setInputFiles({
      name: 'huge.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    })

  await expect(page.getByTestId('composer-trouble')).toContainText('10 MB まで')
  await expect(page.getByTestId('composer-trouble')).toContainText('ターミナル')
  // 断られたものは列に並ばない
  await expect(page.getByTestId('composer-attachments')).toBeHidden()
})

/**
 * 入力欄から送る画像の上限を設定で変えられること（追加要件）。
 *
 * 上限はサーバ全体の1つの値で、E2E は1つのサーバを spec の順に共有する。途中で落ちて
 * 20 MB が残ると後の spec が巻き込まれるので、必ず既定へ戻す（`file-large.spec.ts` と同じ作法）。
 */
test.describe('入力欄から送る画像の上限', () => {
  test.afterEach(async ({ page }) => {
    const 戻した = await page.request.put('/api/settings', {
      data: { image_upload_max_bytes: 'default' },
    })
    expect(戻した.ok()).toBe(true)
  })

  test('既定の 10 MB を超える画像は、付けた時点で断られ、設定で上げられることが出る', async ({
    page,
  }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await attachImageOfSize(page, 15 * 1024 * 1024)

    await expect(page.getByTestId('composer-trouble')).toContainText('10 MB まで')
    await expect(page.getByTestId('composer-trouble')).toContainText(
      '100 MB まで上げられます',
    )
    await expect(page.getByTestId('composer-attachments')).toBeHidden()
  })

  test('設定で 20 MB に上げると、15 MiB の画像が本物のサーバを通って届く', async ({
    page,
  }) => {
    await page.goto('/settings')
    await expect(page.getByTestId('image-upload-limit-select')).toBeVisible()

    const 保存 = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/settings') &&
        response.request().method() === 'PUT',
    )
    await page
      .getByTestId('image-upload-limit-select')
      .selectOption(String(20 * 1024 * 1024))
    expect((await 保存).status()).toBe(200)
    await expect(page.getByTestId('image-upload-limit-select')).toHaveValue(
      String(20 * 1024 * 1024),
    )

    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await attachImageOfSize(page, 15 * 1024 * 1024)
    await expect(page.getByTestId('composer-attachments')).toBeVisible()

    await page.getByTestId('composer-input').fill('上げた上限の画像を見て')
    await page.keyboard.press('Control+Enter')

    await expect(page.getByTestId('composer-attachments')).toBeHidden()
    await expectTerminalToContain(page, '[Image #')
    await expectTerminalToContain(
      page,
      '[fake-claude] received: 上げた上限の画像を見て',
    )
  })

  test('縦横 16384 画素の画像は、置く前に画素数で断られる', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await attachPngOfPixels(page, 16384, 16384)
    await expect(page.getByTestId('composer-attachments')).toBeVisible()

    await page.getByTestId('composer-input').fill('大きな画素の画像')
    await page.keyboard.press('Control+Enter')

    const trouble = page.getByTestId('composer-trouble')
    await expect(trouble).toContainText('16384×16384')
    await expect(trouble).toContainText('画素')
  })
})
