//! エクスプローラ・VSCode で開く起こし口と、VSCode の待ちを抱える帳面。
//!
//! 設計：`サイドバーにエクスプローラで開くボタンが欲しい` 設計 §3。
//! 起こし口は差し替えられる形にしてあり、本物（[`RealLauncher`]）・記録だけ（[`RecordLauncher`]）・
//! 塞ぐ（[`BlockedLauncher`]）の3つを環境変数 [`OPEN_IN_ENV`] で選ぶ。**分からない値は塞ぐ側へ倒す**
//! ——本物へ倒すと、綴りを1字間違えたテストが開発者の画面に窓を出す。

use std::{
    collections::{BTreeMap, HashMap},
    ffi::OsString,
    future::Future,
    io::Write as _,
    path::{Component, Path, PathBuf},
    pin::Pin,
    process::Stdio,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};

use serde::{Deserialize, Serialize};

use crate::resources::{WslSense, is_wsl};

/// 起こし口の選び方を決める環境変数。綴りは `testkit::OPEN_IN_ENV` と一致させる（テストが見張る）。
pub const OPEN_IN_ENV: &str = "AGENTDASHBOARD_OPEN_IN";

/// VSCode の待ちを同時に抱える上限。
///
/// 当初は 32 だったが、実機で WSL の中のフォルダ1本の待ちが約 110 MB だったので 8 にした
/// （設計 §3-6・§10 の M7）。
pub const OPENED_CAP: usize = 8;

/// 絶対パスで指す。`PATH` に Windows の道が載らない構成でも通るようにするため（`compact.rs` の
/// `SCHTASKS` と同じ理由）。
const EXPLORER: &str = "/mnt/c/Windows/explorer.exe";
const WSLPATH: &str = "/usr/bin/wslpath";
/// Windows の実行ファイルを起こすときの作業フォルダ。UNC の作業フォルダから起こすと警告が出る。
const WINDOWS_DIR: &str = "/mnt/c/Windows";
const WINDOWS_USERS: &str = "/mnt/c/Users";
const DEFAULT_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
const CONVERT_TIMEOUT: Duration = Duration::from_secs(5);
const TOOLS_TTL: Duration = Duration::from_secs(30);
const RECORD_POLL: Duration = Duration::from_millis(200);
/// 待ちつきの VSCode の子の標準エラーは、末尾のこれだけを持つ（長く生きる子なので溜め続けない）。
const STDERR_TAIL: usize = 2048;
/// 子が終わったあと、標準エラーの読み手を待つ時間。**EOF までは待たない**——Windows 側の孫
/// （`Code.exe` の待ち）が標準エラーを握ったまま残ることがある（設計 §10 の M3）。
const STDERR_GRACE: Duration = Duration::from_millis(500);
/// パスをエクスプローラへ渡す道に PowerShell を使うときの変数の名前（値をコマンドの文字列に埋めない）。
const OPEN_IN_TARGET_ENV: &str = "OPEN_IN_TARGET";

const BLOCKED_REASON: &str =
    "この起動では外の道具を起こさない設定です（AGENTDASHBOARD_OPEN_IN=off）";
const NOT_WSL_REASON: &str = "この機械ではまだ使えません（WSL で動くダッシュボードだけが対象です）";
const NO_EXPLORER_REASON: &str = "explorer.exe が見つかりません";
const NO_POWERSHELL_REASON: &str =
    "名前にカンマ（,）を含む場所をエクスプローラで開くのに要る powershell.exe が見つかりません";
const NO_VSCODE_REASON: &str = "VSCode が見つかりません（PATH と既定の入れ場所を探しました）";
const NO_DISTRO_REASON: &str = "WSL のディストロ名が分かりません";
const OUTSIDE_RUNTIME: &str = "tokio の実行環境の外から呼ばれました";

/// 子へ渡してよい環境変数（名前の完全一致）。
///
/// **許す一覧にしてあるのは、`wslCode.sh` が呼ばれた環境を丸ごと VSCode の WSL 側へ持ち込む
/// ため**（設計 §3-4）。ダッシュボードや claude 向けの変数を窓の中まで運ばない。
const PASSED_ENV: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "LANG",
    "TZ",
    "XDG_RUNTIME_DIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "PULSE_SERVER",
    "WSL_INTEROP",
    "WSLENV",
];

/// 前置で許すもの。
const PASSED_ENV_PREFIX: &[&str] = &["LC_"];

// ---------------------------------------------------------------------------
// 型

/// どの道具で開くか。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum App {
    Explorer,
    Vscode,
}

impl App {
    /// ログの欄と記録の行に使う綴り。
    pub fn label(self) -> &'static str {
        match self {
            Self::Explorer => "explorer",
            Self::Vscode => "vscode",
        }
    }
}

/// 開く相手がフォルダかファイルか。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Dir,
    File,
}

impl TargetKind {
    /// ログの欄と記録の行に使う綴り。
    pub fn label(self) -> &'static str {
        match self {
            Self::Dir => "dir",
            Self::File => "file",
        }
    }
}

/// パスの種類。起こし方がこれで分かれる（設計 §3-4）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathClass {
    /// `/mnt/<ドライブ>` の下。Windows の VSCode でそのまま開く
    WindowsDrive {
        letter: char,
    },
    /// WSL の中。Remote-WSL の窓で開く
    Wsl,
    Native,
}

impl PathClass {
    /// ログの欄 `path_class` に使う綴り。
    pub fn label(self) -> &'static str {
        match self {
            Self::WindowsDrive { .. } => "windows_drive",
            Self::Wsl => "wsl",
            Self::Native => "native",
        }
    }
}

/// 開く相手。**在るか・種類は組む側（口）が確かめてから渡す**——存在しないパスをエクスプローラへ
/// 渡すと、黙って別の場所を開く。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub path: PathBuf,
    pub kind: TargetKind,
    pub class: PathClass,
}

/// 道具が使えるか。使えないときは人が読む理由を添える。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolState {
    pub available: bool,
    pub reason: Option<String>,
}

impl ToolState {
    pub fn ok() -> Self {
        Self {
            available: true,
            reason: None,
        }
    }

    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            available: false,
            reason: Some(reason.into()),
        }
    }
}

/// 2つの道具の様子。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tools {
    pub explorer: ToolState,
    pub vscode: ToolState,
}

impl Tools {
    fn both(state: ToolState) -> Self {
        Self {
            explorer: state.clone(),
            vscode: state,
        }
    }
}

/// VSCode で開いているもの1つ。`path` は押されたときに送られてきたパスのまま。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedEntry {
    /// 最後に押されたときに送られてきたパスのまま
    pub path: PathBuf,
    /// 正規化した実体のパス（帳面の鍵）。画面が別の書き方のパスとも突き合わせるため
    pub real: PathBuf,
    pub kind: TargetKind,
    pub since: SystemTime,
}

/// 起こせなかった理由。口がこれを HTTP の番号へ写す（503・409・500・500）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OpenError {
    /// 道具が無い・塞いである
    #[error("{0}")]
    Unavailable(String),
    /// 抱える数の上限
    #[error("VSCode で開いているものが上限（{cap} 件）に達しています")]
    Full { cap: usize },
    /// 起こせなかった
    #[error("起こせませんでした：{0}")]
    Spawn(String),
    /// `wslpath` が失敗した
    #[error("パスを Windows の形に直せませんでした：{0}")]
    Convert(String),
}

/// VSCode で開いた結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VscodeOutcome {
    /// 新しく開いて、閉じるまで抱えた
    Opened,
    /// 既に抱えていたので、窓を前へ出しただけ（待ちは増やさない）
    Fronted,
    /// 同じものを起こしている最中だったので、何もしなかった（窓は1回目の起こしで開く）
    Starting,
}

/// 待ちが失敗で終わった理由。帳面が `open_in_failed` に写す。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitFailure {
    /// どの段で失敗したか（`wait`＝終わりを待てなかった・`exit`＝子が失敗で終わった）
    pub stage: &'static str,
    pub reason: String,
}

/// 「閉じるまで終わらない待ち」。窓が閉じられたら `Ok(())`、失敗で終わったら `Err`。
pub type Waiter = Pin<Box<dyn Future<Output = Result<(), WaitFailure>> + Send + 'static>>;

// ---------------------------------------------------------------------------
// 純関数

/// パスの種類を決める。`/mnt/<英字1字>` とその下なら Windows のドライブ（大小は無視）。
pub fn classify(path: &Path) -> PathClass {
    let mut parts = path.components();
    if parts.next() != Some(Component::RootDir) {
        return PathClass::Wsl;
    }
    let (Some(Component::Normal(mnt)), Some(Component::Normal(drive))) =
        (parts.next(), parts.next())
    else {
        return PathClass::Wsl;
    };
    if mnt != "mnt" {
        return PathClass::Wsl;
    }
    match drive.to_str().map(str::as_bytes) {
        Some([letter]) if letter.is_ascii_alphabetic() => PathClass::WindowsDrive {
            letter: char::from(letter.to_ascii_lowercase()),
        },
        _ => PathClass::Wsl,
    }
}

pub fn classify_on(path: &Path, wsl: bool) -> PathClass {
    if wsl {
        classify(path)
    } else {
        PathClass::Native
    }
}

pub fn classify_here(path: &Path) -> PathClass {
    static ON_WSL: OnceLock<bool> = OnceLock::new();
    classify_on(path, *ON_WSL.get_or_init(|| is_wsl(&WslSense::read())))
}

/// エクスプローラへ渡す引数。
///
/// **ファイルは `/select,` とパスを別々の2つの引数で渡す。** 1つにまとめると、空白入りのパスで
/// 全体が `"…"` に包まれ、エクスプローラが `/select,` を読めずに「ドキュメント」を開く（実機で
/// 確かめた。設計 §10 の M5）。`/select,` が抜けると、エクスプローラはファイルを**開いて**しまう。
pub fn explorer_args(kind: TargetKind, win: &str) -> Vec<String> {
    match kind {
        TargetKind::Dir => vec![win.to_string()],
        TargetKind::File => vec!["/select,".to_string(), win.to_string()],
    }
}

/// エクスプローラの起こし方（何を・どの引数で・どの環境で起こすか）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplorerCommand {
    pub program: &'static str,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// エクスプローラへ直に渡すと割れるパスか。
///
/// **カンマを含むパスは割れる。** WSL の橋渡しは空白を含まない引数を引用符で包まないので、
/// エクスプローラがカンマを引数の区切りとして読み、「ドキュメント」や「デスクトップ」を開く。
/// パスを `"…"` で包んで渡しても、橋渡しが `"` を `\"` に直すので同じく割れる（どちらも
/// レビュー直し1周目で実測。設計 §3-3）。空白も含むパスは橋渡しが包むので直に渡せるが、
/// 分けずにカンマを含むものは全部 PowerShell を通す。
pub fn needs_powershell(win: &str) -> bool {
    win.contains(',')
}

/// エクスプローラをどう起こすかを決める（純関数）。`env` は [`child_env`] で組んだ子の環境。
///
/// - カンマを含まない：`explorer.exe` を直に起こす（[`explorer_args`]。設計 §10 の M5 で確かめた形）
/// - カンマを含む：`powershell.exe` の `Start-Process` で起こす。**パスはコマンドの文字列に
///   埋めず**、環境変数 `OPEN_IN_TARGET` で渡す（`WSLENV` の `/w` で Windows 側へ値をそのまま
///   運ぶ）。引用符は PowerShell の中で `[char]34` で足す。パスの中の `'`・`$`・空白・日本語でも
///   崩れないことを実測した
pub fn explorer_command(
    kind: TargetKind,
    win: &str,
    env: Vec<(String, String)>,
) -> ExplorerCommand {
    if !needs_powershell(win) {
        return ExplorerCommand {
            program: EXPLORER,
            args: explorer_args(kind, win),
            env,
        };
    }
    let argument = match kind {
        TargetKind::Dir => "([char]34 + $env:OPEN_IN_TARGET + [char]34)",
        TargetKind::File => "('/select,' + [char]34 + $env:OPEN_IN_TARGET + [char]34)",
    };
    let command = format!(
        "Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList {argument}"
    );
    let mut env: BTreeMap<String, String> = env.into_iter().collect();
    let wslenv = match env.get("WSLENV").filter(|value| !value.is_empty()) {
        Some(value) => format!("{OPEN_IN_TARGET_ENV}/w:{value}"),
        None => format!("{OPEN_IN_TARGET_ENV}/w"),
    };
    env.insert("WSLENV".to_string(), wslenv);
    env.insert(OPEN_IN_TARGET_ENV.to_string(), win.to_string());
    ExplorerCommand {
        program: crate::resources::POWERSHELL,
        args: vec![
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            command,
        ],
        env: env.into_iter().collect(),
    }
}

fn is_passed_env(name: &str) -> bool {
    PASSED_ENV.contains(&name)
        || PASSED_ENV_PREFIX
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

/// 子へ渡す環境を組む（呼ぶ側は `env_clear()` してからこれを積む）。
///
/// - 許す一覧の外は全部落とす
/// - `WSL_DISTRO_NAME` は**親に無くても足す**。無いと `code` script が WSL2 を見分けられない
///   （実機で確かめた。設計 §3-4）。`distro` が空なら足さない
/// - Windows のドライブのときだけ、`ELECTRON_RUN_AS_NODE=1` と、`WSLENV` の先頭に
///   `ELECTRON_RUN_AS_NODE/w` を足す。これが無いと `Code.exe` は CLI ではなく本体として起き、
///   それでも窓は開くので見落とす
/// - `PATH` が無ければ既定の道を足す（`code` script が `realpath` などを使うため）
pub fn child_env<I>(parent: I, distro: &str, class: PathClass) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut env: BTreeMap<String, String> = parent
        .into_iter()
        .filter(|(name, _)| is_passed_env(name))
        .collect();
    if env.get("PATH").is_none_or(String::is_empty) {
        env.insert("PATH".to_string(), DEFAULT_PATH.to_string());
    }
    if !distro.is_empty() {
        env.insert("WSL_DISTRO_NAME".to_string(), distro.to_string());
    }
    if let PathClass::WindowsDrive { .. } = class {
        env.insert("ELECTRON_RUN_AS_NODE".to_string(), "1".to_string());
        let wslenv = match env.get("WSLENV").filter(|value| !value.is_empty()) {
            Some(value) => format!("ELECTRON_RUN_AS_NODE/w:{value}"),
            None => "ELECTRON_RUN_AS_NODE/w".to_string(),
        };
        env.insert("WSLENV".to_string(), wslenv);
    }
    env.into_iter().collect()
}

