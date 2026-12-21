//! 構造化ビューから答える確認（操作の強化 設計§2）。
//!
//! 権限確認のフック（`PermissionRequest`）の受け口が応答を待っている間だけ存在する
//! 「いま答えを待っている確認」を、カードごとに**同時に1つだけ**持つ。
//!
//! | 部品 | 役目 |
//! |---|---|
//! | [`PromptCell`] | 確認1件と、待っている受け口へ返す口（`oneshot`）を1つのロックで持つ |
//! | [`build_reply`] | 画面の答え（[`PromptAnswer`]）を、フックが返す JSON に直す（純粋関数） |
//! | [`PendingPrompt`] の組み立て | フックの入力（`tool_name`・`tool_input`・`permission_suggestions`）から作る |
//!
//! **許可・拒否は必ず要求 ID（`request_id`）で行う。** 画面の文字が合ったことを根拠に
//! しない（設計§5）。古い画面の答えが別の確認に当たらないよう、合わなければ断る。

use super::{Session, SessionManager, now_ms};
use crate::state::HookEvent;
use protocol::{PendingPrompt, PlanApproveMode, PromptAnswer, PromptKind, QuestionAnswer};
use serde_json::{Map, Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;

/// 確認が消えた理由。**記録（ログ）に出す綴りでもある。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptEnd {
    /// 画面から答えが届いた
    Answered,
    /// 同じカードに次の確認が来た（確認は直列なので、前のはもう終わっている）
    Superseded,
    /// 同じカードの別のフックが届いた（ターミナルで答えられた・次の道具・ターンの終わり）
    Hook(&'static str),
    /// フックのプロセスが切れた（ターミナルで「No」と答えた・フックが落ちた）
    HookClosed,
    /// 待ちの上限に達した
    Timeout,
    /// セッションが終わった
    SessionEnded,
}

impl PromptEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::Superseded => "superseded",
            Self::Hook(event) => event,
            Self::HookClosed => "hook_closed",
            Self::Timeout => "timeout",
            Self::SessionEnded => "session_ended",
        }
    }
}

/// 待っている受け口への返事。
#[derive(Debug)]
pub enum Reply {
    /// フックの標準出力へそのまま書く本文
    Body(String),
    /// 返せる答えは無い（ターミナルで済んだ・待ちの上限）。受け口は本文なしで返す
    Gone,
}

struct Held {
    prompt: PendingPrompt,
    agent_id: Option<String>,
    reply: oneshot::Sender<Reply>,
}

