//! `session prompt` の表示と、`session answer` の引数から [`PromptAnswer`] を組む部分。
//!
//! **照合と最終の組み立ては、確認を握っているセッションホストが持つ**
//! （`session_host_core::session::prompt::build_reply`）。ここは「引数を答えの形に直す」
//! だけで、確認の種類に合わない答えや聞かれていない質問は、向こうが断る。

use protocol::{PendingPrompt, PlanApproveMode, PromptAnswer, PromptKind, QuestionAnswer};
use serde_json::Value;

/// `session answer` の引数。**答えの種類は1つだけ**（clap の group が強制する）。
#[derive(Debug, Default, Clone)]
pub struct AnswerSpec {
    /// `質問文=選んだ値`。同じ質問を繰り返すと複数選択になる
    pub choose: Vec<String>,
    pub allow: bool,
    pub suggestion: Option<u32>,
    pub deny: bool,
    pub message: Option<String>,
    pub interrupt: bool,
    pub approve_plan: Option<PlanApproveMode>,
    pub revise: Option<String>,
}

/// 引数を答えに直す。
pub fn build_answer(spec: &AnswerSpec) -> Result<PromptAnswer, String> {
    let chosen = [
        !spec.choose.is_empty(),
        spec.allow,
        spec.deny,
        spec.approve_plan.is_some(),
        spec.revise.is_some(),
    ]
    .into_iter()
    .filter(|set| *set)
    .count();
    if chosen != 1 {
        return Err(
            "答えの種類は1つだけ指定してください（--choose / --allow / --deny / --approve-plan / --revise）"
                .to_string(),
        );
    }
    if !spec.choose.is_empty() {
        let mut answers: Vec<QuestionAnswer> = Vec::new();
        for item in &spec.choose {
            let (question, value) = item.split_once('=').ok_or_else(|| {
                format!("--choose は「質問文=選んだ値」の形で渡してください：{item}")
            })?;
            match answers
                .iter_mut()
                .find(|answer| answer.question == question)
            {
                Some(answer) => answer.values.push(value.to_string()),
                None => answers.push(QuestionAnswer {
                    question: question.to_string(),
                    values: vec![value.to_string()],
                }),
            }
        }
        return Ok(PromptAnswer::Question { answers });
    }
    if spec.allow {
        return Ok(PromptAnswer::Allow {
            suggestion: spec.suggestion,
        });
    }
    if spec.deny {
        return Ok(PromptAnswer::Deny {
            message: spec.message.clone(),
            interrupt: spec.interrupt,
        });
    }
    if let Some(mode) = spec.approve_plan {
        return Ok(PromptAnswer::PlanApprove { mode });
    }
    if let Some(message) = &spec.revise {
        return Ok(PromptAnswer::PlanRevise {
            message: message.clone(),
        });
    }
    unreachable!("上で1つだけ立っていることを確かめた")
}

