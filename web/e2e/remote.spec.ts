import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  archiveAll,
  attachImage,
  attachImageOfSize,
  dequeue,
  enqueue,
  expectTerminalToContain,
  fireHook,
  keyPayload,
  openDashboard,
  openSession,
  scrollTerminalToBottom,
  setTerminalView,
  showTranscript,
  spawnSession,
  swipeTerminal,
  takeSentFrames,
  terminalScroll,
  typeLine,
  watchSentFrames,
  WORK_DIR,
  絵文字のセル,
  フォルダを展開した状態にする,
} from './helpers'

/**
 * セルフホスト構成の通し確認（セルフホスト化設計§7、テスト計画フェーズ4）。
 *
 * # ローカルモードの E2E とどこが違うのか
 *
 * 画面に映るものは同じでも、届き方がまったく違う。
 *
 * ```text
 * ローカル : PTY の生バイト ────────────────────▶ xterm.js
 * リモート : PTY の生バイト → vt100 → 画面/差分 → 種別を移し替え → xterm.js
 * ```
 *
 * 後者は**この構成でしか通らない**。フェーズ3 では「一覧に出ているカードを開いた瞬間に
 * 見つかりませんと言われる」という不具合を、動くかどうかのテストでは1つも捕まえられず、
 * 実物を見て初めて気づいた。同じ形の見落としを塞ぐのがここの役目にあたる。
 *
 * # 何を確かめれば「無改修」が言えるのか
 *
 * ブラウザ側のコード（`TerminalPane` / `frame.ts`）はセルフホスト化で1行も変えていない。
 * つまり **0x03＝作り直して書く／0x01＝書き足す** という既存の意味論のまま画面が出れば、
 * サーバの移し替え（0x04→0x03 / 0x05→0x01）が正しかったことになる。
 */

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

test('別の PC のセッションを起こして画面が出る', async ({ page }) => {
  await openDashboard(page)

  // 起動の指示は A2S を渡り、CardId は PC 側で採番される（設計§5-2）
  const tile = await spawnSession(page)

  // 画面はセッションホスト内の端末エミュレータが作ったもの。**生バイトは1バイトも
  // ブラウザまで来ていない**（要件5-2）
  await openSession(page, tile)

  // キー入力は逆向きに渡り、返ってきた応答は次の画面に映る
  await typeLine(page, 'リモートから')
  await expectTerminalToContain(page, '[fake-claude] received: リモートから')
})

test('別の PC のセッションでも、✅ は幅2のセルで置かれ次の字に被らない', async ({ page }) => {
  // 画面はセッションホストの vt100 が作った全画面・差分で届く。vt100 は ✅ を幅2で数えるので、
  // ブラウザの xterm が幅1のままだと**桁が1つずれ**、次の字が絵文字に被る。表を Unicode 11 に
  // 切り替えると、vt100 と同じ幅で数える
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, '対象照合 ✅完了')
  await expectTerminalToContain(page, '[fake-claude] received: 対象照合 ✅完了')

  await expect
    .poll(async () => (await 絵文字のセル(page, '✅')).length, {
      message: '画面に ✅ のセルが現れること',
    })
    .toBeGreaterThanOrEqual(1)
  for (const 一つ of await 絵文字のセル(page, '✅')) {
    expect(一つ).toMatchObject({ 幅: 2, 次のセルの幅: 0, 二桁先の文字: '完' })
  }
})

test('更新間隔がヘッダに出る', async ({ page }) => {
  // 別の PC の画面は、何もしていない間は間隔をあけて届く（設計§11-3）。
  // 数字が無いと「相手が止まっている」と「間引かれているだけ」が区別できない
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await expect(page.getByTestId('screen-interval')).toBeVisible()
  await expect(page.getByTestId('screen-interval')).toContainText('更新間隔')
})

