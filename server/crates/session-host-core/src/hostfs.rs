//! 利用者の PC のフォルダとファイルを読む（イシューグループ_2026_0805_0514 設計§8・§9）。
//!
//! # ここが唯一の読み手
//!
//! **ファイルシステムを読むのはこの crate だけ**（設計§1）。サーバ側（`server-core`）は
//! ローカルモードであっても自分では読まず、`SessionHost` 越しにここへ頼む。片側だけ
//! 近道を作ると「ローカルでは動くのにセルフホストで欠ける」という、経路の違いが原因で
//! テストを増やしても見つからない壊れ方が残る（設計§19）。
//!
//! # 読む口と、書く口は別である
//!
//! かつてここには「**書く口はこの工事では作らない**」と書いてあった。理由は
//! 「書ける口を1つ開けると、ブラウザから利用者の機械へ任意の書き込みができることになり、
//! 鍵のかけ方の議論が丸ごと別物になる」であり、**その懸念はいまも正しい。**
//!
//! `ファイルビュアにエディタ機能を追加` で、その議論をしたうえで口を開けた（設計§3）。
//! **無制限には開けていない**——[`write_file`] は**許可された根の配下だけ**を書く。
//! 読み取りに範囲の制限が無いのに書き込みにはあるのは、**欠陥ではなく意図である**
//! （設計§3-4）。壊せる範囲を、見られる範囲より狭く取っている。
//!
//! **そして上書きだけである。** 作る・消す・移すはしない（設計§11）。それを守って
//! いるのは `tests/hostfs.rs` の構造の検査で、**書く道具の綴りがソースに現れていないか**
//! を見ている。[`write_file`] が使ってよいのは `fs::write` 1つだけである。
//!
//! # 読む口は2つある
//!
//! 全文（[`read_file_within`]。一括で読む線〈`WHOLE_TEXT_BYTES`〉まで。超えたら先頭の窓）と、
//! 位置を指定した窓（[`read_file_range`]）である（`ファイル閲覧の上限を設定から変え、
//! 大きいものは流し読みする` 設計§3）。**どちらも開く前に `checked_meta` で大きさを見る**
//! ——上限を越えて開く道を作らない。
//!
//! # 同期のまま置いてある
//!
//! ファイルの仕事は呼ぶ側が `spawn_blocking` へ逃がす（`link.rs`）。ここを `async` に
//! しても中で待つのは同じで、**呼ぶ側がどのランタイムに居るかを決めつける**ことになる。

use protocol::a2s::HostFailure;
use protocol::fs::{
    DirEntry, DirListing, EntryKind, EntryRef, FILE_VIEW_LIMIT_MAX, FileBlob, FileChunk,
    FileContent, FileKind, FileRange, FolderHit, FolderSearchResult, MAX_BLOB_BYTES, MAX_ENTRIES,
    MAX_LISTING_BYTES, RANGE_MAX_BYTES, WHOLE_TEXT_BYTES, WINDOW_BYTES, WrittenFile, human_bytes,
    kind_of, media_type_of,
};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// 応えられなかったときの中身。そのまま `HostReply::Failed` になる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostFsError {
    pub reason: HostFailure,
    /// 人が読む説明。**画面へそのまま出る**ので、利用者が次に何をすればよいか分かる文にする
    pub detail: String,
}

impl HostFsError {
    pub(crate) fn new(reason: HostFailure, detail: impl Into<String>) -> Self {
        Self {
            reason,
            detail: detail.into(),
        }
    }

    /// `std::io::Error` を、利用者が直せる理由へ翻訳する。
    ///
    /// **まとめて「読めません」にしない**（設計§8）。権限が無いのか消えているのかは
    /// どちらも利用者が直せるものなので、混ぜると直しようが無くなる。
    pub(crate) fn from_io(err: &std::io::Error, path: &Path) -> Self {
        let reason = match err.kind() {
            std::io::ErrorKind::NotFound => HostFailure::NotFound,
            std::io::ErrorKind::PermissionDenied => HostFailure::Denied,
            _ => HostFailure::Unsupported,
        };
        Self::new(reason, format!("{} を開けません（{err}）", path.display()))
    }
}

/// 1件あたりの、名前を除いた見積もり（設計§23-2 の実測が1件60バイト前後）。
///
/// 大きさの上限を掛けるのに使う。**正確な JSON の長さを作ってから測らない**——
/// 作ってから捨てるのは、上限を置いた意味（大きいものを作らない）を失う。
const ENTRY_OVERHEAD_BYTES: usize = 60;

/// 「始まりの場所」＝この PC のホーム（設計§26-2）。
///
/// **ホームを知っているのは PC 側だけ**なので、サーバから `~` を送ってもらう道は無い。
/// 環境変数が無い環境（サービスとして起こした場合など）ではルートに落とす——
/// 辿る起点が消えるより、辿れるがそっけない起点があるほうがよい。
pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// 一覧の起点を決める（設計§26-2・§13）。
///
/// 3つのことを1か所でやる。
///
/// 1. **省略されたらホーム**（§26-2）
/// 2. **Windows 側から貼ったパスを読み替える**（`\` 区切り・`\\wsl.localhost\...`・
///    `C:\...`・引用符付き）
/// 3. **カードと同じ規則で正規化する**（末尾の `/`・途中のリンクを落とす）
///
/// 2 と 3 が要るのは、**追加の入口が2つある**ためである（§13）。打ち込む道と辿る道が
/// 別の値を指すと、同じフォルダなのに打ち方の違いで枠とカードが別の箱に割れる。
/// 読み替えそのものは `session::cwd` が持っているので、ここでは**呼ぶだけ**——
/// 解釈の並べ方を2箇所に書くと、片方だけ直したときに食い違う。
///
/// 3 の相手は `session::spawn_with`（カードの `project` を作る側）で、あちらも
/// `canonicalize` を通している。**片方だけ通すと、末尾に `/` を付けて足した枠が
/// カードと別の箱になる**——フォルダのコピーは `/` を付ける仕様なので、貼って
/// 足すだけで踏める。
///
/// 当たらなければ**入力をそのまま返す**。存在しないパスでも枠は足せる必要があり
/// （§17。寝ている PC のぶん）、断るかどうかは呼んだ先の仕事になる。
pub fn resolve_start(path: Option<&str>) -> PathBuf {
    let found = match path {
        None => home(),
        Some(path) => match crate::session::cwd::resolve(path) {
            crate::session::cwd::Resolution::Found(found) => found,
            _ => PathBuf::from(path),
        },
    };
    found.canonicalize().unwrap_or(found)
}

