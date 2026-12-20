/**
 * Enter まわりのキーの割り当て。**端末（[`TerminalPane`]）と入力欄（`Composer`）の
 * 両方がここを見る。**
 *
 * # 何をどう変えているか
 *
 * | キー | 意味 |
 * |---|---|
 * | Enter | **改行** |
 * | Shift+Enter | 改行 |
 * | Ctrl+Enter | **送信** |
 *
 * 長い指示を打つことが多いので、**改行を押しやすいキーへ、送信を意図の要るキーへ**という
 * 割り当てにしている（利用者の指定）。
 *
 * # 2つの入力口で同じ割り当てにする
 *
 * セッション専用画面には入力口が2つある。タブの中の端末と、タブの外に常設された入力欄で、
 * **どちらも同じ画面に見えている**。ここが食い違うと、押した結果が「いまどちらに焦点が
 * あるか」で変わることになり、打っている本人には原因が分からない。
 *
 * 判定を1ファイルへ集約しているのは、片方だけ直して片方が取り残される形を作らないため。
 * ただし**送るものは別**で、端末は下の表のバイト列を送り、入力欄は素のテキストに改行が
 * 入るだけである（改行を含む指示を包むのはサーバの仕事。`session/input.rs`）。
 *
 * | 端末が送る並び | 意味 |
 * |---|---|
 * | `ESC CR` | 改行（既定では送信になってしまう） |
 * | `CR` | 送信 |
 *
 * # 送る並びは推測ではなく実測
 *
 * 起動している claude のバイナリ自身が、`/terminal-setup` で VS Code へ書き込む
 * keybinding を持っている。その中身がこれだった（v2.1.220 で確認）。
 *
 * ```js
 * { key: "shift+enter", command: "workbench.action.terminal.sendSequence",
 *   args: { text: "\x1B\r" } }
 * ```
 *
 * つまり **ESC + CR** を送れば本物は改行として扱う。公式ドキュメントが言う
 * 「Option+Enter で改行」も、Option を Meta として送る＝ESC 前置なので同じ並びになる。
 *
 * # 選択ダイアログのときだけ、Enter は確定になる
 *
 * CLI の TUI は「Yes / No」のような選択も Enter で確定する。Enter を一律に改行へ読み替えて
 * いた頃は、**その確定まで Ctrl+Enter で行うことになっていた**——画面に `Enter to confirm` と
 * 出ているのに素の Enter が効かない、という食い違いがここにあった。しかも **`Ctrl` を持たない
 * スマホでは確定そのものができなかった**。
 *
 * いまは [`isSelectionPrompt`] が画面を見て、選択待ちのときだけ Enter を確定として送る。
 * 押し分けを覚える必要は無くなったが、**`Ctrl+Enter` は画面によらず確定のまま**にしてある
 * ——判定が外れたときの逃げ道を、利用者から取り上げないため。
 *
 * なお `Ctrl+J`（0x0A）は読み替え無しでいまも改行として効く。xterm がそのまま送るため。
 *
 * # 判定は「位置」で決まる。語だけでは決まらない
 *
 * **かつてここには「`Esc to cancel` が選択待ちの唯一の共通点だった」と書いてあったが、
 * それは誤りだった。** 母集団を実行ファイルの解析まで広げると、
 *
 * - `esc to cancel` を**出さない**選択画面が実在する（`Esc to reject all` など）
 * - 選択待ちでない画面に**当たる**（作業中・ログイン待ち・そして**利用者が打った文そのもの**）
 *
 * の両方が起きる。実際、入力欄に `1. 手順を書く` と打っただけで以後 Enter が送信になる、
 * という不具合が出荷されていた。
 *
 * 直し方は語を増やすことではなく、**画面のどこを見るかを絞ること**だった。実物では
 * **案内は最終行に出て、メニューの選択肢は字下げされており、利用者が打つ行は字下げ0**
 * である。この3つで本物と偽物が完全に分かれる。
 *
 * # 口は3つある。答えるものが違う
 *
 * | 口 | 誰が使うか | 何を答えるか |
 * |---|---|---|
 * | [`isSelectionPrompt`] | Enter の読み替え | 選択待ちか（**迷ったら偽**。誤爆すると打ちかけが送信される） |
 * | [`looksSelecting`] | 十字ボタンの出し入れ | 選択待ちらしいか（**迷ったら真**。出しすぎても場所を取るだけ） |
 * | [`inputBoxRows`] | スマホで触った場所の判定 | 入力欄が**画面のどの行にあるか** |
 *
 * **3つ目だけ、答えるものが真偽ではない。** ここは「打てる状態か」を真偽で答えて
 * いた時期があったが、**通常状態では常に真になる**ので、ログの部分を押しても
 * キーボードが出た。要る答えは状態ではなく**場所**だった（設計§13）。
 */

