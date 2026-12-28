//! 擬似 claude（`fake-claude` バイナリ）との取り決め。
//!
//! バイナリ本体と、それを起動するテストの両方から参照する定数と補助関数を置く。
//! マーカー文字列を1箇所にまとめておかないと、片方だけ変えたときに「出力を待ち続けて
//! タイムアウトする」という原因の分かりにくい失敗になる。

use std::path::PathBuf;

/// 起動完了を示すマーカー。テスト側はこれを待ってから入力を送る。
pub const READY_MARKER: &str = "[fake-claude] ready";
/// 1行処理したことを示す行頭。
pub const RECEIVED_PREFIX: &str = "[fake-claude] received: ";
/// `dump` が書き出す起動引数の行頭。
pub const ARGV_PREFIX: &str = "[fake-claude] argv: ";
/// `dump` が書き出す環境変数の行頭。
pub const ENV_PREFIX: &str = "[fake-claude] env: ";
/// `dump` の出力が終わったことを示すマーカー。ここまで読めば全件揃っている。
pub const DUMP_END_MARKER: &str = "[fake-claude] dump-end";
/// `flood` の出力が終わったことを示すマーカー。
pub const FLOOD_END_MARKER: &str = "[fake-claude] flood-end";

/// [`overdraw`] が描き終えた印。
///
/// **行を流さずに置く**ので、画面の下に出ている一覧は押し出されない。読み手は生の
/// バイト列を走査するだけなので、位置決めして書いても見つけられる。
pub const OVERDRAW_END_MARKER: &str = "[fake-claude] overdraw-end";

/// [`tree_block`] が描き終えた印。
///
/// **行を流さずに置く**ので、いちばん下に描いた一覧は押し出されない。
pub const TREE_END_MARKER: &str = "[fake-claude] tree-end";
pub const ASK_DIALOG: &str = "15秒おきの確認を、どうやって行いますか？| | ❯ 1. ブラウザ側の状態だけを見る|   2. 毎回実際にページを読みに行く|   3. Type something.| |Enter to select · Tab/Arrow keys to navigate · Esc to cancel";
/// `hook` がフックコマンドを実行し終えたことを示す行頭。
///
/// 実行が終わってから出すので、テストはこれを待てば「ダッシュボード側が受け取り終えた」と
/// みなせる。マーカーが無いと、状態が変わるより先に検証へ進んでしまう。
pub const HOOK_SENT_PREFIX: &str = "[fake-claude] hook-sent: ";
/// `hook` に失敗したことを示す行頭（設定が読めない・イベントが無い等）。
pub const HOOK_FAILED_PREFIX: &str = "[fake-claude] hook-failed: ";
/// `jsonl` がトランスクリプトへ追記し終えたことを示す行頭。
///
/// 追記が済んでから出すので、テストはこれを待てば「パーサが読める状態になった」あとの
/// 検証へ進める。マーカーが無いと、書き終わる前に画面を見に行ってしまう。
pub const JSONL_APPENDED_PREFIX: &str = "[fake-claude] jsonl-appended: ";
/// `jsonl` に失敗したことを示す行頭。
pub const JSONL_FAILED_PREFIX: &str = "[fake-claude] jsonl-failed: ";

