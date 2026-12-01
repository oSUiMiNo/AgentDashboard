//! 書き込みを許可する場所の規則（ファイルビュアにエディタ機能を追加 設計§3）。
//!
//! # 規則はこのモジュールの1つだけである
//!
//! 「そのパスは、許可された根の配下か」を決めるのは [`is_under`] ただ1つ。
//! サーバと PC の2箇所でこれを呼ぶが、**それは規則が2つあるという意味ではない**。
//! 2箇所あるのは**この関数へ渡す材料を用意する場所**であって、規則そのものはここにしか
//! 無い。**ここを直せば両方が同時に直る。**
//!
//! | 誰が | 何を渡すか | なぜそこでしか確かめられないか |
//! |---|---|---|
//! | サーバ | **字句**（`..` を畳んだ文字列） | 画面と CLI を素通りさせないため、入口で速く断る |
//! | PC | **実体**（`canonicalize` したパス） | リンクの解決はファイルシステムに触るので、当該の機械にしかできない |
//!
//! # 畳むのは呼ぶ側の仕事である
//!
//! この関数は**文字列しか見ない**。`..` を畳んだりリンクを辿ったりはしない。
//! ここで畳むと「材料を用意する場所」が3つになり、どれが正なのか読めなくなる。
//!
//! # ブラウザ側の同名の関数は、表示用である
//!
//! `web/src/lib/hostfs.ts` の `isUnder` は**画面の見せ方を決めるためのもの**で、
//! 「保存ボタンを出すか」にしか使わない。**弾く責任は持たない。正はこちら側である。**
//!
//! # ハンドラの中へ判定を書かないこと
//!
//! 書くと本当に二重実装になり、[`crate::fs`] の口が増えたときに三重になる。
//! 内側かどうかを見るときは、必ずここを通す。

/// `path` が `root` そのものか、その内側にあるか。
///
/// **区切りまで見る。** 素の前方一致で書くと、`/dev/app` の内側の判定に
/// `/dev/app-old` や `/dev/app2` が通ってしまう。名前の頭が同じ兄弟フォルダは
/// 珍しくないので、**許可した根の外へ抜ける道**がそこに残る。
///
/// **大文字小文字は区別する。** 独自に小文字化しない——照合を緩める方向の改変は、
/// 緩めすぎた分がそのまま穴になる。
pub fn is_under(root: &str, path: &str) -> bool {
    path == trim_end(root) || path.starts_with(&prefix_of(root))
}

/// いずれかの根の配下か。**一覧が空なら、どこへも書けない。**
///
/// 既定を「空＝全部許可」にしてはいけない。設定を書き忘れた利用者が、
/// いちばん緩い状態で使うことになる。
pub fn is_writable(roots: &[String], path: &str) -> bool {
    roots.iter().any(|root| is_under(root, path))
}

/// 実際に効く根の一覧——**設定の根に、その利用者のプロジェクトの配下を足したもの**。
///
/// # プロジェクトを足すのはコードの側である（設計§3-5）
///
/// 設定に書かせると、プロジェクトを足すたびに設定も直す必要が出る。
/// **`writable_roots` の既定は空のまま**で、ここで足す。
///
/// # 「いま開いているもの1つ」ではなく、引ける全部を足す
///
/// かつてここは根を1つ（`Option<&str>`）しか取らなかった。**画面が「いま開いている
/// プロジェクト」を申告する形を想定していた**が、採らない。
///
/// - **サーバはその文脈を持っていない。** 申告させると、**客体が申告した値で照合の
///   範囲が決まる**ことになる
/// - **得られる安全が薄い。** 弾きたいのは「他人の機械・他人の領域」であって、
///   **同じ利用者の別のプロジェクトではない**
/// - **呼ぶ側が持っている一覧は、既にアカウントと PC で絞られている。** そこから引けば
///   **申告に頼らず、かつ勝手に広がらない**
pub fn effective_roots(configured: &[String], projects: &[String]) -> Vec<String> {
    let mut roots: Vec<String> = Vec::with_capacity(configured.len() + projects.len());
    for root in projects.iter().chain(configured.iter()) {
        if root.is_empty() {
            continue;
        }
        let trimmed = trim_end(root).to_string();
        if !roots.contains(&trimmed) {
            roots.push(trimmed);
        }
    }
    roots
}

