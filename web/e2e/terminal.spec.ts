import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import {
  WORK_DIR,
  addProject,
  archiveAll,
  expectTerminalToContain,
  fireHook,
  openDashboard,
  openSession,
  scrollTerminalToBottom,
  setTerminalView,
  showTerminal,
  spawnSession,
  swipeTerminal,
  takePrevented,
  takeSentFrames,
  terminalScroll,
  terminalText,
  typeLine,
  watchPrevented,
  watchSentFrames,
  絵文字のセル,
} from './helpers'

/**
 * ターミナルビューの通し確認（フェーズ1で作った経路の維持）。
 *
 * ビルドした core サーバ本体に繋ぎ、擬似 claude を相手に
 * 「起動 → 画面に出力が出る → キー入力が届く → 大量出力でフロー制御が働く → 終了」
 * までをブラウザから行う。設計§4/§10 が定める経路が実際に通っていることの検証にあたる。
 */

test.afterEach(async ({ page }) => {
  await archiveAll(page)
})

test('セッションを起動してブラウザのターミナルから操作できる', async ({
  page,
}) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // キー入力が PTY まで届き、応答が戻ってくる
  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')

  // **ダッシュボードから終了させたカードは、そのまま一覧から消えて一覧へ移る**
  // （帯の設計§5）。以前は `ended` として残り「終了」と出ていたが、**終了と削除を
  // 1つのボタンへ結合した**ので、押すと `Kill` → `ended` を待つ → `Archive` と進む。
  //
  // **消えたことはサーバに聞く。** 画面の小窓を数えると「まだ描かれていない」と
  // 「もう無い」を読み違える
  const cardId = await page
    .getByTestId('session-view')
    .getAttribute('data-card-id')
  await page.getByTestId('close-card').click()

  await expect(page).toHaveURL('/')
  await expect
    .poll(
      async () => {
        const origin = new URL(page.url()).origin
        const response = await page.request.get(`${origin}/api/sessions`)
        const sessions = (await response.json()) as { card_id: string }[]
        return sessions.some((session) => session.card_id === cardId)
      },
      { message: 'サーバ側からもカードが消えること', timeout: 20_000 },
    )
    .toBe(false)
})

test('✅ は幅2のセルで置かれ、次の字に被らない', async ({ page }) => {
  // xterm 本体の既定の文字幅の表（Unicode 6）は ✅ を幅1とみなす。絵文字のフォントは
  // 2桁ぶんで描くので、すぐ隣に置かれた次の字に被っていた。表を Unicode 11 に
  // 切り替えると幅2になり、次の字は2桁先に置かれる（**直しを外すと、ここが幅1で落ちる**）
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, '対象照合 ✅完了')
  await expectTerminalToContain(page, '[fake-claude] received: 対象照合 ✅完了')

  const セル = await 絵文字のセル(page, '✅')
  // 打った行のエコーと、擬似 claude の返事の2か所に出る
  expect(セル.length).toBeGreaterThanOrEqual(2)
  for (const 一つ of セル) {
    expect(一つ).toMatchObject({ 幅: 2, 次のセルの幅: 0, 二桁先の文字: '完' })
  }
})

test('Enter と Shift+Enter は改行し、Ctrl+Enter で送信する', async ({
  page,
}) => {
  // xterm の既定では Enter も Shift+Enter も同じ CR を送る。受け取る CLI から見れば
  // 同じバイト列なので、**改行したいのに送信される**。読み替えを外すと、`received` が
  // 3本（abc / def / ghi）に割れてここが落ちる
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await page.getByTestId('terminal').click()
  await page.keyboard.type('abc')
  await page.keyboard.press('Enter')
  await page.keyboard.type('def')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('ghi')
  await page.keyboard.press('Control+Enter')

  // 1回の指示として届くこと。擬似 claude は受け取った本文をそのまま書き戻すので、
  // 改行が保たれていれば3行に分かれて出る
  await expectTerminalToContain(page, '[fake-claude] received: abc\ndef\nghi')
})

test('大量出力でフロー制御が働き、最後まで取りこぼさず届く', async ({
  page,
}) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // E2E 用の設定はしきい値を小さくしてある（web/e2e/config.toml）ので、
  // 数MBでウォーターマークに到達する
  const floodBytes = 8 * 1024 * 1024
  await typeLine(page, `flood ${floodBytes}`)

  // 出力の途中で少なくとも1回は停止を要求していること
  await expect
    .poll(
      async () =>
        Number(
          await page
            .getByTestId('terminal-status')
            .getAttribute('data-pause-count'),
        ),
      { message: 'フロー制御が発火すること', timeout: 60_000 },
    )
    .toBeGreaterThan(0)

  // 止めても捨てていないので、最後まで届く
  await expectTerminalToContain(page, '[fake-claude] flood-end')

  const status = page.getByTestId('terminal-status')
  // 落ち着いたら再開している（止まりっぱなしにならない）
  await expect(status).toHaveAttribute('data-flow', 'running')

  // 受け取った量が要求量を下回っていない＝取りこぼしていない
  const totalBytes = Number(await status.getAttribute('data-total-bytes'))
  expect(totalBytes).toBeGreaterThanOrEqual(floodBytes)
})

test('存在しない作業ディレクトリを指定すると理由が表示される', async ({
  page,
}) => {
  await openDashboard(page)

  // **枠は足せる。** パスの実在を見るのは起こす瞬間で、枠のほうは寝ている PC の
  // ぶんも足せる必要がある（設計§17）
  const group = await addProject(page, '/存在しないはずのディレクトリ')
  await group.getByTestId('spawn-open').click()
  await group.getByTestId('spawn-mode').selectOption('')
  await group.getByTestId('spawn-button').click()

  // **帯からトーストへ移った**（トーストとベル設計§2）。場所を押しのけずに出る
  await expect(page.getByTestId('toast')).toContainText(
    '作業ディレクトリが存在しません',
  )
  await expect(page.getByTestId('session-tile')).toHaveCount(0)
})

test('Windows 側から貼ったバックスラッシュ区切りのパスでも起動できる', async ({
  page,
}) => {
  await openDashboard(page)

  // 利用者がエクスプローラのアドレス欄からそのまま貼る形
  await spawnSession(page, WORK_DIR.replaceAll('/', '\\'))

  // グループ化キーは入力した形ではなく解決後の絶対パスになること。
  // ここが入力のままだと、同じフォルダなのに打ち方の違いで別グループに割れる
  await expect(
    page.locator(`[data-testid="project-group"][data-project="${WORK_DIR}"]`),
  ).toHaveCount(1)
})