/// `queue` が待ち行列へ1件入れたことを示す行頭
/// （作業中に送った追加メッセージ テスト計画フェーズ1）。
///
/// **待てる同期点を必ず1つ作る**のが、このバイナリへ命令を足すときの掟である
/// （`jsonl` と同じ）。無いと、書き終わる前に画面を見に行って落ちる。
pub const QUEUED_PREFIX: &str = "[fake-claude] queued: ";
/// `dequeue` が待ち行列から1件取り出したことを示す行。
pub const DEQUEUED_MARKER: &str = "[fake-claude] dequeued";
pub const ABSORBED_MARKER: &str = "[fake-claude] absorbed";
/// `said` が本物の発言レコードを1件書いたことを示す行頭。
pub const SAID_PREFIX: &str = "[fake-claude] said: ";
/// `replied` がアシスタントの発言レコードを1件書いたことを示す行頭。
///
/// **`jsonl` で代用できない。** 手持ちのフィクスチャには `queue-operation` が
/// 入っているものがあり、その `dequeue` は**行列の先頭を落とす**（`retire_front`）
/// ので、待たせている本人の指示が巻き添えで畳まれる。**「待っているあいだに
/// エージェントの発言だけが届く」を作るには、発言だけを書く口が要る。**
pub const REPLIED_PREFIX: &str = "[fake-claude] replied: ";
/// 画面サイズが変わった（SIGWINCH を受けた）ときのマーカー。`<cols>x<rows>` が続く。
///
/// 本物の claude も SIGWINCH には反応する（再描画で応える）。擬似はテストが読める形で
/// 応える——「PTY のリサイズが子まで届いた」ことを PTY の外から観測する唯一の口になる
/// （PTY のサイズに getter は無く、fake-claude はサイズ依存の描画もしないため）。
pub const RESIZED_PREFIX: &str = "[fake-claude] resized: ";
/// `crash` で自ら異常終了する直前のマーカー。
pub const CRASH_MARKER: &str = "[fake-claude] crash";
/// `Esc` を2回受けて入力欄を畳んだときのマーカー（画像添付 設計§21 読み替え3）。
///
/// **本物は画面から消えるだけで何も言わない。** ここでマーカーを出すのは、
/// 「消えた」ことを PTY の外から観測する口が他に無いためで、`RESIZED_PREFIX` と
/// 同じ立場にある。畳めたかどうかは**次に送るときに二重添付になるか**を分けるので、
/// 確かめられない状態にはしておけない。
pub const CANCELLED_MARKER: &str = "[fake-claude] input-cancelled";
/// 終了時のマーカー。
pub const BYE_MARKER: &str = "[fake-claude] bye";
/// `flood` が繰り返し吐くパターン。ASCII のみで、端末の制御シーケンスを含まない。
///
/// 64バイトごとに改行を入れているのは、実際の CLI 出力に近づけるため。改行の無い
/// 数MBの1行はブラウザ側の折り返し処理だけが重くなり、測りたいもの（配信とフロー制御）が
/// 見えにくくなる。
pub const FLOOD_PATTERN: &[u8] = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abc\n";

/// 権限モードのフッタを書き出すときの行頭。
///
/// 本物の TUI は `⏸ manual mode on · ? for shortcuts` のような行を画面下部に出し続ける。
/// ダッシュボードはそこからモードを読む（設計§11）ので、擬似 claude も**本物と同じ語句**を
/// 出す。語句が違うと、擬似では読めるのに本物では読めない（またはその逆）という
/// 一番たちの悪いずれ方になる。
pub const FOOTER_PREFIX: &str = "[fake-claude] footer: ";

/// 権限モード（正規値）と、本物が出すフッタの語句の対応。
///
/// 巡回の順序でもある。本物の実測（設計§11）に合わせて
/// `default → acceptEdits → plan` を基本とし、`bypassPermissions` は**起動時に
/// 指定した場合だけ**先頭へ加わる。`dontAsk` と `auto` は巡回に入らない。
pub const FOOTER_LABELS: &[(&str, &str)] = &[
    ("default", "⏸ manual mode on"),
    ("acceptEdits", "⏵⏵ accept edits on"),
    ("plan", "⏸ plan mode on"),
    ("auto", "⏵⏵ auto mode on"),
    ("dontAsk", "⏵⏵ don't ask on"),
    ("bypassPermissions", "⏵⏵ bypass permissions on"),
];

/// Shift+Tab の巡回に入るモード（`bypassPermissions` 起動時を除く）。
pub const CYCLE_MODES: &[&str] = &["default", "acceptEdits", "plan"];

/// 全承認をスキップで起動したときに出す、責任の受諾を尋ねる画面。
///
/// 本物では一度受け入れると以後出ないため実測できていない（設計§11）。ここでは
/// **必ず出す**ことで、ダッシュボード側の自動応答を毎回検証できるようにする。
/// 既定の選択肢が「いいえ」である点も本物の説明に合わせてある。
pub const BYPASS_NOTICE: &str = "\
WARNING: Claude Code running in Bypass Permissions mode
By proceeding, you accept all responsibility for actions taken without permission checks";