/// 起点を決めてから一覧する（設計§26-2・§8）。
///
/// **この2つを離さない。** 解決はファイルシステムに触る（候補ごとに `is_dir()` を
/// 叩き、正規化もする）ので、呼ぶ側が逃がした先の外で解決すると、逃がした意味が
/// その手前で薄まる。1本にしておけば、次に呼ぶ実装が解決を忘れる余地も無い。
pub fn list_dir_from(start: Option<&str>) -> Result<DirListing, HostFsError> {
    list_dir(&resolve_start(start))
}

/// 並べ替えるまでの1件。
///
/// `is_project` をまだ持たないのは、**その判定に1件ずつ stat が要る**ため。
/// 打ち切りで捨てる分にまで打つと、遅いマウントでは時間切れに近づく（設計§8）。
struct Found {
    name: String,
    kind: EntryKind,
}

/// フォルダ1つの中身を返す（設計§8）。
///
/// **リンクは辿らない。** 追いかけると輪を作られたときに止まらなくなるので、
/// 在ることだけを示す。ただしこれは**一覧の中の1件**についての決まりで、
/// 問われたパスそのものには当てはまらない（下記）。
pub fn list_dir(path: &Path) -> Result<DirListing, HostFsError> {
    // 「無い」と「ファイルだった」を先に分ける。`read_dir` はどちらも同じ顔で失敗する。
    //
    // **辿る側（`metadata`）で見る。** ここで `symlink_metadata` を使うと、
    // PJT のルートがリンクの人は一覧そのものを開けない——`read_dir` はリンクを
    // 辿るので、詰まるのはこの手前の判定だけになる
    let meta = std::fs::metadata(path).map_err(|err| HostFsError::from_io(&err, path))?;
    if !meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::NotDirectory,
            format!("{} はフォルダではありません", path.display()),
        ));
    }

    let reader = std::fs::read_dir(path).map_err(|err| HostFsError::from_io(&err, path))?;

    // **先に全件を集める。** 打ち切ってから並べると、返るのは
    // 「`read_dir` が先に返した任意の切れ端」になり、下の並びの約束が
    // いちばん必要な場面（件数が多くて辿りにくいフォルダ）でだけ効かない
    let mut all: Vec<Found> = Vec::new();

    for found in reader {
        let found = match found {
            Ok(found) => found,
            // 1件読めなくても一覧そのものは返す。**そこで諦めると、読めるものまで見えなくなる**
            Err(err) => {
                tracing::debug!("フォルダの1件を読めません（{err}）");
                continue;
            }
        };

        let name = found.file_name().to_string_lossy().into_owned();

        // **リンクかどうかを先に見る。** `metadata()` は辿ってしまうので、
        // リンク先がフォルダだと「フォルダ」として出てしまう
        let kind = match found.file_type() {
            Ok(file_type) if file_type.is_symlink() => EntryKind::Symlink,
            Ok(file_type) if file_type.is_dir() => EntryKind::Dir,
            Ok(_) => EntryKind::File,
            Err(err) => {
                tracing::debug!("{name} の種別を読めません（{err}）");
                continue;
            }
        };

        all.push(Found { name, kind });
    }

    // **ディレクトリが先、その他が後。** 各群の中は名前の昇順で、大文字小文字を区別しない。
    // 辿るのが目的なので、開けるものが上に集まっているほうが速い（設計§8）
    all.sort_by(|a, b| {
        let group = |kind: EntryKind| u8::from(!matches!(kind, EntryKind::Dir));
        group(a.kind)
            .cmp(&group(b.kind))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            // 大文字小文字だけが違う2件で並びが揺れないよう、最後に元の名前で決める
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut entries: Vec<DirEntry> = Vec::new();
    let mut truncated = false;
    let mut bytes = 0usize;

    for Found { name, kind } in all {
        // **二重の上限**（設計§23-2）。件数だけでは、名前が極端に長いフォルダを縛れない
        bytes += name.len() + ENTRY_OVERHEAD_BYTES;
        if entries.len() >= MAX_ENTRIES || bytes > MAX_LISTING_BYTES {
            truncated = true;
            break;
        }

        // `.git` を持つのはフォルダだけ。リンクには付けない（辿らないと分からないため）
        let is_project = matches!(kind, EntryKind::Dir) && path.join(&name).join(".git").exists();

        entries.push(DirEntry {
            name,
            kind,
            is_project,
            writable: false,
        });
    }

    Ok(DirListing {
        path: path.display().to_string(),
        entries,
        truncated,
        writable: false,
    })
}

/// フォルダ探しで、中へ入らず候補にも出さない名前。**依存物・ビルドの出力・道具の置き場**で、
/// 数が桁違いに多く、利用者が PJT として選ぶものではない。
const SEARCH_SKIP_NAMES: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    ".npm",
    ".pnpm-store",
    ".yarn",
    ".gradle",
    ".m2",
    ".rustup",
    ".cargo",
    "snap",
    ".Trash",
    "site-packages",
    ".mypy_cache",
    ".pytest_cache",
    ".tox",
    ".next",
    ".nuxt",
    "AppData",
];

/// 返す件数の上限。
const SEARCH_MAX_HITS: usize = 200;

/// フォルダ探しの打ち切りの線。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchLimits {
    /// 探し始めた場所から何段目のフォルダまで候補にするか
    pub max_depth: usize,
    /// 中身を読むフォルダの合計
    pub max_visited: usize,
    /// かかってよい時間
    pub max_time: std::time::Duration,
}

impl Default for SearchLimits {
    fn default() -> Self {
        Self {
            max_depth: 6,
            max_visited: 60_000,
            max_time: std::time::Duration::from_secs(2),
        }
    }
}

/// 当たりの強さ。小さいほど上。`needle` は小文字にしてあること。
fn search_rank(lower_name: &str, needle: &str) -> Option<u8> {
    if lower_name == needle {
        return Some(0);
    }
    if lower_name.starts_with(needle) {
        return Some(1);
    }
    if lower_name.contains(needle) {
        return Some(2);
    }
    let mut wanted = needle.chars().peekable();
    for c in lower_name.chars() {
        if wanted.peek() == Some(&c) {
            wanted.next();
        }
    }
    if wanted.peek().is_none() {
        Some(3)
    } else {
        None
    }
}

