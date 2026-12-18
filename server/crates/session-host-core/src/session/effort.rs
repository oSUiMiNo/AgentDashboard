//! エフォート切替の判断材料。
//!
//! ファイルシステムにも端末にも触らない純粋な関数だけを置く。実際に送るのは
//! [`super::Session::request_effort`]。
//!
//! # 送る1行は `/effort <段階> s`
//!
//! 末尾の `s` が要点で、**付けるとそのセッションの間だけ切り替わり、設定ファイルが
//! 書き換わらない**。付けない `/effort <段階>` は `~/.claude/settings.json` に保存され、
//! 以後の全セッションの既定を汚す（モデル切替が利用者のグローバル既定を汚すので
//! `claude_settings` が守っているのと同じ種類の問題を、ここでは `s` で最初から避ける）。

use protocol::EFFORT_LEVELS;

/// TUI へ送る1行を組み立てる。送ってよい値かは [`level_problem`] が先に見る。
pub fn switch_command(level: &str) -> String {
    format!("/effort {level} s")
}

/// 切替先として受け取ってよい段階か。駄目なら**理由**を返す。
///
/// # 許可リストで見る
///
/// モデルの別名と違い、段階は **5つに閉じている**（[`EFFORT_LEVELS`]）ので、許可リストに
/// できる。`ultracode`（`xhigh` として出る別名）・空・空白や制御文字入り・大文字も、
/// ここで全部「5つのどれでもない」として落ちる。
///
/// # なぜ検査が要るのか
///
/// 値はそのまま `/effort <値> s` になり、bracketed paste で入力欄へ貼られたあと CR で
/// 確定される。[`super::input`] が本文から落とすのは ESC だけで**改行は残る**ので、
/// `high\n（任意の指示）` を渡すと**全体が1つのプロンプトとして送信される**。
/// 値を運ぶ口（`SetEffort`）は誰でも叩ける。
pub fn level_problem(level: &str) -> Option<String> {
    if EFFORT_LEVELS.contains(&level) {
        return None;
    }
    if level.is_empty() {
        return Some("空です".to_string());
    }
    if level
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Some("空白や制御文字が入っています".to_string());
    }
    // 長い値を理由へそのまま写さない（ログと画面に任意の長さが載る）
    let shown: String = level.chars().take(16).collect();
    Some(format!(
        "「{shown}」は受け付けない段階です（使えるのは {}）",
        EFFORT_LEVELS.join("・")
    ))
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    #[test]
    fn 送る1行は設定ファイルを汚さない_s_を必ず付ける() {
        assert_eq!(switch_command("high"), "/effort high s");
        for level in EFFORT_LEVELS {
            assert!(
                switch_command(level).ends_with(" s"),
                "★{level} の行に s が付いていない（以後の全セッションの既定を汚す）"
            );
        }
    }

    #[test]
    fn 受け付けるのは5つの段階だけ() {
        for level in ["low", "medium", "high", "xhigh", "max"] {
            assert_eq!(level_problem(level), None, "{level} は通ること");
        }
    }

    #[test]
    fn 段階でないものは全部断る() {
        for bad in [
            "ultracode",
            "",
            " ",
            "high ",
            " high",
            "hi gh",
            "high\n本当の指示",
            "high\r",
            "high\t",
            "high\u{1b}[A",
            "High",
            "HIGH",
            "xhigh s",
            "ultra",
        ] {
            assert!(level_problem(bad).is_some(), "{bad:?} は断ること");
        }
        let long = "h".repeat(10_000);
        let message = level_problem(&long).expect("長いものも断る");
        assert!(
            message.chars().count() < 120,
            "理由に長い値を丸ごと写さないこと"
        );
    }
}