pub fn agent_of(payload: &Value) -> Option<String> {
    payload
        .get("agent_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

fn same_call(prompt: &PendingPrompt, payload: &Value) -> bool {
    let name = payload.get("tool_name").and_then(Value::as_str);
    let input = payload.get("tool_input").unwrap_or(&Value::Null);
    name == Some(prompt.tool_name.as_str()) && *input == prompt.tool_input
}

pub fn hook_ends_prompt(
    event: HookEvent,
    payload: &Value,
    prompt: &PendingPrompt,
    prompt_agent: Option<&str>,
) -> bool {
    let same_actor = agent_of(payload).as_deref() == prompt_agent;
    match event {
        HookEvent::Stop
        | HookEvent::StopFailure
        | HookEvent::UserPromptSubmit
        | HookEvent::SessionEnd => true,
        HookEvent::PostToolUse => same_actor && same_call(prompt, payload),
        HookEvent::PreToolUse => same_actor && !same_call(prompt, payload),
        _ => false,
    }
}

/// カードごとの、いま答えを待っている確認。
///
/// 確認の中身（[`PendingPrompt`]）と返す口を**同じロックで**持つので、「確認はあるのに
/// 返す先が無い」「返す先はあるのに確認が消えている」形が作れない。
#[derive(Default)]
pub struct PromptCell {
    held: Mutex<Option<Held>>,
}

impl PromptCell {
    /// 新しい確認を置く。**前の確認があれば、先に消す**（確認は直列。設計§2-6）。
    ///
    /// 戻り値は（返事を待つ口, 追い出した前の確認）。
    pub fn open(
        &self,
        prompt: PendingPrompt,
        agent_id: Option<String>,
    ) -> (oneshot::Receiver<Reply>, Option<PendingPrompt>) {
        let (reply, receiver) = oneshot::channel();
        let previous = self
            .held
            .lock()
            .expect("ロックが壊れていない")
            .replace(Held {
                prompt,
                agent_id,
                reply,
            });
        let displaced = previous.map(|held| {
            let _ = held.reply.send(Reply::Gone);
            held.prompt
        });
        (receiver, displaced)
    }

    /// いまの確認の写し。
    pub fn current(&self) -> Option<PendingPrompt> {
        self.held
            .lock()
            .expect("ロックが壊れていない")
            .as_ref()
            .map(|held| held.prompt.clone())
    }

    pub fn request_ended_by_hook(&self, event: HookEvent, payload: &Value) -> Option<String> {
        let held = self.held.lock().expect("ロックが壊れていない");
        let held = held.as_ref()?;
        hook_ends_prompt(event, payload, &held.prompt, held.agent_id.as_deref())
            .then(|| held.prompt.request_id.clone())
    }

    /// 確認を取り出して、待っている受け口へ「返せる答えは無い」と答える。
    ///
    /// `request_id` を渡したときは、**いまの確認がそれと一致するときだけ**取り出す
    /// （待ちの上限や切断が、後から来た別の確認を消さないため）。
    pub fn close(&self, request_id: Option<&str>) -> Option<PendingPrompt> {
        let mut held = self.held.lock().expect("ロックが壊れていない");
        if let Some(wanted) = request_id
            && held
                .as_ref()
                .is_none_or(|held| held.prompt.request_id != wanted)
        {
            return None;
        }
        let taken = held.take()?;
        let _ = taken.reply.send(Reply::Gone);
        Some(taken.prompt)
    }

    /// 答えを返して、確認を取り出す。**要求 ID が合わなければ何も動かさず `Err`。**
    ///
    /// `make` には、いまの確認を渡す。答えがその確認に合わない（種類違い・範囲外）ときは
    /// `Err` を返してよい——**そのときも確認は残す**（画面はもう一度答えられる）。
    pub fn answer(
        &self,
        request_id: &str,
        make: impl FnOnce(&PendingPrompt) -> Result<String, String>,
    ) -> Result<PendingPrompt, String> {
        let mut held = self.held.lock().expect("ロックが壊れていない");
        let Some(current) = held.as_ref() else {
            return Err(NO_PENDING.to_string());
        };
        if current.prompt.request_id != request_id {
            return Err(STALE_PROMPT.to_string());
        }
        let body = make(&current.prompt)?;
        let taken = held.take().expect("直前に在ることを確かめた");
        if taken.reply.send(Reply::Body(body)).is_err() {
            return Err(HOOK_GONE.to_string());
        }
        Ok(taken.prompt)
    }
}

/// 受け口が確認の返事を待つための手。**落とされたら、確認を消す。**
///
/// フックのプロセスが切れる（ターミナルで「No」と答えた）と、axum は受け口の処理を
/// 打ち切って、待っている `async` を落とす。その落ちる瞬間に、この手が確認を
/// 「フックが切れた」として消す（画面に出たままの確認を残さないため）。
pub struct PromptWaiter {
    receiver: oneshot::Receiver<Reply>,
    guard: PromptGuard,
}

struct PromptGuard {
    manager: Arc<SessionManager>,
    session: Arc<Session>,
    request_id: String,
    armed: bool,
}

impl Drop for PromptGuard {
    fn drop(&mut self) {
        if self.armed {
            self.manager
                .close_prompt(&self.session, Some(&self.request_id), PromptEnd::HookClosed);
        }
    }
}

impl PromptWaiter {
    pub(super) fn new(
        manager: Arc<SessionManager>,
        session: Arc<Session>,
        request_id: String,
        receiver: oneshot::Receiver<Reply>,
    ) -> Self {
        Self {
            receiver,
            guard: PromptGuard {
                manager,
                session,
                request_id,
                armed: true,
            },
        }
    }

    /// 返事を待つ。`limit` を過ぎたら確認を消して [`Reply::Gone`]。
    pub async fn wait(mut self, limit: Duration) -> Reply {
        let reply = match tokio::time::timeout(limit, &mut self.receiver).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Reply::Gone,
            Err(_) => {
                self.guard.manager.close_prompt(
                    &self.guard.session,
                    Some(&self.guard.request_id),
                    PromptEnd::Timeout,
                );
                Reply::Gone
            }
        };
        self.guard.armed = false;
        reply
    }
}

/// 答える先の確認が無いときの断り文。
pub const NO_PENDING: &str =
    "答えを待っている確認はありません（ターミナルで答えられたか、時間切れです）";

/// 答えを返す先のフックがもう切れていたときの断り文（ターミナルで答えられた・フックが落ちた）。
pub const HOOK_GONE: &str =
    "答えを渡せませんでした（ターミナルで答えられたか、確認を待つフックがもう切れています）";

/// 要求 ID が合わないときの断り文。
pub const STALE_PROMPT: &str =
    "この確認はもう古くなっています（別の確認に替わったか、終わっています）";

/// フックの入力（`PermissionRequest`）から、画面に出す確認を作る。
///
/// `tool_name` が無い入力は確認として扱えないので `None`。
pub fn pending_from_payload(payload: &Value) -> Option<PendingPrompt> {
    let tool_name = payload
        .get("tool_name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())?
        .to_string();
    let suggestions = payload
        .get("permission_suggestions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Some(PendingPrompt {
        request_id: uuid::Uuid::new_v4().simple().to_string(),
        kind: PromptKind::from_tool(&tool_name),
        tool_name,
        tool_input: payload.get("tool_input").cloned().unwrap_or(Value::Null),
        suggestions,
        permission_mode: payload
            .get("permission_mode")
            .and_then(Value::as_str)
            .map(str::to_string),
        requested_at: now_ms(),
    })
}

fn envelope(decision: Value) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": decision,
        }
    })
}