/// `start` の下のフォルダを、名前で探す（PJT 追加シートの「フォルダを探す」）。
///
/// 当て方は、検索語が**フォルダ名**（末尾の名前）に、大文字小文字を区別せず**字の順番どおり**
/// に現れること（画面の `fuzzyScore` と同じ規則。続いていなくてよい）。並びは、名前が同じ ＞
/// 名前が検索語で始まる ＞ 続けて含む ＞ 順番どおりに含むだけ、の順で、同じ段では浅い方が先、
/// 次にパスの辞書順。上位 200 件を返す。
///
/// 幅優先で、**リンクはたどらない**・読めないフォルダは黙って飛ばす。`SEARCH_SKIP_NAMES` の
/// 名前は候補にも出さず中へも入らない。隠しフォルダは出す。数か時間の上限で打ち切ったら
/// `truncated` を立てる。**探し始める場所は呼ぶ側が渡す**（本番はホーム）。
pub fn search_folders(start: &Path, query: &str) -> Result<FolderSearchResult, HostFsError> {
    search_folders_within(start, query, &SearchLimits::default())
}

/// [`search_folders`] の、打ち切りの線を引数で受ける版。
pub fn search_folders_within(
    start: &Path,
    query: &str,
    limits: &SearchLimits,
) -> Result<FolderSearchResult, HostFsError> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(FolderSearchResult {
            hits: Vec::new(),
            truncated: false,
        });
    }

    let began = std::time::Instant::now();
    let mut queue: std::collections::VecDeque<(PathBuf, usize)> = std::collections::VecDeque::new();
    queue.push_back((start.to_path_buf(), 0));
    let mut found: Vec<(u8, usize, PathBuf)> = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;

    while let Some((dir, depth)) = queue.pop_front() {
        if visited >= limits.max_visited || began.elapsed() >= limits.max_time {
            truncated = true;
            break;
        }
        visited += 1;
        let Ok(reader) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in reader.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if SEARCH_SKIP_NAMES.contains(&name.as_str()) {
                continue;
            }
            let child_depth = depth + 1;
            let path = entry.path();
            if let Some(rank) = search_rank(&name.to_lowercase(), &needle) {
                found.push((rank, child_depth, path.clone()));
            }
            // 隠しフォルダ自身は候補に出すが、中は道具の置き場所なので探さない
            if child_depth < limits.max_depth && !name.starts_with('.') {
                queue.push_back((path, child_depth));
            }
        }
    }

    found.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.as_os_str().cmp(b.2.as_os_str()))
    });
    found.truncate(SEARCH_MAX_HITS);
    let hits = found
        .into_iter()
        .map(|(_, _, path)| FolderHit {
            is_project: path.join(".git").exists(),
            path: path.display().to_string(),
        })
        .collect();
    Ok(FolderSearchResult { hits, truncated })
}

/// ファイル1つを**バイト列で**返す（`ファイル閲覧で画像とHTMLも表示する` 設計§3-2）。
///
/// # `read_file` とどう違うのか
///
/// あちらは「テキストだけ」を契約にしていて、UTF-8 として読めないものを断る。
/// ここは**断らずに運ぶ**代わりに、**生で返してよいと決めた種別だけ**を相手にする
/// （表は `protocol::fs` に1つ。設計§2-2）。
///
/// # 中身は検めない
///
/// 拡張子が `.png` で中身が違っていても、そのまま返す。**壊れていることに気づけるのは
/// 描く側**なので、そこで言う（設計§7-2）。ここで中身を見に行くと、
/// 「読めない」と「壊れている」が同じ断りに潰れる。
pub fn read_blob(path: &Path) -> Result<FileBlob, HostFsError> {
    read_blob_within(path, MAX_BLOB_BYTES)
}

/// [`read_blob`] の、上限を引数で受ける版。
///
/// サーバを介す道（`link.rs`）は、天井（`MAX_BLOB_BYTES`）ではなく線の上限
/// （`WIRE_BLOB_MAX_BYTES`）で断る——天井のまま載せると 16 MiB のフレームを超えて
/// 接続が切れる。ローカルの道は [`read_blob`]（天井）のまま。
pub fn read_blob_within(path: &Path, limit: u64) -> Result<FileBlob, HostFsError> {
    let shown = path.display().to_string();

    // **種別を先に見る。** ここは画像専用の道なので、大きさを測るまでもなく相手ではない。
    //
    // **媒体型の有無で見ない**（`ファイルの中身に掛けた隔離を、script の1段だけ解く`
    // 設計§5-2）。あちらは表に無いものにも `text/plain` を返すようになったので、
    // 門として使うと**テキストが画像の道へ入り込む**
    if kind_of(&shown) != FileKind::Image {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} は画像ではないので、バイト列では返せません"),
        ));
    }
    let media_type = media_type_of(&shown);

    // **判定と読み取りが同じものを見る。** 下の `fs::read` はリンクを辿るので、
    // ここで `symlink_metadata`（辿らない側）を使うと、リンク1本で上限をすり抜けられる
    let meta = std::fs::metadata(path).map_err(|err| HostFsError::from_io(&err, path))?;
    if meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} はフォルダなので中身を読めません"),
        ));
    }

    // **開く前に大きさで断る。** 読んでから捨てるのでは、上限を置いた意味が無い
    let bytes = meta.len();
    if bytes > limit {
        let mut detail =
            format!("{shown} は {bytes} バイトで、上限の {limit} バイトを超えています");
        if limit == protocol::fs::WIRE_BLOB_MAX_BYTES {
            detail.push_str(&format!(
                "。サーバを介すと、PC とやり取りできる画像は1枚 {} までです",
                protocol::fs::limit_label(limit)
            ));
        }
        return Err(HostFsError::new(HostFailure::TooLarge, detail));
    }

    let data = std::fs::read(path).map_err(|err| {
        let failure = HostFsError::from_io(&err, path);
        tracing::warn!(path = %shown, bytes, reason = ?failure.reason, "ファイルをバイト列で読めません");
        failure
    })?;

    Ok(FileBlob {
        path: shown,
        media_type: media_type.to_string(),
        bytes,
        data,
    })
}

/// **ホームからの相対を、起点から組み立てる。** 当たらなければそのまま返す。
///
/// **これは記号の特別扱いではない。** 足しているのは「**ホームを起点にする道**」であって、
/// `~` という綴りに意味を持たせているのではない——[`resolve_start`] が引数を省いたときに
/// 既にやっていることを、読む口からも使えるようにしただけである。
///
/// **規則を2箇所に書かない。** ホームの決め方は [`resolve_start`] が既に持っているので
/// **呼ぶだけ**にする（[`list_dir_from`] が `cwd::resolve` を呼ぶだけにしてあるのと同じ）。
fn resolve_read_path(path: &str) -> PathBuf {
    if path == "~" {
        return resolve_start(None);
    }
    match path.strip_prefix("~/") {
        Some(rel) => resolve_start(None).join(rel),
        None => PathBuf::from(path),
    }
}