test('画面の更新間隔に 0.3秒 を選べて、選んだ値が効く', async ({ page }) => {
  // 要件：選択肢は 0.05秒 と 1秒 の間が20倍空いていた。**この欄はリモート構成にしか
  // 無い**（ローカルには画面配信そのものが無い）ので、画面から確かめられるのはここだけ
  await openDashboard(page)
  await page.getByTestId('settings-link').click()

  const select = page.getByTestId('screen-interval-select')
  await expect(select).toHaveValue('20000')

  try {
    await select.selectOption('300')
    // 保存はサーバ往復。**確定を待たずに開き直すと、何を確かめたのか分からなくなる**
    await expect(select).toHaveValue('300')

    await page.reload()
    await expect(page.getByTestId('screen-interval-select')).toHaveValue('300')

    // 選んだ値はセッション画面にも出る。ここの数字が「相手が止まっている」と
    // 「間引かれているだけ」を見分ける唯一の手掛かりになる
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    await expect(page.getByTestId('screen-interval')).toContainText(
      '更新間隔 0.3秒',
    )
  } finally {
    // **設定は次のテストへ残る**（E2E は1つのサーバを共有している）。断言が落ちても
    // 戻すために finally へ置く——戻し損ねると、後続が別の周期で走ることになる
    await openDashboard(page)
    await page.getByTestId('settings-link').click()
    await page.getByTestId('screen-interval-select').selectOption('20000')
    await expect(page.getByTestId('screen-interval-select')).toHaveValue('20000')
  }
})

test('端末を閉じても一覧と履歴は動き続ける', async ({ page }) => {
  // 画面の配信を止めても、状態と履歴は別の経路（フック・batch+ack）で流れ続ける。
  // 要件5-5 が名指しで求めている「更新間隔が効くのは画面だけ」の確認にあたる
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // 構造化ビューへ戻す＝ターミナルの購読を続けたまま、画面を見ていない状態
  await setTerminalView(page, false)
  await expect(page.getByTestId('session-view')).toHaveAttribute(
    'data-view',
    'transcript',
  )

  // 指示は画面配信と無関係に届く（送信は Ctrl+Enter）
  await page.getByTestId('composer-input').fill('画面を見ていなくても届く')
  await page.keyboard.press('Control+Enter')

  await setTerminalView(page, true)
  await expectTerminalToContain(
    page,
    '[fake-claude] received: 画面を見ていなくても届く',
  )
})

/**
 * タッチで遡る（テスト計画フェーズ4「リモート経路」）。
 *
 * ローカルと同じ操作でも、**xterm へ入るものが違う**——こちらはセッションホストの
 * 端末エミュレータが作った画面のエスケープ列である。だから片方だけでは片方が分からない。
 */