/**
 * 選択ダイアログの確定（ローカルイシュー「送信以外の操作も Ctrl+Enter になっている」）。
 *
 * 権限確認や `/rewind` のメニューは、画面に `Enter to confirm` と出ているのに素の Enter が
 * 効かなかった。Enter を一律に改行へ読み替えていたためで、確定には `Ctrl+Enter` が要った。
 * **`Ctrl` を持たないスマホでは確定そのものができなかった。**
 *
 * 擬似 claude の `/model` の確認画面を相手にする。**本物と同じ形**（`❯ 1. …` と
 * `Esc to cancel`）を描き、方向キーで選択が動き、CR で確定する。
 * 責任の受諾（`BYPASS_NOTICE`）ではなくこちらを使うのは、**あちらの既定が
 * `No, exit`** で、確定させると擬似 claude ごと終わってしまうため。
 */
test('選択ダイアログでは素の Enter が確定になる', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // 会話が進んでいないと確認画面は出ない（本物と同じ）
  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')

  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')

  // ここが本題。**素の Enter** で確定する
  await page.getByTestId('terminal').click()
  await page.keyboard.press('Enter')

  // **切り替わった値まで見る。** 接頭辞だけだと「取りやめ」（`model-set: （取りやめ）`）
  // にも一致してしまい、確定でも取り消しでも緑になる
  await expectTerminalToContain(page, '[fake-claude] model-set: haiku')
})

test('選択ダイアログでは方向キーで選び直してから確定できる', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')

  // 既定は「Yes, switch」。1つ下げると「No, go back」になる。
  // **矢印が効かないと選択が動かない**ので、結果が変わることが符号の証拠にもなる
  await page.getByTestId('terminal').click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')

  await expectTerminalToContain(page, '[fake-claude] model-set: （取りやめ）')
})

test('選択ダイアログでも Ctrl+Enter で確定できる', async ({ page }) => {
  // 判定が外れたときの逃げ道。ここが画面に依存すると、利用者は手段を失う
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')

  await page.getByTestId('terminal').click()
  await page.keyboard.press('Control+Enter')

  // **切り替わった値まで見る。** 接頭辞だけだと「取りやめ」（`model-set: （取りやめ）`）
  // にも一致してしまい、確定でも取り消しでも緑になる
  await expectTerminalToContain(page, '[fake-claude] model-set: haiku')
})

test('ダイアログが消えれば Enter は改行へ戻る', async ({ page }) => {
  // **直しすぎていないことの回帰。** 判定が「一度選択待ちを見たら以後ずっと確定」に
  // なっていると、複数行の指示が打てなくなる
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')
  await page.getByTestId('terminal').click()
  await page.keyboard.press('Enter')
  // **切り替わった値まで見る。** 接頭辞だけだと「取りやめ」（`model-set: （取りやめ）`）
  // にも一致してしまい、確定でも取り消しでも緑になる
  await expectTerminalToContain(page, '[fake-claude] model-set: haiku')

  // ダイアログが消えたあとは、Enter が改行として効く
  await page.keyboard.type('あか')
  await page.keyboard.press('Enter')
  await page.keyboard.type('あお')
  await page.keyboard.press('Control+Enter')

  await expectTerminalToContain(page, '[fake-claude] received: あか\nあお')
})

/**
 * 十字ボタンの逆側（ローカルイシュー「スマホで方向キーが要る場面に十字ボタンを出す」
 * テスト計画フェーズ5）。**出ることは `dpad.spec.ts` が見る。**
 *
 * ここに置いてあるのは、**同じファイルの中では入力方式を切り替えられない**ため。
 * `test.use({ hasTouch: true })` はファイル（か describe）の単位でしか効かないので、
 * 「粗いポインタでは出る」と「そうでなければ出ない」は別の土台で見るしかない。
 *
 * 出ないことには2つの意味がある。**画面に出ない**ことと、**端末が画面を組み立てない**
 * こと——後者が効かないと、PC でもフレームごとに解析が走る（設計§4）。
 */
test('粗いポインタでなければ、選択ダイアログでも十字は出ない', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
  await typeLine(page, '/model haiku')
  await expectTerminalToContain(page, 'Esc to cancel')

  // ダイアログは出ている。**それでも十字は出ない**
  await expect(page.getByTestId('dpad')).toHaveCount(0)
  // Esc ボタンは入力方式によらず常に出る（設計§6）。構造化ビューを見ている間は
  // 端末にフォーカスが無く、**PC でも物理の Esc が届かない**ため
  await expect(page.getByTestId('esc-key')).toBeVisible()
})

/**
 * PC ではキーボードの出し入れに触らない（ローカルイシュー「スマホでターミナルビュー内に
 * 触れるとキーボードが出てくる」設計§5）。
 *
 * **門は置いていない。** 入力方式を決めるのは `touchend` の中だけで、タッチの無い機械では
 * そもそも発火しない——**載せる場所そのものが門**になっている。だから「マウスで押しても
 * 指定が付かない」ことが、その門が効いていることの証拠になる。
 *
 * 逆側（タップすると付くこと）は `keyboard.spec.ts` が見る。
 */
test('マウスで押したときは、これまでどおり焦点が渡る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // **キーボードは既定で塞がっている**（設計§12）。PC には仮想キーボードが無いので
  // 実害は無く、`text` にする理由も無い
  const helper = page.getByTestId('terminal').locator('.xterm-helper-textarea')
  await expect(helper).toHaveAttribute('inputmode', 'none')

  // **PC では焦点を渡す。** タッチと違い、押した場所で打ち始めるのが自然
  await page.getByTestId('terminal').click()
  expect(
    await page.evaluate(() =>
      document.activeElement?.classList.contains('xterm-helper-textarea') === true,
    ),
  ).toBe(true)

  // 打てば届く（焦点が渡っていることの、もう一段の証拠）
  await typeLine(page, 'こんにちは')
  await expectTerminalToContain(page, '[fake-claude] received: こんにちは')
})

test('PC にはキーボードボタンを出さない', async ({ page }) => {
  // 物理キーボードがあるので、押す理由が無い（設計§12）
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  await expect(page.getByTestId('keyboard-key')).toHaveCount(0)
})

/**
 * タッチで遡る（テスト計画フェーズ4「ローカル経路」）。
 *
 * ここで xterm に入るのは**擬似ターミナルの生バイトそのまま**。サーバが作った画面が
 * 入るリモート経路は `remote.spec.ts` が見る——入るものが違うので、片方だけでは
 * 片方が分からない。
 */
