//! 別名（`opus` など）が今どの版かを、起動している CLI 自身へ聞く（設計§13）。
//!
//! # なぜ CLI へ聞くのか
//!
//! 画面に `Opus 5.6` のような**版番号つきの名前**を出したい。別名の解決先は CLI の版と
//! 利用者の環境で変わるので、こちらで表を持つことはできない。
//!
//! | 経路 | 可否 |
//! |---|---|
//! | `claude --help` の choices | **無い。** `--model` は自由文字列で、権限モードとはここが違う |
//! | 切り替えた結果の覚え（[`crate::model_aliases`]） | **古びる。** 次に切り替えるまで前の版のまま |
//! | CLI の実行ファイルの中の表 | **取れない。** 2.1.354 で中身がバイトコードになった |
//! | **CLI へ別名を指定して起こし、名乗りを読む** | 今の実体が返る。API を呼ばず料金は 0 |
//!
//! `-p /cost` はモデルへ問い合わせずに終わるが、最初の `init` の行には
//! `--model` の別名を解決した正式名が載る。利用者の `~/.claude/settings.json` の
//! `model` も変わらない（`--model` はその起動にだけ効く）。
//!
//! # なぜ id から名前を作るのか
//!
//! `init` の行が名乗るのは id（`claude-opus-5-6`）だけで、通称は付いてこない。
//! **`claude-<系統>-<主>[-<副>]` の形にだけ名前を作り**、合わなければ id をそのまま出す
//! （推測で作らない）。
//!
//! # いつ聞き直すか
//!
//! CLI は**起動中にも自動更新される**。起動直後に1回聞き、その後は実体（パスと更新時刻）を
//! 定期に見て変わっていれば聞き直す。利用者の環境の変更にも追いつけるよう、変わらなくても
//! 時間を置いて聞き直す。待ち受けの開始は待たせない（[`ModelCatalog::watch`] は裏で回る）。

use crate::jsonfile;
use crate::session::lifecycle;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt as _, BufReader};
use tokio::time::{Instant, MissedTickBehavior};

/// 状態ディレクトリに置くファイル名。
const FILE_NAME: &str = "model-catalog.json";

/// 版を聞く別名。画面の組み込みの行と同じ顔ぶれ。
const ALIASES: [&str; 4] = ["opus", "fable", "sonnet", "haiku"];

/// 1回の問い合わせを待つ上限。
const ASK_TIMEOUT: Duration = Duration::from_secs(60);

/// CLI の実体が変わっていないかを見る間隔。
const CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// 実体が変わらなくても聞き直す間隔。
const ASK_AGAIN_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 対応表1件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogEntry {
    /// CLI が名乗る正式名（`claude-opus-5-6`）
    pub id: String,
    /// 聞いた別名（`opus`）。画面はこれで組み込みの行と突き合わせる
    pub family: String,
    /// 画面に出す通称（`Opus 5.6`）
    pub display_name: String,
}

/// ある時点の対応表と、それを聞いた CLI の版。状態ディレクトリへ控える形もこれ。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogSnapshot {
    /// CLI の版。**読めなければ空**
    pub cli_version: String,
    /// 鍵の名前を `models` にしないのは、実行ファイルを走査していた頃の控えを
    /// 読み込まないため（古い控えは読めずに空扱いになる）
    #[serde(rename = "answered")]
    pub models: Vec<CatalogEntry>,
}

/// CLI へ聞いた対応表。**clone しても同じ表を指す。**
#[derive(Debug, Clone, Default)]
pub struct ModelCatalog {
    program: String,
    state_dir: Option<PathBuf>,
    current: Arc<RwLock<CatalogSnapshot>>,
}

impl ModelCatalog {
    /// 何も分からない状態。
    pub fn empty() -> Self {
        Self::default()
    }

    /// 決まった中身の表を作る（CLI へは聞かない）。
    pub fn fixed(models: Vec<CatalogEntry>) -> Self {
        Self {
            current: Arc::new(RwLock::new(CatalogSnapshot {
                cli_version: String::new(),
                models,
            })),
            ..Self::default()
        }
    }

    /// CLI の版を読み、版が同じ控えがあれば載せる。**別名はまだ聞かない**
    /// （聞くのは [`Self::watch`]）。
    pub fn open(program: &str, state_dir: Option<PathBuf>) -> Self {
        let version = cli_version(program).unwrap_or_default();
        let cached = state_dir
            .as_deref()
            .map(|dir| jsonfile::load_or_default::<CatalogSnapshot>(&dir.join(FILE_NAME)))
            .filter(|cached| cache_is_usable(cached, &version));
        let current = cached.unwrap_or(CatalogSnapshot {
            cli_version: version,
            models: Vec::new(),
        });
        Self {
            program: program.to_string(),
            state_dir,
            current: Arc::new(RwLock::new(current)),
        }
    }

