//! 利用者のグローバル設定 `~/.claude/settings.json` の `modelPicker` を読む（設計§3・§13-4）。
//!
//! # なぜダッシュボードがこれを読むのか
//!
//! CLI の `/model` に並ぶ行は、組み込みの別名に、この設定の `modelPicker.options` を
//! 足したものになる（`replaceBuiltInOptions` が true なら置き換え）。画面の選択欄も
//! **同じ行を同じ順で**並べないと、CLI と画面で探し方が食い違う。CLI 自身に一覧を
//! 名乗らせる入口が無い（`--help` の `--model` に choices は出ない）ので、同じ材料で
//! ある設定を読む。
//!
//! # 中身は解釈しない
//!
//! 行の形（`model` / `label` / `description` / `behavesAs`）は CLI のものなので、
//! ここでは JSON のまま運ぶ。キーが増えてもそのまま届き、サーバも解釈しない。
//!
//! # 読めなくても止まらない
//!
//! ファイルが無い・壊れている・権限が無いときは `null` を返す。画面は組み込みの
//! 別名だけで並ぶ（§13-4 の「表が無くても動く」と同じ）。ただし**「設定していない」
//! と「読めなかった」は、記録に1行残すことで区別する**（無言で消えた原因を追えなく
//! しないため）。
//!
//! # ホームの場所は OS で違う
//!
//! Windows には `HOME` が無い（`config.rs` の `STATE_HOME_ENV_WINDOWS` と同じ理由）。
//! `$HOME` → `%USERPROFILE%` の順で見る。テスト用の差し替えは
//! [`crate::claude_home::CLAUDE_HOME_ENV`] を使う（履歴の場所と同じ口）。

use crate::claude_home::CLAUDE_HOME_ENV;
use std::path::{Path, PathBuf};

/// `settings.json` の中で拾うキー。
///
/// **ここ以外のキーは読まない・書かない。** `model` キーは [`crate::claude_settings`]
/// が守っている（書き換えてよい唯一のキー）。
const PICKER_KEY: &str = "modelPicker";

/// 中身のある環境変数だけを返す。**空文字は「無い」と同じ扱い**にする。
fn non_empty(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|value| !value.is_empty())
}

/// `~/.claude/settings.json` の場所。ホームが分からなければ `None`。
///
/// **空のホームで相対パスを作らない。** `PathBuf::from("")` へ繋ぐと、カレント
/// ディレクトリの `.claude/settings.json` を別の設定として拾ってしまう。
pub fn settings_path() -> Option<PathBuf> {
    let home = non_empty(CLAUDE_HOME_ENV)
        .or_else(|| non_empty("HOME"))
        .or_else(|| non_empty("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".claude").join("settings.json"))
}

/// `~/.claude/settings.json` から読む。無ければ `null`。
pub fn discover() -> serde_json::Value {
    resolve(None)
}

/// 設定ファイルの場所が決まっているならそこから、無ければ既定の場所から読む。
///
/// **`config.toml` の `claude_settings_path` を優先する。** ダッシュボードは
/// その場所の `model` キーを守っている（[`crate::claude_settings`]）ので、
/// 同じファイルの `modelPicker` も同じ場所から読まないと、別の利用者の設定を
/// 拾ったり、本物の設定を読めなかったりする。
pub fn resolve(configured: Option<&Path>) -> serde_json::Value {
    let path = configured.map(Path::to_path_buf).or_else(settings_path);
    match path {
        Some(path) => from_path(&path),
        None => serde_json::Value::Null,
    }
}

/// 指定のファイルから読む。無ければ `null`。
pub fn from_path(path: &Path) -> serde_json::Value {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        // ファイルが無いのは「まだ設定していない」だけ。記録は要らない
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return serde_json::Value::Null;
        }
        Err(err) => {
            tracing::warn!(
                path = %path.display(),
                %err,
                "モデルの設定を読めません。選択欄は組み込みのモデルだけで並べます"
            );
            return serde_json::Value::Null;
        }
    };

    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(json) => json
            .get(PICKER_KEY)
            .cloned()
            .unwrap_or(serde_json::Value::Null),
        Err(err) => {
            tracing::warn!(
                path = %path.display(),
                %err,
                "モデルの設定が壊れています。選択欄は組み込みのモデルだけで並べます"
            );
            serde_json::Value::Null
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    fn temp_file(label: &str, body: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-model-picker-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("一時ディレクトリを作れること");
        let path = dir.join("settings.json");
        std::fs::write(&path, body).expect("書けること");
        (dir, path)
    }

    #[test]
    fn 設定の行を取り出す() {
        let (dir, path) = temp_file(
            "read",
            r#"{
              "model": "opus",
              "modelPicker": {
                "options": [
                  { "model": "sol", "label": "Sol", "description": "速い" }
                ],
                "replaceBuiltInOptions": false
              }
            }"#,
        );

        let picker = from_path(&path);
        assert_eq!(picker["options"][0]["model"], "sol");
        assert_eq!(picker["options"][0]["label"], "Sol");
        assert_eq!(picker["replaceBuiltInOptions"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 設定ファイルの場所が決まっていればそこから読む() {
        // `config.toml` の `claude_settings_path` は、ダッシュボードが `model` キーを
        // 守っているファイル。`modelPicker` も同じ場所から読む
        let (dir, path) = temp_file(
            "configured",
            r#"{ "modelPicker": { "options": [{ "model": "luna" }] } }"#,
        );
        assert_eq!(resolve(Some(&path))["options"][0]["model"], "luna");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn キーが無ければ空で返る() {
        // 設定していない利用者。**組み込みの別名だけで画面は成り立つ**
        let (dir, path) = temp_file("missing-key", r#"{ "model": "opus" }"#);
        assert_eq!(from_path(&path), serde_json::Value::Null);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 壊れていても落ちない() {
        let (dir, path) = temp_file("broken", "{ これは JSON ではない");
        assert_eq!(from_path(&path), serde_json::Value::Null);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ファイルが無くても落ちない() {
        let path = std::env::temp_dir().join("agentdashboard-model-picker-無い.json");
        let _ = std::fs::remove_file(&path);
        assert_eq!(from_path(&path), serde_json::Value::Null);
    }

    #[test]
    fn 空の環境変数は無い扱いにする() {
        // `PathBuf::from("")` へ繋ぐと、カレントの `.claude/settings.json` を
        // 別の利用者の設定として拾ってしまう。**空文字は「無い」と同じ**
        assert_eq!(non_empty("AGENTDASHBOARD_無い環境変数"), None);
    }
}
