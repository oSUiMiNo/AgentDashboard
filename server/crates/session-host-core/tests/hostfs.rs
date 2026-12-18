//! 利用者の PC のフォルダとファイルを読む決まり（テスト計画 フェーズ2「列挙の決まり」「中身の読み取り」）。
//!
//! **実物のファイルシステムを相手にする。** 作った文字列だけで固めると、実装とテストが
//! 同じ勘違いを共有する（PJTガイドライン「数えて取り出す実装は、作った文字列だけで
//! 固めない」）。一時ディレクトリに実際のフォルダ・ファイル・シンボリックリンクを作る。

#![allow(non_snake_case)]

use protocol::a2s::HostFailure;
use protocol::fs::{
    EntryKind, FILE_VIEW_LIMIT_MAX, FileRange, MAX_BLOB_BYTES, MAX_ENTRIES, RANGE_MAX_BYTES,
    WHOLE_TEXT_BYTES, WINDOW_BYTES,
};
use session_host_core::hostfs;
use std::path::{Path, PathBuf};

/// 使い捨ての作業場所。**落ちても消える**ように Drop で片付ける。
struct Sandbox(PathBuf);

impl Sandbox {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "agentdashboard-hostfs-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("作業場所を作れること");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn dir(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::create_dir_all(&path).expect("フォルダを作れること");
        path
    }

    fn file(&self, name: &str, body: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, body).expect("ファイルを作れること");
        path
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // 権限を落としたフォルダが残っていると消せないので、戻してから消す
        for found in std::fs::read_dir(&self.0).into_iter().flatten().flatten() {
            let _ = std::fs::set_permissions(
                found.path(),
                std::os::unix::fs::PermissionsExt::from_mode(0o755),
            );
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn names(listing: &protocol::fs::DirListing) -> Vec<String> {
    listing.entries.iter().map(|e| e.name.clone()).collect()
}

// --- 列挙の決まり（設計§8）-------------------------------------------------

#[test]
fn 並びはディレクトリが先で名前は大文字小文字を区別しない() {
    let sandbox = Sandbox::new("order");
    // わざと「大文字が混ざる」「ファイルのほうが名前は先」という順に作る
    sandbox.file("Apple.txt", b"a");
    sandbox.file("banana.txt", b"b");
    sandbox.dir("Zebra");
    sandbox.dir("ant");

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");

    // フォルダが先に固まり、その中は大文字小文字を無視した昇順
    assert_eq!(
        names(&listing),
        vec!["ant", "Zebra", "Apple.txt", "banana.txt"],
        "ディレクトリが先・各群は大文字小文字を区別しない昇順であること"
    );
}

#[test]
fn 件数が上限を超えると打ち切られたことが応答に載る() {
    let sandbox = Sandbox::new("truncate");
    for index in 0..(MAX_ENTRIES + 5) {
        sandbox.file(&format!("f{index:05}.txt"), b"x");
    }

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");

    assert!(listing.truncated, "打ち切ったことが応答に載ること");
    assert!(
        listing.entries.len() <= MAX_ENTRIES,
        "上限を超えて返さないこと（{} 件）",
        listing.entries.len()
    );
}

#[test]
fn 上限を超えるフォルダでも並びの約束は保たれる() {
    // **打ち切ってから並べると、返るのは「先に読めた任意の切れ端」になる。**
    // 件数の多いフォルダは辿るのがいちばん難しい場面なので、そこでだけ
    // 「ディレクトリが先」が効かないのでは、並びを決めた意味が無い（設計§8）。
    //
    // ファイルを上限の何倍も作るのは、**読み出しの順がファイルシステム任せ**
    // だから。全件を並べてから切っていなければ、フォルダは高い確率で溢れる
    let sandbox = Sandbox::new("orderlimit");
    for index in 0..(MAX_ENTRIES * 3) {
        sandbox.file(&format!("f{index:05}.txt"), b"x");
    }
    // 名前でも最後に来る形にして、「たまたま先頭に居た」を排除する
    let names_of_dirs = ["zz-a", "zz-b", "zz-c", "zz-d", "zz-e"];
    for name in names_of_dirs {
        sandbox.dir(name);
    }
    std::fs::create_dir_all(sandbox.path().join("zz-a").join(".git")).expect(".git を作れること");

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");

    assert!(listing.truncated, "打ち切ったことが応答に載ること");
    let got = names(&listing);
    for name in names_of_dirs {
        assert!(
            got.contains(&name.to_string()),
            "{name} が溢れている（打ち切ってから並べていないか）"
        );
    }
    assert_eq!(
        &got[..names_of_dirs.len()],
        &names_of_dirs,
        "ディレクトリが先頭に固まること"
    );
    // 印は**残した1件ぶんだけ**見る作りにしたので、打ち切った先でも正しいこと
    assert!(
        listing.entries[0].is_project,
        "打ち切った一覧でも .git の印が立つこと"
    );
}

#[test]
fn ルートがフォルダへのリンクでも一覧できる() {
    // 「リンクは辿らない」は**一覧の中の1件**についての決まりで、問われたパス
    // そのものには当てはまらない。ここを取り違えると、`~/Dev` をリンクにしている
    // 人は左パネルが丸ごと使えない
    let sandbox = Sandbox::new("rootlink");
    let real = sandbox.dir("real");
    std::fs::write(real.join("中身.md"), b"# hi\n").expect("中身を作れること");
    let link = sandbox.path().join("link");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを作れること");

    let listing = hostfs::list_dir(&link).expect("リンク越しでも読めること");

    assert_eq!(names(&listing), vec!["中身.md"]);
}

// --- 起点の解決（設計§13・§26-2）-------------------------------------------

#[test]
fn 起点は末尾のスラッシュを落として返す() {
    // **フォルダのコピーは末尾に `/` を付ける仕様**（設計§28）なので、貼って
    // 足すだけでこの形になる。カード側（`spawn_with`）は `/` 無しの正規形を
    // 持つので、ここで揃えないと**同じ PJT が2つの箱に割れる**
    let sandbox = Sandbox::new("trailing");
    sandbox.dir("中身");

    let listing =
        hostfs::list_dir_from(Some(&format!("{}/", sandbox.path().display()))).expect("読めること");

    assert_eq!(
        listing.path,
        sandbox
            .path()
            .canonicalize()
            .expect("実体があること")
            .display()
            .to_string(),
        "末尾の `/` が残っている"
    );
}

#[test]
fn 起点がリンクでも実体のパスで返す() {
    // `~/Dev` をリンクにしている人は、辿る道と打ち込む道で別の文字列になる。
    // カード側は `canonicalize` を通すので、こちらも同じ規則へ寄せる
    let sandbox = Sandbox::new("startlink");
    let real = sandbox.dir("real");
    let link = sandbox.path().join("近道");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを作れること");

    let listing = hostfs::list_dir_from(Some(&link.display().to_string())).expect("読めること");

    assert_eq!(
        listing.path,
        real.canonicalize()
            .expect("実体があること")
            .display()
            .to_string(),
        "リンクのままの名前で返っている"
    );
}

#[test]
fn 実体が無い起点は打ち込まれた形のまま返す() {
    // 寝ている PC の枠を足せる必要がある（設計§17）。正規化できないことを
    // **断る理由にしない**——断るかどうかは一覧を引く側の判断
    let sandbox = Sandbox::new("startmissing");
    let missing = sandbox.path().join("まだ無い");

    let err = hostfs::list_dir_from(Some(&missing.display().to_string())).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::NotFound);
    assert!(
        err.detail.contains("まだ無い"),
        "打ち込まれた形がそのまま説明に出ること（{}）",
        err.detail
    );
}

#[test]
fn ドット始まりも一覧に出る() {
    let sandbox = Sandbox::new("dotfiles");
    sandbox.dir(".claude");
    sandbox.file(".gitignore", b"target\n");
    sandbox.file("README.md", b"# hi\n");

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");

    // `.claude/` を見たい場面が実際にある（利用者判断）。切替は作らない
    assert!(names(&listing).contains(&".claude".to_string()));
    assert!(names(&listing).contains(&".gitignore".to_string()));
}

#[test]
fn リンクはsymlinkとして出て辿られない() {
    let sandbox = Sandbox::new("symlink");
    let target = sandbox.dir("real");
    std::os::unix::fs::symlink(&target, sandbox.path().join("link")).expect("リンクを作れること");

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");
    let link = listing
        .entries
        .iter()
        .find(|e| e.name == "link")
        .expect("リンクが一覧に出ること");

    // 辿ると「フォルダ」になってしまう。**辿っていないことがここで分かる**
    assert_eq!(link.kind, EntryKind::Symlink);
    assert!(!link.is_project, "辿らないので中身の印は付かないこと");
}