/**
 * 押し分けの判断に使う分だけを取り出した形。
 *
 * React の合成イベントには `isComposing` が無い（`nativeEvent` 側にある）ので、
 * 具体的なイベント型ではなくこの形を受け取る。呼ぶ側が必要な値を並べる。
 *
 * **`shiftKey` は入れない。** 押し分けているのは Ctrl だけなので、判断材料に持たなければ
 * 「Shift の扱いを間違える」余地そのものが無くなる。
 */
export interface EnterKeyState {
  key: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  isComposing: boolean
}

/** 改行として送る並び（ESC + CR）。 */
export const NEWLINE = '\x1b\r'

/** 送信として送る並び（CR）。端末の作法どおり確定は CR。 */
export const SUBMIT = '\r'

/**
 * 選択カーソルとして扱う文字。
 *
 * 実物は `❯` だが、版で変わりうるので近い形を数個持っておく。サーバ側の
 * `session/permission.rs` の `accept_option_key` が落としている顔ぶれに揃えてある。
 */
const SELECTION_CURSORS = '❯>*›▶│'

/** 案内文を探す窓（最終行から何行ぶんか）。実物はすべて**最終行**に出る。 */
const HINT_WINDOW = 3

/** 選択カーソルを探す窓。実物はすべて**下から5行以内**に出る。 */
const CURSOR_WINDOW = 6

/**
 * 巻き戻しの方法を選ぶ画面の選択肢の名前。**v2.1.220 から v2.1.332 まで変わっていない。**
 *
 * この画面は案内の行を持たず、選択肢が5つ以上並ぶ。カーソルが先頭にあると
 * [`CURSOR_WINDOW`] の外へ出るので、選択肢の名前そのもので見分ける。
 */
const REWIND_METHOD_LABELS = [
  'Restore code and conversation',
  'Restore conversation',
  'Restore code',
  'Summarize from here',
  'Summarize up to here',
  'Never mind',
]

/** 選択肢の1行。字下げ1以上で、先頭に `❯` `↓` `↑` と `N.` が付くことがある。 */
const REWIND_METHOD_ROW = new RegExp(
  `^\\s+(?:[❯↓↑]\\s*)?(?:\\d+\\.\\s+)?(${REWIND_METHOD_LABELS.join('|')})\\s*$`,
  'i',
)

/** 巻き戻しの方法の選択肢を探す窓。選択肢6つと、その下の補足の行までを入れる。 */
const REWIND_METHOD_WINDOW = 12

/**
 * キーの案内の形。`Esc to cancel` / `Esc cancel` / `Enter/↓ to select` のどれも拾う。
 *
 * **`to` は任意。** 自動生成のフッタは `Esc cancel · ↑/↓ navigate` の形になり、
 * 「to」が入らない（実行ファイルの解析で確認）。綴りは `Esc` / `esc` / `⎋` に変わる。
 */