/// script の中の `NAME="…"` の行の中身。行が無い・中身が空なら `None`。
pub fn script_value(script: &str, name: &str) -> Option<String> {
    let head = format!("{name}=\"");
    script.lines().find_map(|line| {
        let value = line.trim().strip_prefix(&head)?.strip_suffix('"')?;
        (!value.is_empty()).then(|| value.to_string())
    })
}

/// `code` script が指す版のフォルダ（`VERSIONFOLDER`）。VSCode を上げるたびに変わるので固定しない。
pub fn version_folder(script: &str) -> Option<String> {
    script_value(script, "VERSIONFOLDER")
}

/// Windows の VSCode に付いてくる WSL 用の `code` script か（設計 §3-5）。`PATH` の同名の別物と、
/// WSL の中に入れた Linux 版を弾くため。Linux 版を拾うと WSLg の窓が開き、Windows のドライブの PJT では `cli.js` が見つからない。
///
/// **`VERSIONFOLDER` は求めない。** 版のフォルダの形より前の VSCode の script には無く、求めると
/// WSL の PJT まで「VSCode が見つかりません」になる。無いときは Windows のドライブの PJT だけが
/// Remote-WSL の窓へ倒れる（`drive_tools` が見る）。
pub fn looks_like_vscode_script(script: &str) -> bool {
    script.contains("VSCODE_PATH=")
        && script
            .lines()
            .any(|line| line.trim().starts_with("ELECTRON=") && line.trim().ends_with(".exe\""))
}

/// `wslpath -w /` の答え（`\\wsl.localhost\<名前>\`・`\\wsl$\<名前>\`）からディストロ名を読む。
pub fn distro_from_unc(s: &str) -> Option<String> {
    let s = s.trim();
    let lower = s.to_ascii_lowercase();
    let rest = [r"\\wsl.localhost\", r"\\wsl$\"]
        .iter()
        .find_map(|prefix| lower.starts_with(prefix).then(|| &s[prefix.len()..]))?;
    let name = rest.split('\\').next().unwrap_or_default();
    (!name.is_empty()).then(|| name.to_string())
}

/// `code` を探す候補。上から順に見る（実在の確かめは見つける側がする）。
pub fn code_candidates(path_var: Option<&str>, windows_users: &[String]) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = path_var
        .unwrap_or_default()
        .split(':')
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(dir).join("code"))
        .collect();
    candidates.extend(windows_users.iter().map(|user| {
        Path::new(WINDOWS_USERS)
            .join(user)
            .join("AppData/Local/Programs/Microsoft VS Code/bin/code")
    }));
    candidates.push(PathBuf::from(
        "/mnt/c/Program Files/Microsoft VS Code/bin/code",
    ));
    candidates
}

/// WSL のパスで VSCode を開く引数（`code` script へ渡す）。
pub fn vscode_args_wsl(path: &Path, wait: bool) -> Vec<OsString> {
    let mut args = Vec::new();
    if wait {
        args.push(OsString::from("--wait"));
    }
    args.push(path.as_os_str().to_os_string());
    args
}

/// Windows のドライブのパスで VSCode を開く引数（`Code.exe` へ渡す。先頭が `cli.js`）。
pub fn vscode_args_drive(cli_win: &str, target_win: &str, wait: bool) -> Vec<String> {
    let mut args = vec![cli_win.to_string()];
    if wait {
        args.push("--wait".to_string());
    }
    args.push(target_win.to_string());
    args
}

/// 実機の材料から、道具が使えるかを決める（読む側と決める側を分ける。`is_wsl` と同じ考え）。
pub fn tools_from(
    sense: &WslSense,
    explorer_present: bool,
    wslpath_present: bool,
    code: Option<&Path>,
) -> Tools {
    if !cfg!(unix) || !is_wsl(sense) {
        return Tools::both(ToolState::unavailable(NOT_WSL_REASON));
    }
    Tools {
        explorer: if explorer_present && wslpath_present {
            ToolState::ok()
        } else {
            ToolState::unavailable(NO_EXPLORER_REASON)
        },
        vscode: if code.is_some() && wslpath_present {
            ToolState::ok()
        } else {
            ToolState::unavailable(NO_VSCODE_REASON)
        },
    }
}

// ---------------------------------------------------------------------------
// 起こし口

/// 外の道具を起こす口。**トレイトにしてあるのはテストのため**——本物を撃つと開発者の画面に
/// 窓が出るので、テストからは呼べない。
///
/// **tokio の実行環境の中から呼ぶこと**（子の引き取り・待ちを `tokio::spawn`／`tokio::process`
/// で行うため）。口は `spawn_blocking` の中から呼ぶ（その中も実行環境の内側）。
pub trait OpenLauncher: Send + Sync + std::fmt::Debug {
    /// 道具が使えるか。GET のたびに呼ぶので軽いこと（本物は 30 秒覚える）。
    fn tools(&self) -> Tools;
    /// エクスプローラで開く。起こせたら `Ok`。終わりは待たない（引き取りは裏で）。
    fn explorer(&self, target: &Target) -> Result<(), OpenError>;
    /// VSCode で開く。`wait` なら「閉じるまで終わらない待ち」を返す。
    fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError>;
}

/// 塞いだ起こし口。道具は2つとも使えないと答え、押されたら断る。
#[derive(Debug, Clone, Copy, Default)]
pub struct BlockedLauncher;

impl OpenLauncher for BlockedLauncher {
    fn tools(&self) -> Tools {
        Tools::both(ToolState::unavailable(BLOCKED_REASON))
    }

    fn explorer(&self, _target: &Target) -> Result<(), OpenError> {
        Err(OpenError::Unavailable(BLOCKED_REASON.to_string()))
    }

    fn vscode(&self, _target: &Target, _wait: bool) -> Result<Option<Waiter>, OpenError> {
        Err(OpenError::Unavailable(BLOCKED_REASON.to_string()))
    }
}

/// 記録だけする起こし口（E2E 用）。起こさずに `<dir>/requests.jsonl` へ1行ずつ書く。
///
/// VSCode の待ちは `<dir>/close-<id>` が現れるまで続く——E2E が印の消えるところまで通すため。
/// `close-<id>` は置いた側（E2E）が片付ける。
#[derive(Debug)]
pub struct RecordLauncher {
    dir: PathBuf,
    next_id: AtomicU64,
}

impl RecordLauncher {
    /// フォルダが無ければ作ってから組む。
    pub fn new(dir: PathBuf) -> std::io::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self {
            dir,
            next_id: AtomicU64::new(1),
        })
    }

    fn record(&self, app: App, target: &Target, wait: bool) -> Result<u64, OpenError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let line = serde_json::json!({
            "id": id,
            "app": app.label(),
            "kind": target.kind.label(),
            "path": target.path.to_string_lossy(),
            "wait": wait,
        });
        let mut bytes = line.to_string().into_bytes();
        bytes.push(b'\n');
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("requests.jsonl"))
            .and_then(|mut file| file.write_all(&bytes))
            .map_err(|err| OpenError::Spawn(format!("記録を書けません：{err}")))?;
        Ok(id)
    }
}

impl OpenLauncher for RecordLauncher {
    fn tools(&self) -> Tools {
        Tools::both(ToolState::ok())
    }

    fn explorer(&self, target: &Target) -> Result<(), OpenError> {
        self.record(App::Explorer, target, false).map(|_| ())
    }

    fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
        let id = self.record(App::Vscode, target, wait)?;
        if !wait {
            return Ok(None);
        }
        let close = self.dir.join(format!("close-{id}"));
        Ok(Some(Box::pin(async move {
            while !close.exists() {
                tokio::time::sleep(RECORD_POLL).await;
            }
            Ok(())
        })))
    }
}

/// 本物の起こし口。
#[derive(Debug, Default)]
pub struct RealLauncher {
    tools_cache: Mutex<Option<(Instant, Tools)>>,
    distro: OnceLock<Option<String>>,
}

fn in_runtime() -> Result<(), OpenError> {
    tokio::runtime::Handle::try_current()
        .map(|_| ())
        .map_err(|_| OpenError::Spawn(OUTSIDE_RUNTIME.to_string()))
}