    /// いまの表。
    pub fn snapshot(&self) -> CatalogSnapshot {
        self.current.read().expect("ロックが壊れていない").clone()
    }

    /// 裏で聞き続ける。表が変わるたびに `on_change` を呼ぶ。
    pub fn watch<F>(&self, on_change: F) -> tokio::task::JoinHandle<()>
    where
        F: Fn(CatalogSnapshot) + Send + 'static,
    {
        let catalog = self.clone();
        tokio::spawn(async move {
            let mut asked: Option<(Option<Binary>, Instant)> = None;
            let mut ticks = tokio::time::interval(CHECK_INTERVAL);
            ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                let binary = identify(&catalog.program);
                let last = asked.as_ref().map(|(seen, at)| (seen, at.elapsed()));
                if !is_due(last, &binary) {
                    continue;
                }
                let replaced = last.is_some_and(|(seen, _)| *seen != binary);
                if catalog.refresh(replaced).await {
                    on_change(catalog.snapshot());
                }
                asked = Some((binary, Instant::now()));
            }
        })
    }

    /// 全部の別名を聞き直す。表が変わったら `true`。
    ///
    /// `replaced` は CLI の実体が入れ替わったか。入れ替わった（または版が変わった）ときは、
    /// 聞けなかった別名の前の答えを引き継がない——古い版を今の版として出さないため。
    async fn refresh(&self, replaced: bool) -> bool {
        let program = self.program.clone();
        let version = tokio::task::spawn_blocking(move || cli_version(&program))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        let before = self.snapshot();
        let same_cli = !replaced && version == before.cli_version;

        let mut models = Vec::new();
        for alias in ALIASES {
            match ask(&self.program, alias, self.state_dir.as_deref()).await {
                Some(id) => models.push(CatalogEntry {
                    display_name: display_name(&id),
                    family: alias.to_string(),
                    id,
                }),
                None if same_cli => {
                    models.extend(before.models.iter().find(|m| m.family == alias).cloned());
                }
                None => tracing::debug!("別名 {alias} の版を CLI へ聞けませんでした"),
            }
        }

        let next = CatalogSnapshot {
            cli_version: version,
            models,
        };
        if next == before {
            return false;
        }
        tracing::info!(
            "別名の版を CLI へ聞きました（CLI {}）: {}",
            next.cli_version,
            next.models
                .iter()
                .map(|entry| format!("{}={}", entry.family, entry.id))
                .collect::<Vec<_>>()
                .join(", ")
        );
        *self.current.write().expect("ロックが壊れていない") = next.clone();
        if let Some(dir) = self.state_dir.as_deref() {
            jsonfile::save(&dir.join(FILE_NAME), &next);
        }
        true
    }
}

/// 控えてある対応表を起動直後に使ってよいか。**CLI の版が同じときだけ。**
fn cache_is_usable(cached: &CatalogSnapshot, version: &str) -> bool {
    !cached.models.is_empty() && !version.is_empty() && cached.cli_version == version
}

/// CLI の実体。パスと更新時刻。
type Binary = (PathBuf, Option<SystemTime>);

/// いま起こすと動く実行ファイルを引く。**子プロセスは起こさない。**
fn identify(program: &str) -> Option<Binary> {
    let found = lifecycle::locate_program(program, std::env::var_os("PATH").as_deref())?;
    let real = std::fs::canonicalize(found).ok()?;
    let modified = std::fs::metadata(&real)
        .ok()
        .and_then(|meta| meta.modified().ok());
    Some((real, modified))
}

/// 聞き直すときか。`last` は前に聞いたときの実体と、それからの経過。
fn is_due<T: PartialEq>(last: Option<(&T, Duration)>, now: &T) -> bool {
    last.is_none_or(|(seen, since)| seen != now || since >= ASK_AGAIN_INTERVAL)
}