const HINT = /(?:^|[\s·([])(esc|⎋|enter|⏎|↵)(?:\/\S+)?\s+(?:to\s+)?([a-z]+)/gi

/**
 * 案内の形をしているが、**選択待ちではない**場面に固有の語。
 *
 * 許す側（`cancel` `close` `skip` …）を並べないのは、**列挙は版が上がるたびに漏れる**から。
 * 禁じる側は2語しかなく、しかも「作業中」という出てはいけない場面に固有なので、
 * こちらのほうが寿命が長い。
 *
 * **位置で絞っても救えない。** どちらも末尾のフッタに出るので、ここを書かないと
 * 作業中ずっと Enter が確定になる。
 */
const NOT_A_PROMPT = new Set(['interrupt', 'stop'])

/** 末尾の空行を落とした行の並び。窓を切る前に必ず通す。 */
function screenLines(screen: string): string[] {
  const lines = screen.split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop()
  }
  return lines
}

/**
 * **利用者が打った行**か（入力欄そのものと、履歴に残る過去の発言）。
 *
 * 実物では、入力欄も過去の発言も**字下げ0**の選択カーソルで始まる。一方メニューの
 * 選択肢は必ず**字下げ1以上**である（`fixtures/` の実測）。**この字下げが、本物と偽物を
 * 分ける唯一の構造情報**なので、案内を探すときもカーソルを数えるときも先に除く。
 *
 * これを除かないと、利用者が `esc to cancel` の意味を尋ねただけで選択待ちと判定される
 * （調査レポート §10-3 で実物の関数を動かして再現した誤爆）。
 */
function isTypedLine(line: string): boolean {
  return (
    line.length > 0 &&
    line.trimStart() === line &&
    SELECTION_CURSORS.includes(line.charAt(0))
  )
}

/** その行に、選択待ちの案内があるか。 */
function hasHint(line: string): boolean {
  if (isTypedLine(line)) {
    return false
  }
  for (const found of line.matchAll(HINT)) {
    if (!NOT_A_PROMPT.has(found[2].toLowerCase())) {
      return true
    }
  }
  return false
}

/** 末尾の窓の中に案内があるか。 */
function hintNearEnd(lines: string[]): boolean {
  return lines.slice(Math.max(0, lines.length - HINT_WINDOW)).some(hasHint)
}

/**
 * 末尾の窓の中にある**メニューの選択肢**（字下げ1以上の選択カーソルで始まる行）の、
 * カーソルより後ろの部分。
 *
 * **空白の種類を当てにしない。** `❯` の直後は、入力欄では NBSP（U+00A0）、選択肢では
 * 通常の半角空白だった（実測）。`trimStart()` はどちらも落とすので、種類を問わずに読める。
 * ただし**落とすのは字下げを見たあと**である。
 */
function menuChoices(lines: string[]): string[] {
  const choices: string[] = []
  for (const line of lines.slice(Math.max(0, lines.length - CURSOR_WINDOW))) {
    const trimmed = line.trimStart()
    if (trimmed === line) {
      // 字下げ0。入力欄か過去の発言であって、選択肢ではない
      continue
    }
    const cursor = trimmed.charAt(0)
    if (cursor && SELECTION_CURSORS.includes(cursor)) {
      choices.push(trimmed.slice(1))
    }
  }
  return choices
}

/**
 * いま画面が「選択して決めるのを待っている」か。**厳しいほう**（Enter の読み替え用）。
 *
 * # 見るのは3つ。どれも位置で窓を絞る
 *
 * | 材料 | 定義 |
 * |---|---|
 * | 末尾の案内 | 最終行から3行以内に、`Esc` / `Enter` に続く語がある（`interrupt` と `stop` は除く） |
 * | 選択カーソル | 下から6行以内に、**字下げ1以上**の `❯` で始まる行がある |
 * | 番号 | その行のカーソルの後ろが `数字.` の形 |
 *
 * ```
 * 厳しい ＝ 末尾の案内 ‖ （選択カーソル ＆ 番号）
 * ```
 *
 * **位置を見ないと誤爆する。** 実物の画面で確かめてある——作業中の画面にも過去の発言の
 * エコー（`❯ 1. …`）が残っているので、語を除外するだけでは止まらない。
 *
 * # 迷ったら「選択待ちではない」と答える
 *
 * 誤判定の重さが逆方向で違う。選択待ちでないのに確定と答えると**打ちかけの文が送信されて
 * しまう**（取り消せない）。逆は「Enter が効かない」だけで、`Ctrl+Enter` を押せば済む。
 * **十字ボタンの出し入れは倒し方が逆**なので、そちらは [`looksSelecting`] を使う。
 */
export function isSelectionPrompt(screen: string): boolean {
  const lines = screenLines(screen)
  if (lines.length === 0) {
    return false
  }
  return (
    hintNearEnd(lines) ||
    menuChoices(lines).some((rest) => /^\s*\d+\./.test(rest))
  )
}

/**
 * いま画面が選択待ち**らしい**か。**緩いほう**（十字ボタンの出し入れ用）。
 *
 * ```
 * 緩い ＝ 厳しい ‖ 選択カーソル
 * ```
 *
 * **番号を要求しない。** 案内が横幅の都合で `+N more` に切られて消えた画面でも、
 * 字下げされたカーソルさえ見えていれば出せる。
 *
 * # なぜ倒し方を変えるのか
 *
 * 外したときの損が逆向きだから。十字ボタンが余計に出ても**場所を取るだけ**で、
 * 入力欄は畳むだけで消さないので何も失わない。逆に出ないと、**`Ctrl` を持たない
 * スマホでは選択肢を選べない**。
 *
 * **厳しいほうを必ず内包する。** 逆転すると「Enter は確定になるのに十字ボタンが
 * 出ない」という、いちばん説明のつかない状態ができる。
 */
export function looksSelecting(screen: string): boolean {
  const lines = screenLines(screen)
  if (lines.length === 0) {
    return false
  }
  return (
    hintNearEnd(lines) ||
    menuChoices(lines).length > 0 ||
    hasScrollHint(lines) ||
    hasRewindMethodList(lines)
  )
}

/**
 * 巻き戻しの方法を選ぶ画面か。
 *
 * # なぜ要るのか（実機・`/rewind` で時点を選んだあと）
 *
 * 選択肢の下に空行と補足の行があるだけで、`Esc` / `Enter` の案内の行が無い。
 * カーソルが既定の「1.」にあると下から7行目になり、[`menuChoices`] の窓（6行）の外へ出て
 * **十字ボタンが消える**。カーソルを下げると窓へ入って出る。
 *
 * # 見るのは選択肢の名前。補足の文は見ない
 *
 * 旧い版には「⚠ Rewinding does not affect files…」の補足があったが、v2.1.332 の
 * 実行ファイルには無い。**文の目印は版が上がると外れる**ので、選択肢の名前を2つ以上
 * 並べて見る。
 *
 * # 入力欄が出ていれば、会話の中の文
 *
 * この画面は入力欄の代わりに出る。**入力欄が見えているなら、選択肢の名前は会話の
 * 本文が引いているだけ**（巻き戻しの説明など）で、選択待ちではない。
 *
 * 緩いほうにだけ足す。厳しいほう（Enter の読み替え）は変えない。
 */
function hasRewindMethodList(lines: string[]): boolean {
  if (findInputBox(lines) !== null) {
    return false
  }
  const found = new Set<string>()
  for (const line of lines.slice(Math.max(0, lines.length - REWIND_METHOD_WINDOW))) {
    if (isTypedLine(line)) {
      continue
    }
    const hit = REWIND_METHOD_ROW.exec(line)
    if (hit) {
      found.add(hit[1].toLowerCase())
    }
  }
  return found.size >= 2
}

/**
 * 「まだ上（下）に N 件ある」という**送りの案内**があるか。
 *
 * # なぜ要るのか（実機・`/rewind`）
 *
 * `/rewind` は**選択肢に番号を持たない**（`❯ (current)`）ので、番号の目印では取れない。
 * 残るのは案内文と字下げカーソルの2つだが、**一覧が長くなるとどちらも視界から外れる**
 * ——実機では `↑ 33 more above` だけが見えている状態になった。
 *
 * **送りの案内は、それ自体が「送って選ぶ一覧」の証拠**である。普通の会話には出ない。
 *
 * # 緩いほうにだけ足す
 *
 * 厳しいほう（Enter の読み替え）には足さない。**あちらの偽陽性は打ちかけの文が
 * 送信されること**で取り消せないが、こちらは十字が余計に出るだけで済む（設計§3）。
 */
function hasScrollHint(lines: string[]): boolean {
  return lines
    .slice(Math.max(0, lines.length - CURSOR_WINDOW))
    .some((line) => /[↑↓]\s*\d+\s+more\b/i.test(line))
}

/**
 * 入力欄の枠に使う罫線（`─`・U+2500）だけでできた行。
 *
 * **選択待ちの区切りは `╌`（U+254C）で、別のグリフである**（`fixtures/` の `permission`
 * で実測）。ここへ `╌` を入れると、選択待ちの区切りが入力欄の枠に化ける。
 *
 * **8 は幅ではなく床である。** 実物は 120桁で 120文字、狭い相手で 45文字（実測）なので
 * 桁数は決め打てない。飾りの短い横線を拾わないためだけに床を置いている。
 */
const RULE_LINE = /^─{8,}$/

/** 入力欄の枠を探す窓。実物は末尾5行以内に収まる（フッタ2行ぶんの余裕を足してある）。 */
const INPUT_BOX_WINDOW = 8

/** 画面の行の範囲。**両端を含む**（0 起点・可視領域の中での番号）。 */
export interface RowRange {
  top: number
  bottom: number
}

/**
 * 入力欄が**画面のどの行にあるか**を返す。**触った場所で入力可能を決めるための口**（設計§13）。
 *
 * ```
 * ────────────   ← top（上の罫線）
 * ❯ 打った文
 *   折り返した続き
 * ────────────   ← bottom（下の罫線）
 * ```
 *
 * # 状態ではなく範囲を返す
 *
 * かつて同じ判定が `acceptsTyping`（打てる状態か）という**真偽**を答えていたが、
 * それでは要件を満たせなかった——**プロンプトが出ている通常状態では常に真**なので、
 * ログの部分を押してもキーボードが出る。利用者が求めていたのは「状態」ではなく
 * **「場所」**だった（実機の観測・2026-09-05）。判定の中身は同じで、**答え方だけを
 * 変えて戻してある。**
 *
 * # 罫線に挟まれているかまで見る
 *
 * **過去の発言のエコーも字下げ0で写る。** `permission` の実物には、利用者が打った
 * `❯ report.txt というファイルを作って…` が残ったまま選択待ちになっている——
 * 字下げ（[`isTypedLine`]）だけを見ると、この行が入力欄に化ける。**罫線に挟まれて
 * いるかまで見ると、生きている入力欄とエコーが分かれる**（実物15枚で確認）。
 *
 * # 枠の線も範囲に入れる
 *
 * 返すのは**描かれた枠そのもの**で、上下の罫線を含む。中身だけにすると、実機では
 * 1行（10px 前後）しか的が無く、指では狙えない。**枠の外へは広げない**——余白まで
 * 含めると「関係ない所を押したのに入力可能になる」という、直そうとしている症状に戻る。
 *
 * # 見つからなければカーソルの行へ落とす
 *
 * 枠を出さない画面（起動直後・全画面の TUI）でも、打つ道を失わせない。**遡って
 * カーソルが画面の外に居るときは、どの行とも一致しない**——ログを読んでいる最中に
 * 打ち始めることにはならない。
 *
 * @param rows 可視領域の**物理行**。折り返しを繋いだ論理行を渡してはいけない
 *   （繋ぐと行番号がずれ、触った場所と対応しなくなる）
 * @param cursorRow カーソルの居る行（可視領域の 0 起点）。画面の外なら範囲外の値でよい
 */
export function inputBoxRows(rows: string[], cursorRow: number): RowRange | null {
  let last = rows.length - 1
  while (last >= 0 && rows[last].trim() === '') {
    last -= 1
  }
  if (last < 0) {
    return null
  }
  const box = findInputBox(rows, last)
  if (box !== null) {
    return box
  }
  if (cursorRow < 0 || cursorRow >= rows.length) {
    return null
  }
  return { top: cursorRow, bottom: cursorRow }
}

/** 罫線に挟まれた入力欄の枠を、末尾の窓の中から探す。`last` は末尾の空行を除いた最終行。 */
function findInputBox(rows: string[], last = rows.length - 1): RowRange | null {
  for (let i = Math.max(0, last + 1 - INPUT_BOX_WINDOW); i + 2 <= last; i += 1) {
    if (!RULE_LINE.test(rows[i].trimEnd()) || !isTypedLine(rows[i + 1])) {
      continue
    }
    // **打った文が長いと、枠は縦に伸びる。** 折り返したぶんの続きを跨いで、
    // 閉じの罫線を探す——ここを `rows[i + 2]` に決め打つと、**長い文を打っている
    // 最中だけ枠が見つからなくなる**。長文こそ、取りこぼしたときの損が大きい。
    //
    // **跨いでよいのは罫線でない行だけ。** 罫線に当たったらそこで閉じる（当たらずに
    // 窓を出たら、枠ではなかったということ）。
    for (let j = i + 2; j <= last; j += 1) {
      if (RULE_LINE.test(rows[j].trimEnd())) {
        return { top: i, bottom: j }
      }
      if (isTypedLine(rows[j])) {
        // 次の入力欄の始まり。ここまでで閉じていないなら枠ではない
        break
      }
    }
  }
  return null
}

/**
 * その行が範囲の中か。**範囲が無ければ、どの行も外**（＝入力可能にはしない）。
 *
 * 触った場所を測るのは呼ぶ側（`TerminalPane`）の仕事で、**ここは数の比べ方だけ**を
 * 持つ。混ぜると jsdom が寸法を持たないぶん、単体テストが何も確かめないまま緑になる
 * （`lib/reorder.ts` と `lib/useReorder.ts` の分け方と同じ理由）。
 */
export function rowInRange(range: RowRange | null, row: number): boolean {
  return range !== null && row >= range.top && row <= range.bottom
}

/**
 * 端末へ送る前にキーを読み替える。読み替えが要らなければ `null`。
 *
 * 対象は **keydown の Enter だけ**に絞る。絞らないと次の事故が起きる。
 *
 * | 除く対象 | 理由 |
 * |---|---|
 * | `keydown` 以外 | 横取りの口は keypress でも呼ばれるので、二重に送ってしまう |
 * | Alt / Meta が一緒 | Alt+Enter は端末の作法で既に ESC 前置になる。奪うと二重に前置する |
 * | IME の変換中 | 変換確定の Enter を改行と取り違える（Composer が見ているのと同じ理由） |
 *
 * **除外は画面を見る前に効かせる。** 変換確定の Enter を確定と取り違えないことのほうが先で、
 * しかもそうすれば既存の振る舞いを1バイトも変えずに済む。
 *
 * # 画面は「読む関数」で受け取る
 *
 * 横取りの口は**すべてのキー**で呼ばれるので、画面テキスト（40行×120桁）を毎打鍵で
 * 組み立てると、打つたびに無駄が乗る。関数で受け取れば、**素の Enter のときにしか
 * 呼ばれない**——除外に当たった場合も、`Ctrl+Enter` の場合も、読まずに答えが決まる。
 *
 * @param readScreen いま見えている画面（可視領域だけ）を返す。**呼ばれないことがある**
 */
export function terminalKeyOverride(
  event: KeyboardEvent,
  readScreen: () => string,
): string | null {
  if (event.type !== 'keydown' || event.isComposing) {
    return null
  }
  if (event.key !== 'Enter') {
    return null
  }
  if (event.altKey || event.metaKey) {
    return null
  }
  // Shift の有無は改行かどうかに影響しない（xterm は Enter に修飾キーを見ておらず、
  // Shift+Enter でも素の Enter と同じ CR を送る）。押し分けるのは Ctrl だけ
  if (event.ctrlKey) {
    return SUBMIT
  }
  // 選択待ちの画面でだけ、素の Enter も確定として送る
  return isSelectionPrompt(readScreen()) ? SUBMIT : NEWLINE
}

/**
 * 入力欄（`Composer`）で、そのキーを「送信」と解釈するか。
 *
 * **Ctrl+Enter だけが送信**で、それ以外の Enter は何もしない（textarea の既定がそのまま
 * 改行として働く）。除く対象は端末側（[`terminalKeyOverride`]）と揃えてある。
 *
 * | 除く対象 | 理由 |
 * |---|---|
 * | Alt / Meta が一緒 | 端末側が読み替えを避ける組み合わせ。片方だけ送信になると、同じキーが画面によって違う意味になる |
 * | IME の変換中 | 変換確定の Enter を送信と取り違える |
 */
export function isComposerSubmit(event: EnterKeyState): boolean {
  if (event.key !== 'Enter' || event.isComposing) {
    return false
  }
  if (event.altKey || event.metaKey) {
    return false
  }
  // Shift は見ない。押し分けるのは Ctrl だけ
  return event.ctrlKey
}

/**
 * 候補の一覧が出ている間だけ効く押し分けの、判断材料。
 *
 * **[`EnterKeyState`] に `shiftKey` を足すのではなく、こちらへ広げる。** あちらに足すと
 * [`isComposerSubmit`] の判断材料が増え、「Shift の扱いを間違える余地そのものが無い」と
 * いう性質が壊れる。**Shift を見る必要があるのは候補が出ているときだけ**である
 * （Shift+Enter は候補が出ていても改行のまま）。
 */
export interface CandidateKeyState extends EnterKeyState {
  shiftKey: boolean
}

/**
 * 候補の一覧が出ているとき、そのキーを「選んでいるものに決める」と解釈するか。
 *
 * | キー | 出ているとき | 閉じているとき |
 * |---|---|---|
 * | Enter | **確定**（ただし下記の「選んでいないとき」を除く） | 改行（既定のまま） |
 * | Tab | **確定** | 既定のまま |
 * | Shift+Enter | 改行 | 改行 |
 * | Ctrl+Enter | **送信**（[`isComposerSubmit`] の担当） | 送信 |
 *
 * # 選んでいないときの Enter は奪わない（設計§20-5）
 *
 * あいまい一致の層は**どれも選ばれていない状態で開く**。当たりを緩めるということは
 * **今日0件だった入力が1件以上になる**ということなので、そのまま「候補が出ていれば
 * Enter は確定」を続けると、**本文の途中に `/なにか` と書いて改行しようとした瞬間に
 * 補完される**。`選んでいる` に偽を渡すと、Enter だけが素通りする。
 *
 * **Tab は選んでいなくても確定する。** 明示的に補完を求める操作なので奪ってよい——
 * 逆に ↑↓ で選んだ後は Enter も確定する（`選んでいる` が真になる）。**「あいまいでは
 * Enter を一切使わせない」にはしない**。選んでから送る道が消えるためで、
 * 本家も v2.1.236 で同じ向きへ戻している（あいまい一致だけでの Enter 実行をやめ、
 * 前方一致とエイリアスは従来どおり即実行）。
 *
 * # `open` が偽なら必ず偽を返す
 *
 * **これがこの関数のいちばん大事な性質である。** 候補が閉じている間は、この口が
 * 何も奪わない——呼ぶ側は素通りして既存の経路へ落ち、素の Enter は textarea の既定
 * どおり改行になる。**ここが崩れると、候補と関係なく Enter が改行でなくなる**という、
 * このイシューでいちばん重い回帰になる。
 *
 * # Ctrl / Alt / Meta が付いていたら渡さない
 *
 * **Ctrl+Enter＝送信は状態によらず不変**（ガイドライン「Enter の割り当ては、端末と
 * 入力欄で必ず揃える」）。ここで奪うと、同じ画面にある2つの入力口で Ctrl+Enter の
 * 意味が変わってしまう。Alt / Meta も端末側（[`terminalKeyOverride`]）が読み替えを
 * 避ける組み合わせなので、揃えて外す。
 *
 * # 変換中は渡さない
 *
 * 日本語の変換確定の Enter を奪うと**変換そのものができなくなる**。既存の2つの口が
 * 同じ配慮をしているので、同じ形で書く。
 */
export function isCandidateAccept(
  event: CandidateKeyState,
  open: boolean,
  選んでいる = true,
): boolean {
  if (!open || event.isComposing) {
    return false
  }
  if (event.ctrlKey || event.altKey || event.metaKey) {
    return false
  }
  if (event.key === 'Tab') {
    // **選んでいなくても確定する。** 明示的に補完を求める操作なので奪ってよい
    return !event.shiftKey
  }
  // Shift+Enter は候補が出ていても改行のまま。
  // **選んでいない Enter も改行のまま**（設計§20-5）
  return event.key === 'Enter' && !event.shiftKey && 選んでいる
}

/** 候補の一覧に対する、確定以外の操作。 */
export type CandidateMove = 'up' | 'down' | 'close'

/**
 * 候補の一覧が出ているとき、そのキーを一覧の操作として解釈するか。要らなければ `null`。
 *
 * | キー | 意味 |
 * |---|---|
 * | ↑ | 1つ上を選ぶ |
 * | ↓ | 1つ下を選ぶ |
 * | Esc | 閉じる |
 *
 * [`isCandidateAccept`] と同じく、**`open` が偽なら必ず `null`**——閉じている間は
 * ↑ も Esc も奪わない。とくに ↑ は、**入力欄が空のときに送信を取り消す**という
 * 既存の割り当てを持っている（`Composer` の `ArrowUp` の枝）。奪うと取り消せなくなる。
 *
 * **修飾キーが付いていたら渡さない。** 素の ↑ ↓ Esc だけを見る。
 */
export function isCandidateMove(
  event: CandidateKeyState,
  open: boolean,
): CandidateMove | null {
  if (!open || event.isComposing) {
    return null
  }
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return 'up'
  if (event.key === 'ArrowDown') return 'down'
  if (event.key === 'Escape') return 'close'
  return null
}

/**
 * 入力履歴を巡るキーか（設計§4-6）。素の ↑ ↓ だけで、変換中と修飾キー付きは含めない。
 *
 * 履歴が実際に動くかは、入力欄の状態（空か・複数行のどの行か・巡りの途中か）で決まるので、
 * それは `lib/inputHistory.ts` が見る。ここは「キーの形」だけを持つ。
 */
export function historyDirectionOf(event: CandidateKeyState): 'older' | 'newer' | null {
  if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return 'older'
  if (event.key === 'ArrowDown') return 'newer'
  return null
}

export function isPlainEscape(event: CandidateKeyState): boolean {
  return (
    event.key === 'Escape' &&
    !event.isComposing &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey
  )
}

/**
 * 端末へ頼めるキー。**意味であって、バイト列ではない**（設計§5）。
 *
 * 十字ボタンは `'up'` と頼むだけで、何バイト送られるかを知らない。押す側が独自に
 * 組み立てる余地が構造的に無いので、「Enter の扱いを直したのに十字ボタンだけ
 * 取り残される」という、このファイルがまさに防ごうとしている失敗を型で消せる。
 */
export type TerminalKey =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'esc'
  | 'ctrl-x'
  | 'ctrl-s'
  | 'tab'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'

/**
 * 画面の中継（操作の強化 設計§4-5）が出す数字キー。**選択肢の番号を、そのまま1打で押す**ための
 * もので、`TerminalKey` の数字の腕と同じ並びに保つ。
 */
export const RELAY_DIGIT_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const

/** 矢印の終端バイト。前置きが `ESC [` か `ESC O` かはモードで決まる。 */
const CURSOR_FINAL: Record<'up' | 'down' | 'right' | 'left', string> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
}

