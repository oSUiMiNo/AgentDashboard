//! 実体（走っている claude）の居ないカードに操作が飛んだときの、断りの言い分。
//!
//! # なぜ1か所に置くのか
//!
//! 断る場所は3つある——入口（[`crate::ws`]）・ローカルの実装（`core::local`）・セルフホストの
//! 実装（[`crate::gateway`]）。それぞれが「見つかりません」と書くと、**眠っているカードや
//! 接続の切れたカードまで「もう無い」と読める**。こちらは持ち主の確認を通った後の話なので、
//! 事情を伏せる理由が無い（[`NOT_FOUND`] と違って言い分けてよい）。
//!
//! # 「無い」と言うのは、記録も無いときだけ
//!
//! 記録（[`SessionMeta`]）が引けないときだけ [`NOT_FOUND`] を返す。記録があるのに実体が
//! 無いのは、眠っている・PC との接続が切れている・終わっている、のどれかで、**利用者が次に
//! すること**が違う（待つ・復旧を押す・諦める）。

use protocol::{SessionMeta, SessionStatus};

use crate::registry::NOT_FOUND;

/// 何をしようとして断られたか。**文の終わり（「〜てください」の前）が変わるだけ。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Attempt {
    /// 指示・キー入力を送る
    Send,
    /// 権限モードを切り替える
    Mode,
    /// モデルを切り替える
    Model,
    /// エフォートを切り替える
    Effort,
    /// 答えを待っている確認に答える
    Answer,
    /// 会話・コードを巻き戻す
    Rewind,
    /// 端末を開く
    Terminal,
}

impl Attempt {
    fn action(self) -> &'static str {
        match self {
            Self::Send => "送って",
            Self::Mode => "権限モードを切り替えて",
            Self::Model => "モデルを切り替えて",
            Self::Effort => "エフォートを切り替えて",
            Self::Answer => "確認に答えて",
            Self::Rewind => "巻き戻して",
            Self::Terminal => "端末を開いて",
        }
    }
}

/// 実体の居ないカードへの操作を断る言い分。
///
/// `meta` が `None` のとき（記録が引けない）だけ、「見つかりません」になる。
/// **呼ぶ側は、持ち主の確認を済ませてから渡すこと**——他人のカードの事情を言い分けると、
/// IDの総当たりで存在を調べられる。
pub fn bodiless(meta: Option<&SessionMeta>, attempt: Attempt) -> String {
    let Some(meta) = meta else {
        return NOT_FOUND.to_string();
    };
    if meta.claude_session_id.is_none() {
        return "このセッションは終わっていて、起こし直す先も記録されていません".to_string();
    }
    if !meta.revivable() {
        return "いまは操作できません（起こしている途中かもしれません）。少し待ってからやり直してください"
            .to_string();
    }
    // 道連れで止まったカードは、利用者が終わらせたわけではないので「眠っている」側
    let ended = matches!(meta.status, SessionStatus::Ended { .. }) && meta.stopped_from.is_none();
    let (state, how) = match (meta.agent_id.is_some(), ended) {
        (false, false) => ("このセッションは眠っています", "『復旧』で起こしてから"),
        (false, true) => ("このセッションは終了しています", "『復旧』で起こしてから"),
        (true, false) => (
            "このセッションは眠っているか、PC との接続が切れています",
            "PC が繋がっていれば『復旧』で起こしてから",
        ),
        (true, true) => (
            "このセッションは終了しているか、PC との接続が切れています",
            "PC が繋がっていれば『復旧』で起こしてから",
        ),
    };
    format!("{state}。{how}{}ください", attempt.action())
}