/// **`~/` で始まるならホームから**ファイル1つを読む（`statusコマンド相当の情報を画面から
/// 見えるようにする` 設計「引きの経路（Stats）」）。
///
/// **ホームを知っているのは PC 側だけ**（[`home`] の doc）なので、ブラウザが絶対パスを
/// 組んで渡す道は無い。**展開はここでやる。**
///
/// # 書く側には効かせない
///
/// [`write_file`] からは呼ばない。書く口はサーバの入口が**字句**で照合し、PC 側が
/// `canonicalize` した**実体**でもう一度確かめる形になっている（`server-core` の
/// `hosts::api_write_file` の doc。規則は `protocol::path::is_writable` の1つで、
/// 確かめる場所が2つ）。**ここで展開すると「照合した文字列」と「開いた対象」がずれる**
/// ——サーバが `~/notes/x.md` を見て許し、PC が `/home/u/notes/x.md` を書く形になる。
///
/// **読む口（`hosts::api_file`）には照合が無い**ので、読む側だけなら前提を壊さない。
/// 【実測 2026-09-13】`api_file` は `read_file` を呼ぶだけで、`writable_roots` を見ない。
pub fn read_file_from(path: &str) -> Result<FileContent, HostFsError> {
    read_file(&resolve_read_path(path))
}

/// ファイル1つの中身を返す（設計§9）。
///
/// **いままでどおり 3 MiB で断る。** 上限＝一括で読む線なので、先頭の窓だけを返すことは
/// 起きない。既存の呼び手と試験のために意味を変えない（`ファイル閲覧の上限を設定から変え、
/// 大きいものは流し読みする` 設計§3-1。エージェントの仮置き）。上限を渡して読むのは
/// [`read_file_within`]。
pub fn read_file(path: &Path) -> Result<FileContent, HostFsError> {
    read_file_within(path, WHOLE_TEXT_BYTES)
}

/// **`~/` で始まるならホームから**、上限を渡してファイル1つを読む（設計§3-1）。
///
/// 展開の決まりは [`read_file_from`] と同じ。
pub fn read_file_from_within(path: &str, limit: u64) -> Result<FileContent, HostFsError> {
    read_file_within(&resolve_read_path(path), limit)
}

/// 開く前に見る——フォルダか・大きさ（設計§3-1）。**テキストを読む口は全部ここを通る。**
///
/// 判定を1か所にしてあるので、全文読みと窓読みのどちらからでも、上限を越えて開くことは
/// 無い。上限は渡された値と PC 自身の天井（[`FILE_VIEW_LIMIT_MAX`]）の小さい方。
fn checked_meta(path: &Path, limit: u64) -> Result<(std::fs::Metadata, u64), HostFsError> {
    // **判定と読み取りが同じものを見る。** 読む側（`fs::read`・`File::open`）はリンクを
    // 辿るので、ここで `symlink_metadata`（辿らない側）を使うと、リンクの大きさ＝数十
    // バイトで上限を判定してしまい、**リンク1本で上限をすり抜けられる**
    let meta = std::fs::metadata(path).map_err(|err| HostFsError::from_io(&err, path))?;
    if meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} はフォルダなので中身を読めません", path.display()),
        ));
    }

    // **開く前に大きさで断る。** 読んでから捨てるのでは、上限を置いた意味が無い
    let effective = limit.min(FILE_VIEW_LIMIT_MAX);
    let bytes = meta.len();
    if bytes > effective {
        return Err(HostFsError::new(
            HostFailure::TooLarge,
            format!(
                "{} は {}（{bytes} バイト）で、上限の {}（{effective} バイト）を超えています",
                path.display(),
                human_bytes(bytes),
                human_bytes(effective)
            ),
        ));
    }
    Ok((meta, bytes))
}

/// 上限を渡してファイル1つの中身を返す（設計§3-1）。
///
/// - 上限（と PC 自身の天井）を超えていたら、**開く前に**断る
/// - 一括で読む線（[`WHOLE_TEXT_BYTES`]）以下なら、全文を返す（いままでの読み方）
/// - それより大きければ、先頭の窓（[`WINDOW_BYTES`]）だけを返して `truncated: true`。
///   続きは [`read_file_range`] で読む。全文を読めないので `writable` は立てない
///
/// **テキストだけ。** 文字コードの推定はしない——外したときに文字化けした嘘を
/// 表示することになる。
pub fn read_file_within(path: &Path, limit: u64) -> Result<FileContent, HostFsError> {
    let (meta, bytes) = checked_meta(path, limit)?;

    if bytes > WHOLE_TEXT_BYTES {
        // `bytes` と `stamp` は窓の側から取る——同じ metadata から取ったものを組で返し、
        // 食い違わせない
        let chunk = read_file_range(
            path,
            FileRange {
                offset: 0,
                length: WINDOW_BYTES,
                align_line: false,
            },
            limit,
        )?;
        return Ok(FileContent {
            path: chunk.path,
            text: chunk.text,
            truncated: true,
            bytes: chunk.bytes,
            stamp: chunk.stamp,
            writable: false,
        });
    }

    // **大きさを見た分だけ読む。** 見てから読むまでの間にファイルが育っても（ログの追記や
    // 大きいファイルへの差し替え）、一括で読む線を超えて抱え込まない
    let mut raw = Vec::with_capacity(usize::try_from(bytes).unwrap_or(0));
    std::fs::File::open(path)
        .and_then(|file| file.take(bytes).read_to_end(&mut raw))
        .map_err(|err| HostFsError::from_io(&err, path))?;

    // NUL を含むならバイナリ。テキストとして出すと画面が壊れる
    if raw.contains(&0) {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} はテキストではありません", path.display()),
        ));
    }

    let text = String::from_utf8(raw).map_err(|_| {
        HostFsError::new(
            HostFailure::Unsupported,
            format!("{} は UTF-8 として読めません", path.display()),
        )
    })?;

    Ok(FileContent {
        path: path.display().to_string(),
        text,
        // 一括で読む線の内側なので全文。**上限超えと意味を混ぜない**（設計§9）
        truncated: false,
        bytes,
        // 読んだ時点の印。**保存のときにこれを持ってきてもらう**（設計§8-3）
        stamp: stamp_of(&meta),
        // **ここでは決めない**（設計§8）。書いてよい根は「設定の根＋その口座で引ける
        // プロジェクト全部」で、**後者を知っているのはサーバだけ**である。PC は自分が
        // どの口座に見えているかを知らないので、**決める場所を2つにしない**ために
        // 倒したまま返し、サーバが上書きする。
        writable: false,
    })
}