/// 責任の受諾の選択肢。**既定は「いいえ」の側**（本物の説明に合わせてある）。
pub const BYPASS_OPTIONS: &[&str] = &["1. No, exit", "2. Yes, I accept"];

/// 作業ディレクトリにこのファイルがあると、起動直後にフォルダ信頼の確認を出す。
/// 中身が `yes-first` なら「信頼する」が先頭の古い並び、それ以外は「終了」が先頭の新しい並び。
pub const TRUST_MARKER_FILE: &str = ".fake-claude-trust";

/// フォルダ信頼の確認の見出し（`fixtures/synthetic/screens/trust-no-first.txt` の上の部分）。
pub const TRUST_NOTICE: &str = "\
Accessing workspace:

/home/dashboard-user/work/sample

Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
project, or work from your team). If not, take a moment to review what's in this folder first.

Claude Code'll be able to read, edit, and execute files here.

Security guide
";

/// 信頼の確認の選択肢。**番号は無く、「終了」が先頭でカーソルもそこ**（2.1.263 以降）。
pub const TRUST_OPTIONS_NO_FIRST: &[&str] = &["No, exit", "Yes, I trust this folder"];

/// 信頼の確認の選択肢。「信頼する」が先頭の古い並び（番号は付けない）。
pub const TRUST_OPTIONS_YES_FIRST: &[&str] = &["Yes, I trust this folder", "No, exit"];

/// 信頼の確認で「信頼する」を確定したことを示すマーカー。
pub const TRUST_ACCEPTED_MARKER: &str = "[fake-claude] trust-accepted";

/// 選択ダイアログの末尾に本物が出す案内。
///
/// **3種すべてがこれを出す**ことを実測した（v2.1.228。`fixtures/v2.1.228/screens/`）。
/// Enter の側の文言は画面ごとに違う（`confirm` ／ `continue` ／ そもそも出さない）が、
/// `Esc to cancel` だけは共通で、**ブラウザはこれを選択待ちの目印にしている**
/// （ローカルイシュー「送信以外の操作も Ctrl+Enter になっている」設計§4）。
///
/// 擬似 claude が出さないと、あの判定が E2E で一度も踏まれない。
pub const DIALOG_HINT: &str = "Enter to confirm · Esc to cancel";

/// 選択ダイアログを、いま選ばれている位置ごと描く。
///
/// 本物は**方向キーで選択が動き、Enter で確定する**。番号を打つ形しか受け付けないと、
/// ブラウザの Enter が確定として届くことを確かめられない。
///
/// # 選択肢は字下げする
///
/// 実物は選択カーソルを**1つ字下げして**描く（`fixtures/v2.1.228/screens/` の
/// `permission` と `trust` が字下げ1、`rewind` が2）。一方、**字下げ0 の `❯` は
/// 入力欄と過去の発言のエコー**で、選択待ちではない——同じ画面の中に両方が出る。
///
/// ブラウザ側の判定はこの差を「本物と偽物を分ける唯一の構造情報」として使う
/// （ローカルイシュー「スマホで方向キーが要る場面に十字ボタンを出す」設計§3）。
/// **字下げ0 のまま描くと、その経路が E2E で一度も踏まれない。**
pub fn render_dialog(header: &str, options: &[&str], selected: usize) -> String {
    let mut out = String::from(header);
    for (index, option) in options.iter().enumerate() {
        let cursor = if index == selected { "❯" } else { " " };
        out.push('\n');
        out.push(' ');
        out.push_str(cursor);
        out.push(' ');
        out.push_str(option);
    }
    out.push('\n');
    out.push_str(DIALOG_HINT);
    out
}

/// 受諾の選択肢が選ばれたことを示すマーカー。
pub const BYPASS_ACCEPTED_MARKER: &str = "[fake-claude] bypass-accepted";

/// 本物の入力欄を挟む線。欄より狭い端末でも折り返さない長さにする。
pub const INPUT_BOX_RULE: &str = "────────────────────";

