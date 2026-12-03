//! 利用者の PC のフォルダとファイルを引く REST の口（イシューグループ_2026_0805_0514 設計§10）。
//!
//! # なぜ WebSocket ではないのか
//!
//! あちらは「起きたことを配る線」で、これは「聞いて答える線」である。性質の違うものを
//! 1本に混ぜると、片方の遅れがもう片方を引きずる（セルフホスト化フェーズ6 で実際に踏んだ）。
//! 履歴のページングが既に REST なので、並びも揃う。
//!
//! # 断り方を1か所に集める
//!
//! 状態コードの写しは [`status_of`] だけが持つ。経路ごとに書くと、**同じ失敗が口に
//! よって違うコードになる**——利用者から見ると「たまに動く」になり、原因へ辿れない。

use crate::{
    auth::Identity,
    session_host::{HostAskError, HostAskRequest},
    ws::AppState,
};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse as _,
};
use protocol::{
    AgentId,
    a2s::HostFailure,
    fs::{DirListing, EntryKind},
    ws::ProjectKind,
};

/// ローカルモードの `{host}`。
///
/// `SettingsView.model_tables` のキーが既にこの綴りを使っているので揃える（設計§10）。
pub const LOCAL_HOST: &str = "local";

/// `?path=…`。**フォルダの一覧では省略できる**（省略＝その PC のホーム。設計§26-2）。
#[derive(Debug, serde::Deserialize)]
pub struct DirQuery {
    pub path: Option<String>,
}

/// `?path=…&as=…`。中身の読み取りには「始まり」が無いので `path` は**必須**。
///
/// `as` を `Option<String>` で受けるのは [`LogsQuery`] と同じ理由である。列挙で受けると
/// 読めない綴りで **axum 自身の 400** が出て、[`refuse`] を通らない——同じ失敗が口に
/// よって違う言葉になり、「断り方を1か所に集める」が破れる。
///
/// **窓読み（`as=range`）の `offset`・`length`・`align` も、数を含めて文字列で受ける**——
/// 型で受けると、読めない値で同じく axum 自身の 400 が出る（`ファイル閲覧の上限を設定から
/// 変え、大きいものは流し読みする` 設計§5-1）。
///
/// **上限を表す引数は持たない。** 知らない引数（`limit`・`max_bytes` など）は serde が
/// 黙って捨てるので、ブラウザの言い値は上限に1バイトも効かない。上限はサーバが設定から
/// 決めて PC へ運ぶ（設計§5-2）。
#[derive(Debug, serde::Deserialize)]
pub struct PathQuery {
    pub path: String,
    #[serde(rename = "as")]
    pub shape: Option<String>,
    pub offset: Option<String>,
    pub length: Option<String>,
    pub align: Option<String>,
}

/// `?path=…&stamp=…`。**印は問い合わせ引数で渡す**——本文はファイルの中身そのものなので
/// 混ぜられない（`ファイルビュアにエディタ機能を追加` 設計§8-3）。
#[derive(Debug, serde::Deserialize)]
pub struct WriteQuery {
    pub path: String,
    pub stamp: String,
}

/// `?path=<親>&name=<名前>&kind=dir|file`（`フォルダとファイルを追加できるようにしてほしい` 設計§5-1）。
///
/// **`kind` は文字列で受ける。** 列挙で受けると、読めない綴りで axum 自身の 400 が出て
/// [`refuse`] を通らない——同じ失敗が口によって違う言葉になる（[`LogsQuery`] と同じ理由）。
#[derive(Debug, serde::Deserialize)]
pub struct CreateEntryQuery {
    pub path: String,
    pub name: String,
    pub kind: String,
}

/// `?path=<元>&name=<新しい名前>`（設計§5-1）。
#[derive(Debug, serde::Deserialize)]
pub struct RenameEntryQuery {
    pub path: String,
    pub name: String,
}

/// `?path=<消す対象>`（追記 2026-12-01）。
#[derive(Debug, serde::Deserialize)]
pub struct DeleteEntryQuery {
    pub path: String,
}

/// `?path=<移す対象>&to=<移す先のフォルダ>`
/// （`フォルダやファイルをドラッグで移動できるようにする` 設計§2）。
#[derive(Debug, serde::Deserialize)]
pub struct MoveEntryQuery {
    pub path: String,
    pub to: String,
}

/// `?card=<カードID>`。**どのカードへの添付か**を決める（設計§3）。
#[derive(Debug, serde::Deserialize)]
pub struct CardQuery {
    pub card: String,
}

/// 生で返すときに必ず付ける CSP（`ファイル閲覧で画像とHTMLも表示する` 設計§5-3、
/// および `ファイルの中身に掛けた隔離を、script の1段だけ解く` 設計§3）。
///
/// # なぜヘッダで出すのか
///
/// **`sandbox` 指令は、URL を直接開かれたときにも効く唯一の鍵である。** `iframe` の
/// `sandbox` 属性は埋め込む側にしか付けられないので、これが無いと、この URL を直接
/// 開いた人の画面で他人の HTML が**ダッシュボードと同じ出自**で動く。
///
/// # script を1段だけ通してある
///
/// 許したのは `allow-scripts` と `script-src 'unsafe-inline'` の2段だけである。**理解
/// ドキュメントの作法が、文書内で完結するインライン script を許しているため**——落として
/// いることを誰にも知らせないので、読者は文書が壊れたと受け取る（設計§1-2）。
///
/// **`allow-same-origin` は書かない。** 両方付くと箱がダッシュボードと同じ出自を名乗れ、
/// script が自分で `sandbox` を外せる——鍵を渡したうえで「外してよい」と言うのと同じに
/// なる（設計§4-2）。`allow-popups` ／ `allow-modals` ／ `allow-forms` ／
/// `allow-top-navigation` も書かない。**要る文書が現れたときに、そのとき理由を添えて足す。**
///
/// **`default-src 'none'` は据え置く。** 取ってくる方向は1つも開いていない（設計§3-3）。
/// 緩めるときは**1つずつ**足して、理由を設計§3 へ書く。
pub const RAW_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; img-src data:; style-src 'unsafe-inline'; font-src data:";

/// プレビューの中を探すための、箱へ入れる係（`finder.js`）。
///
/// # なぜ中へ入れるのか
///
/// 箱は `allow-same-origin` を持たないので**別の出自を名乗る**——親の画面からは中の
/// 文書に1バイトも触れない。これは隔離が効いている証拠であって、直すべき不具合では
/// ない。**だから親が中を探すのではなく、中に探す係を置いて指示だけを渡す。**
///
/// **隔離は1段も緩めていない。** 増えたのは「親と便りをやり取りする」道だけで、
/// `postMessage` は隔離された箱にも元から許されている。**`allow-same-origin` を
/// 足す案は採らなかった**——あれは `allow-scripts` と並ぶと、箱がダッシュボードと
/// 同じ出自を名乗れて script が自分で `sandbox` を外せる（下記 [`RAW_CSP`]）。
///
/// # 足すのは `as=preview` のときだけ
///
/// **「ブラウザで開く」（`as=raw`）には1バイトも足さない。** あちらは利用者が
/// ファイルそのものを見に行く道なので、こちらの都合で中身を変えない。
const FINDER_JS: &str = include_str!("finder.js");

/// プレビューの箱（`iframe`）の中へ入れる、スクロールバーの作法1枚
/// （`web/src/index.css` の「アプリ全体で1つの作法に揃える」と同じ決め）。
///
/// # なぜ中へ入れるのか
///
/// **箱は別の出自を名乗る**（`allow-same-origin` を持たない）ので、親の `index.css` は
/// 1バイトも届かない。触れていない箱のバーが既定の太さ・矢印つきのまま残っていた
/// （2026-12-02、利用者の指摘）。
///
/// # 足すのは `as=preview` のときだけ
///
/// **「ブラウザで開く」（`as=raw`）には足さない**（[`FINDER_JS`] と同じ理由）。
///
/// # 色だけは中性にする
///
/// 地は利用者の文書が決める（明るいことも暗いこともある）ので、白でも黒でも沈まない
/// 灰にする。帯は **`data-scroll-hot` の印が付いた箱だけ**色が出る——印を付ける係は
/// [`PREVIEW_HOT_JS`]（`:hover` では Chromium が描き直さないことを実測した）。
///
/// # 帯そのものの地も透明にする
///
/// アプリ全体の作法（`index.css` の `::-webkit-scrollbar`）と揃える。`-track` だけ
/// 透明にしても、帯そのものの地は別に描かれるので、両方を空けておく。
///
/// # 白い地は、文書が持っていないときだけ足す
///
/// **プレビューの `iframe` に `bg-white` を置いてはいけない。** 箱の地は
/// スクロールバーの溝にも回り込むので、溝を透明にしていると**暗い画面の右端に白い帯**
/// が残る（2026-12-03 の実測。利用者の指摘「背景色はつけないで」）。
///
/// **`html` に無条件で白を敷いてもいけない。** `body` にだけ地を書いた文書では、
/// body の地がキャンバスへ伝播しなくなり、body の箱の外（左右・下）が白くなる
/// （レビューで指摘・2026-12-03）。**どちらにも地が無いときだけ**、末尾の係
/// （[`PREVIEW_HOT_JS`]）が `html` を白くする。
const PREVIEW_CHROME_CSS: &str = "<style>\n\
html{--ad-scroll-ink:rgb(128 128 128/45%);--ad-scroll-ink-hover:rgb(128 128 128/70%)}\n\
*::-webkit-scrollbar{width:12px!important;height:12px!important;background:transparent!important}\n\
*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent!important}\n\
*::-webkit-scrollbar-button{display:none!important;width:0!important;height:0!important}\n\
*::-webkit-scrollbar-thumb{background:transparent!important;border-radius:999px!important;border:3px solid transparent!important;background-clip:content-box!important}\n\
[data-scroll-hot]::-webkit-scrollbar-thumb{background:var(--ad-scroll-ink)!important}\n\
[data-scroll-hot]::-webkit-scrollbar-thumb:hover{background-color:var(--ad-scroll-ink-hover)!important}\n\
@supports not selector(::-webkit-scrollbar){\n\
*{scrollbar-width:thin!important;scrollbar-color:transparent transparent!important}\n\
[data-scroll-hot]{scrollbar-color:var(--ad-scroll-ink) transparent!important}\n\
}\n\
</style>\n";

/// プレビューの中の箱に、ポインタが載っている間だけ帯を出す印を付ける係
/// （`web/src/lib/scrollHot.ts` と同じ理屈を、箱の中だけで動く小さな形にしたもの）。
///
/// **`:hover` では駄目**な理由は [`PREVIEW_CHROME_CSS`] の注記のとおり。**指を離したら
/// 外す**のも本体と同じ——ホバーの無い機械では `pointerout` が次のタップまで来ない。
///
/// **変わった箱だけ触る。** スクロールするとポインタの下の要素は入れ替わるが、
/// `html` までの祖先はほとんど同じままである。毎回すべてを外して付け直すと、
/// **文書の根の属性まで書き換わり**、そのたびに文書全体の様式が計算し直される
/// （本体の `scrollHot.ts` で実測したのと同じ形）。
const PREVIEW_HOT_JS: &str = "(function(){\
var 印='data-scroll-hot',付けている=[];\
function 付ける(的){\
var 次=[],el;\
for(el=的;el&&el.setAttribute;el=el.parentElement)次.push(el);\
for(var i=0;i<付けている.length;i++){if(次.indexOf(付けている[i])<0)付けている[i].removeAttribute(印)}\
for(var j=0;j<次.length;j++){if(付けている.indexOf(次[j])<0)次[j].setAttribute(印,'')}\
付けている=次;\
}\
document.addEventListener('pointerover',function(e){付ける(e.target)},true);\
document.addEventListener('pointerout',function(e){if(e.relatedTarget===null)付ける(null)},true);\
document.addEventListener('pointerup',function(e){if(e.pointerType!=='mouse')付ける(null)},true);\
document.addEventListener('pointercancel',function(){付ける(null)},true);\
var 地=function(el){return el?getComputedStyle(el).backgroundColor:'rgba(0, 0, 0, 0)'};\
if(地(document.documentElement)==='rgba(0, 0, 0, 0)'&&地(document.body)==='rgba(0, 0, 0, 0)')document.documentElement.style.background='#fff';\
})()";

