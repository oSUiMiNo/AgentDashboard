use super::{activity, asking, rewind};
use protocol::{ScreenRelay, Timestamp};
use std::sync::Mutex;

pub const APPEAR_SETTLE_MS: i64 = 800;
pub const DISAPPEAR_SETTLE_MS: i64 = 1_000;
pub const WORKING_RECHECK_MS: i64 = 5_000;

pub fn relay_key_bytes(key: &str) -> Option<&'static [u8]> {
    Some(match key {
        "up" => b"\x1b[A",
        "down" => b"\x1b[B",
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "tab" => b"\t",
        "enter" => b"\r",
        "esc" => b"\x1b",
        "1" => b"1",
        "2" => b"2",
        "3" => b"3",
        "4" => b"4",
        "5" => b"5",
        "6" => b"6",
        "7" => b"7",
        "8" => b"8",
        "9" => b"9",
        _ => return None,
    })
}

pub const RELAY_KEY_STALE: &str = "画面が変わったので送りませんでした";

pub fn relay_text(screen: &str) -> Option<String> {
    (asking::is_asking(screen) && !activity::is_running(screen))
        .then(|| rewind::screen_tail(screen))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Unchanged,
    Changed(Option<ScreenRelay>),
}

struct Candidate {
    text: String,
    since: Timestamp,
}

#[derive(Default)]
struct State {
    last_mark: Option<u64>,
    last_read_at: Timestamp,
    candidate: Option<Candidate>,
    published: Option<ScreenRelay>,
    missing_since: Option<Timestamp>,
}

#[derive(Default)]
pub struct RelayCell {
    state: Mutex<State>,
}

pub struct Observation {
    pub now: Timestamp,
    pub mark: u64,
    pub allowed: bool,
    pub working: bool,
}

impl RelayCell {
    pub fn published(&self) -> Option<ScreenRelay> {
        self.state
            .lock()
            .expect("ロックが壊れていない")
            .published
            .clone()
    }

    pub fn clear(&self) -> bool {
        let mut state = self.state.lock().expect("ロックが壊れていない");
        state.candidate = None;
        state.missing_since = None;
        state.last_mark = None;
        state.published.take().is_some()
    }

