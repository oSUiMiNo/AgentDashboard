//! 新しく作るフォルダ・ファイルの名前の規則（フォルダとファイルを追加できるようにしてほしい 設計§3）。
//!
//! # 規則はこのモジュールの1つだけである
//!
//! サーバ（REST の入口で 400 を返す）と PC（ファイルシステムへ触る直前の最後の砦）の
//! 2箇所で [`check_name`] を呼ぶが、**規則そのものはここにしか無い**。
//! [`crate::path`] の「規則は1つ・確かめる場所が2つ」と同じ型で、ここを直せば両方が同時に直る。
//!
//! # 名前は1階層だけ
//!
//! 区切り（`/`・`\`）を許すと、「新しいファイル」と称して別のフォルダの奥へ作る道ができる。
//! `..` も同じ理由で許さない。**作る場所は、押した行（親）が決める。**

/// 名前として受け付けられない理由。
///
/// 種類を分けて持つのは、画面が「どこを直せばよいか」を出せるようにするためと、
/// 試験が**文面ではなく種類**で確かめられるようにするため。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameProblem {
    /// 空、または空白だけ。
    Empty,
    /// 区切り（`/`・`\`）を含む。
    Separator,
    /// `.` または `..`。
    DotName,
    /// UTF-8 のバイト数が 255 を超える。
    TooLong,
    /// 制御文字（NUL を含む）を含む。
    Control,
    /// Windows で使えない記号を含む。
    WindowsForbidden,
    /// Windows の予約名（`CON` など）。
    WindowsReserved,
    /// 末尾が空白か `.`。
    TrailingDotOrSpace,
}

impl NameProblem {
    /// 画面にそのまま出せる断り文。
    pub fn detail(&self) -> String {
        match self {
            Self::Empty => "名前を入れてください",
            Self::Separator => "名前に / や \\ は使えません（1階層だけ作れます）",
            Self::DotName => "「.」と「..」は名前として使えません",
            Self::TooLong => "名前が長すぎます（255 バイトまで）",
            Self::Control => "名前に制御文字は使えません",
            Self::WindowsForbidden => "名前に < > : \" | ? * は使えません",
            Self::WindowsReserved => "「CON」など Windows で予約された名前は使えません",
            Self::TrailingDotOrSpace => "名前の終わりに空白や . は置けません",
        }
        .to_string()
    }
}

/// 名前を確かめ、前後の空白を除いた名前を返す。
///
/// 判定の順は「先に当たったものが答え」。**順を入れ替えると断り文が変わる**ので、
/// 試験は種類まで見る。Windows の規則まで先に見るのは、配布物のセッションホストが
/// Windows でも動くため——通しても作れない・作っても開けない名前を、作る前に断る。
pub fn check_name(raw: &str) -> Result<String, NameProblem> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(NameProblem::Empty);
    }
    if name == "." || name == ".." {
        return Err(NameProblem::DotName);
    }
    if name.contains('/') || name.contains('\\') {
        return Err(NameProblem::Separator);
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(NameProblem::Control);
    }
    if name.len() > 255 {
        return Err(NameProblem::TooLong);
    }
    if name
        .chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(NameProblem::WindowsForbidden);
    }
    if name.ends_with(' ') || name.ends_with('.') {
        return Err(NameProblem::TrailingDotOrSpace);
    }
    if is_windows_reserved(name) {
        return Err(NameProblem::WindowsReserved);
    }
    Ok(name.to_string())
}

/// Windows の予約名か。**大小は区別しない**（Windows 自身が区別しないため）。
///
/// 見るのは最初の `.` より前（幹）。`con.txt`・`COM1.log` も Windows では予約名になる。
fn is_windows_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default();
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.as_bytes()[3].is_ascii_digit()
            && upper.as_bytes()[3] != b'0')
}