/// 別名を指定して CLI を起こし、`init` の行の `model` を読む。
///
/// 読めたら子は止める（残さない）。CLI が無い・答えないときは `None`。
async fn ask(program: &str, alias: &str, cwd: Option<&Path>) -> Option<String> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(["-p", "/cost", "--model", alias])
        .args(["--output-format", "stream-json", "--verbose"])
        .args(["--no-session-persistence", "--strict-mcp-config"])
        .args(["--disable-slash-commands", "--tools", "", "--no-chrome"])
        .args(["--settings", r#"{"disableAllHooks":true}"#])
        // 本物のセッションと同じ環境で解決させる
        .env_clear()
        .envs(lifecycle::sanitized_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        if let Err(err) = std::fs::create_dir_all(dir) {
            tracing::debug!(path = %dir.display(), "作業フォルダを作れません: {err}");
            return None;
        }
        command.current_dir(dir);
    }

    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let answer = tokio::time::timeout(ASK_TIMEOUT, async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(id) = model_of_init(&line) {
                return Some(id);
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    if let Err(err) = child.kill().await {
        tracing::debug!("版を聞いた CLI を止められません: {err}");
    }
    answer
}

/// 出力の1行が `init` なら、その `model`。
fn model_of_init(line: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    if value["type"] != "system" || value["subtype"] != "init" {
        return None;
    }
    value["model"]
        .as_str()
        .filter(|model| !model.is_empty())
        .map(str::to_string)
}

/// id から通称を作る。**形に合わなければ id のまま。**
fn display_name(id: &str) -> String {
    name_from_id(id).unwrap_or_else(|| id.to_string())
}

/// `claude-<系統>-<主>[-<副>]`（末尾の日付と `[1m]` は版に含めない）を `Opus 5.6` の形にする。
fn name_from_id(id: &str) -> Option<String> {
    let id = id.strip_suffix("[1m]").unwrap_or(id);
    let mut parts = id.strip_prefix("claude-")?.split('-');
    let family = parts.next()?;
    let mut version: Vec<&str> = parts.collect();

    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    if version
        .last()
        .is_some_and(|part| part.len() == 8 && digits(part))
    {
        version.pop();
    }
    if !(1..=2).contains(&version.len())
        || !version.iter().all(|part| part.len() <= 2 && digits(part))
        || !family.bytes().all(|b| b.is_ascii_lowercase())
    {
        return None;
    }

    let mut letters = family.chars();
    let head = letters.next()?.to_ascii_uppercase();
    Some(format!("{head}{} {}", letters.as_str(), version.join(".")))
}

/// `<program> --version` を1回だけ叩いて版を読む。
///
/// `--help` から権限モードを読んでいるのと同じ作法で、**モデルへ問い合わせないので
/// クォータを使わない**。
pub fn cli_version(program: &str) -> Option<String> {
    let output = std::process::Command::new(program)
        .arg("--version")
        // **標準入力を塞ぐ。** `--version` を知らない CLI は対話ループへ落ちるので、
        // 開けたままだと出力を待ち続けて起動が止まる
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    // `2.1.220 (Claude Code)` の形。数字の並びだけを取る
    let version: String = text
        .chars()
        .skip_while(|ch| !ch.is_ascii_digit())
        .take_while(|ch| ch.is_ascii_digit() || *ch == '.')
        .collect();
    (!version.is_empty()).then_some(version)
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    // ---- 名前の作り -------------------------------------------------------------

    #[test]
    fn idが決まった形なら版つきの名前になる() {
        assert_eq!(display_name("claude-opus-5-6"), "Opus 5.6");
        assert_eq!(display_name("claude-haiku-5-5"), "Haiku 5.5");
        assert_eq!(display_name("claude-fable-5"), "Fable 5");
    }

    #[test]
    fn 末尾の日付と100万の印は版に含めない() {
        assert_eq!(display_name("claude-haiku-4-5-20251001"), "Haiku 4.5");
        assert_eq!(display_name("claude-sonnet-4-20250514"), "Sonnet 4");
        assert_eq!(display_name("claude-opus-4-6[1m]"), "Opus 4.6");
    }

    #[test]
    fn 形に合わないidはそのまま出す() {
        for id in [
            "claude-3-5-haiku-20241022",
            "claude-opus",
            "claude-opus-5-6-preview",
            "us.anthropic.claude-opus-4-6-v1",
            "gpt-6.3-astra",
        ] {
            assert_eq!(display_name(id), id);
        }
    }

    #[test]
    fn initの行だけからmodelを読む() {
        assert_eq!(
            model_of_init(r#"{"type":"system","subtype":"init","model":"claude-opus-5-6"}"#),
            Some("claude-opus-5-6".to_string())
        );
        assert_eq!(model_of_init(r#"{"type":"assistant","model":"x"}"#), None);
        assert_eq!(model_of_init("Warning: something"), None);
    }

    // ---- 聞き直す判断 -----------------------------------------------------------

    #[test]
    fn 起動直後と実体が変わったときと時間が経ったときに聞き直す() {
        let soon = Duration::from_secs(60);
        assert!(is_due(None, &1), "起動直後");
        assert!(!is_due(Some((&1, soon)), &1), "変わっていない");
        assert!(is_due(Some((&1, soon)), &2), "実体が変わった");
        assert!(is_due(Some((&1, ASK_AGAIN_INTERVAL)), &1), "時間が経った");
    }

    #[test]
    fn 控えはCLIの版が同じときだけ使う() {
        let cached = CatalogSnapshot {
            cli_version: "2.1.354".to_string(),
            models: vec![CatalogEntry {
                id: "claude-opus-5-6".to_string(),
                family: "opus".to_string(),
                display_name: "Opus 5.6".to_string(),
            }],
        };
        assert!(cache_is_usable(&cached, "2.1.354"));
        assert!(!cache_is_usable(&cached, "2.1.355"));
        assert!(!cache_is_usable(&cached, ""));
        assert!(!cache_is_usable(&CatalogSnapshot::default(), ""));
    }

    // ---- 偽の CLI へ聞く --------------------------------------------------------

    /// 別名ごとの答えを持つ偽の CLI を置く。答えの無い別名には何も名乗らない。
    fn fake_cli(dir: &Path, version: &str, answers: &[(&str, &str)]) -> String {
        std::fs::create_dir_all(dir).expect("一時ディレクトリを作れること");
        let cases: String = answers
            .iter()
            .map(|(alias, id)| {
                format!(
                    "  {alias}) echo '{{\"type\":\"system\",\"subtype\":\"init\",\"model\":\"{id}\"}}'; exec sleep 30;;\n"
                )
            })
            .collect();
        let script = format!(
            "#!/bin/sh\n\
             if [ \"$1\" = --version ]; then echo '{version} (Claude Code)'; exit 0; fi\n\
             case \"$4\" in\n{cases}esac\n"
        );
        let path = dir.join("claude");
        // 実行ファイルは子の sh に書かせる。テストの並走で、書き込み中の fd を別の fork が
        // 受け継ぐと起動が `Text file busy` になる
        let status = std::process::Command::new("sh")
            .args(["-c", r#"printf %s "$1" > "$2" && chmod 755 "$2""#, "sh"])
            .arg(&script)
            .arg(&path)
            .status()
            .expect("sh を起こせること");
        assert!(status.success());
        path.to_string_lossy().into_owned()
    }

    fn work_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "agentdashboard-catalog-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn names(snapshot: &CatalogSnapshot) -> Vec<(&str, &str)> {
        snapshot
            .models
            .iter()
            .map(|entry| (entry.family.as_str(), entry.display_name.as_str()))
            .collect()
    }

    #[tokio::test]
    async fn 裏で聞いて変わったら知らせる() {
        let dir = work_dir("watch");
        let program = fake_cli(
            &dir,
            "2.1.354",
            &[
                ("opus", "claude-opus-5-6"),
                ("haiku", "claude-haiku-4-5-20251001"),
            ],
        );
        let catalog = ModelCatalog::open(&program, Some(dir.join("state")));
        assert_eq!(catalog.snapshot().cli_version, "2.1.354");
        assert!(catalog.snapshot().models.is_empty(), "開くだけでは聞かない");

        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let task = catalog.watch(move |snapshot| {
            sender.send(snapshot).expect("受け手が居ること");
        });
        let told = tokio::time::timeout(Duration::from_secs(20), receiver.recv())
            .await
            .expect("知らせが来ること")
            .expect("知らせがあること");
        task.abort();

        assert_eq!(names(&told), [("opus", "Opus 5.6"), ("haiku", "Haiku 4.5")]);
        assert_eq!(told, catalog.snapshot());
        // 控えは、同じ版の次の起動で聞く前から使える
        let again = ModelCatalog::open(&program, Some(dir.join("state")));
        assert_eq!(again.snapshot(), told);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn 聞けなかった別名はCLIが同じときだけ前の答えを残す() {
        let dir = work_dir("replace");
        let both = [("opus", "claude-opus-5-5"), ("sonnet", "claude-sonnet-5-5")];
        let program = fake_cli(&dir, "2.1.353", &both);
        let catalog = ModelCatalog::open(&program, Some(dir.join("state")));
        assert!(catalog.refresh(false).await);

        fake_cli(&dir, "2.1.353", &[("opus", "claude-opus-5-5")]);
        assert!(!catalog.refresh(false).await, "同じ CLI なら前の答えのまま");
        assert_eq!(catalog.snapshot().models.len(), 2);

        fake_cli(&dir, "2.1.354", &[("opus", "claude-opus-5-6")]);
        assert!(catalog.refresh(false).await);
        assert_eq!(catalog.snapshot().cli_version, "2.1.354");
        assert_eq!(names(&catalog.snapshot()), [("opus", "Opus 5.6")]);

        // 版が同じでも実体が入れ替わったなら残さない
        fake_cli(&dir, "2.1.354", &[]);
        assert!(catalog.refresh(true).await);
        assert!(catalog.snapshot().models.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn CLIが無ければ空のまま() {
        let catalog = ModelCatalog::open("この名前の実行ファイルは無い", None);
        assert!(!catalog.refresh(false).await);
        assert_eq!(catalog.snapshot(), CatalogSnapshot::default());
    }
}