test.describe('タッチで遡る', () => {
  test.use({ hasTouch: true })

  /**
   * 遡れる中身を持った状態にして返す。
   *
   * **フェーズ8 で前提が変わった。** それまでは「差分が届いている間は1行も積まれず、
   * 全画面フレームが届いた瞬間だけ一度に入る」だったので、ここでわざと画面の大きさを
   * 変えて全画面フレームを起こしていた。いまは**流れたぶんが差分と一緒に運ばれる**ので、
   * 吐かせるだけで遡れるようになる（設計§13）。
   *
   * 大きさを変える手は**残さない**。あれを挟むと、運ぶ経路が壊れていても通ってしまう。
   */
  async function scrollbackLoaded(page: Page) {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    await typeLine(page, 'flood 200000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')

    await expect
      .poll(async () => (await terminalScroll(page)).baseY, {
        message: '流したぶんが遡れるようになること',
        timeout: 30_000,
      })
      .toBeGreaterThan(0)

    await scrollTerminalToBottom(page)
    return terminalScroll(page)
  }

  test('別の PC の画面でも、なぞって遡れる', async ({ page }) => {
    const bottom = await scrollbackLoaded(page)

    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })

    const after = await terminalScroll(page)
    expect(after.viewportY).toBeLessThan(bottom.viewportY)
  })

  test('画面が作り直されても、遡っていた位置が保たれる', async ({ page }) => {
    await scrollbackLoaded(page)
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })

    const scrolled = await terminalScroll(page)
    expect(scrolled.baseY - scrolled.viewportY).toBeGreaterThan(0)

    // **作り直しが済むまで待ってから測る。** ここを待たずに「遡ったままか」を
    // 見ると、届く前の値で通ってしまう（実際にそう書いて空振りさせた）。
    // 数えているのは**書き終えた**全画面フレームなので、戻す処理まで済んでいる
    const status = page.getByTestId('terminal-status')
    const before = Number(await status.getAttribute('data-snapshots'))

    // **契機は「遡り行数の変更」にした**（設計§7）。
    //
    // 以前は画面の大きさを変えて全画面フレームを起こしていたが、桁行を固定した
    // 工事（`TerminalPane` の `TERMINAL_GRID`）で**ブラウザはリサイズを送らなくなった**
    // ので、あの手はもう効かない。代わりに製品の実経路を使う——設定の変更が
    // `SetIntervals` として PC へ届き、端末を作り直して全画面フレームが飛ぶ。
    //
    // **別のページから変える。** この画面を離れると端末ごと作り直され、遡っていた
    // 位置が消えて、何を確かめたのか分からなくなる。
    //
    // **増やす向きにする。** 減らすと作り直しで遡れる量そのものが縮み、「残っているのに
    // 0」という揺れるテストになる。
    const settings = await page.context().newPage()
    await settings.goto('/settings')
    const input = settings.getByTestId('scrollback-lines-input')
    // **戻す値は画面から読む。** 直に `1000` と書くと、既定が動いた日から嘘になる
    const 元の行数 = await input.inputValue()

    // **`finally` を使わない。** `finally` の中で投げると本体の例外を上書きしてしまい
    // （`no-unsafe-finally`）、本来の失敗が消える。本体の失敗を**投げずに受け止めて**
    // おけば、戻す処理は必ず通り、投げる順番もこちらで決められる
    let 本体の失敗: unknown
    try {
      await input.fill('2000')
      await input.press('Enter')

      await expect
        .poll(async () => Number(await status.getAttribute('data-snapshots')), {
          message: '画面が作り直されること',
          timeout: 30_000,
        })
        .toBeGreaterThan(before)

      // **控えて戻していなければ、ここで下端へ飛んでいる**（設計§9）
      const after = await terminalScroll(page)
      expect(after.baseY - after.viewportY).toBeGreaterThan(0)
    } catch (error) {
      本体の失敗 = error
    }

    // **設定は次の検査へ残る**（E2E は1台のサーバを共有している）。**元の値へ戻し、
    // 戻ったことを断言してから閉じる**——`press` は要求を投げるだけなので、待たずに
    // 閉じると往復ごと中断されうる
    let 戻せなかった: unknown
    try {
      await input.fill(元の行数)
      await input.press('Enter')
      // 保存はサーバ往復。**読み込み直して初めて「効いた」と言える**——入力欄は
      // 打った値をそのまま映すので、画面の値だけでは往復の証拠にならない
      await settings.reload()
      await expect(settings.getByTestId('scrollback-lines-input')).toHaveValue(元の行数)
    } catch (error) {
      戻せなかった = error
    }
    await settings.close()

    // **本来の失敗が先。** 戻し損ねも黙らせない（後続の検査が別の行数で走るため）
    if (本体の失敗 !== undefined) {
      throw 本体の失敗
    }
    if (戻せなかった !== undefined) {
      throw 戻せなかった
    }
  })
})

/**
 * 遡る中身が運ばれること（テスト計画フェーズ6・設計§13）。
 *
 * # なぜ別の describe なのか
 *
 * 上の2本は**測る前にわざと全画面フレームを起こしている**（`scrollbackLoaded()`）。
 * 開き直せば遡る中身は一度に入るので、**運ぶ経路が壊れていても通る**。実際それで
 * 実機の症状を1つも捕まえられず、利用者が3本のセッションを並べて比べるまで
 * 原因が分からなかった。
 *
 * こちらは**開いたまま何もしない**。全画面フレームを起こさずに出力だけを流し、
 * そのあと遡れるかを見る。**リサイズを1回でも挟むと、この検査は意味を失う。**
 */
