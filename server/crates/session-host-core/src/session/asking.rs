use super::{Session, activity, rewind, tail_for_log};
use crate::state::{self, HookEvent, HookInput, PERMISSION_PROMPT};
use protocol::{SessionStatus, Timestamp};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering},
};

const HINT_WINDOW: usize = 3;
const CURSOR_WINDOW: usize = 6;
const SELECTION_CURSORS: &str = "❯>*›▶│";
const GONE_SETTLED: u32 = 2;
const TAIL_LINES: usize = 3;
const RULE_MIN: usize = 10;

fn screen_lines(screen: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = screen.split('\n').collect();
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    lines
}

fn starts_with_cursor(text: &str) -> bool {
    text.chars()
        .next()
        .is_some_and(|ch| SELECTION_CURSORS.contains(ch))
}

fn is_typed_line(line: &str) -> bool {
    !line.is_empty() && line.trim_start() == line && starts_with_cursor(line)
}

fn hint_key_len(text: &str) -> Option<usize> {
    for key in ["⎋", "⏎", "↵"] {
        if text.starts_with(key) {
            return Some(key.len());
        }
    }
    for key in ["esc", "enter"] {
        if text
            .get(..key.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(key))
        {
            return Some(key.len());
        }
    }
    None
}

fn leading_letters(text: &str) -> &str {
    let end = text
        .find(|ch: char| !ch.is_ascii_alphabetic())
        .unwrap_or(text.len());
    &text[..end]
}

fn hint_word(after_key: &str) -> Option<&str> {
    let after_key = match after_key.strip_prefix('/') {
        Some(rest) => rest.trim_start_matches(|ch: char| !ch.is_whitespace()),
        None => after_key,
    };
    let spaced = after_key.trim_start();
    if spaced.len() == after_key.len() {
        return None;
    }
    if let Some(rest) = spaced
        .get(..2)
        .filter(|head| head.eq_ignore_ascii_case("to"))
        .map(|_| &spaced[2..])
    {
        let after_to = rest.trim_start();
        if after_to.len() < rest.len() {
            let word = leading_letters(after_to);
            if !word.is_empty() {
                return Some(word);
            }
        }
    }
    let word = leading_letters(spaced);
    (!word.is_empty()).then_some(word)
}

fn has_hint(line: &str) -> bool {
    if is_typed_line(line) {
        return false;
    }
    let mut before: Option<char> = None;
    for (index, ch) in line.char_indices() {
        let boundary = before.is_none_or(|prev| prev.is_whitespace() || "·([".contains(prev));
        before = Some(ch);
        if !boundary {
            continue;
        }
        let Some(key_len) = hint_key_len(&line[index..]) else {
            continue;
        };
        if let Some(word) = hint_word(&line[index + key_len..])
            && !["interrupt", "stop", "again", "twice"]
                .iter()
                .any(|transient| word.eq_ignore_ascii_case(transient))
        {
            return true;
        }
    }
    false
}

fn is_numbered(text: &str) -> bool {
    let digits = text
        .trim_start()
        .trim_start_matches(|ch: char| ch.is_ascii_digit());
    let consumed = text.trim_start().len() - digits.len();
    consumed > 0 && digits.starts_with('.')
}

fn last_lines<'a>(lines: &[&'a str], window: usize) -> Vec<&'a str> {
    lines[lines.len().saturating_sub(window)..].to_vec()
}

fn numbered_menu(lines: &[&str]) -> bool {
    let mut with_cursor = false;
    let mut without_cursor = false;
    for line in last_lines(lines, CURSOR_WINDOW) {
        let trimmed = line.trim_start();
        if trimmed == line {
            continue;
        }
        if starts_with_cursor(trimmed) {
            let cursor_len = trimmed.chars().next().map_or(0, char::len_utf8);
            with_cursor |= is_numbered(&trimmed[cursor_len..]);
        } else {
            without_cursor |= is_numbered(trimmed);
        }
    }
    with_cursor && without_cursor
}