fn question_texts(prompt: &PendingPrompt) -> Vec<String> {
    prompt
        .tool_input
        .get("questions")
        .and_then(Value::as_array)
        .map(|questions| {
            questions
                .iter()
                .filter_map(|question| question.get("question").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `--choose 2=選んだ値` の `2` を、いまの確認の2つ目の質問の文へ直す。
///
/// 質問の文に `=` が入っていると、最初の `=` で割る書き方では指定できない。番号なら指定できる。
/// **質問の文そのものが数字だけのときは、文を優先する**（今の書き方を壊さない）。同じ質問を
/// 番号と文の両方で指定したときは1つにまとめる（サーバは同じ質問の重複を断る）。
pub fn resolve_question_numbers(
    answer: PromptAnswer,
    prompt: &PendingPrompt,
) -> Result<PromptAnswer, String> {
    let PromptAnswer::Question { answers } = answer else {
        return Ok(answer);
    };
    let texts = question_texts(prompt);
    let mut resolved: Vec<QuestionAnswer> = Vec::new();
    for item in answers {
        let question = match item.question.parse::<usize>() {
            Ok(number) if !texts.contains(&item.question) => {
                if number == 0 || number > texts.len() {
                    return Err(format!(
                        "質問 {number} はありません（質問は {} 個です。番号は1から数えます）",
                        texts.len()
                    ));
                }
                texts[number - 1].clone()
            }
            _ => item.question,
        };
        match resolved.iter_mut().find(|found| found.question == question) {
            Some(found) => found.values.extend(item.values),
            None => resolved.push(QuestionAnswer {
                question,
                values: item.values,
            }),
        }
    }
    Ok(PromptAnswer::Question { answers: resolved })
}

fn clip(text: &str, max: usize) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c == '\n' { ' ' } else { c })
        .collect();
    if flat.chars().count() <= max {
        flat
    } else {
        let head: String = flat.chars().take(max).collect();
        format!("{head}…")
    }
}

/// `session prompt` の人向けの表示。**道具の入力は先頭だけ**（長い入力を端末へ流さない）。
pub fn render_prompt(prompt: &PendingPrompt, card: &str) -> String {
    let mut lines = vec![
        format!("要求ID       : {}", prompt.request_id),
        format!(
            "種類         : {}（{}）",
            match prompt.kind {
                PromptKind::Question => "質問",
                PromptKind::Permission => "権限確認",
                PromptKind::Plan => "プラン承認",
            },
            prompt.tool_name
        ),
    ];
    if let Some(mode) = &prompt.permission_mode {
        lines.push(format!("権限モード   : {mode}"));
    }
    match prompt.kind {
        PromptKind::Question => {
            let questions = prompt
                .tool_input
                .get("questions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for (index, question) in questions.iter().enumerate() {
                let text = question
                    .get("question")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let multi = question
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                lines.push(format!(
                    "質問 {}       : {}{}",
                    index + 1,
                    text,
                    if multi { "（複数選べる）" } else { "" }
                ));
                for option in question
                    .get("options")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let label = option.get("label").and_then(Value::as_str).unwrap_or("");
                    let description = option
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if description.is_empty() {
                        lines.push(format!("  - {label}"));
                    } else {
                        lines.push(format!("  - {label}：{}", clip(description, 60)));
                    }
                }
            }
        }
        PromptKind::Permission => {
            let input = prompt
                .tool_input
                .get("command")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| prompt.tool_input.to_string());
            lines.push(format!("入力         : {}", clip(&input, 120)));
            for (index, suggestion) in prompt.suggestions.iter().enumerate() {
                lines.push(format!(
                    "候補 {index}       : {}",
                    clip(&suggestion.to_string(), 100)
                ));
            }
        }
        PromptKind::Plan => {
            let plan = prompt
                .tool_input
                .get("plan")
                .and_then(Value::as_str)
                .unwrap_or("");
            lines.push(format!("プラン       : {}", clip(plan, 160)));
        }
    }
    lines.push("答え方（読んだこの確認にだけ当てるので、要求 ID を付ける）:".to_string());
    lines.extend(answer_examples(prompt, card));
    lines.join("\n")
}

fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

