//! 自己修復の通し訓練（設計§9／テスト計画フェーズ7）。
//!
//! # 何を本物で通し、何を差し替えるか
//!
//! 差し替えるのは**外の世界に出る操作だけ**（cargo・git・本物の claude）。理由は2つ。
//!
//! - Rust のテストは `scripts/cargo`（＝ `docker run`）の中で走るので、その中から
//!   もう一度 docker を呼ぶことはできない
//! - 本物の claude は毎回クォータを消費する（実物を相手にする訓練は `make test-cli`）
//!
//! それ以外——検知・順序・修復セッションの起動と待ち合わせ・変更範囲の検査・
//! **パーサの差し替えと無欠落再開**——はすべて実物を通す。差し替えの周りが一番
//! 壊れやすいので、そこを偽物にしたら訓練の意味が無い。

// テスト名は日本語で書いている。英大文字が混ざると snake_case 判定に引っかかるだけで
// 実害はないため、このファイルに限って許可する。
#![allow(non_snake_case)]

mod common;

use agentdashboard_core::config::Config;
use common::TestServer;
use session_host_core::selfheal::ops::{CanarySample, GateOutcome, SelfhealOps};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use testkit::fake_claude::{BYE_MARKER, READY_MARKER, TRUST_ACCEPTED_MARKER, TRUST_MARKER_FILE};

