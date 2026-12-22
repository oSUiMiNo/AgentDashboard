//! エフォート切替の判断材料。
//!
//! ファイルシステムにも端末にも触らない純粋な関数だけを置く。実際に送るのは
//! [`super::Session::request_effort`]。
//!
//! # `/effort` のスライダーを開いて動かし、`s` で確定する
//!
//! **`s` はスライダーの画面で押すキー**で、「このセッションの間だけ」を意味する。
//! `/effort <段階> s` と引数に付けると、CLI は `Unknown option` と断って何も変えない
//! （2.1.354 で実測。2026-12-22 まではこの形で送っていて、切り替えは1度も効いていなかった）。
//! `/effort <段階>` は効くが `~/.claude/settings.json` に保存され、以後の全セッションの
//! 既定を汚すので使わない。

use std::cmp::Ordering;

use protocol::EFFORT_LEVELS;

pub const OPEN_COMMAND: &str = "/effort";
const MARK: char = '▲';

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Commit {
    SessionKey,
    Enter,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slider {
    pub levels: Vec<&'static str>,
    pub at: usize,
    pub commit: Option<Commit>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Right,
    Left,
    Commit(Commit),
    Wait,
    NoSessionOnly,
    NotOffered,
}

pub fn next_step(slider: &Slider, level: &str) -> Step {
    let Some(target) = slider.levels.iter().position(|one| *one == level) else {
        return Step::NotOffered;
    };
    match (target.cmp(&slider.at), slider.commit) {
        (Ordering::Greater, _) => Step::Right,
        (Ordering::Less, _) => Step::Left,
        (Ordering::Equal, None) => Step::NoSessionOnly,
        (Ordering::Equal, Some(Commit::Enter)) if target + 1 != slider.levels.len() => Step::Wait,
        (Ordering::Equal, Some(commit)) => Step::Commit(commit),
    }
}

pub fn read_slider(screen: &str) -> Option<Slider> {
    let lines: Vec<&str> = screen.lines().collect();
    let mark_at = lines.iter().rposition(|line| line.contains(MARK))?;
    let column = lines[mark_at].chars().position(|ch| ch == MARK)?;
    let labels = lines[mark_at + 1..]
        .iter()
        .take(2)
        .map(|line| level_columns(line))
        .find(|found| found.len() >= 2)?;
    let at = (0..labels.len()).min_by_key(|index| {
        let (start, level) = labels[*index];
        (2 * start + level.len() - 1).abs_diff(2 * column)
    })?;
    let below = super::permission::squeeze(&lines[mark_at + 1..].concat()).to_lowercase();
    let commit = if below.contains("entertousethissessiononly") {
        Some(Commit::Enter)
    } else if below.contains("stousethissessiononly") {
        Some(Commit::SessionKey)
    } else {
        None
    };
    Some(Slider {
        levels: labels.into_iter().map(|(_, level)| level).collect(),
        at,
        commit,
    })
}

fn level_columns(line: &str) -> Vec<(usize, &'static str)> {
    let mut found = Vec::new();
    let mut word = String::new();
    for (at, ch) in line.chars().chain([' ']).enumerate() {
        if !ch.is_whitespace() {
            word.push(ch);
            continue;
        }
        if let Some(level) = EFFORT_LEVELS.iter().find(|level| **level == word) {
            found.push((at - level.len(), *level));
        }
        word.clear();
    }
    found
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
/// 値を運ぶ口（`SetEffort`）は誰でも叩ける。知らない値のままスライダーを開くと、
/// 行き先が決まらないまま画面だけが残る。端末へ何かを送る前に断る。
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

    fn 画面(印の桁: usize, 案内: &str) -> String {
        format!(
            "❯ 前の会話 high max\n▔▔▔▔\n  Effort\n\n{pad}Faster                             Smarter\n{pad}{線}▲───      Ultracode  off\n{pad}low     medium     high     xhigh      max      tab to toggle\n\n  ←/→ to adjust · {案内} · esc to cancel\n",
            pad = " ".repeat(29),
            線 = "─".repeat(印の桁),
        )
    }

    #[test]
    fn 本物のスライダーから_段階と印の位置と確定のキーを読む() {
        let 途中 = "s to use this session only · enter to save";
        for (桁, 段階) in [(0, "low"), (10, "medium"), (20, "high"), (30, "xhigh")] {
            let 読めた = read_slider(&画面(桁, 途中)).expect("読める");
            assert_eq!(読めた.levels, EFFORT_LEVELS);
            assert_eq!(読めた.levels[読めた.at], 段階, "桁 {桁}");
            assert_eq!(読めた.commit, Some(Commit::SessionKey));
        }
        let 最大 = read_slider(&画面(40, "enter to use this session only")).expect("読める");
        assert_eq!(最大.levels[最大.at], "max");
        assert_eq!(最大.commit, Some(Commit::Enter));
        let 保存だけ = read_slider(&画面(20, "enter to save")).expect("読める");
        assert_eq!(
            保存だけ.commit, None,
            "★保存しか無い画面で確定してはいけない"
        );
    }

    #[test]
    fn 最大でない段階では_enter_で決めない() {
        let 読む = |桁, 案内| read_slider(&画面(桁, 案内)).expect("読める");
        let (この会話, 最大の案内) = (
            "s to use this session only · enter to save",
            "enter to use this session only",
        );
        assert_eq!(next_step(&読む(10, この会話), "xhigh"), Step::Right);
        assert_eq!(next_step(&読む(30, この会話), "low"), Step::Left);
        assert_eq!(
            next_step(&読む(20, この会話), "high"),
            Step::Commit(Commit::SessionKey)
        );
        assert_eq!(
            next_step(&読む(40, 最大の案内), "max"),
            Step::Commit(Commit::Enter)
        );
        assert_eq!(
            next_step(&読む(20, 最大の案内), "high"),
            Step::Wait,
            "★案内の行が描き替わる前に Enter を押すと、既定として保存される"
        );
        assert_eq!(
            next_step(&読む(20, "enter to save"), "high"),
            Step::NoSessionOnly
        );
        assert_eq!(next_step(&読む(20, この会話), "ultra"), Step::NotOffered);
    }

    #[test]
    fn 採った実物の画面を読める() {
        let 実物 = include_str!("../../../../../fixtures/v2.1.354/screens/select-effort.txt");
        let 読めた = read_slider(実物).expect("読める");
        assert_eq!(読めた.levels[読めた.at], "medium");
        assert_eq!(読めた.commit, Some(Commit::SessionKey));
        assert_eq!(read_slider("❯ 普通の画面 low high\n"), None);
        assert_eq!(read_slider(""), None);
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