/// プレビューの HTML の末尾へ継ぐ1塊。**丸ごと返す道と流して返す道で同じもの**を使う。
fn preview_tail() -> Vec<u8> {
    let mut tail = Vec::with_capacity(
        PREVIEW_CHROME_CSS.len()
            + FINDER_TAIL_OPEN.len()
            + PREVIEW_HOT_JS.len()
            + FINDER_JS.len()
            + FINDER_TAIL_CLOSE.len()
            + 16,
    );
    tail.extend_from_slice(PREVIEW_CHROME_CSS.as_bytes());
    tail.extend_from_slice(FINDER_TAIL_OPEN);
    tail.extend_from_slice(PREVIEW_HOT_JS.as_bytes());
    tail.extend_from_slice(FINDER_TAIL_CLOSE);
    tail.extend_from_slice(FINDER_TAIL_OPEN);
    tail.extend_from_slice(FINDER_JS.as_bytes());
    tail.extend_from_slice(FINDER_TAIL_CLOSE);
    tail
}

/// `GET /api/hosts/{host}/dir?path=…`
pub async fn api_dir(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<DirQuery>,
) -> Result<Json<DirListing>, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let mut listing = state
        .agent
        .list_dir(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            query.path.as_deref(),
        )
        .await
        .map_err(refuse)?;
    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    鍵を伏せる(&mut listing, &harness_roots);

    // **根を2つに分ける**（設計§5-3）。伏せるのはハーネスの根だけで、
    // 「書けるか」は設定の根＋その利用者のプロジェクトで決める。1つにまとめると、
    // 鍵を伏せる範囲が全プロジェクトへ広がる。
    let writable_roots = writable_roots_for(&state, &identity, &host).await?;
    let fs_edit = fs_edit_for(&state, &identity, &host).await;
    書けるかを入れる(&mut listing, fs_edit, &writable_roots);
    Ok(Json(listing))
}

/// 親のパスに子の名前を足す。**区切りは親の最後の区切りを真似る**（設計§5-3）。
///
/// 規則の実体は `protocol::path::join` に置いた——**PC 側も同じ規則を要る**
/// （作った・変えた後の `EntryRef` の綴り）。ここは名前だけ残して委ねる。
fn join_path(parent: &str, name: &str) -> String {
    protocol::path::join(parent, name)
}

/// パスの親を返す（[`join_path`] の逆。設計§5-2）。
///
/// **最後の `/` か `\` の手前まで**を返す。`/a/b` なら `/a`、`/a` なら `/`、
/// `C:\a\b` なら `C:\a`。区切りが無ければ空文字（相対の1階層）。
fn parent_of(path: &str) -> &str {
    let Some(i) = path.rfind(['/', '\\']) else {
        return "";
    };
    if i == 0 {
        // `/a` の親は根そのもの
        return &path[..1];
    }
    // `C:\a` の親はドライブの根 `C:\`
    if i == 2 && path.as_bytes().get(1) == Some(&b':') {
        return &path[..3];
    }
    &path[..i]
}

/// 一覧のフォルダ自身と各行に「書けるか」を入れる（設計§5-3）。
///
/// 行の宛先は**その行自身のパス**——名前変更の「元」であり、フォルダなら
/// 「中へ作る親」でもある。`fs_edit` を必ず掛けるので、名乗らない古い PC の一覧は全行偽になる。
fn 書けるかを入れる(listing: &mut DirListing, fs_edit: bool, roots: &[String]) {
    listing.writable = fs_edit && 書けるか(&listing.path, roots);
    for entry in &mut listing.entries {
        let 宛先 = join_path(&listing.path, &entry.name);
        entry.writable = fs_edit && 書けるか(&宛先, roots);
    }
}

/// その PC が「作る・名前を変える」を名乗っているか（設計§6）。
///
/// 名乗らない PC（古い版）と、名乗りを読めない場合は偽——**押して断られる形にしない**。
async fn fs_edit_for(state: &AppState, identity: &Identity, host: &str) -> bool {
    match parse_host(host) {
        // ローカルは同じ実行ファイルなので、常に新しい実装
        Ok(None) => true,
        Ok(Some(target)) => {
            match crate::gateway::capabilities_of_agent(
                state.registry.db(),
                identity.account_id,
                target,
            )
            .await
            {
                Ok(Some(capabilities)) => capabilities.supports_fs_edit,
                Ok(None) => {
                    警告はホストごとに一度(host, "PC が fs_edit を名乗っていません");
                    false
                }
                Err(err) => {
                    tracing::warn!(host = %host, "PC の名乗りを読めません: {err}");
                    false
                }
            }
        }
        Err(_) => false,
    }
}

/// 名乗りの警告を**ホストごとに1回だけ**出す。
///
/// 枝の一覧は画面から 10 秒ごとに引かれるので、毎回 `warn!` を出すとログが押し流される
/// （古い PC を繋いだままにすると、展開枝3つで 1 分に約18件）。**プロセス内で1回**に絞る。
fn 警告はホストごとに一度(host: &str, message: &str) {
    static 出した: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    let set = 出した.get_or_init(Default::default);
    let 初めて = set
        .lock()
        .map(|mut set| set.insert(host.to_string()))
        .unwrap_or(true);
    if 初めて {
        tracing::warn!(host = %host, "{message}（この警告はホストごとに1回だけ出します）");
    }
}

/// `GET /api/hosts/{host}/file?path=…[&as=raw]`
///
/// # 1つの口が2つの形を返す
///
/// **新しいルートを立てない**（設計§5-1）。台帳（`core/tests/cli_surface.toml`）は
/// ルート単位で数えており、鍵も `guard` の内側にある——口を増やすと、台帳・CLI・
/// アカウント分離の総当たりが芋づるで増える。
///
/// | `as` | 返すもの |
/// |---|---|
/// | 省略 | JSON の [`protocol::fs::FileContent`]。一括で読む線（3 MiB）を超えたら先頭の窓だけ＋`truncated` |
/// | `raw` | 生のバイト列 ＋ 4つのヘッダ。`<img>` と**「ブラウザで開く」**の宛先になる |
/// | `preview` | `raw` と同じ。**ただし HTML には探す係（[`FINDER_JS`]）を末尾へ足す** |
/// | `range` | 窓1つ（[`protocol::fs::FileChunk`]）。続きは返った `end` から頼む |
///
/// **`preview` を分けたのは、足す相手を1つに絞るためである。** 「ブラウザで開く」は
/// 利用者がファイルそのものを見に行く道なので、こちらの都合で中身を変えない。
///
/// # 上限はどの形でも同じ1つ
///
/// 設定の上限（[`crate::file_view::effective_limit`]）を**ここで1回だけ**読み、PC へ運ぶ
/// （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§5-2）。守るのは
/// 読む側（PC）で、ブラウザの言い値は使わない。
pub async fn api_file(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<PathQuery>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let ask = || HostAskRequest {
        account_id: identity.account_id,
        target,
    };
    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&query.path, &harness_roots) {
        note_key_refused("read", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルは画面から開けません".to_string(),
        ));
    }
    // 窓の引数は窓読みのときだけ。**受けたふりをしない**（読みもしない引数で頼み方が
    // 変わったように見えると、呼んだ側が誤りに気づけない）
    if query.shape.as_deref() != Some("range")
        && (query.offset.is_some() || query.length.is_some() || query.align.is_some())
    {
        return Err(refuse(HostAskError::BadRequest(
            "`offset`・`length`・`align` は `as=range` のときだけ使えます".to_string(),
        )));
    }
    let limit = crate::file_view::effective_limit(state.registry.db(), &state.file_view).await;
    let refused = |err: HostAskError| {
        note_refused(&err, limit, &host, identity.account_id);
        refuse(err)
    };

    match query.shape.as_deref() {
        None => {
            let mut content = state
                .agent
                .read_file_within(ask(), &query.path, limit)
                .await
                .map_err(refused)?;
            // **書けるかを決めるのはここだけ**（設計§8）。根を知っているのはサーバで、
            // PC は自分がどの口座に見えているかを知らない。**打てない相手に打てる姿を
            // 見せない**ために、読むときに一緒に返す。
            //
            // **`api_write_file` と同じ材料で判定する。** 別の綴りで判定すると
            // 「書けると言ったのに保存で断られる」が起きる——照合の入力を1つに揃える。
            // **だから `書けるか` を通す**（中で `..` を畳む）。畳まずに照合すると
            // `/dev/app/../../etc/passwd` が根の内側に見え、読みでは通って保存で断られる。
            let roots = writable_roots_for(&state, &identity, &host).await?;
            // 【エージェントの仮置き（利用者未承認）】先頭の窓だけのものは書き戻せないので、
            // 答えの側でも閉じる（設計§5-3）。画面も `truncated` で閉じるが、答えが
            // 「書ける」と言ったまま残ると、別の呼び手が取り違える
            content.writable = !content.truncated && 書けるか(&query.path, &roots);
            Ok(Json(content).into_response())
        }
        Some("range") => {
            let range = range_of(&query).map_err(refuse)?;
            let chunk = state
                .agent
                .read_file_range(ask(), &query.path, range, limit)
                .await
                .map_err(refused)?;
            Ok(Json(chunk).into_response())
        }
        Some("raw") | Some("preview") => {
            let 探せるように = query.shape.as_deref() == Some("preview");
            raw_file(
                &state,
                RawAsk {
                    account_id: identity.account_id,
                    target,
                    limit,
                    host: &host,
                },
                &query.path,
                探せるように,
            )
            .await
        }
        Some(other) => Err(refuse(HostAskError::BadRequest(format!(
            "`as` を読めません：{other}\n合うのは raw と preview と range です。"
        )))),
    }
}

/// 窓の頼み方を読む（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§5-1）。
///
/// **長さはサーバでも切り詰める**（PC も切り詰めるが、言い値をそのまま運ばない）。
fn range_of(query: &PathQuery) -> Result<protocol::fs::FileRange, HostAskError> {
    let offset = match query.offset.as_deref() {
        None => {
            return Err(HostAskError::BadRequest(
                "`as=range` には `offset` が要ります（読み始めるバイトの位置）".to_string(),
            ));
        }
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| HostAskError::BadRequest(format!("`offset` を数として読めません：{v}")))?,
    };
    let length = match query.length.as_deref() {
        None => protocol::fs::WINDOW_BYTES,
        Some(v) => v
            .parse::<u64>()
            .map_err(|_| HostAskError::BadRequest(format!("`length` を数として読めません：{v}")))?,
    };
    if length == 0 {
        return Err(HostAskError::BadRequest(
            "`length` に 0 は指定できません".to_string(),
        ));
    }
    let align_line = match query.align.as_deref() {
        None => false,
        Some("line") => true,
        Some(v) => {
            return Err(HostAskError::BadRequest(format!(
                "`align` を読めません：{v}\n合うのは line だけです。"
            )));
        }
    };
    Ok(protocol::fs::FileRange {
        offset,
        length: length.min(protocol::fs::RANGE_MAX_BYTES),
        align_line,
    })
}

/// 上限で断ったことを1行残す（設計§11-1）。
///
/// **パスは載せない**【エージェントの仮置き（利用者未承認）】——ファイル名に個人の情報が
/// 入りうる。断った理由と数で足りる。頼み方の誤り（400）と他人の PC（404）は出さない。
fn note_key_refused(op: &'static str, host: &str, account_id: uuid::Uuid) {
    tracing::info!(
        kind = "file_refused",
        reason = "key_file",
        op,
        host,
        account_id = %account_id,
        "鍵のファイルを画面から扱う道を断った"
    );
}

