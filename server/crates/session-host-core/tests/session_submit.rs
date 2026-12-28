mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use protocol::ws::OpId;
use session_host_core::config::SessionHostConfig;
use session_host_core::session::{
    DIALOG_OPEN_REFUSED, Delivery, INPUT_BOX_WAIT_REFUSED, SUBMIT_UNCONFIRMED, Session,
    SessionManager,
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

#[tokio::test]
async fn 起動を待つ間に取り消した指示は書かず_先に届いた取り消しも後の送信を止める() {
    let fake = FakeBox::start("cancel-boot", "boot=2000").await;
    let (waiting, early) = (OpId::new(), OpId::new());
    let session = Arc::clone(&fake.session);
    let sending = tokio::spawn(async move {
        session
            .send_instruction_for("起動待ちで取り消す指示", &[], &[], Some(waiting))
            .await
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    fake.session.cancel_input(waiting);

    assert_eq!(
        sending.await.expect("終わること").expect("断りではない"),
        Delivery::Cancelled
    );
    fake.session.cancel_input(early);
    assert_eq!(
        fake.session
            .send_instruction_for("先に取り消された指示", &[], &[], Some(early))
            .await
            .expect("断りではない"),
        Delivery::Cancelled
    );
    tokio::time::sleep(Duration::from_millis(2000)).await;

    assert!(!fake.session.scrollback_text().contains("取り消す指示"));
    assert!(!fake.session.scrollback_text().contains("取り消された指示"));
    assert_eq!(fake.count("enter-"), 0, "確定を書いた");
}

#[tokio::test]
async fn 画像の印を待つ間に取り消した指示は_確定せずに書いた文を消す() {
    let fake = FakeBox::start("cancel-marks", "marks=800").await;
    let op = OpId::new();
    let session = Arc::clone(&fake.session);
    let image = fake.dir.join("a.png").to_string_lossy().into_owned();
    let sending = tokio::spawn(async move {
        session
            .send_instruction_for("印を待つ間に取り消す指示", &[image], &[], Some(op))
            .await
    });
    tokio::time::sleep(Duration::from_millis(400)).await;
    fake.session.cancel_input(op);

    assert_eq!(
        sending.await.expect("終わること").expect("断りではない"),
        Delivery::Cancelled
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(fake.count("enter-"), 0, "取り消した後に確定を書いた");
    let screen = fake.session.rendered_screen();
    assert!(
        !screen.contains("取り消す指示") && !screen.contains("[Image"),
        "書いた文が残っている：{screen}"
    );
}

#[tokio::test]
async fn 文に画像の番号を字で書いてあっても_添付した画像の印を見分けて送る() {
    for (name, at) in [("typed-mark-loose", None), ("typed-mark-placed", Some(16))] {
        let fake = FakeBox::start(name, "marks=200").await;
        let image = fake.dir.join("a.png").to_string_lossy().into_owned();
        let started = Instant::now();
        let sent = fake
            .session
            .send_instruction_for("番号の[Image #1] の\n話", &[image], &[at], None)
            .await;
        assert!(
            sent.is_ok(),
            "{name}: {sent:?}\n{}",
            fake.session.rendered_screen()
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "{name}: 印を見落として待ち続けた"
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(fake.count("enter-accepted"), 1, "{name}");
    }
}

#[tokio::test]
async fn 書いた後に取り消した指示は_確定を押し直さない() {
    let fake = FakeBox::start("cancel-written", "swallow=100").await;
    let op = OpId::new();
    let session = Arc::clone(&fake.session);
    let sending = tokio::spawn(async move {
        session
            .send_instruction_for("書いた後に取り消す指示", &[], &[], Some(op))
            .await
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while fake.count("enter-ignored") == 0 {
        assert!(Instant::now() < deadline, "確定が届かない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    fake.session.cancel_input(op);

    assert_eq!(
        sending.await.expect("終わること").expect("断りではない"),
        Delivery::Cancelled
    );
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fake.count("enter-ignored"), 1, "取り消した後に押し直した");
}

#[tokio::test]
async fn 見届けの間に端末で矢印上を押したら_確定を押し直さない() {
    let fake = FakeBox::start("recall", "swallow=100").await;
    let session = Arc::clone(&fake.session);
    let sending = tokio::spawn(async move { session.send_instruction("引っ込める指示").await });
    let deadline = Instant::now() + Duration::from_secs(10);
    while fake.count("enter-ignored") == 0 {
        assert!(Instant::now() < deadline, "確定が届かない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    fake.session
        .write_terminal_input(b"\x1b[A")
        .expect("キーを送れること");

    sending.await.expect("終わること").expect("断りではない");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(fake.count("enter-ignored"), 1, "引っ込めた後に押し直した");
}

#[tokio::test]
async fn 確認の画面が開いたら_次の指示も確定も書かずに断る() {
    let config = SessionHostConfig {
        input_box_wait_ms: 500,
        ..SessionHostConfig::default()
    };
    for (name, spec) in [
        ("after-submit", "then=dialog"),
        ("after-paste", "paste=dialog"),
    ] {
        let fake = FakeBox::start_with(name, spec, config.clone()).await;
        if spec == "then=dialog" {
            fake.session
                .send_instruction("窓を開く指示")
                .await
                .expect("送れること");
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        let error = fake
            .session
            .send_instruction("窓へは書かない指示")
            .await
            .expect_err("断りが返ること");
        tokio::time::sleep(Duration::from_millis(300)).await;

        assert_eq!(format!("{error}"), DIALOG_OPEN_REFUSED, "{name}");
        assert_eq!(fake.count("enter-in-dialog"), 0, "{name}: 窓へ確定を書いた");
        assert_eq!(fake.count("paste-in-dialog"), 0, "{name}: 窓へ文を書いた");
    }
}

#[tokio::test]
async fn 番号で始まる指示が残れば_選ぶ画面と読まずに確定を押し直す() {
    let fake = FakeBox::start("numbered", "swallow=1").await;

    fake.session
        .send_instruction("1. この部分を直して")
        .await
        .expect("送れること");
    tokio::time::sleep(Duration::from_millis(500)).await;

    assert_eq!(fake.count("enter-ignored"), 1);
    assert_eq!(fake.received(), ["1. この部分を直して"]);
}