test.describe('遡る中身が運ばれる', () => {
  /** 開いた直後の全画面フレームが落ち着くまで待ち、その枚数を返す。 */
  async function settled(page: Page): Promise<number> {
    const status = page.getByTestId('terminal-status')
    await expect
      .poll(async () => Number(await status.getAttribute('data-snapshots')), {
        message: '開いた直後の全画面フレームが届くこと',
        timeout: 30_000,
      })
      .toBeGreaterThan(0)
    // 続けて届くぶんが落ち着くまで、値が動かなくなるのを待つ
    let last = -1
    await expect
      .poll(
        async () => {
          const now = Number(await status.getAttribute('data-snapshots'))
          const stable = now === last
          last = now
          return stable
        },
        { message: '全画面フレームが落ち着くこと', timeout: 30_000, intervals: [500] },
      )
      .toBe(true)
    return last
  }

  test('開きっぱなしで流れた行を、あとから遡れる', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    const status = page.getByTestId('terminal-status')
    const snapshots = await settled(page)
    const before = await terminalScroll(page)

    // **リサイズしない。** 画面の大きさを変えると全画面フレームが起きて、
    // そのとき遡る中身が一度に入る＝壊れていても通る
    await typeLine(page, 'flood 200000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')

    const after = await terminalScroll(page)
    // 落ちた場から数字が読めるようにしておく。**「遡れない」だけでは、
    // 運ばれていないのか測り方が悪いのかを切り分けられない**
    console.log(
      `[実測] 開いた直後 ${JSON.stringify(before)} → 流したあと ${JSON.stringify(after)}` +
        ` / 全画面フレーム ${snapshots} → ${await status.getAttribute('data-snapshots')}`,
    )

    // 開いた時点では遡る中身が無い＝**増えたぶんは、開きっぱなしの間に運ばれたもの**
    expect(before.baseY, '開いた時点では遡る中身が無いこと').toBe(0)
    expect(after.baseY, '流れた行がスクロールバックへ積まれていること').toBeGreaterThan(0)
  })

  /**
   * 1行ずつ流れる道（設計§13 の主の仕掛け）。
   *
   * 上のテストは一度に大量が流れるので、**見える範囲より多く流れた側**の受け皿
   * （全画面フレームへ倒す）を通る。こちらは**差分に流れたぶんを前置する**という
   * 主の仕掛けそのものを通すので、全画面フレームが**1枚も増えないこと**まで見る。
   */
  test('1行ずつ流れても、そのぶんだけ遡りが増える', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    // 画面を埋めてからでないと、行は流れ始めない（埋まるまでは下へ伸びるだけ）
    await typeLine(page, 'flood 20000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')
    const snapshots = await settled(page)
    const before = await terminalScroll(page)

    // **少しずつ流す。** 一度に画面ぶんより多く流すと、受け皿（全画面へ倒す）の
    // ほうを通ってしまい、主の仕掛けを一度も踏まない
    const status = page.getByTestId('terminal-status')
    const trail: string[] = []
    for (let round = 1; round <= 4; round += 1) {
      await typeLine(page, 'flood 600')
      await expectTerminalToContain(page, '[fake-claude] flood-end')
      const at = await terminalScroll(page)
      trail.push(`${round}:baseY=${at.baseY}/全画面=${await status.getAttribute('data-snapshots')}`)
    }
    console.log(`[実測] ${trail.join(' ')}`)

    const after = await terminalScroll(page)
    console.log(
      `[実測] 刻んで流す前 ${JSON.stringify(before)} → 後 ${JSON.stringify(after)}` +
        ` / 全画面フレーム ${snapshots} → ${await status.getAttribute('data-snapshots')}`,
    )

    // **主の仕掛けを通ったことの証拠。** 全画面フレームで運ばれたのなら、
    // このテストは受け皿のほうを見ていることになる
    expect(
      Number(await status.getAttribute('data-snapshots')),
      '全画面フレームに頼らずに運ばれていること',
    ).toBe(snapshots)
    expect(after.baseY, '刻んで流れたぶんだけ遡りが増えること').toBeGreaterThan(before.baseY)

    // **画面が壊れていないこと。** 前置した改行のぶん画面がずれると、
    // 遡りは増えても読めるものが出なくなる
    await expectTerminalToContain(page, '[fake-claude] flood-end')
  })
})

/**
 * 十字ボタン（ローカルイシュー「スマホで方向キーが要る場面に十字ボタンを出す」
 * テスト計画フェーズ5「リモート経路」）。
 *
 * # なぜローカルと別に見るのか
 *
 * **スマホが通るのはこちらだけ**である。しかも判定の材料が違う——ローカルの xterm へ
 * 入るのは擬似ターミナルの生バイトだが、こちらへ入るのは**セッションホストの端末
 * エミュレータが作った画面**である。同じ「選択待ち」を、別の字面から導くことになる。
 *
 * キーの向きも1段伸びる。ブラウザ → サーバ → セッションホスト → PTY と渡るので、
 * **`PtyInput` を通っていること**をここで確かめておく価値がある。
 */