/**
 * キーを端末へ送るバイト列に直す。**バイト列を知るのはここだけ**（設計§5）。
 *
 * # 矢印の符号は読んで選ぶ
 *
 * `ESC [ A`（ノーマル）と `ESC O A`（アプリケーション）を分けているのは DECCKM で、
 * 実測では claude はこれを立てず、しかも**両方を受ける**（調査レポート §2-1）。つまり
 * 今日は決め打ちでも動く。それでも読んで選ぶのは、`term.modes` がすぐそこにあり
 * **読むコストがゼロ**だからで、tmux の `send-keys` も同じことをしている。
 *
 * 立っているかを**知らない**とき（`undefined`）は CSI 側へ落とす。知らないことを
 * 「立っていない」と同じ扱いにするのは、そちらが既定だからである。
 *
 * @param applicationCursorKeys `term.modes.applicationCursorKeysMode`。読めなければ `undefined`
 */
export function sequenceFor(
  key: TerminalKey,
  applicationCursorKeys: boolean | undefined,
): string {
  if (key === 'enter') {
    // 確定は CR。端末の作法どおりで、Ctrl+Enter が送るものと同じ
    return SUBMIT
  }
  if (key === 'esc') {
    return '\x1b'
  }
  if (key === 'ctrl-x') {
    return '\x18'
  }
  if (key === 'ctrl-s') {
    return '\x13'
  }
  if (key === 'tab') {
    return '\t'
  }
  if (key === 'up' || key === 'down' || key === 'left' || key === 'right') {
    const prefix = applicationCursorKeys === true ? '\x1bO' : '\x1b['
    return prefix + CURSOR_FINAL[key]
  }
  return key
}