test.describe('タッチで遡る', () => {
  // 既定の土台はタッチ無効（`devices['Desktop Chrome']`）。**この describe の中だけ**で
  // 有効にする。ファイル全体へ掛けると、タッチと無関係な既存テストの前提まで変わる
  test.use({ hasTouch: true })

  /** 遡れるだけの行を吐かせて、下端に居る状態で返す。 */
  async function floodedSession(page: Page) {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    // 1行62バイトなので、10万バイトで約1600行。なぞるのは1回240px＝十数行なので
    // 十分に足りる。**必要以上に吐かせない**——E2E は1台のサーバを共有しており、
    // ここで作った負荷は次に走るテストが被る
    await typeLine(page, 'flood 100000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')
    await scrollTerminalToBottom(page)
    const at = await terminalScroll(page)
    expect(at.viewportY).toBe(at.baseY)
    return at
  }

  test('なぞると端末の中を遡れる', async ({ page }) => {
    const before = await floodedSession(page)

    // ゆっくりなぞる（1回ごとに間を空けると勢いが乗らない）ので、動くのは指のぶんだけ
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })

    const after = await terminalScroll(page)
    expect(after.viewportY).toBeLessThan(before.viewportY)
  })

  test('1回目に指がブレても遡れる', async ({ page }) => {
    // **実機だけが死んでいた道（フェーズ7）。** 指は真っ直ぐ動き出さないので、1回目は
    // 「横へ2px・縦へ1px」のような値になる。そこで向きを確定させると、決定は指が離れる
    // まで戻らないので**そのなぞりは二度と握れない**。
    //
    // 既定の `swipeTerminal` は1歩目が 30px あるため、この道を一度も通らなかった。
    // **合成タッチで通ることと、指で動くことは別**である
    const before = await floodedSession(page)

    // **ブレは touch slop より大きく取る。** ブラウザは指が一定距離動くまで `touchmove`
    // をページへ配らない。実測では **2px と 12px は1つも届かず、30px で届いた**ので、
    // 小さいブレでは**この道を一度も通せない**（通したつもりで何も確かめないテストになる）。
    //
    // 30px の斜めを1歩目にすると、届く1歩目が「横が勝つ」形になる。壊した状態で走らせると
    // **2歩目から `cancelable` が落ち**、そのなぞりが丸ごと死ぬことまで実測してある
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120, jitter: 30 })

    const after = await terminalScroll(page)
    expect(after.viewportY).toBeLessThan(before.viewportY)
  })

  test('なぞっている間は入力が送られない', async ({ page }) => {
    await floodedSession(page)
    await typeLine(page, 'こんにちは')
    await expectTerminalToContain(page, '[fake-claude] received: こんにちは')

    const countReceived = async () =>
      (await terminalText(page)).split('[fake-claude] received:').length
    const before = await countReceived()

    await scrollTerminalToBottom(page)
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })

    // なぞりが入力に化けていないこと。**化けると受け取りが1本増える**
    expect(await countReceived()).toBe(before)
    // 範囲選択にもなっていないこと
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
  })

  test('行けない向きへのなぞりは、ブラウザへ渡す', async ({ page }) => {
    // 端まで来たらページ側のスクロールへ渡す（設計§7）。いまのセッション専用画面は
    // 外枠が `h-svh` で縦に伸びないので、渡した先が動く場面は無い——**渡していること
    // 自体**を、`preventDefault()` を呼んでいないことで見る
    await floodedSession(page)
    await watchPrevented(page)

    // 下端に居るので、未来（上へなぞる）へは行けない
    await swipeTerminal(page, { dy: -240, steps: 8, gapMs: 120 })
    const released = await takePrevented(page)
    expect(released.length).toBeGreaterThan(0)
    expect(released).not.toContain(true)

    // 過去へは行けるので、そちらは握る（**否定側と対で肯定側も見る**）。
    //
    // **1回でも取りこぼしていないことまで見る。** `touch-action` を指定していないと、
    // 1回目に握っても3回目から `cancelable` が落ちて握れなくなる（フェーズ1 の実測）。
    // 「1回でも握った」で通してしまうと、その壊れ方を見逃す
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })
    const grabbed = await takePrevented(page)
    expect(grabbed.length).toBeGreaterThan(2)
    expect(grabbed).not.toContain(false)
  })

  test('フリックすると、ゆっくりなぞるより深く遡る', async ({ page }) => {
    const bottom = await floodedSession(page)

    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })
    const dragged = bottom.viewportY - (await terminalScroll(page)).viewportY
    expect(dragged).toBeGreaterThan(0)

    await scrollTerminalToBottom(page)
    // 間を空けずに動かすと勢いが乗り、指を離したあとも滑り続ける
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 0 })
    await expect
      .poll(
        async () => bottom.viewportY - (await terminalScroll(page)).viewportY,
        { message: '慣性で、なぞったぶんより深く遡ること' },
      )
      .toBeGreaterThan(dragged)
  })

  test('遡ったあと、何か打つと下端へ戻る', async ({ page }) => {
    // xterm の `scrollOnUserInput`（既定で真）を動かしていないことの担保。
    // ここが効いていれば「遡ったきり戻れない」状態は作られない
    await floodedSession(page)
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })
    const scrolled = await terminalScroll(page)
    expect(scrolled.viewportY).toBeLessThan(scrolled.baseY)

    await page.getByTestId('terminal').click()
    await page.keyboard.type('x')

    await expect
      .poll(async () => {
        const at = await terminalScroll(page)
        return at.baseY - at.viewportY
      })
      .toBe(0)
  })
})

/**
 * 端末の格子は、列を 120 に揃えたまま、文字サイズと行数を入れ物へ合わせる
 * （2026-12-01 の決定。テスト計画フェーズ5・設計§8・§9）。
 *
 * # なぜ実物のブラウザでしか確かめられないのか
 *
 * 単体（jsdom）はレイアウトを持たないので、**入れ物の大きさが変わるという出来事
 * そのものを作れない**。収まるか・追従するかは、変えられる場所でしか言えない。
 *
 * # 何が要件の中心か
 *
 * 1. **横スクロールバーを出さない。** バーを隠すだけでは足りず、**120桁目まで見える**
 *    ことを同じ試験で対にして確かめる。
 * 2. **縦いっぱいに使う。** 行数は入れ物の高さから決め、上に空白を残さない。
 * 3. **列は全画面で 120 のまま。** 引っ張り合いは「行だけ・操作中の区画だけ」に
 *    限る（2枚のページで再現できる）。
 */