/// 鍵のファイル（読ませない・一覧で伏せる）の名前か。
///
/// 一覧をここに1つだけ置き、サーバの [`crate::fs`] の口はこれを呼ぶ。
/// **大小は区別する**（既存の `PUT /file` の判定と同じ）。大小を無視する
/// ファイルシステムでは `.CREDENTIALS.JSON` が同じ実体になる穴が残るが、
/// **これは既存の書き込みの口が既に持っている穴で、この機能で広げない**
/// （厳しくすると、Linux で正当に `auth.json` を持つプロジェクトまで断ってしまう）。
pub fn is_key_file_name(name: &str) -> bool {
    matches!(name, ".credentials.json" | "auth.json")
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    // --- TP1-1：通る ---

    #[test]
    fn 普通の名前は通る() {
        let ok = [
            "日本語",
            "全角　空白",
            "絵文字😀",
            ".gitignore",
            "a",
            "a.b.c",
        ];
        for name in ok {
            assert_eq!(check_name(name), Ok(name.to_string()), "name = {name:?}");
        }
    }

    #[test]
    fn 前後の空白は除いて返す() {
        assert_eq!(check_name("  hello  "), Ok("hello".to_string()));
        assert_eq!(check_name("\thello\n"), Ok("hello".to_string()));
    }

    #[test]
    fn 百五十五バイトちょうどは通る() {
        let name = "a".repeat(255);
        assert_eq!(check_name(&name), Ok(name.clone()));
    }

    // --- TP1-2：断る（種類まで見る） ---

    #[test]
    fn 空と空白だけは断る() {
        assert_eq!(check_name(""), Err(NameProblem::Empty));
        assert_eq!(check_name("   "), Err(NameProblem::Empty));
        assert_eq!(check_name("\t\n"), Err(NameProblem::Empty));
    }

    #[test]
    fn ドットだけの名前は断る() {
        assert_eq!(check_name("."), Err(NameProblem::DotName));
        assert_eq!(check_name(".."), Err(NameProblem::DotName));
        // 前後の空白を除いた結果が `.` でも同じ
        assert_eq!(check_name(" . "), Err(NameProblem::DotName));
    }

    #[test]
    fn 区切りを含む名前は断る() {
        assert_eq!(check_name("a/b"), Err(NameProblem::Separator));
        assert_eq!(check_name("a\\b"), Err(NameProblem::Separator));
        assert_eq!(check_name("../x"), Err(NameProblem::Separator));
    }

    #[test]
    fn 制御文字を含む名前は断る() {
        assert_eq!(check_name("a\0b"), Err(NameProblem::Control));
        assert_eq!(check_name("a\u{7f}b"), Err(NameProblem::Control));
    }

    #[test]
    fn 二百五十六バイトは断る() {
        let name = "a".repeat(256);
        assert_eq!(check_name(&name), Err(NameProblem::TooLong));
        // バイト数で見る（日本語は1文字3バイト）
        let japanese = "あ".repeat(86);
        assert_eq!(check_name(&japanese), Err(NameProblem::TooLong));
    }

    #[test]
    fn Windowsで使えない記号を含む名前は断る() {
        for name in ["a<b", "a>b", "a:b", "a\"b", "a|b", "a?b", "a*b"] {
            assert_eq!(
                check_name(name),
                Err(NameProblem::WindowsForbidden),
                "name = {name:?}"
            );
        }
    }

    #[test]
    fn 末尾のドットは断る() {
        assert_eq!(check_name("abc."), Err(NameProblem::TrailingDotOrSpace));
        assert_eq!(check_name("abc.."), Err(NameProblem::TrailingDotOrSpace));
    }

    #[test]
    fn 末尾の空白は除かれるので通る() {
        // 規則7「末尾が空白」は、1番目の `trim()` の後に当たる。
        // 前後の空白は名前の一部として扱わない（設計§3「前後の空白を除いた名前を返す」）ので、
        // 空白はここで残らず、末尾に残るのはドットだけになる
        assert_eq!(check_name("abc "), Ok("abc".to_string()));
        assert_eq!(check_name("abc　"), Ok("abc".to_string()));
    }

    #[test]
    fn Windowsの予約名は断る() {
        for name in [
            "CON", "con", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9", "con.txt",
            "COM1.log", "NUL.log",
        ] {
            assert_eq!(
                check_name(name),
                Err(NameProblem::WindowsReserved),
                "name = {name:?}"
            );
        }
        // 予約名でないものは通す
        assert_eq!(check_name("COM"), Ok("COM".to_string()));
        assert_eq!(check_name("COM10"), Ok("COM10".to_string()));
        assert_eq!(check_name("CONSOLE"), Ok("CONSOLE".to_string()));
    }

    #[test]
    fn 断り文は空でない() {
        let all = [
            NameProblem::Empty,
            NameProblem::Separator,
            NameProblem::DotName,
            NameProblem::TooLong,
            NameProblem::Control,
            NameProblem::WindowsForbidden,
            NameProblem::WindowsReserved,
            NameProblem::TrailingDotOrSpace,
        ];
        for problem in all {
            assert!(!problem.detail().is_empty(), "problem = {problem:?}");
        }
    }

    // --- TP1-3：鍵のファイル ---

    #[test]
    fn 鍵のファイルの名前を見分ける() {
        assert!(is_key_file_name(".credentials.json"));
        assert!(is_key_file_name("auth.json"));
        assert!(!is_key_file_name("AUTH.json"));
        assert!(!is_key_file_name("Auth.json"));
        assert!(!is_key_file_name(".CREDENTIALS.JSON"));
        assert!(!is_key_file_name("credentials.json"));
        assert!(!is_key_file_name("myauth.json"));
    }
}