/// 親の環境のうち、名前も値も UTF-8 として読めるもの（`std::env::vars` は読めない値で panic する）。
fn parent_env() -> Vec<(String, String)> {
    std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

/// `wslpath <flag> <path>` の答え。`proc::run` は標準エラーも後ろに連結するので、最初の行を使う。
fn to_windows(path: &Path, flag: &str) -> Result<String, OpenError> {
    let outcome = crate::proc::run(
        std::process::Command::new(WSLPATH).arg(flag).arg(path),
        CONVERT_TIMEOUT,
    );
    let first = outcome
        .output
        .lines()
        .next()
        .unwrap_or_default()
        .trim()
        .to_string();
    if outcome.success && !first.is_empty() {
        Ok(first)
    } else {
        Err(OpenError::Convert(outcome.output.trim().to_string()))
    }
}

fn windows_users() -> Vec<String> {
    match std::fs::read_dir(WINDOWS_USERS) {
        Ok(entries) => entries
            .filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn is_executable_file(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn is_vscode_script(path: &Path) -> bool {
    let executable = std::fs::metadata(path)
        .map(|meta| is_executable_file(&meta))
        .unwrap_or(false);
    executable
        && std::fs::read_to_string(path)
            .map(|script| looks_like_vscode_script(&script))
            .unwrap_or(false)
}

fn find_code() -> Option<PathBuf> {
    code_candidates(std::env::var("PATH").ok().as_deref(), &windows_users())
        .into_iter()
        .find(|candidate| is_vscode_script(candidate))
}

/// 起こした子を裏で引き取る（ゾンビを残さない）。**終了コードは見ない**——`explorer.exe` は
/// 成功しても 1 を返す（設計 §10 の M5）。
fn reap(mut child: tokio::process::Child, app: App, path: PathBuf) {
    tokio::spawn(async move {
        if let Err(err) = child.wait().await {
            warn_wait_failed(app, &path, &err);
        }
    });
}

fn warn_wait_failed(app: App, path: &Path, err: &std::io::Error) {
    tracing::warn!(
        kind = "open_in_failed",
        app = app.label(),
        stage = "wait",
        reason = %err,
        path = %path.display(),
        "外の道具の終わりを待てませんでした"
    );
}

/// 子の終わり方から、窓が閉じられたのか失敗したのかを決める（純関数）。
///
/// **0 でなければ失敗。** 窓を普通に閉じたとき `code --wait` は 0 で終わる（WSL のフォルダ・
/// WSL のファイル・Windows のドライブのフォルダの3通りとも。レビュー直し1周目で実測）。
/// シグナルで終わった（`code` が `None`）のも失敗として理由に「止められた」と書く。
fn wait_end(code: Option<i32>, stderr_tail: &str) -> Result<(), WaitFailure> {
    let head = match code {
        Some(0) => return Ok(()),
        Some(code) => format!("終了コード {code} で終わりました"),
        None => "シグナルで止められました".to_string(),
    };
    let tail = stderr_tail.split_whitespace().collect::<Vec<_>>().join(" ");
    let reason = if tail.is_empty() {
        head
    } else {
        format!("{head}（標準エラーの末尾：{tail}）")
    };
    Err(WaitFailure {
        stage: "exit",
        reason,
    })
}

/// 標準エラーを読み続け、末尾の [`STDERR_TAIL`] バイトだけを持つ（読み残しで子のパイプが詰まらない）。
async fn keep_tail(mut stream: tokio::process::ChildStderr, tail: Arc<Mutex<Vec<u8>>>) {
    use tokio::io::AsyncReadExt as _;
    let mut buf = [0u8; 1024];
    loop {
        let read = match stream.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        let mut kept = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.extend_from_slice(&buf[..read]);
        if kept.len() > STDERR_TAIL {
            let cut = kept.len() - STDERR_TAIL;
            kept.drain(..cut);
        }
    }
}

/// 子の終わりを待ち、終わり方を返す待ち。標準エラーが繋がっていれば末尾を理由に添える。
fn waiter_of(mut child: tokio::process::Child) -> Waiter {
    let stderr = child.stderr.take();
    Box::pin(async move {
        let tail = Arc::new(Mutex::new(Vec::new()));
        let reader = stderr.map(|stream| tokio::spawn(keep_tail(stream, Arc::clone(&tail))));
        let status = child.wait().await.map_err(|err| WaitFailure {
            stage: "wait",
            reason: err.to_string(),
        })?;
        if let Some(mut reader) = reader {
            // **EOF までは待たない**（Windows 側の孫が標準エラーを握ったまま残ることがある）
            if tokio::time::timeout(STDERR_GRACE, &mut reader)
                .await
                .is_err()
            {
                reader.abort();
            }
        }
        let text = {
            let kept = tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            String::from_utf8_lossy(&kept).into_owned()
        };
        wait_end(status.code(), &text)
    })
}

/// 素の Windows の VSCode を起こす材料（`Code.exe` と `cli.js`）。
struct DriveTools {
    exe: PathBuf,
    cli: PathBuf,
}

/// `code` script の実体の2つ上が VSCode のフォルダ（script の `VSCODE_PATH` と同じ求め方）。
fn drive_tools(code: &Path) -> Result<DriveTools, String> {
    let real =
        std::fs::canonicalize(code).map_err(|err| format!("code の実体を辿れません：{err}"))?;
    let vscode_dir = real
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "VSCode のフォルダが分かりません".to_string())?;
    let script =
        std::fs::read_to_string(code).map_err(|err| format!("code を読めません：{err}"))?;
    let folder =
        version_folder(&script).ok_or_else(|| "VERSIONFOLDER の行がありません".to_string())?;
    let name = script_value(&script, "NAME").unwrap_or_else(|| "Code".to_string());
    let cli = vscode_dir.join(&folder).join("resources/app/out/cli.js");
    let exe = vscode_dir.join(format!("{name}.exe"));
    if !cli.is_file() {
        return Err(format!("cli.js がありません：{}", cli.display()));
    }
    if !exe.is_file() {
        return Err(format!("{name}.exe がありません：{}", exe.display()));
    }
    Ok(DriveTools { exe, cli })
}

impl RealLauncher {
    /// ディストロ名。自分の `WSL_DISTRO_NAME`、無ければ `wslpath -w /` の答えから読む（1回だけ）。
    fn distro(&self) -> Option<String> {
        self.distro
            .get_or_init(|| {
                std::env::var("WSL_DISTRO_NAME")
                    .ok()
                    .filter(|name| !name.is_empty())
                    .or_else(|| {
                        to_windows(Path::new("/"), "-w")
                            .ok()
                            .and_then(|unc| distro_from_unc(&unc))
                    })
            })
            .clone()
    }

    fn spawn_wsl_code(
        &self,
        code: &Path,
        target: &Target,
        wait: bool,
    ) -> Result<tokio::process::Child, OpenError> {
        let distro = self
            .distro()
            .ok_or_else(|| OpenError::Unavailable(NO_DISTRO_REASON.to_string()))?;
        let home = std::env::var("HOME")
            .ok()
            .filter(|home| Path::new(home).is_dir())
            .unwrap_or_else(|| "/".to_string());
        tokio::process::Command::new(code)
            .args(vscode_args_wsl(&target.path, wait))
            .env_clear()
            .envs(child_env(parent_env(), &distro, PathClass::Wsl))
            .current_dir(home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr_for(wait))
            .kill_on_drop(false)
            .spawn()
            .map_err(|err| OpenError::Spawn(err.to_string()))
    }

    fn spawn_drive_code(
        &self,
        tools: &DriveTools,
        target: &Target,
        wait: bool,
    ) -> Result<tokio::process::Child, OpenError> {
        let cli_win = to_windows(&tools.cli, "-m")?;
        let target_win = to_windows(&target.path, "-w")?;
        tokio::process::Command::new(&tools.exe)
            .args(vscode_args_drive(&cli_win, &target_win, wait))
            .env_clear()
            .envs(child_env(
                parent_env(),
                self.distro().as_deref().unwrap_or_default(),
                target.class,
            ))
            .current_dir(WINDOWS_DIR)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr_for(wait))
            .kill_on_drop(false)
            .spawn()
            .map_err(|err| OpenError::Spawn(err.to_string()))
    }
}

/// 待ちつきの子だけ標準エラーを拾う（失敗の理由に末尾を添えるため）。待ちなしは引き取るだけ。
fn stderr_for(wait: bool) -> Stdio {
    if wait { Stdio::piped() } else { Stdio::null() }
}

impl OpenLauncher for RealLauncher {
    fn tools(&self) -> Tools {
        let mut cache = self
            .tools_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, tools)) = cache.as_ref() {
            if at.elapsed() < TOOLS_TTL {
                return tools.clone();
            }
        }
        let tools = tools_from(
            &WslSense::read(),
            Path::new(EXPLORER).exists(),
            Path::new(WSLPATH).exists(),
            find_code().as_deref(),
        );
        *cache = Some((Instant::now(), tools.clone()));
        tools
    }

    fn explorer(&self, target: &Target) -> Result<(), OpenError> {
        in_runtime()?;
        if !Path::new(EXPLORER).exists() {
            return Err(OpenError::Unavailable(NO_EXPLORER_REASON.to_string()));
        }
        let win = to_windows(&target.path, "-w")?;
        let command = explorer_command(
            target.kind,
            &win,
            child_env(
                parent_env(),
                self.distro().as_deref().unwrap_or_default(),
                PathClass::Wsl,
            ),
        );
        if !Path::new(command.program).exists() {
            return Err(OpenError::Unavailable(NO_POWERSHELL_REASON.to_string()));
        }
        let child = tokio::process::Command::new(command.program)
            .args(&command.args)
            .env_clear()
            .envs(command.env)
            .current_dir(WINDOWS_DIR)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| OpenError::Spawn(err.to_string()))?;
        reap(child, App::Explorer, target.path.clone());
        Ok(())
    }

    fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
        in_runtime()?;
        let code =
            find_code().ok_or_else(|| OpenError::Unavailable(NO_VSCODE_REASON.to_string()))?;
        let child = match target.class {
            PathClass::Wsl | PathClass::Native => self.spawn_wsl_code(&code, target, wait)?,
            PathClass::WindowsDrive { .. } => match drive_tools(&code) {
                Ok(tools) => self.spawn_drive_code(&tools, target, wait)?,
                Err(reason) => {
                    // **止めずに Remote-WSL の窓で開く。** 利用者は VSCode で開けるので困らない
                    tracing::warn!(
                        kind = "open_in_fallback",
                        reason = %reason,
                        "素の Windows の VSCode を起こす材料が揃わないので、Remote-WSL の窓で開きます"
                    );
                    self.spawn_wsl_code(&code, target, wait)?
                }
            },
        };
        if wait {
            Ok(Some(waiter_of(child)))
        } else {
            reap(child, App::Vscode, target.path.clone());
            Ok(None)
        }
    }
}

const DESKTOP_ENV_TIMEOUT: Duration = Duration::from_secs(5);
const FILE_MANAGER_TIMEOUT: Duration = Duration::from_secs(12);
const FILE_MANAGER_NAME: &str = "org.freedesktop.FileManager1";
const FILE_MANAGER_PATH: &str = "/org/freedesktop/FileManager1";
const DROPPED_ENV_PREFIX: &[&str] = &["AGENTDASHBOARD_", "CLAUDE", "ANTHROPIC_", "VSCODE_"];
const SCOPE_DESCRIPTION: &str = "AgentDashboard：VSCode で開く";
const NO_SESSION_ENV_REASON: &str = "画面（デスクトップ）の環境を読めません";
const NO_DISPLAY_REASON: &str =
    "画面（デスクトップ）のセッションが見つかりません（WAYLAND_DISPLAY も DISPLAY もありません）";
const NO_FILE_MANAGER_REASON: &str =
    "ファイルマネージャが見つかりません（org.freedesktop.FileManager1 に応えるものがありません）";
const NO_LINUX_VSCODE_REASON: &str = "VSCode が見つかりません（PATH を探しました）";
const NO_SYSTEMD_RUN_REASON: &str =
    "systemd-run が見つかりません（VSCode をダッシュボードと切り離して起こすのに要ります）";

pub fn path_candidates(path_var: Option<&str>, name: &str) -> Vec<PathBuf> {
    path_var
        .unwrap_or_default()
        .split(':')
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(dir).join(name))
        .collect()
}

fn is_executable_path(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| is_executable_file(&meta))
        .unwrap_or(false)
}

fn find_in_path(path_var: Option<&str>, name: &str) -> Option<PathBuf> {
    path_candidates(path_var, name)
        .into_iter()
        .find(|candidate| is_executable_path(candidate))
}

pub fn looks_like_linux_vscode_script(script: &str) -> bool {
    let electron: Vec<&str> = script
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("ELECTRON="))
        .collect();
    script.contains("VSCODE_PATH=")
        && !electron.is_empty()
        && electron.iter().all(|line| !line.ends_with(".exe\""))
}

pub fn parse_manager_env(output: &str) -> Option<Vec<(String, String)>> {
    output.lines().find_map(|line| {
        let value: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
        let data = value.get("data")?.as_array()?;
        Some(
            data.iter()
                .filter_map(|item| {
                    let (name, value) = item.as_str()?.split_once('=')?;
                    (!name.is_empty()).then(|| (name.to_string(), value.to_string()))
                })
                .collect(),
        )
    })
}

pub fn desktop_env<I>(manager: I, runtime_dir: Option<&str>) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut env: BTreeMap<String, String> = manager
        .into_iter()
        .filter(|(name, _)| {
            !DROPPED_ENV_PREFIX
                .iter()
                .any(|prefix| name.starts_with(prefix))
        })
        .collect();
    if let Some(dir) = runtime_dir.filter(|dir| !dir.is_empty()) {
        if env.get("XDG_RUNTIME_DIR").is_none_or(String::is_empty) {
            env.insert("XDG_RUNTIME_DIR".to_string(), dir.to_string());
        }
    }
    if env.get("PATH").is_none_or(String::is_empty) {
        env.insert("PATH".to_string(), DEFAULT_PATH.to_string());
    }
    env.into_iter().collect()
}

pub fn has_display(env: &[(String, String)]) -> bool {
    env.iter()
        .any(|(name, value)| (name == "WAYLAND_DISPLAY" || name == "DISPLAY") && !value.is_empty())
}

pub fn file_uri(path: &Path) -> String {
    let mut uri = String::from("file://");
    for &byte in path.as_os_str().as_encoded_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            uri.push(char::from(byte));
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri
}

pub fn file_manager_args(kind: TargetKind, path: &Path) -> Vec<String> {
    let method = match kind {
        TargetKind::Dir => "ShowFolders",
        TargetKind::File => "ShowItems",
    };
    vec![
        "call".to_string(),
        "--session".to_string(),
        "--timeout".to_string(),
        "10".to_string(),
        "--dest".to_string(),
        FILE_MANAGER_NAME.to_string(),
        "--object-path".to_string(),
        FILE_MANAGER_PATH.to_string(),
        "--method".to_string(),
        format!("{FILE_MANAGER_NAME}.{method}"),
        format!("['{}']", file_uri(path)),
        String::new(),
    ]
}

pub fn bus_names_include(output: &str, name: &str) -> bool {
    output.contains(&format!("'{name}'"))
}

pub fn scope_args(program: &Path, args: Vec<OsString>) -> Vec<OsString> {
    let mut all: Vec<OsString> = ["--user", "--scope", "--quiet", "--collect"]
        .into_iter()
        .map(OsString::from)
        .collect();
    all.push(OsString::from(format!("--description={SCOPE_DESCRIPTION}")));
    all.push(OsString::from("--"));
    all.push(program.as_os_str().to_os_string());
    all.extend(args);
    all
}

pub fn desktop_tools(
    env: Result<&[(String, String)], &str>,
    file_manager: bool,
    code: bool,
    systemd_run: bool,
) -> Tools {
    let env = match env {
        Ok(env) => env,
        Err(reason) => {
            return Tools::both(ToolState::unavailable(format!(
                "{NO_SESSION_ENV_REASON}（{reason}）"
            )));
        }
    };
    if !has_display(env) {
        return Tools::both(ToolState::unavailable(NO_DISPLAY_REASON));
    }
    Tools {
        explorer: if file_manager {
            ToolState::ok()
        } else {
            ToolState::unavailable(NO_FILE_MANAGER_REASON)
        },
        vscode: if !code {
            ToolState::unavailable(NO_LINUX_VSCODE_REASON)
        } else if !systemd_run {
            ToolState::unavailable(NO_SYSTEMD_RUN_REASON)
        } else {
            ToolState::ok()
        },
    }
}

fn own_uid() -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        std::fs::metadata("/proc/self").ok().map(|meta| meta.uid())
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn home_of(env: &[(String, String)]) -> PathBuf {
    env.iter()
        .find(|(name, _)| name == "HOME")
        .map(|(_, value)| PathBuf::from(value))
        .filter(|home| home.is_dir())
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or_default().trim().to_string()
}

#[derive(Debug)]
pub struct DesktopLauncher {
    lookup_path: Option<String>,
    own_env: Vec<(String, String)>,
    tools_cache: Mutex<Option<(Instant, Tools)>>,
}

impl DesktopLauncher {
    pub fn new(lookup_path: Option<String>, own_env: Vec<(String, String)>) -> Self {
        Self {
            lookup_path,
            own_env,
            tools_cache: Mutex::new(None),
        }
    }

    pub fn from_process() -> Self {
        Self::new(std::env::var("PATH").ok(), parent_env())
    }

    fn find(&self, name: &str) -> Option<PathBuf> {
        find_in_path(self.lookup_path.as_deref(), name)
    }

    fn find_code(&self) -> Option<PathBuf> {
        path_candidates(self.lookup_path.as_deref(), "code")
            .into_iter()
            .find(|candidate| {
                is_executable_path(candidate)
                    && std::fs::read_to_string(candidate)
                        .map(|script| looks_like_linux_vscode_script(&script))
                        .unwrap_or(false)
            })
    }

    fn own_value(&self, name: &str) -> Option<&str> {
        self.own_env
            .iter()
            .find(|(own, _)| own == name)
            .map(|(_, value)| value.as_str())
            .filter(|value| !value.is_empty())
    }

    fn runtime_dir(&self) -> Option<String> {
        self.own_value("XDG_RUNTIME_DIR")
            .map(str::to_string)
            .or_else(|| own_uid().map(|uid| format!("/run/user/{uid}")))
    }

