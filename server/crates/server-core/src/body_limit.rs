//! 受け口ごとの本文の上限（`入力欄から2MBを超える画像を送れず、英語のエラーが出る`）。
//!
//! axum は上限を書かないと本文を 2 MiB で切り、英語の 413 を返す。画像の口と書き戻しの口は
//! それより大きい本文を受けるので、**口ごとに**上限を書く。全体（ルータの層）には書かない
//! ——ほかの口まで大きい本文を受けるようになるため。
//!
//! 上限を超えた本文は、axum が英語で断る前に**日本語の文へ言い換える**。画面だけでなく
//! CLI にも同じ文が届くように、言い換えはサーバで行う。英語の原文はログへ1行残す。

use axum::{
    extract::rejection::{BytesRejection, StringRejection},
    http::StatusCode,
};

/// 画像の口（添付・メモの画像）の本文の上限。**天井**（`MAX_BLOB_BYTES`、100 MiB）。
///
/// 設定の上限（既定 10 MiB）は、ルータを組む時点では決まらない（DB にある）ので、口の中で
/// [`crate::image_upload::effective_limit`] と比べる。本文は画像のバイト列そのもので包みが
/// 無いので、余白は足さない。
pub const IMAGE_BODY_LIMIT: usize = protocol::fs::MAX_BLOB_BYTES as usize;

/// 書き戻しの口の本文の上限。一括で読める大きさ（3 MiB）＋ 1 MiB。
///
/// 画面の編集は一括で読めたファイル（3 MiB まで）だけを開き、PC 側は**今あるファイル**の
/// 大きさしか見ない。編集で増えるぶんに 1 MiB を見込む。線の上では JSON の字の包みで
/// 膨らむ（改行・引用符は2字、ESC などの制御文字は `\u00XX` の6字）。普通の文章なら2倍の
/// 8 MiB に届かず、WebSocket の1フレーム（16 MiB）の内側に収まる。制御文字ばかりの中身だと
/// 超えうるが、読む向き（PC → サーバ。一括で読む 3 MiB）も同じ弱さを持っており、ここでは
/// 直さない。
pub const WRITE_BODY_LIMIT: usize = (protocol::fs::WHOLE_TEXT_BYTES + 1024 * 1024) as usize;

/// 画像の本文を受け取れなかったときの断り。
///
/// `route` は `attachments` か `memo_blobs`。`ターミナルへの案内` は、ターミナルに貼る道が
/// ある添付の口（入力欄・CLI の `session attach`）なら true、全体メモの画像の口なら false。
/// セッションメモの画像も添付の口を通るので true になるが、画面は 413 の文を自分で作り直す
/// （`web/src/lib/uploadTrouble.ts`）ので、セッションメモの画面にこの案内は出ない。
pub fn 画像の断り(
    rejection: &BytesRejection,
    route: &'static str,
    account_id: uuid::Uuid,
    ターミナルへの案内: bool,
) -> (StatusCode, String) {
    let status = rejection.status();
    tracing::warn!(
        kind = "upload_refused",
        route,
        account_id = %account_id,
        status = status.as_u16(),
        limit = IMAGE_BODY_LIMIT,
        reason = %rejection.body_text(),
        "画像の本文を受け取る前に断った"
    );
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        let limit = protocol::fs::limit_label(protocol::fs::MAX_BLOB_BYTES);
        let 案内 = if ターミナルへの案内 {
            "画像を縮めてから送り直すか、claude のターミナルに直接貼ってください"
        } else {
            "画像を縮めてから貼り直してください"
        };
        (
            status,
            format!("画像が大きすぎて受け取れませんでした（送れるのは1枚 {limit} まで）。{案内}"),
        )
    } else {
        (
            status,
            "画像を最後まで受け取れませんでした（通信が途中で切れたとみられます）。もう一度送ってください"
                .to_string(),
        )
    }
}