/// 窓の頭の線（`▔`）より下に、閉じ方だけを書いた1行があるか。`/mobile` は閉じ方が上、
/// QR コードが下にあり、画面の末尾だけを見ると窓だと分からない。
fn closes_below_rule(lines: &[&str]) -> bool {
    let Some(rule) = lines.iter().rposition(|line| {
        let line = line.trim();
        line.chars().count() >= RULE_MIN && line.chars().all(|ch| ch == '▔')
    }) else {
        return false;
    };
    lines[rule + 1..].iter().any(|line| {
        ["esc to close", "esc to cancel", "esc to exit"]
            .iter()
            .any(|close| line.trim().eq_ignore_ascii_case(close))
    })
}

pub fn hint_below_input_box(screen: &str) -> bool {
    let lines = screen_lines(screen);
    lines
        .iter()
        .rev()
        .take_while(|line| !line.trim_start().starts_with('─'))
        .any(|line| has_hint(line))
}

pub fn is_asking(screen: &str) -> bool {
    let lines = screen_lines(screen);
    if lines.is_empty() || rewind::input_box_is_live(screen) {
        return false;
    }
    last_lines(&lines, HINT_WINDOW).into_iter().any(has_hint)
        || numbered_menu(&lines)
        || closes_below_rule(&lines)
}

fn screen_tail(screen: &str) -> String {
    let lines = screen_lines(screen);
    tail_for_log(&last_lines(&lines, TAIL_LINES).join("\n"))
}

#[derive(Default)]
pub(super) struct AskingCell {
    by_screen: AtomicBool,
    checked_at: AtomicI64,
    probed: AtomicBool,
    mark: AtomicU64,
    asking: AtomicBool,
    running: AtomicBool,
    gone_streak: AtomicU32,
    tail: Mutex<String>,
}

impl AskingCell {
    pub(super) fn owns(&self) -> bool {
        self.by_screen.load(Ordering::Relaxed)
    }

    pub(super) fn adopt(&self) {
        self.by_screen.store(true, Ordering::Relaxed);
    }

    pub(super) fn after_hook(&self, input: &HookInput) {
        if input.event == HookEvent::Notification
            && input.notification_type() == Some(PERMISSION_PROMPT)
        {
            self.by_screen.store(false, Ordering::Relaxed);
        }
    }
}

impl Session {
    /// 確認のフックが切れた（ターミナルで答えられた・フックが落ちた）あと、フックが立てた
    /// 「権限確認待ち」の持ち主を画面へ渡す。**渡したときだけ `true`。**
    ///
    /// フックが立てた待ちは、続くフックでしか下りない。ターミナルで No を選ぶと戻すフックが
    /// 来ないことがあり（続くのが `Stop` だけなら、`Stop` は権限確認待ちを上書きしない）、
    /// 次の指示まで待ちの表示が残る。画面が持ち主になれば、実際のダイアログが画面から
    /// 消えたことを確かめてから下りる。**ダイアログが残っているうちは下ろさない**。
    pub(super) fn hand_permission_wait_to_screen(&self) -> bool {
        let meta = self.meta.lock().expect("ロックが壊れていない");
        if meta.status != SessionStatus::WaitingPermission {
            return false;
        }
        self.asking.adopt();
        true
    }