test.describe('十字ボタン', () => {
  test.use({ hasTouch: true })

  test('別の PC の画面でも、出て・動いて・決まって・消える', async ({ page }) => {
    await watchSentFrames(page)
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await typeLine(page, 'こんにちは')
    await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
    await typeLine(page, '/model haiku')
    await expectTerminalToContain(page, 'Esc to cancel')

    // 出る
    await expect(page.getByTestId('dpad')).toBeVisible()

    // 動く（既定の「Yes, switch」から1つ下げる）
    await takeSentFrames(page)
    await page.getByTestId('dpad-下').click()
    await expectTerminalToContain(page, '❯ 2. No, go back')

    // **キーは `PtyInput` を通り、入力欄の経路を通らない。** あちらは本文から ESC を
    // 落とすので、通していたら矢印は黙って消える（設計§14）
    const sent = await takeSentFrames(page)
    expect(sent.sendInput, '入力欄の経路は1度も通らないこと').toBe(0)
    expect(keyPayload(sent.keys[0]), '下矢印の符号そのもの').toEqual([0x1b, 0x5b, 0x42])

    // 決まる
    await page.getByTestId('dpad-決定').click()
    await expectTerminalToContain(page, '[fake-claude] model-set: （取りやめ）')

    // 消える。**矢印を押したあとでも消えること**を見るのが要点——擬似 claude が
    // ダイアログを描き直さずに書き足していた頃は、前の1枚が画面に残って
    // 「閉じたのに選択待ちに見える」状態になっていた
    await expect(page.getByTestId('dpad')).toHaveCount(0)
  })
})

/**
 * 添付した画像が、**セッションホスト側のディスク**へ置かれて届くこと
 * （画像添付 テスト計画フェーズ6・設計§4）。
 *
 * # ローカルの E2E では確かめられない
 *
 * あちらは1プロセスなので、「サーバが自分で書いた」のか「PC へ渡してから書いた」のかを
 * 見分けられない。ここは**サーバとセッションホストが別プロセス**なので、届いた時点で
 * 経路が確定する——画像を読むのは PC 側で走っている claude であり、**その機械のディスクに
 * 実体が無ければ印は出ない**。
 *
 * つまり「履歴に画像の行が出た」ことが、そのまま
 * **REST → A2S（`WriteBlob`）→ PC のディスク → PTY → JSONL** の証明になる。
 */
test('添付した画像はセッションホストのディスクへ置かれて履歴に出る', async ({
  page,
}) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImage(page)
  await expect(page.getByTestId('composer-attachments')).toBeVisible()

  await page.getByTestId('composer-input').fill('リモートで見て')
  await page.keyboard.press('Control+Enter')

  // 印が出た＝PC 側の claude がディスクから実体を読めた
  await expectTerminalToContain(page, '[Image #')
  await expectTerminalToContain(page, '[fake-claude] received: リモートで見て')

  await showTranscript(page)
  await expect(page.getByTestId('transcript-image').first()).toBeVisible({ timeout: 30_000 })
})

/**
 * 画像1枚の上限ちょうど（10 MiB）が、リモート経路の線を通って PC のディスクへ届くこと
 * （`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
 *
 * 線の上では base64 で約 13.3 MiB の1通になり、WebSocket の1フレームの上限 16 MiB の内側を
 * 通ることの実測になる（受け取る側は 16 MiB を超えると無言で接続を切る）。
 */
test('上限ちょうど（10 MiB）の画像も、セッションホストのディスクへ届く', async ({
  page,
}) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await attachImageOfSize(page, 10 * 1024 * 1024)
  await expect(page.getByTestId('composer-attachments')).toBeVisible()

  await page.getByTestId('composer-input').fill('リモートで大きい画像を見て')
  await page.keyboard.press('Control+Enter')

  await expectTerminalToContain(page, '[Image #')
  await expectTerminalToContain(page, 'received:')
})

/**
 * サーバを介す構成では、画像の上限は 10 MB より上げられないこと（追加要件）。
 *
 * サーバと PC の間の WebSocket は1フレーム 16 MiB が壁で、超えると無言で接続が切れる。
 * 選べるのに効かない、を作らないために、設定画面の選択肢は 10 MB だけにし、理由を一言出す。
 * サーバへ直に 20 MB を送っても 400 で断られる。
 */
