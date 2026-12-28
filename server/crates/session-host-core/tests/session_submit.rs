//! 送った文が端末の入力欄に残らないこと（入力欄が出るまで待つ・確定が効かなければ押し直す）。

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use session_host_core::config::SessionHostConfig;
use session_host_core::session::{
    INPUT_BOX_WAIT_REFUSED, SUBMIT_UNCONFIRMED, Session, SessionManager,
};
use testkit::fake_claude::{BOX_EVENT_PREFIX, INPUT_BOX_MARKER_FILE, READY_MARKER};

struct FakeBox {
    manager: Arc<SessionManager>,
    session: Arc<Session>,
    dir: PathBuf,
}

impl FakeBox {
    async fn start(name: &str, spec: &str) -> Self {
        Self::start_with(name, spec, SessionHostConfig::default()).await
    }

    async fn start_with(name: &str, spec: &str, config: SessionHostConfig) -> Self {
        let dir = std::env::temp_dir().join(format!("fake-box-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("作業ディレクトリを作れること");
        std::fs::write(dir.join(INPUT_BOX_MARKER_FILE), spec).expect("指定を書けること");
        let manager = common::manager_with(config);
        let session = manager
            .spawn(&dir.to_string_lossy())
            .expect("セッションを起動できること");
        common::Watcher::attach(&session)
            .wait_for(READY_MARKER)
            .await;
        Self {
            manager,
            session,
            dir,
        }
    }

    fn count(&self, event: &str) -> usize {
        self.session
            .scrollback_text()
            .matches(&format!("{BOX_EVENT_PREFIX}{event}"))
            .count()
    }

    fn received(&self) -> Vec<String> {
        let text = self.session.scrollback_text();
        text.split("[fake-claude] received: ")
            .skip(1)
            .map(|rest| rest.lines().next().unwrap_or_default().trim().to_string())
            .collect()
    }
}

impl Drop for FakeBox {
    fn drop(&mut self) {
        self.manager
            .kill(self.session.card_id)
            .expect("終わらせられること");
        std::fs::remove_dir_all(&self.dir).expect("自分で作った作業ディレクトリを消せること");
    }
}

#[tokio::test]
async fn 入力欄が出る前に送ると出るまで待って1回だけ送る() {
    let fake = FakeBox::start("boot", "boot=1500").await;

    let started = Instant::now();
    fake.session
        .send_instruction("起動の直後の指示")
        .await
        .expect("送れること");

    assert!(
        started.elapsed() >= Duration::from_millis(1000),
        "入力欄を待っていない"
    );
    assert_eq!(fake.received(), ["起動の直後の指示"]);
    assert_eq!(fake.count("enter-dropped"), 0, "欄が出る前に確定を書いた");
    assert_eq!(fake.count("enter-accepted"), 1);
}

#[tokio::test]
async fn 入力欄に文が残れば確定を押し直し_送れたら止める() {
    let fake = FakeBox::start("swallow", "swallow=2").await;

    fake.session
        .send_instruction("押し直される指示")
        .await
        .expect("押し直しで送れること");
    tokio::time::sleep(Duration::from_millis(1500)).await;

    assert_eq!(fake.count("enter-ignored"), 2);
    assert_eq!(fake.count("enter-accepted"), 1);
    assert_eq!(fake.received(), ["押し直される指示"]);
}

#[tokio::test]
async fn 選ぶ画面が出ている間と別の文がある時は押さない() {
    let fake = FakeBox::start("dialog-first", "dialog=1500").await;
    fake.session
        .send_instruction("窓の後の指示")
        .await
        .expect("窓が閉じたら送れること");
    assert_eq!(fake.count("paste-in-dialog"), 0, "選ぶ画面へ文を書いた");
    assert_eq!(fake.count("enter-in-dialog"), 0, "選ぶ画面へ確定を書いた");
    assert_eq!(fake.received(), ["窓の後の指示"]);

    for (name, spec) in [("then-dialog", "then=dialog"), ("then-other", "then=other")] {
        let fake = FakeBox::start(name, spec).await;
        fake.session
            .send_instruction("1回だけ確定する指示")
            .await
            .expect("送れること");
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(fake.count("enter-accepted"), 1, "{name}: 余分な確定");
        assert_eq!(fake.count("enter-in-dialog"), 0, "{name}: 窓へ確定を書いた");
    }
}

#[tokio::test]
async fn 押し直しても残れば送れなかったと返す() {
    let fake = FakeBox::start("stuck", "swallow=100").await;

    let error = fake
        .session
        .send_instruction("送れない指示")
        .await
        .expect_err("断りが返ること");
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert_eq!(format!("{error}"), SUBMIT_UNCONFIRMED);
    assert_eq!(fake.count("enter-ignored"), 6, "最初の1回と押し直し5回");
}

#[tokio::test]
async fn 上限まで入力欄が出なければ書かずに断る() {
    let config = SessionHostConfig {
        input_box_wait_ms: 500,
        ..SessionHostConfig::default()
    };
    let fake = FakeBox::start_with("never", "boot=60000", config).await;

    let error = fake
        .session
        .send_instruction("書かれない指示")
        .await
        .expect_err("断りが返ること");
    tokio::time::sleep(Duration::from_millis(300)).await;

    assert_eq!(format!("{error}"), INPUT_BOX_WAIT_REFUSED);
    assert!(!fake.session.scrollback_text().contains("書かれない指示"));
    assert_eq!(fake.count("enter-dropped"), 0);
}