/// **`~/` で始まるならホームから**、位置を指定して窓1つを読む（設計§3-1）。
pub fn read_file_range_from(
    path: &str,
    range: FileRange,
    limit: u64,
) -> Result<FileChunk, HostFsError> {
    read_file_range(&resolve_read_path(path), range, limit)
}

/// 位置を指定して窓1つを読む（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする`
/// 設計§3-1）。
///
/// - **窓読みでも設定の上限を越えさせない**（[`checked_meta`] を通る）
/// - 長さは 1 以上で受け、[`RANGE_MAX_BYTES`] で切り詰め、**頼んだ終わりで止める**。終わりの
///   寄せで1字も入らないときだけ1字ぶん読み足す（`end` から頼み続けて空のまま進まない形を
///   作らない）。行頭への寄せで空になったときは空で返す（画面が寄せずに頼み直す）。
///   長さを 4 へ広げると、先頭近くで前へ読み足す窓の終わりが今の先頭を越え、継ぎ目が合わない
///   （コードレビュー対応 2026-11-23 対応4）
/// - 読むのは窓ぶんだけ。ファイル全体は読まない
/// - 開始と終わりを UTF-8 の文字の境目へ寄せる。**次の窓を `end` から頼めば、継ぎ目に
///   欠けも重なりも出ない**。行の途中で切れるのは許す（継げば元に戻る）
/// - `align_line` なら、最初の改行の直後へ寄せる（位置へ飛ぶとき、行頭から見せるため）
/// - NUL と UTF-8 の検査は窓ごと。断り文に位置を入れる（画面が「ここから先は読めない」を
///   その位置に出すため）
/// - 末尾の先（`offset >= bytes`）は空の窓を返し、**断らない**（末尾へ飛んだ直後の
///   「続き」が日常的に当たるため）
///
/// ログは出さない（窓ごとに回るため。断りはサーバが出す。設計§11）。
pub fn read_file_range(
    path: &Path,
    range: FileRange,
    limit: u64,
) -> Result<FileChunk, HostFsError> {
    let (meta, bytes) = checked_meta(path, limit)?;
    let stamp = stamp_of(&meta);
    let shown = path.display().to_string();
    let length = range.length.clamp(1, RANGE_MAX_BYTES);

    if range.offset >= bytes {
        return Ok(FileChunk {
            path: shown,
            start: bytes,
            end: bytes,
            bytes,
            text: String::new(),
            stamp,
            at_line_start: false,
        });
    }

    let mut file = std::fs::File::open(path).map_err(|err| HostFsError::from_io(&err, path))?;
    // 行頭へ寄せるとき、頼まれた位置が**もう行頭**（直前が改行）なら寄せない。寄せると、
    // その位置から始まる1行をまるごと飛ばしてしまう
    let already_line_start = if range.align_line && range.offset > 0 {
        file.seek(SeekFrom::Start(range.offset - 1))
            .map_err(|err| HostFsError::from_io(&err, path))?;
        let mut before = [0u8; 1];
        file.read_exact(&mut before)
            .map_err(|err| HostFsError::from_io(&err, path))?;
        before[0] == b'\n'
    } else {
        false
    };
    file.seek(SeekFrom::Start(range.offset))
        .map_err(|err| HostFsError::from_io(&err, path))?;
    // 頼んだ長さに、字1つを入れきるための予備（続きのバイトの飛ばし3＋字1つの4）を足して読む
    let want = (length + 7).min(bytes - range.offset);
    let cut = usize::try_from(length).unwrap_or(usize::MAX);
    let mut buf = Vec::with_capacity(usize::try_from(want).unwrap_or(0));
    (&mut file)
        .take(want)
        .read_to_end(&mut buf)
        .map_err(|err| HostFsError::from_io(&err, path))?;

    // 先頭を寄せる：途中から頼まれたら、字の続きのバイト（0b10xx_xxxx）を最大3つ飛ばす
    let mut head = 0usize;
    if range.offset > 0 {
        while head < buf.len() && head < 3 && buf[head] & 0xC0 == 0x80 {
            head += 1;
        }
    }
    let cut = cut.min(buf.len());
    let mut at_line_start = range.offset == 0 || already_line_start;
    let mut aligned = false;
    if range.align_line && range.offset > 0 && !already_line_start && head < cut {
        if let Some(pos) = buf[head..cut].iter().position(|&b| b == b'\n') {
            head += pos + 1;
            at_line_start = true;
            aligned = true;
        }
    }

    // 終わりを寄せる：ファイルの最後でなければ、頼んだ終わりの手前の欠けた字を切り落とす
    let at_eof = range.offset + cut as u64 >= bytes;
    let tail = if at_eof {
        cut
    } else {
        complete_prefix_len(&buf[..cut])
    };
    let mut tail = tail.max(head);
    // 終わりの寄せで1字も入らなかったときだけ、予備から字1つぶん延ばす。行頭への寄せで
    // 空になったときは延ばさない（延ばすと終わりが今の先頭を越え、継ぎ目が合わない）
    if tail == head && !at_eof && !aligned {
        if let Some(need) = buf.get(head).and_then(|&lead| utf8_len(lead)) {
            if head + need <= buf.len() {
                tail = head + need;
            }
        }
    }

    let slice = &buf[head..tail];
    let start = range.offset + head as u64;
    let end = range.offset + tail as u64;

    // NUL を含むならバイナリ。テキストとして出すと画面が壊れる
    if slice.contains(&0) {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} の {start} バイト目からはテキストではありません"),
        ));
    }
    let text = String::from_utf8(slice.to_vec()).map_err(|_| {
        HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} の {start} バイト目からは UTF-8 として読めません"),
        )
    })?;

    Ok(FileChunk {
        path: shown,
        start,
        end,
        bytes,
        text,
        stamp,
        at_line_start,
    })
}

/// UTF-8 の字の先頭バイトが示す字の長さ。先頭バイトとして読めなければ `None`。
fn utf8_len(lead: u8) -> Option<usize> {
    match lead {
        0x00..=0x7F => Some(1),
        0xC0..=0xDF => Some(2),
        0xE0..=0xEF => Some(3),
        0xF0..=0xF7 => Some(4),
        _ => None,
    }
}