fn answer_examples(prompt: &PendingPrompt, card: &str) -> Vec<String> {
    let base = format!(
        "agentdashboard session answer {card} --request-id {}",
        prompt.request_id
    );
    match prompt.kind {
        PromptKind::Question => {
            let picks: Vec<String> = prompt
                .tool_input
                .get("questions")
                .and_then(Value::as_array)
                .map(|questions| {
                    questions
                        .iter()
                        .filter_map(|question| {
                            let text = question.get("question").and_then(Value::as_str)?;
                            let label = question
                                .get("options")
                                .and_then(Value::as_array)
                                .and_then(|options| options.first())
                                .and_then(|option| option.get("label"))
                                .and_then(Value::as_str)
                                .unwrap_or("選んだ値");
                            Some(format!(
                                "--choose {}",
                                shell_quote(&format!("{text}={label}"))
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let picks = if picks.is_empty() {
                format!("--choose {}", shell_quote("質問文=選んだ値"))
            } else {
                picks.join(" ")
            };
            vec![
                format!("  {base} {picks}"),
                "  （質問は全部に答える。単一選択は値を1つだけ。複数選べる質問は同じ質問を繰り返す。質問は番号でも指定できる：--choose '2=選んだ値'）".to_string(),
                format!("  {base} --deny"),
            ]
        }
        PromptKind::Permission => vec![format!("  {base} --allow"), format!("  {base} --deny")],
        PromptKind::Plan => vec![
            format!("  {base} --approve-plan auto"),
            format!("  {base} --approve-plan manual"),
            format!("  {base} --revise {}", shell_quote("直してほしい点")),
            format!("  {base} --deny"),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> AnswerSpec {
        AnswerSpec::default()
    }

    #[test]
    fn 選択は同じ質問を束ねて複数選択になる() {
        let answer = build_answer(&AnswerSpec {
            choose: vec![
                "果物は？=りんご".to_string(),
                "色は？=赤".to_string(),
                "果物は？=みかん".to_string(),
            ],
            ..spec()
        })
        .unwrap();
        assert_eq!(
            answer,
            PromptAnswer::Question {
                answers: vec![
                    QuestionAnswer {
                        question: "果物は？".to_string(),
                        values: vec!["りんご".to_string(), "みかん".to_string()],
                    },
                    QuestionAnswer {
                        question: "色は？".to_string(),
                        values: vec!["赤".to_string()],
                    },
                ]
            }
        );
    }

    #[test]
    fn 値に等号が入っていても最初の等号で割る() {
        let answer = build_answer(&AnswerSpec {
            choose: vec!["式は？=a=b".to_string()],
            ..spec()
        })
        .unwrap();
        assert_eq!(
            answer,
            PromptAnswer::Question {
                answers: vec![QuestionAnswer {
                    question: "式は？".to_string(),
                    values: vec!["a=b".to_string()],
                }]
            }
        );
    }

    #[test]
    fn 等号の無い選択は断る() {
        assert!(
            build_answer(&AnswerSpec {
                choose: vec!["りんご".to_string()],
                ..spec()
            })
            .is_err()
        );
    }

    fn 二問の確認() -> PendingPrompt {
        PendingPrompt {
            request_id: "r".to_string(),
            kind: PromptKind::Question,
            tool_name: "AskUserQuestion".to_string(),
            tool_input: serde_json::json!({"questions": [
                {"question": "式は a=b か？", "multiSelect": false,
                 "options": [{"label": "はい"}, {"label": "いいえ"}]},
                {"question": "色は？", "multiSelect": true,
                 "options": [{"label": "赤"}, {"label": "青"}]}
            ]}),
            suggestions: vec![],
            permission_mode: None,
            requested_at: 0,
            agent_type: None,
            subagent: false,
            waiting: 0,
            notice: None,
        }
    }

    #[test]
    fn 質問は番号でも指定できて同じ質問は1つにまとまる() {
        let answer = build_answer(&AnswerSpec {
            choose: vec![
                "1=はい".to_string(),
                "2=赤".to_string(),
                "色は？=青".to_string(),
            ],
            ..spec()
        })
        .unwrap();
        let resolved = resolve_question_numbers(answer, &二問の確認()).unwrap();
        assert_eq!(
            resolved,
            PromptAnswer::Question {
                answers: vec![
                    QuestionAnswer {
                        question: "式は a=b か？".to_string(),
                        values: vec!["はい".to_string()],
                    },
                    QuestionAnswer {
                        question: "色は？".to_string(),
                        values: vec!["赤".to_string(), "青".to_string()],
                    },
                ]
            }
        );
    }

    #[test]
    fn 範囲外の質問番号は断る() {
        for number in ["0", "3"] {
            let answer = build_answer(&AnswerSpec {
                choose: vec![format!("{number}=赤")],
                ..spec()
            })
            .unwrap();
            let error = resolve_question_numbers(answer, &二問の確認()).unwrap_err();
            assert!(error.contains("2 個"), "{error}");
        }
    }

    #[test]
    fn 質問の例は全部の質問を含む() {
        let text = render_prompt(&二問の確認(), "c1");
        assert!(
            text.contains("--choose '式は a=b か？=はい' --choose '色は？=赤'"),
            "{text}"
        );
        assert!(text.contains("質問は番号でも指定できる"), "{text}");
    }

    #[test]
    fn 許可と拒否とプランの答えを組む() {
        assert_eq!(
            build_answer(&AnswerSpec {
                allow: true,
                suggestion: Some(1),
                ..spec()
            })
            .unwrap(),
            PromptAnswer::Allow {
                suggestion: Some(1)
            }
        );
        assert_eq!(
            build_answer(&AnswerSpec {
                deny: true,
                message: Some("だめ".to_string()),
                interrupt: true,
                ..spec()
            })
            .unwrap(),
            PromptAnswer::Deny {
                message: Some("だめ".to_string()),
                interrupt: true
            }
        );
        assert_eq!(
            build_answer(&AnswerSpec {
                approve_plan: Some(PlanApproveMode::Manual),
                ..spec()
            })
            .unwrap(),
            PromptAnswer::PlanApprove {
                mode: PlanApproveMode::Manual
            }
        );
        assert_eq!(
            build_answer(&AnswerSpec {
                revise: Some("小さく".to_string()),
                ..spec()
            })
            .unwrap(),
            PromptAnswer::PlanRevise {
                message: "小さく".to_string()
            }
        );
    }

    #[test]
    fn 答えの種類が0個でも2個でも断る() {
        assert!(build_answer(&spec()).is_err());
        assert!(
            build_answer(&AnswerSpec {
                allow: true,
                deny: true,
                ..spec()
            })
            .is_err()
        );
    }

    #[test]
    fn 表示は種類ごとに要点が出る() {
        let question = PendingPrompt {
            request_id: "r".to_string(),
            kind: PromptKind::Question,
            tool_name: "AskUserQuestion".to_string(),
            tool_input: serde_json::json!({"questions": [
                {"question": "色は？", "multiSelect": true,
                 "options": [{"label": "赤", "description": "あか"}, {"label": "青"}]}
            ]}),
            suggestions: vec![],
            permission_mode: None,
            requested_at: 0,
            agent_type: None,
            subagent: false,
            waiting: 0,
            notice: None,
        };
        let text = render_prompt(&question, "c1");
        assert!(text.contains("質問"), "{text}");
        assert!(text.contains("色は？（複数選べる）"), "{text}");
        assert!(
            text.contains("- 赤：あか") && text.contains("- 青"),
            "{text}"
        );

        let permission = PendingPrompt {
            kind: PromptKind::Permission,
            tool_name: "Bash".to_string(),
            tool_input: serde_json::json!({"command": "ls -la"}),
            suggestions: vec![serde_json::json!({"type": "addRules"})],
            ..question.clone()
        };
        let text = render_prompt(&permission, "c1");
        assert!(
            text.contains("権限確認") && text.contains("ls -la"),
            "{text}"
        );
        assert!(text.contains("候補 0"), "{text}");

        let plan = PendingPrompt {
            kind: PromptKind::Plan,
            tool_name: "ExitPlanMode".to_string(),
            tool_input: serde_json::json!({"plan": "1. やる"}),
            suggestions: vec![],
            ..question.clone()
        };
        assert!(render_prompt(&plan, "c1").contains("1. やる"));
        assert!(
            text.contains("session answer c1 --request-id r --allow"),
            "{text}"
        );
        let plan_text = render_prompt(&plan, "c1");
        assert!(
            plan_text.contains("session answer c1 --request-id r --approve-plan auto"),
            "{plan_text}"
        );
        let question_text = render_prompt(&question, "c1");
        assert!(
            question_text.contains("--request-id r --choose '色は？=赤'"),
            "{question_text}"
        );
    }
}