test('サーバを介す構成では、画像の上限は 10 MB より上げられないと設定画面に出る', async ({
  page,
}) => {
  await openDashboard(page)
  await page.getByTestId('settings-link').click()
  await expect(page.getByTestId('image-upload-limit-via-server')).toContainText(
    '10 MB より上げられません',
  )
  await expect(
    page.getByTestId('image-upload-limit-select').locator('option'),
  ).toHaveCount(1)

  try {
    const 上げる = await page.request.put('/api/settings', {
      data: { image_upload_max_bytes: 20 * 1024 * 1024 },
    })
    expect(上げる.status()).toBe(400)
    expect(await 上げる.text()).toContain('サーバを介す構成では')
  } finally {
    // この試験は値を書き換えないはずだが、念のため既定へ戻す（サーバは spec で共有）
    const 戻す = await page.request.put('/api/settings', {
      data: { image_upload_max_bytes: 'default' },
    })
    expect(戻す.ok()).toBe(true)
  }
})

/**
 * 待っている指示が、リモート経路でも同じに見えること
 * （作業中に送った追加メッセージ テスト計画フェーズ5）。
 *
 * **ローカルモードでは通らない道がある。** こちらはサーバとセッションホストの2プロセスを
 * 本当に起こすので、履歴は PC 側で読まれ、束ねられ、ack を経てサーバへ渡り、そこから
 * ブラウザへ配られる。要件の「リモート経路でも同じに見える」はここでしか確かめられない。
 *
 * **ack は「欠落より重複を選ぶ」側**なので、畳んだ知らせが二重に届くことがある。
 * 同じ ID の upsert なので吸収されるはずで、それが崩れていれば行が増える。
 */
test('待っている指示が、リモート経路でも出て消える', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await fireHook(page, 'SessionStart')
  await enqueue(page, 'リモートでも待つ')

  await showTranscript(page)
  const 待ち = page.locator('[data-testid="transcript-row"][data-kind="queued_message"]')
  await expect(待ち).toHaveCount(1, { timeout: 30_000 })
  await expect(page.getByText('リモートでも待つ').first()).toBeVisible({ timeout: 30_000 })
  // **見え方もリモートで同じ**（設計§7-1・2026-09-05）。器は利用者の発言と同じ吹き出しで、
  // 待ちであることは印1つで名乗る——「待機中」という語は出さない
  await expect(待ち.getByTestId('user-bubble')).toHaveAttribute('data-queued', 'true', {
    timeout: 30_000,
  })

  await setTerminalView(page, true)
  await dequeue(page)

  await showTranscript(page)
  await expect(待ち).toHaveCount(0, { timeout: 30_000 })
})

test('枝分かれは、リモート経路でも通って札が届く', async ({ page }) => {
  // **ここでしか見られないのは「枝の印」である**（ブランチ設計§5-2）。
  // `branched_from` は A2S を渡ってサーバでかぶせ直される欄で、**ローカルモードでは
  // その経路を1バイトも通らない**。段取りそのもの（押す → `/branch` → IDの張り替え →
  // 呼び戻し → 並べ替え）は `branch.spec.ts` が見ているので、こちらは**運ばれ方**を見る。
  await openDashboard(page)
  const tile = await spawnSession(page)
  const cardId = await tile.getAttribute('data-card-id')

  // **枠の宛先は一覧に居るうちに控える。** セッション専用画面には枠が描かれていない
  const group = page.getByTestId('project-group').first()
  const host = (await group.getAttribute('data-host')) ?? ''
  const project = (await group.getAttribute('data-project')) ?? ''

  // 入力待ちへ倒す。**1ターンも会話していない席は押せない**（ブランチ設計§3-4）
  await openSession(page, tile)
  await fireHook(page, 'Stop', '{"last_assistant_message":"はい"}')

  await page.goto(`/p/${encodeURIComponent(host)}/${encodeURIComponent(project)}`)
  const ボタン = page.getByTestId('branch-card')
  await expect(ボタン).toBeEnabled({ timeout: 30_000 })
  await ボタン.click()

  // 段取りが終わると区画が2つになる（枝＋呼び戻した元）
  await expect(page.getByTestId('session-view')).toHaveCount(2, { timeout: 60_000 })
  // **元がその場に残り、枝がその1つ右隣**（§3-3）
  const 並び = page.getByTestId('session-view')
  await expect(並び.nth(1)).toHaveAttribute('data-card-id', cardId ?? '')

  // **札が出れば、欄が A2S を渡って届いている。** 出なければ運び忘れである
  await expect(並び.nth(1).getByTestId('branch-badge')).toBeVisible()
  await expect(並び.nth(0).getByTestId('branch-badge')).toHaveCount(0)
})

