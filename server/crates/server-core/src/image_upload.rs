//! 入力欄（とメモ）から送る画像1枚の上限（追加要件）。設定は DB（`image_upload_max_bytes`）。
//!
//! いま効いている上限は `min(設定の値（無ければ既定 10 MiB）, 構成の天井)`。構成の天井は、
//! ローカルモードなら [`protocol::fs::MAX_BLOB_BYTES`]（100 MiB）、サーバモードなら
//! [`protocol::fs::WIRE_BLOB_MAX_BYTES`]（10 MiB。サーバ ↔ PC の線で運べる上限）。

use crate::file_view::{Deployment, FileViewPolicy};
use protocol::fs::{
    DEFAULT_IMAGE_UPLOAD_MAX_BYTES, IMAGE_UPLOAD_LIMIT_CHOICES, MAX_BLOB_BYTES,
    WIRE_BLOB_MAX_BYTES, limit_label,
};
use sea_orm::DatabaseConnection;

/// 構成の天井。
pub fn cap(policy: &FileViewPolicy) -> u64 {
    match policy.deployment {
        Deployment::Local => MAX_BLOB_BYTES,
        Deployment::Server => WIRE_BLOB_MAX_BYTES,
    }
}

/// 設定画面と CLI に見せる状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LimitState {
    /// いま効いている上限
    pub max_bytes: u64,
    /// 値を入れてあるか
    pub configured: bool,
}

/// いま効いている上限。DB が読めない・選択肢に無い値なら既定へ倒す
/// （ログに warn を1行。`kind = "image_upload_limit_unreadable"`）。
pub async fn effective_limit(db: &DatabaseConnection, policy: &FileViewPolicy) -> u64 {
    limit_state(db, policy).await.max_bytes
}

/// 設定の値と構成の天井から、いまの状態を出す。
///
/// `file_view::effective_limit` の「同じ理由が続く間は1回だけ」の仕組みは写さない。
/// 呼ばれるのは送るときと設定を読むときだけで、1件ごとに回る場所ではない。
pub async fn limit_state(db: &DatabaseConnection, policy: &FileViewPolicy) -> LimitState {
    let fallback = DEFAULT_IMAGE_UPLOAD_MAX_BYTES.min(cap(policy));
    match crate::db::settings::image_upload_max_bytes(db).await {
        Ok(Some(value)) if IMAGE_UPLOAD_LIMIT_CHOICES.contains(&value) => LimitState {
            max_bytes: value.min(cap(policy)),
            configured: true,
        },
        Ok(None) => LimitState {
            max_bytes: fallback,
            configured: false,
        },
        Ok(Some(value)) => {
            tracing::warn!(
                kind = "image_upload_limit_unreadable",
                reason = "not_a_choice",
                value,
                fallback,
                "入力欄から送る画像の上限に選択肢に無い値が入っているので、既定で受けます"
            );
            LimitState {
                max_bytes: fallback,
                configured: false,
            }
        }
        Err(err) => {
            tracing::warn!(
                kind = "image_upload_limit_unreadable",
                reason = "db",
                error = %err,
                fallback,
                "入力欄から送る画像の上限を読めないので、既定で受けます"
            );
            LimitState {
                max_bytes: fallback,
                configured: false,
            }
        }
    }
}

/// 構成の天井を超える値を断る文。呼び手が 400 にする。
pub fn over_cap_reason(policy: &FileViewPolicy) -> String {
    format!(
        "サーバを介す構成では、送れる画像の上限は {} より上げられません（サーバと PC の間で運べる大きさの上限です）",
        limit_label(cap(policy))
    )
}

/// 上限を変える。`None` は既定へ戻す。構成の天井を超える値は日本語の文で断る
/// （呼び手が 400 にする）。
pub async fn change_limit(
    db: &DatabaseConnection,
    policy: &FileViewPolicy,
    bytes: Option<u64>,
) -> Result<Result<(), String>, sea_orm::DbErr> {
    if let Some(value) = bytes
        && value > cap(policy)
    {
        return Ok(Err(over_cap_reason(policy)));
    }
    crate::db::settings::set_image_upload_max_bytes(db, bytes).await?;
    Ok(Ok(()))
}

/// 選べる値（構成の天井以下だけ）。
pub fn choices(policy: &FileViewPolicy) -> Vec<u64> {
    IMAGE_UPLOAD_LIMIT_CHOICES
        .into_iter()
        .filter(|choice| *choice <= cap(policy))
        .collect()
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]
    use super::*;

    #[test]
    fn 構成の天井はローカルで100MiB_サーバを介すと10MiB() {
        assert_eq!(cap(&FileViewPolicy::local(None)), 100 * 1024 * 1024);
        assert_eq!(cap(&FileViewPolicy::server(None)), 10 * 1024 * 1024);
    }

    #[test]
    fn 選べる値は構成の天井以下だけ() {
        assert_eq!(
            choices(&FileViewPolicy::server(None)),
            vec![10 * 1024 * 1024]
        );
        assert_eq!(choices(&FileViewPolicy::local(None)).len(), 5);
    }

    #[test]
    fn 天井を超える値の断りは天井の大きさを言う() {
        let reason = over_cap_reason(&FileViewPolicy::server(None));
        assert!(reason.contains("10 MB"), "{reason}");
        assert!(reason.contains("サーバを介す構成では"), "{reason}");
    }
}