test.describe('端末の格子', () => {
  /** いま端末が何桁×何行か（画面ではなく端末そのものに聞く）。 */
  async function 桁行(page: Page) {
    return page.evaluate(() => {
      const box = document.querySelector('[data-testid="terminal"]') as
        | (HTMLElement & { __terminal?: { cols: number; rows: number } })
        | null
      const term = box?.__terminal
      return { cols: term?.cols ?? -1, rows: term?.rows ?? -1 }
    })
  }

  /** 入れ物・格子・観測口をまとめて読む。 */
  async function 寸法(page: Page) {
    return page.evaluate(() => {
      const box = document.querySelector('[data-testid="terminal"]') as
        | (HTMLElement & { __terminal?: { cols: number; rows: number } })
        | null
      if (!box) throw new Error('端末の入れ物が無い')
      const grid = box.querySelector('.xterm') as HTMLElement
      const boxRect = box.getBoundingClientRect()
      const gridRect = grid.getBoundingClientRect()
      const rows = box.__terminal?.rows ?? -1
      return {
        cols: box.__terminal?.cols ?? -1,
        rows,
        fontSize: Number(box.dataset.fontSize ?? NaN),
        rowsAttr: Number(box.dataset.rows ?? NaN),
        はみ出す: box.scrollWidth > box.clientWidth,
        バーの厚み: box.offsetHeight - box.clientHeight,
        下端の差: Math.round(boxRect.bottom - gridRect.bottom),
        上端の差: Math.round(gridRect.top - boxRect.top),
        右端の差: Math.round(boxRect.right - gridRect.right),
        clientWidth: box.clientWidth,
        clientHeight: box.clientHeight,
        cellH: grid.offsetHeight / (rows > 0 ? rows : 1),
      }
    })
  }

  /** バッファに 120 桁ちょうどの行が在るか（末尾の空白を落として数える）。 */
  async function 百二十桁の行が在る(page: Page) {
    return page.evaluate(() => {
      const box = document.querySelector('[data-testid="terminal"]') as
        | (HTMLElement & {
            __terminal?: {
              buffer: {
                active: {
                  length: number
                  getLine(y: number):
                    | { translateToString(trim: boolean): string }
                    | undefined
                }
              }
            }
          })
        | null
      const buffer = box?.__terminal?.buffer?.active
      if (!buffer) return false
      for (let y = 0; y < buffer.length; y++) {
        const line = buffer.getLine(y)
        if (line && line.translateToString(true).length === 120) return true
      }
      return false
    })
  }

  /** 擬似 claude の受領行がちょうど 120 桁になる1行を打つ（接頭辞 24 文字＋96）。 */
  async function 百二十桁を打つ(page: Page) {
    const 本文 = 'a'.repeat(96)
    await typeLine(page, 本文)
    await expectTerminalToContain(page, `[fake-claude] received: ${本文}`)
  }

  test('入れ物の高さを変えると行数は追従し、列は120のまま', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    const 初め = await 桁行(page)
    expect(初め.cols, '列は120のまま').toBe(120)
    expect(初め.rows, '行数は決まっている').toBeGreaterThan(0)

    await page.setViewportSize({ width: 1280, height: 720 })
    /*
      **観測口と実体を、同じ瞬間に読んで比べる**（2026-12-02 のレビュー対応）。

      以前は期待値を `expect` の組み立て時に1回だけ読み、届く前の既定40と一致した
      ことで通っていた。**余白を `p-2` → `p-1` に詰めた**いまは実測が41以上になり、
      その当てが外れて落ちる——試験の側が、測り終わる前に値を掴んでいたのが原因。
    */
    await expect
      .poll(
        async () => {
          const d = await 寸法(page)
          return d.rowsAttr === d.rows
        },
        { timeout: 3_000 },
      )
      .toBe(true)
    const 低い = await 寸法(page)
    expect(低い.cols).toBe(120)

    await page.setViewportSize({ width: 1280, height: 1580 })
    await expect
      .poll(async () => (await 寸法(page)).rows, { timeout: 3_000 })
      .toBeGreaterThan(低い.rows)

    const 高い = await 寸法(page)
    expect(高い.cols, '高さを変えても列は動かないこと').toBe(120)
    expect(高い.rowsAttr, '観測口と実体が一致すること').toBe(高い.rows)
    // **行数は式から出す**（固定値を書かない）。1行の高さは画面から測る
    const 期待 = Math.floor((高い.clientHeight - 16) / 高い.cellH)
    expect(
      Math.abs(高い.rows - 期待),
      `行数が入れ物の高さに合うこと（実測 ${高い.rows} / 期待 ${期待}）`,
    ).toBeLessThanOrEqual(1)
    // **余白（`p-1`＝4px）＋行の端数（1セル未満）まで許す。** 決め打ちの12pxでは、
    // 行の高さが変わっただけで落ちる（実測14px）。要件は「数百px空かない」ことなので、
    // 構造から出る上限で見る
    expect(
      高い.上端の差,
      '上に不要な空白が残らないこと（余白＋1セル未満）',
    ).toBeLessThanOrEqual(Math.ceil(高い.cellH) + 4)
    expect(高い.下端の差, '格子が下端へ貼り付くこと').toBeLessThanOrEqual(8)
  })

  test('高さが変わると、操作中の区画はリサイズを頼む（列は120のまま）', async ({
    page,
  }) => {
    // **画面を見ても分からない**ので、線の上で中身まで見る
    await watchSentFrames(page)
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await takeSentFrames(page)

    await page.setViewportSize({ width: 1280, height: 1580 })

    await expect
      .poll(
        async () =>
          page.evaluate(
            () =>
              (window as unknown as { __sent?: { resizes?: unknown[] } }).__sent
                ?.resizes?.length ?? 0,
          ),
        { message: '行数の追従でリサイズを頼むこと', timeout: 5_000 },
      )
      .toBeGreaterThan(0)

    const sent = await takeSentFrames(page)
    expect(
      sent.resizes.every((frame) => frame.cols === 120),
      'どの頼みでも列は120のまま',
    ).toBe(true)
    expect(
      sent.resizes.some((frame) => frame.rows !== 40),
      '行数は入れ物の高さに応じた値（40のままではない）',
    ).toBe(true)

    // **否定だけでは、線が丸ごと死んでいても通る。** 同じ観測の中で「送れば増える」
    // ことを見せて初めて、意味が出る（ガイドライン「『流れていないこと』を確かめる
    // 検査は、空振りしていないかまで見る」）
    await page.getByTestId('terminal').click()
    await page.keyboard.type('x')
    await expect
      .poll(async () => (await takeSentFrames(page)).keys.length, {
        message: '同じ線でキーは届いていること（空振りでない裏取り）',
      })
      .toBeGreaterThan(0)
  })

  test('2枚のページで開いても、互いの列と行を引っ張らない', async ({ page }) => {
    await openDashboard(page)
    const tile = await spawnSession(page)
    const cardId = await tile.getAttribute('data-card-id')
    // **`null` のまま URL へ入れない。** 属性名が変わると `/s/null` を開くことになり、
    // 症状は「見つかりませんの画面でタブが押せない」——原因を名指ししない失敗になる
    expect(cardId, '小窓が data-card-id を持っていること').not.toBeNull()
    await openSession(page, tile)

    // もう1枚（別の端末の代わり）。**同じカードを同時に見ている状態**を作る
    const other = await page.context().newPage()
    await other.goto(`/s/${cardId}`)
    await setTerminalView(other, true)
    await expect(other.getByTestId('session-view')).toHaveAttribute(
      'data-view',
      'terminal',
    )

    try {
      const A前 = await 寸法(page)

      // 片方だけをスマホの幅にする（触った側）
      await other.setViewportSize({ width: 390, height: 780 })
      await other.waitForTimeout(300)

      const A後 = await 寸法(page)
      expect(A後.cols, '見ていないほうの列が引っ張られないこと').toBe(120)
      expect(A後.rows, '見ていないほうの行も引っ張られないこと').toBe(A前.rows)

      const B = await 寸法(other)
      expect(B.cols, '狭いほうも列は120のまま').toBe(120)
      expect(B.rowsAttr, '狭いほうは自分の高さで行数が決まること').toBe(B.rows)

      const sentB = await takeSentFrames(other)
      expect(
        sentB.resizes.every((frame) => frame.cols === 120),
        '触った側が送るのも列は120',
      ).toBe(true)
      const sentA = await takeSentFrames(page)
      expect(sentA.resizes, '触っていない側は行数を送らないこと').toHaveLength(0)
    } finally {
      await other.close()
    }
  })

  test('狭い入れ物でも収まり、120桁目が見える', async ({ page }) => {
    // 旧規則（横へはみ出してスクロールで読む）からの逆転。**バーが無いだけでは
    // 足りない**——右端が欠けていないことを、120桁の行で対にして見る
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)

    await page.setViewportSize({ width: 390, height: 780 })
    await expect
      .poll(async () => (await 寸法(page)).はみ出す, { timeout: 3_000 })
      .toBe(false)

    const 窓 = await 寸法(page)
    expect(窓.バーの厚み, '横スクロールバーが場所を取っていないこと').toBe(0)
    expect(窓.下端の差, '格子が下端へ貼り付いていること').toBeLessThanOrEqual(8)
    // 余白（8px）＋丸め（実測 9px）。大きな空白が残らないことを見る
    expect(窓.上端の差, '上に不要な空白が残らないこと').toBeLessThanOrEqual(12)
    expect(窓.fontSize, '文字サイズの観測口が在ること').toBeGreaterThan(0)
    expect(窓.fontSize, '狭い幅では 4〜6px に縮むこと').toBeGreaterThanOrEqual(4)
    expect(窓.fontSize).toBeLessThanOrEqual(6)
    test.info().annotations.push({
      type: 'font-size',
      description: `幅390px で ${窓.fontSize}px（区画の幅 ${窓.clientWidth}px）`,
    })

    await 百二十桁を打つ(page)
    await expect
      .poll(async () => 百二十桁の行が在る(page), {
        message: '120桁の行がバッファに全部あること（右端が欠けていない対）',
        timeout: 5_000,
      })
      .toBe(true)
    expect((await 寸法(page)).右端の差, '格子の右端が入れ物の内側にあること')
      .toBeGreaterThanOrEqual(0)
  })

  test('PJT 専用画面の区画（672px）でも収まり、120桁目が見える', async ({
    page,
  }) => {
    // **依頼の症状そのもの**（区画は `42rem` 固定）。セッション専用画面は窓いっぱい
    // なので、区画の幅を作れるのは PJT 専用画面だけ
    await openDashboard(page)
    const group = await addProject(page)
    const host = (await group.getAttribute('data-host')) ?? 'local'
    const project = (await group.getAttribute('data-project')) ?? WORK_DIR
    await spawnSession(page)

    await page.goto(
      `/p/${encodeURIComponent(host)}/${encodeURIComponent(project)}`,
    )
    await expect(page.getByTestId('group-view')).toBeVisible()
    await setTerminalView(page, true)
    await expect(page.getByTestId('terminal')).toBeVisible()

    await expect
      .poll(async () => (await 寸法(page)).clientWidth, { timeout: 5_000 })
      .toBeGreaterThan(600)
    await expect
      .poll(async () => (await 寸法(page)).はみ出す, { message: '区画に収まること', timeout: 3_000 })
      .toBe(false)
    const 窓 = await 寸法(page)
    expect(窓.clientWidth, '区画は 672px のまま').toBeLessThanOrEqual(672)
    expect(窓.バーの厚み, '横スクロールバーが出ないこと').toBe(0)
    expect(窓.fontSize, 'PC では 8〜10px に収まること').toBeGreaterThanOrEqual(8)
    expect(窓.fontSize).toBeLessThanOrEqual(10)

    await 百二十桁を打つ(page)
    await expect
      .poll(async () => 百二十桁の行が在る(page), {
        message: '区画に収めても120桁が全部あること',
        timeout: 5_000,
      })
      .toBe(true)
    expect((await 寸法(page)).右端の差).toBeGreaterThanOrEqual(0)
  })
})