/// テストごとに独立した作業場所。状態ファイルを共有すると、対応表や
/// クールダウンが前のテストから漏れて結果が変わる。
///
/// **ここで、環境変数が混ざっていないことも見る。** 置き場所が全テスト共通の入口なので、
/// 検査を1本足すより確実に効く——`cargo test` はスレッドで並べるので、**順序に依存しない
/// 場所でしか捕まらない**。
fn work_dir(name: &str) -> PathBuf {
    パーサの場所を環境変数で名指ししていないこと();
    let dir = std::env::temp_dir().join(format!(
        "agentdashboard-selfheal-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
    dir
}

/// **このバイナリでは、パーサの場所を環境変数で名指ししてはいけない。**
///
/// 環境変数は**プロセス全体**に効くので、同じテストバイナリの中でこれより後に走る
/// テストからも探索順の先頭に居座る。ここのテストは**ポインタの経路**（自己修復の
/// 差し替え・版の照合・落ち続けの見切り）を確かめるものばかりなので、居座られると
/// **確かめたい経路を1本も踏まないまま緑になる**（2026-08-19 に実際に踏んだ。
/// テストを1本足して順序が変わった途端、無関係なテストが落ちた）。
///
/// **env の経路そのものは正しい**——「利用者が意図して差し替えている」印として機能して
/// おり、`traceable.rs` はわざと版の食い違う擬似パーサをそれで使っている（ポインタ経由に
/// すると出どころが `Pointer` になり、版の照合が働いて戻してしまう）。**消すのではなく、
/// 同じバイナリへ混ぜない。**
///
/// # この番人が効く範囲
///
/// **`cargo test`（1プロセスで並べる側）で効く。** `make test` の `nextest` はテストごとに
/// プロセスを分けるので、あちらでは env が混ざらない——**混ざらないなら害も無い**ので、
/// 効かなくてよい。実際に踏んだ落ち方（テストを1本足したら無関係なテストが落ちた）は
/// 前者の側で起きた。
fn パーサの場所を環境変数で名指ししていないこと() {
    assert!(
        std::env::var(session_host_core::parser::PARSER_BIN_ENV).is_err(),
        "このテストバイナリでは {} を立ててはいけません。\n\
         プロセス全体に効くので、あとから走るテストがポインタの経路を踏めなくなります\n\
         （ここのテストは自己修復の差し替え・版の照合・落ち続けの見切りを見ています）。\n\
         env で名指しする土台が要るなら、別のテストバイナリへ置いてください\
         （前例：`traceable.rs`）。",
        session_host_core::parser::PARSER_BIN_ENV
    );
}

fn config_for(dir: &Path) -> Config {
    Config {
        state_dir: Some(dir.join("state")),
        // 訓練を短く回す。回数の意味は本番と同じ
        selfheal_retry: 2,
        ..Config::default()
    }
}

/// 外の世界の代わり。何が起きたかを記録し、ゲートの合否を筋書きどおりに返す。
struct FakeOps {
    worktree: PathBuf,
    /// 本物の transcript-parser（ビルド済み）。`build_parser` はこれを返す
    parser_binary: PathBuf,
    /// ゲートが落ちる残り回数
    gate_failures: Mutex<u32>,
    /// `changed_files` が返すもの（変更範囲の検査を試すために差し替える）
    changed: Mutex<Vec<String>>,
    /// 呼ばれた順の記録
    calls: Mutex<Vec<String>>,
    /// カナリアが薄いサンプルを返す回数（採り直しの検証用）
    thin_canaries: Mutex<u32>,
    /// 合否をサンプルの有無で決める（実物のゲートと同じ振る舞い）。
    ///
    /// 本物のゲートは「そのサンプルが読めるか」を見るので、サンプルを消せば通る。
    /// 消して通す抜け道を確かめるテストでは、そこを模していないと意味がない
    gate_follows_sample: Mutex<bool>,
    /// 画面側のゲート（別名表の見直しで使う）の合否
    web_gate_passes: Mutex<bool>,
    /// 門①②（設計§4-1）が返す答え。**古い土台を演じるために偽へ倒す**
    worktree_current: Mutex<bool>,
    /// `repo_head` を何回配ったか。
    ///
    /// **呼ばれるたびに違う SHA を返す**（＝周回の途中で本体が進み続ける機械を演じる）。
    /// `worktree_contains` は**最初に配った SHA にだけ**真を返すので、基準を持ち回らずに
    /// 読み直す実装だと門②が断る——直しが入っていないと必ず落ちる形になっている
    heads: Mutex<Vec<String>>,
    /// `prepare_worktree` を何回通ったら偽へ倒すか。
    ///
    /// **ビルドの直前の門だけを落とす**ために要る。1回目（修復に入る前）は通し、
    /// 修復セッションがコミットを積んだあとに古くなった、という筋書きを作る
    current_until: Mutex<Option<usize>>,
}

impl FakeOps {
    fn new(dir: &Path) -> Arc<Self> {
        let worktree = dir.join("worktree");
        std::fs::create_dir_all(worktree.join("fixtures")).expect("worktree を作れること");
        Arc::new(Self {
            worktree,
            parser_binary: testkit::binary_path("transcript-parser"),
            gate_failures: Mutex::new(0),
            changed: Mutex::new(vec![
                "server/crates/transcript-parser/src/thread.rs".to_string(),
            ]),
            calls: Mutex::new(Vec::new()),
            thin_canaries: Mutex::new(0),
            gate_follows_sample: Mutex::new(false),
            web_gate_passes: Mutex::new(true),
            worktree_current: Mutex::new(true),
            heads: Mutex::new(Vec::new()),
            current_until: Mutex::new(None),
        })
    }

    /// 作業場所が本体に追いついていない、という筋書きにする。
    fn stale_worktree(&self) {
        *self.worktree_current.lock().expect("ロックが壊れていない") = false;
    }

    /// 門を `times` 回だけ通し、そのあとは断る（ビルドの直前の門を落とすため）。
    fn current_for(&self, times: usize) {
        *self.current_until.lock().expect("ロックが壊れていない") = Some(times);
    }

    /// 別名表の見直しの筋書きを整える。
    ///
    /// 表そのものは worktree の実ファイルを読むので、**中身も置く**。
    /// `changed` は「セッションホストが何を触ったか」の代わり。
    fn stage_review(&self, table: &str, changed: &[&str]) {
        let path = self.worktree.join("web/src/lib/models.ts");
        std::fs::create_dir_all(path.parent().expect("親がある")).expect("置き場所を作れること");
        std::fs::write(&path, table).expect("表を書けること");
        *self.changed.lock().expect("ロックが壊れていない") =
            changed.iter().map(|path| path.to_string()).collect();
    }

    /// カナリアが置くサンプルの場所。
    fn sample_path(&self) -> PathBuf {
        self.worktree
            .join("fixtures")
            .join("v9.9.9")
            .join("canary")
            .join("session.jsonl")
    }

    fn record(&self, what: &str) {
        self.calls
            .lock()
            .expect("ロックが壊れていない")
            .push(what.to_string());
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().expect("ロックが壊れていない").clone()
    }

    fn count(&self, what: &str) -> usize {
        self.calls().iter().filter(|call| *call == what).count()
    }

    fn fail_gate(&self, times: u32) {
        *self.gate_failures.lock().expect("ロックが壊れていない") = times;
    }
}

impl SelfhealOps for FakeOps {
    fn prepare_worktree(&self, _branch: &str) -> anyhow::Result<PathBuf> {
        self.record("worktree");
        Ok(self.worktree.clone())
    }

    fn repo_head(&self) -> anyhow::Result<String> {
        self.record("head");
        let mut heads = self.heads.lock().expect("ロックが壊れていない");
        // **毎回違う**。基準を持ち回っていれば、これが増えても判定は変わらない
        let sha = format!("sha-{}", heads.len() + 1);
        heads.push(sha.clone());
        Ok(sha)
    }

    fn worktree_contains(&self, _worktree: &Path, sha: &str) -> anyhow::Result<bool> {
        self.record("current?");
        // **最初に配った SHA だけを含んでいる。** 読み直した新しい SHA では偽になる
        let first = self
            .heads
            .lock()
            .expect("ロックが壊れていない")
            .first()
            .cloned();
        if first.as_deref() != Some(sha) {
            return Ok(false);
        }
        let mut remaining = self.current_until.lock().expect("ロックが壊れていない");
        if let Some(times) = remaining.as_mut() {
            if *times == 0 {
                return Ok(false);
            }
            *times -= 1;
            return Ok(true);
        }
        Ok(*self.worktree_current.lock().expect("ロックが壊れていない"))
    }

    fn run_canary(&self, model: &str, worktree: &Path) -> anyhow::Result<CanarySample> {
        self.record(&format!("canary:{model}"));
        let dir = worktree.join("fixtures").join("v9.9.9").join("canary");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("session.jsonl"), b"{}\n")?;

        let mut thin = self.thin_canaries.lock().expect("ロックが壊れていない");
        let is_thin = *thin > 0;
        if is_thin {
            *thin -= 1;
        }
        Ok(CanarySample {
            version: "9.9.9".to_string(),
            dir,
            has_tool_use: !is_thin,
            has_subagent: !is_thin,
        })
    }

    fn run_gate(&self, _worktree: &Path) -> GateOutcome {
        self.record("gate");
        if *self
            .gate_follows_sample
            .lock()
            .expect("ロックが壊れていない")
        {
            // 実物と同じ：そのサンプルが読めなければ落ちる＝消せば通る
            let present = self.sample_path().is_file();
            return GateOutcome {
                passed: !present,
                output: "test すべてのフィクスチャ ... FAILED".to_string(),
            };
        }
        let mut remaining = self.gate_failures.lock().expect("ロックが壊れていない");
        if *remaining > 0 {
            *remaining -= 1;
            return GateOutcome {
                passed: false,
                output: "test 表示対象外のレコード ... FAILED".to_string(),
            };
        }
        GateOutcome {
            passed: true,
            output: "12 tests run: 12 passed".to_string(),
        }
    }

    fn build_parser(&self, _worktree: &Path) -> anyhow::Result<PathBuf> {
        self.record("build");
        // 本物のパーサを返す。差し替えたあとも履歴が届くことを確かめたいので、
        // ここだけは動く実行ファイルでなければ意味がない
        Ok(self.parser_binary.clone())
    }

    fn changed_files(&self, _worktree: &Path) -> anyhow::Result<Vec<String>> {
        self.record("changed");
        Ok(self.changed.lock().expect("ロックが壊れていない").clone())
    }

    fn run_web_gate(&self, _worktree: &Path) -> GateOutcome {
        self.record("web-gate");
        let passed = *self.web_gate_passes.lock().expect("ロックが壊れていない");
        GateOutcome {
            passed,
            output: if passed {
                "12 tests passed".to_string()
            } else {
                "src/lib/models.ts(9,5): error TS2322".to_string()
            },
        }
    }

    fn commit(&self, _worktree: &Path, _message: &str) -> anyhow::Result<()> {
        self.record("commit");
        Ok(())
    }

    fn discard_changes(&self, _worktree: &Path) -> anyhow::Result<()> {
        self.record("discard");
        Ok(())
    }
}

/// 監視対象のセッションを1つ立て、トランスクリプトの場所をフックで知らせる。
async fn start_watched(
    server: &TestServer,
    dir: &Path,
) -> (Arc<session_host_core::session::Session>, PathBuf) {
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    let payload = serde_json::json!({
        "session_id": "11111111-2222-3333-4444-555555555555",
        "transcript_path": transcript.to_string_lossy(),
        "hook_event_name": "SessionStart",
    });
    let status = server
        .post_hook(session.token(), "SessionStart", &payload.to_string())
        .await;
    assert_eq!(status, 204);
    (session, transcript)
}

/// 正常に読めるレコードを書く。`version` を変えると未知バージョンの検知を起こせる。
fn append_records(path: &Path, count: usize, version: &str, start: usize) {
    use std::io::Write as _;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("トランスクリプトへ書けること");
    for index in start..start + count {
        writeln!(
            file,
            r#"{{"type":"user","uuid":"u{index}","timestamp":"2026-07-29T00:00:00.000Z","version":"{version}","message":{{"role":"user","content":"{index}"}}}}"#
        )
        .expect("行を書けること");
    }
}

/// パースできない行を書く（実行時の検知を起こす）。
fn append_broken(path: &Path, count: usize) {
    use std::io::Write as _;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .expect("トランスクリプトへ書けること");
    for index in 0..count {
        writeln!(file, "壊れている行 {index}").expect("行を書けること");
    }
}

/// 期待する呼び出しが記録されるまで待つ。
async fn wait_for_call(ops: &Arc<FakeOps>, what: &str, at_least: usize) {
    for _ in 0..300 {
        if ops.count(what) >= at_least {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "{what} が {at_least} 回に届きませんでした。実際: {:?}",
        ops.calls()
    );
}

/// 修復役を演じる。
///
/// 擬似 claude は自分でフックを焚かないので、テストが「起動した → 作業した →
/// ターンを終えた」を代わりに再現する。**プロンプトが実際に届いたことを見てから**
/// 返すので、順序を取り違えたまま通ってしまうことはない。
async fn play_repair_agent(server: &TestServer, attempts: u32) {
    let card = wait_for_repair_card(server).await;
    let session = server.manager.get(card).expect("修復セッションが居る");
    let mut watcher = common::Watcher::attach(&session);

    // 起動が済んだことにする（本物では SessionStart フックがここに相当する）
    fire(server, &session, "SessionStart").await;

    for attempt in 1..=attempts {
        // 送られてきた指示に「何回目か」が入っている。これを待てば取り違えない
        watcher.wait_for(&format!("挑戦 {attempt}/")).await;
        // 作業した（PreToolUse で作業中になる）
        fire(server, &session, "PreToolUse").await;
        // ターンを終えた
        fire(server, &session, "Stop").await;
    }
}

/// 別名表の見直しセッションを演じる。指示を受け取り、1ターンで終える。
///
/// [`play_repair_agent`] と同じ作法。**実際に何を変えたかは演じない** ——
/// 触った範囲は `FakeOps::changed`、表の中身は worktree の実ファイルが持つ。
/// セッションホストの言葉ではなく機械で見る、という設計をテスト側でもなぞっている。
async fn play_review_agent(server: &TestServer) {
    let card = wait_for_repair_card(server).await;
    let session = server.manager.get(card).expect("見直しセッションが居る");
    let mut watcher = common::Watcher::attach(&session);

    fire(server, &session, "SessionStart").await;
    // 見直しの指示が届いたことを確かめてから答える（修復の指示と取り違えない）
    watcher.wait_for("モデル別名表").await;
    fire(server, &session, "PreToolUse").await;
    fire(server, &session, "Stop").await;
}

/// 形の整った別名表。見直しの検査を通る最小の中身。
const SOUND_TABLE: &str = r#"
export const MODELS: ModelInfo[] = [
  { value: 'default', label: '既定', description: '指定を消す', fixed: false },
  { value: 'opus', label: 'Opus', description: '複雑な推論', fixed: true, family: 'opus' },
]
"#;

/// 別名表の見直しを1回走らせ、終わるまで待つ。
async fn run_review(server: &TestServer) {
    let selfheal = Arc::clone(server.selfheal.as_ref().expect("自己修復が居る"));
    let review = tokio::spawn(session_host_core::selfheal::review_model_table(
        selfheal,
        "9.9.9".to_string(),
    ));
    play_review_agent(server).await;
    review.await.expect("見直しが終わること");
}

/// 修復セッションの出力に `marker` のどれかが現れるまで待ち、そのときの出力を返す。
///
/// 信頼の確認は起動直後に出るので、購読より前に出た分も読める `scrollback_text` を見る。
async fn wait_for_scrollback(
    session: &Arc<session_host_core::session::Session>,
    markers: &[&str],
) -> String {
    for _ in 0..300 {
        let text = session.scrollback_text();
        if markers.iter().any(|marker| text.contains(marker)) {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "{markers:?} が現れませんでした。実際の出力:\n{}",
        session.scrollback_text()
    );
}

/// 修復セッションの作業場所に、フォルダ信頼の確認を出させる目印を置く。
///
/// 検知を起こす（修復セッションが起動する）より前に置くこと。
fn stage_trust_prompt(ops: &FakeOps, order: &str) {
    std::fs::write(ops.worktree.join(TRUST_MARKER_FILE), order)
        .expect("信頼の確認の目印を書けること");
}

/// 信頼の確認を出す修復セッションが、「信頼する」を確定して先へ進むまでを通す。
async fn trust_prompt_is_answered_and_repair_proceeds(name: &str, order: &str) {
    let dir = work_dir(name);
    let ops = FakeOps::new(&dir);
    ops.fail_gate(1);
    stage_trust_prompt(&ops, order);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    let card = wait_for_repair_card(&server).await;
    let repair = server.manager.get(card).expect("修復セッションが居る");
    let seen = wait_for_scrollback(&repair, &[TRUST_ACCEPTED_MARKER, BYE_MARKER]).await;
    assert!(
        !seen.contains(BYE_MARKER),
        "信頼の確認で「終了」を確定してしまった:\n{seen}"
    );
    assert!(
        seen.contains(TRUST_ACCEPTED_MARKER),
        "信頼するが確定されていない:\n{seen}"
    );
    wait_for_scrollback(&repair, &[READY_MARKER]).await;

    play_repair_agent(&server, 1).await;

    wait_for_call(&ops, "build", 1).await;
    wait_for_call(&ops, "commit", 1).await;
    assert!(
        !repair.scrollback_text().contains(BYE_MARKER),
        "修復セッションが終了している"
    );
}

async fn fire(
    server: &TestServer,
    session: &Arc<session_host_core::session::Session>,
    event: &str,
) {
    let payload = serde_json::json!({
        "session_id": "22222222-3333-4444-5555-666666666666",
        "hook_event_name": event,
        "tool_name": "Edit",
    });
    let status = server
        .post_hook(session.token(), event, &payload.to_string())
        .await;
    assert_eq!(status, 204, "{event} が受理されること");
}

/// 修復セッションのカードが現れるまで待つ。
async fn wait_for_repair_card(server: &TestServer) -> protocol::CardId {
    for _ in 0..600 {
        let maintenance = server
            .manager
            .list()
            .into_iter()
            .find(|meta| meta.project.0.contains("worktree"));
        if let Some(meta) = maintenance {
            return meta.card_id;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("修復セッションが起動しませんでした");
}

fn pointer_path(dir: &Path) -> PathBuf {
    dir.join("state")
        .join(session_host_core::parser::PARSER_POINTER)
}

#[tokio::test]
async fn 対応できる新しい版ではカナリアだけで終わる() {
    // 起動頻度を下げることが安定運用の鍵（要件）。読めるなら修復セッションは起こさない
    let dir = work_dir("early-exit");
    let ops = FakeOps::new(&dir);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    wait_for_call(&ops, "gate", 1).await;
    // 対応表へ載って終わり
    for _ in 0..40 {
        if ops.count("commit") >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ops.count("canary:haiku"), 1, "カナリアは1回");
    assert_eq!(ops.count("gate"), 1, "ゲートは1回だけ");
    assert!(
        server
            .manager
            .list()
            .iter()
            .all(|meta| !meta.project.0.contains("worktree")),
        "修復セッションが起動してしまっている: {:?}",
        ops.calls()
    );
}

#[tokio::test]
async fn 薄いサンプルは別のモデルで採り直す() {
    // ツールコールもサブエージェントも無いサンプルで「対応済み」と記録すると、
    // 一番壊れやすい部分を確かめないまま先へ進むことになる
    let dir = work_dir("thin-canary");
    let ops = FakeOps::new(&dir);
    *ops.thin_canaries.lock().unwrap() = 1;
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    wait_for_call(&ops, "canary:sonnet", 1).await;
    assert_eq!(ops.count("canary:haiku"), 1, "まず既定のモデルで採る");
}

#[tokio::test]
async fn 未知の版を見つけたら修復セッションを起こして差し替えるまで通る() {
    // テスト計画フェーズ7「修復フロー」。検知 → カナリア → ゲート不合格 →
    // 修復セッション → 再ゲート合格 → 差し替え → 無欠落再開 までを1本で通す
    let dir = work_dir("full-cycle");
    let ops = FakeOps::new(&dir);
    ops.fail_gate(1); // カナリア直後のゲートだけ落ちる
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);
    play_repair_agent(&server, 1).await;

    wait_for_call(&ops, "build", 1).await;
    wait_for_call(&ops, "commit", 1).await;

    // 順序が設計どおりであること（自己申告ではなく、こちらで確かめてから差し替える）
    let calls = ops.calls();
    let order: Vec<&str> = calls.iter().map(String::as_str).collect();
    assert_eq!(
        order,
        vec![
            "worktree",
            // **基準の SHA は1回だけ読む。** ここが2つ以上出たら、門のたびに読み直して
            // いる＝修復中に本体が進んだだけで成果を捨てる形へ戻っている（設計§18-1）
            "head",
            // 門①：古い土台の上で修復を始めない（設計§4-1）
            "current?",
            "canary:haiku",
            "gate",
            "changed",
            "gate",
            // 門②：修復セッションが積んだコミットまで含めて、まだ本体の子孫か
            "current?",
            "build",
            "commit"
        ],
        "実際の順序: {order:?}"
    );

    // ポインタが新しいパーサを指している
    let pointer = std::fs::read_to_string(pointer_path(&dir)).expect("ポインタが書かれている");
    assert!(
        pointer.contains("transcript-parser"),
        "差し替え先が書かれていない: {pointer}"
    );

    // 差し替えたあとも履歴が続きから届く（再開位置は core が持っているので無欠落）
    let before = server.transcript_of(session.card_id).len();
    append_records(&transcript, 2, "9.9.9", 100);
    for _ in 0..200 {
        if server.transcript_of(session.card_id).len() >= before + 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let nodes = server.transcript_of(session.card_id);
    assert_eq!(
        nodes.len(),
        5,
        "差し替え後に欠落か重複が起きている: {:?}",
        nodes
            .iter()
            .map(|node| node.id.0.clone())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn 信頼の確認の選択肢の並びが入れ替わっていても修復セッションは信頼するを選んで先へ進む() {
    // claude 2.1.263 以降は「終了」が先頭でカーソルもそこにある（番号なし）。
    // 確定キーだけを送ると「終了」を選んで、無人の修復セッションが黙って死ぬ
    trust_prompt_is_answered_and_repair_proceeds("trust-no-first", "no-first").await;
}

#[tokio::test]
async fn 信頼するが先頭の古い並びでも修復セッションは先へ進む() {
    trust_prompt_is_answered_and_repair_proceeds("trust-yes-first", "yes-first").await;
}

#[tokio::test]
async fn 信頼の確認に答えたあとで修復セッションが終わったらその旨がログに残る() {
    let sink = session_host_core::logging::capture::sink();
    let mark = sink.mark();
    let dir = work_dir("trust-then-exit");
    let ops = FakeOps::new(&dir);
    ops.fail_gate(1);
    stage_trust_prompt(&ops, "no-first");
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    let card = wait_for_repair_card(&server).await;
    let repair = server.manager.get(card).expect("修復セッションが居る");
    // 信頼の確認と、続く全承認スキップの確認の両方に答え終えるまで待ってから終わらせる
    wait_for_scrollback(&repair, &[READY_MARKER]).await;
    repair.write_input(b"exit\r").expect("終了を送れること");

    let card_id = card.to_string();
    for _ in 0..200 {
        let found = sink
            .matching(mark, "card_id", &card_id)
            .into_iter()
            .find(|line| {
                line["msg"]
                    .as_str()
                    .is_some_and(|msg| msg.contains("フォルダ信頼の確認に答えたあとで終了しました"))
            });
        if let Some(line) = found {
            assert_eq!(line["level"], "WARN");
            assert_eq!(
                line["chosen"], "yes, i trust this folder",
                "選んだ文言が残ること: {line}"
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "答えたあとで終了したことがログに残らなかった: {:#?}",
        sink.matching(mark, "card_id", &card_id)
    );
}

#[test]
fn 実物の端末の試験が使う信頼の確認の読み方は並びが入れ替わっても正しい手を返す() {
    let 終了が先頭 = include_str!("../../../../fixtures/synthetic/screens/trust-no-first.txt");
    let 信頼するが先頭 = include_str!("../../../../fixtures/v2.1.228/screens/trust.txt");
    let 下げた後 = 終了が先頭
        .replace("❯ No, exit", "  No, exit")
        .replace("  Yes, I trust this folder", "❯ Yes, I trust this folder");

    assert!(common::shows_trust_prompt(終了が先頭));
    assert!(common::shows_trust_prompt(信頼するが先頭));
    assert!(!common::shows_trust_prompt(
        "added a workspace trust prompt for new folders"
    ));
    assert_eq!(common::trust_next_key(終了が先頭), Some("down"));
    assert_eq!(common::trust_next_key(&下げた後), Some("enter"));
    assert_eq!(common::trust_next_key(信頼するが先頭), Some("enter"));
    assert_eq!(common::trust_next_key("ただの文章"), None);

    let mut answer = common::TrustAnswer::default();
    assert_eq!(answer.next(終了が先頭), common::TrustTask::Press("down"));
    assert_eq!(
        answer.next(終了が先頭),
        common::TrustTask::Wait,
        "描き直しの前に続けて送らない"
    );
    assert_eq!(answer.next(&下げた後), common::TrustTask::Press("enter"));
    assert_eq!(answer.next(&下げた後), common::TrustTask::Wait);
}

#[tokio::test]
async fn 範囲外を触ったらテストの結果によらず不合格にする() {
    // 権限確認を出さない設定で無人実行するので、ここは言葉ではなく機械で見る
    let dir = work_dir("scope");
    let ops = FakeOps::new(&dir);
    ops.fail_gate(1);
    *ops.changed.lock().unwrap() = vec![
        "server/crates/transcript-parser/src/thread.rs".to_string(),
        "server/crates/protocol/src/ipc.rs".to_string(),
    ];
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);
    play_repair_agent(&server, 2).await;

    // 1回目は範囲外なのでゲートを回さずに突き返す
    wait_for_call(&ops, "changed", 2).await;
    let calls = ops.calls();
    let first_changed = calls.iter().position(|call| call == "changed").unwrap();
    assert_eq!(
        calls.get(first_changed + 1).map(String::as_str),
        Some("changed"),
        "範囲外なのにゲートを回している: {calls:?}"
    );
}

#[tokio::test]
async fn 落ちているサンプルを消して通そうとしても採用しない() {
    // 実際の訓練で本物のセッションホストがこれをやった。落ちているフィクスチャを消せば
    // ゲートは通るが、新しい形式に対応したことにはならない。採りたてのファイルは
    // 追跡対象外なので、消しても git status には出ない（＝範囲の検査では捕まらない）
    let dir = work_dir("sample-deleted");
    let ops = FakeOps::new(&dir);
    // 実物と同じく「そのサンプルが読めるか」で合否が決まるようにする
    *ops.gate_follows_sample.lock().unwrap() = true;
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    // 修復役がサンプルを消してからターンを終える
    let sample = ops.sample_path();
    let card = wait_for_repair_card(&server).await;
    let session = server.manager.get(card).expect("修復セッションが居る");
    let mut watcher = common::Watcher::attach(&session);
    fire(&server, &session, "SessionStart").await;
    watcher.wait_for("挑戦 1/").await;
    std::fs::remove_file(&sample).expect("サンプルを消せること");
    fire(&server, &session, "PreToolUse").await;
    fire(&server, &session, "Stop").await;

    // 消したことに気づいて突き返す。**消した本人には戻せない**ので、こちらで戻す
    watcher.wait_for("こちらで元の内容に戻しました").await;
    assert!(sample.is_file(), "戻したと言いながら戻っていない");

    // 2回目は何もしないので、ゲートは回るが直っていない
    fire(&server, &session, "PreToolUse").await;
    fire(&server, &session, "Stop").await;
    wait_for_call(&ops, "changed", 2).await;

    assert_eq!(ops.count("build"), 0, "対応していないのに差し替えている");
}

#[tokio::test]
async fn 直せなければ縮退したままクールダウンに入る() {
    let dir = work_dir("give-up");
    let ops = FakeOps::new(&dir);
    ops.fail_gate(99); // 何度やっても通らない
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);
    play_repair_agent(&server, 2).await; // selfheal_retry = 2

    // 上限まで試して諦める
    wait_for_call(&ops, "gate", 3).await; // カナリア直後 + 2回
    assert_eq!(ops.count("build"), 0, "通っていないのにビルドしている");

    // 縮退モードの宣言（設計§9-6）。プロセスは動いていても中身を読めていないので、
    // 履歴の表示を信じてよいかどうかを伝える必要がある
    let parser = server.parser.as_ref().expect("パーサが居る");
    for _ in 0..100 {
        if parser.state() == protocol::ws::ParserState::Degraded {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        parser.state(),
        protocol::ws::ParserState::Degraded,
        "直せなかったのに構造化ビューを健全なままにしている"
    );

    // クールダウンが記録される
    for _ in 0..60 {
        let state = session_host_core::selfheal::state::SelfhealState::load(&dir.join("state"));
        if state.failures.contains_key("9.9.9") {
            assert!(
                state.in_cooldown("9.9.9", session_host_core::session::now_ms()),
                "失敗を記録したのに再挑戦を控えていない"
            );
            assert!(
                !state.known_versions.contains("9.9.9"),
                "直っていないのに対応表へ載せている"
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("クールダウンが記録されませんでした: {:?}", ops.calls());
}

#[tokio::test]
async fn 設定で止めていれば検知しても修復に進まない() {
    let dir = work_dir("disabled");
    let ops = FakeOps::new(&dir);
    let server = TestServer::start_with_selfheal(
        Config {
            selfheal_enabled: false,
            ..config_for(&dir)
        },
        ops.clone(),
    )
    .await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);

    // 検知はするが、外の世界へは一切出ない
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(ops.calls(), Vec::<String>::new(), "止めているのに動いた");
}

/// 配ったバイナリで動いている PC（設計§10-2・テスト計画F7）。
///
/// リポジトリも Docker も無いので直せない。**それでも検知は動き続ける**——止めて
/// しまうと、フォーマットが変わったあと構造化ビューだけが黙って死んだままになり、
/// 利用者からは「なぜか履歴が出ない」としか見えない。
mod ソースの無い環境 {
    use super::*;
    use protocol::ws::{SelfhealPhase, ServerMessage};

    /// 検知が発火するまで待ち、そのとき届いた自己修復の知らせを返す。
    async fn 検知させて知らせを受け取る(name: &str) -> (common::TestServer, String) {
        let dir = work_dir(name);
        // 版を渡すのは、別名表の見直し（第2系統）が起きないことまで見るため
        let server = TestServer::start_without_selfheal_ops(config_for(&dir), "9.9.9").await;
        let mut events = common::EventWatcher::attach(&server.manager);
        let (_session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "9.9.9", 0);

        let message = events
            .wait_for("自己修復の知らせ", |message| {
                matches!(message, ServerMessage::Selfheal { .. })
            })
            .await;
        let ServerMessage::Selfheal { phase, detail } = message else {
            unreachable!("Selfheal だけを待っている");
        };
        assert_eq!(
            phase,
            SelfhealPhase::Failed,
            "直せないことは失敗として伝える"
        );
        (server, detail.unwrap_or_default())
    }

    #[tokio::test]
    async fn 直せなくても検知は動き次の一手を伝える() {
        // 「修復に失敗しました」で終わると、利用者は何をすればいいのか分からない。
        // この PC で打てる手は**新しいバイナリを取ってくる**ことなので、そう書く
        let (_server, detail) = 検知させて知らせを受け取る("no-ops").await;
        assert!(
            detail.contains("パーサの更新が必要"),
            "次の一手が書かれていない: {detail}"
        );
    }

    #[tokio::test]
    async fn 修復セッションは起こさない() {
        // 直せない環境で修復に進むと、無い cargo と無いリポジトリを相手に暴れる。
        // 起きてはいけないことなので、時間を置いて「起きていない」ことを見る
        let (server, _detail) = 検知させて知らせを受け取る("no-ops-quiet").await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(
            server
                .manager
                .list()
                .iter()
                .all(|meta| !meta.project.0.contains("worktree")),
            "直せない環境で修復セッションが起動した"
        );
    }

    // 「同じ断りを繰り返さない」ことは実装側にある（`unavailable_notified` と、直前と
    // 同じ知らせを黙る仕組みの2枚）。ここでは機械にしていない——この訓練台では検知を
    // 2回起こせず、**抑制を両方外しても通ってしまう**テストになる。落ちないテストは
    // 「守られている」という誤解だけを残すので、置かないほうがよい（ガイドライン
    // 「テストが『たまたま通っている』ことに気づく」）。
}

/// 古い土台の上で作られたものを載せない門（設計§4-1）。
///
/// **今回の再発は、ここが無かったことで起きた。** 作業場所が3週間前の木のままで、
/// 本体で直した輪を持たないパーサがビルドされ、差し替えられた。
mod 古い土台では進まない {
    use super::*;
    use protocol::ws::{SelfhealPhase, ServerMessage};

    /// 断りの知らせが届くまで待って、その中身を返す。
    async fn 断りを受け取る(events: &mut common::EventWatcher) -> String {
        let message = events
            .wait_for("自己修復の断り", |message| {
                matches!(
                    message,
                    ServerMessage::Selfheal {
                        phase: SelfhealPhase::Failed,
                        ..
                    }
                )
            })
            .await;
        let ServerMessage::Selfheal { detail, .. } = message else {
            unreachable!("Failed だけを待っている");
        };
        detail.unwrap_or_default()
    }

    #[tokio::test]
    async fn 修復に入る前に断る() {
        // カナリアは**本物の claude を起こす**ので、断るならその手前でなければ意味が無い
        let dir = work_dir("stale-before");
        let ops = FakeOps::new(&dir);
        ops.stale_worktree();
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let mut events = common::EventWatcher::attach(&server.manager);
        let (_session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "9.9.9", 0);

        let detail = 断りを受け取る(&mut events).await;
        assert!(
            detail.contains("追いついていません"),
            "断った理由が読めない: {detail}"
        );
        assert_eq!(
            ops.count("canary:haiku"),
            0,
            "断ったのにカナリアを起こした: {:?}",
            ops.calls()
        );
        assert_eq!(ops.count("build"), 0, "断ったのにビルドまで進んだ");
        assert!(
            server
                .manager
                .list()
                .iter()
                .all(|meta| !meta.project.0.contains("worktree")),
            "断ったのに修復セッションが起きた"
        );
    }

    #[tokio::test]
    async fn 断ったあとは間を置く() {
        // 置かないと、健康状態が届くたびに同じところで断り続ける（バナーが消えなくなる）
        let dir = work_dir("stale-holdoff");
        let ops = FakeOps::new(&dir);
        ops.stale_worktree();
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let mut events = common::EventWatcher::attach(&server.manager);
        let (_session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "9.9.9", 0);
        断りを受け取る(&mut events).await;
        let 断った回数 = ops.count("worktree");

        // 健康状態は数秒おきに届き続ける。間を置いていなければ、また作業場所を用意しに行く
        append_records(&transcript, 3, "9.9.9", 3);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(
            ops.count("worktree"),
            断った回数,
            "間を置かずに何度も断りに行っている: {:?}",
            ops.calls()
        );
    }

    #[tokio::test]
    async fn 周回の途中で本体が進んでも断らない() {
        // **この機械では毎回起こる。** 修復セッションは1ターン最大30分×再試行ぶん走るので、
        // その間に本体へ誰かがコミットする（複数のセッションが同じリポジトリを触る前提）。
        // 門のたびに `HEAD` を読み直すと、作業場所は正しい子孫なのに偽になり、
        // **正しく直った成果を捨てて24時間のクールダウンへ入る**
        let dir = work_dir("moving-head");
        let ops = FakeOps::new(&dir);
        ops.fail_gate(1);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let (_session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "9.9.9", 0);
        play_repair_agent(&server, 1).await;

        // `FakeOps::repo_head` は呼ばれるたびに違う SHA を返し、`worktree_contains` は
        // **最初に配った SHA にだけ**真を返す。読み直していれば、ここで断られて届かない
        wait_for_call(&ops, "commit", 1).await;
        assert_eq!(
            ops.count("head"),
            1,
            "基準を読み直している（門のたびに本体の HEAD を見に行っている）: {:?}",
            ops.calls()
        );
        assert_eq!(ops.count("build"), 1, "差し替えまで届いていない");
    }

    #[tokio::test]
    async fn ビルドの直前にもう一度見る() {
        // 修復セッションは**その間にコミットを積む**。積んだ結果まで本体の子孫でなければ、
        // 出来上がる実行ファイルには本体の直しが入っていない
        let dir = work_dir("stale-before-build");
        let ops = FakeOps::new(&dir);
        ops.fail_gate(1);
        // 1回目（修復に入る前）だけ通す
        ops.current_for(1);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let (_session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "9.9.9", 0);
        play_repair_agent(&server, 1).await;

        // 門は2回通る。2回目で断られるので、ビルドまで行かない
        wait_for_call(&ops, "current?", 2).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(
            ops.count("build"),
            0,
            "ビルドの直前の門が効いていない: {:?}",
            ops.calls()
        );
        // ポインタは訓練台が起動時に置くので、**在るかどうか**では何も言えない。
        // 差し替えが起きていないこと＝**指す先が変わっていないこと**を見る
        assert_eq!(
            std::fs::read_to_string(pointer_path(&dir)).expect("ポインタは訓練台が置いている"),
            common::parser_program().to_string_lossy(),
            "断ったのにポインタが差し替えられている"
        );
    }
}

/// 載ってしまったものを降ろす側（設計§4-2・§6・§8）。
///
/// 門をすり抜けた個体は、**率の観察では捕まらない**——暴走したパーサはパース自体は
/// 正しくできるので、失敗率は悪化しない。ここが効かないと、今回と同じ壊れ方が繰り返される。
mod 載ったものを降ろす {
    use super::*;
    use protocol::ws::{SelfhealPhase, ServerMessage};
    use session_host_core::parser::ParserTrouble;

    /// 戻ったことを、ポインタの中身が変わったことで見る。
    async fn ポインタが外れるまで待つ(dir: &Path, もとの: &str) -> String {
        for _ in 0..300 {
            let いま = std::fs::read_to_string(pointer_path(dir)).unwrap_or_default();
            if いま != もとの {
                return いま;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("ポインタが外れませんでした（{もとの} のまま）");
    }

    #[tokio::test]
    async fn 版の違うパーサを名乗られたらポインタが外れる() {
        // 今回の再発は「相手が3週間前の木」だった。`Hello` は初期実装から在るので、
        // **相手が新しい仕組みを何も持っていなくても**この門は成立する
        let dir = work_dir("version-mismatch");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let mut events = common::EventWatcher::attach(&server.manager);

        // 擬似パーサは `fake-silent` と名乗る＝本体の版と食い違う
        let もとの = std::fs::read_to_string(pointer_path(&dir)).expect("訓練台が置いている");
        std::fs::write(
            pointer_path(&dir),
            testkit::binary_path("fake-parser")
                .to_string_lossy()
                .as_bytes(),
        )
        .expect("ポインタを書けること");
        server.parser.as_ref().expect("パーサが居る").restart();

        let いま = ポインタが外れるまで待つ(
            &dir,
            &std::fs::read_to_string(pointer_path(&dir)).unwrap_or_default(),
        )
        .await;
        assert!(
            !いま.contains("fake-parser"),
            "版が食い違うのに載せ続けている: {いま}"
        );
        // 戻す先が無いので同梱へ（＝ポインタは空になる）
        assert!(いま.is_empty() || いま == もとの, "戻り先が変: {いま}");

        let message = events
            .wait_for("戻したという知らせ", |message| {
                matches!(
                    message,
                    ServerMessage::Selfheal {
                        phase: SelfhealPhase::RolledBack,
                        ..
                    }
                )
            })
            .await;
        let ServerMessage::Selfheal { detail, .. } = message else {
            unreachable!("RolledBack だけを待っている");
        };
        let detail = detail.unwrap_or_default();
        assert!(
            detail.contains("違う版") && detail.contains("fake-silent"),
            "名乗った版が読めない: {detail}"
        );
    }

    #[tokio::test]
    async fn 落ち続けたらポインタが外れる() {
        // **落ちるほど何度も起き直る**のがいまの作りで、壊れた版ほど長生きしていた。
        // 3回で見切る（1回は事故・2回は偶然が残る・3回はその実行ファイルの性質）
        let dir = work_dir("crash-loop");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

        std::fs::write(pointer_path(&dir), b"/bin/false").expect("ポインタを書けること");
        server.parser.as_ref().expect("パーサが居る").restart();

        let いま = ポインタが外れるまで待つ(&dir, "/bin/false").await;
        assert!(
            !いま.contains("/bin/false"),
            "落ち続けているのに同じ版で起こし直している: {いま}"
        );
    }

    #[tokio::test]
    async fn 暴走したら間を置いて同梱へ戻す() {
        // 8GB 食う個体は用意できないので、**入口から直接**流す（判定そのものは
        // `RunawayWatch` の単体で当ててある）
        let dir = work_dir("runaway");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let mut events = common::EventWatcher::attach(&server.manager);
        let もとの = std::fs::read_to_string(pointer_path(&dir)).expect("訓練台が置いている");

        assert!(
            server
                .parser
                .as_ref()
                .expect("パーサが居る")
                .report_trouble(ParserTrouble::Runaway {
                    pid: Some(4321),
                    rss_bytes: 8202 * 1024 * 1024,
                    reads_per_sec: 336_784,
                    growth_per_min: 427 * 1024 * 1024,
                }),
            "戻す側が受け取っていない"
        );

        let message = events
            .wait_for("戻したという知らせ", |message| {
                matches!(
                    message,
                    ServerMessage::Selfheal {
                        phase: SelfhealPhase::RolledBack,
                        ..
                    }
                )
            })
            .await;
        let ServerMessage::Selfheal { detail, .. } = message else {
            unreachable!("RolledBack だけを待っている");
        };
        let detail = detail.unwrap_or_default();
        // **実測値が出ること。** 「戻しました」だけでは、次に同じことが起きたときに
        // 何を見ればよいのか分からない
        assert!(
            detail.contains("8202MB") && detail.contains("336784"),
            "実測値が残っていない: {detail}"
        );
        // **pid も出す**（設計§18-7）。ログの行と突き合わせるための番号なので、
        // 運ぶだけ運んで画面に出さないと、知らせから先へ辿れない
        assert!(
            detail.contains("4321"),
            "暴走していた個体の pid が知らせに出ていない: {detail}"
        );

        ポインタが外れるまで待つ(&dir, &もとの).await;

        // **間を置く。** 置かないと「戻す → 発報 → また直す」が回り、カナリアが
        // 本物の claude を起こし続けてクォータを使い切る
        let (_session, transcript) = start_watched(&server, &dir).await;
        append_records(&transcript, 3, "9.9.9", 0);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(
            ops.count("worktree"),
            0,
            "戻した直後に修復へ進んでいる: {:?}",
            ops.calls()
        );
    }

    #[tokio::test]
    async fn 畳んだあとでも差し替えは効く() {
        // 戻す先の無い個体を畳んだあと、世話役ごと終わってしまうと——
        // 自己修復が新しいパーサを作って立て直しを頼んでも**受け手が居ないのに**、
        // 画面には「差し替えました」と出る（**嘘をつく**）。監視の依頼も届かなくなり、
        // 生きた縮退が「core が終わりかけ」と同じ顔になる（設計§18-2）
        let dir = work_dir("runaway-then-swap");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
        let parser = server.parser.as_ref().expect("パーサが居る");
        let (session, transcript) = start_watched(&server, &dir).await;

        append_records(&transcript, 3, "2.1.220", 0);
        for _ in 0..100 {
            if !server.transcript_of(session.card_id).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            !server.transcript_of(session.card_id).is_empty(),
            "まず履歴が届く"
        );

        // 戻す先が無い個体が暴走したときの道を、そのまま通す。
        // **見張りが鳴らしたときと同じ本体**を通る（10秒窓×6回は待てないので入口から叩く）
        assert!(
            parser.fold_runaway("暴走したので畳みました（検査）".to_string()),
            "畳む依頼を渡せていない"
        );

        // 縮退になること
        let mut 縮退を見た = false;
        for _ in 0..200 {
            if parser.state() == protocol::ws::ParserState::Degraded {
                縮退を見た = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(縮退を見た, "畳んだのに縮退を知らせていない");

        // **自分からは起こし直さない。** 畳んだ直後に勝手に起き直ると、また食い始める
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(
            parser.state(),
            protocol::ws::ParserState::Degraded,
            "畳んだのに自分から起こし直している"
        );

        // ここが本題：**立て直しを頼めば起き直る**（世話役は生きている）
        parser.restart();
        for _ in 0..200 {
            if parser.state() == protocol::ws::ParserState::Ok {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("畳んだあと、立て直しを頼んでも起き直らない（世話役ごと終わっている）");
    }

    #[tokio::test]
    async fn 戻す先が無ければポインタを触らない() {
        // 同梱・環境変数・PATH のどれかで動いている個体には戻す先が無い。
        // ここでポインタを作りにいくと、**誰も置いていないものを指す**ことになる
        let dir = work_dir("no-pointer");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

        std::fs::remove_file(pointer_path(&dir)).expect("ポインタを外せること");
        server.parser.as_ref().expect("パーサが居る").restart();

        // 見つからないので起動に失敗し続けるが、**ポインタは作られない**
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(
            !pointer_path(&dir).exists(),
            "戻す先が無いのにポインタを書いた"
        );
    }

    #[tokio::test]
    async fn 起動できない個体でもポインタが外れる() {
        // 落ちた回数を数えているのが「起こしたあとに死んだ」側だけだと、**起こせない個体**
        // （実行権が無い・`noexec`・アーキテクチャ違い）で永久にポインタが外れない。
        // プロセスを起こし直しても直らないので、いちばん抜けにくい塞がり方になる（§18-4）
        let dir = work_dir("cannot-spawn");
        let ops = FakeOps::new(&dir);
        let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

        // 実行権の無いファイル。`parser_program` は `is_file()` しか見ないので選ばれる
        let 起動できない = dir.join("not-executable");
        std::fs::write(&起動できない, b"#!/bin/sh\nexit 0\n").expect("置けること");
        std::fs::write(
            pointer_path(&dir),
            起動できない.to_string_lossy().as_bytes(),
        )
        .expect("ポインタを書けること");
        server.parser.as_ref().expect("パーサが居る").restart();

        let いま = ポインタが外れるまで待つ(&dir, &起動できない.to_string_lossy()).await;
        assert!(
            !いま.contains("not-executable"),
            "起こせない個体を指したままになっている: {いま}"
        );
    }

    #[tokio::test]
    async fn 戻す側が居なければ縮退にする() {
        // `Hello` は個体につき1回しか来ない。世話役は `Selfheal::start` より先に走るので、
        // **受け口が刺さる前に読む競合**がある。落としたら、その個体の一生ぶん門が黙る（§18-6）
        let dir = work_dir("no-sink");
        // 擬似パーサは `fake-silent` と名乗る＝本体の版と食い違う。**自己修復は付けない**
        let server = TestServer::start_with_parser_by_pointer(
            config_for(&dir),
            &testkit::binary_path("fake-parser"),
        )
        .await;

        let parser = server.parser.as_ref().expect("パーサが居る");
        let mut 縮退を見た = false;
        for _ in 0..100 {
            if parser.state() == protocol::ws::ParserState::Degraded {
                縮退を見た = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            縮退を見た,
            "戻す側が居ないのに、版の食い違いを黙って飲み込んでいる"
        );
        // **ポインタは触らない。** 戻す先が無いので、外すと「誰も置いていないもの」を指す
        assert!(
            pointer_path(&dir).exists(),
            "戻す側が居ないのにポインタを外した"
        );
    }
}

#[tokio::test]
async fn 差し替えたパーサが悪ければ自動で戻す() {
    // テスト計画フェーズ7「ロールバック」。直したつもりが悪化していた場合、
    // 直しに行くのではなく**戻す**。ここで修復へ進むと、悪いパーサを載せたまま
    // 何度も直そうとしてしまう
    let dir = work_dir("rollback");
    let ops = FakeOps::new(&dir);
    ops.fail_gate(1);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "9.9.9", 0);
    play_repair_agent(&server, 1).await;
    // 差し替えが**終わってから**壊す。修復中の発報は捨てる決まりなので、
    // 途中で壊すと「悪化に気づかない」のではなく「まだ観察を始めていない」になる
    wait_for_call(&ops, "commit", 1).await;
    let swapped = std::fs::read_to_string(pointer_path(&dir)).expect("差し替えが起きている");
    let original = testkit::binary_path("transcript-parser")
        .to_string_lossy()
        .into_owned();
    assert_ne!(swapped, original, "差し替え先が元のままになっている");

    // 差し替えたあとに読めない行が増える＝新しいパーサのほうが悪い
    append_broken(&transcript, 300);

    for _ in 0..300 {
        let now = std::fs::read_to_string(pointer_path(&dir)).unwrap_or_default();
        if now == original {
            // 戻すべきところで「もう一度直す」に進むと、悪いパーサを載せたまま
            // 何度も修復セッションを起こすことになる
            assert_eq!(
                ops.count("worktree"),
                1,
                "戻すべきところで修復をやり直している: {:?}",
                ops.calls()
            );
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("悪化したのに戻していません: {:?}", ops.calls());
}

#[tokio::test]
async fn パーサが居なくなってもターミナルと状態表示は無傷() {
    // テスト計画フェーズ7「縮退の無傷性」。構造化ビューだけが壊れている状態でも、
    // ターミナルとして使えることが二層構成の狙い（設計§11）
    let dir = work_dir("degraded");
    let ops = FakeOps::new(&dir);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (session, transcript) = start_watched(&server, &dir).await;

    append_records(&transcript, 3, "2.1.220", 0);
    for _ in 0..100 {
        if !server.transcript_of(session.card_id).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        !server.transcript_of(session.card_id).is_empty(),
        "まず履歴が届く"
    );

    // パーサを「起動した瞬間に落ちるもの」へ差し替えて立て直す（＝居なくなった状態）
    std::fs::write(pointer_path(&dir), b"/bin/false").expect("ポインタを書けること");
    let parser = server.parser.as_ref().expect("パーサが居る");
    parser.restart();

    // **見た瞬間を控える。** 落ちるパーサは立て直され続けるので、`break` してから
    // もう一度読むと、その間に起き直って `Ok` へ戻っていることがある（通しで実際に踏んだ）
    let mut 縮退を見た = false;
    for _ in 0..200 {
        if parser.state() == protocol::ws::ParserState::Degraded {
            縮退を見た = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(縮退を見た, "パーサが落ちたのに縮退を知らせていない");

    // ここからが本題：縮退していてもターミナルと状態表示は動く
    let mut watcher = common::Watcher::attach(&session);
    session
        .write_input("こんにちは\r".as_bytes())
        .expect("指示を送れること");
    watcher.wait_for("received: こんにちは").await;

    fire(&server, &session, "PreToolUse").await;
    assert_eq!(
        session.status(),
        protocol::SessionStatus::Working,
        "フック由来の状態表示が止まっている"
    );
}

#[tokio::test]
async fn パースが壊れ始めたら実行時の検知が働く() {
    // テスト計画フェーズ7「検知（実行時）」。版は据え置きのまま中身だけ変わる場合、
    // 率でしか気づけない
    let dir = work_dir("rate");
    let ops = FakeOps::new(&dir);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;
    let (_session, transcript) = start_watched(&server, &dir).await;

    // 対応済みの版として登録しておく（版では発報させない）
    let mut state = session_host_core::selfheal::state::SelfhealState::default();
    state.record_success("2.1.220");
    state.save(&dir.join("state"));

    append_records(&transcript, 100, "2.1.220", 0);
    tokio::time::sleep(Duration::from_millis(300)).await;
    append_broken(&transcript, 300);

    wait_for_call(&ops, "worktree", 1).await;
}

// ---- 別名表の見直し（設計§14）------------------------------------------------------
//
// この流れは**出荷まで一度も通していなかった**。画面側のゲートが worktree に無い
// node_modules を当てにしていて必ず落ちる、という不具合（コードレビュー B-1）に
// 気づけなかったのはそのため。棄却と採用の分岐をここで固定する。
//
// 起動時の契機（CLI の版が上がったとき）は擬似 claude では踏めない——`--version` を
// 答えないので版が空になり、`needs_review` が常に false になる。だから
// `review_model_table` を直接呼ぶ。

#[tokio::test]
async fn 別名表の見直しが通れば変更が採用される() {
    let dir = work_dir("review-adopt");
    let ops = FakeOps::new(&dir);
    ops.stage_review(SOUND_TABLE, &["web/src/lib/models.ts"]);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    run_review(&server).await;

    assert_eq!(ops.count("web-gate"), 1, "画面側のゲートを通ること");
    assert_eq!(ops.count("commit"), 1, "採用したらコミットすること");
    assert_eq!(ops.count("discard"), 0, "採用したのに戻してはいけない");
}

#[tokio::test]
async fn 古い土台では別名表の見直しも進まない() {
    // パーサ側は「付け替え＋門2枚」なのに、こちらは付け替えだけだった（設計§18-10）。
    // あちらが書き換えるのは表の1ファイルなので、古い木から作ると**3週間前の表を
    // 「最新」として採用する**——**症状が静かなぶん、こちらのほうが気づきにくい**
    let dir = work_dir("review-stale");
    let ops = FakeOps::new(&dir);
    ops.stage_review(SOUND_TABLE, &["web/src/lib/models.ts"]);
    ops.stale_worktree();
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    let selfheal = Arc::clone(server.selfheal.as_ref().expect("自己修復が居る"));
    // **見直しセッションは起きない**ので、修復役を演じずにそのまま終わる。
    //
    // **上限を持たせる。** 門を外すと見直しセッションを起こして応答を待ちにいくので、
    // 上限が無いと落ちずに30分ぶら下がる（待ち合わせを見るテストには、その待ち合わせ
    // 自体の上限を持たせる——ガイドライン）
    tokio::time::timeout(
        Duration::from_secs(10),
        session_host_core::selfheal::review_model_table(selfheal, "9.9.9".to_string()),
    )
    .await
    .expect("門が断るので、待たずに終わること");

    assert_eq!(
        ops.count("web-gate"),
        0,
        "断ったのにゲートまで進んだ: {:?}",
        ops.calls()
    );
    assert_eq!(ops.count("commit"), 0, "断ったのに採用した");
    assert!(
        server
            .manager
            .list()
            .iter()
            .all(|meta| !meta.project.0.contains("worktree")),
        "断ったのに見直しセッションが起きた"
    );
}

#[tokio::test]
async fn 範囲外を触っていたら戻して採用しない() {
    // 触ってよいのは表の1ファイルだけ（設計§14）。守られなかったら worktree ごと戻す
    let dir = work_dir("review-scope");
    let ops = FakeOps::new(&dir);
    ops.stage_review(
        SOUND_TABLE,
        &["web/src/lib/models.ts", "server/crates/protocol/src/lib.rs"],
    );
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    run_review(&server).await;

    assert_eq!(ops.count("discard"), 1, "範囲外を触ったら戻すこと");
    assert_eq!(ops.count("commit"), 0, "採用してはいけない");
    assert_eq!(
        ops.count("web-gate"),
        0,
        "範囲の検査で落ちたならゲートまで進まない"
    );
}

#[tokio::test]
async fn 表の形が壊れていたら戻して採用しない() {
    let dir = work_dir("review-shape");
    let ops = FakeOps::new(&dir);
    // 表ごと別物にされた状態
    ops.stage_review("export const OTHER = []\n", &["web/src/lib/models.ts"]);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    run_review(&server).await;

    assert_eq!(ops.count("discard"), 1, "形が壊れていたら戻すこと");
    assert_eq!(ops.count("commit"), 0, "採用してはいけない");
}

#[tokio::test]
async fn 画面側のゲートが落ちたら戻して採用しない() {
    // **B-1 が化けていた場所。** ここを通らないまま採用してしまうと、
    // 型が合わない表がそのまま入る
    let dir = work_dir("review-gate");
    let ops = FakeOps::new(&dir);
    ops.stage_review(SOUND_TABLE, &["web/src/lib/models.ts"]);
    *ops.web_gate_passes.lock().unwrap() = false;
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    run_review(&server).await;

    assert_eq!(ops.count("web-gate"), 1, "ゲートは走ること");
    assert_eq!(ops.count("discard"), 1, "落ちたら戻すこと");
    assert_eq!(ops.count("commit"), 0, "採用してはいけない");
}

#[tokio::test]
async fn 変えるものが無ければゲートもコミットも走らない() {
    // 「変更不要」は失敗ではない。無理に何かさせないのが設計の意図
    let dir = work_dir("review-nochange");
    let ops = FakeOps::new(&dir);
    ops.stage_review(SOUND_TABLE, &[]);
    let server = TestServer::start_with_selfheal(config_for(&dir), ops.clone()).await;

    run_review(&server).await;

    assert_eq!(ops.count("web-gate"), 0);
    assert_eq!(ops.count("commit"), 0);
    assert_eq!(ops.count("discard"), 0, "触っていないものを戻す必要はない");
}

/// カードを1枚起こす（`start_watched` は SessionStart の ID が固定なので、
/// 2枚目を起こすときはカードごとに違う ID を渡せるこちらを使う）。
async fn start_card(
    server: &TestServer,
    dir: &Path,
    session_id: &str,
) -> (Arc<session_host_core::session::Session>, PathBuf) {
    let session = server
        .manager
        .spawn(&dir.to_string_lossy())
        .expect("セッションを起動できること");
    let transcript = dir.join("session.jsonl");
    let payload = serde_json::json!({
        "session_id": session_id,
        "transcript_path": transcript.to_string_lossy(),
        "hook_event_name": "SessionStart",
    });
    let status = server
        .post_hook(session.token(), "SessionStart", &payload.to_string())
        .await;
    assert_eq!(status, 204);
    (session, transcript)
}

/// 待ちの間の知らせが増えないこと（2026-12-02）。
///
/// 実機では、**版の違うカードの集計が数秒おきに交互に届き**、1件ずつ文を組み立てると
/// 版の名前だけが入れ替わって「直前と同じなら黙る」をすり抜け、同じ事情の知らせが
/// トーストとベルへ積まれ続けた（`イシューグループ_2026-1126-0424`）。
mod 待ちの間の知らせは増えない {
    use super::*;
    use protocol::ws::{SelfhealPhase, ServerMessage};

    #[tokio::test]
    async fn 版の違うカードの集計が交互に届いても知らせは積まれ続けない() {
        let dir_a = work_dir("cooldown-a");
        let dir_b = work_dir("cooldown-b");
        let ops = FakeOps::new(&dir_a);
        // 待ちに入れておく（修復は走らせない。カナリアも外の世界も呼ばれない）
        let mut state = session_host_core::selfheal::state::SelfhealState::default();
        state.hold_off(session_host_core::session::now_ms(), 24);
        state.save(&dir_a.join("state"));

        let server = TestServer::start_with_selfheal(config_for(&dir_a), ops.clone()).await;
        let mut events = common::EventWatcher::attach(&server.manager);
        let (_a, transcript_a) =
            start_card(&server, &dir_a, "aaaaaaaa-1111-2222-3333-444444444444").await;
        let (_b, transcript_b) =
            start_card(&server, &dir_b, "bbbbbbbb-1111-2222-3333-444444444444").await;

        // 2枚が、それぞれ違う版の記録を持つ。追記のたびに集計が出るので、
        // **版の違う集計が交互に届く**（実機と同じ形）
        for index in 0..6 {
            append_records(&transcript_a, 1, "9.9.9", index);
            append_records(&transcript_b, 1, "9.9.10", index);
            tokio::time::sleep(Duration::from_millis(700)).await;
        }

        let notices = events
            .collect_for(Duration::from_millis(400), |message| {
                matches!(
                    message,
                    ServerMessage::Selfheal {
                        phase: SelfhealPhase::Cooldown,
                        ..
                    }
                )
            })
            .await;

        // 知らない版が1つ増えるたびに文が変わるので、**最初に版が2つ揃うまでの
        // 2件は許す**。それ以降は同じ事情なので増えてはいけない
        assert!(
            notices.len() <= 2,
            "同じ事情の知らせが {} 件積まれた（2件までのはず）",
            notices.len()
        );
        assert!(
            !notices.is_empty(),
            "待ちに入っていることが一度も伝わっていない"
        );
        assert_eq!(
            ops.calls(),
            Vec::<String>::new(),
            "待ちなのに外の世界へ出た"
        );
    }
}