/// 作業ディレクトリにこのファイルがあると、本物と同じように振る舞う入力欄を出す
/// （打った文が欄に入り、確定で消える）。中身は空白で区切った次の指定。
///
/// - `boot=<ミリ秒>`：起こしてからこの間は欄を出さず、届いた確定を捨てる
/// - `dialog=<ミリ秒>`：起こしてからこの間は、欄の代わりに選ぶ画面を出す
/// - `swallow=<回数>`：欄が出た後、この回数の確定を捨てる
/// - `then=other`／`then=dialog`：確定を1回受けた後、別の文が欄に入る／選ぶ画面になる
pub const INPUT_BOX_MARKER_FILE: &str = ".fake-claude-box";
/// 本物と同じ入力欄を出しているときに、起きたことを作業ディレクトリへ書き足す先。
pub const INPUT_BOX_LOG_FILE: &str = ".fake-claude-box.log";
/// 本物と同じ入力欄を出しているときに、起きたことを1件ずつ書く行頭。
pub const BOX_EVENT_PREFIX: &str = "[fake-claude] box: ";

/// モードの正規値からフッタの語句を引く。
pub fn footer_for(mode: &str) -> &'static str {
    FOOTER_LABELS
        .iter()
        .find(|(value, _)| *value == mode)
        .map(|(_, label)| *label)
        .unwrap_or("⏸ manual mode on")
}

/// `/model <値>` を受け取ったことを示す行頭。
pub const MODEL_SET_PREFIX: &str = "[fake-claude] model-set: ";

/// `/branch` で会話が枝分かれし、**CLI 側のセッションIDが張り替わった**ことを示す行頭。
///
/// 続けて新しいIDを書く。**本物の `/branch` は押した席をそのまま枝にする**ので、
/// ここも同じく「同じプロセスのまま、名乗るIDだけが変わる」形で模す
/// （ブランチ設計§3-2 の待ち①が見ているのは、まさにこの張り替えである）。
///
/// **画面の出力を読ませるための印ではない。** ダッシュボードが張り替えを知る経路は
/// あくまでフックで、この行はテストが「擬似が枝になった瞬間」を掴むためだけに在る。
pub const BRANCHED_PREFIX: &str = "[fake-claude] branched: ";

/// 注入された `statusLine` を実行し終えたことを示す行頭。
///
/// **出すのは応答契機のときだけ。** `refreshInterval` の周期実行は別スレッドで走るので、
/// そちらから標準出力へ書くと本文と混ざる。周期のほうは「ダッシュボードの
/// `SessionMeta` が更新される」ことで観測する。
pub const STATUS_LINE_SENT_PREFIX: &str = "[fake-claude] statusline-sent: ";

/// 会話が進んだ状態でモデルを変えようとしたときに本物が出す確認画面（設計§11 で実測）。
///
/// 選択肢の番号を読んでから答える、というダッシュボード側の作法を検証するために出す。
/// **既定のカーソルは「はい」の側**という点も本物に合わせてある。
pub const MODEL_SWITCH_NOTICE: &str = "\
Switch model?
This conversation is cached for the current model. Switching means the full history
gets re-read on your next message.";

/// モデル切替の確認の選択肢。**既定は「はい」の側**（本物に合わせてある）。
pub const MODEL_SWITCH_OPTIONS: &[&str] = &["1. Yes, switch", "2. No, go back"];

/// モデルの別名が解決される先（本物の実測。設計§11）。
///
/// `(別名, CLI が名乗るフルID, 表示名)` の3つ組。**日付が付くものと付かないものがある**
/// のも実物どおりで、`id` から版番号を取り出してはいけないことの根拠になっている。
pub const MODEL_RESOLUTIONS: &[(&str, &str, &str)] = &[
    ("default", "claude-sonnet-5", "Sonnet 5"),
    ("best", "claude-fable-5", "Fable 5"),
    ("fable", "claude-fable-5", "Fable 5"),
    ("opus", "claude-opus-5", "Opus 5"),
    ("sonnet", "claude-sonnet-5", "Sonnet 5"),
    ("haiku", "claude-haiku-4-5-20251001", "Haiku 4.5"),
    ("opusplan", "claude-opus-5", "Opus 5"),
    ("opus[1m]", "claude-opus-5", "Opus 5"),
    ("sonnet[1m]", "claude-sonnet-5", "Sonnet 5"),
];