    pub fn observe(
        &self,
        observation: &Observation,
        read_screen: impl FnOnce() -> String,
    ) -> Verdict {
        if !observation.allowed {
            return if self.clear() {
                Verdict::Changed(None)
            } else {
                Verdict::Unchanged
            };
        }
        let mut state = self.state.lock().expect("ロックが壊れていない");
        let now = observation.now;
        let published = state.published.is_some();
        let moved = state.last_mark != Some(observation.mark);
        let throttled = observation.working
            && state.last_mark.is_some()
            && !published
            && now.saturating_sub(state.last_read_at) < WORKING_RECHECK_MS;
        let about_to_publish = !published
            && state
                .candidate
                .as_ref()
                .is_some_and(|candidate| now.saturating_sub(candidate.since) >= APPEAR_SETTLE_MS);
        if moved && (!throttled || about_to_publish) {
            state.last_mark = Some(observation.mark);
            state.last_read_at = now;
            let text = relay_text(&read_screen());
            state.candidate = match (text, state.candidate.take()) {
                (None, _) => None,
                (Some(text), Some(previous)) if previous.text == text => Some(previous),
                (Some(text), Some(previous)) => Some(Candidate {
                    text,
                    since: if published { previous.since } else { now },
                }),
                (Some(text), None) => Some(Candidate { text, since: now }),
            };
        }

        let Some((candidate_text, candidate_since)) = state
            .candidate
            .as_ref()
            .map(|candidate| (candidate.text.clone(), candidate.since))
        else {
            if !published {
                state.missing_since = None;
                return Verdict::Unchanged;
            }
            let first_missing = state.missing_since.is_none();
            let missing_since = *state.missing_since.get_or_insert(now);
            if now.saturating_sub(missing_since) < DISAPPEAR_SETTLE_MS {
                if first_missing && let Some(current) = state.published.as_mut() {
                    current.fading = true;
                    return Verdict::Changed(Some(current.clone()));
                }
                return Verdict::Unchanged;
            }
            state.published = None;
            state.missing_since = None;
            return Verdict::Changed(None);
        };
        state.missing_since = None;
        let visible = published || now.saturating_sub(candidate_since) >= APPEAR_SETTLE_MS;
        if !visible {
            return Verdict::Unchanged;
        }
        match &state.published {
            Some(current) if current.text == candidate_text && !current.fading => {
                Verdict::Unchanged
            }
            current => {
                let relay = ScreenRelay {
                    text: candidate_text,
                    requested_at: current
                        .as_ref()
                        .map_or(candidate_since, |current| current.requested_at),
                    fading: false,
                };
                state.published = Some(relay.clone());
                Verdict::Changed(Some(relay))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKING: &str = include_str!("../../../../../fixtures/v2.1.232/screens/working.txt");
    const WORKING_LONG: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/working-long.txt");
    const NUMBERED_ECHO: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/numbered-echo.txt");
    const AFTER_TURN: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/after-turn.txt");
    const WELCOME: &str = include_str!("../../../../../fixtures/v2.1.232/screens/welcome.txt");
    const PERMISSION: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/permission.txt");
    const PERMISSION_NARROW: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens-narrow/permission.txt");
    const MULTI_SELECT: &str =
        include_str!("../../../../../fixtures/v2.1.232/screens/multi-select.txt");
    const TRUST: &str = include_str!("../../../../../fixtures/v2.1.228/screens/trust.txt");
    const TRUST_NO_FIRST: &str =
        include_str!("../../../../../fixtures/synthetic/screens/trust-no-first.txt");
    const ASK_USER_QUESTION: &str =
        include_str!("../../../../../fixtures/synthetic/screens/ask-user-question.txt");
    const REWIND_MENU: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-menu-middle.txt");
    const REWIND_OPTIONS: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-options-edit.txt");
    const IDLE_EMPTY: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-idle-empty-input.txt");
    const RESTORED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-restored-in-input.txt");
    const SUMMARIZED: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarized.txt");
    const SUMMARIZING: &str =
        include_str!("../../../../../fixtures/v2.1.353/screens/rewind-summarizing.txt");

    #[test]
    fn 選択のダイアログが出ている画面だけが中継の対象になる() {
        struct Case {
            name: &'static str,
            screen: &'static str,
            relayed: bool,
        }
        let cases = [
            Case {
                name: "権限確認",
                screen: PERMISSION,
                relayed: true,
            },
            Case {
                name: "権限確認（狭い画面）",
                screen: PERMISSION_NARROW,
                relayed: true,
            },
            Case {
                name: "複数選択",
                screen: MULTI_SELECT,
                relayed: true,
            },
            Case {
                name: "フォルダの信頼",
                screen: TRUST,
                relayed: true,
            },
            Case {
                name: "フォルダの信頼（終了が先頭）",
                screen: TRUST_NO_FIRST,
                relayed: true,
            },
            Case {
                name: "質問",
                screen: ASK_USER_QUESTION,
                relayed: true,
            },
            Case {
                name: "巻き戻しの一覧",
                screen: REWIND_MENU,
                relayed: true,
            },
            Case {
                name: "巻き戻しの選択肢",
                screen: REWIND_OPTIONS,
                relayed: true,
            },
            Case {
                name: "作業中",
                screen: WORKING,
                relayed: false,
            },
            Case {
                name: "長い作業中",
                screen: WORKING_LONG,
                relayed: false,
            },
            Case {
                name: "番号付きの出力のエコー",
                screen: NUMBERED_ECHO,
                relayed: false,
            },
            Case {
                name: "ターンの後の入力待ち",
                screen: AFTER_TURN,
                relayed: false,
            },
            Case {
                name: "起動直後",
                screen: WELCOME,
                relayed: false,
            },
            Case {
                name: "入力欄が空の入力待ち",
                screen: IDLE_EMPTY,
                relayed: false,
            },
            Case {
                name: "巻き戻した直後の入力待ち",
                screen: RESTORED,
                relayed: false,
            },
            Case {
                name: "要約が済んだ後の入力待ち",
                screen: SUMMARIZED,
                relayed: false,
            },
            Case {
                name: "要約の最中（作業中の見た目）",
                screen: SUMMARIZING,
                relayed: false,
            },
            Case {
                name: "空の画面",
                screen: "",
                relayed: false,
            },
        ];
        for case in cases {
            let text = relay_text(case.screen);
            assert_eq!(text.is_some(), case.relayed, "{}", case.name);
            if let Some(text) = text {
                assert!(
                    text.lines().count() <= rewind::SCREEN_TAIL_LINES,
                    "{}",
                    case.name
                );
                assert!(
                    text.lines().all(|line| line == line.trim_end()),
                    "{}：行末の空白を落としてある",
                    case.name
                );
            }
        }
    }

    fn observe(
        cell: &RelayCell,
        now: Timestamp,
        mark: u64,
        screen: &'static str,
        allowed: bool,
        working: bool,
    ) -> (Verdict, bool) {
        let mut read = false;
        let verdict = cell.observe(
            &Observation {
                now,
                mark,
                allowed,
                working,
            },
            || {
                read = true;
                screen.to_string()
            },
        );
        (verdict, read)
    }

    #[test]
    fn ダイアログは一定時間安定して初めて出て消えてから一定時間後に消える() {
        let cell = RelayCell::default();
        let (verdict, read) = observe(&cell, 1_000, 1, PERMISSION, true, false);
        assert!(read);
        assert_eq!(verdict, Verdict::Unchanged, "出た瞬間は見送る");
        let (verdict, read) = observe(&cell, 1_400, 1, PERMISSION, true, false);
        assert!(!read, "画面が動いていなければ描き直さない");
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, _) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let Verdict::Changed(Some(relay)) = verdict else {
            panic!("安定したら出す: {verdict:?}");
        };
        assert_eq!(relay.requested_at, 1_000);
        assert_eq!(cell.published(), Some(relay.clone()));
        let (verdict, _) = observe(&cell, 3_000, 1, PERMISSION, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "同じ内容は二度配らない");

        let (verdict, read) = observe(&cell, 4_000, 2, AFTER_TURN, true, false);
        assert!(read);
        assert_eq!(
            verdict,
            Verdict::Changed(Some(ScreenRelay {
                fading: true,
                ..relay.clone()
            })),
            "消えたと最初に見た時点で、残したまま「消えかけ」の印だけ付けて配り直す"
        );
        assert_eq!(cell.published().map(|relay| relay.fading), Some(true));
        let (verdict, _) = observe(&cell, 4_500, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "消えかけの印は二度配らない");
        let (verdict, _) = observe(
            &cell,
            4_000 + DISAPPEAR_SETTLE_MS,
            2,
            AFTER_TURN,
            true,
            false,
        );
        assert_eq!(verdict, Verdict::Changed(None));
        assert_eq!(cell.published(), None);
        let (verdict, _) = observe(&cell, 9_000, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged, "消えた後は何も配らない");
    }

    #[test]
    fn 消えかけの間にダイアログが戻れば同じ中継のまま印を外して配り直す() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        let (verdict, _) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let Verdict::Changed(Some(first)) = verdict else {
            panic!("安定したら出す");
        };
        assert!(!first.fading);
        let (verdict, _) = observe(&cell, 4_000, 2, AFTER_TURN, true, false);
        assert!(matches!(
            verdict,
            Verdict::Changed(Some(ScreenRelay { fading: true, .. }))
        ));
        let (verdict, _) = observe(&cell, 4_300, 3, PERMISSION, true, false);
        assert_eq!(
            verdict,
            Verdict::Changed(Some(first)),
            "戻ったら同じ中継（同じ時刻・同じ文）で、押せる状態へ戻す"
        );
    }

    #[test]
    fn 押せるキーは決めた名前だけが端末のバイト列になる() {
        assert_eq!(relay_key_bytes("down"), Some(&b"\x1b[B"[..]));
        assert_eq!(relay_key_bytes("enter"), Some(&b"\r"[..]));
        assert_eq!(relay_key_bytes("9"), Some(&b"9"[..]));
        for key in ["0", "10", "ctrl-x", "ctrl-s", "", "Enter", "q"] {
            assert_eq!(relay_key_bytes(key), None, "{key}");
        }
    }

    #[test]
    fn 出ては消える短いちらつきは配らない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        let (verdict, _) = observe(&cell, 1_300, 2, AFTER_TURN, true, false);
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, _) = observe(&cell, 2_500, 2, AFTER_TURN, true, false);
        assert_eq!(
            verdict,
            Verdict::Unchanged,
            "候補が消えたので何も出ていない"
        );
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 出ている間に内容が変われば最初に出した時刻を保ったまま差し替える() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        let first = cell.published().expect("出ている");
        let (verdict, _) = observe(&cell, 5_000, 2, MULTI_SELECT, true, false);
        let Verdict::Changed(Some(next)) = verdict else {
            panic!("内容が変われば差し替える: {verdict:?}");
        };
        assert_ne!(next.text, first.text);
        assert_eq!(next.requested_at, first.requested_at);
    }

    #[test]
    fn 許されない間は描き直さず出ているものは消す() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.published().is_some());
        let (verdict, read) = observe(&cell, 3_000, 2, PERMISSION, false, false);
        assert!(!read, "巻き戻し中・フックの確認がある間は画面を描かない");
        assert_eq!(verdict, Verdict::Changed(None));
        let (verdict, read) = observe(&cell, 4_000, 3, PERMISSION, false, false);
        assert!(!read);
        assert_eq!(verdict, Verdict::Unchanged);
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 作業中は画面が動いていても5秒に1回しか描き直さない() {
        let cell = RelayCell::default();
        let (_, first) = observe(&cell, 1_000, 1, WORKING, true, true);
        assert!(first);
        let mut reads = 0;
        for tick in 1..=40 {
            let (_, read) = observe(
                &cell,
                1_000 + tick * 100,
                1 + tick as u64,
                WORKING,
                true,
                true,
            );
            if read {
                reads += 1;
            }
        }
        assert!(reads <= 1, "4秒間で描き直しは多くて1回: {reads}");
        let (_, read) = observe(&cell, 1_000 + WORKING_RECHECK_MS, 99, WORKING, true, true);
        assert!(read, "5秒たてば描き直す");
    }

    #[test]
    fn 作業中に画面が変わっていたら出す直前に読み直し消えた候補は配らない() {
        let cell = RelayCell::default();
        let (verdict, read) = observe(&cell, 1_000, 1, PERMISSION, true, true);
        assert!(read);
        assert_eq!(verdict, Verdict::Unchanged);
        let (verdict, read) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 2, AFTER_TURN, true, true);
        assert!(read, "出す直前に、画面が動いていたら必ず読み直す");
        assert_eq!(verdict, Verdict::Unchanged, "消えたダイアログは配らない");
        assert_eq!(cell.published(), None);
    }

    #[test]
    fn 作業中に画面が動いていなければ出す直前の読み直しは要らない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, true);
        let (verdict, read) = observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, true);
        assert!(!read);
        assert!(matches!(verdict, Verdict::Changed(Some(_))));
    }

    #[test]
    fn 作業中でも出ているダイアログが消えたかはすぐ確かめる() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.published().is_some());
        let (_, read) = observe(&cell, 3_000, 2, WORKING, true, true);
        assert!(read, "出している間は作業中でも画面が動けば描き直す");
    }

    #[test]
    fn 画面が動いていなければ通常の画面を何度見ても描き直さない() {
        let cell = RelayCell::default();
        observe(&cell, 1_000, 7, AFTER_TURN, true, false);
        for tick in 1..=50 {
            let (verdict, read) = observe(&cell, 1_000 + tick * 1_000, 7, AFTER_TURN, true, false);
            assert!(!read);
            assert_eq!(verdict, Verdict::Unchanged);
        }
    }

    #[test]
    fn 取り下げると出ていたものがあったかを返す() {
        let cell = RelayCell::default();
        assert!(!cell.clear());
        observe(&cell, 1_000, 1, PERMISSION, true, false);
        observe(&cell, 1_000 + APPEAR_SETTLE_MS, 1, PERMISSION, true, false);
        assert!(cell.clear());
        assert!(!cell.clear());
    }
}