fn note_refused(err: &HostAskError, limit: u64, host: &str, account_id: uuid::Uuid) {
    let reason = match err {
        HostAskError::Failed {
            reason: HostFailure::TooLarge,
            ..
        } => "too_large",
        HostAskError::Failed {
            reason: HostFailure::Unavailable,
            ..
        } => "old_host",
        _ => return,
    };
    tracing::info!(
        kind = "file_refused",
        reason,
        limit,
        host,
        account_id = %account_id,
        "ファイル閲覧の上限で断った"
    );
}

/// `PUT /api/hosts/{host}/file?path=…&stamp=…` — ファイル1つを書き戻す
/// （`ファイルビュアにエディタ機能を追加` 設計§2-1）。
///
/// # なぜ新しい口なのか
///
/// [`api_file`] が `as=raw` で済ませたのは**同じ資源を別の形で返すだけ**だったからで、
/// こちらは**向きが逆**である。読む口に書く動作を足すと、
/// [`crate::session_host::SessionHost::read_file`] の doc が書いている「読むだけ」が
/// 嘘になる（[`api_attachment`] を別に作ったときと同じ作法）。
///
/// # 本文はファイルの中身そのもの
///
/// だから**印は問い合わせ引数で渡す**（設計§8-3）。本文へ混ぜられない。引数なら
/// CLI からも同じ形で渡せるので、台帳の1行に収まる。
///
/// # 入口で字句の照合をする
///
/// **画面だけで弾いても意味が無い**——同じ口は CLI と REST から直接叩ける。ここでは
/// `..` を畳んだ**字句**で確かめ、PC 側が `canonicalize` した**実体**でもう一度確かめる
/// （設計§3-1）。**規則は1つ（[`protocol::path::is_writable`]）で、確かめる場所が2つ**
/// あるだけである。**判定をここへ直接書かないこと。**
///
/// # 本文の上限
///
/// 本文の上限は [`crate::body_limit::WRITE_BODY_LIMIT`]（4 MiB）。超えたものは関数に入る前に
/// axum が断るので、その断りを日本語の文へ言い換えて返す（`text` を `Result` で受けるのはそのため）。
pub async fn api_write_file(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<WriteQuery>,
    text: Result<String, axum::extract::rejection::StringRejection>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let text = text.map_err(|rejection| {
        crate::body_limit::書き戻しの断り(&rejection, identity.account_id)
    })?;

    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&query.path, &harness_roots) {
        note_key_refused("write", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルは画面から書けません".to_string(),
        ));
    }
    let roots = writable_roots_for(&state, &identity, &host).await?;
    入口を通すか(&query.stamp, &query.path, &roots)
        .map_err(|断り| 断り.応答(&query.path, &roots))?;

    let written = state
        .agent
        .write_file(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &query.path,
            &text,
            &query.stamp,
            &roots,
        )
        .await
        .map_err(refuse)?;
    Ok(Json(written).into_response())
}

/// `POST /api/hosts/{host}/entry?path=…&name=…&kind=dir|file` — フォルダかファイルを1つ作る
/// （`フォルダとファイルを追加できるようにしてほしい` 設計§5-1・§5-2）。
///
/// # 処理の順
///
/// `parse_host` → `kind` → `check_name` → 鍵のファイル → 根 → PC。**名前の規則は
/// [`protocol::name::check_name`] の1つだけ**で、ここでも PC 側でも同じ関数を通る。
/// 字句の根の判定は [`書けるか`]、実体は PC 側——[`api_write_file`] と同じ2段である。
///
/// **鍵のファイルの判定に渡す根はハーネスの根だけ**（[`harness_roots_for`]）。
/// 書ける根（[`writable_roots_for`]）を渡すと、プロジェクトが正当に持つ `auth.json` の
/// 作成まで 403 になる。
pub async fn api_create_entry(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<CreateEntryQuery>,
) -> Result<Json<protocol::fs::EntryRef>, (StatusCode, String)> {
    let target = parse_host(&host)?;

    let kind = match query.kind.as_str() {
        "dir" => EntryKind::Dir,
        "file" => EntryKind::File,
        _ => {
            return Err(refuse(HostAskError::BadRequest(
                "kind は dir か file です".to_string(),
            )));
        }
    };

    // **trim 済みの名前を使う**（`check_name` の戻り値）
    let name = protocol::name::check_name(&query.name)
        .map_err(|problem| refuse(HostAskError::BadRequest(problem.detail())))?;

    let 宛先 = join_path(&query.path, &name);
    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&宛先, &harness_roots) {
        note_key_refused("create", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルは画面から作れません".to_string(),
        ));
    }

    let roots = writable_roots_for(&state, &identity, &host).await?;
    if !書けるか(&query.path, &roots) {
        return Err(入口の断り::許可の外.応答(&query.path, &roots));
    }

    let created = state
        .agent
        .create_entry(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &query.path,
            &name,
            kind,
            &roots,
        )
        .await
        .map_err(refuse)?;
    Ok(Json(created))
}

/// `POST /api/hosts/{host}/entry/rename?path=…&name=…` — 名前を変える（設計§5-1・§5-2）。
///
/// **元と宛先の両方が根の内側**でなければ断る（設計§5-2 の5）。宛先は「元の親」＋
/// 新しい名前で、[`parent_of`] と [`join_path`] で組み立てる。
///
/// **鍵のファイルは、元・宛先のどちらでも断る。** 設計は宛先の名前しか見ていなかったが、
/// 元が鍵ファイルのときに別名へ逃がしてから読ませる道を塞ぐため、元も見る
/// （メインの判断。実行レポートの「設計から変えた所」）。
pub async fn api_rename_entry(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<RenameEntryQuery>,
) -> Result<Json<protocol::fs::EntryRef>, (StatusCode, String)> {
    let target = parse_host(&host)?;

    let name = protocol::name::check_name(&query.name)
        .map_err(|problem| refuse(HostAskError::BadRequest(problem.detail())))?;

    let 親 = parent_of(&query.path);
    let 宛先 = if 親.is_empty() {
        name.clone()
    } else {
        join_path(親, &name)
    };

    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&query.path, &harness_roots) || 鍵のファイルか(&宛先, &harness_roots)
    {
        note_key_refused("rename", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルの名前は変えられません".to_string(),
        ));
    }

    let roots = writable_roots_for(&state, &identity, &host).await?;

    // **根そのものは動かせない。** 画面は根の名前変更を出さないが、API では通る。
    // 動かすとプロジェクトの登録が指す実体が消え、一覧が開けなくなる
    // （コードレビューの指摘への対応。設計§5-2）。**宛先の可否より先に見る**——
    // 根の親は根の外なので、後に置くと「許可の外」の 403 になって理由が伝わらない。
    if protocol::path::is_root(&roots, &fold_parents(&query.path)) {
        return Err((
            StatusCode::CONFLICT,
            "プロジェクトや設定の根は名前を変えられません".to_string(),
        ));
    }

    if !書けるか(&query.path, &roots) || !書けるか(&宛先, &roots) {
        return Err(入口の断り::許可の外.応答(&query.path, &roots));
    }

    let renamed = state
        .agent
        .rename_entry(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &query.path,
            &name,
            &roots,
        )
        .await
        .map_err(refuse)?;
    Ok(Json(renamed))
}

/// `DELETE /api/hosts/{host}/entry?path=…` — フォルダかファイルを消す（追記 2026-12-01）。
///
/// **中身ごとは消さない。** フォルダは空のときだけ（PC 側が `Conflict` で断る）。
/// **根そのものは消せない**（409）——消すとプロジェクトの登録が指す実体が消える。
/// **鍵のファイル**も消させない（409/403）。リンクは辿らずにリンク本体を消す。
pub async fn api_delete_entry(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<DeleteEntryQuery>,
) -> Result<Json<protocol::fs::EntryRef>, (StatusCode, String)> {
    let target = parse_host(&host)?;

    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&query.path, &harness_roots) {
        note_key_refused("delete", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルは画面から消せません".to_string(),
        ));
    }

    let roots = writable_roots_for(&state, &identity, &host).await?;

    // **根そのものは消せない。** 改名と同じ理由（設計§5-2）
    if protocol::path::is_root(&roots, &fold_parents(&query.path)) {
        return Err((
            StatusCode::CONFLICT,
            "プロジェクトや設定の根は消せません".to_string(),
        ));
    }

    if !書けるか(&query.path, &roots) {
        return Err(入口の断り::許可の外.応答(&query.path, &roots));
    }

    let deleted = state
        .agent
        .delete_entry(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &query.path,
            &roots,
        )
        .await
        .map_err(refuse)?;
    Ok(Json(deleted))
}

/// `POST /api/hosts/{host}/entry/move?path=…&to=…` — フォルダかファイルを別のフォルダへ
/// 移す（`フォルダやファイルをドラッグで移動できるようにする` 設計§2）。
///
/// **名前は変えず、親だけを変える。** 元と移す先の**両方**が根の内側でなければ断る。
/// 移す先はフォルダで、同じ名前が既にあれば PC 側が `Conflict` で断る。
///
/// **根そのものは動かせない。** 動かすとプロジェクトの登録が指す実体が消え、一覧が
/// 開けなくなる（改名・削除と同じ理由。設計§5-2）。
pub async fn api_move_entry(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<MoveEntryQuery>,
) -> Result<Json<protocol::fs::EntryRef>, (StatusCode, String)> {
    let target = parse_host(&host)?;

    let harness_roots = harness_roots_for(&state, &identity, &host).await?;
    if 鍵のファイルか(&query.path, &harness_roots) {
        note_key_refused("move", &host, identity.account_id);
        return Err((
            StatusCode::FORBIDDEN,
            "鍵のファイルは画面から移せません".to_string(),
        ));
    }

    /*
      **ハーネスの根の中のものは、その根の外へ移せない**
      （`フォルダやファイルをドラッグで移動できるようにする` のレビュー指摘）。

      名前だけを見る [`鍵のファイルか`] では、**フォルダごと**運ぶ道が抜ける——
      `~/.claude/profiles/.credentials.json` のような「鍵の名前でない入れ物の中の鍵」を、
      フォルダをプロジェクトへ移すだけで根の外へ出せてしまう。削除は空でないフォルダを
      断り、改名は親を変えられないので、この口だけが部分木を運べる
    */
    if let Some(根) = harness_roots
        .iter()
        .find(|根| protocol::path::is_under(根, &query.path))
    {
        if !protocol::path::is_under(根, &query.to) {
            return Err((
                StatusCode::CONFLICT,
                "設定フォルダ（ハーネス）の根の中は、その根の外へは移せません".to_string(),
            ));
        }
    }

    let roots = writable_roots_for(&state, &identity, &host).await?;

    // **根そのものは動かせない。** 改名・削除と同じ理由（設計§5-2）
    if protocol::path::is_root(&roots, &fold_parents(&query.path)) {
        return Err((
            StatusCode::CONFLICT,
            "プロジェクトや設定の根は移せません".to_string(),
        ));
    }

    // **外れたほうのパスを名指しする。** 移す先だけが外れているのに元を名指しすると、
    // 直せる場所とは違う所を直しに行く
    if !書けるか(&query.path, &roots) {
        return Err(入口の断り::許可の外.応答(&query.path, &roots));
    }
    if !書けるか(&query.to, &roots) {
        return Err(入口の断り::許可の外.応答(&query.to, &roots));
    }

    let moved = state
        .agent
        .move_entry(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &query.path,
            &query.to,
            &roots,
        )
        .await
        .map_err(refuse)?;
    Ok(Json(moved))
}

/// 入口で断る理由（`ファイルビュアにエディタ機能を追加` 設計§8-1・§8-2）。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum 入口の断り {
    /// 印が付いていない（設計§8-3）
    印が無い,
    /// 許可された場所の外（設計§8-2）
    許可の外,
}