test('サーバモードでは既定が 3 MB で、5 MB 以上に上げると警告が1段出る', async ({
  page,
}) => {
  // ファイル閲覧の上限（ファイル閲覧の上限を設定から変え、大きいものは流し読みする
  // テスト計画フェーズ6「E2E（サーバモード）」）
  const MIB = 1024 * 1024
  await openDashboard(page)

  // **このアカウントは `scripts/e2e-remote` が `POST /api/setup` で作る最初の管理者。**
  // 管理者でなければ選べない側（`file-view-limit-readonly`）を見ることになるので、前提を
  // 先に固定する。管理者でない人の振る舞いは画面の単体試験と `core/tests/auth.rs` が見る
  const me = (await (await page.request.get('/api/me')).json()) as {
    is_admin?: boolean
  }
  expect(me.is_admin, 'E2E のアカウントが管理者であること').toBe(true)

  await page.getByTestId('settings-link').click()
  const select = page.getByTestId('file-view-limit-select')
  await expect(select).toHaveValue(String(3 * MIB))
  await expect(select.locator('option', { hasText: '・既定' })).toHaveText(
    '3 MB（3,145,728 バイト）・既定',
  )
  await expect(page.getByTestId('file-view-limit-via-server')).toContainText(
    '既定は 3 MB です',
  )

  let 保存した回数 = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/settings') && request.method() === 'PUT') {
      保存した回数 += 1
    }
  })

  try {
    await select.selectOption(String(10 * MIB))
    const 窓 = page.getByTestId('file-view-limit-confirm')
    await expect(窓).toBeVisible()
    await expect(窓).toHaveAttribute('data-step', 'server')
    // 1段だけ（`remote-server.toml` の `metered_cloud = "no"`）
    await expect(page.getByTestId('file-view-limit-confirm-go')).toHaveText('変える')

    await page.getByTestId('file-view-limit-confirm-cancel').click()
    await expect(窓).toHaveCount(0)
    await expect(select).toHaveValue(String(3 * MIB))
    expect(保存した回数, 'やめたら保存しないこと').toBe(0)

    await select.selectOption(String(10 * MIB))
    const 保存 = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/settings') &&
        response.request().method() === 'PUT',
    )
    await page.getByTestId('file-view-limit-confirm-go').click()
    expect((await 保存).status()).toBe(200)
    await expect(select).toHaveValue(String(10 * MIB))

    await page.reload()
    await expect(page.getByTestId('file-view-limit-select')).toHaveValue(
      String(10 * MIB),
    )
  } finally {
    // **設定は次のテストへ残る**（E2E は1つのサーバを共有している）。断言が落ちても戻す
    const 戻した = await page.request.put('/api/settings', {
      data: { file_view_max_bytes: 'default' },
    })
    expect(戻した.ok()).toBe(true)
  }
})

/**
 * 大きいファイル（ファイル閲覧の上限を設定から変え、大きいものは流し読みする
 * テスト計画フェーズ7「E2E（サーバモード）」）。
 *
 * **サーバを介すと、中身は PC（セッションホスト）→ サーバ → ブラウザと渡る。** 3 MB を超える
 * ファイルが JSON で先頭の窓だけ届き、続きは窓読み（A2S の `ReadFileRange`）で1枚ずつ
 * 往復することを、この構成でだけ確かめられる。
 */