/**
 * 窓を**指で触る**（コードレビュー対応2）。
 *
 * 既定の土台はタッチ無効（`devices['Desktop Chrome']`）なので、**この describe の中だけ**で
 * 有効にする。ファイル全体へ掛けると、タッチと無関係な既存テストの前提まで変わる。
 *
 * ここを分けてあるのは、**`touch-action: pan-x` の効き目がタッチの有無で変わる**ためである。
 * **2026-12-01 からは横スクロールが起きない**（文字サイズを縮めて収める）が、
 * ブラウザへ譲る横パンと遡りの取り合いは残るので、検査はそのまま置いておく。
 */
test.describe('端末の窓を指で触る', () => {
  test.use({ hasTouch: true })

  test('狭い画面で斜めになぞっても、遡れて窓は動かない', async ({ page }) => {
    // **`touch-action: pan-x` は、横へ本当にスクロールするようになって初めて効く。**
    // 斜めの1歩目をブラウザが「横パン」と読むと、以後の `touchmove` が `cancelable` を
    // 失って遡りが死ぬ——という筋がある（コードレビュー対応2）。
    //
    // **空いていたのはこの組み合わせだけ**である。`jitter` つきの検査は広い画面
    // （横スクロールが出ない）で、狭い画面の検査は真っ直ぐなぞっていた。
    //
    // 合成タッチでは再現しないことを実測で確かめてあるが、**合成と指は別**
    // （十字ボタン フェーズ7）。ここは実機で見るための材料である。
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    await page.setViewportSize({ width: 390, height: 780 })
    await typeLine(page, 'flood 200000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')
    await scrollTerminalToBottom(page)

    const 窓 = () =>
      page.evaluate(() => {
        const box = document.querySelector('[data-testid="terminal"]') as HTMLElement
        return { scrollLeft: box.scrollLeft, はみ出す: box.scrollWidth > box.clientWidth }
      })
    const 前 = await 窓()
    expect(前.はみ出す, '狭い画面でも横へはみ出さないこと').toBe(false)
    const bottom = await terminalScroll(page)

    // **1歩目を横へ大きくブレさせる。** 真っ直ぐな合成なぞりでは作れない状況
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120, jitter: 30 })

    const after = await terminalScroll(page)
    expect(after.viewportY, '斜めでも遡れること').toBeLessThan(bottom.viewportY)
    const 後 = await 窓()
    expect(後.scrollLeft, '横へ持っていかれていないこと').toBe(前.scrollLeft)
  })

  test('指でなぞると遡れる（横バーは無い）', async ({ page }) => {
    // 横の払いはブラウザ（窓のスクロール）へ、縦は端末の遡りへ。**分担は
    // `touch-action: pan-x` が最初から持っている**ので、収めるようになっても変わらない。
    // 2026-12-01 からは横へはみ出さないので、**バーが無いことを前提に足した**
    await openDashboard(page)
    const tile = await spawnSession(page)
    await openSession(page, tile)
    await page.setViewportSize({ width: 390, height: 780 })
    await typeLine(page, 'flood 200000')
    await expectTerminalToContain(page, '[fake-claude] flood-end')
    await scrollTerminalToBottom(page)

    const 窓 = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="terminal"]') as HTMLElement
      return {
        はみ出す: box.scrollWidth > box.clientWidth,
        バーの厚み: box.offsetHeight - box.clientHeight,
      }
    })
    expect(窓.はみ出す, '狭い画面でも横へはみ出さないこと').toBe(false)
    expect(窓.バーの厚み, '横スクロールバーが場所を取っていないこと').toBe(0)

    const bottom = await terminalScroll(page)
    await swipeTerminal(page, { dy: 240, steps: 8, gapMs: 120 })

    const after = await terminalScroll(page)
    expect(after.viewportY).toBeLessThan(bottom.viewportY)
  })
})