impl 入口の断り {
    /// 断り文を組み立てる。**画面へそのまま出る**ので、直せる相手には直し方を添える。
    fn 応答(&self, path: &str, roots: &[String]) -> (StatusCode, String) {
        match self {
            Self::印が無い => (
                StatusCode::BAD_REQUEST,
                "`stamp` が要ります（読んだときの印をそのまま渡してください）".to_string(),
            ),
            // **どこなら書けるかを添える**（設計§8-2）。利用者が設定で直せる相手なので、
            // 「できません」で終わらせず足し方へ導く
            Self::許可の外 => {
                let allowed = if roots.is_empty() {
                    "いまは1つもありません".to_string()
                } else {
                    roots.join("\n  ")
                };
                (
                    StatusCode::FORBIDDEN,
                    format!(
                        "{path} は、保存を許可した場所の外です。\n\nいま許可されている場所：\n  {allowed}\n\n設定の writable_roots へ足すと書けるようになります。"
                    ),
                )
            }
        }
    }
}

/// 入口の判定（設計§3-1 の**字句**の段）。**純関数にしてある。**
///
/// # なぜ切り出すのか
///
/// この判定は**画面・REST・CLI の3経路すべてが通る唯一の門**である。ハンドラの中へ
/// 書くと、**確かめるにはサーバを丸ごと起こす**ことになり、実際には誰も確かめない。
/// 決める側を分けておけば、表を並べるだけで全経路ぶんの約束を固定できる
/// （この PJT が並べ替えや効果線で採っているのと同じ型）。
///
/// # ここで見るのは字句だけである
///
/// `..` を畳んでから照合する。**リンクは辿らない**——実体の解決はファイルシステムに
/// 触るので PC 側にしかできない（設計§3-1）。**規則そのもの
/// （[`protocol::path::is_writable`]）は両方から呼ぶ1つだけ**で、ここは材料を用意する
/// 側である。
pub(crate) fn 入口を通すか(
    stamp: &str,
    path: &str,
    roots: &[String],
) -> Result<(), 入口の断り> {
    // **印が付いていない要求は断る**（設計§8-3）。省けば上書きできる道を残すと、
    // 競合の検知は「印を付けた人だけが守られる」ものになる
    if stamp.trim().is_empty() {
        return Err(入口の断り::印が無い);
    }
    if !書けるか(path, roots) {
        return Err(入口の断り::許可の外);
    }
    Ok(())
}

/// 場所として書いてよいか（**印は見ない**）。
///
/// # 読む側と書く側で、同じものを呼ぶ
///
/// [`api_file`] は「打てる姿で出してよいか」を決めるためにこれを呼び、
/// [`入口を通すか`] は実際に断るために呼ぶ。**2つが別々に書かれていると、
/// 「書けると言ったのに保存で断られる」が起きる**——とくに `..` の扱いで割れる。
/// 畳む前の綴りで照合すると `/dev/app/../../etc/passwd` が根の内側に見えるので、
/// **畳むところまでを1つにまとめてある。**
pub(crate) fn 書けるか(path: &str, roots: &[String]) -> bool {
    protocol::path::is_writable(roots, &fold_parents(path))
}

/// 書いてよい場所の一覧を組み立てる（設計§3-5）。
///
/// **設定の根に、その利用者のプロジェクトの配下を足す。** プロジェクトを足すのは
/// **コードの側**で、`writable_roots` の既定は空のまま。
///
/// **「いま開いているプロジェクト」を画面に申告させない**——サーバはその文脈を持って
/// おらず、申告させると**客体が申告した値で照合の範囲が決まる**ことになる。一覧は
/// 既にアカウントと PC で絞られているので、そこから引けば勝手には広がらない。
async fn writable_roots_for(
    state: &AppState,
    identity: &Identity,
    host: &str,
) -> Result<Vec<String>, (StatusCode, String)> {
    let db = state.registry.db();
    let configured = crate::db::settings::writable_roots(db, identity.account_id).await;
    let rows = project_rows_of(state, identity).await?;
    let projects: Vec<String> = rows
        .iter()
        .filter(|row| row_is_on_host(row, host))
        .map(|row| row.path.clone())
        .collect();
    Ok(protocol::path::effective_roots(&configured, &projects))
}

async fn project_rows_of(
    state: &AppState,
    identity: &Identity,
) -> Result<Vec<crate::db::entity::projects::Model>, (StatusCode, String)> {
    crate::db::projects::list(state.registry.db(), identity.account_id)
        .await
        .map_err(|err| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("記録を読めません: {err}"),
            )
        })
}

fn row_is_on_host(row: &crate::db::entity::projects::Model, host: &str) -> bool {
    match crate::db::projects::from_column(row.agent_id) {
        Some(agent) => agent.0.to_string() == host,
        // ローカルモードの行。`local` を指しているときだけ効かせる
        None => host == LOCAL_HOST,
    }
}

async fn harness_roots_for(
    state: &AppState,
    identity: &Identity,
    host: &str,
) -> Result<Vec<String>, (StatusCode, String)> {
    let rows = project_rows_of(state, identity).await?;
    Ok(ハーネスの根(&rows, host))
}

fn ハーネスの根(rows: &[crate::db::entity::projects::Model], host: &str) -> Vec<String> {
    rows.iter()
        .filter(|row| ProjectKind::from_column(&row.kind) == ProjectKind::Harness)
        .filter(|row| row_is_on_host(row, host))
        .map(|row| row.path.clone())
        .collect()
}

fn 鍵のファイルか(path: &str, roots: &[String]) -> bool {
    let folded = fold_parents(path);
    let Some(name) = folded.rsplit('/').next() else {
        return false;
    };
    if !protocol::name::is_key_file_name(name) {
        return false;
    }
    (path.starts_with('~') && !roots.is_empty())
        || roots
            .iter()
            .any(|root| protocol::path::is_under(root, &folded))
}

fn 鍵を伏せる(listing: &mut DirListing, roots: &[String]) {
    if !roots
        .iter()
        .any(|root| protocol::path::is_under(root, &fold_parents(&listing.path)))
    {
        return;
    }
    listing.entries.retain(|entry| {
        entry.kind == EntryKind::Dir || !protocol::name::is_key_file_name(&entry.name)
    });
}

/// `..` を畳む（**字句だけ。リンクは辿らない**）。実体の解決は PC 側の仕事である
/// （設計§3-1）。
///
/// **畳むのは呼ぶ側の仕事**で、規則そのもの（`protocol::path`）は文字列しか見ない。
fn fold_parents(path: &str) -> String {
    let mut stack: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            other => stack.push(other),
        }
    }
    if path.starts_with('/') {
        format!("/{}", stack.join("/"))
    } else {
        stack.join("/")
    }
}

/// 添付を1枚置く（`メッセージに画像を添付できるようにする` 設計§3）。
///
/// # なぜ新しい口を作るのか
///
/// [`api_file`] が `as=raw` で済ませたのは、**同じ資源を別の形で返すだけ**だったからである。
/// こちらは**向きが逆で、資源も別**——「PC のファイルを見せる」ではなく「ブラウザの画像を
/// PC のディスクへ置く」。読む口に書く動作を足すと、[`crate::session_host::SessionHost`]
/// の doc が書いている「読むだけ。書く口は持たない」が嘘になる。
///
/// # 断り方
///
/// 媒体型は `Content-Type` から取る。表に無いものは **415**、大きすぎるものは **413**、
/// 他人のカードは **403**——[`status_of`] の写し表に従う。
///
/// 画素数が [`protocol::fs::MAX_IMAGE_PIXELS`] を超えるものは **422**（claude が読めないので、
/// 置く前に断る。画面はサーバの日本語の文をそのまま出す）。
///
/// 本文の上限（[`crate::body_limit::IMAGE_BODY_LIMIT`]）を超えたものは、関数に入る前に axum が
/// 断るので、その断りを日本語の文へ言い換えて返す（`body` を `Result` で受けるのはそのため）。
pub async fn api_attachment(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<CardQuery>,
    headers: axum::http::HeaderMap,
    body: Result<axum::body::Bytes, axum::extract::rejection::BytesRejection>,
) -> Result<axum::response::Response, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let ask = HostAskRequest {
        account_id: identity.account_id,
        target,
    };

    let card_id = protocol::CardId(query.card.parse().map_err(|_| {
        refuse(HostAskError::BadRequest(
            "card はカードIDである必要があります".to_string(),
        ))
    })?);

    let body = body.map_err(|rejection| {
        crate::body_limit::画像の断り(
            &rejection,
            crate::image_upload::cap(&state.file_view),
            "attachments",
            identity.account_id,
            true,
        )
    })?;

    // **設定の上限と比べる。** 本文の上限は天井（100 MiB）で、設定は DB にあるのでここで見る
    let limit = crate::image_upload::effective_limit(state.registry.db(), &state.file_view).await;
    if body.len() as u64 > limit {
        return Err(crate::body_limit::設定を超えた画像の断り(
            body.len(),
            limit,
            crate::image_upload::cap(&state.file_view),
            "attachments",
            identity.account_id,
            true,
        ));
    }

    // **媒体型はヘッダから取る。** 中身から推測すると、外したときに嘘の拡張子で置くことになる
    let media_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();

    // **claude が読めない画素数を、置く前に断る**（追加要件）。claude は画面に何も出さずに
    // 捨てるので、ここで言わないと「印が出ませんでした」としか伝わらない。読めない形は通す
    if let Some((幅, 高さ)) = crate::image_pixels::寸法(&body)
        && u64::from(幅) * u64::from(高さ) > protocol::fs::MAX_IMAGE_PIXELS
    {
        tracing::warn!(
            kind = "upload_refused",
            route = "attachments",
            account_id = %identity.account_id,
            status = 422u16,
            width = 幅,
            height = 高さ,
            "画像の画素数が claude の読める上限を超えたので断った"
        );
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            format!(
                "この画像は {幅}×{高さ} 画素で、claude が読める画素数（幅×高さで 16383×16383＝約2億6840万画素まで）を超えているため送れません。画素数を減らして（縮めて）から付け直してください"
            ),
        ));
    }

    let written = state
        .agent
        .write_blob(ask, card_id, &media_type, body.to_vec())
        .await
        .map_err(refuse)?;

    Ok(Json(written).into_response())
}