fn mismatch(prompt: &PendingPrompt, answer: &PromptAnswer) -> String {
    format!(
        "この確認（{}）には「{}」で答えられません",
        prompt.kind.as_str(),
        answer.as_str()
    )
}

/// 質問の答えを、`answers` の辞書（質問文 → 値）にする。複数は `", "` で繋ぐ。
///
/// **全部の質問に答えがあること・単一選択は値が1つだけ・同じ質問や同じ値の重複が無いこと**を
/// 確かめる（一部の質問だけの答えで、確認が確定してしまわないため）。満たさなければ、何が
/// 足りないか・多いかを言って断る（確認は残る）。
fn question_answers(
    prompt: &PendingPrompt,
    answers: &[QuestionAnswer],
) -> Result<Map<String, Value>, String> {
    if answers.is_empty() {
        return Err("答えが1つもありません".to_string());
    }
    let asked: Vec<(&str, bool)> = prompt
        .tool_input
        .get("questions")
        .and_then(Value::as_array)
        .map(|questions| {
            questions
                .iter()
                .filter_map(|question| {
                    let text = question.get("question").and_then(Value::as_str)?;
                    let multi = question
                        .get("multiSelect")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    Some((text, multi))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut map = Map::new();
    for answer in answers {
        let known = asked.iter().find(|(text, _)| *text == answer.question);
        if !asked.is_empty() && known.is_none() {
            return Err(format!(
                "聞かれていない質問への答えです：{}",
                answer.question
            ));
        }
        if map.contains_key(&answer.question) {
            return Err(format!(
                "同じ質問への答えが2つあります：{}",
                answer.question
            ));
        }
        if answer.values.is_empty() || answer.values.iter().all(|value| value.is_empty()) {
            return Err(format!("選択が空です：{}", answer.question));
        }
        if let Some((_, multi)) = known
            && !multi
            && answer.values.len() != 1
        {
            return Err(format!(
                "複数は選べない質問です（1つだけ選んでください）：{}",
                answer.question
            ));
        }
        let mut seen: Vec<&str> = Vec::new();
        for value in &answer.values {
            if seen.contains(&value.as_str()) {
                return Err(format!(
                    "同じ値が重ねて選ばれています（{value}）：{}",
                    answer.question
                ));
            }
            seen.push(value);
        }
        map.insert(answer.question.clone(), json!(answer.values.join(", ")));
    }
    let missing: Vec<&str> = asked
        .iter()
        .map(|(text, _)| *text)
        .filter(|text| !map.contains_key(*text))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "まだ答えていない質問があります（全部の質問に答えてください）：{}",
            missing.join(" ／ ")
        ));
    }
    Ok(map)
}

/// 画面の答えを、フックが標準出力へ返す JSON（文字列）に直す。
///
/// | 確認の種類 | 受け付ける答え | 返す形 |
/// |---|---|---|
/// | 質問 | `question` | `allow`＋`updatedInput`（元の入力＋`answers`） |
/// | 権限 | `allow` | `allow`（`suggestion` があれば `updatedPermissions`） |
/// | プラン | `plan_approve` | `allow`＋`updatedInput`（元の入力）＋`updatedPermissions`（`setMode`） |
/// | プラン | `plan_revise` | `deny`＋`message` |
/// | どれでも | `deny` | `deny`（`message`・`interrupt`） |
///
/// **種類に合わない答えは `Err`**（古い画面や作り間違いで、質問を「許可」しないため）。
pub fn build_reply(prompt: &PendingPrompt, answer: &PromptAnswer) -> Result<String, String> {
    let decision = match (prompt.kind, answer) {
        (PromptKind::Question, PromptAnswer::Question { answers }) => {
            let mut input = match &prompt.tool_input {
                Value::Object(map) => map.clone(),
                _ => Map::new(),
            };
            input.insert(
                "answers".to_string(),
                Value::Object(question_answers(prompt, answers)?),
            );
            json!({ "behavior": "allow", "updatedInput": Value::Object(input) })
        }
        (PromptKind::Permission, PromptAnswer::Allow { suggestion }) => {
            let mut decision = json!({ "behavior": "allow" });
            if let Some(index) = suggestion {
                let chosen = prompt.suggestions.get(*index as usize).ok_or_else(|| {
                    format!(
                        "候補 {index} はありません（候補は {} 件です）",
                        prompt.suggestions.len()
                    )
                })?;
                decision["updatedPermissions"] = json!([chosen]);
            }
            decision
        }
        (PromptKind::Plan, PromptAnswer::PlanApprove { mode }) => {
            let mode = match mode {
                PlanApproveMode::Auto => "auto",
                PlanApproveMode::Manual => "default",
            };
            json!({
                "behavior": "allow",
                "updatedInput": prompt.tool_input,
                "updatedPermissions": [
                    { "type": "setMode", "mode": mode, "destination": "session" }
                ],
            })
        }
        (PromptKind::Plan, PromptAnswer::PlanRevise { message }) => {
            if message.trim().is_empty() {
                return Err("修正の依頼が空です".to_string());
            }
            json!({ "behavior": "deny", "message": message })
        }
        (_, PromptAnswer::Deny { message, interrupt }) => {
            let mut decision = json!({ "behavior": "deny" });
            if let Some(message) = message.as_ref().filter(|message| !message.is_empty()) {
                decision["message"] = json!(message);
            }
            if *interrupt {
                decision["interrupt"] = json!(true);
            }
            decision
        }
        _ => return Err(mismatch(prompt, answer)),
    };
    serde_json::to_string(&envelope(decision))
        .map_err(|err| format!("答えを組み立てられませんでした: {err}"))
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    fn 質問() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "AskUserQuestion",
            "tool_input": {
                "questions": [
                    {"question": "好きな果物は？", "header": "果物", "multiSelect": true,
                     "options": [{"label": "りんご"}, {"label": "みかん"}]},
                    {"question": "色は？", "header": "色", "multiSelect": false,
                     "options": [{"label": "赤"}, {"label": "青"}]}
                ]
            },
            "permission_mode": "default"
        }))
        .expect("作れること")
    }

    fn 権限() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "Bash",
            "tool_input": {"command": "ls -la", "description": "一覧"},
            "permission_suggestions": [
                {"type": "addDirectories", "directories": ["/work"], "destination": "session"},
                {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "ls *"}],
                 "behavior": "allow", "destination": "localSettings"}
            ]
        }))
        .expect("作れること")
    }

    fn プラン() -> PendingPrompt {
        pending_from_payload(&json!({
            "tool_name": "ExitPlanMode",
            "tool_input": {"plan": "1. やる", "planFilePath": "/tmp/plan.md"}
        }))
        .expect("作れること")
    }

    fn 読む(text: &str) -> Value {
        serde_json::from_str(text).expect("JSON であること")
    }

    fn 決定(text: &str) -> Value {
        let value = 読む(text);
        assert_eq!(
            value["hookSpecificOutput"]["hookEventName"],
            "PermissionRequest"
        );
        value["hookSpecificOutput"]["decision"].clone()
    }

    #[test]
    fn 種類はツール名から決まる() {
        assert_eq!(質問().kind, PromptKind::Question);
        assert_eq!(権限().kind, PromptKind::Permission);
        assert_eq!(プラン().kind, PromptKind::Plan);
        assert_eq!(
            pending_from_payload(&json!({"tool_name": "mcp__x__y"}))
                .unwrap()
                .kind,
            PromptKind::Permission
        );
    }

    #[test]
    fn 入力から確認を組み立てる() {
        let prompt = 権限();
        assert_eq!(prompt.tool_name, "Bash");
        assert_eq!(prompt.tool_input["command"], "ls -la");
        assert_eq!(prompt.suggestions.len(), 2);
        assert_eq!(prompt.request_id.len(), 32);
        assert!(prompt.requested_at > 0);
        assert_eq!(質問().permission_mode.as_deref(), Some("default"));
        assert_eq!(権限().permission_mode, None);
        assert!(質問().suggestions.is_empty());
        assert_ne!(権限().request_id, 権限().request_id, "毎回新しく採番する");
    }

    #[test]
    fn ツール名の無い入力は確認にならない() {
        assert!(pending_from_payload(&json!({})).is_none());
        assert!(pending_from_payload(&json!({"tool_name": ""})).is_none());
        assert!(pending_from_payload(&Value::Null).is_none());
    }

    #[test]
    fn 質問の答えは元の入力に_answers_を足して返す() {
        let prompt = 質問();
        let reply = build_reply(
            &prompt,
            &PromptAnswer::Question {
                answers: vec![
                    QuestionAnswer {
                        question: "好きな果物は？".to_string(),
                        values: vec!["りんご".to_string(), "みかん".to_string()],
                    },
                    QuestionAnswer {
                        question: "色は？".to_string(),
                        values: vec!["ドリアン色".to_string()],
                    },
                ],
            },
        )
        .expect("組み立てられること");
        let decision = 決定(&reply);
        assert_eq!(decision["behavior"], "allow");
        assert_eq!(
            decision["updatedInput"]["questions"],
            prompt.tool_input["questions"]
        );
        assert_eq!(
            decision["updatedInput"]["answers"],
            json!({"好きな果物は？": "りんご, みかん", "色は？": "ドリアン色"})
        );
    }

    #[test]
    fn 許可は候補なしと候補ありで返す形が違う() {
        let prompt = 権限();
        let plain =
            決定(&build_reply(&prompt, &PromptAnswer::Allow { suggestion: None }).unwrap());
        assert_eq!(plain, json!({"behavior": "allow"}));

        let chosen = 決定(
            &build_reply(
                &prompt,
                &PromptAnswer::Allow {
                    suggestion: Some(1),
                },
            )
            .unwrap(),
        );
        assert_eq!(chosen["behavior"], "allow");
        assert_eq!(chosen["updatedPermissions"], json!([prompt.suggestions[1]]));
    }

    #[test]
    fn 拒否は理由と中断を付けたときだけ付ける() {
        let prompt = 権限();
        let bare = 決定(
            &build_reply(
                &prompt,
                &PromptAnswer::Deny {
                    message: None,
                    interrupt: false,
                },
            )
            .unwrap(),
        );
        assert_eq!(bare, json!({"behavior": "deny"}));

        let full = 決定(
            &build_reply(
                &prompt,
                &PromptAnswer::Deny {
                    message: Some("やめて".to_string()),
                    interrupt: true,
                },
            )
            .unwrap(),
        );
        assert_eq!(
            full,
            json!({"behavior": "deny", "message": "やめて", "interrupt": true})
        );

        let empty_message = 決定(
            &build_reply(
                &prompt,
                &PromptAnswer::Deny {
                    message: Some(String::new()),
                    interrupt: false,
                },
            )
            .unwrap(),
        );
        assert_eq!(
            empty_message,
            json!({"behavior": "deny"}),
            "空の理由は付けない"
        );
    }

    #[test]
    fn プランの承認は元の入力と権限モードを返す() {
        let prompt = プラン();
        for (mode, expected) in [
            (PlanApproveMode::Auto, "auto"),
            (PlanApproveMode::Manual, "default"),
        ] {
            let decision =
                決定(&build_reply(&prompt, &PromptAnswer::PlanApprove { mode }).unwrap());
            assert_eq!(decision["behavior"], "allow");
            assert_eq!(decision["updatedInput"], prompt.tool_input);
            assert_eq!(
                decision["updatedPermissions"],
                json!([{"type": "setMode", "mode": expected, "destination": "session"}])
            );
        }
    }

    #[test]
    fn プランの修正依頼は拒否で理由を返す() {
        let decision = 決定(
            &build_reply(
                &プラン(),
                &PromptAnswer::PlanRevise {
                    message: "もっと小さく".to_string(),
                },
            )
            .unwrap(),
        );
        assert_eq!(
            decision,
            json!({"behavior": "deny", "message": "もっと小さく"})
        );
        assert!(
            build_reply(
                &プラン(),
                &PromptAnswer::PlanRevise {
                    message: "  ".to_string()
                }
            )
            .is_err(),
            "空の修正依頼は断る"
        );
    }

    #[test]
    fn 種類に合わない答えは断る() {
        let allow = PromptAnswer::Allow { suggestion: None };
        let question = PromptAnswer::Question {
            answers: vec![QuestionAnswer {
                question: "x".to_string(),
                values: vec!["y".to_string()],
            }],
        };
        let approve = PromptAnswer::PlanApprove {
            mode: PlanApproveMode::Auto,
        };
        let revise = PromptAnswer::PlanRevise {
            message: "m".to_string(),
        };
        for (prompt, answers) in [
            (質問(), vec![&allow, &approve, &revise]),
            (権限(), vec![&question, &approve, &revise]),
            (プラン(), vec![&allow, &question]),
        ] {
            for answer in answers {
                assert!(
                    build_reply(&prompt, answer).is_err(),
                    "{} に {} で答えられてはいけない",
                    prompt.kind.as_str(),
                    answer.as_str()
                );
            }
        }
    }

    #[test]
    fn 範囲外の候補と聞かれていない質問と空の選択は断る() {
        assert!(
            build_reply(
                &権限(),
                &PromptAnswer::Allow {
                    suggestion: Some(2)
                }
            )
            .is_err(),
            "候補は2件しかない"
        );
        assert!(
            build_reply(
                &権限(),
                &PromptAnswer::Allow {
                    suggestion: Some(1)
                }
            )
            .is_ok(),
            "境界の1件目は通る"
        );
        let ask = |question: &str, values: Vec<&str>| PromptAnswer::Question {
            answers: vec![QuestionAnswer {
                question: question.to_string(),
                values: values.into_iter().map(str::to_string).collect(),
            }],
        };
        assert!(build_reply(&質問(), &ask("知らない質問", vec!["a"])).is_err());
        assert!(build_reply(&質問(), &ask("色は？", vec![])).is_err());
        assert!(build_reply(&質問(), &ask("色は？", vec![""])).is_err());
        assert!(
            build_reply(&質問(), &PromptAnswer::Question { answers: vec![] }).is_err(),
            "答えが1つも無い"
        );
    }

    #[test]
    fn 質問は全部に答えがそろい単一選択は1つだけで重複が無いときだけ通る() {
        let ask = |answers: Vec<(&str, Vec<&str>)>| PromptAnswer::Question {
            answers: answers
                .into_iter()
                .map(|(question, values)| QuestionAnswer {
                    question: question.to_string(),
                    values: values.into_iter().map(str::to_string).collect(),
                })
                .collect(),
        };
        let partial = build_reply(&質問(), &ask(vec![("好きな果物は？", vec!["りんご"])]))
            .expect_err("残りの質問が未回答なら断る");
        assert!(partial.contains("色は？"), "足りない質問を言う: {partial}");
        let two = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご"]),
                ("色は？", vec!["赤", "青"]),
            ]),
        )
        .expect_err("単一選択に2つは断る");
        assert!(two.contains("色は？"), "{two}");
        let dup = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご", "りんご"]),
                ("色は？", vec!["赤"]),
            ]),
        )
        .expect_err("重複は断る");
        assert!(dup.contains("りんご"), "{dup}");
        let twice = build_reply(
            &質問(),
            &ask(vec![
                ("好きな果物は？", vec!["りんご"]),
                ("好きな果物は？", vec!["みかん"]),
                ("色は？", vec!["赤"]),
            ]),
        )
        .expect_err("同じ質問を2回は断る");
        assert!(twice.contains("2つ"), "{twice}");
        assert!(
            build_reply(
                &質問(),
                &ask(vec![
                    ("好きな果物は？", vec!["りんご", "みかん"]),
                    ("色は？", vec!["赤"]),
                ]),
            )
            .is_ok(),
            "全部に答えがそろえば通る"
        );
    }

    #[test]
    fn 質問は拒否もできる() {
        let decision = 決定(
            &build_reply(
                &質問(),
                &PromptAnswer::Deny {
                    message: None,
                    interrupt: false,
                },
            )
            .unwrap(),
        );
        assert_eq!(decision["behavior"], "deny");
    }

    #[test]
    fn 受け口は答えの本文を受け取る() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let request_id = prompt.request_id.clone();
        let (mut receiver, displaced) = cell.open(prompt, None);
        assert!(displaced.is_none());
        assert!(receiver.try_recv().is_err(), "答えるまでは何も来ない");

        let taken = cell
            .answer(&request_id, |prompt| {
                build_reply(prompt, &PromptAnswer::Allow { suggestion: None })
            })
            .expect("答えられること");
        assert_eq!(taken.request_id, request_id);
        match receiver.try_recv().expect("返事が来ていること") {
            Reply::Body(text) => assert_eq!(決定(&text)["behavior"], "allow"),
            Reply::Gone => panic!("本文が来るはず"),
        }
        assert!(cell.current().is_none(), "答えたら確認は消える");
    }

    #[test]
    fn 要求idが違えば答えを捨てて確認は残す() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let (mut receiver, _) = cell.open(prompt.clone(), None);
        let err = cell
            .answer("古いid", |_| Ok("{}".to_string()))
            .expect_err("断られること");
        assert_eq!(err, STALE_PROMPT);
        assert_eq!(cell.current(), Some(prompt));
        assert!(receiver.try_recv().is_err(), "受け口には何も流れない");
    }

    #[test]
    fn 受け口がもう切れていたら答えは渡せず断る() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let (receiver, _) = cell.open(prompt, None);
        drop(receiver);
        let err = cell
            .answer(&id, |_| Ok("{}".to_string()))
            .expect_err("渡せなかったと断ること");
        assert_eq!(err, HOOK_GONE);
        assert!(cell.current().is_none(), "切れた確認は残さない");
    }

    #[test]
    fn 確認が無いときの答えは断る() {
        let cell = PromptCell::default();
        assert_eq!(
            cell.answer("x", |_| Ok("{}".to_string())).unwrap_err(),
            NO_PENDING
        );
    }

    #[test]
    fn 種類に合わない答えのときも確認は残る() {
        let cell = PromptCell::default();
        let prompt = 質問();
        let id = prompt.request_id.clone();
        let (mut receiver, _) = cell.open(prompt, None);
        assert!(
            cell.answer(&id, |prompt| build_reply(
                prompt,
                &PromptAnswer::Allow { suggestion: None }
            ))
            .is_err()
        );
        assert!(cell.current().is_some());
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn 次の確認は前の確認を追い出して受け口へ返せる答えは無いと伝える() {
        let cell = PromptCell::default();
        let first = 権限();
        let (mut first_receiver, _) = cell.open(first.clone(), None);
        let second = プラン();
        let (_second_receiver, displaced) = cell.open(second.clone(), None);
        assert_eq!(displaced, Some(first));
        assert!(matches!(
            first_receiver.try_recv().expect("前の受け口へ伝わる"),
            Reply::Gone
        ));
        assert_eq!(cell.current(), Some(second));
    }

    #[test]
    fn 閉じるときは要求idが合うときだけ取り出す() {
        let cell = PromptCell::default();
        let prompt = 権限();
        let id = prompt.request_id.clone();
        let (mut receiver, _) = cell.open(prompt, None);
        assert!(cell.close(Some("別のid")).is_none(), "別の確認は消さない");
        assert!(cell.current().is_some());
        assert_eq!(cell.close(Some(&id)).map(|p| p.request_id), Some(id));
        assert!(matches!(receiver.try_recv().unwrap(), Reply::Gone));
        assert!(cell.close(None).is_none(), "空のときは何も無い");
    }
}