/// 末尾の欠けた字を除いた長さ（設計§3-1）。
///
/// 末尾から続きのバイトを最大3つ戻って字の先頭バイトを見つけ、その先頭バイトが示す長さに
/// 足りなければ、先頭バイトの位置で切る。先頭バイトとして読めない（壊れている）なら
/// 切らずに返し、UTF-8 の検査に任せる。
fn complete_prefix_len(buf: &[u8]) -> usize {
    let len = buf.len();
    let mut lead = len;
    let mut back = 0;
    while lead > 0 && back < 4 {
        lead -= 1;
        back += 1;
        if buf[lead] & 0xC0 != 0x80 {
            let need = match buf[lead] {
                b if b & 0x80 == 0x00 => 1,
                b if b & 0xE0 == 0xC0 => 2,
                b if b & 0xF0 == 0xE0 => 3,
                b if b & 0xF8 == 0xF0 => 4,
                _ => return len,
            };
            return if lead + need > len { lead } else { len };
        }
    }
    len
}

/// 読んだ時点と書く直前を突き合わせるための印（設計§8-3）。
///
/// # 形式を知るのはここだけである
///
/// `<バイト数>-<更新時刻のナノ秒>`。**サーバも画面も解釈しない**——受け取ってそのまま
/// 返すだけなので、形式を変えてもこの関数の外は1行も直らない。だから `protocol` 側へ
/// 組み立てを置いていない（置くと「解釈してよい」と読まれ、形式を知る場所が増える）。
///
/// # 中身の要約を混ぜていない
///
/// 混ぜれば取りこぼしは減るが、**保存のたびに古い中身を丸ごと読み直す**ことになる——
/// 書くときは本来読まない。上限は 3 MiB あるので安くない。
///
/// **したがってこの印は完全ではない。** 同じ大きさで、かつ更新時刻の粒度の内側に収まる
/// 書き換えは原理的に抜ける。塞ぎたくなったら要約を混ぜる道がある。
///
/// # 時刻は丸めない
///
/// OS が返す精度をそのまま使う。丸めると盲点が広がるだけで、得るものが無い。更新時刻を
/// 持たない環境では大きさだけの印になり、**守りは弱くなるが壊れはしない。**
fn stamp_of(meta: &std::fs::Metadata) -> String {
    let nanos = meta
        .modified()
        .ok()
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", meta.len())
}

/// ファイル1つを書き戻す（`ファイルビュアにエディタ機能を追加` 設計§2）。
///
/// # 上書きだけである
///
/// **作らない・消さない・移さない**（設計§11）。存在しないパスは断る——作る口は
/// `フォルダとファイルを追加できるようにしてほしい` の担当で、そちらが乗るときに
/// **同じ照合を通す**。
///
/// # 確かめる順序に意味がある
///
/// 実体 → 許可された根 → 印、の順に見る。**根を先に確かめる**のは、許可されていない
/// 場所のファイルについて「印が違います」と教えると、**そこに何があるかを漏らす**ため。
///
/// # 規則は1つ、確かめる場所が2つ
///
/// サーバは**字句**で、ここは **`canonicalize` した実体**で確かめる（設計§3-1）。
/// どちらも [`protocol::path::is_writable`] を呼ぶ。**二重実装ではない**——同じ規則へ
/// 渡す材料が違うだけである。リンクを辿った先が根の外に在る形は、ここでしか塞げない。
pub fn write_file(
    path: &Path,
    text: &str,
    stamp: &str,
    roots: &[String],
) -> Result<WrittenFile, HostFsError> {
    // **印の無い要求は断る**（設計§8-3）。省けば上書きできる道を残すと、競合の検知は
    // 「印を付けた人だけが守られる」ものになる
    if stamp.is_empty() {
        return Err(HostFsError::new(
            HostFailure::Conflict,
            format!("{} を書くには、読んだ時点の印が要ります", path.display()),
        ));
    }

    // **実体で確かめる。** `..` もリンクもここで畳まれる。`fs::write` はリンクを辿るので、
    // **辿った先が根の内側か**を見ないとリンク1本で外へ抜けられる
    let actual = std::fs::canonicalize(path).map_err(|err| HostFsError::from_io(&err, path))?;
    let shown = actual.display().to_string();

    if !protocol::path::is_writable(roots, &shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{shown} は、書き込みを許可された場所の外です"),
        ));
    }

    let meta = std::fs::metadata(&actual).map_err(|err| HostFsError::from_io(&err, &actual))?;
    if meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} はフォルダなので書き戻せません"),
        ));
    }

    // **全文を読めないものは書き戻さない**（`ファイル閲覧の上限を設定から変え、大きいものは
    // 流し読みする` 設計§3-1）。一括で読む線を超えたファイルは画面に先頭の窓しか届かない
    // ので、書き戻すと残りが消える
    let bytes = meta.len();
    if bytes > WHOLE_TEXT_BYTES {
        return Err(HostFsError::new(
            HostFailure::TooLarge,
            format!(
                "{shown} は {}（{bytes} バイト）で、書き戻せる大きさの {} を超えています（全文を読めないものは書き戻せません）",
                human_bytes(bytes),
                human_bytes(WHOLE_TEXT_BYTES)
            ),
        ));
    }

    // **書く直前にもう一度取って照合する**（設計§8-3）。読んでから保存するまでに別の
    // セッションの claude が同じファイルを書き換えているのは、この道具では日常である
    let now = stamp_of(&meta);
    if now != stamp {
        return Err(HostFsError::new(
            HostFailure::Conflict,
            format!("{shown} は、読んだあとに他所で書き換えられています"),
        ));
    }

    // 読む側が NUL を断っているので、書く側でも断る。**画面からは入らないが CLI からは入る**
    if text.as_bytes().contains(&0) {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{shown} へ NUL を含む中身は書けません"),
        ));
    }

    // **文字コードは推定も変換もしない**（設計§9）。読めたものをそのまま書き戻す
    std::fs::write(&actual, text).map_err(|err| HostFsError::from_io(&err, &actual))?;

    // **書いたあとの印を返す。** 返さないと、2回目の保存が必ず断られる
    let after = std::fs::metadata(&actual).map_err(|err| HostFsError::from_io(&err, &actual))?;
    Ok(WrittenFile {
        path: shown,
        bytes: after.len(),
        stamp: stamp_of(&after),
    })
}