#[test]
fn リンクで輪を作っても列挙は止まる() {
    let sandbox = Sandbox::new("loop");
    let a = sandbox.path().join("a");
    let b = sandbox.path().join("b");
    std::os::unix::fs::symlink(&b, &a).expect("a→b を作れること");
    std::os::unix::fs::symlink(&a, &b).expect("b→a を作れること");
    // 自分の親を指すリンクも足す（いちばん輪になりやすい形）
    std::os::unix::fs::symlink(sandbox.path(), sandbox.path().join("self"))
        .expect("self を作れること");

    // 辿らない実装なので、ここが返ってくること自体が答えになる
    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");

    assert_eq!(listing.entries.len(), 3);
    assert!(
        listing.entries.iter().all(|e| e.kind == EntryKind::Symlink),
        "3件ともリンクとして出ること"
    );
}

#[test]
fn gitを持つフォルダにだけ印が立つ() {
    let sandbox = Sandbox::new("isproject");
    let project = sandbox.dir("proj");
    std::fs::create_dir_all(project.join(".git")).expect(".git を作れること");
    sandbox.dir("plain");

    let listing = hostfs::list_dir(sandbox.path()).expect("読めること");
    let find = |name: &str| {
        listing
            .entries
            .iter()
            .find(|e| e.name == name)
            .unwrap_or_else(|| panic!("{name} が一覧に出ること"))
            .is_project
    };

    assert!(find("proj"), ".git を持つフォルダに印が立つこと");
    assert!(!find("plain"), "持たないフォルダには立たないこと");
}

#[test]
fn 読めない理由は3つに分かれる() {
    use std::os::unix::fs::PermissionsExt;

    let sandbox = Sandbox::new("reasons");

    // ① 存在しない
    let missing = hostfs::list_dir(&sandbox.path().join("居ない")).expect_err("断ること");
    assert_eq!(missing.reason, HostFailure::NotFound);

    // ② フォルダではない
    let file = sandbox.file("ただのファイル.txt", b"x");
    let not_dir = hostfs::list_dir(&file).expect_err("断ること");
    assert_eq!(not_dir.reason, HostFailure::NotDirectory);

    // ③ 権限が無い
    let locked = sandbox.dir("鍵つき");
    std::fs::set_permissions(&locked, PermissionsExt::from_mode(0o000))
        .expect("権限を落とせること");
    let denied = hostfs::list_dir(&locked);
    // root で走らせると落とした権限が効かない。**効いているときだけ判定する**
    if std::fs::read_dir(&locked).is_err() {
        assert_eq!(
            denied.expect_err("断ること").reason,
            HostFailure::Denied,
            "権限が無いことが、存在しないことと別の理由になること"
        );
    }

    // 3つが互いに別物であること（まとめると利用者が直しようを失う）
    assert_ne!(missing.reason, not_dir.reason);
}

// --- 中身の読み取り（設計§9）-----------------------------------------------

#[test]
fn 上限の内側のテキストはそのまま読める() {
    let sandbox = Sandbox::new("text");
    let body = "# 計画\n- [x] 済み\n- [ ] まだ\n";
    let path = sandbox.file("計画.md", body.as_bytes());

    let content = hostfs::read_file(&path).expect("読めること");

    assert_eq!(content.text, body);
    assert_eq!(content.bytes, body.len() as u64);
    assert!(!content.truncated);
}

#[test]
fn nulを含むファイルは中身を返さない() {
    let sandbox = Sandbox::new("nul");
    let path = sandbox.file("bin.dat", b"MZ\x00\x00\x90pretend-binary");

    let err = hostfs::read_file(&path).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Unsupported);
    // **中身が漏れていないこと。** 断る文にファイルの中身を混ぜない
    assert!(!err.detail.contains("pretend-binary"));
}

#[test]
fn utf8として読めないファイルは断る() {
    let sandbox = Sandbox::new("sjis");
    // Shift_JIS の「日本語」。NUL は含まないので、UTF-8 の判定でだけ弾かれる
    let path = sandbox.file("sjis.txt", &[0x93, 0xFA, 0x96, 0x7B, 0x8C, 0xEA]);

    let err = hostfs::read_file(&path).expect_err("断ること");

    // 文字コードを推定しない。外すと文字化けした嘘を表示することになる
    assert_eq!(err.reason, HostFailure::Unsupported);
}

#[test]
fn 上限を超えるファイルは大きさを添えて断る() {
    let sandbox = Sandbox::new("toolarge");
    let size = (WHOLE_TEXT_BYTES + 1) as usize;
    let path = sandbox.file("大きい.txt", &vec![b'a'; size]);

    let err = hostfs::read_file(&path).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::TooLarge);
    assert!(
        err.detail.contains(&size.to_string()),
        "実際の大きさが添えられること（{}）",
        err.detail
    );
}

#[test]
fn リンク越しでも大きさの上限は効く() {
    // **判定と読み取りが同じものを見ていないと、リンク1本で上限をすり抜ける。**
    // 辿らない側で測るとリンク自身の長さ（数十バイト）になるのに、読むほうは
    // 辿るので、上限を無視した中身がそのまま画面まで流れる
    let sandbox = Sandbox::new("linklarge");
    let size = (WHOLE_TEXT_BYTES + 1) as usize;
    let real = sandbox.file("大きい.txt", &vec![b'a'; size]);
    let link = sandbox.path().join("近道.txt");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを作れること");

    let err = hostfs::read_file(&link).expect_err("リンク越しでも断ること");

    assert_eq!(err.reason, HostFailure::TooLarge);
    assert!(
        err.detail.contains(&size.to_string()),
        "リンク先の大きさが添えられること（{}）",
        err.detail
    );
}

#[test]
fn フォルダへのリンクはフォルダとして断る() {
    // 辿らない側で見ていると「フォルダである」ことに気づけず、読みに行って
    // 失敗する。理由が「開けません」になるので、利用者は何をすればよいか分からない
    let sandbox = Sandbox::new("linkdir");
    let real = sandbox.dir("real");
    let link = sandbox.path().join("link");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを作れること");

    let err = hostfs::read_file(&link).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Unsupported);
    assert!(
        err.detail.contains("フォルダなので"),
        "フォルダだと分かる説明であること（{}）",
        err.detail
    );
}

// ---------------------------------------------------------------------------
// バイト列で読む（`ファイル閲覧で画像とHTMLも表示する` 設計§3-2。テスト計画フェーズ2）
// ---------------------------------------------------------------------------

/// 1x1 の GIF89a。**43バイトの実物**で、ブラウザが描けることも測ってある（設計§15 の5）。
const 小さなGIF: &[u8] = &[
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
    0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x01, 0x44, 0x00, 0x3b,
];

#[test]
fn 表にある種別はバイト列で返る() {
    let sandbox = Sandbox::new("blob-ok");
    sandbox.file("撮った.gif", 小さなGIF);

    let blob = hostfs::read_blob(&sandbox.path().join("撮った.gif")).expect("読めること");

    assert_eq!(blob.data, 小さなGIF, "中身がそのまま運ばれること");
    assert_eq!(blob.media_type, "image/gif", "媒体型が添うこと");
    assert_eq!(blob.bytes, 小さなGIF.len() as u64);
    assert!(blob.path.ends_with("撮った.gif"));
}

#[test]
fn 画像でないものはバイト列の道へ入れない() {
    // **門は種別で見る**（`ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§5-2）。
    // 媒体型の有無で見ていた頃はここが門になっていたが、**表に無いものにも
    // `text/plain` を返すようになった**ので、あれに頼るとテキストが画像の道へ入り込む。
    //
    // **`html` と `svg` も入れない。** あちらはテキストの道から作る（設計§5-2）
    let sandbox = Sandbox::new("blob-unknown");
    sandbox.file("組み込み.js", b"alert(1)");
    sandbox.file("計画.md", b"# a");
    sandbox.file("理解.html", b"<p>a</p>");
    sandbox.file("図.svg", b"<svg/>");

    for name in ["組み込み.js", "計画.md", "理解.html", "図.svg"] {
        let err = hostfs::read_blob(&sandbox.path().join(name)).expect_err("断ること");
        assert_eq!(err.reason, HostFailure::Unsupported, "{name}");
        assert!(
            err.detail.contains("画像ではない"),
            "何が駄目なのか分かる説明であること（{}）",
            err.detail
        );
    }
}

#[test]
fn フォルダはバイト列でも断る() {
    let sandbox = Sandbox::new("blob-dir");
    // 拡張子だけを見れば表に載る名前のフォルダ。**種別の判定だけで通してはいけない**
    sandbox.dir("紛らわしい.png");

    let err = hostfs::read_blob(&sandbox.path().join("紛らわしい.png")).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Unsupported);
    assert!(err.detail.contains("フォルダなので"), "{}", err.detail);
}

#[test]
fn 上限を超えたら大きさを添えて断る() {
    let sandbox = Sandbox::new("blob-large");
    let size = MAX_BLOB_BYTES as usize + 1;
    // 開く前に大きさで断るので、中身は読まれない。大きさだけ持つ空のファイルでよい
    let path = sandbox.path().join("大きい.png");
    let file = std::fs::File::create(&path).expect("置けること");
    file.set_len(size as u64).expect("大きさを決められること");
    drop(file);

    let err = hostfs::read_blob(&path).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::TooLarge);
    assert!(
        err.detail.contains(&size.to_string()),
        "実際の大きさが読めること（{}）",
        err.detail
    );
    assert!(
        err.detail.contains(&MAX_BLOB_BYTES.to_string()),
        "上限も読めること（{}）",
        err.detail
    );
}