    pub(super) fn sync_asking(&self, now: Timestamp) -> bool {
        if self.is_rewinding() {
            return false;
        }
        let cell = &self.asking;
        let (status, owned) = {
            let meta = self.meta.lock().expect("ロックが壊れていない");
            (meta.status, cell.owns())
        };
        let releasing = owned && status == SessionStatus::WaitingPermission;
        let enterable = matches!(
            status,
            SessionStatus::Working
                | SessionStatus::Stalled
                | SessionStatus::WaitingSubagents
                | SessionStatus::WaitingInput
        );
        if !releasing && !enterable {
            if owned {
                cell.by_screen.store(false, Ordering::Relaxed);
            }
            return false;
        }
        if !releasing && !activity::due(cell.checked_at.load(Ordering::Relaxed), now) {
            return false;
        }
        cell.checked_at.store(now, Ordering::Relaxed);

        let (asking, running, tail) = self.read_asking();
        let asking = if releasing {
            if asking {
                cell.gone_streak.store(0, Ordering::Relaxed);
                true
            } else {
                cell.gone_streak.fetch_add(1, Ordering::Relaxed) + 1 < GONE_SETTLED
            }
        } else {
            asking
        };

        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let before = meta.status;
        let mut by_screen = cell.owns();
        let moved = state::sync_asking(&mut meta, asking, running, now, &mut by_screen);
        cell.by_screen.store(by_screen, Ordering::Relaxed);
        if moved {
            cell.gone_streak.store(0, Ordering::Relaxed);
            if meta.status == SessionStatus::WaitingPermission {
                tracing::info!(
                    card_id = %self.card_id,
                    before = ?before,
                    running,
                    tail = %tail,
                    "画面に選択待ちが出ているので、権限確認待ちにした"
                );
            } else {
                tracing::info!(
                    card_id = %self.card_id,
                    after = ?meta.status,
                    running,
                    tail = %tail,
                    "画面から選択待ちが消えたので、画面が立てた権限確認待ちを下ろした"
                );
            }
        }
        moved
    }

    pub(super) fn release_asking_with_relay(&self, now: Timestamp) -> bool {
        if !self.asking.owns() {
            return false;
        }
        let (asking, running, tail) = self.read_asking();
        if asking {
            return false;
        }
        let mut meta = self.meta.lock().expect("ロックが壊れていない");
        let mut by_screen = self.asking.owns();
        let moved = state::sync_asking(&mut meta, false, running, now, &mut by_screen);
        self.asking.by_screen.store(by_screen, Ordering::Relaxed);
        if !moved {
            return false;
        }
        self.asking.gone_streak.store(0, Ordering::Relaxed);
        tracing::info!(
            card_id = %self.card_id,
            after = ?meta.status,
            running,
            tail = %tail,
            "選択画面の中継を下ろしたので、画面が立てた権限確認待ちも下ろした"
        );
        true
    }

