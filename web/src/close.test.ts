import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 「閉じる」と「やめる」の線引きを、**ファイルをまたいで**固定する（細かい修正 設計§9-1）。
 *
 * # なぜ画面ではなくソースを読むのか
 *
 * ここで守りたいのは**1つの画面の中身ではなく、散った線引き（閉じる8・やめる6）**である。
 * 画面から見ると、それぞれの部品に別々のテストを書くことになり、**線引きそのものは
 * どこにも書かれない**——1箇所を戻しても、他が緑なら気づけない。
 *
 * # 線引き
 *
 * **面を閉じるのは ✕、操作をやめるのは文字。** 理屈は `DESIGN.md` §39.6 と同じで、
 * **取り返しの付かなさが違うものを、隣に並べない**。閉じるのはいつでもやり直せるが、
 * 「やめる」は選択の1つである。
 */

function 読む(rel: string): string {
  return readFileSync(resolve(process.cwd(), 'src', rel), 'utf8')
}

/** 目印から、その部品の終わりまでを切り出す。属性と中身の両方をここで見る */
function 部品(src: string, testId: string, 終わり: string): string {
  // **組み立てる id もある**（`ImagePreview` の `` `${testId}-close` ``）。
  // そのときは目印をバッククォートのまま渡し、`{}` の形で探す
  const 目印 = testId.startsWith('`') ? `data-testid={${testId}}` : `data-testid="${testId}"`
  const 頭 = src.search(new RegExp(`${目印.replace(/[${}]/gu, '\\$&')}(?!\\])`, 'u'))
  expect(頭, `${testId} が見つからない`).toBeGreaterThan(-1)
  const 尻 = src.indexOf(終わり, 頭)
  expect(尻, `${testId} の閉じタグが見つからない`).toBeGreaterThan(-1)
  return src.slice(頭, 尻)
}

/**
 * 面を閉じるもの。**8箇所**（PJT の帯の ✕ は 2026-12-02 に利用者の要望で無くした）。
 *
 * 経緯：もとは8箇所で、`App.tsx` の帯の2つ（`error-banner-close` と
 * `selfheal-banner-close`）をトーストへ移したときに `toast-close` が入って9箇所に
 * なり、2026-12-02 に `close-group` を無くして8箇所に戻った。**作法そのものは
 * 1つも緩めていない。**
 */
const 閉じる: ReadonlyArray<readonly [string, string]> = [
  ['components/ToastLayer/ToastLayer.tsx', 'toast-close'],
  // **拡大窓は共通の部品へ切り出した**（2026-12-07 の要望64）。id は
  // `${testId}-close` の形で組み立てるので、`composer-preview` を渡す側と対で見る
  ['components/ImagePreview.tsx', '`${testId}-close`'],
  ['components/ProjectFiles/Sidebar.tsx', 'project-files-close'],
  ['components/FileView/FileView.tsx', 'file-close'],
  ['components/ProjectAdd/ProjectAdd.tsx', 'project-add-close'],
  ['components/SessionView/SessionView.tsx', 'close-session'],
  ['components/Settings/SettingsPage.tsx', 'close-settings'],
  ['components/Account/AccountPage.tsx', 'close-account'],
]

/**
 * 操作をやめるもの。**6箇所とも文字のまま**（ダイアログの選択肢と、まとめて復旧の聞き直しを
 * 打ち切る帯のボタン）。帯の他の部品は印だけだが、これは**待っている文の続き**として読む
 */
const やめる: ReadonlyArray<readonly [string, string]> = [
  ['components/TileGrid/ReviveBudgetDialog.tsx', 'revive-budget-cancel'],
  ['components/TileGrid/TileGrid.tsx', 'bulk-revive-stop'],
  ['components/Settings/VersionsCard.tsx', 'versions-confirm-cancel'],
  ['components/SessionAdd/SessionAdd.tsx', 'spawn-cancel'],
  ['components/Settings/MachineCard.tsx', 'machine-compact-cancel'],
  ['components/Settings/FileViewLimitCard.tsx', 'file-view-limit-confirm-cancel'],
]

describe('面を閉じるのは ✕', () => {
  it.each(閉じる)('%s の %s が絵になっている', (file, testId) => {
    const 中 = 部品(読む(file), testId, '</Button>')
    expect(中).toContain('<CloseGlyph />')
    // **文字を絵に置き換えたまま**であること。両方あると、絵の横に字が出る
    expect(中).not.toMatch(/>\s*閉じる\s*</)
  })

  it.each(閉じる)('%s の %s に読み上げ用の名前が残っている', (file, testId) => {
    // **絵だけになると、読み上げでは何のボタンか分からなくなる**（設計§9-1）
    //
    // **「閉じる」ちょうどとは限らない。** 同じ帯に2つの「閉じる」が並ぶ場所では、
    // 何を閉じるのかまで言う必要がある——`FileView` の `file-close` は**列ごと**で、
    // タブの ✕ は**1枚だけ**（`サイドバーで開いたファイルを、タブで並べて切り替える`
    // 要件の完了条件5）。**見ているのは「読み上げで何のボタンか分かること」**なので、
    // 前に語が付くのは満たし方が細かくなっただけである
    const 中 = 部品(読む(file), testId, '</Button>')
    expect(中).toMatch(/aria-label="[^"]*閉じる"/)
  })
})

describe('操作をやめるのは文字', () => {
  it.each(やめる)('%s の %s は文字のまま', (file, testId) => {
    const 中 = 部品(読む(file), testId, '</Button>')
    expect(中).toContain('やめる')
    // **取り返しが付かない操作の取り消しを、絵にしない**
    expect(中).not.toContain('CloseGlyph')
  })
})

describe('見つかりません画面は文字のリンクのまま', () => {
  it('✕ にせず、押すと必ず一覧へ行く「一覧へ戻る」の文字を残している', () => {
    // **✕ は「前の画面へ戻る」（`backTargetFor`）で、戻る先は直前に居た画面。** この画面は
    // 壊れた URL・消えたセッションへ来た所なので、前の画面へ戻すと同じ壊れた道を引き返す
    // ことがある。行き先が一定の文字のリンクにしておく（エージェントの仮置き・利用者未承認）
    const src = 読む('App.tsx')
    const 頭 = src.indexOf('function NotFound({')
    expect(頭, 'NotFound が見つからない').toBeGreaterThan(-1)
    const 中 = src.slice(頭, src.indexOf('export default App', 頭))
    expect(中).toContain('一覧へ戻る')
    expect(中).toContain('<Link to={HOME}')
    expect(中).not.toContain('CloseGlyph')
  })
})

describe('設定は歯車', () => {
  it('絵になっていて、読み上げ用の名前が残っている', () => {
    const 中 = 部品(読む('App.tsx'), 'settings-link', '</Link>')
    expect(中).toContain('<GearGlyph />')
    expect(中).toContain('aria-label="設定"')
    expect(中).not.toMatch(/>\s*設定\s*</)
  })

  it('隣の「アカウント」は文字のまま', () => {
    // **要件が名指ししているのは「設定」だけ。** 言われていないものを、
    // 揃えるためだけに変えない
    const 中 = 部品(読む('App.tsx'), 'account-link', '</Link>')
    expect(中).toContain('アカウント')
    expect(中).not.toContain('Glyph')
  })
})