/// 末尾の区切りを落とす。**ルート（`/`）だけは落とさない。**
fn trim_end(path: &str) -> &str {
    if path.len() > 1 {
        path.strip_suffix('/').unwrap_or(path)
    } else {
        path
    }
}

/// 内側を表す前置き。**ルートは `//` にしない**（そこだけ区切りが元から在る）。
fn prefix_of(root: &str) -> String {
    let base = trim_end(root);
    if base.ends_with('/') {
        base.to_string()
    } else {
        format!("{base}/")
    }
}

/// 親のパスへ子の名前を足す。**区切りは親の最後の区切りを真似る**（設計§5-3）。
///
/// # なぜ規則をここに置くか
///
/// サーバ（REST の宛先の組み立て）と PC（作った・変えた後の `EntryRef` の綴り）の
/// **両方が同じ規則を要る**。画面が持っているパスの綴りを崩さないためで、片方に
/// 書くと必ず食い違う。`is_under` と同じく、**規則はここに1つだけ置く**。
pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        return name.to_string();
    }
    let sep = match (parent.rfind('/'), parent.rfind('\\')) {
        (Some(f), Some(b)) if f > b => '/',
        (Some(_), Some(_)) => '\\',
        (Some(_), None) => '/',
        (None, Some(_)) => '\\',
        (None, None) => '/',
    };
    if parent.ends_with(sep) {
        format!("{parent}{name}")
    } else {
        format!("{parent}{sep}{name}")
    }
}