/// 生のバイト列で返す（設計§5-2・§5-3、および `ファイルの中身に掛けた隔離を、
/// script の1段だけ解く` 設計§5）。
///
/// # 種別で断らない
///
/// **どの拡張子も返す。** かつては媒体型を持たない種別を 415 で断っていたが、画面に
/// 「ブラウザで開く」を置いた以上、**押しても意味の無い相手にエラー画面を見せることに
/// なる**。表に無いものは `text/plain` で字として出す（設計§5-1）。
///
/// **`.js` を `text/javascript` で返さないことは変わっていない。** 危なさは種別の門では
/// なく型のほうで抑えており、`nosniff` と組んで `<script src>` から実行できない
/// （設計§5-3。2026-09-04 に実ブラウザで実測）。
///
/// **読めないものは、読めない理由で断られる。** バイナリ（NUL を含む）と非 UTF-8 は
/// この下の `read_file_within`（と流すときの窓読み）が落とすので、素のエラー画面には
/// ならない（設計§5-4）。
///
/// # 一括で読む線を超えたテキストは流して返す
///
/// 3 MiB を超えて設定の上限以下の HTML・SVG・テキストは、**プレビューの天井までなら**
/// 窓を繰り返し読んで流して返す（`ファイル閲覧の上限を設定から変え、大きいものは流し読み
/// する` 設計§5-4。[`stream_text`]）。天井を超えたら 413 で断る。
async fn raw_file(
    state: &AppState,
    ask: RawAsk<'_>,
    path: &str,
    探せるように: bool,
) -> Result<axum::response::Response, (StatusCode, String)> {
    let media_type = protocol::fs::media_type_of(path);
    let request = || HostAskRequest {
        account_id: ask.account_id,
        target: ask.target,
    };
    let refused = |err: HostAskError| {
        note_refused(&err, ask.limit, ask.host, ask.account_id);
        refuse(err)
    };
    let finder = 探せるように && protocol::fs::kind_of(path) == protocol::fs::FileKind::Html;

    // **作り方は種別で分かれる。** HTML と SVG はテキストなので既存の道から作れる。
    // 画像だけが新設のバイト列の道を通る（設計§5-2）。**画像は上限の設定に巻き込まない**
    // （`ファイル閲覧の上限を設定から変え、大きいものは流し読みする` 設計§9）
    let body = if protocol::fs::kind_of(path) == protocol::fs::FileKind::Image {
        state
            .agent
            .read_blob(request(), path)
            .await
            .map_err(refuse)?
            .data
    } else {
        let head = state
            .agent
            .read_file_within(request(), path, ask.limit)
            .await
            .map_err(refused)?;
        if head.truncated {
            // 一括で読む線を超えた。**丸ごと送ってよい大きさ（プレビューの天井）まで**は、
            // 窓を繰り返し読んで流して返す——サーバのメモリに載るのは窓1つぶんだけ
            // （設計§5-4）。天井を超えたら断る（ブラウザのタブが落ちる大きさを送らない）
            if head.bytes > crate::file_view::PREVIEW_MAX_BYTES {
                tracing::info!(
                    kind = "file_refused",
                    reason = "preview_ceiling",
                    bytes = head.bytes,
                    limit = ask.limit,
                    host = ask.host,
                    account_id = %ask.account_id,
                    "ブラウザへ丸ごと送れる大きさを超えたので断った"
                );
                return Err(refuse(HostAskError::Failed {
                    reason: HostFailure::TooLarge,
                    detail: format!(
                        "{path} は {}（{} バイト）で、ブラウザへ丸ごと送れる大きさ（{}）を超えています。ファイルビュアの生テキストで少しずつ読んでください",
                        protocol::fs::human_bytes(head.bytes),
                        head.bytes,
                        protocol::fs::human_bytes(crate::file_view::PREVIEW_MAX_BYTES),
                    ),
                }));
            }
            let stream = stream_text(StreamFrom {
                agent: std::sync::Arc::clone(&state.agent),
                account_id: ask.account_id,
                target: ask.target,
                path: path.to_string(),
                head,
                limit: ask.limit,
                finder,
                preview_html: finder,
                host: ask.host.to_string(),
            });
            // **`Content-Length` を付けない。** 流している間にファイルが変わりうるので、
            // 長さを先に約束できない（変わったら途中で打ち切る）
            return Ok((
                raw_headers(media_type),
                axum::body::Body::from_stream(stream),
            )
                .into_response());
        }
        head.text.into_bytes()
    };

    /*
        **探す係を足すのは HTML のときだけ。**

        `<script>` を本文の末尾へ継ぐので、**先頭には1バイトも触らない**——`DOCTYPE` の
        前に何かを差すと、ブラウザが互換モードへ落ちて**描き方そのものが変わる**。
        プレビューは見た目を写す面なので、そこを動かしてはいけない。

        **SVG には足さない。** あちらは `</svg>` の外に要素を置けないので、同じ手が
        使えない（無理に中へ差すと、文書の構造をこちらが書き換えることになる）。
    */
    let body = if finder {
        let mut 継いだ = body;
        継いだ.extend_from_slice(&preview_tail());
        継いだ
    } else {
        body
    };

    Ok((raw_headers(media_type), body).into_response())
}

/// 探す係を継ぐときの前後。**丸ごと返す道と流して返す道で同じ綴り**にする
const FINDER_TAIL_OPEN: &[u8] = b"\n<script>";
const FINDER_TAIL_CLOSE: &[u8] = b"</script>\n";

/// 生の口の4つのヘッダ。**丸ごと返す道と流して返す道で同じものを付ける**。
fn raw_headers(media_type: &'static str) -> [(axum::http::HeaderName, &'static str); 4] {
    [
        (axum::http::header::CONTENT_TYPE, media_type),
        // 宣言した型と違うものとして解釈させない。壊れた `.png` を HTML として
        // 読みに行かせないための1行
        (axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (axum::http::header::CONTENT_SECURITY_POLICY, RAW_CSP),
        // 鍵の内側の中身を、ブラウザの控えに残さない
        (axum::http::header::CACHE_CONTROL, "no-store"),
    ]
}

/// 生の口へ渡す、頼む相手と上限。
///
/// [`HostAskRequest`] は `Clone` を持たないので、流す繰り返しで毎回組み立てられるように
/// 2つの欄をばらして持つ。
struct RawAsk<'a> {
    account_id: uuid::Uuid,
    target: Option<AgentId>,
    limit: u64,
    host: &'a str,
}

/// 流して返すための材料（設計§5-4）。
struct StreamFrom {
    agent: std::sync::Arc<dyn crate::session_host::SessionHost>,
    account_id: uuid::Uuid,
    target: Option<AgentId>,
    path: String,
    /// 先頭の窓（`read_file_within` が返したもの。`truncated` が立っている）
    head: protocol::fs::FileContent,
    limit: u64,
    /// 最後に探す係を継ぐか（preview かつ HTML）。継いだら [`finish`] が落とす
    finder: bool,
    /// 打ち切るときに目に見える一言を足すか（preview かつ HTML）。
    ///
    /// **`finder` と同じ値で作るが、別の欄にしてある。** `finder` は探す係を1回だけ継ぐための
    /// 印で、継いだら落とす。打ち切りの判定は「この応答が箱へ描かれる HTML か」という別の問いなので、
    /// 1つの欄に2つの役目を持たせない
    preview_html: bool,
    host: String,
}

/// 流す繰り返しの段。
enum StreamStep {
    /// 先頭の窓をまだ返していない
    Head(StreamFrom),
    /// 次に `offset` から窓を読む
    Next(StreamFrom, u64),
    /// 本文を流し終えた。探す係を継ぐか決める
    Finish(StreamFrom),
    /// 打ち切りの一言を流し終えた。次の段でこの文の `Err` を流して接続を切る
    Fail(String),
    Done,
}

/// 打ち切りの一言を流してから、`Err` で切るまでに置く間。
///
/// **間を置かないと、一言が届かない**（2026-11-23 に試験で実測）。hyper 1.x の書き出しは、
/// 本文の塊を手元の箱へ積むと、送り出す前に次の塊を取りに来る。そこで `Err` が返ると、
/// 箱に積んだ一言を送らずに接続を閉じる。ここで一度「まだ無い」を返すと、hyper はその間に
/// 箱を送り出す。打ち切りは稀なので、待つのはそのときだけ
const ABORT_FLUSH_WAIT: std::time::Duration = std::time::Duration::from_millis(500);

/// 流して返すプレビュー（HTML）を、読んでいる間にファイルが変わって打ち切ったときの一言。
pub const ABORT_NOTICE_CHANGED: &str = "読んでいる間にこのファイルが変わったので、途中までしか表示していません。ファイルを開き直してください。";

/// 流して返すプレビュー（HTML）を、続きが読めずに打ち切ったときの一言。
pub const ABORT_NOTICE_READ_FAILED: &str = "このファイルの続きを読めなかったので、途中までしか表示していません。ファイルを開き直してください。";

/// 打ち切りの一言の前置き。切れた所で「開いているかもしれないもの」を閉じてから一言を出す。
///
/// - コメントの中なら、`hidden` の span の中の `-->` で閉じる（コメントの外なら、隠れた span の字なので見えない）
/// - 属性値の中なら `"` か `'` と `>` で閉じる
/// - script・style・textarea・title・noscript・template の中なら終わりのタグで閉じる
///   （開いていない終わりのタグは、HTML の構文では無視される）
///
/// それでも隠れる切れ方（`<plaintext>` の中など）は残るが、打ち切り自体が稀なので受け入れる。
pub const ABORT_NOTICE_OPEN: &str =
    "\n<span hidden>\"'>--></span></script></style></textarea></title></noscript></template>\n";

/// 流して返すプレビュー（HTML）を打ち切ったとき、届いた本文の末尾へ足す一言。
///
/// `iframe` は届いたところまでをそのまま描くので、`Err` で切るだけでは**半分の文書が
/// 完全なものに見える**（コードレビュー対応 2026-11-23 対応1）。打ち切ったことを人の目に
/// 見える形で残す。**先頭には1バイトも触らない**（末尾に足すだけ。`DOCTYPE` の前に差すと
/// 描き方が変わるため）。見た目は属性の style で付ける（[`RAW_CSP`] が `style-src 'unsafe-inline'`
/// を許している）。文書側の CSS に負けないよう `!important` を付ける。
fn abort_notice(message: &str) -> bytes::Bytes {
    format!(
        "{ABORT_NOTICE_OPEN}<div role=\"alert\" data-agentdashboard-abort=\"1\" style=\"position:fixed !important;top:0 !important;left:0 !important;right:0 !important;z-index:2147483647 !important;margin:0 !important;padding:8px 12px !important;background:#7a1f1f !important;color:#fff !important;font:14px/1.5 system-ui,sans-serif !important\">{message}</div>\n"
    )
    .into()
}

/// 窓を繰り返し読んで流して返す（設計§5-4）。
///
/// - **サーバのメモリに載るのは窓1つぶん**（`RANGE_MAX_BYTES`）
/// - **ローカルとリモートで同じ1本の道**（trait 越し）。片側だけ速くする近道を作らない
/// - 窓の印が先頭の印と違ったら（**読んでいる間にファイルが変わった**）、その場で打ち切る。
///   進まない窓（縮んだ等）も打ち切る——無限の繰り返しを作らない
/// - 打ち切りは `Err` を流して知らせる。hyper はチャンクの終わりの塊を送らずに接続を
///   閉じるので、受け手には「途中で切れた」と分かる。**成功の顔で全文と偽らない**
/// - **プレビュー（HTML）では、`Err` の前に目に見える一言（[`abort_notice`]）を末尾へ流す。**
///   `iframe` は届いたところまでを描くので、`Err` だけではプログラムの受け手（CLI・試験）にしか
///   途中で切れたと伝わらない。`as=raw` には足さない（元のバイト列そのままの口。CLI の
///   `--raw --out-file` が保存する）。SVG にも足さない（`</svg>` の外に要素を置けない）
fn stream_text(
    from: StreamFrom,
) -> impl futures_util::Stream<Item = Result<bytes::Bytes, std::io::Error>> + Send + 'static {
    futures_util::stream::unfold(StreamStep::Head(from), |step| async move {
        match step {
            StreamStep::Head(mut from) => {
                let text = std::mem::take(&mut from.head.text);
                let next = text.len() as u64;
                Some((Ok(bytes::Bytes::from(text)), StreamStep::Next(from, next)))
            }
            StreamStep::Next(from, offset) => {
                if offset >= from.head.bytes {
                    return finish(from);
                }
                let answer = from
                    .agent
                    .read_file_range(
                        HostAskRequest {
                            account_id: from.account_id,
                            target: from.target,
                        },
                        &from.path,
                        protocol::fs::FileRange {
                            offset,
                            length: protocol::fs::RANGE_MAX_BYTES,
                            align_line: false,
                        },
                        from.limit,
                    )
                    .await;
                match answer {
                    Ok(chunk) if chunk.stamp != from.head.stamp => abort_stream(
                        &from,
                        offset,
                        "changed",
                        None,
                        "読んでいる間にファイルが変わりました".to_string(),
                    ),
                    Ok(chunk) if chunk.end <= offset => abort_stream(
                        &from,
                        offset,
                        "read_failed",
                        Some("窓が進まない"),
                        "ファイルの続きを読めませんでした".to_string(),
                    ),
                    Ok(chunk) => {
                        let next = chunk.end;
                        Some((
                            Ok(bytes::Bytes::from(chunk.text)),
                            StreamStep::Next(from, next),
                        ))
                    }
                    Err(err) => {
                        let message = err.message();
                        abort_stream(
                            &from,
                            offset,
                            "read_failed",
                            Some(&message),
                            message.clone(),
                        )
                    }
                }
            }
            StreamStep::Finish(from) => finish(from),
            StreamStep::Fail(message) => {
                // 一言を送り出す間を置いてから切る（[`ABORT_FLUSH_WAIT`]）
                tokio::time::sleep(ABORT_FLUSH_WAIT).await;
                Some((Err(std::io::Error::other(message)), StreamStep::Done))
            }
            StreamStep::Done => None,
        }
    })
}