    fn session_env(&self) -> Result<Vec<(String, String)>, String> {
        let busctl = self
            .find("busctl")
            .ok_or_else(|| "busctl が見つかりません".to_string())?;
        let runtime_dir = self.runtime_dir();
        let mut command = std::process::Command::new(busctl);
        command
            .args([
                "--user",
                "--json=short",
                "get-property",
                "org.freedesktop.systemd1",
                "/org/freedesktop/systemd1",
                "org.freedesktop.systemd1.Manager",
                "Environment",
            ])
            .env_clear()
            .env(
                "PATH",
                self.lookup_path
                    .as_deref()
                    .filter(|path| !path.is_empty())
                    .unwrap_or(DEFAULT_PATH),
            );
        for name in ["HOME", "DBUS_SESSION_BUS_ADDRESS"] {
            if let Some(value) = self.own_value(name) {
                command.env(name, value);
            }
        }
        if let Some(dir) = &runtime_dir {
            command.env("XDG_RUNTIME_DIR", dir);
        }
        let outcome = crate::proc::run(&mut command, DESKTOP_ENV_TIMEOUT);
        if !outcome.success {
            return Err(format!("busctl：{}", first_line(&outcome.output)));
        }
        let manager = parse_manager_env(&outcome.output)
            .ok_or_else(|| "busctl の答えを読めません".to_string())?;
        Ok(desktop_env(manager, runtime_dir.as_deref()))
    }

    fn usable_env(&self) -> Result<Vec<(String, String)>, OpenError> {
        let env = self.session_env().map_err(|reason| {
            OpenError::Unavailable(format!("{NO_SESSION_ENV_REASON}（{reason}）"))
        })?;
        if !has_display(&env) {
            return Err(OpenError::Unavailable(NO_DISPLAY_REASON.to_string()));
        }
        Ok(env)
    }

    fn file_manager_ready(&self, env: &[(String, String)]) -> bool {
        let Some(gdbus) = self.find("gdbus") else {
            return false;
        };
        ["ListActivatableNames", "ListNames"].iter().any(|method| {
            let mut command = std::process::Command::new(&gdbus);
            command
                .args([
                    "call",
                    "--session",
                    "--timeout",
                    "5",
                    "--dest",
                    "org.freedesktop.DBus",
                    "--object-path",
                    "/org/freedesktop/DBus",
                    "--method",
                ])
                .arg(format!("org.freedesktop.DBus.{method}"))
                .env_clear()
                .envs(env.iter().map(|(name, value)| (name, value)))
                .current_dir(home_of(env));
            let outcome = crate::proc::run(&mut command, DESKTOP_ENV_TIMEOUT);
            outcome.success && bus_names_include(&outcome.output, FILE_MANAGER_NAME)
        })
    }
}

impl OpenLauncher for DesktopLauncher {
    fn tools(&self) -> Tools {
        let mut cache = self
            .tools_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, tools)) = cache.as_ref() {
            if at.elapsed() < TOOLS_TTL {
                return tools.clone();
            }
        }
        let env = self.session_env();
        let file_manager = match &env {
            Ok(env) if has_display(env) => self.file_manager_ready(env),
            _ => false,
        };
        let tools = desktop_tools(
            env.as_deref().map_err(String::as_str),
            file_manager,
            self.find_code().is_some(),
            self.find("systemd-run").is_some(),
        );
        *cache = Some((Instant::now(), tools.clone()));
        tools
    }

    fn explorer(&self, target: &Target) -> Result<(), OpenError> {
        let env = self.usable_env()?;
        let gdbus = self
            .find("gdbus")
            .ok_or_else(|| OpenError::Unavailable(NO_FILE_MANAGER_REASON.to_string()))?;
        let mut command = std::process::Command::new(gdbus);
        command
            .args(file_manager_args(target.kind, &target.path))
            .env_clear()
            .envs(env.iter().map(|(name, value)| (name, value)))
            .current_dir(home_of(&env));
        let outcome = crate::proc::run(&mut command, FILE_MANAGER_TIMEOUT);
        if outcome.success {
            Ok(())
        } else {
            Err(OpenError::Spawn(format!(
                "ファイルマネージャが開けませんでした：{}",
                outcome.output.trim()
            )))
        }
    }

    fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
        in_runtime()?;
        let env = self.usable_env()?;
        let code = self
            .find_code()
            .ok_or_else(|| OpenError::Unavailable(NO_LINUX_VSCODE_REASON.to_string()))?;
        let systemd_run = self
            .find("systemd-run")
            .ok_or_else(|| OpenError::Unavailable(NO_SYSTEMD_RUN_REASON.to_string()))?;
        let child = tokio::process::Command::new(systemd_run)
            .args(scope_args(&code, vscode_args_wsl(&target.path, wait)))
            .env_clear()
            .envs(env.iter().map(|(name, value)| (name, value)))
            .current_dir(home_of(&env))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr_for(wait))
            .kill_on_drop(false)
            .spawn()
            .map_err(|err| OpenError::Spawn(err.to_string()))?;
        if wait {
            Ok(Some(waiter_of(child)))
        } else {
            reap(child, App::Vscode, target.path.clone());
            Ok(None)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RealKind {
    Wsl,
    Desktop,
    Unsupported,
}

pub fn real_kind(linux: bool, wsl: bool) -> RealKind {
    match (linux, wsl) {
        (_, true) => RealKind::Wsl,
        (true, false) => RealKind::Desktop,
        (false, false) => RealKind::Unsupported,
    }
}

fn real_launcher() -> Arc<dyn OpenLauncher> {
    match real_kind(cfg!(target_os = "linux"), is_wsl(&WslSense::read())) {
        RealKind::Desktop => Arc::new(DesktopLauncher::from_process()),
        RealKind::Wsl | RealKind::Unsupported => Arc::new(RealLauncher::default()),
    }
}

/// 環境変数の値から、どの起こし口を使うかを決める（純関数）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LauncherChoice {
    Real,
    Blocked,
    Record(PathBuf),
    Invalid(String),
}

/// 値の表は設計 §3-2。**分からない値は `Invalid`**（呼ぶ側が塞ぐ側へ倒す）。
pub fn choose_launcher(value: Option<&str>) -> LauncherChoice {
    match value {
        None | Some("") | Some("real") => LauncherChoice::Real,
        Some("off") => LauncherChoice::Blocked,
        Some(other) => match other.strip_prefix("record:") {
            Some(dir) if !dir.is_empty() => LauncherChoice::Record(PathBuf::from(dir)),
            _ => LauncherChoice::Invalid(other.to_string()),
        },
    }
}

/// 値から起こし口を作る。記録のフォルダを作れないとき・分からない値のときは塞ぐ側へ倒して WARN。
pub fn launcher_from_value(value: Option<&str>) -> Arc<dyn OpenLauncher> {
    match choose_launcher(value) {
        LauncherChoice::Real => real_launcher(),
        LauncherChoice::Blocked => Arc::new(BlockedLauncher),
        LauncherChoice::Record(dir) => match RecordLauncher::new(dir.clone()) {
            Ok(launcher) => Arc::new(launcher),
            Err(err) => {
                tracing::warn!(
                    kind = "open_in_env",
                    value = %format!("record:{}", dir.display()),
                    reason = %err,
                    "記録の置き場所を作れないので、外の道具を起こす口を塞ぎます"
                );
                Arc::new(BlockedLauncher)
            }
        },
        LauncherChoice::Invalid(value) => {
            tracing::warn!(
                kind = "open_in_env",
                value = %value,
                "AGENTDASHBOARD_OPEN_IN の値が分からないので、外の道具を起こす口を塞ぎます"
            );
            Arc::new(BlockedLauncher)
        }
    }
}

/// いまの環境（[`OPEN_IN_ENV`]）から起こし口を作る。
pub fn launcher_from_env() -> Arc<dyn OpenLauncher> {
    launcher_from_value(std::env::var(OPEN_IN_ENV).ok().as_deref())
}

// ---------------------------------------------------------------------------
// 帳面

/// VSCode の待ちを抱える帳面。**メモリだけ**に持つ（版の入れ替え・起こし直しで消える）。
///
/// 鍵は正規化したパス（同じ実体の2回押しを見分ける）、見せるのは送られてきたパス（画面が文字の
/// まま突き合わせるため）。
#[derive(Debug)]
pub struct OpenedBook {
    inner: Mutex<HashMap<PathBuf, Held>>,
    cap: usize,
    next_token: AtomicU64,
}

#[derive(Debug)]
struct Held {
    shown: PathBuf,
    kind: TargetKind,
    since: SystemTime,
    started: Instant,
    /// どの回の待ちかを見分ける札。古い回の待ちが、後から入れ直した新しい回を消さないため
    token: u64,
    /// 起こし終わったか。起こしている間は予約として場所だけ取り、一覧には出さない
    ready: bool,
}