/// `path` が**根そのもの**か（根の内側ではなく、根と同一か）。
///
/// 改名で「プロジェクトや設定の根そのもの」を動かすと、登録が指す実体が消えて
/// 一覧が開けなくなる。内側か（[`is_writable`]）とは別の問いなので、別に置く。
pub fn is_root(roots: &[String], path: &str) -> bool {
    let path = trim_end(path);
    roots.iter().any(|root| trim_end(root) == path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    // --- テスト計画 3-1 の4項目 ---

    #[test]
    fn 畳んだ結果が根の外を指すなら断る() {
        // `..` を畳むのは呼ぶ側の仕事なので、**畳んだ後の文字列**を渡す形で確かめる。
        assert!(!is_under("/home/u/pjt", "/etc/passwd"));
        assert!(!is_under("/home/u/pjt", "/home/u"));
    }

    #[test]
    fn 解決済みの外向きパスを断る() {
        // リンクの実解決は PC 側の仕事。ここで確かめるのは
        // 「`canonicalize` の結果が外を指していたら断る」ことだけである。
        assert!(!is_under("/home/u/pjt", "/var/tmp/somewhere"));
    }

    #[test]
    fn 頭が同じ兄弟フォルダを通さない() {
        // 素の前方一致で書くと、ここが通ってしまう。
        assert!(!is_under("/dev/app", "/dev/app-old"));
        assert!(!is_under("/dev/app", "/dev/app2"));
        assert!(!is_under("/dev/app", "/dev/app-old/src/main.rs"));
        assert!(is_under("/dev/app", "/dev/app/src/main.rs"));
    }

    #[test]
    fn 絶対パスで直接外を指すなら断る() {
        assert!(!is_under("/home/u/pjt", "/etc/shadow"));
    }

    // --- 規則の細部（設計§3-2） ---

    #[test]
    fn 根そのものは内側とみなす() {
        assert!(is_under("/dev/app", "/dev/app"));
        assert!(is_under("/dev/app/", "/dev/app"));
    }

    #[test]
    fn 根の末尾の区切りは結果を変えない() {
        assert_eq!(
            is_under("/dev/app", "/dev/app/src"),
            is_under("/dev/app/", "/dev/app/src")
        );
        assert!(is_under("/dev/app/", "/dev/app/src"));
    }

    #[test]
    fn 根がルートのとき二重の区切りを作らない() {
        assert!(is_under("/", "/etc/passwd"));
        assert!(is_under("/", "/"));
    }

    #[test]
    fn 許可する場所がいずれか1つに当たれば書ける() {
        let allowed = roots(&["/dev/app", "/home/u/notes"]);
        assert!(is_writable(&allowed, "/home/u/notes/todo.md"));
        assert!(is_writable(&allowed, "/dev/app/src/main.rs"));
        assert!(!is_writable(&allowed, "/etc/passwd"));
    }

    #[test]
    fn 許可する場所の一覧が空ならどこへも書けない() {
        assert!(!is_writable(&[], "/home/u/notes/todo.md"));
        assert!(!is_writable(&[], "/"));
    }

    // --- 実際に効く根の組み立て ---

    #[test]
    fn 開いているプロジェクトはコードの側で足される() {
        let effective = effective_roots(&[], &roots(&["/dev/app"]));
        assert_eq!(effective, roots(&["/dev/app"]));
        assert!(is_writable(&effective, "/dev/app/src/main.rs"));
    }

    #[test]
    fn 設定の根とプロジェクトの両方が効く() {
        let effective = effective_roots(&roots(&["/home/u/notes"]), &roots(&["/dev/app"]));
        assert!(is_writable(&effective, "/dev/app/src/main.rs"));
        assert!(is_writable(&effective, "/home/u/notes/todo.md"));
        assert!(!is_writable(&effective, "/etc/passwd"));
    }

    #[test]
    fn 同じ根を二重に持たない() {
        let effective = effective_roots(&roots(&["/dev/app", "/dev/app/"]), &roots(&["/dev/app"]));
        assert_eq!(effective, roots(&["/dev/app"]));
    }

    #[test]
    fn 引けるプロジェクトは全部効く() {
        // **「いま開いているもの1つ」に絞らない**（設計§3-5）。申告させると、
        // 客体が申告した値で照合の範囲が決まることになる
        let effective = effective_roots(&[], &roots(&["/dev/app", "/dev/other"]));
        assert!(is_writable(&effective, "/dev/app/src/main.rs"));
        assert!(is_writable(&effective, "/dev/other/README.md"));
        assert!(!is_writable(&effective, "/dev/third/x.md"));
    }

    #[test]
    fn プロジェクトが無くても設定の根だけで効く() {
        let effective = effective_roots(&roots(&["/home/u/notes"]), &[]);
        assert_eq!(effective, roots(&["/home/u/notes"]));
        assert!(!is_writable(&effective, "/dev/app/src/main.rs"));
    }

    #[test]
    fn 子の名前は親の区切りを真似て足す() {
        assert_eq!(join("/tmp/x", "あ.md"), "/tmp/x/あ.md");
        assert_eq!(join("/tmp/x/", "あ.md"), "/tmp/x/あ.md");
        assert_eq!(join("C:\\work", "a.txt"), "C:\\work\\a.txt");
        // 親が空なら名前だけ（区切りを勝手に足さない）
        assert_eq!(join("", "a.txt"), "a.txt");
    }

    #[test]
    fn 根そのものかは内側かとは別に答える() {
        let roots = roots(&["/dev/app/"]);
        assert!(is_root(&roots, "/dev/app"));
        assert!(is_root(&roots, "/dev/app/"));
        assert!(!is_root(&roots, "/dev/app/src"));
        // 頭が同じ兄弟は根ではない（`is_under` の区切り判定と同じ厳しさ）
        assert!(!is_root(&roots, "/dev/app-old"));
    }
}