/**
 * 探す窓の押し分けに使う分だけを取り出した形
 * （`ファイルビュアの中を Ctrl+F で探せるようにする` 要件）。
 *
 * **[`EnterKeyState`] に `shiftKey` を足すのではなく、こちらへ広げる。**
 * [`CandidateKeyState`] が同じ理由で分かれている——あちらに足すと
 * [`isComposerSubmit`] の判断材料が増え、「Shift の扱いを間違える余地そのものが無い」
 * という性質が壊れる。
 */
export interface FindKeyState extends EnterKeyState {
  shiftKey: boolean
}

/**
 * そのキーを「探す窓を開く」と解釈するか。**Ctrl+F と Ctrl+G。**
 *
 * # なぜブラウザから奪うのか
 *
 * ブラウザの探索は**画面全体**が対象で、この画面にはセッションの区画・履歴・入力欄・
 * サイドバーのファイル名が同居している。**本文の外の当たりに混ざる**ので、件数も送りも
 * 当てにならない。「開いているファイルの中だけ」はブラウザ側の機能では満たせない。
 *
 * # Ctrl+G を「次へ」から広げた（2026-09-08）
 *
 * **要件は「Ctrl+F が開く、Ctrl+G が次へ」と慣例どおりに決めていた**が、利用者の指定で
 * **どちらでも開く**へ広げた。**窓が閉じている間の「次へ」には送る先が無い**ので、
 * 広げても失うものが無い——**窓が開いている間の Ctrl+G は、いままでどおり「次へ」**
 * である（そちらは [`findKeyAction`] が先に食う。窓の中の keydown は外へ渡さない）。
 *
 * # ただし奪うのは、探せるときだけ
 *
 * **この関数はキーの形しか見ない。** 「いま探せるか」は呼ぶ側が持っており、
 * 探せないときは `preventDefault` を呼ばずにブラウザへそのまま渡す——ファイルビュアを
 * 開いていない画面でまで奪うと、ブラウザ本来の探索を取り上げることになる。
 *
 * # 変換中は渡さない
 *
 * 既存の3つの口（[`isComposerSubmit`]・[`isCandidateAccept`]・[`candidateMove`]）と
 * 同じ配慮。
 *
 * # Meta は見ない
 *
 * 利用者が名指ししたのは Ctrl+F で、動かす機械は WSL と Android である。
 * **Alt / Meta が付いていたら渡さない**のは、端末側（[`terminalKeyOverride`]）が
 * 読み替えを避ける組み合わせに揃えるため。
 */