impl OpenedBook {
    pub fn new(cap: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(HashMap::new()),
            cap,
            next_token: AtomicU64::new(1),
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<PathBuf, Held>> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// VSCode で開いているもの。古い順。
    pub fn list(&self) -> Vec<OpenedEntry> {
        let inner = self.lock();
        let mut held: Vec<(&PathBuf, &Held)> =
            inner.iter().filter(|(_, held)| held.ready).collect();
        held.sort_by_key(|(_, held)| (held.since, held.token));
        held.iter()
            .map(|(key, held)| OpenedEntry {
                path: held.shown.clone(),
                real: (*key).clone(),
                kind: held.kind,
                since: held.since,
            })
            .collect()
    }

    /// VSCode で開き、閉じるまで抱える。
    ///
    /// **錠を握ったまま起こし口を呼ばない。** 本物は `wslpath` で最長5秒止まるので、握ったままだと
    /// 一覧（GET）まで止まる。代わりに札つきの予約で場所を取ってから起こす。
    pub fn open_vscode(
        self: &Arc<Self>,
        launcher: &dyn OpenLauncher,
        target: Target,
    ) -> Result<VscodeOutcome, OpenError> {
        in_runtime()?;
        let key = std::fs::canonicalize(&target.path).unwrap_or_else(|_| target.path.clone());

        enum Reserve {
            Busy,
            Front,
            New(u64),
        }
        let reserved = {
            let mut inner = self.lock();
            if let Some(held) = inner.get_mut(&key) {
                if held.ready {
                    // **最後に押された書き方で見せる。** 先に別の書き方（symlink・CLI）で開かれていても、
                    // 画面から押した後はその画面のパスと文字のまま突き合う
                    held.shown = target.path.clone();
                    Reserve::Front
                } else {
                    Reserve::Busy
                }
            } else if inner.len() >= self.cap {
                return Err(OpenError::Full { cap: self.cap });
            } else {
                let token = self.next_token.fetch_add(1, Ordering::Relaxed);
                inner.insert(
                    key.clone(),
                    Held {
                        shown: target.path.clone(),
                        kind: target.kind,
                        since: SystemTime::now(),
                        started: Instant::now(),
                        token,
                        ready: false,
                    },
                );
                Reserve::New(token)
            }
        };

        let token = match reserved {
            Reserve::New(token) => token,
            // 起こしている最中の2回目は何も起こさない（2本目の `code` を起こすと窓が2つ開き、印が別の子に結び付く）。
            // **「前へ出した」とは答えない。** 何も起こしていないのに、ログと画面が窓を前へ出したと言うことになる
            Reserve::Busy => return Ok(VscodeOutcome::Starting),
            Reserve::Front => {
                // **待ちを増やさない。** 同じものの2回目も待たせると印が二重になる（設計 §10 の M1）
                if let Some(waiter) = launcher.vscode(&target, false)? {
                    tokio::spawn(waiter);
                }
                return Ok(VscodeOutcome::Fronted);
            }
        };

        match launcher.vscode(&target, true) {
            Err(err) => {
                self.forget(&key, token);
                Err(err)
            }
            Ok(None) => {
                self.forget(&key, token);
                Ok(VscodeOutcome::Opened)
            }
            Ok(Some(waiter)) => {
                if let Some(held) = self.lock().get_mut(&key) {
                    if held.token == token {
                        held.ready = true;
                    }
                }
                // **入れ終わってから待ちを走らせる。** 先に走らせると、すぐ終わった待ちが
                // 入る前の帳面を消しに行き、印だけが残る
                let book = Arc::clone(self);
                tokio::spawn(async move {
                    let end = waiter.await;
                    book.finish(&key, token, end);
                });
                Ok(VscodeOutcome::Opened)
            }
        }
    }

    /// 札が一致する予約を黙って消す（起こせなかった回に印を残さない）。
    fn forget(&self, key: &Path, token: u64) {
        let mut inner = self.lock();
        if inner.get(key).is_some_and(|held| held.token == token) {
            inner.remove(key);
        }
    }

    /// 待ちが終わった。札が一致するときだけ消して1行残す。
    ///
    /// **終わり方で行を分ける。** 待ちが失敗で終わったのに `open_in_closed` を出すと、読む人は
    /// 「利用者が窓を閉じた」と取り違える（レビュー直し1周目）。
    fn finish(&self, key: &Path, token: u64, end: Result<(), WaitFailure>) {
        let removed = {
            let mut inner = self.lock();
            if inner.get(key).is_some_and(|held| held.token == token) {
                inner.remove(key)
            } else {
                None
            }
        };
        let Some(held) = removed else {
            return;
        };
        match end {
            Ok(()) => tracing::info!(
                kind = "open_in_closed",
                target_kind = held.kind.label(),
                held_secs = held.started.elapsed().as_secs(),
                path = %held.shown.display(),
                "VSCode の窓が閉じられたので、開いている印を外しました"
            ),
            Err(failure) => tracing::warn!(
                kind = "open_in_failed",
                app = App::Vscode.label(),
                stage = failure.stage,
                reason = %failure.reason,
                target_kind = held.kind.label(),
                held_secs = held.started.elapsed().as_secs(),
                path = %held.shown.display(),
                "VSCode の待ちが失敗で終わったので、開いている印を外しました"
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logging::capture;
    use std::sync::atomic::AtomicBool;

    /// 使い終わったら消える一時フォルダ（`tempfile` を足さない。`compact.rs` と同じ作り）。
    struct 捨てるフォルダ(PathBuf);

    impl 捨てるフォルダ {
        fn 作る() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "agentdashboard-open-in-{}-{}",
                std::process::id(),
                protocol::CardId::new()
            ));
            std::fs::create_dir_all(&dir).expect("一時フォルダ");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for 捨てるフォルダ {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// 呼ばれた引数を控え、待ちは合図を送るまで終わらない偽の起こし口。
    #[derive(Debug, Default)]
    struct 偽の起こし口 {
        呼ばれた: Mutex<Vec<(App, PathBuf, bool)>>,
        待ちの合図: Mutex<Vec<tokio::sync::oneshot::Sender<Result<(), WaitFailure>>>>,
        失敗させる: AtomicBool,
    }

    impl 偽の起こし口 {
        fn 呼ばれた(&self) -> Vec<(App, PathBuf, bool)> {
            self.呼ばれた.lock().unwrap().clone()
        }

        fn 待ちを終わらせる(&self) {
            for tx in self.待ちの合図.lock().unwrap().drain(..) {
                let _ = tx.send(Ok(()));
            }
        }

        fn 待ちを失敗で終わらせる(&self, failure: WaitFailure) {
            for tx in self.待ちの合図.lock().unwrap().drain(..) {
                let _ = tx.send(Err(failure.clone()));
            }
        }
    }

    /// 本物の子（`sh -c <script>`）を標準エラーつきで起こし、製品と同じ `waiter_of` で待つ起こし口。
    /// 偽の待ちは失敗を直接返すので、終了コードを見る行を壊しても落ちない——その確かめのため。
    #[derive(Debug)]
    struct Shで起こす起こし口(&'static str);

    impl OpenLauncher for Shで起こす起こし口 {
        fn tools(&self) -> Tools {
            Tools::both(ToolState::ok())
        }

        fn explorer(&self, _target: &Target) -> Result<(), OpenError> {
            Ok(())
        }

        fn vscode(&self, _target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
            let child = tokio::process::Command::new("sh")
                .arg("-c")
                .arg(self.0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(stderr_for(wait))
                .spawn()
                .map_err(|err| OpenError::Spawn(err.to_string()))?;
            Ok(Some(waiter_of(child)))
        }
    }

    impl OpenLauncher for 偽の起こし口 {
        fn tools(&self) -> Tools {
            Tools::both(ToolState::ok())
        }

        fn explorer(&self, target: &Target) -> Result<(), OpenError> {
            self.呼ばれた
                .lock()
                .unwrap()
                .push((App::Explorer, target.path.clone(), false));
            Ok(())
        }

        fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
            self.呼ばれた
                .lock()
                .unwrap()
                .push((App::Vscode, target.path.clone(), wait));
            if self.失敗させる.load(Ordering::Relaxed) {
                return Err(OpenError::Spawn("偽の失敗".to_string()));
            }
            if !wait {
                return Ok(None);
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.待ちの合図.lock().unwrap().push(tx);
            Ok(Some(Box::pin(async move { rx.await.unwrap_or(Ok(())) })))
        }
    }

    /// 起こす段（`wait=true`）で、合図が来るまで同期で止まる偽の起こし口。起こしている最中に2回目が来る形を作るため。
    #[derive(Debug)]
    struct 止まる起こし口 {
        入った: Mutex<std::sync::mpsc::Sender<()>>,
        放す: Mutex<std::sync::mpsc::Receiver<()>>,
        前へ出した: Mutex<Vec<PathBuf>>,
        待ちの合図: Mutex<Vec<tokio::sync::oneshot::Sender<Result<(), WaitFailure>>>>,
    }

    impl OpenLauncher for 止まる起こし口 {
        fn tools(&self) -> Tools {
            Tools::both(ToolState::ok())
        }

        fn explorer(&self, _target: &Target) -> Result<(), OpenError> {
            Ok(())
        }

        fn vscode(&self, target: &Target, wait: bool) -> Result<Option<Waiter>, OpenError> {
            if !wait {
                self.前へ出した.lock().unwrap().push(target.path.clone());
                return Ok(None);
            }
            self.入った.lock().unwrap().send(()).unwrap();
            self.放す
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .map_err(|err| OpenError::Spawn(err.to_string()))?;
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.待ちの合図.lock().unwrap().push(tx);
            Ok(Some(Box::pin(async move { rx.await.unwrap_or(Ok(())) })))
        }
    }

    fn フォルダ(path: impl Into<PathBuf>) -> Target {
        let path = path.into();
        let class = classify(&path);
        Target {
            path,
            kind: TargetKind::Dir,
            class,
        }
    }

    async fn 空になるまで待つ(book: &OpenedBook) {
        tokio::time::timeout(Duration::from_secs(1), async {
            while !book.list().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("待ちが終わったら帳面から消えること");
    }

    // ---- classify

    #[test]
    fn ドライブ文字のパスはwindowsのドライブと分かる() {
        assert_eq!(
            classify(Path::new("/mnt/c/x")),
            PathClass::WindowsDrive { letter: 'c' }
        );
        assert_eq!(
            classify(Path::new("/mnt/C")),
            PathClass::WindowsDrive { letter: 'c' }
        );
        assert_eq!(
            classify(Path::new("/mnt/d")),
            PathClass::WindowsDrive { letter: 'd' }
        );
    }

    #[test]
    fn ドライブ文字でないmntの下はwslのまま() {
        for path in [
            "/mnt/wsl/x",
            "/mnt/wslg",
            "/home/u",
            "/mnt",
            "/mnt/cc",
            "mnt/c/x",
        ] {
            assert_eq!(classify(Path::new(path)), PathClass::Wsl, "{path}");
        }
    }

    // ---- explorer_args

    #[test]
    fn フォルダはパス1つだけを渡す() {
        assert_eq!(
            explorer_args(TargetKind::Dir, r"C:\a b"),
            vec![r"C:\a b".to_string()]
        );
    }

    #[test]
    fn ファイルは_select_とパスを別の引数で渡す() {
        for win in [
            r"C:\a b\日本語 ファイル.txt",
            r"\\wsl.localhost\Ubuntu-24.04\home\u\空白 と.txt",
        ] {
            let args = explorer_args(TargetKind::File, win);
            assert_eq!(
                args,
                vec!["/select,".to_string(), win.to_string()],
                "`/select,` とパスが別々の2つの引数になっていない"
            );
        }
    }

    // ---- child_env

    fn 親の環境() -> Vec<(String, String)> {
        [
            ("AGENTDASHBOARD_X", "1"),
            ("AGENTDASHBOARD_OPEN_IN", "off"),
            ("CLAUDECODE", "1"),
            ("CLAUDE_CONFIG_DIR", "/x"),
            ("ANTHROPIC_API_KEY", "secret"),
            ("VSCODE_IPC_HOOK", "/tmp/h"),
            ("ELECTRON_RUN_AS_NODE", "0"),
            ("WSL_DISTRO_NAME", "Other"),
            ("HOME", "/home/u"),
            ("PATH", "/usr/bin"),
            ("LC_ALL", "C.UTF-8"),
            ("WSLENV", "FOO/u"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
    }

    fn 値(env: &[(String, String)], name: &str) -> Option<String> {
        env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    }

    #[test]
    fn 許す一覧の変数だけが残る() {
        let env = child_env(親の環境(), "Ubuntu-24.04", PathClass::Wsl);
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            names,
            vec!["HOME", "LC_ALL", "PATH", "WSLENV", "WSL_DISTRO_NAME"]
        );
    }

    #[test]
    fn ダッシュボードとclaudeとvscodeの変数は渡らない() {
        for class in [PathClass::Wsl, PathClass::WindowsDrive { letter: 'c' }] {
            let env = child_env(親の環境(), "Ubuntu-24.04", class);
            for name in [
                "AGENTDASHBOARD_X",
                "AGENTDASHBOARD_OPEN_IN",
                "CLAUDECODE",
                "CLAUDE_CONFIG_DIR",
                "ANTHROPIC_API_KEY",
                "VSCODE_IPC_HOOK",
            ] {
                assert!(
                    !env.iter().any(|(k, _)| k == name),
                    "{name} が入っている（{class:?}）"
                );
            }
        }
    }

    #[test]
    fn ディストロ名は親に無くても入る() {
        let env = child_env(Vec::new(), "Ubuntu-24.04", PathClass::Wsl);
        assert_eq!(値(&env, "WSL_DISTRO_NAME").as_deref(), Some("Ubuntu-24.04"));
        let env = child_env(親の環境(), "Ubuntu-24.04", PathClass::Wsl);
        assert_eq!(
            値(&env, "WSL_DISTRO_NAME").as_deref(),
            Some("Ubuntu-24.04"),
            "親の Other ではない"
        );
        let env = child_env(Vec::new(), "", PathClass::Wsl);
        assert_eq!(
            値(&env, "WSL_DISTRO_NAME"),
            None,
            "空のディストロ名は足さない"
        );
    }

    #[test]
    fn ドライブのときだけelectron_run_as_nodeとwslenvの先頭が入る() {
        let env = child_env(親の環境(), "Ubuntu-24.04", PathClass::Wsl);
        assert_eq!(値(&env, "ELECTRON_RUN_AS_NODE"), None);
        assert_eq!(値(&env, "WSLENV").as_deref(), Some("FOO/u"));

        let env = child_env(
            親の環境(),
            "Ubuntu-24.04",
            PathClass::WindowsDrive { letter: 'c' },
        );
        assert_eq!(値(&env, "ELECTRON_RUN_AS_NODE").as_deref(), Some("1"));
        assert_eq!(
            値(&env, "WSLENV").as_deref(),
            Some("ELECTRON_RUN_AS_NODE/w:FOO/u")
        );

        let env = child_env(
            Vec::new(),
            "Ubuntu-24.04",
            PathClass::WindowsDrive { letter: 'c' },
        );
        assert_eq!(
            値(&env, "WSLENV").as_deref(),
            Some("ELECTRON_RUN_AS_NODE/w")
        );

        let names: Vec<String> = env.iter().map(|(k, _)| k.clone()).collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "名前の順に並ぶ");
    }

    #[test]
    fn pathが無ければ既定の道を足す() {
        let env = child_env(Vec::new(), "Ubuntu-24.04", PathClass::Wsl);
        assert_eq!(値(&env, "PATH").as_deref(), Some(DEFAULT_PATH));
        let env = child_env(親の環境(), "Ubuntu-24.04", PathClass::Wsl);
        assert_eq!(値(&env, "PATH").as_deref(), Some("/usr/bin"));
    }

    // ---- script

    /// 実物の `code` script の冒頭の写し（個人のパスは含まない）。
    const SCRIPT_HEAD: &str = r#"#!/usr/bin/env sh
#
# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License. See License.txt in the project root for license information.
if [ "$VSCODE_WSL_DEBUG_INFO" = true ]; then
	set -x
fi

COMMIT="8a14f0cc1b08d531eb83255ea3764ae22aa932b5"
APP_NAME="code"
QUALITY="stable"
NAME="Code"
SERVERDATAFOLDER=".vscode-server"
VERSIONFOLDER="8a14f0cc1b"
VSCODE_PATH="$(dirname "$(dirname "$(realpath "$0")")")"
ELECTRON="$VSCODE_PATH/$NAME.exe"
"#;

    #[test]
    fn scriptの写しから版のフォルダを読む() {
        assert_eq!(version_folder(SCRIPT_HEAD).as_deref(), Some("8a14f0cc1b"));
        assert_eq!(script_value(SCRIPT_HEAD, "NAME").as_deref(), Some("Code"));
        assert!(looks_like_vscode_script(SCRIPT_HEAD));
        assert!(!looks_like_vscode_script("#!/bin/sh\necho hi\n"));
    }

    /// WSL の中に入れた Linux 版の `code` script の要点の写し（個人のパスは含まない）。
    const LINUX_SCRIPT: &str = r#"#!/usr/bin/env sh
#
# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License. See License.txt in the project root for license information.
if [ ! -L "$0" ]; then
	VSCODE_PATH="$(dirname "$0")/.."
else
	VSCODE_PATH="$(dirname "$(readlink -f "$0")")/.."
fi
ELECTRON="$VSCODE_PATH/code"
CLI="$VSCODE_PATH/resources/app/out/cli.js"
ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" --ms-enable-electron-run-as-node "$@"
exit $?
"#;

    #[test]
    fn linux版のcode_scriptはvscodeのscriptとみなさない() {
        assert!(
            !looks_like_vscode_script(LINUX_SCRIPT),
            "Linux 版の code script を VSCode の script とみなさないこと"
        );
        let 版のフォルダだけ = format!("{LINUX_SCRIPT}VERSIONFOLDER=\"8a14f0cc1b\"\n");
        assert!(
            !looks_like_vscode_script(&版のフォルダだけ),
            "VERSIONFOLDER があっても ELECTRON が .exe でなければ採らないこと"
        );
    }

    /// 版のフォルダの形より前の Windows の VSCode の `code` script の要点の写し（`VERSIONFOLDER` が無い）。
    const OLD_SCRIPT: &str = r#"#!/usr/bin/env sh
COMMIT="0123456789abcdef0123456789abcdef01234567"
APP_NAME="code"
QUALITY="stable"
NAME="Code"
SERVERDATAFOLDER=".vscode-server"
VSCODE_PATH="$(dirname "$(dirname "$(realpath "$0")")")"
ELECTRON="$VSCODE_PATH/$NAME.exe"
"#;

    #[test]
    fn 版のフォルダの行が無い古いwindows版のscriptも採る() {
        assert!(
            looks_like_vscode_script(OLD_SCRIPT),
            "VERSIONFOLDER の無い古い Windows 版の code script も VSCode の script とみなすこと"
        );
        assert_eq!(version_folder(OLD_SCRIPT), None);
        assert!(
            !looks_like_vscode_script("ELECTRON=\"$VSCODE_PATH/$NAME.exe\"\n"),
            "VSCODE_PATH の行が無ければ採らないこと"
        );
    }

    #[test]
    fn 版のフォルダの行が無ければ読めない() {
        assert_eq!(version_folder("#!/bin/sh\necho hi\n"), None);
        assert_eq!(version_folder("VERSIONFOLDER=\"\"\n"), None);
    }

    #[test]
    fn uncの形からディストロ名を読む() {
        assert_eq!(
            distro_from_unc("\\\\wsl.localhost\\Ubuntu-24.04\\").as_deref(),
            Some("Ubuntu-24.04")
        );
        assert_eq!(
            distro_from_unc("\\\\wsl.localhost\\Ubuntu-24.04\\\n").as_deref(),
            Some("Ubuntu-24.04")
        );
        assert_eq!(
            distro_from_unc("\\\\wsl$\\Ubuntu\\").as_deref(),
            Some("Ubuntu")
        );
        assert_eq!(
            distro_from_unc("\\\\WSL.LOCALHOST\\Debian\\").as_deref(),
            Some("Debian")
        );
        assert_eq!(distro_from_unc("C:\\Windows"), None);
        assert_eq!(distro_from_unc("\\\\wsl.localhost\\"), None);
        assert_eq!(distro_from_unc(""), None);
    }

    #[test]
    fn codeを探す順はpathから既定の入れ場所へ() {
        let found = code_candidates(Some("/a:/b::/c"), &["u1".to_string()]);
        assert_eq!(
            found,
            vec![
                PathBuf::from("/a/code"),
                PathBuf::from("/b/code"),
                PathBuf::from("/c/code"),
                PathBuf::from("/mnt/c/Users/u1/AppData/Local/Programs/Microsoft VS Code/bin/code"),
                PathBuf::from("/mnt/c/Program Files/Microsoft VS Code/bin/code"),
            ]
        );
    }

    #[test]
    fn vscodeの引数はwaitの有無で変わる() {
        assert_eq!(
            vscode_args_wsl(Path::new("/home/u/p"), true),
            vec![OsString::from("--wait"), OsString::from("/home/u/p")]
        );
        assert_eq!(
            vscode_args_wsl(Path::new("/home/u/p"), false),
            vec![OsString::from("/home/u/p")]
        );
        assert_eq!(
            vscode_args_drive("C:/v/cli.js", r"C:\p", true),
            vec![
                "C:/v/cli.js".to_string(),
                "--wait".to_string(),
                r"C:\p".to_string()
            ]
        );
    }

    // ---- tools_from

    fn wsl() -> WslSense {
        WslSense {
            osrelease: "6.6.87.2-microsoft-standard-WSL2".to_string(),
            run_wsl_exists: true,
        }
    }

    #[test]
    fn wslでない機械では2つとも使えない() {
        let tools = tools_from(&WslSense::default(), true, true, Some(Path::new("/x/code")));
        assert_eq!(tools.explorer, ToolState::unavailable(NOT_WSL_REASON));
        assert_eq!(tools.vscode, ToolState::unavailable(NOT_WSL_REASON));
    }

    #[test]
    fn 道具が無ければ理由を添えて使えない() {
        let tools = tools_from(&wsl(), true, true, Some(Path::new("/x/code")));
        assert_eq!(tools, Tools::both(ToolState::ok()));

        let tools = tools_from(&wsl(), false, true, Some(Path::new("/x/code")));
        assert_eq!(tools.explorer, ToolState::unavailable(NO_EXPLORER_REASON));
        assert_eq!(tools.vscode, ToolState::ok());

        let tools = tools_from(&wsl(), true, true, None);
        assert_eq!(tools.explorer, ToolState::ok());
        assert_eq!(tools.vscode, ToolState::unavailable(NO_VSCODE_REASON));
    }

    // ---- 選び方

    #[test]
    fn 起こし口の選び方の表() {
        assert_eq!(choose_launcher(None), LauncherChoice::Real);
        assert_eq!(choose_launcher(Some("")), LauncherChoice::Real);
        assert_eq!(choose_launcher(Some("real")), LauncherChoice::Real);
        assert_eq!(choose_launcher(Some("off")), LauncherChoice::Blocked);
        assert_eq!(
            choose_launcher(Some("record:.e2e-state/open-in")),
            LauncherChoice::Record(PathBuf::from(".e2e-state/open-in"))
        );
        for value in ["of", "REAL", "Off", "record", "record:", " off", "off "] {
            assert_eq!(
                choose_launcher(Some(value)),
                LauncherChoice::Invalid(value.to_string()),
                "{value:?}"
            );
        }
    }

    #[test]
    fn 分からない値は塞ぐ側へ倒れる() {
        let sink = capture::sink();
        let mark = sink.mark();
        for value in ["of", "REAL", "record"] {
            let launcher = launcher_from_value(Some(value));
            assert!(
                format!("{launcher:?}").starts_with("BlockedLauncher"),
                "分からない値 {value:?} は塞ぐ側へ倒れること（{launcher:?} だった）"
            );
            let lines: Vec<_> = sink
                .matching(mark, "kind", "open_in_env")
                .into_iter()
                .filter(|line| line["value"] == value)
                .collect();
            assert_eq!(lines.len(), 1, "{value:?} の行が1つ出ること：{lines:#?}");
        }
    }

    #[test]
    fn 記録のフォルダを作れなければ塞ぐ側へ倒れる() {
        let dir = 捨てるフォルダ::作る();
        let file = dir.path().join("ファイル");
        std::fs::write(&file, "x").unwrap();
        let value = format!("record:{}", file.join("下").display());

        let sink = capture::sink();
        let mark = sink.mark();
        let launcher = launcher_from_value(Some(&value));
        assert!(
            format!("{launcher:?}").starts_with("BlockedLauncher"),
            "{launcher:?}"
        );
        let lines: Vec<_> = sink
            .matching(mark, "kind", "open_in_env")
            .into_iter()
            .filter(|line| line["value"] == value.as_str())
            .collect();
        assert_eq!(lines.len(), 1, "{lines:#?}");
    }

    #[test]
    fn 塞いだ起こし口は道具を使えないと答え理由に綴りを含む() {
        assert!(BLOCKED_REASON.contains(OPEN_IN_ENV));
        let blocked = BlockedLauncher;
        assert_eq!(
            blocked.tools(),
            Tools::both(ToolState::unavailable(BLOCKED_REASON))
        );
        let target = フォルダ("/home/u/p");
        assert_eq!(
            blocked.explorer(&target),
            Err(OpenError::Unavailable(BLOCKED_REASON.to_string()))
        );
        assert!(matches!(
            blocked.vscode(&target, true),
            Err(OpenError::Unavailable(_))
        ));
    }

    #[test]
    fn 外の道具を起こす口の環境変数の綴りが土台と一致している() {
        assert_eq!(
            OPEN_IN_ENV,
            testkit::OPEN_IN_ENV,
            "食い違うと、テストが起こした実行ファイルが押されたら窓を出す"
        );
    }

    // ---- RecordLauncher

    #[tokio::test]
    async fn 記録の起こし口は押すたびに1行書く() {
        let dir = 捨てるフォルダ::作る();
        let launcher = RecordLauncher::new(dir.path().join("rec")).unwrap();
        launcher.explorer(&フォルダ("/home/u/p")).unwrap();
        let file = Target {
            path: PathBuf::from("/home/u/p/a b.txt"),
            kind: TargetKind::File,
            class: PathClass::Wsl,
        };
        assert!(launcher.vscode(&file, true).unwrap().is_some());

        let text = std::fs::read_to_string(dir.path().join("rec/requests.jsonl")).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            lines,
            vec![
                serde_json::json!({"id": 1, "app": "explorer", "kind": "dir", "path": "/home/u/p", "wait": false}),
                serde_json::json!({"id": 2, "app": "vscode", "kind": "file", "path": "/home/u/p/a b.txt", "wait": true}),
            ]
        );
    }

    #[tokio::test]
    async fn close_idを置くと待ちが終わる() {
        let dir = 捨てるフォルダ::作る();
        let launcher = RecordLauncher::new(dir.path().to_path_buf()).unwrap();
        launcher.explorer(&フォルダ("/home/u/p")).unwrap();
        let mut waiter = launcher
            .vscode(&フォルダ("/home/u/q"), true)
            .unwrap()
            .unwrap();

        let early = tokio::time::timeout(Duration::from_millis(500), &mut waiter).await;
        assert!(early.is_err(), "close-2 を置く前は終わらない");

        std::fs::write(dir.path().join("close-2"), "").unwrap();
        let end = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("close-2 を置くと待ちが終わる");
        assert_eq!(end, Ok(()), "記録の起こし口の待ちは閉じたとして終わる");
        assert!(
            dir.path().join("close-2").exists(),
            "close は消さない（置いた側が片付ける）"
        );
    }

    // ---- OpenedBook

    #[tokio::test]
    async fn 開くと一覧に出て待ちが終わると消える() {
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        let outcome = book.open_vscode(&launcher, フォルダ("/home/u/p")).unwrap();
        assert_eq!(outcome, VscodeOutcome::Opened);
        let list = book.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, PathBuf::from("/home/u/p"));
        assert_eq!(list[0].kind, TargetKind::Dir);
        assert_eq!(
            launcher.呼ばれた(),
            vec![(App::Vscode, PathBuf::from("/home/u/p"), true)]
        );

        launcher.待ちを終わらせる();
        空になるまで待つ(&book).await;
    }

    #[tokio::test]
    async fn 同じものの2回目は前に出すだけで待ちを増やさない() {
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        book.open_vscode(&launcher, フォルダ("/home/u/p")).unwrap();
        let outcome = book.open_vscode(&launcher, フォルダ("/home/u/p")).unwrap();
        assert_eq!(outcome, VscodeOutcome::Fronted);
        assert_eq!(
            launcher.呼ばれた(),
            vec![
                (App::Vscode, PathBuf::from("/home/u/p"), true),
                (App::Vscode, PathBuf::from("/home/u/p"), false),
            ]
        );
        assert_eq!(
            launcher.待ちの合図.lock().unwrap().len(),
            1,
            "待ちは1つだけ"
        );
        assert_eq!(book.list().len(), 1);
    }

    #[tokio::test]
    async fn 起こしている最中の2回目は起こし口を呼ばずに起こしている最中と答える() {
        let (入った_tx, 入った_rx) = std::sync::mpsc::channel();
        let (放す_tx, 放す_rx) = std::sync::mpsc::channel();
        let launcher = Arc::new(止まる起こし口 {
            入った: Mutex::new(入った_tx),
            放す: Mutex::new(放す_rx),
            前へ出した: Mutex::new(Vec::new()),
            待ちの合図: Mutex::new(Vec::new()),
        });
        let book = OpenedBook::new(OPENED_CAP);
        let first = {
            let launcher = Arc::clone(&launcher);
            let book = Arc::clone(&book);
            tokio::task::spawn_blocking(move || {
                book.open_vscode(launcher.as_ref(), フォルダ("/home/u/p"))
            })
        };
        入った_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("1回目が起こし口に入ること");

        let outcome = book
            .open_vscode(launcher.as_ref(), フォルダ("/home/u/p"))
            .unwrap();
        assert_eq!(
            outcome,
            VscodeOutcome::Starting,
            "起こしている最中の2回目は、前へ出したではなく起こしている最中と答えること"
        );
        assert!(
            launcher.前へ出した.lock().unwrap().is_empty(),
            "起こしている最中の2回目で起こし口が呼ばれないこと"
        );
        assert!(
            book.list().is_empty(),
            "起こし終わるまでは一覧に出さないこと"
        );

        放す_tx.send(()).unwrap();
        let first = first.await.expect("1回目の join").unwrap();
        assert_eq!(first, VscodeOutcome::Opened);
        assert_eq!(book.list().len(), 1);

        for tx in launcher.待ちの合図.lock().unwrap().drain(..) {
            let _ = tx.send(Ok(()));
        }
        空になるまで待つ(&book).await;
    }

    #[tokio::test]
    async fn 上限に達したらそれ以上抱えない() {
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        for i in 0..OPENED_CAP {
            book.open_vscode(&launcher, フォルダ(format!("/home/u/p{i}")))
                .unwrap();
        }
        let err = book
            .open_vscode(&launcher, フォルダ("/home/u/over"))
            .unwrap_err();
        assert_eq!(err, OpenError::Full { cap: 8 });
        assert_eq!(book.list().len(), 8);
    }

    #[tokio::test]
    async fn 起こせなかったら帳面に残らない() {
        let launcher = 偽の起こし口::default();
        launcher.失敗させる.store(true, Ordering::Relaxed);
        let book = OpenedBook::new(OPENED_CAP);
        let err = book
            .open_vscode(&launcher, フォルダ("/home/u/p"))
            .unwrap_err();
        assert_eq!(err, OpenError::Spawn("偽の失敗".to_string()));
        assert!(book.list().is_empty());
        assert!(book.lock().is_empty(), "予約も残らない");

        launcher.失敗させる.store(false, Ordering::Relaxed);
        assert_eq!(
            book.open_vscode(&launcher, フォルダ("/home/u/p")).unwrap(),
            VscodeOutcome::Opened,
            "やり直せば新しく開ける"
        );
    }

    #[tokio::test]
    async fn 一覧は古い順() {
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        for name in ["/home/u/b", "/home/u/a", "/home/u/c"] {
            book.open_vscode(&launcher, フォルダ(name)).unwrap();
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        let paths: Vec<PathBuf> = book.list().into_iter().map(|entry| entry.path).collect();
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/home/u/b"),
                PathBuf::from("/home/u/a"),
                PathBuf::from("/home/u/c")
            ]
        );
    }

    #[tokio::test]
    async fn symlinkを通るパスは送ったまま見せ同じ実体の2回目は前に出して最後の書き方で見せる() {
        let dir = 捨てるフォルダ::作る();
        let real = dir.path().join("実体");
        let link = dir.path().join("近道");
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        assert_eq!(
            book.open_vscode(&launcher, フォルダ(&link)).unwrap(),
            VscodeOutcome::Opened
        );
        let 実体の形 = std::fs::canonicalize(&real).unwrap();
        assert_eq!(
            book.list()[0].path,
            link,
            "送ったパス（symlink 側）の文字のまま見せる"
        );
        assert_eq!(
            book.list()[0].real,
            実体の形,
            "正規化した実体のパスも添える（画面が別の書き方と突き合わせるため）"
        );
        assert_eq!(
            book.open_vscode(&launcher, フォルダ(&real)).unwrap(),
            VscodeOutcome::Fronted
        );
        assert_eq!(book.list().len(), 1);
        assert_eq!(
            book.list()[0].path,
            real,
            "前に出した後は、最後に押された書き方で見せること"
        );
    }

    #[tokio::test]
    async fn 待ちが終わるとopen_in_closedが出る() {
        let sink = capture::sink();
        let mark = sink.mark();
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        let path = format!("/home/u/closed-{}", protocol::CardId::new());
        book.open_vscode(&launcher, フォルダ(&path)).unwrap();
        launcher.待ちを終わらせる();
        空になるまで待つ(&book).await;

        let lines: Vec<_> = sink
            .matching(mark, "kind", "open_in_closed")
            .into_iter()
            .filter(|line| line["path"] == path.as_str())
            .collect();
        assert_eq!(lines.len(), 1, "{lines:#?}");
        assert_eq!(lines[0]["target_kind"], "dir");
        assert!(lines[0]["held_secs"].is_u64());
    }

    #[tokio::test]
    async fn 古い回の待ちは入れ直した新しい回を消さない() {
        let book = OpenedBook::new(OPENED_CAP);
        let key = PathBuf::from("/home/u/p");
        book.lock().insert(
            key.clone(),
            Held {
                shown: key.clone(),
                kind: TargetKind::Dir,
                since: SystemTime::now(),
                started: Instant::now(),
                token: 99,
                ready: true,
            },
        );
        book.finish(&key, 1, Ok(()));
        assert_eq!(book.list().len(), 1, "札の違う古い回は消さない");
        book.finish(&key, 99, Ok(()));
        assert!(book.list().is_empty());
    }

    // ---- 待ちの終わり方（レビュー直し1周目）

    #[test]
    fn 子の終わり方で閉じたか失敗かを決める() {
        assert_eq!(wait_end(Some(0), ""), Ok(()));
        assert_eq!(wait_end(Some(0), "何か出ていても 0 なら閉じた"), Ok(()));

        let failure = wait_end(Some(3), "line1\nboom\n").unwrap_err();
        assert_eq!(failure.stage, "exit");
        assert!(failure.reason.contains('3'), "{}", failure.reason);
        assert!(
            failure.reason.contains("line1 boom"),
            "改行は空白に：{}",
            failure.reason
        );

        let bare = wait_end(Some(1), "  \n ").unwrap_err();
        assert_eq!(
            bare.reason, "終了コード 1 で終わりました",
            "末尾が空なら括弧ごと出さない"
        );

        let signal = wait_end(None, "").unwrap_err();
        assert_eq!(signal.stage, "exit");
        assert!(signal.reason.contains("止められ"), "{}", signal.reason);
    }

    fn 帳面の行(
        sink: &capture::Sink,
        mark: usize,
        kind: &str,
        path: &str,
    ) -> Vec<serde_json::Value> {
        sink.matching(mark, "kind", kind)
            .into_iter()
            .filter(|line| line["path"] == path)
            .collect()
    }

    async fn 空になるまで長く待つ(book: &OpenedBook) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !book.lock().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("待ちが終わったら帳面から消えること");
    }

    #[tokio::test]
    async fn 待ちが失敗で終わるとopen_in_failedが出てopen_in_closedは出ない() {
        let sink = capture::sink();
        let mark = sink.mark();
        let launcher = Shで起こす起こし口("echo boom >&2; exit 3");
        let book = OpenedBook::new(OPENED_CAP);
        let path = format!("/home/u/failed-{}", protocol::CardId::new());
        book.open_vscode(&launcher, フォルダ(&path)).unwrap();
        空になるまで長く待つ(&book).await;

        let failed = 帳面の行(sink, mark, "open_in_failed", &path);
        assert_eq!(failed.len(), 1, "open_in_failed が1行：{failed:#?}");
        assert_eq!(failed[0]["stage"], "exit");
        assert_eq!(failed[0]["app"], "vscode");
        let reason = failed[0]["reason"].as_str().unwrap_or_default();
        assert!(reason.contains('3') && reason.contains("boom"), "{reason}");
        assert!(
            帳面の行(sink, mark, "open_in_closed", &path).is_empty(),
            "失敗で終わった待ちに open_in_closed を出さない"
        );
    }

    #[tokio::test]
    async fn 待ちが0で終わるとopen_in_closedが出る() {
        let sink = capture::sink();
        let mark = sink.mark();
        let launcher = Shで起こす起こし口("exit 0");
        let book = OpenedBook::new(OPENED_CAP);
        let path = format!("/home/u/zero-{}", protocol::CardId::new());
        book.open_vscode(&launcher, フォルダ(&path)).unwrap();
        空になるまで長く待つ(&book).await;

        assert_eq!(帳面の行(sink, mark, "open_in_closed", &path).len(), 1);
        assert!(帳面の行(sink, mark, "open_in_failed", &path).is_empty());
    }

    #[tokio::test]
    async fn 偽の待ちが失敗を返すと帳面から消えて失敗の行が出る() {
        let sink = capture::sink();
        let mark = sink.mark();
        let launcher = 偽の起こし口::default();
        let book = OpenedBook::new(OPENED_CAP);
        let path = format!("/home/u/fake-failed-{}", protocol::CardId::new());
        book.open_vscode(&launcher, フォルダ(&path)).unwrap();
        launcher.待ちを失敗で終わらせる(WaitFailure {
            stage: "wait",
            reason: "偽の失敗".to_string(),
        });
        空になるまで待つ(&book).await;

        let failed = 帳面の行(sink, mark, "open_in_failed", &path);
        assert_eq!(failed.len(), 1, "{failed:#?}");
        assert_eq!(failed[0]["stage"], "wait");
        assert!(帳面の行(sink, mark, "open_in_closed", &path).is_empty());
    }

    #[tokio::test]
    async fn エクスプローラの引き取りは終了コード1でも失敗を書かない() {
        let sink = capture::sink();
        let mark = sink.mark();
        let path = format!("/home/u/explorer-{}", protocol::CardId::new());
        let child = tokio::process::Command::new("sh")
            .arg("-c")
            .arg("exit 1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id().expect("起こした子の番号");
        reap(child, App::Explorer, PathBuf::from(&path));
        tokio::time::timeout(Duration::from_secs(5), async {
            while Path::new(&format!("/proc/{pid}")).exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("子が引き取られる");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            帳面の行(sink, mark, "open_in_failed", &path).is_empty(),
            "explorer.exe は成功でも 1 を返すので、終了コードで失敗と書かない"
        );
    }

    // ---- カンマを含むパス（レビュー直し1周目）

    #[test]
    fn カンマを含まないパスはexplorerを直に起こす() {
        let env = vec![("PATH".to_string(), "/usr/bin".to_string())];
        for (kind, win) in [
            (TargetKind::Dir, r"C:\a b"),
            (
                TargetKind::File,
                r"\\wsl.localhost\Ubuntu-24.04\home\u\空白 と.txt",
            ),
        ] {
            let command = explorer_command(kind, win, env.clone());
            assert_eq!(command.program, EXPLORER);
            assert_eq!(command.args, explorer_args(kind, win));
            assert_eq!(command.env, env, "環境は足さない");
        }
    }

    #[test]
    fn カンマを含むパスはpowershellを通しパスは環境変数で渡す() {
        for win in [
            r"C:\work\a,b",
            r"C:\work\a,b\x,y.txt",
            r"\\wsl.localhost\Ubuntu-24.04\home\u\a,b c\x,y z.txt",
            r"\\wsl.localhost\Ubuntu-24.04\home\u\q'u$x,1 日本\f'$y,2 語.txt",
        ] {
            for kind in [TargetKind::Dir, TargetKind::File] {
                let command = explorer_command(kind, win, vec![]);
                assert_eq!(command.program, crate::resources::POWERSHELL, "{win}");
                let script = command.args.last().expect("-Command の中身");
                assert!(
                    !script.contains(win),
                    "パスをコマンドの文字列に埋めない：{script}"
                );
                assert!(script.contains("$env:OPEN_IN_TARGET"), "{script}");
                assert!(!script.contains('"'), "引用符は [char]34 で足す：{script}");
                assert_eq!(
                    script.contains("'/select,'"),
                    kind == TargetKind::File,
                    "ファイルだけ /select, を付ける：{script}"
                );
                assert_eq!(値(&command.env, "OPEN_IN_TARGET").as_deref(), Some(win));
                assert_eq!(
                    値(&command.env, "WSLENV").as_deref(),
                    Some("OPEN_IN_TARGET/w")
                );
            }
        }
    }

    #[test]
    fn powershellへ渡すwslenvは元の値の前に足す() {
        let env = vec![("WSLENV".to_string(), "ELECTRON_RUN_AS_NODE/w".to_string())];
        let command = explorer_command(TargetKind::Dir, r"C:\a,b", env);
        assert_eq!(
            値(&command.env, "WSLENV").as_deref(),
            Some("OPEN_IN_TARGET/w:ELECTRON_RUN_AS_NODE/w")
        );
    }

    #[test]
    fn 素のlinuxではパスの種類はnativeでwslでは今までどおり() {
        assert_eq!(classify_on(Path::new("/mnt/c/x"), false), PathClass::Native);
        assert_eq!(
            classify_on(Path::new("/home/u/p"), false),
            PathClass::Native
        );
        assert_eq!(
            classify_on(Path::new("/mnt/c/x"), true),
            PathClass::WindowsDrive { letter: 'c' }
        );
        assert_eq!(classify_on(Path::new("/home/u/p"), true), PathClass::Wsl);
        assert_eq!(PathClass::Native.label(), "native");
    }

    #[test]
    fn 本物の起こし口は機械の種類で分かれwslは今までの起こし口のまま() {
        assert_eq!(real_kind(true, true), RealKind::Wsl);
        assert_eq!(real_kind(false, true), RealKind::Wsl);
        assert_eq!(real_kind(true, false), RealKind::Desktop);
        assert_eq!(real_kind(false, false), RealKind::Unsupported);
    }

    #[test]
    fn ファイルのuriは英数字と一部の記号のほかを全部百分率で書く() {
        let uri = file_uri(Path::new("/tmp/a b,c'd%e\"f\\g/日本\n.txt"));
        assert_eq!(
            uri,
            "file:///tmp/a%20b%2Cc%27d%25e%22f%5Cg/%E6%97%A5%E6%9C%AC%0A.txt"
        );
        for bad in [' ', ',', '\'', '"', '\\', '\n'] {
            assert!(!uri.contains(bad), "{bad:?} が残っている：{uri}");
        }
    }

    #[test]
    fn ファイルはshowitemsでフォルダはshowfoldersで渡る() {
        let path = Path::new("/home/u/a b/x,y.txt");
        let file = file_manager_args(TargetKind::File, path);
        assert!(
            file.contains(&"org.freedesktop.FileManager1.ShowItems".to_string()),
            "ファイルは親フォルダで選ぶ形で渡すこと（既定のアプリで開かせない）：{file:?}"
        );
        assert!(
            !file.iter().any(|arg| arg.contains("ShowFolders")),
            "{file:?}"
        );
        let folder = file_manager_args(TargetKind::Dir, path);
        assert!(
            folder.contains(&"org.freedesktop.FileManager1.ShowFolders".to_string()),
            "{folder:?}"
        );
        for args in [&file, &folder] {
            assert!(
                args.contains(&"['file:///home/u/a%20b/x%2Cy.txt']".to_string()),
                "{args:?}"
            );
            assert!(
                !args.iter().any(|arg| arg.contains("a b")),
                "生のパスを渡さない：{args:?}"
            );
            assert_eq!(args.first().map(String::as_str), Some("call"), "{args:?}");
        }
    }

    fn 名前の一覧(env: &[(String, String)]) -> Vec<&str> {
        env.iter().map(|(name, _)| name.as_str()).collect()
    }

    fn userマネージャの環境() -> Vec<(String, String)> {
        [
            ("PATH", "/usr/bin:/bin"),
            ("HOME", "/home/u"),
            ("DISPLAY", ":0"),
            ("WAYLAND_DISPLAY", "wayland-0"),
            ("XAUTHORITY", "/run/user/1000/.mutter-Xwaylandauth.ABC"),
            ("XMODIFIERS", "@im=ibus"),
            ("SSH_AUTH_SOCK", "/run/user/1000/keyring/ssh"),
            ("AGENTDASHBOARD_OPEN_IN", "real"),
            ("CLAUDECODE", "1"),
            ("CLAUDE_CONFIG_DIR", "/x"),
            ("ANTHROPIC_API_KEY", "sk-x"),
            ("VSCODE_IPC_HOOK_CLI", "/run/user/1000/vscode-ipc.sock"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
    }

    #[test]
    fn デスクトップの子の環境はダッシュボードとclaudeとvscodeの変数を落とす() {
        let env = desktop_env(userマネージャの環境(), Some("/run/user/1000"));
        let names = 名前の一覧(&env);
        for dropped in [
            "AGENTDASHBOARD_OPEN_IN",
            "CLAUDECODE",
            "CLAUDE_CONFIG_DIR",
            "ANTHROPIC_API_KEY",
            "VSCODE_IPC_HOOK_CLI",
        ] {
            assert!(
                !names.contains(&dropped),
                "{dropped} が残っている：{names:?}"
            );
        }
        for kept in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XAUTHORITY",
            "XMODIFIERS",
            "SSH_AUTH_SOCK",
            "HOME",
        ] {
            assert!(names.contains(&kept), "{kept} が無い：{names:?}");
        }
        assert!(has_display(&env));
    }

    #[test]
    fn デスクトップの子の環境はxdg_runtime_dirとpathを補う() {
        let env = desktop_env(Vec::new(), Some("/run/user/1000"));
        assert_eq!(
            値(&env, "XDG_RUNTIME_DIR").as_deref(),
            Some("/run/user/1000")
        );
        assert_eq!(値(&env, "PATH").as_deref(), Some(DEFAULT_PATH));
        assert!(!has_display(&env));

        let mut manager = userマネージャの環境();
        manager.push(("XDG_RUNTIME_DIR".to_string(), "/run/user/7".to_string()));
        let env = desktop_env(manager, Some("/run/user/1000"));
        assert_eq!(値(&env, "XDG_RUNTIME_DIR").as_deref(), Some("/run/user/7"));
        assert_eq!(値(&env, "PATH").as_deref(), Some("/usr/bin:/bin"));
    }

    #[test]
    fn userマネージャの環境のjsonを読む() {
        let output = "{\"type\":\"as\",\"data\":[\"HOME=/home/u\",\"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\",\"QT_IM_MODULES=wayland;ibus\",\"=x\",\"NOEQUAL\"]}\nwarning: x\n";
        let env = parse_manager_env(output).expect("読めること");
        assert_eq!(
            env,
            vec![
                ("HOME".to_string(), "/home/u".to_string()),
                (
                    "DBUS_SESSION_BUS_ADDRESS".to_string(),
                    "unix:path=/run/user/1000/bus".to_string()
                ),
                ("QT_IM_MODULES".to_string(), "wayland;ibus".to_string()),
            ]
        );
        assert_eq!(parse_manager_env("Failed to connect to bus"), None);
        assert_eq!(parse_manager_env("{\"type\":\"as\"}"), None);
    }

    #[test]
    fn linux版のvscodeのscriptを見分ける() {
        assert!(looks_like_linux_vscode_script(LINUX_SCRIPT));
        assert!(!looks_like_linux_vscode_script(SCRIPT_HEAD));
        assert!(!looks_like_linux_vscode_script(OLD_SCRIPT));
        assert!(!looks_like_linux_vscode_script("#!/bin/sh\necho code\n"));
        assert!(!looks_like_linux_vscode_script("VSCODE_PATH=\"/x\"\n"));
    }

    #[test]
    fn bus名の一覧から名前を引用符ごと探す() {
        let output = "(['org.freedesktop.DBus', 'org.freedesktop.FileManager1'],)";
        assert!(bus_names_include(output, "org.freedesktop.FileManager1"));
        assert!(!bus_names_include(
            "(['org.freedesktop.FileManager1x'],)",
            "org.freedesktop.FileManager1"
        ));
    }

    #[test]
    fn vscodeは別の枠に入れて起こす() {
        let args = scope_args(
            Path::new("/usr/bin/code"),
            vscode_args_wsl(Path::new("/home/u/p"), true),
        );
        let args: Vec<String> = args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--description=AgentDashboard：VSCode で開く",
                "--",
                "/usr/bin/code",
                "--wait",
                "/home/u/p",
            ]
        );
    }

    #[test]
    fn デスクトップの道具の有無の表() {
        let env = desktop_env(userマネージャの環境(), None);
        assert_eq!(
            desktop_tools(Ok(&env), true, true, true),
            Tools::both(ToolState::ok())
        );
        let tools = desktop_tools(Err("busctl が見つかりません"), true, true, true);
        assert_eq!(tools.explorer, tools.vscode);
        assert_eq!(
            tools.explorer.reason.as_deref(),
            Some("画面（デスクトップ）の環境を読めません（busctl が見つかりません）")
        );
        let tools = desktop_tools(Ok(&desktop_env(Vec::new(), None)), true, true, true);
        assert_eq!(
            tools,
            Tools::both(ToolState::unavailable(NO_DISPLAY_REASON))
        );
        let tools = desktop_tools(Ok(&env), false, false, true);
        assert_eq!(
            tools.explorer,
            ToolState::unavailable(NO_FILE_MANAGER_REASON)
        );
        assert_eq!(tools.vscode, ToolState::unavailable(NO_LINUX_VSCODE_REASON));
        let tools = desktop_tools(Ok(&env), true, true, false);
        assert_eq!(tools.explorer, ToolState::ok());
        assert_eq!(tools.vscode, ToolState::unavailable(NO_SYSTEMD_RUN_REASON));
    }

    #[cfg(target_os = "linux")]
    struct 偽の道具 {
        _dir: 捨てるフォルダ,
        bin: PathBuf,
        log: PathBuf,
        home: PathBuf,
    }

    #[cfg(target_os = "linux")]
    impl 偽の道具 {
        fn 作る(names: &[&str], display: bool) -> Self {
            use std::os::unix::fs::PermissionsExt as _;
            let dir = 捨てるフォルダ::作る();
            let bin = dir.path().join("bin");
            let log = dir.path().join("log");
            let home = dir.path().join("home");
            for path in [&bin, &log, &home] {
                std::fs::create_dir_all(path).unwrap();
            }
            let (bin_s, log_s, home_s) = (bin.display(), log.display(), home.display());
            let display_vars = if display {
                ",\"DISPLAY=:0\",\"WAYLAND_DISPLAY=wayland-0\""
            } else {
                ""
            };
            let scripts = [
                (
                    "busctl",
                    format!(
                        "#!/bin/sh\nprintf 'XDG_RUNTIME_DIR=%s\\nDBUS_SESSION_BUS_ADDRESS=%s\\n' \"$XDG_RUNTIME_DIR\" \"$DBUS_SESSION_BUS_ADDRESS\" > \"{log_s}/busctl.env\"\necho '{{\"type\":\"as\",\"data\":[\"PATH={bin_s}:/usr/bin:/bin\",\"HOME={home_s}\",\"XMODIFIERS=@im=ibus\",\"AGENTDASHBOARD_LEAK=1\",\"CLAUDECODE=1\",\"ANTHROPIC_API_KEY=x\",\"VSCODE_IPC_HOOK_CLI=/x\"{display_vars}]}}'\n"
                    ),
                ),
                (
                    "gdbus",
                    format!(
                        "#!/bin/sh\ncase \"$*\" in\n  *org.freedesktop.DBus.ListActivatableNames*) echo \"(['org.freedesktop.DBus', 'org.freedesktop.FileManager1'],)\"; exit 0;;\n  *org.freedesktop.DBus.ListNames*) echo \"(['org.freedesktop.DBus'],)\"; exit 0;;\nesac\nprintf '%s\\n' \"$@\" > \"{log_s}/gdbus.args\"\nenv > \"{log_s}/gdbus.env\"\necho '()'\n"
                    ),
                ),
                (
                    "systemd-run",
                    format!(
                        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{log_s}/systemd-run.args\"\nwhile [ \"$#\" -gt 0 ] && [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n"
                    ),
                ),
                (
                    "code",
                    format!(
                        "#!/bin/sh\nVSCODE_PATH=\"/x\"\nELECTRON=\"$VSCODE_PATH/code\"\nenv > \"{log_s}/code.env\"\nprintf '%s\\n' \"$@\" > \"{log_s}/code.args\"\nif [ \"$1\" = \"--wait\" ]; then\n  while [ ! -e \"{log_s}/close\" ]; do sleep 0.05; done\nfi\nexit 0\n"
                    ),
                ),
            ];
            for (name, body) in scripts {
                if !names.contains(&name) {
                    continue;
                }
                let path = bin.join(name);
                std::fs::write(&path, body).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            Self {
                _dir: dir,
                bin,
                log,
                home,
            }
        }

        fn 起こし口(&self) -> DesktopLauncher {
            DesktopLauncher::new(
                Some(self.bin.display().to_string()),
                vec![
                    ("HOME".to_string(), self.home.display().to_string()),
                    (
                        "XDG_RUNTIME_DIR".to_string(),
                        self.home.display().to_string(),
                    ),
                ],
            )
        }

        fn 読む(&self, name: &str) -> String {
            std::fs::read_to_string(self.log.join(name)).unwrap_or_default()
        }

        fn 行(&self, name: &str) -> Vec<String> {
            self.読む(name).lines().map(str::to_string).collect()
        }
    }

    #[cfg(target_os = "linux")]
    const 全部の道具: &[&str] = &["busctl", "gdbus", "systemd-run", "code"];

    #[cfg(target_os = "linux")]
    fn 環境の名前(text: &str) -> Vec<String> {
        text.lines()
            .filter_map(|line| line.split_once('=').map(|(name, _)| name.to_string()))
            .collect()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn 偽の道具がそろえばデスクトップの道具は2つとも使える() {
        let fake = 偽の道具::作る(全部の道具, true);
        assert_eq!(fake.起こし口().tools(), Tools::both(ToolState::ok()));
        assert!(
            fake.行("busctl.env")
                .contains(&format!("XDG_RUNTIME_DIR={}", fake.home.display())),
            "{:?}",
            fake.読む("busctl.env")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn ファイルマネージャへはファイルを選ぶ形で渡り環境から落とす変数が届かない() {
        let fake = 偽の道具::作る(全部の道具, true);
        let launcher = fake.起こし口();
        let file = fake.home.join("a b,c.txt");
        std::fs::write(&file, "x").unwrap();
        launcher
            .explorer(&Target {
                path: file.clone(),
                kind: TargetKind::File,
                class: PathClass::Native,
            })
            .expect("起こせること");
        assert_eq!(
            fake.行("gdbus.args"),
            file_manager_args(TargetKind::File, &file)
        );
        let names = 環境の名前(&fake.読む("gdbus.env"));
        for dropped in [
            "AGENTDASHBOARD_LEAK",
            "CLAUDECODE",
            "ANTHROPIC_API_KEY",
            "VSCODE_IPC_HOOK_CLI",
        ] {
            assert!(
                !names.contains(&dropped.to_string()),
                "{dropped}：{names:?}"
            );
        }
        assert!(names.contains(&"DISPLAY".to_string()), "{names:?}");

        launcher
            .explorer(&Target {
                path: fake.home.clone(),
                kind: TargetKind::Dir,
                class: PathClass::Native,
            })
            .expect("起こせること");
        assert!(
            fake.行("gdbus.args")
                .contains(&"org.freedesktop.FileManager1.ShowFolders".to_string())
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn vscodeは別の枠で待ちつきで起き閉じる合図で待ちが終わる() {
        let fake = 偽の道具::作る(全部の道具, true);
        let launcher = fake.起こし口();
        let target = Target {
            path: fake.home.clone(),
            kind: TargetKind::Dir,
            class: PathClass::Native,
        };
        let mut waiter = launcher
            .vscode(&target, true)
            .expect("起こせること")
            .expect("待ちが返ること");
        tokio::time::timeout(Duration::from_secs(5), async {
            while fake.読む("code.args").is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("偽の code が呼ばれること");

        let code = fake.bin.join("code");
        let expected: Vec<String> = scope_args(&code, vscode_args_wsl(&fake.home, true))
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(fake.行("systemd-run.args"), expected);
        assert_eq!(
            fake.行("code.args"),
            vec!["--wait".to_string(), fake.home.display().to_string()]
        );
        let names = 環境の名前(&fake.読む("code.env"));
        for dropped in [
            "AGENTDASHBOARD_LEAK",
            "CLAUDECODE",
            "ANTHROPIC_API_KEY",
            "VSCODE_IPC_HOOK_CLI",
        ] {
            assert!(
                !names.contains(&dropped.to_string()),
                "{dropped}：{names:?}"
            );
        }
        for kept in [
            "DISPLAY",
            "WAYLAND_DISPLAY",
            "XMODIFIERS",
            "XDG_RUNTIME_DIR",
        ] {
            assert!(names.contains(&kept.to_string()), "{kept}：{names:?}");
        }

        let early = tokio::time::timeout(Duration::from_millis(300), &mut waiter).await;
        assert!(early.is_err(), "閉じる合図の前は待ちが終わらない");
        std::fs::write(fake.log.join("close"), "").unwrap();
        let end = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("閉じる合図で待ちが終わる");
        assert_eq!(end, Ok(()));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn 偽の道具が無ければ使えず押しても断り本物には届かない() {
        let fake = 偽の道具::作る(&[], true);
        let launcher = fake.起こし口();
        let tools = launcher.tools();
        assert!(
            !tools.explorer.available && !tools.vscode.available,
            "{tools:?}"
        );
        assert_eq!(
            tools.explorer.reason.as_deref(),
            Some("画面（デスクトップ）の環境を読めません（busctl が見つかりません）")
        );
        let target = Target {
            path: fake.home.clone(),
            kind: TargetKind::Dir,
            class: PathClass::Native,
        };
        assert!(matches!(
            launcher.explorer(&target),
            Err(OpenError::Unavailable(_))
        ));
        assert!(matches!(
            launcher.vscode(&target, true),
            Err(OpenError::Unavailable(_))
        ));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn 画面のセッションと道具が欠けたら理由を添えて断る() {
        let fake = 偽の道具::作る(&["busctl"], false);
        let tools = fake.起こし口().tools();
        assert_eq!(
            tools,
            Tools::both(ToolState::unavailable(NO_DISPLAY_REASON))
        );

        let fake = 偽の道具::作る(&["busctl"], true);
        let launcher = fake.起こし口();
        let tools = launcher.tools();
        assert_eq!(
            tools.explorer,
            ToolState::unavailable(NO_FILE_MANAGER_REASON)
        );
        assert_eq!(tools.vscode, ToolState::unavailable(NO_LINUX_VSCODE_REASON));
        let target = Target {
            path: fake.home.clone(),
            kind: TargetKind::Dir,
            class: PathClass::Native,
        };
        assert_eq!(
            launcher.vscode(&target, true).err(),
            Some(OpenError::Unavailable(NO_LINUX_VSCODE_REASON.to_string()))
        );

        let fake = 偽の道具::作る(&["busctl", "gdbus", "code"], true);
        let launcher = fake.起こし口();
        assert_eq!(
            launcher.tools().vscode,
            ToolState::unavailable(NO_SYSTEMD_RUN_REASON)
        );
        assert_eq!(
            launcher.vscode(&target, true).err(),
            Some(OpenError::Unavailable(NO_SYSTEMD_RUN_REASON.to_string()))
        );
    }
}