/// フォルダかファイルを1つ**作る**
/// （`フォルダとファイルを追加できるようにしてほしい` 設計§7-1）。
///
/// # 作るだけで、消さない・動かさない
///
/// [`write_file`] と同じく、ここが開けるのは**許可された根の配下だけ**である。
/// 既に在る名前は**上書きせずに断る**——`create_dir`／`create_new` は原子的なので、
/// 「先に見てから作る」形にしない（見てから作るまでの間に、別のプロセスが作れる）。
///
/// # 名前はここでも検める
///
/// サーバも名前を検めるが、**PC 側の入口でも呼ぶ**。画面の検証に頼ると、CLI や
/// 古い画面から抜け道ができる。
pub fn create_entry(
    parent: &Path,
    name: &str,
    kind: EntryKind,
    roots: &[String],
) -> Result<EntryRef, HostFsError> {
    let name = protocol::name::check_name(name)
        .map_err(|problem| HostFsError::new(HostFailure::InvalidName, problem.detail()))?;
    if kind == EntryKind::Symlink {
        return Err(HostFsError::new(
            HostFailure::InvalidName,
            "リンクは作れません",
        ));
    }

    // **実体で確かめる。** `..` もリンクもここで畳まれる
    let actual = std::fs::canonicalize(parent).map_err(|err| HostFsError::from_io(&err, parent))?;
    let shown = actual.display().to_string();
    if !protocol::path::is_writable(roots, &shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{shown} は、書き込みを許可された場所の外です"),
        ));
    }

    let meta = std::fs::metadata(&actual).map_err(|err| HostFsError::from_io(&err, &actual))?;
    if !meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::NotDirectory,
            format!("{shown} はフォルダではありません"),
        ));
    }

    let target = actual.join(&name);
    let made: std::io::Result<()> = match kind {
        EntryKind::Dir => std::fs::create_dir(&target),
        // **空で作る。** 中身の編集はこのイシューの担当外である
        EntryKind::File => std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map(|_| ()),
        // 上で断ってあるが、列挙なので書いておく
        EntryKind::Symlink => unreachable!("Symlink は上で断る"),
    };
    made.map_err(|err| creation_error(&err, &target))?;

    // **返す綴りは呼び出し側のもの**（設計§7-1）。`target` は `canonicalize` した
    // 実体なので、親がリンクの綴りだと画面が持つパスと食い違う。画面は返ってきた
    // パスでタブや選択を付け替えるため、**実体を返すと「いま開いている」の印が外れる**。
    Ok(EntryRef {
        path: protocol::path::join(&parent.display().to_string(), &name),
        kind,
    })
}

/// フォルダかファイルの**名前を変える**
/// （`フォルダとファイルを追加できるようにしてほしい` 設計§7-2）。
///
/// # 上書きしない
///
/// Unix の `rename` は**移動先が在ると黙って置き換える**。先に宛先を見て、
/// 在れば断る。ただし**大小文字だけの変更**（`README` → `readme`）は、大小を区別しない
/// ファイルシステムで「移動先が同じ実体」になるので、そこだけ通す。
///
/// # リンクの本体を動かす
///
/// 親は `canonicalize` して根を確かめるが、**対象自身は辿らない**（`symlink_metadata`）。
/// 辿ると、リンクの名前を変えたつもりでリンクの行き先が動く。
pub fn rename_entry(path: &Path, name: &str, roots: &[String]) -> Result<EntryRef, HostFsError> {
    let name = protocol::name::check_name(name)
        .map_err(|problem| HostFsError::new(HostFailure::InvalidName, problem.detail()))?;

    let Some(old_name) = path.file_name() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} の名前は変えられません", path.display()),
        ));
    };
    let Some(parent) = path.parent() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} の名前は変えられません", path.display()),
        ));
    };

    // **親だけを実体にする。** 対象自身は辿らない（リンク本体を動かす）
    let parent_actual =
        std::fs::canonicalize(parent).map_err(|err| HostFsError::from_io(&err, parent))?;
    let shown = parent_actual.display().to_string();
    if !protocol::path::is_writable(roots, &shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{shown} は、書き込みを許可された場所の外です"),
        ));
    }

    let source = parent_actual.join(old_name);
    let meta =
        std::fs::symlink_metadata(&source).map_err(|err| HostFsError::from_io(&err, &source))?;

    let target = parent_actual.join(&name);
    // **宛先が在るなら断る。** ただし同じ実体（大小文字だけの変更）なら通す
    if std::fs::symlink_metadata(&target).is_ok() && !same_entry(&source, &target) {
        return Err(HostFsError::new(
            HostFailure::Conflict,
            format!("{} は既にあります", target.display()),
        ));
    }

    std::fs::rename(&source, &target).map_err(|err| HostFsError::from_io(&err, &target))?;

    let kind = if meta.file_type().is_symlink() {
        EntryKind::Symlink
    } else if meta.is_dir() {
        EntryKind::Dir
    } else {
        EntryKind::File
    };
    // **返す綴りは呼び出し側のもの**（設計§7-2）。実体パスを返すと、親がリンクの綴りの
    // ときに画面のパスと食い違い、タブの付け替えが実体側へ移って印が外れる。
    let 綴りの親 = path
        .parent()
        .map(|parent| parent.display().to_string())
        .unwrap_or_default();
    Ok(EntryRef {
        path: protocol::path::join(&綴りの親, &name),
        kind,
    })
}