#[test]
fn リンク越しでも上限をすり抜けられない() {
    // `symlink_metadata`（辿らない側）で測ると、**リンク1本で上限をすり抜けられる**
    let sandbox = Sandbox::new("blob-link");
    let real = sandbox.path().join("本体.png");
    // 大きさだけ持つ空のファイル（開く前に大きさで断るので、中身は読まれない）
    let file = std::fs::File::create(&real).expect("置けること");
    file.set_len(MAX_BLOB_BYTES + 1)
        .expect("大きさを決められること");
    drop(file);
    let link = sandbox.path().join("近道.png");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを張れること");

    let err = hostfs::read_blob(&link).expect_err("リンク越しでも断ること");

    assert_eq!(err.reason, HostFailure::TooLarge);
}

#[test]
fn 権限が無いのと存在しないのを言い分ける() {
    let sandbox = Sandbox::new("blob-why");

    let missing = hostfs::read_blob(&sandbox.path().join("無い.png")).expect_err("断ること");
    assert_eq!(missing.reason, HostFailure::NotFound);

    let denied_path = sandbox.path().join("読めない.png");
    std::fs::write(&denied_path, 小さなGIF).expect("置けること");
    let mut perms = std::fs::metadata(&denied_path)
        .expect("見えること")
        .permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o000);
    std::fs::set_permissions(&denied_path, perms).expect("権限を落とせること");

    let denied = hostfs::read_blob(&denied_path);
    // root で走らせると権限は効かない。**そのときは判定そのものを飛ばす**——
    // 「効かない環境でだけ落ちるテスト」は、直せないものを赤くするだけになる
    if let Err(err) = denied {
        assert_eq!(err.reason, HostFailure::Denied);
        assert_ne!(err.reason, HostFailure::NotFound, "不在と混ぜないこと");
    }
}

#[test]
fn 中身は検めない() {
    // 拡張子が `.png` で中身がテキストでも、**そのまま返る**。
    // 壊れていることを言うのは描く側（設計§7-2）——ここで見に行くと、
    // 「読めない」と「壊れている」が同じ断りに潰れる
    let sandbox = Sandbox::new("blob-lying");
    sandbox.file("嘘.png", "これは画像ではありません".as_bytes());

    let blob = hostfs::read_blob(&sandbox.path().join("嘘.png")).expect("断らないこと");

    assert_eq!(
        blob.media_type, "image/png",
        "拡張子どおりの媒体型が付くこと"
    );
    assert_eq!(blob.data, "これは画像ではありません".as_bytes());
}

#[test]
fn テキストの上限は動かしていない() {
    // **画像の上限を足しても、テキストの側は1バイトも動かさない**（設計§13）
    let sandbox = Sandbox::new("blob-text-untouched");
    let size = WHOLE_TEXT_BYTES as usize + 1;
    sandbox.file("長い.md", &vec![b'a'; size]);

    let err = hostfs::read_file(&sandbox.path().join("長い.md")).expect_err("今までどおり断ること");

    assert_eq!(err.reason, HostFailure::TooLarge);
    // 画像の上限（10 MiB）で判定していたら、この大きさは通ってしまう。
    // **定数どうしの比較は const block へ**（clippy）——ここは実行時ではなく
    // 「2つの上限が別物である」という約束そのものを固定している
    const { assert!(WHOLE_TEXT_BYTES < MAX_BLOB_BYTES) };
}

#[test]
fn 作る消す移す口のうち許したのは作ると改名だけである() {
    // **構造で守る。** かつてここは `fs::write` も禁じており、検査の名前も
    // 「書き込みの口が存在しない」だった。`ファイルビュアにエディタ機能を追加` で
    // **上書きだけ**を通し、`フォルダとファイルを追加できるようにしてほしい` で
    // **作る口と改名の口**を通した（設計§7）。この検査はそのたびに落ちて、
    // 「同じ照合（`canonicalize` した実体を `is_writable` へ渡す）を通したか」を
    // 考える機会になる。
    //
    // **通したのは、作る（`create_dir`／`OpenOptions` の `create_new`）、
    // 同じ親の中の改名（`fs::rename`）、そして**1つずつ消す**（`fs::remove_file`／
    // `fs::remove_dir`）だけである。** 追記 2026-12-01 に消す口を利用者の要望で通した
    // （「作ったら消せない」）。**中身ごと消す `remove_dir_all` は禁止のまま**——誤って
    // フォルダを丸ごと消さないことを、この検査が担っている。
    //
    // `fs::rename` を許したのは、[`hostfs::rename_entry`] が**呼び出し側から受け取った
    // 親の実体へ名前を差し替えるだけ**で、別のフォルダへは動かさないためである
    // （宛先は `parent.join(name)` で、`name` に区切りは入れられない）。
    let source = include_str!("../src/hostfs.rs");
    for forbidden in ["fs::remove_dir_all", "fs::copy", "set_permissions"] {
        assert!(
            !source.contains(forbidden),
            "消す・写す・権限を触る道具（{forbidden}）が入り込んでいる"
        );
    }
    // **書く道具は1つだけ。** 増えていないことを、ここで数える。
    //
    // **数えるのはコードだけで、説明文は除く。** 上の禁止の一覧と違って、こちらは
    // 「在ってよいが1つだけ」を見ている。説明文が API の名前を書けないと、
    // **なぜ1つだけなのかを書き残せなくなる**ので、行頭が `//` の行は落とす。
    let code: String = source
        .lines()
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        code.matches("fs::write").count(),
        1,
        "ファイルを書く呼び出しは write_file の1箇所だけであること"
    );
}

// ───── 書き戻す口（`ファイルビュアにエディタ機能を追加` 設計§2・§3・§8-3）─────

/// その場所を根として許可した一覧を作る。**実体で照合する**ので、根も実体にしておく
fn 根(path: &Path) -> Vec<String> {
    vec![
        std::fs::canonicalize(path)
            .expect("実体を引けること")
            .display()
            .to_string(),
    ]
}

fn 印を取る(path: &Path) -> String {
    hostfs::read_file(path).expect("読めること").stamp
}

#[test]
fn 書いて読み直すと同じになる() {
    let sandbox = Sandbox::new("write-roundtrip");
    let file = sandbox.file(
        "計画.md",
        "# å¤ã
"
        .as_bytes(),
    );
    let roots = 根(sandbox.path());

    let written = hostfs::write_file(
        &file,
        "# 新しい
",
        &印を取る(&file),
        &roots,
    )
    .expect("許可された場所なので書けること");

    assert_eq!(
        std::fs::read_to_string(&file).expect("読めること"),
        "# 新しい
"
    );
    // **書いたあとの印を返す。** 返さないと2回目の保存が必ず断られる
    assert!(!written.stamp.is_empty());
    assert_eq!(
        written.bytes,
        "# 新しい
"
        .len() as u64
    );
}

#[test]
fn 書いたあとの印で続けて書ける() {
    let sandbox = Sandbox::new("write-twice");
    let file = sandbox.file("a.md", b"1");
    let roots = 根(sandbox.path());

    let first = hostfs::write_file(&file, "22", &印を取る(&file), &roots).expect("1回目");
    // **返ってきた印をそのまま使う。** 読み直さずに続けて書けることが、返す理由そのもの
    hostfs::write_file(&file, "333", &first.stamp, &roots).expect("2回目も通ること");
    assert_eq!(std::fs::read_to_string(&file).expect("読めること"), "333");
}

#[test]
fn 許可された場所の外へは書けない() {
    let sandbox = Sandbox::new("write-outside");
    let inside = sandbox.dir("内");
    let file = sandbox.file("外.md", b"x");
    // 根は「内」だけ。**兄弟は外である**
    let roots = 根(&inside);

    let err = hostfs::write_file(&file, "y", &印を取る(&file), &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Denied);
    assert_eq!(std::fs::read_to_string(&file).expect("読めること"), "x");
}

#[test]
fn 頭が同じ兄弟フォルダは根の内側ではない() {
    let sandbox = Sandbox::new("write-sibling");
    let app = sandbox.dir("app");
    let old = sandbox.dir("app-old");
    let file = std::fs::write(old.join("x.md"), b"x")
        .map(|()| old.join("x.md"))
        .expect("作れること");
    let roots = 根(&app);

    let err = hostfs::write_file(&file, "y", &印を取る(&file), &roots).expect_err("断ること");

    // **素の前方一致で書くと、ここが通ってしまう**（設計§3-2）
    assert_eq!(err.reason, HostFailure::Denied);
}

#[cfg(unix)]
#[test]
fn リンクで根の外へ抜けられない() {
    let sandbox = Sandbox::new("write-symlink");
    let inside = sandbox.dir("内");
    let outside = sandbox.file("外.md", b"x");
    let link = inside.join("わたり.md");
    std::os::unix::fs::symlink(&outside, &link).expect("リンクを張れること");
    let roots = 根(&inside);

    // リンクそのものは根の内側に在るが、**辿った先が外**である。
    // 実体で確かめないと、リンク1本で許可の外へ書けてしまう
    let err = hostfs::write_file(&link, "y", &印を取る(&link), &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Denied);
    assert_eq!(std::fs::read_to_string(&outside).expect("読めること"), "x");
}