test('終了を続けて押しても、カードが一覧へ戻らない', async ({ page }) => {
  // **押す機会が増えたぶんの見張り**（帯の設計§5）。以前は「削除」を押したときだけ
  // `Archive` が飛んでいたが、いまは**終了のたびに飛ぶ**。`Kill` と `Archive` を
  // 同時に送ると、飛行中だった報告が後から着地して**外したカードが一覧へ戻る**
  // （未解決の既知の壊れ方）——`ended` を待ってから外すのはそれを避けるため
  await openDashboard(page)
  const first = await spawnSession(page)
  await openSession(page, first)
  await page.getByTestId('close-card').click()
  await expect(page).toHaveURL('/')

  const second = await spawnSession(page)
  await openSession(page, second)
  await page.getByTestId('close-card').click()
  await expect(page).toHaveURL('/')

  // **サーバに聞く。** 画面の小窓を数えると「まだ描かれていない」と「もう無い」を
  // 読み違える。蘇りは遅れて着地するので、少し待ってから数える
  await expect
    .poll(
      async () => {
        const origin = new URL(page.url()).origin
        const response = await page.request.get(`${origin}/api/sessions`)
        return ((await response.json()) as unknown[]).length
      },
      { message: 'カードが1枚も残らないこと', timeout: 20_000 },
    )
    .toBe(0)
})

test('自分から終わったカードは「スリープ」として残り、終了で消せる', async ({
  page,
}) => {
  // **こちらが頼んだ終了は、そもそも画面に残らない**（上のテスト）。したがって
  // `ended` として残るカードは必ず「頼んでいない終わり方をしたもの」になり、
  // そこへ「スリープ」という言い方を当てている（帯の設計§6）。
  //
  // **消す道が残っていることの担保**でもある——放っておくとスリープのカードが
  // 一覧に溜まり、一覧の小窓には消すボタンが無い（押すと開くだけ）
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // 擬似 claude は入力行 `exit` で自分から終わる
  await typeLine(page, 'exit')
  const view = page.getByTestId('session-view')
  await expect(view).toHaveAttribute('data-status', 'ended', {
    timeout: 20_000,
  })
  await expect(view).toContainText('スリープ')

  // **一覧の小窓にも同じ語が出る。** 同じ関数（`statusLabel`）を使っているので
  // 自動で揃うが、**勝手に死んだことに一覧で気づけること**がこの道具の目的そのもの
  const cardId = await view.getAttribute('data-card-id')
  await page.goto('/')
  // **見る相手は `tile-shell`**（外側）。状態の札は右下へ抜けていて、`session-tile`
  // （中のボタン）の中には入っていない——①行は最終活動と接続断で埋まっており、
  // 状態ラベルを入れると 212px に 290px を詰めることになる（`tile.spec.ts` の実測）
  const 小窓 = page.locator(
    `[data-testid="tile-shell"][data-card-id="${cardId}"]`,
  )
  await expect(小窓).toContainText('スリープ')

  // 消せる
  await page.goto(`/s/${cardId}`)
  // **文字は消えてゴミ箱の印になった**ので、言葉は読み上げ用の名前で見る（設計§15-2）
  await expect(page.getByTestId('close-card')).toHaveAttribute(
    'aria-label',
    '終了',
  )
  // **電源は消えている**（止まっている相手へ `Kill` を送っても届かない。設計§14-2）
  await expect(page.getByTestId('power-card')).toHaveAttribute(
    'data-power',
    'off',
  )
  await page.getByTestId('close-card').click()
  await expect
    .poll(
      async () => {
        const origin = new URL(page.url()).origin
        const response = await page.request.get(`${origin}/api/sessions`)
        const sessions = (await response.json()) as { card_id: string }[]
        return sessions.some((session) => session.card_id === cardId)
      },
      { message: 'スリープのカードを消せること', timeout: 20_000 },
    )
    .toBe(false)
})