test.describe('大きいファイル（サーバモード）', () => {
  const MIB = 1024 * 1024
  const GIB = 1024 * MIB
  let projectDir = ''

  test.beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-remote-large-'))
    // 4 GiB の疎なファイル（先頭と末尾だけに字。間は書かないのでディスクを食わない）
    const fd = fs.openSync(path.join(projectDir, 'big.log'), 'w')
    try {
      const head = Buffer.from(
        Array.from({ length: 44_000 }, (_, i) => `head line ${String(i + 1).padStart(6, '0')} あいうえおかきくけこさしすせそ\n`).join(''),
        'utf8',
      )
      const tail = Buffer.from(
        Array.from({ length: 44_000 }, (_, i) => `tail line ${String(i + 1).padStart(6, '0')} たちつてとなにぬねのはひふへほ\n`).join('') + '末尾の印\n',
        'utf8',
      )
      fs.writeSync(fd, head, 0, head.length, 0)
      fs.ftruncateSync(fd, 4 * GIB)
      fs.writeSync(fd, tail, 0, tail.length, 4 * GIB - tail.length)
    } finally {
      fs.closeSync(fd)
    }
  })

  test.afterEach(async ({ page }) => {
    // **上限はサーバ全体の値で、後の spec（`account.spec.ts` も chromium-remote）が同じサーバを
    // 使う。** 10 GB のまま残すと、そちらが大きい上限で動いてしまうので、落ちても必ず戻す
    const 戻した = await page.request.put('/api/settings', {
      data: { file_view_max_bytes: 'default' },
    })
    expect(戻した.ok()).toBe(true)
  })

  test.afterAll(() => {
    if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true })
  })

  test('PC 経由の窓読みで末尾まで辿れる（JSON は先頭の窓だけを運ぶ）', async ({ page }) => {
    await openDashboard(page)
    const me = (await (await page.request.get('/api/me')).json()) as { is_admin?: boolean }
    expect(me.is_admin, 'E2E のアカウントが管理者であること').toBe(true)
    // 警告は画面の確認の窓が受け持つので、サーバは求めない（画面の警告はフェーズ6の試験が見る）
    const 変えた = await page.request.put('/api/settings', { data: { file_view_max_bytes: 10 * GIB } })
    expect(変えた.ok()).toBe(true)

    const tile = await spawnSession(page, projectDir)
    await openSession(page, tile)
    // 開け閉めのボタンは「開いた状態にする」（覚えていた状態で開いていれば、押すと畳む）
    const toggle = page.getByTestId('project-files-toggle')
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const panel = page.getByTestId('project-files-panel')

    // **big.log の答えだけを待つ。** 同じ口は統計や候補の小さい JSON の読みにも使われる
    const 答え = page.waitForResponse(
      (response) =>
        response.url().includes('/file?path=') &&
        response.url().includes('big.log') &&
        !response.url().includes('as='),
    )
    await panel.getByTestId('folder-entry').filter({ hasText: 'big.log' }).click()
    const body = (await (await 答え).json()) as { truncated?: boolean; text?: string; bytes?: number }
    expect(body.truncated, '3 MB を超えるファイルは先頭の窓だけが届くこと').toBe(true)
    expect(body.bytes).toBe(4 * GIB)
    expect(Buffer.byteLength(body.text ?? '', 'utf8')).toBeLessThanOrEqual(256 * 1024)

    await expect(page.getByTestId('file-window-text')).toBeVisible()
    await page.getByTestId('file-window-end').click()
    await expect(page.getByTestId('file-window-text')).toContainText('末尾の印')
  })
})

test.describe('サイドバーのツリー（サーバモード）', () => {
  let projectDir = ''

  test.beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(WORK_DIR, 'adash-e2e-remote-tree-'))
    fs.mkdirSync(path.join(projectDir, 'MyDocs'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'MyDocs', '計画.md'), '# 計画\n', 'utf8')
  })

  test.afterAll(() => {
    if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true })
  })

  test('サーバ越しでも、サイドバーのフォルダをその場で展開して中のファイルが出る', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page, projectDir)
    await openSession(page, tile)
    const toggle = page.getByTestId('project-files-toggle')
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const panel = page.getByTestId('project-files-panel')
    await フォルダを展開した状態にする(panel, 'MyDocs', path.join(projectDir, 'MyDocs'))
    await expect(
      panel.locator(`[data-testid="folder-entry"][data-path="${path.join(projectDir, 'MyDocs', '計画.md')}"]`),
    ).toBeVisible()
    await expect(panel.getByTestId('folder-crumb').last()).toHaveText(path.basename(projectDir))
    await expect(panel.getByTestId('folder-browser')).toHaveAttribute('data-path', projectDir)
  })
})