export function isFindOpen(event: FindKeyState): boolean {
  if (event.isComposing || event.altKey || event.metaKey) {
    return false
  }
  if (!event.ctrlKey) {
    return false
  }
  const key = event.key.toLowerCase()
  // **Ctrl+G も開く**（利用者の指定・2026-09-08）
  return key === 'f' || key === 'g'
}

/** 探す窓が開いている間の操作。 */
export type FindMove = 'next' | 'prev' | 'close'

/**
 * 探す窓が開いているとき、そのキーを送り／閉じと解釈するか。要らなければ `null`。
 *
 * | キー | 意味 |
 * |---|---|
 * | Enter ／ Ctrl+G | 次の当たりへ |
 * | Shift+Enter ／ Ctrl+Shift+G | 前の当たりへ |
 * | Esc | 閉じる |
 *
 * **慣例に倣う**（要件）。Chrome も Firefox も Ctrl+F が「開く」、Ctrl+G が「次へ」で
 * ある。探す操作は利用者が他のあらゆるソフトで毎日使っているので、**ここだけ違うと
 * 覚え直しが要る。**
 *
 * **窓の入力欄での Enter は「次へ」であって、指示の送信ではない。** 呼ぶ側が窓の中で
 * この口を先に通し、当たったら他へ渡さない。
 */
export function findKeyAction(event: FindKeyState): FindMove | null {
  if (event.isComposing || event.altKey || event.metaKey) {
    return null
  }
  if (event.key === 'Escape') {
    // **Esc は素のときだけ。** 修飾付きは窓の外の割り当てへ渡す
    return event.ctrlKey || event.shiftKey ? null : 'close'
  }
  if (event.key === 'Enter') {
    return event.ctrlKey ? null : event.shiftKey ? 'prev' : 'next'
  }
  if (event.ctrlKey && (event.key === 'g' || event.key === 'G')) {
    return event.shiftKey ? 'prev' : 'next'
  }
  return null
}