/// 流すのを打ち切る。ログを1行残し、プレビュー（HTML）なら目に見える一言を流してから、
/// そうでなければすぐに `Err` を流して切る（どちらも最後は `Err` で接続を切る）。
fn abort_stream(
    from: &StreamFrom,
    offset: u64,
    reason: &'static str,
    error: Option<&str>,
    message: String,
) -> Option<(Result<bytes::Bytes, std::io::Error>, StreamStep)> {
    aborted(from, offset, reason, error);
    if from.preview_html {
        let notice = if reason == "changed" {
            ABORT_NOTICE_CHANGED
        } else {
            ABORT_NOTICE_READ_FAILED
        };
        return Some((Ok(abort_notice(notice)), StreamStep::Fail(message)));
    }
    Some((Err(std::io::Error::other(message)), StreamStep::Done))
}

/// 本文を流し終えたあと。探す係を継ぐなら1塊で返して終わる。
fn finish(from: StreamFrom) -> Option<(Result<bytes::Bytes, std::io::Error>, StreamStep)> {
    if !from.finder {
        return None;
    }
    let tail = preview_tail();
    let mut from = from;
    from.finder = false;
    Some((Ok(bytes::Bytes::from(tail)), StreamStep::Finish(from)))
}

/// 流すのを打ち切ったことを1行残す（設計§11-1。始まりは出さず、打ち切りだけ）。
fn aborted(from: &StreamFrom, offset: u64, reason: &'static str, error: Option<&str>) {
    tracing::warn!(
        kind = "file_stream_aborted",
        reason,
        offset,
        bytes = from.head.bytes,
        host = %from.host,
        account_id = %from.account_id,
        error = error.unwrap_or(""),
        "ファイルを流して返す途中で打ち切った"
    );
}

/// `GET /api/hosts/{host}/logs?since=…&level=…&card=…&proc=…&grep=…&raw=…&sanitize=…`
///
/// **全欄を省略できる形にしてある**（ログ設計§25-8）。抽出子に必須の欄を持たせると、
/// 欠けたときに **axum 自身の 400** が [`refuse`] を通らずに出る——同じ失敗が口によって
/// 違う言葉になり、「断り方を1か所に集める」が破れる。欠けているかどうかはここで見て、
/// [`HostAskError::BadRequest`] へ寄せる。
pub async fn api_logs(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<LogsQuery>,
) -> Result<Json<protocol::logs::LogChunk>, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let wire = query.into_wire().map_err(refuse)?;
    let mut chunk = state
        .agent
        .read_log(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            &wire,
        )
        .await
        .map_err(refuse)?;
    // **どの PC のものかを埋めるのはここ。** PC は自分がどの綴りで呼ばれたかを
    // 知らない（自分の名前は名乗れるが、アカウントを跨ぐと一意でない）
    chunk.host = host;
    Ok(Json(chunk))
}

/// ログの絞り込み。**全欄が省略可**（上の理由）。
#[derive(Debug, Default, serde::Deserialize)]
pub struct LogsQuery {
    pub since: Option<String>,
    pub level: Option<String>,
    pub card: Option<String>,
    pub proc: Option<String>,
    pub grep: Option<String>,
    /// `--json` 相当。`grep` を当てる先を生の行にするか
    pub raw: Option<bool>,
    pub sanitize: Option<bool>,
}

impl LogsQuery {
    /// 線に載せる形へ。**読めない値はここで断る**（PC へは投げない）。
    fn into_wire(self) -> Result<protocol::logs::LogQuery, HostAskError> {
        let Some(since) = self.since else {
            // 既定を勝手に決めない。**どこからかを言わずにログを引くと、量が構成で変わる**
            return Err(HostAskError::BadRequest(
                "`since` は必須です（RFC3339・ミリ秒・UTC）".to_string(),
            ));
        };
        // 形だけ見る。**中身の意味（未来かどうか等）は見ない**——書き手の時計と
        // 読み手の時計はずれうるので、ここで弾くと正しい問いまで断ることになる
        if time::OffsetDateTime::parse(&since, &time::format_description::well_known::Rfc3339)
            .is_err()
        {
            return Err(HostAskError::BadRequest(format!(
                "`since` を RFC3339 として読めません：{since}"
            )));
        }
        let level = self.level.unwrap_or_else(|| "INFO".to_string());
        // **ここで断らないと、打ち間違いが相手の PC の落ち度になる。** 素通しすると
        // PC 側の切り出しが落ちて `Unsupported`（415）になり、読み手には
        // 「その PC は応じられません」としか見えない——直すべき場所を指していない
        if !protocol::logs::LEVELS.contains(&level.to_ascii_uppercase().as_str()) {
            return Err(HostAskError::BadRequest(format!(
                "`level` を読めません：{level}\n合うのは {} です。",
                protocol::logs::LEVELS.join(" / ").to_lowercase()
            )));
        }
        if let Some(pattern) = &self.grep {
            regex::Regex::new(pattern).map_err(|err| {
                HostAskError::BadRequest(format!("`grep` の正規表現が読めません：{err}"))
            })?;
        }
        Ok(protocol::logs::LogQuery {
            since,
            level,
            card: self.card,
            proc: self.proc,
            grep: self.grep,
            grep_on_raw: self.raw.unwrap_or(false),
            sanitize: self.sanitize.unwrap_or(false),
        })
    }
}

/// `GET /api/hosts/{host}/resources`
///
/// その PC の空きメモリと、**いま何枚起こし直せるか**（起こし直し設計§18-4）。
///
/// **押した瞬間にだけ聞く口である。** 定期的に運ばないのは、メモリが秒単位で動くので
/// **古い値を配るだけ**になり、経路と嵩だけが増えるため。「入るか」を知りたいのは
/// 押した瞬間の1回きりで、そのとき新しい値が要る。
pub async fn api_resources(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
) -> Result<Json<protocol::HostResources>, (StatusCode, String)> {
    let target = parse_host(&host)?;
    state
        .agent
        .host_resources(HostAskRequest {
            account_id: identity.account_id,
            target,
        })
        .await
        .map(Json)
        .map_err(refuse)
}

/// `POST /api/hosts/{host}/attachments/sweep` — 添付を掃く／下見する（メモ設計§10-2）。
///
/// # なぜ下見と本番が同じ口なのか
///
/// 要件10 は「1GB を超えたら**利用者に同意のダイアログを出してから**消す」と定めて
/// いる。**同意の画面に出した数のとおりに消えること**が同意の意味なので、口を分けると
/// 片方だけ直せてしまう。`apply` の真偽1つで分ける。
///
/// # 上限はアカウントの設定から読む
///
/// **PC 側の toml ではない**（§11-2 の追記）。`memo_max_bytes` は画面から変えられる
/// 設定で、**セルフホスト構成では toml に手が届かない**。
///
/// **起動時の掃除（`sweep_on_start`）はこの口を通らない**ので、**既存の振る舞いは
/// 1バイトも変わっていない。**
pub async fn api_attachment_sweep(
    State(state): State<AppState>,
    axum::Extension(identity): axum::Extension<Identity>,
    Path(host): Path<String>,
    Query(query): Query<SweepQuery>,
) -> Result<Json<protocol::AttachmentSweep>, (StatusCode, String)> {
    let target = parse_host(&host)?;
    let limits = crate::db::settings::memo_limits(state.registry.db(), identity.account_id)
        .await
        .unwrap_or_default();
    state
        .agent
        .sweep_attachments(
            HostAskRequest {
                account_id: identity.account_id,
                target,
            },
            crate::session_host::AttachmentSweepLimits {
                retention_days: limits.retention_days,
                // **DB の値を渡す**（§11-2 の追記）。toml の `attachment_max_bytes` は
                // 起動時の掃除が読んだまま——こちらは通らない
                max_bytes: limits.max_bytes,
                sweep_bytes: SWEEP_BYTES,
                apply: query.apply,
            },
        )
        .await
        .map(Json)
        .map_err(refuse)
}

/// 一度に掃く量（要件10 の 200MB）。
///
/// **「上限を下回るまで」ではない**——ここがログの掃除と違う（利用者の指定・2026-09-01）。
const SWEEP_BYTES: u64 = 200 * 1024 * 1024;

/// 掃除の下見か本番か。
#[derive(serde::Deserialize)]
pub struct SweepQuery {
    /// **既定は下見**（`false`）。**消すほうを既定にしない**——問い合わせのつもりで
    /// 叩いた口が消してしまう形は、同意を取る仕組みと矛盾する
    #[serde(default)]
    pub apply: bool,
}

/// `{host}` を宛先へ。**読めない綴りは「知らない PC」と同じ扱い**（設計§18）。
///
/// 言い分けると、綴りを変えながら叩いて何かを探れる余地ができる。
///
/// 枠の口（[`crate::projects`]）も同じ綴りを受けるので、**ここから借りる**。
/// 写しを持たせると、`LOCAL_HOST` の綴りを変えたときに片方だけ直る。
pub(crate) fn parse_host(host: &str) -> Result<Option<AgentId>, (StatusCode, String)> {
    if host == LOCAL_HOST {
        return Ok(None);
    }
    match host.parse::<uuid::Uuid>() {
        Ok(id) => Ok(Some(AgentId(id))),
        Err(_) => Err(refuse(HostAskError::UnknownHost)),
    }
}

pub(crate) fn refuse(err: HostAskError) -> (StatusCode, String) {
    (status_of(&err), err.message())
}