/// 別名を `(フルID, 表示名)` に解決する。
///
/// 表に無い値は**そのまま通す**。本物も知らない別名を受け取りうる（利用者がフルIDを
/// 直に打つ場合など）ので、ここで弾くと擬似のほうが厳しくなってしまう。
pub fn resolve_model(alias: &str) -> (String, String) {
    MODEL_RESOLUTIONS
        .iter()
        .find(|(value, _, _)| *value == alias)
        .map(|(_, id, label)| (id.to_string(), label.to_string()))
        .unwrap_or_else(|| (alias.to_string(), alias.to_string()))
}

/// `fake-claude` 実行ファイルの場所。
pub fn path() -> PathBuf {
    crate::binary_path("fake-claude")
}

/// 折り返しを数えるための、おおよその表示幅。
///
/// **外部の crate は入れない。** 要るのは「全角は2桁」という粒度だけで、
/// 擬似 claude が描くものは今のところ ASCII と数個の記号しかない。**それでも
/// 文字数で数えないのは、あとから日本語を足したときに黙って壊れるため。**
fn display_width(text: &str) -> usize {
    text.chars().map(char_width).sum()
}

/// East Asian Wide / Fullwidth を2桁として数える。
fn char_width(ch: char) -> usize {
    let code = ch as u32;
    let wide = matches!(code,
        0x1100..=0x115F
            | 0x2E80..=0x303E
            | 0x3041..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA000..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE6F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1F64F
            | 0x20000..=0x2FFFD);
    if wide { 2 } else { 1 }
}

/// 幅 `cols` の端末で、この文字列が占める**物理行**の数。
///
/// # なぜ論理行では足りないのか
///
/// ダイアログを消すときは「カーソルを N 行上げてから下を消す」ので、**N は画面が
/// 実際に使っている行数**でなければならない。論理行で数えると、**狭い幅で折り返した
/// 選択肢が消え残る**。
///
/// 残ると、ブラウザ側の判定（可視領域のテキストを読む）がそれを拾って
/// **閉じたのに十字が出たまま**になる——**このイシューが直した症状そのものを、
/// 擬似 claude が自分で作る**ことになる。
///
/// 空の行も1行を占めるので、幅0の行は1と数える。
pub fn physical_lines(text: &str, cols: usize) -> usize {
    if cols == 0 {
        return text.lines().count().max(1);
    }
    text.lines()
        .map(|line| display_width(line).div_ceil(cols).max(1))
        .sum::<usize>()
        .max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 収まる行は一行と数える() {
        assert_eq!(physical_lines("abc", 80), 1);
        assert_eq!(physical_lines("abc\ndef", 80), 2);
    }

    #[test]
    fn 空の行も一行を占める() {
        assert_eq!(physical_lines("", 80), 1);
        assert_eq!(physical_lines("a\n\nb", 80), 3);
    }

    #[test]
    fn 幅を超えた行は折り返したぶんだけ増える() {
        // ちょうど・1つ超え・2倍を、境目の両側で見る
        assert_eq!(physical_lines(&"x".repeat(10), 10), 1);
        assert_eq!(physical_lines(&"x".repeat(11), 10), 2);
        assert_eq!(physical_lines(&"x".repeat(20), 10), 2);
        assert_eq!(physical_lines(&"x".repeat(21), 10), 3);
    }

    #[test]
    fn 全角は二桁として数える() {
        // 5文字＝10桁なので、幅10 なら1行・幅9 なら2行
        assert_eq!(physical_lines("あいうえお", 10), 1);
        assert_eq!(physical_lines("あいうえお", 9), 2);
    }

    #[test]
    fn 狭い幅では選択ダイアログが折り返す() {
        // レビューが挙げた条件（45桁）。**論理行で数えると足りない**ことを固定する
        let dialog = render_dialog(BYPASS_NOTICE, BYPASS_OPTIONS, 0);
        let logical = dialog.lines().count();
        assert!(
            physical_lines(&dialog, 45) > logical,
            "45桁では折り返すはずが、論理行と同じだった（論理={logical}）"
        );
        // 広い画面では折り返さない＝両者が一致する
        assert_eq!(physical_lines(&dialog, 200), logical);
    }
}