/**
 * 起こし直したカードの端末が、読み直さずに描かれるか（イシュー
 * `起こし直したカードの端末が、また読み直すまで描かれない`）。
 *
 * **ここに置いてある理由が、このテストの半分である。**
 *
 * 同じ症状の E2E を `revive.spec.ts` へ足すと**永久に緑のまま何も守らない**。
 * あちらは `chromium-fleet`（PC を3台つないだ構成）に載っており、リモート側の
 * 生存確認は記録（`registry`）を見るので、**起こし直しをまたいでもカードの記録は
 * 残る**——断られる窓がそもそも開かない。窓が開くのはローカル側だけで、
 * `local.rs` の生存確認が擬似ターミナルの実体を直に見ているためである。
 *
 * **再現しない土台に置いたテストは、直す前でも緑・直したあとも緑になる。**
 *
 * # 続けて2回走らせると落ちることがある
 *
 * 起こし直しの席は、カードが `Starting` を抜けるまで（＝最初のフックが届くまで、
 * 天井は60秒）保たれる。擬似 claude は頼まれないとフックを打たないので、**この
 * テストが起こしたカードは席を60秒抱えたまま片付く**。間を置かずに走らせ直すと
 * 席が空いておらず、復旧が始まらないまま待ち時間を使い切る。
 * **落ちたら、まず1分あけてからもう一度走らせること。**
 */
test('起こし直したあと、読み直さずに端末へ文字が出る', async ({ page }) => {
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)

  // 起こし直すには呼び戻し先が要る。**CLI が名乗ってから載る**ので、名乗る前に
  // 眠らせると「戻す先が無い」カードになり、押しても起き上がらない
  await typeLine(page, 'おはよう')
  await expectTerminalToContain(page, '[fake-claude] received: おはよう')
  await fireHook(page, 'SessionStart')

  const cardId = await page
    .getByTestId('session-view')
    .getAttribute('data-card-id')

  await expect
    .poll(
      async () => {
        const response = await page.request.get('/api/sessions')
        const list = (await response.json()) as {
          card_id: string
          claude_session_id: string | null
        }[]
        return list.find((card) => card.card_id === cardId)?.claude_session_id ?? null
      },
      { message: '呼び戻し先が載ること', timeout: 60_000 },
    )
    .not.toBeNull()
  // **一覧の小窓ではなくセッション専用画面の電源を押す。** 一覧へ戻ると端末が
  // 外れてしまい、確かめたい形（線は無事のまま実体だけが入れ替わる）にならない
  const 電源 = page.getByTestId('power-card')

  // 眠らせて抜け殻にする
  await expect(電源).toHaveAttribute('data-power', 'on')
  await 電源.click()
  await expect(電源).toHaveAttribute('data-power', 'off', { timeout: 20_000 })

  // **電源には連打よけが入っている**（`power-button.tsx`）。眠らせた直後に押すと
  // その窓に入り、**何事も無かったように無視される**——押した形跡も断りも残らないので、
  // 待たずに書くと「復旧が効かない」に見える
  await page.waitForTimeout(700)

  // **ここから先、ページは一度も読み直さない。** 読み直すと購読が張り直されて
  // しまい、まさに直したかった経路（線は無事のまま実体だけが入れ替わる）を
  // 通らなくなる
  await 電源.click()

  /*
    **見るのは「電源が点いたか」ではなく「端末がまた通じているか」である。**

    起こし直した席はカードが `Starting` を抜けるまで（＝最初のフックが届くまで）
    保たれる。擬似 claude は頼まれないとフックを打たないので、電源の見た目を待つと
    端末が直っていても落ちる。

    **画面に残っている文字でも判定できない。** スクロールバックは消えないので、
    眠る前の文は購読が死んでいても生きていても残る。

    したがって**新しい実体へ打ち込んで、返事が返ってくるか**を見る。打ち込みは購読と
    別の道を通るのでサーバまでは届くが、**返事を受け取るのは購読の側**である。
    断られた購読を覚えていないと、ここで返事は永久に来ない——利用者から見た
    「読み直すまで描かれない」そのものになる。
  */
  await typeLine(page, 'ただいま')
  await expectTerminalToContain(page, '[fake-claude] received: ただいま')

  expect(cardId).toBeTruthy()
})

test('端末の上下の端は、遡れる側だけ地の色へぼける', async ({ page }) => {
  /*
    **2026-12-02 の利用者の指定**（「スクロールされうる全てのビューの上端と下端…を
    フェードアウトさせる」）。

    **xterm 6 は DOM を送らない。** `.xterm-viewport` は空で `scrollHeight` も
    `scrollTop` も動かず（実測）、`scroll` イベントも鳴らない——汎用の
    `data-edge-fade-y` では一度も印が付かなかった。**バッファの位置**
    （`viewportY` と `baseY`）で決め、`.xterm` へ印を付ける経路を実物で通す。
  */
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await setTerminalView(page, true)

  // スクロールバックを作る（`flood` は擬似 claude がまとめて吐く命令）
  await typeLine(page, 'flood 4000')
  await expect
    .poll(async () => (await terminalScroll(page)).baseY, { timeout: 20_000 })
    .toBeGreaterThan(0)

  const 端 = page.locator('[data-testid="terminal"] .xterm')
  // **いちばん下**（下へは送れない）→ 上端だけ
  await expect(端).toHaveAttribute('data-edge-y', 'start')

  // 少し遡る（上にも下にも送れる）→ 両端
  await page.evaluate(() => {
    const box = document.querySelector('[data-testid="terminal"]') as
      | (HTMLElement & { __terminal?: { scrollLines(n: number): void } })
      | null
    box?.__terminal?.scrollLines(-5)
  })
  await expect(端).toHaveAttribute('data-edge-y', 'both')

  // いちばん上（上へは送れない）→ 下端だけ
  await page.evaluate(() => {
    const box = document.querySelector('[data-testid="terminal"]') as
      | (HTMLElement & { __terminal?: { scrollToTop(): void } })
      | null
    box?.__terminal?.scrollToTop()
  })
  await expect(端).toHaveAttribute('data-edge-y', 'end')

  /*
    **xterm 自身の帯は、スクロールしている間だけ見える。**

    xterm 6 は自前の帯を描き、書いた直後に見せてしばらくすると消す。こちらの規則が
    それを上書きしていることを、計算値で見る。**載せただけでは `0`、ホイールで送ると
    `1`、止めてしばらくすると `0`**。
  */
  const 帯 = page.locator(
    '[data-testid="terminal"] .xterm-scrollable-element > .scrollbar.vertical',
  )
  await page.mouse.move(5, 5)
  await expect(帯).toHaveCSS('opacity', '0')
  await page.getByTestId('terminal').hover()
  await page.waitForTimeout(400)
  await expect(帯).toHaveCSS('opacity', '0')
  await page.mouse.wheel(0, 200)
  await expect(帯).toHaveCSS('opacity', '1')
  await page.mouse.move(5, 5)
  await expect(帯).toHaveCSS('opacity', '0', { timeout: 5_000 })
})