/// フォルダかファイルを**別のフォルダへ移す**
/// （`フォルダやファイルをドラッグで移動できるようにする` 設計§2）。
///
/// # 名前は変えない。親だけを変える
///
/// [`rename_entry`] は**同じ親の中で**名前を変える。こちらは名前をそのまま保ち、
/// 親だけを差し替える。**両方を1つの関数にまとめない**——まとめると、移動のたびに
/// 名前の規則を通すことになり、移す先だけを確かめればよい場面で余計な断りが出る。
///
/// # 断るもの
///
/// - 移す元・移す先のどちらかが許可された根の外（`Denied`）
/// - 移す先がフォルダでない（`NotDirectory`）
/// - 移す先に同じ名前が既にある（`Conflict`。上書きしない）
/// - **フォルダを自分自身や自分の子孫へ移す**（`Conflict`）——そのまま `rename` すると、
///   ファイルシステムによっては木が迷子になる
///
/// # リンクの本体を動かす
///
/// [`rename_entry`] と同じで、対象自身は辿らない（`symlink_metadata`）。辿ると、
/// リンクを移したつもりでリンクの行き先が動く。
///
/// 返す綴りは**呼び出し側の移す先＋名前**。`canonicalize` した実体を返すと、移す先が
/// リンクの綴りのときに画面が持つパスと食い違い、タブの付け替えが外れる。
pub fn move_entry(path: &Path, to: &Path, roots: &[String]) -> Result<EntryRef, HostFsError> {
    let Some(name) = path.file_name() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} は移せません", path.display()),
        ));
    };
    let Some(parent) = path.parent() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} は移せません", path.display()),
        ));
    };
    let name = name.to_string_lossy().to_string();

    // **移す元の親だけを実体にする**（対象自身は辿らない——リンク本体を動かす）
    let parent_actual =
        std::fs::canonicalize(parent).map_err(|err| HostFsError::from_io(&err, parent))?;
    let shown = parent_actual.display().to_string();
    if !protocol::path::is_writable(roots, &shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{shown} は、書き込みを許可された場所の外です"),
        ));
    }

    let source = parent_actual.join(&name);
    let meta =
        std::fs::symlink_metadata(&source).map_err(|err| HostFsError::from_io(&err, &source))?;

    // **移す先を実体で確かめる。** `..` もリンクもここで畳まれる
    let to_actual = std::fs::canonicalize(to).map_err(|err| HostFsError::from_io(&err, to))?;
    let to_shown = to_actual.display().to_string();
    if !protocol::path::is_writable(roots, &to_shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{to_shown} は、書き込みを許可された場所の外です"),
        ));
    }
    let to_meta =
        std::fs::metadata(&to_actual).map_err(|err| HostFsError::from_io(&err, &to_actual))?;
    if !to_meta.is_dir() {
        return Err(HostFsError::new(
            HostFailure::NotDirectory,
            format!("{to_shown} はフォルダではありません"),
        ));
    }

    // **自分自身と、自分の子孫へは移せない。**
    if meta.is_dir() && (to_actual == source || to_actual.starts_with(&source)) {
        return Err(HostFsError::new(
            HostFailure::Conflict,
            "フォルダを自分の中へは移せません".to_string(),
        ));
    }

    let target = to_actual.join(&name);
    // **宛先に実体が在るなら断る。** 同じ親への移動（何もしない）は下で先に返す
    if source == to_actual.join(&name) {
        // 同じ場所。**何もせずに成功として返す**（画面は引き直すだけ）
    } else {
        if std::fs::symlink_metadata(&target).is_ok() {
            return Err(HostFsError::new(
                HostFailure::Conflict,
                format!("{} は既にあります", target.display()),
            ));
        }
        std::fs::rename(&source, &target).map_err(|err| HostFsError::from_io(&err, &target))?;
    }

    let kind = if meta.file_type().is_symlink() {
        EntryKind::Symlink
    } else if meta.is_dir() {
        EntryKind::Dir
    } else {
        EntryKind::File
    };
    Ok(EntryRef {
        path: protocol::path::join(&to.display().to_string(), &name),
        kind,
    })
}

/// フォルダかファイルを**1つ消す**（`フォルダとファイルを追加できるようにしてほしい`
/// 追記 2026-12-01）。
///
/// **中身ごとは消さない。** フォルダは空のときだけ消せる——空でなければ `Conflict` で
/// 断る（利用者が「作ったら消せない」と言ったときに、誤って中身を巻き込まないため）。
/// リンクは**辿らずにリンク本体**を消す。
///
/// 返す綴りは呼び出し側の親＋名前（[`rename_entry`] と同じ理由）。
pub fn delete_entry(path: &Path, roots: &[String]) -> Result<EntryRef, HostFsError> {
    let Some(old_name) = path.file_name() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} は消せません", path.display()),
        ));
    };
    let Some(parent) = path.parent() else {
        return Err(HostFsError::new(
            HostFailure::Unsupported,
            format!("{} は消せません", path.display()),
        ));
    };

    // **親だけを実体にする**（対象は辿らない——リンク本体を消す）
    let parent_actual =
        std::fs::canonicalize(parent).map_err(|err| HostFsError::from_io(&err, parent))?;
    let shown = parent_actual.display().to_string();
    if !protocol::path::is_writable(roots, &shown) {
        return Err(HostFsError::new(
            HostFailure::Denied,
            format!("{shown} は、書き込みを許可された場所の外です"),
        ));
    }

    let target = parent_actual.join(old_name);
    let meta =
        std::fs::symlink_metadata(&target).map_err(|err| HostFsError::from_io(&err, &target))?;

    if meta.is_dir() {
        if let Err(err) = std::fs::remove_dir(&target) {
            // **空でないフォルダ**は、再帰削除せずに断る（`ENOTEMPTY` / `EEXIST`）
            if matches!(
                err.kind(),
                std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::AlreadyExists
            ) {
                return Err(HostFsError::new(
                    HostFailure::Conflict,
                    format!(
                        "{} の中が空ではありません。中身を消してから消してください",
                        target.display()
                    ),
                ));
            }
            return Err(HostFsError::from_io(&err, &target));
        }
    } else {
        std::fs::remove_file(&target).map_err(|err| HostFsError::from_io(&err, &target))?;
    }

    let kind = if meta.file_type().is_symlink() {
        EntryKind::Symlink
    } else if meta.is_dir() {
        EntryKind::Dir
    } else {
        EntryKind::File
    };
    let 綴りの親 = parent.display().to_string();
    Ok(EntryRef {
        path: protocol::path::join(&綴りの親, &old_name.to_string_lossy()),
        kind,
    })
}

/// 2つのパスが**同じ実体**を指すか。///
/// 大小文字だけを変える改名（`README` → `readme`）は、大小を区別しない
/// ファイルシステムで「宛先が既にある」ように見える。だが**同じ実体**なので、
/// 上書きの危険は無い——この判定が真なら通す。
///
/// # `canonicalize` の文字列で比べない理由
///
/// `canonicalize` は**大文字小文字を揃えて返すとは限らない**（macOS の `realpath` は
/// 与えた綴りのまま返す）。文字列で比べると、大小無視の FS で本来通すべき改名を
/// 断ってしまう。**inode で比べる**のが確実である（Unix）。Windows では同じ手が
/// 無いので、`canonicalize` の文字列で比べる——こちらは大小無視の FS でも、同じ
/// 綴りへ解決されることが多い。
fn same_entry(from: &Path, to: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (
            std::fs::symlink_metadata(from),
            std::fs::symlink_metadata(to),
        ) {
            (Ok(from), Ok(to)) => from.dev() == to.dev() && from.ino() == to.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        matches!(
            (std::fs::canonicalize(from), std::fs::canonicalize(to)),
            (Ok(from), Ok(to)) if from == to
        )
    }
}

/// 作れなかった理由を、利用者が直せる言葉へ翻訳する。
///
/// **既にある名前は `Conflict`。** `from_io` は `AlreadyExists` を `Unsupported` に
/// 倒すので、ここで先に分ける——「既にあります」と「その機械ではできません」は
/// 利用者が次に採る手が違う。
fn creation_error(err: &std::io::Error, path: &Path) -> HostFsError {
    if err.kind() == std::io::ErrorKind::AlreadyExists {
        return HostFsError::new(
            HostFailure::Conflict,
            format!("{} は既にあります", path.display()),
        );
    }
    HostFsError::from_io(err, path)
}