#[test]
fn 読んだあとに他所で書き換えられていたら断る() {
    let sandbox = Sandbox::new("write-conflict");
    let file = sandbox.file("競合.md", "はじめ".as_bytes());
    let roots = 根(sandbox.path());
    let stamp = 印を取る(&file);

    // **別の誰かが書いた**（このダッシュボードでは別セッションの claude が日常的にやる）
    std::fs::write(&file, "よそが書いた内容".as_bytes()).expect("書けること");

    let err = hostfs::write_file(&file, "わたしの編集", &stamp, &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Conflict);
    // **黙って上書きしない。** 相手の作業が音もなく消えるのがいちばん困る
    assert_eq!(
        std::fs::read_to_string(&file).expect("読めること"),
        "よそが書いた内容"
    );
}

#[test]
fn 印の無い要求は断る() {
    let sandbox = Sandbox::new("write-nostamp");
    let file = sandbox.file("a.md", b"x");
    let roots = 根(sandbox.path());

    let err = hostfs::write_file(&file, "y", "", &roots).expect_err("断ること");

    // **省けば上書きできる道を残さない。** 残すと、競合の検知は
    // 「印を付けた人だけが守られる」ものになる
    assert_eq!(err.reason, HostFailure::Conflict);
    assert_eq!(std::fs::read_to_string(&file).expect("読めること"), "x");
}

#[test]
fn フォルダには書き戻せない() {
    let sandbox = Sandbox::new("write-dir");
    let dir = sandbox.dir("中身");
    let roots = 根(sandbox.path());

    let err = hostfs::write_file(&dir, "x", "なにか", &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Unsupported);
}

#[test]
fn 存在しないファイルは作らない() {
    let sandbox = Sandbox::new("write-missing");
    let roots = 根(sandbox.path());

    let err = hostfs::write_file(&sandbox.path().join("まだ無い.md"), "x", "なにか", &roots)
        .expect_err("断ること");

    // **上書きだけ**（設計§11）。作る口は別のイシューの担当である
    assert_eq!(err.reason, HostFailure::NotFound);
    assert!(!sandbox.path().join("まだ無い.md").exists());
}

#[test]
fn NULを含む中身は書けない() {
    let sandbox = Sandbox::new("write-nul");
    let file = sandbox.file("a.md", b"x");
    let roots = 根(sandbox.path());

    let err =
        hostfs::write_file(&file, "あ\u{0}い", &印を取る(&file), &roots).expect_err("断ること");

    // 読む側が断っているので、書く側でも断る。**画面からは入らないが CLI からは入る**
    assert_eq!(err.reason, HostFailure::Unsupported);
    assert_eq!(std::fs::read_to_string(&file).expect("読めること"), "x");
}