test('端末のスクロールバーは、他の箱と同じ見た目で、帯を押しても遡る', async ({ page }) => {
  /*
    **2026-12-03 の利用者の指摘**：「ターミナルビューのスクロールバーの挙動がおかしい。
    なぜか角が四角いし、ドラッグで掴んだ時しか動かない」。

    xterm 6 のつまみは自前の `<div>` で、既定は**帯いっぱいの14px・直角**。他の箱の
    作法（角丸）が効かず、さらに**つまみが帯の大半を覆う**ので、帯を押したつもりの
    クリックがつまみに当たって何も起きない。つまみを細め、左右に帯を残すと、そこを
    押した xterm 本来の頁送りが効く。

    **計算値と、実際に押して動くことを両方見る。** 幅だけ直しても、帯が
    `pointer-events: none` のままだと押せない（xterm は消すときに自分で `none` を書く）。
  */
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await setTerminalView(page, true)

  await typeLine(page, 'flood 4000')
  await expect
    .poll(async () => (await terminalScroll(page)).baseY, { timeout: 20_000 })
    .toBeGreaterThan(0)

  const 帯 = page.locator(
    '[data-testid="terminal"] .xterm-scrollable-element > .scrollbar.vertical',
  )
  const つまみ = 帯.locator('.slider')
  await page.getByTestId('terminal').hover()
  await page.mouse.wheel(0, -200)
  await expect(帯).toHaveCSS('opacity', '1')

  // 見た目：他の箱と同じで、見えるのは上へ重ねる曲げる場。つかむ所は地を持たない10px・
  // 角丸なし（xterm のインライン指定に負けないこと）
  await expect(page.getByTestId('overlay-scroll-terminal').locator('ad-scroll-lens')).toHaveCSS('opacity', '1')
  await expect(つまみ).toHaveCSS('width', '10px')
  await expect(つまみ).toHaveCSS('border-radius', '0px')
  await expect(つまみ).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')

  /*
    **つまみより上（帯の上端）を押す。** 位置を決めてから押すのは、ホバーで
    `pointer-events` が切り替わるのを待つため（押した瞬間の当たり判定に効く）。帯は
    遡ってから1秒ほどで消えるので、**帯の上へ動いてから遡る**（逆だと、混んだ機械では
    着く前に消える）。

    **見た目の退行（14px・直角へ戻る）を守るのは、上の計算値の検査である。**
    ここで見るのは「帯を押せば遡れる」こと——幅を直しても
    `pointer-events: none` のままだと押せないので、両方要る。
  */
  const box = await 帯.boundingBox()
  if (!box) throw new Error('端末の帯の位置が取れません')
  await page.mouse.move(box.x + box.width / 2, box.y + 4)
  await page.mouse.wheel(0, -200)
  await expect(帯).toHaveCSS('pointer-events', 'auto')
  const before = (await terminalScroll(page)).viewportY
  await page.mouse.down()
  await page.mouse.up()
  await expect
    .poll(async () => (await terminalScroll(page)).viewportY, { timeout: 5_000 })
    .toBeLessThan(before)
})

test('claude が流したコピーの合図（OSC 52）で、ブラウザのクリップボードへ写る（修正ラッシュ_2026-1206-0342 要望9）', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await openDashboard(page)
  const tile = await spawnSession(page)
  await openSession(page, tile)
  await page.evaluate(() => navigator.clipboard.writeText('前の中身'))

  await typeLine(page, 'copy 端末で選んだ文字')
  await expectTerminalToContain(page, 'copied')

  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 5_000 })
    .toBe('端末で選んだ文字')
})

test('同じセッションを開いた別のタブには、コピーの知らせを出さない。触ったタブで写せなかったときだけ、押して写すボタンが出て、放っておけば消える', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await openDashboard(page)
  await openSession(page, await spawnSession(page))
  const 別のタブ = await context.newPage()
  await 別のタブ.goto(page.url())
  await showTerminal(別のタブ)
  await expectTerminalToContain(別のタブ, '[fake-claude] ready')
  await 別のタブ.evaluate(() => {
    document.hasFocus = () => false
  })
  await page.bringToFront()
  await page.evaluate(() => {
    const 本物 = navigator.clipboard.writeText.bind(navigator.clipboard)
    let 断る = 2
    navigator.clipboard.writeText = (text) => (断る-- > 0 ? Promise.reject(new Error('拒否')) : 本物(text))
  })
  const 知らせ = page.getByTestId('terminal-copy-fallback')

  await typeLine(page, 'copy 一度目の字')
  await expect(知らせ).toContainText('一度目の字')
  if (process.env.FOLD_SHOTS) {
    await page.screenshot({ path: `${process.env.FOLD_SHOTS}/20-コピーの知らせ.png` })
  }
  await expect(知らせ).toHaveCount(0, { timeout: 12_000 })

  await typeLine(page, 'copy 二度目の字')
  await expect(知らせ).toContainText('二度目の字')
  await page.getByTestId('terminal-copy-fallback-copy').click()
  await expect(知らせ).toContainText('コピーしました')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('二度目の字')
  await expect(知らせ).toHaveCount(0)

  await expectTerminalToContain(別のタブ, '二度目の字')
  await expect(別のタブ.getByTestId('terminal-copy-fallback')).toHaveCount(0)
})