/// 断る理由を状態コードへ写す（設計§10）。
///
/// **ローカルとリモートで同じ写し方になる。** 境界が返すのは同じ型なので、
/// 構成によってコードが変わることがない（フェーズ1 の引き継ぎで心配していた点）。
pub fn status_of(err: &HostAskError) -> StatusCode {
    match err {
        // 他人の PC・知らない PC・繋がっていない PC を**言い分けない**
        HostAskError::UnknownHost => StatusCode::NOT_FOUND,
        // 「できない」ではなく「いまのこの相手ではできない」——更新すれば変わる
        HostAskError::Unsupported => StatusCode::CONFLICT,
        HostAskError::Timeout => StatusCode::GATEWAY_TIMEOUT,
        HostAskError::Unreachable(_) => StatusCode::SERVICE_UNAVAILABLE,
        HostAskError::Failed { reason, .. } => match reason {
            HostFailure::NotFound => StatusCode::NOT_FOUND,
            HostFailure::Denied => StatusCode::FORBIDDEN,
            // 「フォルダを頼んだらファイルだった」も、その名前では見つからないのと同じ
            HostFailure::NotDirectory => StatusCode::NOT_FOUND,
            HostFailure::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            // 設計§10 の表には無い5つ目。テキストとして扱えない、が最も近い
            HostFailure::Unsupported => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            // **その機械にその口が無い**（Linux 以外へメモリの空きを聞いた等）。
            // 415 へ寄せると「メディア型が非対応」という無関係な理由になり、
            // 押した人が何を直せばよいか分からない（コードレビュー対応8）
            HostFailure::Unavailable => StatusCode::NOT_IMPLEMENTED,
            // **読んだあとに他所で書き換えられていた**（設計§8-3）。403 へ寄せると
            // 権限の話に見えて、画面が「読み直す／上書きする」を出す手掛かりを失う
            HostFailure::Conflict => StatusCode::CONFLICT,
            // **名前として使えない**（`フォルダとファイルを追加できるようにしてほしい`
            // 設計§3）。利用者が直せる入力の話なので、100番台の 400 が正しい。
            // 403 へ寄せると権限の話に見えて、直す場所を誤らせる
            HostFailure::InvalidName => StatusCode::BAD_REQUEST,
        },
        // 頼み方が読めない。**PC は無関係**なので、相手のせいに見える 404 / 409 へ寄せない
        HostAskError::BadRequest(_) => StatusCode::BAD_REQUEST,
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;

    /// 許可された根の一覧を作る
    fn 根(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn 鍵のファイルは根の内側の名前の完全一致だけが当たる() {
        let roots = 根(&["/home/x/.claude"]);
        let 表: &[(&str, bool)] = &[
            ("/home/x/.claude/.credentials.json", true),
            ("/home/x/.claude/settings.json", false),
            ("/home/x/.claude/sub/auth.json", true),
            ("/home/x/proj/auth.json", false),
            ("/home/x/.claude/../proj/auth.json", false),
            ("/home/x/proj/../.claude/auth.json", true),
            ("~/.claude/.credentials.json", true),
            ("~/.claude/stats-cache.json", false),
            ("/home/x/.claude-old/auth.json", false),
            ("/home/x/.claude/auth.json.bak", false),
            ("/home/x/.claude/not-auth.json", false),
        ];
        for (path, expected) in 表 {
            assert_eq!(鍵のファイルか(path, &roots), *expected, "path = {path:?}");
        }
    }

    #[test]
    fn ハーネスの枠が無ければ鍵のファイルは何も止めない() {
        for path in [
            "/home/x/.claude/.credentials.json",
            "~/.claude/.credentials.json",
            "/home/x/proj/auth.json",
        ] {
            assert!(!鍵のファイルか(path, &[]), "path = {path:?}");
        }
    }

    fn 一覧(path: &str, entries: &[(&str, EntryKind)]) -> DirListing {
        DirListing {
            path: path.to_string(),
            entries: entries
                .iter()
                .map(|(name, kind)| protocol::fs::DirEntry {
                    name: (*name).to_string(),
                    kind: *kind,
                    is_project: false,
                    writable: false,
                })
                .collect(),
            truncated: false,
            writable: false,
        }
    }

    fn 名前(listing: &DirListing) -> Vec<&str> {
        listing.entries.iter().map(|e| e.name.as_str()).collect()
    }

    #[test]
    fn 一覧から鍵のファイルだけが消えフォルダは残る() {
        let roots = 根(&["/home/x/.claude"]);
        let entries = [
            (".credentials.json", EntryKind::File),
            ("settings.json", EntryKind::File),
            ("skills", EntryKind::Dir),
            ("auth.json", EntryKind::Symlink),
            ("auth.json.d", EntryKind::Dir),
            ("auth.json", EntryKind::Dir),
        ];
        let kept = vec!["settings.json", "skills", "auth.json.d", "auth.json"];

        let mut inside = 一覧("/home/x/.claude", &entries);
        鍵を伏せる(&mut inside, &roots);
        assert_eq!(名前(&inside), kept);

        let mut nested = 一覧("/home/x/.claude/sub", &entries);
        鍵を伏せる(&mut nested, &roots);
        assert_eq!(名前(&nested), kept);

        let mut outside = 一覧("/home/x/proj", &entries);
        鍵を伏せる(&mut outside, &roots);
        assert_eq!(outside.entries.len(), entries.len(), "根の外は何も消さない");

        let mut sibling = 一覧("/home/x/.claude-old", &entries);
        鍵を伏せる(&mut sibling, &roots);
        assert_eq!(
            sibling.entries.len(),
            entries.len(),
            "名前の前方一致は根の内側でない"
        );

        let mut no_roots = 一覧("/home/x/.claude", &entries);
        鍵を伏せる(&mut no_roots, &[]);
        assert_eq!(
            no_roots.entries.len(),
            entries.len(),
            "ハーネスの枠が無ければ何も消さない"
        );
    }

    #[test]
    fn 親の区切りを真似て子の名前を足す() {
        let 表: &[(&str, &str, &str)] = &[
            ("/dev/app", "a.md", "/dev/app/a.md"),
            ("/dev/app/", "a.md", "/dev/app/a.md"),
            ("/", "a", "/a"),
            ("C:\\Users\\x", "a.md", "C:\\Users\\x\\a.md"),
            ("C:\\Users\\x\\", "a.md", "C:\\Users\\x\\a.md"),
            ("~", "a", "~/a"),
        ];
        for (parent, name, expected) in 表 {
            assert_eq!(join_path(parent, name), *expected, "parent = {parent:?}");
        }
    }

    #[test]
    fn パスの親は最後の区切りの手前まで() {
        let 表: &[(&str, &str)] = &[
            ("/dev/app/a.md", "/dev/app"),
            ("/dev/app/", "/dev/app"),
            ("/a", "/"),
            ("C:\\Users\\x\\a.md", "C:\\Users\\x"),
            ("C:\\a", "C:\\"),
            ("a.md", ""),
        ];
        for (path, expected) in 表 {
            assert_eq!(parent_of(path), *expected, "path = {path:?}");
        }
    }

    #[test]
    fn 書けるかは根と能力の両方で決まる() {
        let roots = 根(&["/dev/app", "/home/u/notes"]);
        let entries = [("src", EntryKind::Dir), ("README.md", EntryKind::File)];

        let mut inside = 一覧("/dev/app", &entries);
        書けるかを入れる(&mut inside, true, &roots);
        assert!(inside.writable, "根の内側のフォルダは真");
        assert!(
            inside.entries.iter().all(|e| e.writable),
            "根の内側の行は真"
        );

        let mut outside = 一覧("/etc", &entries);
        書けるかを入れる(&mut outside, true, &roots);
        assert!(!outside.writable, "根の外のフォルダは偽");
        assert!(
            outside.entries.iter().all(|e| !e.writable),
            "根の外の行は偽"
        );

        let mut old_pc = 一覧("/dev/app", &entries);
        書けるかを入れる(&mut old_pc, false, &roots);
        assert!(!old_pc.writable, "名乗らない PC は偽");
        assert!(
            old_pc.entries.iter().all(|e| !e.writable),
            "名乗らない PC は全行偽"
        );

        // 鍵を伏せた後に印を付ける順序（消えた行には印を付けない）
        let harness = 根(&["/home/u/.claude"]);
        let entries = [
            (".credentials.json", EntryKind::File),
            ("settings.json", EntryKind::File),
        ];
        let mut hidden = 一覧("/home/u/.claude", &entries);
        鍵を伏せる(&mut hidden, &harness);
        書けるかを入れる(&mut hidden, true, &harness);
        assert_eq!(名前(&hidden), vec!["settings.json"]);
        assert!(hidden.writable);
        assert!(hidden.entries.iter().all(|e| e.writable));
    }

    #[test]
    fn ハーネスの根は種類と宛先で絞る() {
        let agent = uuid::Uuid::new_v4();
        let row = |agent_id: uuid::Uuid, path: &str, kind: ProjectKind| {
            crate::db::entity::projects::Model {
                id: uuid::Uuid::new_v4(),
                account_id: uuid::Uuid::new_v4(),
                agent_id,
                path: path.to_string(),
                created_at: 0,
                position: 0,
                kind: kind.as_str().to_string(),
            }
        };
        let rows = vec![
            row(
                crate::db::projects::LOCAL_AGENT,
                "/home/x/.claude",
                ProjectKind::Harness,
            ),
            row(
                crate::db::projects::LOCAL_AGENT,
                "/dev/app",
                ProjectKind::Project,
            ),
            row(agent, "/home/y/.codex", ProjectKind::Harness),
            row(agent, "/home/y/dev", ProjectKind::Project),
        ];
        assert_eq!(ハーネスの根(&rows, LOCAL_HOST), vec!["/home/x/.claude"]);
        assert_eq!(
            ハーネスの根(&rows, &agent.to_string()),
            vec!["/home/y/.codex"]
        );
        assert!(ハーネスの根(&rows, "知らないPC").is_empty());
    }

    /// **読むときの判定と、書くときの入口が、同じ答えを出すこと**（設計§8）。
    ///
    /// 画面は読むときの答えで「打てる姿を出すか」を決め、保存は入口で断る。
    /// **2つがずれると「書けると言ったのに保存で断られる」**——打った文が無駄になる。
    /// **実際に一度ずれた**：入口は `..` を畳んでから照合していたのに、読む側が
    /// 畳まずに照合していたので、`/dev/app/../../etc/passwd` が読みでは通っていた。
    #[test]
    fn 読むときの判定と入口の判定は一致する() {
        let roots = 根(&["/dev/app", "/home/u/notes"]);
        for path in [
            "/dev/app/src/main.rs",
            "/home/u/notes/todo.md",
            "/etc/passwd",
            "/dev/app-old/src/main.rs",
            "/dev/app2/x",
            "/dev/app/../../etc/passwd",
            "/dev/app/src/../README.md",
            "/dev/app",
        ] {
            let 読み = 書けるか(path, &roots);
            let 書き = 入口を通すか("24-17", path, &roots).is_ok();
            assert_eq!(読み, 書き, "読みと書きで答えが割れた：{path}");
        }
    }

    /// **読む側も親を畳んでから照合する。**
    ///
    /// 畳まないと、頭が根と同じ綴りなら何でも内側に見える。
    #[test]
    fn 読むときも親を畳んでから照合する() {
        let roots = 根(&["/dev/app"]);
        assert!(!書けるか("/dev/app/../../etc/passwd", &roots));
        assert!(書けるか("/dev/app/src/../README.md", &roots));
    }

    /// **根が1つも無ければ、どこも書けないと答える。**
    ///
    /// 既定が「書けない」に倒れることの担保（`FileContent::writable` の
    /// `#[serde(default)]` と同じ向き）。
    #[test]
    fn 根が無ければ読むときも書けないと答える() {
        assert!(!書けるか("/home/u/notes/todo.md", &[]));
    }

    #[test]
    fn 入口は許可された場所への書き込みを通す() {
        // **断る検査しか無いと、照合が常に false を返すよう壊れていても緑になる。**
        // 通る側を必ず1本置く
        assert_eq!(
            入口を通すか("24-17", "/dev/app/src/main.rs", &根(&["/dev/app"])),
            Ok(())
        );
    }

    #[test]
    fn 入口は許可された場所の外を断る() {
        assert_eq!(
            入口を通すか("24-17", "/etc/passwd", &根(&["/dev/app"])),
            Err(入口の断り::許可の外)
        );
    }

    #[test]
    fn 入口は畳んでから照合する() {
        // **畳まずに素で照合すると、この綴りが前置きに一致して通ってしまう**
        assert_eq!(
            入口を通すか("24-17", "/dev/app/../../etc/passwd", &根(&["/dev/app"])),
            Err(入口の断り::許可の外)
        );
        // 内側で行き来するだけなら通る
        assert_eq!(
            入口を通すか("24-17", "/dev/app/src/../README.md", &根(&["/dev/app"])),
            Ok(())
        );
    }

    #[test]
    fn 入口は頭が同じ兄弟フォルダを断る() {
        // **素の前方一致で書くと、ここが通ってしまう**（設計§3-2）
        for 外 in ["/dev/app-old/x.md", "/dev/app2/x.md"] {
            assert_eq!(
                入口を通すか("24-17", 外, &根(&["/dev/app"])),
                Err(入口の断り::許可の外),
                "{外} は根の外である"
            );
        }
    }

    #[test]
    fn 入口は印の無い要求を断る() {
        // **省けば上書きできる道を残さない**（設計§8-3）
        for 印 in ["", "   "] {
            assert_eq!(
                入口を通すか(印, "/dev/app/src/main.rs", &根(&["/dev/app"])),
                Err(入口の断り::印が無い)
            );
        }
    }

    #[test]
    fn 設定が空でもプロジェクトの根は効く() {
        // **プロジェクトを足すのはコードの側である**（設計§3-5）。
        // `writable_roots` の既定は空のまま
        let roots = protocol::path::effective_roots(&[], &根(&["/dev/app"]));
        assert_eq!(入口を通すか("24-17", "/dev/app/計画.md", &roots), Ok(()));
        assert_eq!(
            入口を通すか("24-17", "/dev/other/計画.md", &roots),
            Err(入口の断り::許可の外)
        );
    }

    #[test]
    fn 根が1つも無ければどこへも書けない() {
        // **既定を「空＝全部許可」にしてはいけない**（設計§3-5）
        assert_eq!(
            入口を通すか("24-17", "/dev/app/x.md", &[]),
            Err(入口の断り::許可の外)
        );
    }

    #[test]
    fn 断り文は許可されている場所を添える() {
        // 利用者が設定で直せる相手なので、「できません」で終わらせない（設計§8-2）
        let (status, body) = 入口の断り::許可の外.応答("/etc/passwd", &根(&["/dev/app"]));
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(
            body.contains("/dev/app"),
            "どこなら書けるかを出すこと: {body}"
        );
        assert!(body.contains("writable_roots"), "足し方へ導くこと: {body}");
    }

    #[test]
    fn 生で返すときのcspは字で固定する() {
        // **綴りを1つ字で書く。** 定数から組み立てると、崩れたときに一緒に動いて通る。
        // ここが崩れても画面は普通に動くので、気づく手段が他に無い（設計§3-1）
        assert_eq!(
            RAW_CSP,
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; img-src data:; style-src 'unsafe-inline'; font-src data:"
        );
        // 部品を名指しでも見る。並べ替えただけの崩れを、上の1本と別に捕まえる
        for piece in [
            "sandbox allow-scripts",
            "default-src 'none'",
            "script-src 'unsafe-inline'",
            "img-src data:",
            "style-src 'unsafe-inline'",
        ] {
            assert!(RAW_CSP.contains(piece), "{piece} が要る");
        }
        assert!(!RAW_CSP.contains("unsafe-eval"));
    }

    #[test]
    fn 緩めたのはscriptの1段だけである() {
        // **`allow-same-origin` を書かない。** `allow-scripts` と両方付くと、箱が
        // ダッシュボードと同じ出自を名乗れて自分で `sandbox` を外せる——隔離が実質
        // 消える（設計§4-2）。**ここが崩れても画面は普通に動く**ので、字で見る
        assert!(
            !RAW_CSP.contains("allow-same-origin"),
            "出自を名乗らせないこと"
        );
        // 足していない許可を1つずつ名指しする。**黙って増えないこと**が要点で、
        // 要る文書が現れたときに理由を添えて足す（設計§4-3）
        for 足していない in [
            "allow-popups",
            "allow-modals",
            "allow-forms",
            "allow-top-navigation",
            "allow-downloads",
            "allow-pointer-lock",
        ] {
            assert!(
                !RAW_CSP.contains(足していない),
                "{足していない} は足していないこと"
            );
        }
        // **取ってくる方向は閉じたまま。** ここが緩むと、開いただけで外部へ痕跡が残る
        // （`ファイル閲覧で画像とHTMLも表示する` 設計§6-3）
        assert!(
            RAW_CSP.contains("default-src 'none'"),
            "外は閉じたままのこと"
        );
        assert!(
            !RAW_CSP.contains("connect-src"),
            "通信を開く指定を持たないこと"
        );
    }

    #[test]
    fn 断る理由はすべて別の状態コードへ写る() {
        // **まとめて500にしない。** 利用者が直せるもの（権限・パス・版）が、
        // 直せないもの（サーバの不調）と同じ顔になると、直しようが無くなる
        assert_eq!(status_of(&HostAskError::UnknownHost), StatusCode::NOT_FOUND);
        assert_eq!(status_of(&HostAskError::Unsupported), StatusCode::CONFLICT);
        assert_eq!(
            status_of(&HostAskError::Timeout),
            StatusCode::GATEWAY_TIMEOUT
        );
        assert_eq!(
            status_of(&HostAskError::Unreachable("届きません".to_string())),
            StatusCode::SERVICE_UNAVAILABLE
        );

        let failed = |reason| HostAskError::Failed {
            reason,
            detail: String::new(),
        };
        assert_eq!(
            status_of(&failed(HostFailure::Denied)),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status_of(&failed(HostFailure::TooLarge)),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            status_of(&failed(HostFailure::NotFound)),
            StatusCode::NOT_FOUND
        );
        // **「テキストではない」と「その機械にその口が無い」を言い分ける**
        // （コードレビュー対応8）。同じ 415 に畳むと、Linux 以外へメモリの空きを
        // 聞いた人に「メディア型が非対応」という無関係な理由が出る
        assert_eq!(
            status_of(&failed(HostFailure::Unsupported)),
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        assert_eq!(
            status_of(&failed(HostFailure::Unavailable)),
            StatusCode::NOT_IMPLEMENTED
        );
        // 頼み方の誤りは**こちら側の話**。PC のせいに見えるコードへ寄せない
        assert_eq!(
            status_of(&HostAskError::BadRequest("読めません".to_string())),
            StatusCode::BAD_REQUEST
        );
    }

    /// ログの絞り込みは、**PC へ投げる前に**この場で検める（ログ設計§25-8）。
    mod ログの頼み {
        use super::*;

        fn asked(since: &str) -> LogsQuery {
            LogsQuery {
                since: Some(since.to_string()),
                ..Default::default()
            }
        }

        #[test]
        fn いつからを言わない頼みは断る() {
            // 既定を勝手に決めると、**同じ URL が構成によって違う量を返す**
            let err = LogsQuery::default().into_wire().expect_err("断ること");
            assert_eq!(status_of(&err), StatusCode::BAD_REQUEST);
            assert!(err.message().contains("since"), "{}", err.message());
        }

        #[test]
        fn 読めない時刻は投げる前に断る() {
            let err = asked("きのう").into_wire().expect_err("断ること");
            assert_eq!(status_of(&err), StatusCode::BAD_REQUEST);
        }

        #[test]
        fn 壊れた正規表現は投げる前に断る() {
            // 投げてから相手に断らせると、往復1回ぶんを捨てたうえに
            // **頼み方の誤りが「PC が応じない」側のコードで返る**
            let err = LogsQuery {
                grep: Some("[".to_string()),
                ..asked("2026-08-08T00:00:00.000Z")
            }
            .into_wire()
            .expect_err("断ること");
            assert_eq!(status_of(&err), StatusCode::BAD_REQUEST);
        }

        #[test]
        fn 読めない水位は投げる前に断る() {
            // 素通しすると PC 側の切り出しが落ちて 415 になり、読み手には
            // 「その PC は応じられません」としか見えない。**打ち間違いが相手の
            // 落ち度として報告される**ので、直すべき場所を指していない
            let err = LogsQuery {
                level: Some("しずか".to_string()),
                ..asked("2026-08-08T00:00:00.000Z")
            }
            .into_wire()
            .expect_err("断ること");
            assert_eq!(status_of(&err), StatusCode::BAD_REQUEST);
            // 読めなかった値と、合う値の一覧を出す
            assert!(err.message().contains("しずか"), "{}", err.message());
            assert!(err.message().contains("warn"), "{}", err.message());
        }

        #[test]
        fn 水位は大小文字を問わない() {
            for level in ["warn", "WARN", "Warn"] {
                let wire = LogsQuery {
                    level: Some(level.to_string()),
                    ..asked("2026-08-08T00:00:00.000Z")
                }
                .into_wire()
                .expect("通ること");
                assert_eq!(wire.level, level, "綴りはそのまま運ぶこと");
            }
        }

        #[test]
        fn 省略できる欄には既定が入る() {
            let wire = asked("2026-08-08T00:00:00.000Z")
                .into_wire()
                .expect("通ること");
            assert_eq!(wire.level, "INFO");
            assert!(!wire.grep_on_raw);
            assert!(!wire.sanitize);
            assert_eq!(wire.card, None);
        }

        #[test]
        fn 未来の時刻でも断らない() {
            // 書き手と読み手の時計はずれうる（設計§25-4）。**形だけ見て、意味は見ない**
            // ——ここで弾くと、ずれている PC への正しい問いまで断ることになる
            let wire = asked("2099-01-01T00:00:00.000Z")
                .into_wire()
                .expect("通ること");
            assert_eq!(wire.since, "2099-01-01T00:00:00.000Z");
        }
    }

    #[test]
    fn 読めない宛先は知らないpcと同じ言葉で断る() {
        // 綴りを変えながら叩いて存在を探れないこと（設計§18）
        let (code, message) = parse_host("これはUUIDではない").expect_err("断ること");
        assert_eq!(code, StatusCode::NOT_FOUND);
        assert_eq!(message, HostAskError::UnknownHost.message());
    }

    #[test]
    fn localは宛先なしとして読む() {
        assert_eq!(parse_host(LOCAL_HOST).expect("通ること"), None);
    }

    /// 窓読みの問い合わせ引数を組む
    fn 窓(offset: Option<&str>, length: Option<&str>, align: Option<&str>) -> PathQuery {
        PathQuery {
            path: "/tmp/a.txt".to_string(),
            shape: Some("range".to_string()),
            offset: offset.map(str::to_string),
            length: length.map(str::to_string),
            align: align.map(str::to_string),
        }
    }

    /// 断りの文を取り出す（頼み方の誤りは 400 の `BadRequest` になること）
    fn 断り(query: &PathQuery) -> String {
        match range_of(query) {
            Err(HostAskError::BadRequest(detail)) => detail,
            other => panic!("BadRequest で断るはず：{other:?}"),
        }
    }

    /// **窓の頼み方を読む**（`ファイル閲覧の上限を設定から変え、大きいものは流し読みする`
    /// 設計§5-1）。長さはサーバでも切り詰め、言い値をそのまま運ばない。
    #[test]
    fn 窓の頼み方を読む() {
        assert!(断り(&窓(None, None, None)).contains("`offset` が要ります"));
        assert!(断り(&窓(Some("x"), None, None)).contains("`offset` を数として読めません：x"));
        assert!(断り(&窓(Some("-1"), None, None)).contains("`offset` を数として読めません"));
        assert!(断り(&窓(Some("0"), Some("y"), None)).contains("`length` を数として読めません：y"));
        assert!(断り(&窓(Some("0"), Some("0"), None)).contains("`length` に 0 は指定できません"));
        assert!(断り(&窓(Some("0"), None, Some("word"))).contains("`align` を読めません：word"));

        let range = range_of(&窓(Some("10"), None, None)).expect("通ること");
        assert_eq!(range.offset, 10);
        assert_eq!(range.length, protocol::fs::WINDOW_BYTES, "省略は窓の大きさ");
        assert!(!range.align_line);

        let range = range_of(&窓(Some("0"), Some("2097152"), Some("line"))).expect("通ること");
        assert_eq!(
            range.length,
            protocol::fs::RANGE_MAX_BYTES,
            "1回の最大を超えた長さは黙って切り詰める"
        );
        assert!(range.align_line);

        let range = range_of(&窓(Some("0"), Some("7"), None)).expect("通ること");
        assert_eq!(range.length, 7, "最大の内側はそのまま");
    }

    /// プレビューの中のスクロールバーは、**溝にも帯そのものにも地を塗らない**。
    ///
    /// 箱（`iframe`）の地は白くしない——白い地は溝に回り込み、暗い画面の右端に
    /// 白い帯が残る（2026-12-03 の実測）。かといって `html` に無条件で白を敷くと、
    /// `body` にだけ地を書いた文書で body の地の伝播が壊れる。**どちらにも地が
    /// 無いときだけ**、末尾の係が `html` を白くする。
    #[test]
    fn プレビューの帯は地を塗らず白い地は文書が持つ() {
        assert!(!PREVIEW_CHROME_CSS.contains(":where(html)"));
        assert!(PREVIEW_HOT_JS.contains("document.documentElement.style.background='#fff'"));
        assert!(PREVIEW_CHROME_CSS.contains(
            "*::-webkit-scrollbar{width:12px!important;height:12px!important;background:transparent!important}"
        ));
        assert!(PREVIEW_CHROME_CSS
            .contains("*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent!important}"));
    }
}