/// 設定の上限（いま効いている上限）を超えた画像の断り。413。
///
/// `limit` はいま効いている上限、`cap` は構成の天井。`limit < cap` のときだけ、設定画面で
/// 上げられることを案内する（天井に達していれば、上げられると言わない）。`route`・
/// `ターミナルへの案内` は [`画像の断り`] と同じ。
pub fn 設定を超えた画像の断り(
    bytes: usize,
    limit: u64,
    cap: u64,
    route: &'static str,
    account_id: uuid::Uuid,
    ターミナルへの案内: bool,
) -> (StatusCode, String) {
    tracing::warn!(
        kind = "upload_refused",
        route,
        account_id = %account_id,
        status = 413u16,
        bytes,
        limit,
        cap,
        "画像が設定の上限を超えたので断った"
    );
    let 案内 = if ターミナルへの案内 {
        "画像を縮めてから送り直すか、claude のターミナルに直接貼ってください"
    } else {
        "画像を縮めてから貼り直してください"
    };
    let mut text = format!(
        "画像が大きすぎて受け取れませんでした（この画像は {}。送れるのは1枚 {} まで）。{案内}",
        protocol::fs::human_bytes(bytes as u64),
        protocol::fs::limit_label(limit)
    );
    if limit < cap {
        text.push_str(&format!(
            "。設定画面の「入力欄から送る画像の上限」で {} まで上げられます。",
            protocol::fs::limit_label(cap)
        ));
    }
    (StatusCode::PAYLOAD_TOO_LARGE, text)
}

/// 書き戻しの本文を受け取れなかったときの断り。
pub fn 書き戻しの断り(
    rejection: &StringRejection,
    account_id: uuid::Uuid,
) -> (StatusCode, String) {
    let status = rejection.status();
    tracing::warn!(
        kind = "write_refused",
        account_id = %account_id,
        status = status.as_u16(),
        limit = WRITE_BODY_LIMIT,
        reason = %rejection.body_text(),
        "書き戻しの本文を受け取る前に断った"
    );
    match status {
        StatusCode::PAYLOAD_TOO_LARGE => {
            let limit = protocol::fs::limit_label(WRITE_BODY_LIMIT as u64);
            (
                status,
                format!(
                    "保存する中身が大きすぎて受け取れませんでした（1回に保存できるのは {limit} まで）"
                ),
            )
        }
        StatusCode::BAD_REQUEST => (
            status,
            "保存する中身を文字として読めませんでした（UTF-8 ではありません）".to_string(),
        ),
        _ => (
            status,
            "保存する中身を最後まで受け取れませんでした（通信が途中で切れたとみられます）。もう一度保存してください"
                .to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 画像の口の上限は百メビバイト() {
        // **数を字で書く。** 定数から期待値を組み立てると、壊し方を当てたときに
        // テストも一緒に動いて通ってしまう
        assert_eq!(IMAGE_BODY_LIMIT, 104_857_600);
    }

    #[test]
    fn 設定の上限を超えた断りは_上げられるときだけ設定画面を案内する() {
        let account = uuid::Uuid::from_u128(1);
        let mib = 1024 * 1024_u64;
        let (status, text) = 設定を超えた画像の断り(
            11 * mib as usize,
            10 * mib,
            100 * mib,
            "attachments",
            account,
            true,
        );
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(text.contains("大きすぎ"), "{text}");
        assert!(
            text.contains("11.0 MB"),
            "この画像の大きさを言うこと: {text}"
        );
        assert!(text.contains("10 MB"), "{text}");
        assert!(text.contains("設定画面"), "{text}");
        assert!(text.contains("100 MB"), "{text}");

        let (_, text) = 設定を超えた画像の断り(
            101 * mib as usize,
            100 * mib,
            100 * mib,
            "attachments",
            account,
            true,
        );
        assert!(
            !text.contains("設定画面"),
            "天井ではもう上げられない: {text}"
        );
        assert!(text.contains("100 MB"), "{text}");
    }

    #[test]
    fn 書き戻しの口の上限は四メビバイト() {
        assert_eq!(WRITE_BODY_LIMIT, 4_194_304);
    }

    #[test]
    fn 断り文に入れる大きさの言い方() {
        assert_eq!(
            protocol::fs::limit_label(protocol::fs::MAX_BLOB_BYTES),
            "100 MB"
        );
        assert_eq!(protocol::fs::limit_label(WRITE_BODY_LIMIT as u64), "4 MB");
    }
}