    fn read_asking(&self) -> (bool, bool, String) {
        let cell = &self.asking;
        let mark = self.scrollback_mark();
        let previous = cell.mark.swap(mark, Ordering::Relaxed);
        if cell.probed.load(Ordering::Relaxed) && previous == mark {
            return (
                cell.asking.load(Ordering::Relaxed),
                cell.running.load(Ordering::Relaxed),
                cell.tail.lock().expect("ロックが壊れていない").clone(),
            );
        }
        let (cols, rows) = *self.terminal_size.lock().expect("ロックが壊れていない");
        let payload = self.ring.lock().expect("ロックが壊れていない").snapshot();
        let screen = activity::render(&payload, cols, rows);
        let asking = is_asking(&screen);
        let running = activity::is_running(&screen);
        let tail = screen_tail(&screen);
        tracing::debug!(
            card_id = %self.card_id,
            asking,
            running,
            cols,
            rows,
            replay_bytes = payload.len(),
            screen_chars = screen.chars().count(),
            "選択待ちが出ているか画面を見た"
        );
        cell.asking.store(asking, Ordering::Relaxed);
        cell.running.store(running, Ordering::Relaxed);
        *cell.tail.lock().expect("ロックが壊れていない") = tail.clone();
        cell.probed.store(true, Ordering::Relaxed);
        (asking, running, tail)
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    const 陽性: &[(&str, &str)] = &[
        (
            "閉じ方が上にある窓（/mobile）",
            include_str!("../../../../../fixtures/v2.1.358/screens/mobile.txt"),
        ),
        (
            "広い幅 permission",
            include_str!("../../../../../fixtures/v2.1.232/screens/permission.txt"),
        ),
        (
            "狭い幅 permission",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/permission.txt"),
        ),
        (
            "前の版 permission",
            include_str!("../../../../../fixtures/v2.1.228/screens/permission.txt"),
        ),
        (
            "前の版 trust",
            include_str!("../../../../../fixtures/v2.1.228/screens/trust.txt"),
        ),
        (
            "広い幅 multi-select",
            include_str!("../../../../../fixtures/v2.1.232/screens/multi-select.txt"),
        ),
        (
            "狭い幅 multi-select",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/multi-select.txt"),
        ),
        (
            "広い幅 rewind",
            include_str!("../../../../../fixtures/v2.1.232/screens/rewind.txt"),
        ),
        (
            "狭い幅 rewind",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/rewind.txt"),
        ),
        (
            "前の版 rewind",
            include_str!("../../../../../fixtures/v2.1.228/screens/rewind.txt"),
        ),
        (
            "選択式の質問",
            include_str!("../../../../../fixtures/synthetic/screens/ask-user-question.txt"),
        ),
    ];

    const 陰性: &[(&str, &str)] = &[
        (
            "広い幅 working",
            include_str!("../../../../../fixtures/v2.1.232/screens/working.txt"),
        ),
        (
            "広い幅 working-long",
            include_str!("../../../../../fixtures/v2.1.232/screens/working-long.txt"),
        ),
        (
            "狭い幅 working",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/working.txt"),
        ),
        (
            "広い幅 numbered-echo",
            include_str!("../../../../../fixtures/v2.1.232/screens/numbered-echo.txt"),
        ),
        (
            "狭い幅 numbered-echo",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/numbered-echo.txt"),
        ),
        (
            "広い幅 after-turn",
            include_str!("../../../../../fixtures/v2.1.232/screens/after-turn.txt"),
        ),
        (
            "狭い幅 after-turn",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/after-turn.txt"),
        ),
        (
            "前の版 after-turn",
            include_str!("../../../../../fixtures/v2.1.228/screens/after-turn.txt"),
        ),
        (
            "広い幅 welcome",
            include_str!("../../../../../fixtures/v2.1.232/screens/welcome.txt"),
        ),
        (
            "狭い幅 welcome",
            include_str!("../../../../../fixtures/v2.1.232/screens-narrow/welcome.txt"),
        ),
        (
            "前の版 welcome",
            include_str!("../../../../../fixtures/v2.1.228/screens/welcome.txt"),
        ),
        (
            "保留された連絡の通知",
            include_str!("../../../../../fixtures/synthetic/screens/held-peer-notice.txt"),
        ),
    ];

    #[test]
    fn 画面の見本で選択待ちを見分けられる() {
        let 見逃し: Vec<&str> = 陽性
            .iter()
            .filter(|(_, screen)| !is_asking(screen))
            .map(|(name, _)| *name)
            .collect();
        let 誤検知: Vec<&str> = 陰性
            .iter()
            .filter(|(_, screen)| is_asking(screen))
            .map(|(name, _)| *name)
            .collect();
        assert!(見逃し.is_empty(), "★選択待ちを見逃した: {見逃し:?}");
        assert!(
            誤検知.is_empty(),
            "★選択待ちでない画面を選択待ちと読んだ: {誤検知:?}"
        );
    }

    #[test]
    fn 利用者が打った行と過去の発言のエコーは選択待ちにしない() {
        assert!(!is_asking(
            "❯ 1. 手順を書いて\n\n❯ esc to cancel の意味は？\n❯ "
        ));
        assert!(!is_asking("❯ Esc to cancel"));
    }

    #[test]
    fn 案内が作業中の印なら選択待ちにしない() {
        assert!(!is_asking("· Unravelling… (esc to interrupt)"));
        assert!(!is_asking("  esc to stop"));
    }

    #[test]
    fn 案内が最終行から遠ければ選択待ちにしない() {
        let screen = "Esc to cancel\n\n\na\nb\nc\nd";
        assert!(!is_asking(screen));
        assert!(is_asking("a\nb\nEsc to cancel"));
    }

    #[test]
    fn 閉じ方だけの行は_窓の頭の線より下にあるときだけ窓と見る() {
        let rule = "▔".repeat(20);
        let body = "題\n\n  esc to close\n\n\na\nb\nc\nd";
        assert!(is_asking(&format!("{rule}\n{body}")));
        assert!(!is_asking(body));
        assert!(!is_asking(&format!("  esc to close\n{rule}\na\nb\nc\nd")));
        assert!(!is_asking(&format!(
            "{rule}\n  押すのは esc to close です\na\nb\nc\nd"
        )));
    }

    #[test]
    fn 番号つきの選択肢があれば案内が無くても選択待ちにする() {
        assert!(is_asking("質問\n\n ❯ 1. はい\n   2. いいえ"));
        assert!(!is_asking("質問\n\n 1. はい\n 2. いいえ"));
    }

    #[test]
    fn 表や引用の行が番号で始まっていても選択待ちにしない() {
        assert!(!is_asking(
            "  │ 1. 手順 │ 内容 │\n  │ 2. 設計 │ 内容 │\n\n❯ "
        ));
        assert!(!is_asking("  > 1. 引用\n  > 2. 引用\n\n❯ "));
        assert!(!is_asking("  * 1. 項目\n  * 2. 項目"));
        assert!(!is_asking("  1. 手順\n  2. 設計"));
    }

    #[test]
    fn カーソルが番号つきの選択肢の途中にあっても選択待ちにする() {
        assert!(is_asking(
            "質問\n\n  1. はい\n ❯ 2. いいえ\n  3. 分からない"
        ));
        assert!(is_asking("質問\n\n > 1. はい\n   2. いいえ"));
    }

    #[test]
    fn 一時的な案内の語は選択待ちにしない() {
        assert!(!is_asking("  Esc again to clear"));
        assert!(!is_asking("Press Esc twice to edit the previous message"));
        assert!(is_asking("a\nb\nEsc to cancel"));
    }

    #[test]
    fn 空の画面は選択待ちにしない() {
        assert!(!is_asking(""));
        assert!(!is_asking("\n\n  \n"));
    }

    fn 入力欄のある画面(above: &str, typed: &str, below: &str) -> String {
        let rule = "─".repeat(100);
        format!("● 直しました。\n{above}\n{rule}\n❯ {typed}\n{rule}\n{below}")
    }

    #[test]
    fn 入力欄が見えている画面は下の案内に_esc_や_enter_があっても選択待ちにしない() {
        for (above, typed, below) in [
            (
                "",
                "",
                "  Opus 5.6\n  ⏵⏵ bypass permissions on · 1 shell · enter to view tasks",
            ),
            (
                "",
                "",
                "  Continuing automatically at 1am · esc to cancel · /usage-credits to continue now\n  Opus 5.5\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents",
            ),
            (
                "",
                "",
                "3      s · esc to inte rupt · ← 3 agents · ↓ to manage",
            ),
            (
                "",
                "",
                "  ⏵⏵ bypass permissions on (shift+tab to  ycle) · esc  o interrupt",
            ),
            ("", "途中まで打った字", "  ? for shortcuts · esc to clear"),
        ] {
            let screen = 入力欄のある画面(above, typed, below);
            assert!(!is_asking(&screen), "{screen}");
        }
    }

    #[test]
    fn 枠線の間に番号の選択肢が並ぶ画面は入力欄と取り違えない() {
        let rule = "─".repeat(100);
        for screen in [
            format!(
                "{rule}\n❯ 1. Yes\n  2. No\n{rule}\n  3. Chat about this\n\nEnter to select · Esc to cancel"
            ),
            format!(
                "{rule}\n Bash command\n ❯ 1. Yes\n   2. No\n tab to amend · esc to cancel\n{} some-name ─",
                "─".repeat(80)
            ),
        ] {
            assert!(is_asking(&screen), "{screen}");
        }
    }
}