#[test]
fn 根が空ならどこへも書けない() {
    let sandbox = Sandbox::new("write-noroots");
    let file = sandbox.file("a.md", b"x");

    let err = hostfs::write_file(&file, "y", &印を取る(&file), &[]).expect_err("断ること");

    // **既定を「空＝全部許可」にしてはいけない**（設計§3-5）。設定を書き忘れた
    // 利用者が、いちばん緩い状態で使うことになる
    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn 読む口が印を返す() {
    let sandbox = Sandbox::new("read-stamp");
    let file = sandbox.file("a.md", b"xyz");

    let content = hostfs::read_file(&file).expect("読めること");

    // **印が空だと、保存が必ず断られる**（印の無い要求は断るため）
    assert!(!content.stamp.is_empty());
    // 大きさが混ざっていることだけは確かめる（形式そのものは hostfs の内側の話）
    assert!(content.stamp.starts_with("3-"));
}

/// **ホームからの相対でも読める**（`statusコマンド相当の情報を画面から見えるようにする`
/// 設計「引きの経路（Stats）」）。
///
/// **絶対パスだけで確かめると、起点を組み立てる道を1度も通らない。** ブラウザは
/// ホームを知らないので、この道が無いと `~/.claude/...` を読む手段が無くなる。
#[test]
fn ホームからの相対でも読める() {
    let sandbox = Sandbox::new("home-rel");
    let body = "{\"version\":1}\n";
    sandbox.file("覚書.json", body.as_bytes());

    let 元 = std::env::var_os("HOME");
    unsafe { std::env::set_var("HOME", sandbox.path()) };
    let 読めたか = hostfs::read_file_from("~/覚書.json");
    match 元 {
        Some(値) => unsafe { std::env::set_var("HOME", 値) },
        None => unsafe { std::env::remove_var("HOME") },
    }

    let content = 読めたか.expect("読めること");
    assert_eq!(content.text, body);
}

/// **絶対パスは、これまでどおりそのまま読む。**
///
/// 起点を組み立てる道を足したことで、**既存の呼び出しの意味が変わっていない**ことを
/// 見る。読む口はほとんどが絶対パスで呼ばれるので、ここが変わると全部に効く。
#[test]
fn 絶対パスは起点を組み立てずにそのまま読む() {
    let sandbox = Sandbox::new("abs-keep");
    let body = "そのまま\n";
    let path = sandbox.file("直接.md", body.as_bytes());

    let content = hostfs::read_file_from(&path.display().to_string()).expect("読めること");

    assert_eq!(content.text, body);
}

// ───── 窓で読む（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§3）─────

const GIB: u64 = 1024 * 1024 * 1024;

/// 中身を書かずに大きさだけ持つ（疎な）ファイル。中身は NUL で、ディスクを食わない
fn 疎(sandbox: &Sandbox, name: &str, size: u64) -> PathBuf {
    let path = sandbox.path().join(name);
    let file = std::fs::File::create(&path).expect("ファイルを作れること");
    file.set_len(size).expect("大きさを伸ばせること");
    path
}

/// 先頭と末尾にだけ字を書き、間を疎にしたファイル。間の窓は NUL になる
fn 頭と尻だけ字(
    sandbox: &Sandbox,
    name: &str,
    head: &[u8],
    size: u64,
    tail: &[u8],
) -> PathBuf {
    use std::io::{Seek, SeekFrom, Write};
    let path = sandbox.file(name, head);
    // 試験のファイルなので OpenOptions を使ってよい（禁止は `src/hostfs.rs` の本文だけ）
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .expect("開けること");
    file.set_len(size).expect("大きさを伸ばせること");
    file.seek(SeekFrom::Start(size - tail.len() as u64))
        .expect("末尾へ移れること");
    file.write_all(tail).expect("末尾に書けること");
    path
}

/// 1〜4バイトの字・改行・引用符・逆斜線を規則的に並べた本文（`bytes` を最大3バイト超える）
fn 混ぜた本文(bytes: usize) -> String {
    let pieces = ["a", "é", "あ", "🙂", "\n", "\"", "\\", "bc", "行"];
    let mut out = String::with_capacity(bytes + 4);
    let mut at = 0;
    while out.len() < bytes {
        out.push_str(pieces[at % pieces.len()]);
        at += 1;
    }
    out
}

/// ちょうど `bytes` バイトの本文（混ぜた本文の後ろを `a` で埋める）
fn ちょうどの本文(bytes: usize) -> String {
    let mut body = 混ぜた本文(bytes - 8);
    while body.len() < bytes {
        body.push('a');
    }
    assert_eq!(body.len(), bytes);
    body
}

fn 窓(offset: u64, length: u64, align_line: bool) -> FileRange {
    FileRange {
        offset,
        length,
        align_line,
    }
}

/// `offset = 0` から、返った `end` を次の `offset` にして末尾まで読み、継いだものを返す
fn 継いで読む(path: &Path, length: u64) -> String {
    let mut offset = 0;
    let mut joined = String::new();
    loop {
        let chunk = hostfs::read_file_range(path, 窓(offset, length, false), FILE_VIEW_LIMIT_MAX)
            .unwrap_or_else(|e| {
                panic!("窓が正しい UTF-8 で返ること（{offset} から）：{}", e.detail)
            });
        assert_eq!(
            chunk.start, offset,
            "継ぎ目に欠けも重なりも無いこと（{offset} から頼んだ）"
        );
        joined.push_str(&chunk.text);
        if chunk.end >= chunk.bytes {
            return joined;
        }
        assert!(chunk.end > offset, "窓が進むこと（{offset} から）");
        offset = chunk.end;
    }
}

#[test]
fn 上限を渡すと超えたファイルは中身を読まずに断る() {
    let sandbox = Sandbox::new("within-toolarge");
    let path = 疎(&sandbox, "大きい.log", 6 * GIB);

    let started = std::time::Instant::now();
    let err = hostfs::read_file_within(&path, 5 * GIB).expect_err("断ること");
    // 時間は判定にしない（混み具合で動く）。読まなかったことは、下の理由で確かめている
    eprintln!("断るまで {:?}", started.elapsed());

    // **中身は NUL である。** 読みに行っていたら「テキストではない」（Unsupported）になる
    assert_eq!(err.reason, HostFailure::TooLarge, "{}", err.detail);
    for want in ["6442450944", "6.0 GB", "5368709120", "5.0 GB"] {
        assert!(
            err.detail.contains(want),
            "{want} が断り文に入ること（{}）",
            err.detail
        );
    }

    // 窓読みでも設定の上限を越えさせない
    let err = hostfs::read_file_range(&path, 窓(0, 4096, false), 5 * GIB)
        .expect_err("窓読みでも断ること");
    assert_eq!(err.reason, HostFailure::TooLarge, "{}", err.detail);
}

#[test]
fn 渡された上限が天井を超えてもpc自身の天井で断る() {
    let sandbox = Sandbox::new("within-ceiling");
    let path = 疎(&sandbox, "とても大きい.log", 21 * GIB);

    let err = hostfs::read_file_within(&path, 30 * GIB).expect_err("天井で断ること");

    assert_eq!(err.reason, HostFailure::TooLarge, "{}", err.detail);
    assert!(
        err.detail.contains("21474836480") && err.detail.contains("20.0 GB"),
        "天井（20 GB）で断ったと分かること（{}）",
        err.detail
    );
}

#[test]
fn 一括で読む線の内側はいまと同じ全文読み() {
    let sandbox = Sandbox::new("within-whole");
    let body = ちょうどの本文(WHOLE_TEXT_BYTES as usize);
    let path = sandbox.file("ちょうど.txt", body.as_bytes());

    let content = hostfs::read_file_within(&path, FILE_VIEW_LIMIT_MAX).expect("読めること");

    assert!(!content.truncated);
    assert_eq!(content.bytes, WHOLE_TEXT_BYTES);
    assert!(content.text == body, "全文がそのまま返ること");

    // NUL と UTF-8 でないものは、いままでどおり断る
    let nul = sandbox.file("bin.dat", b"MZ\x00\x00");
    let err = hostfs::read_file_within(&nul, FILE_VIEW_LIMIT_MAX).expect_err("断ること");
    assert_eq!(err.reason, HostFailure::Unsupported);
    let sjis = sandbox.file("sjis.txt", &[0x93, 0xFA, 0x96, 0x7B, 0x8C, 0xEA]);
    let err = hostfs::read_file_within(&sjis, FILE_VIEW_LIMIT_MAX).expect_err("断ること");
    assert_eq!(err.reason, HostFailure::Unsupported);
}

#[test]
fn 一括で読む線を超えたら先頭の窓だけを返す() {
    let sandbox = Sandbox::new("within-head");
    // 窓の境目を「あ」（3バイト）がまたぐようにしておく
    let mut body = "a".repeat(WINDOW_BYTES as usize - 1);
    body.push('あ');
    while body.len() < WHOLE_TEXT_BYTES as usize + 1 {
        body.push('b');
    }
    let path = sandbox.file("大きい.txt", body.as_bytes());

    let content = hostfs::read_file_within(&path, FILE_VIEW_LIMIT_MAX).expect("読めること");

    assert!(content.truncated, "途中までだと分かること");
    // 欠けた字で終わらない（境目をまたいだ「あ」は次の窓へ回る）
    assert!(
        content.text == "a".repeat(WINDOW_BYTES as usize - 1),
        "先頭の窓だけが、文字の境目で切って返ること（{} バイト）",
        content.text.len()
    );
    assert_eq!(content.bytes, 3_145_729);
    assert!(!content.writable, "全文を読めないものは書けない扱い");
    assert!(!content.stamp.is_empty());
}

#[test]
fn 窓を継ぐと元と一致する() {
    let sandbox = Sandbox::new("range-join");
    // 小さい長さは小さい本文に、大きい長さは大きい本文に当てる（4 で数 MiB は遅い）
    let small = 混ぜた本文(200 * 1024);
    let small_path = sandbox.file("小.txt", small.as_bytes());
    for length in [4, 7, 13] {
        let joined = 継いで読む(&small_path, length);
        assert!(joined == small, "長さ {length} で継ぐと元と一致すること");
    }

    let large = 混ぜた本文(3 * 1024 * 1024 + 512 * 1024);
    let large_path = sandbox.file("大.txt", large.as_bytes());
    for length in [1_000_003, RANGE_MAX_BYTES] {
        let joined = 継いで読む(&large_path, length);
        assert!(joined == large, "長さ {length} で継ぐと元と一致すること");
    }
}

#[test]
fn 途中から頼むと文字の境目へ寄る() {
    let sandbox = Sandbox::new("range-boundary");
    let body = "xあy";
    let path = sandbox.file("境目.txt", body.as_bytes());

    // 2 は「あ」（1〜3バイト目）の2バイト目
    let chunk = hostfs::read_file_range(&path, 窓(2, 1024, false), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");

    assert_eq!(chunk.start, 4, "次の字の頭へ寄ること");
    assert_eq!(chunk.text, &body[4..chunk.end as usize]);
    assert!(!chunk.at_line_start);
}

#[test]
fn 行頭へ寄せる_寄せられないとき_末尾の先() {
    let sandbox = Sandbox::new("range-line");
    let body = "一行目\n二行目\n三行目\n";
    let path = sandbox.file("行.txt", body.as_bytes());

    // 13 は二行目の途中。最初の改行の直後＝三行目の頭へ寄る
    let chunk = hostfs::read_file_range(&path, 窓(13, 1024, true), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");
    assert_eq!(chunk.start, 20, "三行目の頭へ寄ること");
    assert!(chunk.at_line_start);
    assert_eq!(chunk.text, "三行目\n");

    // 改行の無い長い1行の途中：文字の境目のまま、行頭ではない
    let long = "あ".repeat(100);
    let long_path = sandbox.file("一行.txt", long.as_bytes());
    let chunk = hostfs::read_file_range(&long_path, 窓(4, 1024, true), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");
    assert_eq!(chunk.start, 6);
    assert!(!chunk.at_line_start);

    // 先頭から読んだ窓は常に行頭
    let chunk =
        hostfs::read_file_range(&path, 窓(0, 1024, true), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert!(chunk.at_line_start);
    assert_eq!(chunk.text, body);

    // 末尾の先は空の窓。断らない
    let bytes = body.len() as u64;
    for offset in [bytes, bytes + 10] {
        let chunk = hostfs::read_file_range(&path, 窓(offset, 1024, true), FILE_VIEW_LIMIT_MAX)
            .expect("末尾の先でも断らないこと");
        assert_eq!((chunk.start, chunk.end, chunk.bytes), (bytes, bytes, bytes));
        assert_eq!(chunk.text, "");
        assert!(!chunk.at_line_start);
    }
}

#[test]
fn 行頭へ寄せるとき_頼んだ位置がもう行頭ならその行を飛ばさない() {
    // ダメ押しのレビュー（2026-11-23）。直前が改行なのに次の改行まで寄せると、1行が丸ごと消える
    let sandbox = Sandbox::new("range-line-start");
    let body = "一行目\n二行目\n三行目\n";
    let path = sandbox.file("行.txt", body.as_bytes());

    // 10 は二行目の頭（直前が改行）
    let chunk = hostfs::read_file_range(&path, 窓(10, 1024, true), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");
    assert_eq!(chunk.start, 10, "二行目の頭のまま始まること");
    assert!(chunk.at_line_start);
    assert_eq!(chunk.text, "二行目\n三行目\n");

    // 対照：行の途中からなら、これまでどおり次の行の頭へ寄る
    let chunk = hostfs::read_file_range(&path, 窓(11, 1024, true), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");
    assert_eq!(chunk.start, 20, "三行目の頭へ寄ること");
    assert_eq!(chunk.text, "三行目\n");
}

#[test]
fn 途中の窓のnulと壊れたutf8は位置つきで断る() {
    let sandbox = Sandbox::new("range-nul");
    let edge = 64 * 1024;
    let head = "h".repeat(edge);
    let tail = "t".repeat(edge);
    let size = 8 * 1024 * 1024;
    let path = 頭と尻だけ字(
        &sandbox,
        "頭と尻.log",
        head.as_bytes(),
        size,
        tail.as_bytes(),
    );

    let first = hostfs::read_file_range(&path, 窓(0, edge as u64, false), FILE_VIEW_LIMIT_MAX)
        .expect("先頭の窓は読めること");
    assert!(first.text == head);

    let err = hostfs::read_file_range(&path, 窓(4 * 1024 * 1024, 4096, false), FILE_VIEW_LIMIT_MAX)
        .expect_err("間の窓は断ること");
    assert_eq!(err.reason, HostFailure::Unsupported);
    assert!(
        err.detail.contains("4194304 バイト目から")
            && err.detail.contains("テキストではありません"),
        "位置つきで断ること（{}）",
        err.detail
    );

    let last = hostfs::read_file_range(
        &path,
        窓(size - edge as u64, edge as u64, false),
        FILE_VIEW_LIMIT_MAX,
    )
    .expect("末尾の窓は読めること");
    assert!(last.text == tail);
    assert_eq!(last.end, size);

    // 壊れた UTF-8 を含む窓
    let mut broken = b"a".repeat(100);
    broken.extend_from_slice(&[0xFF, 0xFE]);
    broken.extend_from_slice(&b"b".repeat(100));
    let broken_path = sandbox.file("壊れた.txt", &broken);
    let err = hostfs::read_file_range(&broken_path, 窓(50, 1024, false), FILE_VIEW_LIMIT_MAX)
        .expect_err("断ること");
    assert_eq!(err.reason, HostFailure::Unsupported);
    assert!(
        err.detail.contains("50 バイト目から") && err.detail.contains("UTF-8 として読めません"),
        "位置つきで断ること（{}）",
        err.detail
    );
}

#[test]
fn 頼まれた長さは一回の最大で切り詰める() {
    let sandbox = Sandbox::new("range-clamp");
    let body = 混ぜた本文(3 * 1024 * 1024 + 512 * 1024);
    let path = sandbox.file("大.txt", body.as_bytes());

    let chunk = hostfs::read_file_range(&path, 窓(0, 2 * 1024 * 1024, false), FILE_VIEW_LIMIT_MAX)
        .expect("読めること");

    let got = chunk.end - chunk.start;
    assert!(
        got <= 1_048_576 && got > 1_048_576 - 4,
        "1 MiB（から欠けた字を除いた長さ）で切り詰めること（{got}）"
    );
}

#[test]
fn 窓の長さは頼んだ終わりで止まり4へ広げない() {
    // コードレビュー対応 2026-11-23 対応4。4 へ広げると、先頭近くで前へ読み足す窓の終わりが
    // 今の先頭を越え、継ぎ目が合わない
    let sandbox = Sandbox::new("range-short");
    let path = sandbox.file("短.txt", b"abcdefgh");

    let chunk =
        hostfs::read_file_range(&path, 窓(0, 2, false), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert_eq!((chunk.start, chunk.end), (0, 2), "頼んだ終わりで止まること");
    assert_eq!(chunk.text, "ab");

    let chunk =
        hostfs::read_file_range(&path, 窓(0, 1, false), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert_eq!((chunk.start, chunk.end), (0, 1));
    assert_eq!(chunk.text, "a");
}

#[test]
fn 長さ1でも字の頭からなら1字入る() {
    let sandbox = Sandbox::new("range-one");
    let path = sandbox.file("字.txt", "あいう".as_bytes());

    // 字の頭から1バイトだけ頼んでも、空のまま進まない形にせず1字入れる
    let chunk =
        hostfs::read_file_range(&path, 窓(0, 1, false), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert_eq!((chunk.start, chunk.end), (0, 3));
    assert_eq!(chunk.text, "あ");

    // 字の途中（「あ」の2バイト目）から1バイト：次の字の頭から1字
    let chunk =
        hostfs::read_file_range(&path, 窓(1, 1, false), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert_eq!((chunk.start, chunk.end), (3, 6));
    assert_eq!(chunk.text, "い");
}

#[test]
fn 行頭への寄せで空になった窓は延ばさない() {
    // 画面はこの空の窓を見て、寄せずに1回だけ頼み直す。ここで延ばすと終わりが今の先頭を越える
    let sandbox = Sandbox::new("range-align-empty");
    let path = sandbox.file("寄せ.txt", b"ab\ncd");

    let chunk =
        hostfs::read_file_range(&path, 窓(1, 2, true), FILE_VIEW_LIMIT_MAX).expect("読めること");
    assert_eq!((chunk.start, chunk.end), (3, 3), "改行の直後で空になること");
    assert_eq!(chunk.text, "");
}

#[test]
fn 書く側は一括で読む線で断る() {
    let sandbox = Sandbox::new("write-whole-line");
    let size = WHOLE_TEXT_BYTES + 1;
    let path = sandbox.file("大きい.md", &vec![b'a'; size as usize]);
    let roots = 根(sandbox.path());
    // 先頭の窓の印（全文を読めていない状態）
    let stamp = hostfs::read_file_within(&path, FILE_VIEW_LIMIT_MAX)
        .expect("先頭の窓は読めること")
        .stamp;

    let err = hostfs::write_file(&path, "x", &stamp, &roots).expect_err("書き戻さないこと");

    assert_eq!(err.reason, HostFailure::TooLarge, "{}", err.detail);
    assert_eq!(
        std::fs::metadata(&path).expect("在ること").len(),
        3_145_729,
        "切り詰めて上書きされていないこと"
    );
}

// ───── 作る口・名前を変える口 ─────
// （`フォルダとファイルを追加できるようにしてほしい` 設計§7・テスト計画 TP2-1〜TP2-5）

#[test]
fn フォルダとファイルを作れる() {
    let sandbox = Sandbox::new("create-basic");
    let roots = 根(sandbox.path());

    let dir = hostfs::create_entry(sandbox.path(), "新しいフォルダ", EntryKind::Dir, &roots)
        .expect("フォルダを作れること");
    assert_eq!(dir.kind, EntryKind::Dir);
    assert!(Path::new(&dir.path).is_dir(), "フォルダが出来ること");

    let file = hostfs::create_entry(sandbox.path(), "新しい.md", EntryKind::File, &roots)
        .expect("ファイルを作れること");
    assert_eq!(file.kind, EntryKind::File);
    assert_eq!(
        std::fs::metadata(&file.path).expect("あること").len(),
        0,
        "空（0バイト）で作ること"
    );
}

#[test]
fn 既にある名前は上書きせずに断る() {
    let sandbox = Sandbox::new("create-exists");
    let roots = 根(sandbox.path());
    let file = sandbox.file("在る.md", "元の中身".as_bytes());

    let err = hostfs::create_entry(sandbox.path(), "在る.md", EntryKind::File, &roots)
        .expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Conflict);
    assert_eq!(
        std::fs::read_to_string(&file).expect("読めること"),
        "元の中身",
        "上書きしないこと"
    );
}

#[test]
fn 親が無ければ見つからないと答える() {
    let sandbox = Sandbox::new("create-noparent");
    let roots = 根(sandbox.path());

    let err = hostfs::create_entry(
        &sandbox.path().join("まだ無い"),
        "a.txt",
        EntryKind::File,
        &roots,
    )
    .expect_err("断ること");

    assert_eq!(err.reason, HostFailure::NotFound);
}

#[test]
fn 親がファイルならフォルダではないと答える() {
    let sandbox = Sandbox::new("create-parentfile");
    let roots = 根(sandbox.path());
    let file = sandbox.file("親.txt", b"x");

    let err = hostfs::create_entry(&file, "a.txt", EntryKind::File, &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::NotDirectory);
}

#[test]
fn 名前として使えないものは作らない() {
    let sandbox = Sandbox::new("create-badname");
    let roots = 根(sandbox.path());

    for bad in ["a/b", "..", "", "CON", "末尾."] {
        let err = hostfs::create_entry(sandbox.path(), bad, EntryKind::File, &roots).unwrap_err();
        assert_eq!(err.reason, HostFailure::InvalidName, "{bad:?} は断ること");
    }
}

#[test]
fn リンクは作れない() {
    let sandbox = Sandbox::new("create-symlink");
    let roots = 根(sandbox.path());

    let err = hostfs::create_entry(sandbox.path(), "link", EntryKind::Symlink, &roots)
        .expect_err("断ること");

    assert_eq!(err.reason, HostFailure::InvalidName);
}

#[test]
fn 根の外には作れない() {
    let sandbox = Sandbox::new("create-outside");
    // 根を空にすると、どこも許可されていない
    let err =
        hostfs::create_entry(sandbox.path(), "a.txt", EntryKind::File, &[]).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn 親のドットドットは実体で畳んでから判定する() {
    let sandbox = Sandbox::new("create-dotdot");
    let roots = 根(sandbox.path());
    let sub = sandbox.dir("sub");

    // **根の中へ戻る `..` は通る**（実体は根の中）
    hostfs::create_entry(&sub.join(".."), "ok.txt", EntryKind::File, &roots)
        .expect("根の中へ戻る .. は通ること");

    // **根の外へ出る `..` は断る**
    let err = hostfs::create_entry(
        &sandbox.path().join(".."),
        "外.txt",
        EntryKind::File,
        &roots,
    )
    .expect_err("断ること");
    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn 名前を変えられる() {
    let sandbox = Sandbox::new("rename-basic");
    let roots = 根(sandbox.path());
    let file = sandbox.file("前.md", "中身".as_bytes());

    let moved = hostfs::rename_entry(&file, "後.md", &roots).expect("変えられること");

    assert_eq!(moved.kind, EntryKind::File);
    assert!(!file.exists(), "元の名前は消えること");
    assert_eq!(
        std::fs::read_to_string(&moved.path).expect("読めること"),
        "中身",
        "中身は動かないこと"
    );
}

#[test]
fn 宛先が既にあるなら上書きせずに断る() {
    let sandbox = Sandbox::new("rename-exists");
    let roots = 根(sandbox.path());
    let from = sandbox.file("前.md", "元の中身".as_bytes());
    let to = sandbox.file("後.md", "先の中身".as_bytes());

    let err = hostfs::rename_entry(&from, "後.md", &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Conflict);
    assert_eq!(
        std::fs::read_to_string(&to).expect("読めること"),
        "先の中身",
        "宛先を上書きしないこと（Unix の rename は黙って置き換える）"
    );
}

#[test]
fn 同じ実体なら大小文字だけの改名を通す() {
    // **ext4 では大小無視の FS を再現できない。** 代わりに**ハードリンク**で
    // 「宛先が既にあるが同じ実体」という条件を直接作る（設計§7-2 の分岐）
    let sandbox = Sandbox::new("rename-same");
    let roots = 根(sandbox.path());
    let source = sandbox.file("README.md", "中身".as_bytes());
    let target = sandbox.path().join("readme.md");
    std::fs::hard_link(&source, &target).expect("同じ実体をもう1つの名前で持てること");

    let moved = hostfs::rename_entry(&source, "readme.md", &roots)
        .expect("同じ実体なら通すこと（上書きの危険が無い）");

    assert_eq!(moved.path, target.display().to_string());
    assert_eq!(
        std::fs::read_to_string(&moved.path).expect("読めること"),
        "中身"
    );
}

#[test]
fn 根の直下も名前を変えられる() {
    let sandbox = Sandbox::new("rename-rootchild");
    let roots = 根(sandbox.path());
    let file = sandbox.file("a.md", b"x");

    let moved = hostfs::rename_entry(&file, "b.md", &roots).expect("変えられること");

    assert_eq!(
        Path::new(&moved.path),
        sandbox.path().join("b.md"),
        "同じフォルダの中で名前だけが変わること"
    );
}

#[test]
fn 根の外の名前は変えられない() {
    let sandbox = Sandbox::new("rename-outside");
    let roots = 根(sandbox.path());
    // 根の外（親）に在るファイルを指す
    let outside = sandbox.path().join("..").join("rename-outside.txt");
    std::fs::write(&outside, b"x").expect("置けること");

    let err = hostfs::rename_entry(&outside, "別.txt", &roots).expect_err("断ること");
    let _ = std::fs::remove_file(&outside);

    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn 外を指すリンクを親にすると断る() {
    let sandbox = Sandbox::new("create-linkparent");
    let roots = 根(sandbox.path());
    let outside = std::env::temp_dir();
    let link = sandbox.path().join("外へのリンク");
    std::os::unix::fs::symlink(&outside, &link).expect("リンクを作れること");

    let err = hostfs::create_entry(&link, "a.txt", EntryKind::File, &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn リンク本体の名前は変えられるが行き先は動かない() {
    let sandbox = Sandbox::new("rename-link");
    let roots = 根(sandbox.path());
    let real = sandbox.file("実体.md", b"x");
    let link = sandbox.path().join("リンク.md");
    std::os::unix::fs::symlink(&real, &link).expect("リンクを作れること");

    let moved = hostfs::rename_entry(&link, "リンク2.md", &roots).expect("変えられること");

    assert_eq!(moved.kind, EntryKind::Symlink);
    let pointed = std::fs::read_link(&moved.path).expect("リンクのままであること");
    assert_eq!(pointed, real, "行き先は動かないこと");
}

#[test]
fn ファイルを消せる() {
    let sandbox = Sandbox::new("delete-file");
    let roots = 根(sandbox.path());
    let file = sandbox.file("消す.md", "中身".as_bytes());

    let deleted = hostfs::delete_entry(&file, &roots).expect("消せること");

    assert_eq!(deleted.kind, EntryKind::File);
    assert_eq!(
        deleted.path,
        file.display().to_string(),
        "呼び出し側の綴りを返すこと"
    );
    assert!(!file.exists(), "実体が消えること");
}

#[test]
fn 空のフォルダを消せる() {
    let sandbox = Sandbox::new("delete-empty-dir");
    let roots = 根(sandbox.path());
    let dir = sandbox.dir("空");

    let deleted = hostfs::delete_entry(&dir, &roots).expect("消せること");

    assert_eq!(deleted.kind, EntryKind::Dir);
    assert!(!dir.exists());
}

#[test]
fn 中身のあるフォルダは消さずに断る() {
    let sandbox = Sandbox::new("delete-nonempty");
    let roots = 根(sandbox.path());
    let dir = sandbox.dir("中身あり");
    sandbox.file("中身あり/a.md", b"x");

    let err = hostfs::delete_entry(&dir, &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Conflict);
    assert!(dir.exists(), "フォルダは残ること");
    assert!(
        dir.join("a.md").exists(),
        "中身も残ること（再帰削除しない）"
    );
}

#[test]
fn リンクは辿らずにリンクだけを消す() {
    let sandbox = Sandbox::new("delete-symlink");
    let roots = 根(sandbox.path());
    let target = sandbox.file("実体.md", b"x");
    let link = sandbox.path().join("リンク");
    std::os::unix::fs::symlink(&target, &link).expect("リンクを張れること");

    let deleted = hostfs::delete_entry(&link, &roots).expect("消せること");

    assert_eq!(deleted.kind, EntryKind::Symlink);
    assert!(
        std::fs::symlink_metadata(&link).is_err(),
        "リンクは消えること"
    );
    assert!(target.exists(), "指す先は残ること");
}

#[test]
fn 根の外は消せない() {
    let sandbox = Sandbox::new("delete-outside");
    let outside = sandbox.path().join("..").join("delete-outside.txt");
    std::fs::write(&outside, b"x").expect("置けること");

    let err = hostfs::delete_entry(&outside, &[]).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Denied);
    assert!(outside.exists());
}

#[test]
fn 無いものは消せない() {
    let sandbox = Sandbox::new("delete-missing");
    let roots = 根(sandbox.path());

    let err = hostfs::delete_entry(&sandbox.path().join("無い.md"), &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::NotFound);
}

// ───── 移す口 ─────
// （`フォルダやファイルをドラッグで移動できるようにする` 設計§2・テスト計画 TP2-6〜TP2-9）

#[test]
fn ファイルとフォルダを別のフォルダへ移せる() {
    let sandbox = Sandbox::new("move-basic");
    let roots = 根(sandbox.path());
    let from = sandbox.dir("元");
    let to = sandbox.dir("先");
    let file = from.join("メモ.md");
    std::fs::write(&file, "中身").expect("置けること");
    let inner = from.join("入れ物");
    std::fs::create_dir(&inner).expect("作れること");

    let moved = hostfs::move_entry(&file, &to, &roots).expect("ファイルを移せること");
    assert_eq!(moved.kind, EntryKind::File);
    assert!(to.join("メモ.md").is_file(), "移す先に在ること");
    assert!(!file.exists(), "元には残っていないこと");

    let moved = hostfs::move_entry(&inner, &to, &roots).expect("フォルダを移せること");
    assert_eq!(moved.kind, EntryKind::Dir);
    assert!(to.join("入れ物").is_dir(), "移す先に在ること");
    assert_eq!(
        moved.path,
        to.join("入れ物").display().to_string(),
        "返す綴りは移す先＋名前であること"
    );
}

#[test]
fn 同じ名前が移す先にあるときは上書きしない() {
    let sandbox = Sandbox::new("move-conflict");
    let roots = 根(sandbox.path());
    let from = sandbox.dir("元");
    let to = sandbox.dir("先");
    let file = from.join("同じ.md");
    std::fs::write(&file, "元の中身").expect("置けること");
    std::fs::write(to.join("同じ.md"), "先の中身").expect("置けること");

    let err = hostfs::move_entry(&file, &to, &roots).expect_err("断ること");

    assert_eq!(err.reason, HostFailure::Conflict);
    assert_eq!(
        std::fs::read_to_string(to.join("同じ.md")).expect("読めること"),
        "先の中身",
        "上書きしていないこと"
    );
}

#[test]
fn フォルダを自分自身や自分の子孫へは移せない() {
    let sandbox = Sandbox::new("move-cycle");
    let roots = 根(sandbox.path());
    let outer = sandbox.dir("外");
    let inner = outer.join("中");
    std::fs::create_dir(&inner).expect("作れること");

    let err = hostfs::move_entry(&outer, &inner, &roots).expect_err("子孫へは移せないこと");
    assert_eq!(err.reason, HostFailure::Conflict);
    assert!(inner.is_dir(), "断ったときに中身を壊していないこと");
}

#[test]
fn 移す先がフォルダでないとき・根の外のときは断る() {
    let sandbox = Sandbox::new("move-invalid");
    let roots = 根(sandbox.path());
    let from = sandbox.dir("元");
    let file = from.join("メモ.md");
    std::fs::write(&file, "中身").expect("置けること");

    let err = hostfs::move_entry(&file, &from.join("メモ.md"), &roots).expect_err("断ること");
    assert_eq!(err.reason, HostFailure::NotDirectory);

    let outside = Sandbox::new("move-outside");
    let err = hostfs::move_entry(&file, outside.path(), &roots).expect_err("断ること");
    assert_eq!(err.reason, HostFailure::Denied);
}

#[test]
fn 同じフォルダへの移動は何もしないで成功する() {
    let sandbox = Sandbox::new("move-same");
    let roots = 根(sandbox.path());
    let from = sandbox.dir("元");
    let file = from.join("メモ.md");
    std::fs::write(&file, "中身").expect("置けること");

    let moved = hostfs::move_entry(&file, &from, &roots).expect("成功すること");

    assert!(file.is_file(), "そのまま在ること");
    assert_eq!(moved.path, file.display().to_string());
}

// ───── フォルダを名前で探す（PJT 追加シートの「フォルダを探す」）─────

fn 探す(sandbox: &Sandbox, query: &str) -> protocol::fs::FolderSearchResult {
    hostfs::search_folders(sandbox.path(), query).expect("探せること")
}

fn 見つかった名前(result: &protocol::fs::FolderSearchResult, root: &Path) -> Vec<String> {
    result
        .hits
        .iter()
        .map(|hit| {
            Path::new(&hit.path)
                .strip_prefix(root)
                .expect("起点の下であること")
                .display()
                .to_string()
        })
        .collect()
}

#[test]
fn 深い所の未登録のフォルダも名前で見つかる() {
    let sandbox = Sandbox::new("search-deep");
    std::fs::create_dir_all(sandbox.path().join("a/b/c/d/MusicMix")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("a/other")).expect("作れること");

    let result = 探す(&sandbox, "mix");

    assert_eq!(
        見つかった名前(&result, sandbox.path()),
        vec!["a/b/c/d/MusicMix"]
    );
    assert!(!result.truncated);
}

#[test]
fn 飛ばす名前の中は探さず_そのフォルダ自身も出さない() {
    let sandbox = Sandbox::new("search-skip");
    // 飛ばす名前の中にだけ在る / 飛ばす名前そのもの / 隠しフォルダ
    std::fs::create_dir_all(sandbox.path().join("node_modules/hidden-mix")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("proj/target/mix-build")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("proj/.git/mix-objects")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("proj/venv")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join(".claude/mix-skills")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("real/mix")).expect("作れること");

    // 在るはずのものが当たる対照：飛ばさない側は見つかる
    let mix = 見つかった名前(&探す(&sandbox, "mix"), sandbox.path());
    assert_eq!(mix, vec!["real/mix"]);

    // 飛ばす名前そのものを検索語にしても出ない
    for skipped in ["node_modules", "target", ".git", "venv"] {
        let names = 見つかった名前(&探す(&sandbox, skipped), sandbox.path());
        assert!(
            names
                .iter()
                .all(|name| !name.ends_with(skipped) && !name.contains(&format!("{skipped}/"))),
            "{skipped} は候補に出ない：{names:?}"
        );
    }
}

#[test]
fn リンクはたどらない() {
    let sandbox = Sandbox::new("search-symlink");
    let outside = Sandbox::new("search-symlink-outside");
    std::fs::create_dir_all(outside.path().join("linked-mix")).expect("作れること");
    std::os::unix::fs::symlink(outside.path(), sandbox.path().join("door"))
        .expect("リンクを作れること");
    // リンク名そのものも、候補にならない
    std::os::unix::fs::symlink(outside.path(), sandbox.path().join("mix-link"))
        .expect("リンクを作れること");
    std::fs::create_dir_all(sandbox.path().join("own-mix")).expect("作れること");

    let names = 見つかった名前(&探す(&sandbox, "mix"), sandbox.path());

    assert_eq!(names, vec!["own-mix"]);
}

#[test]
fn 大文字小文字を区別せず_字の順番どおりに当たる() {
    let sandbox = Sandbox::new("search-subsequence");
    for name in ["Test_TTS-STT", "tools", "unrelated"] {
        std::fs::create_dir_all(sandbox.path().join(name)).expect("作れること");
    }

    let names = 見つかった名前(&探す(&sandbox, "TTS"), sandbox.path());
    assert_eq!(names, vec!["Test_TTS-STT"]);

    // 続いていなくてよいが、順番は守る
    assert_eq!(
        見つかった名前(&探す(&sandbox, "tts"), sandbox.path()),
        vec!["Test_TTS-STT"]
    );
    assert!(
        探す(&sandbox, "stt-tts").hits.is_empty(),
        "順番が逆なら当たらない"
    );
}

#[test]
fn 並びは同名_前方一致_続けて含む_順番どおり_の順で浅い方が先() {
    let sandbox = Sandbox::new("search-order");
    for path in [
        "deep/a/abc",
        "abc",
        "abcd",
        "xabc",
        "a_b_c",
        "zz/abc",
        "aa/abcz",
    ] {
        std::fs::create_dir_all(sandbox.path().join(path)).expect("作れること");
    }

    let names = 見つかった名前(&探す(&sandbox, "abc"), sandbox.path());

    assert_eq!(
        names,
        vec![
            // 同名：浅い順、同じ浅さではパスの辞書順
            "abc",
            "zz/abc",
            "deep/a/abc",
            // 前方一致：浅い方が先
            "abcd",
            "aa/abcz",
            // 続けて含む
            "xabc",
            // 順番どおりに含むだけ
            "a_b_c",
        ]
    );
}

#[test]
fn gitを持つフォルダにだけ_is_project_が立つ() {
    let sandbox = Sandbox::new("search-project");
    std::fs::create_dir_all(sandbox.path().join("with-mix/.git")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("plain-mix")).expect("作れること");

    let result = 探す(&sandbox, "mix");

    let flag = |name: &str| {
        result
            .hits
            .iter()
            .find(|hit| hit.path.ends_with(name))
            .map(|hit| hit.is_project)
    };
    assert_eq!(flag("with-mix"), Some(true));
    assert_eq!(flag("plain-mix"), Some(false));
}

#[test]
fn 深さは6段までで_それより深いものは探さない() {
    let sandbox = Sandbox::new("search-depth");
    std::fs::create_dir_all(sandbox.path().join("1/2/3/4/5/mix6")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("1/2/3/4/5/6/mix7")).expect("作れること");

    let names = 見つかった名前(&探す(&sandbox, "mix"), sandbox.path());

    assert_eq!(names, vec!["1/2/3/4/5/mix6"]);
}

#[test]
fn 見るフォルダの数の上限で打ち切ると_truncated_が立つ() {
    let sandbox = Sandbox::new("search-visited");
    for index in 0..10 {
        std::fs::create_dir_all(sandbox.path().join(format!("d{index}/mix{index}")))
            .expect("作れること");
    }

    // 対照：上限が足りていれば打ち切られず、全部見つかる
    let full =
        hostfs::search_folders_within(sandbox.path(), "mix", &hostfs::SearchLimits::default())
            .expect("探せること");
    assert!(!full.truncated);
    assert_eq!(full.hits.len(), 10);

    let limits = hostfs::SearchLimits {
        max_visited: 3,
        ..hostfs::SearchLimits::default()
    };
    let cut = hostfs::search_folders_within(sandbox.path(), "mix", &limits).expect("探せること");

    assert!(cut.truncated, "上限で切ったことが答えに載る");
    assert!(cut.hits.len() < 10);
}

#[test]
fn 時間の上限で打ち切ると_truncated_が立つ() {
    let sandbox = Sandbox::new("search-time");
    std::fs::create_dir_all(sandbox.path().join("a/mix")).expect("作れること");
    let limits = hostfs::SearchLimits {
        max_time: std::time::Duration::ZERO,
        ..hostfs::SearchLimits::default()
    };

    let result = hostfs::search_folders_within(sandbox.path(), "mix", &limits).expect("探せること");

    assert!(result.truncated);
}

#[test]
fn 返すのは200件までで_空の検索語は何も返さない() {
    let sandbox = Sandbox::new("search-cap");
    for index in 0..230 {
        std::fs::create_dir_all(sandbox.path().join(format!("mix{index:03}"))).expect("作れること");
    }

    assert_eq!(探す(&sandbox, "mix").hits.len(), 200);
    assert!(探す(&sandbox, "  ").hits.is_empty());
}

#[test]
fn 隠しフォルダ自身は見つかるが_その子は探さない() {
    let sandbox = Sandbox::new("search-hidden");
    std::fs::create_dir_all(sandbox.path().join(".claude/mix-skills")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("proj/.claude/mix-inner")).expect("作れること");
    std::fs::create_dir_all(sandbox.path().join("real/mix")).expect("作れること");

    // 隠しフォルダ自身は候補に出る（ハーネスの追加シートが要る）
    let names = 見つかった名前(&探す(&sandbox, "claude"), sandbox.path());
    assert_eq!(names, vec![".claude", "proj/.claude"]);

    // その中は探さない。対照：隠しでない所の子は見つかる
    let names = 見つかった名前(&探す(&sandbox, "mix"), sandbox.path());
    assert_eq!(names, vec!["real/mix"]);

    // 探し始める場所そのものが隠しフォルダなら、中を探す
    let inside = sandbox.path().join(".claude");
    let result = hostfs::search_folders(&inside, "mix").expect("探せること");
    assert_eq!(見つかった名前(&result, &inside), vec!["mix-skills"]);
}
