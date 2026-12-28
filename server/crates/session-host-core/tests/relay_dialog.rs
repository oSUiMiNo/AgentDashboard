#![allow(non_snake_case)]
#![cfg(unix)]

mod common;

use protocol::{RelaySpan, ScreenRelay, SessionStatus, ws::ServerMessage};
use serde_json::json;
use session_host_core::{
    config::SessionHostConfig,
    session::{Session, SessionManager},
    state::{HookEvent, HookInput},
};
use std::{os::unix::fs::PermissionsExt, path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::broadcast, time::Instant};

const 偽の選択画面: &str = r#"#!/bin/bash
stty -icanon -echo -icrnl min 1 time 0
items=("1.  Default" "2.  Opus" "3.  Sonnet" "4.  Haiku" "twin" "twin")
cursor=0
open=0
stuck=0
closer=0
busy=0
confirm=0
slow=0
title="Select model"
keys="$0.keys"
buf=""
log=""
slider=0
at=1
levels=(low medium high xhigh max)
offsets=(0 10 20 30 40)
draw_slider() {
  local hint='s to use this session only \xc2\xb7 enter to save'
  if ((at == 4)); then hint='enter to use this session only'; fi
  if [[ -e "$0.nosession" ]]; then hint='enter to save'; fi
  if [[ -e "$0.slowdraw" ]]; then sleep 1; fi
  printf '\033[H\033[2J\033[3;3HEffort\033[6;30H%s' '──────────────────────────────────────────'
  sleep 0.05
  printf '\033[6;%dH\xe2\x96\xb2\033[7;30Hlow     medium     high     xhigh      max      tab to toggle' $((30 + offsets[at]))
  printf '\033[9;3H\xe2\x86\x90/\xe2\x86\x92 to adjust \xc2\xb7 '"$hint"' \xc2\xb7 esc to cancel'
}
box() { printf '────────────────────\r\n❯ \r\n────────────────────\r\n'; }
draw() {
  printf '\033[H\033[2J'
  printf 'previous output\r\n\xe2\x9d\xaf /model\r\n'
  if ((busy)); then printf '\xe2\x9c\xbb Thinking\xe2\x80\xa6 (3s \xc2\xb7 esc to interrupt)\r\n'; fi
  printf '\xe2\x96\x94\xe2\x96\x94\xe2\x96\x94\xe2\x96\x94\xe2\x96\x94\xe2\x96\x94\r\n'
  printf '  \033[1m%s\033[0m\r\n' "$title"
  printf '  \033[38;5;153mStatus\033[0m  \033[7mConfig\033[27m\r\n'
  for i in "${!items[@]}"; do
    if ((i == cursor)); then
      printf '  \xe2\x9d\xaf \033[38;2;1;2;3m%s\033[0m\r\n' "${items[i]}"
    else
      printf '    %s\r\n' "${items[i]}"
    fi
  done
  printf '\r\n  \033[2mkeys:%s\033[0m\r\n' "$log"
  printf '  to navigate \xc2\xb7 enter to save \xc2\xb7 esc to cancel\r\n'
}
note() {
  log="$log $1"
  printf '%s\n' "$1" >>"$keys"
  if ((open)); then draw; fi
}
box
echo "[fake-claude] ready"
while IFS= read -rsn1 -d '' ch; do
  if [[ $ch == $'\033' ]]; then
    c2=""
    IFS= read -rsn1 -t 0.05 -d '' c2
    if [[ $c2 != "[" ]]; then
      if ((slider)); then slider=0; note esc; fi
      open=0
      printf '\033[H\033[2J[closed]\r\n'; box
      continue
    fi
    seq=""
    while IFS= read -rsn1 -t 0.05 -d '' c3; do
      seq="$seq$c3"
      [[ $c3 == [A-Za-z~] ]] && break
    done
    if ((slider)); then
      case "$seq" in
        C) if ((at < 4)); then at=$((at + 1)); fi; note C; draw_slider ;;
        D) if ((at > 0)); then at=$((at - 1)); fi; note D; draw_slider ;;
        Z) note Z ;;
      esac
      continue
    fi
    case "$seq" in
      A) if ((!stuck && cursor > 0)); then cursor=$((cursor - 1)); fi; note A ;;
      B) if ((!stuck && cursor < ${#items[@]} - 1)); then cursor=$((cursor + 1)); fi; note B ;;
      200~|201~) ;;
      *) note "csi$seq" ;;
    esac
  elif ((slider)); then
    if [[ $ch == s ]] && ((at < 4)); then slider=0; note "s:${levels[at]}"; printf '\033[H\033[2J[set]\r\n'; box; fi
    if [[ $ch == $'\r' || $ch == $'\n' ]]; then slider=0; note "enter:${levels[at]}"; printf '\033[H\033[2J[set]\r\n'; box; fi
  elif [[ $ch == $'\r' || $ch == $'\n' ]]; then
    case "$buf" in
      /model) open=1; cursor=0; stuck=0; log=""; draw ;;
      footer) printf '  manual mode on\r\n' ;;
      '/model opus') open=1; cursor=0; log=""; draw ;;
      '/model haiku'|'/model fable') open=1; closer=1; : >"$keys"
        printf '\033[H\033[2J\033[3;3HSwitch\033[3;10Hmodel?\033[5;3HThis\033[5;8Hconversation\033[5;21His\033[5;24Hcached'
        sleep 0.45
        if [[ $buf == *haiku ]]; then
          printf '\033[8;3H\xe2\x9d\xaf\033[8;5H1.\033[8;8HYes,\033[8;13Hswitch\033[8;20Hto\033[8;23HHaiku\033[9;5H2.\033[9;8HNo,\033[9;12Hgo\033[9;15Hback'
        else
          printf '\033[8;3H\xe2\x9d\xaf\033[8;5H1.\033[8;8HContinue\033[9;5H2.\033[9;8HGo\033[9;11Hback'
        fi
        printf '\033[11;3Henter\033[11;9Hto\033[11;12Hconfirm\033[11;20H\xc2\xb7\033[11;22Hesc\033[11;26Hto\033[11;29Hcancel' ;;
      /effort) slider=1; at=1; : >"$keys"; draw_slider ;;
      /stuck) open=1; cursor=0; stuck=1; log=""; draw ;;
      plain) open=1; cursor=0; stuck=0; log=""; draw ;;
      /closer) open=1; closer=1; cursor=0; log=""; : >"$keys"; draw ;;
      /busy) open=1; busy=1; cursor=0; log=""; draw ;;
      /confirm) open=1; confirm=1; cursor=0; log=""; : >"$keys"; draw ;;
      /slow) open=1; slow=1; closer=1; cursor=0; log=""; : >"$keys"; draw ;;
      half) printf '\033[H\033[2Jprevious output\r\n'; sleep 0.25; draw ;;
      *) if ((confirm)); then
           confirm=0; open=0; note enter; printf '\033[H\033[2J[switching]\r\n'; sleep 0.1
           open=1; title="Switch model?"; items=("1.  Yes" "2.  No"); cursor=0; log=""; draw
           buf=""; continue
         fi
         note enter; if ((slow)); then sleep 0.1; fi
         if ((closer)); then open=0; printf '\033[H\033[2J[closed]\r\n'; box; fi ;;
    esac
    buf=""
  elif [[ $ch == $'\025' ]]; then
    buf=""
  elif [[ $ch == [[:cntrl:]] ]]; then
    printf -v code '%d' "'$ch"
    note "c$code"
  else
    buf="$buf$ch"
    if [[ $ch == " " ]]; then note space; else note "k$ch"; fi
  fi
done
"#;

struct 画面 {
    manager: Arc<SessionManager>,
    session: Arc<Session>,
    便: broadcast::Receiver<ServerMessage>,
    _watcher: common::Watcher,
    置き場: PathBuf,
}

impl Drop for 画面 {
    fn drop(&mut self) {
        if let Err(err) = std::fs::remove_dir_all(&self.置き場) {
            eprintln!("片付けられませんでした: {err}");
        }
    }
}

async fn 起こす(名: &str) -> 画面 {
    let 置き場 = std::env::temp_dir().join(format!("relay-dialog-{}-{名}", std::process::id()));
    std::fs::create_dir_all(&置き場).expect("置き場を作れる");
    let program = 置き場.join("tui.sh");
    std::fs::write(&program, 偽の選択画面).expect("偽の画面を書ける");
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).expect("実行できる");
    let manager = common::build_manager(
        Arc::new(SessionHostConfig {
            claude_settings_path: Some(置き場.join("settings.json")),
            ..SessionHostConfig::default()
        }),
        program.to_string_lossy().into_owned(),
    );
    let 便 = manager.subscribe_events();
    let (session, watcher) = common::start_session(&manager).await;
    画面 {
        manager,
        session,
        便,
        _watcher: watcher,
        置き場,
    }
}

impl 画面 {
    async fn 指示(&self, text: &str) {
        self.session.send_instruction(text).await.expect("送れる");
    }

    fn 打つ(&self, text: &str) {
        self.session
            .write_input(format!("{text}\r").as_bytes())
            .expect("打てる");
    }

    async fn 待つ(&mut self, expected: impl Fn(&ScreenRelay) -> bool) -> ScreenRelay {
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut 最後 = None;
        loop {
            let received = tokio::time::timeout_at(deadline, self.便.recv()).await;
            match received {
                Ok(Ok(ServerMessage::ScreenRelay { relay, .. })) => {
                    if let Some(relay) = relay {
                        if expected(&relay) {
                            return relay;
                        }
                        最後 = Some(relay.text);
                    }
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(err)) => panic!("配信が閉じた: {err}"),
                Err(_) => panic!("期待した中継が届かなかった。最後の中継:\n{最後:?}"),
            }
        }
    }

    async fn 断りを待つ(&mut self) -> String {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            match tokio::time::timeout_at(deadline, self.便.recv()).await {
                Ok(Ok(ServerMessage::Error { message, .. })) => return message,
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(err)) => panic!("配信が閉じた: {err}"),
                Err(_) => panic!("断りが届かなかった"),
            }
        }
    }

    async fn 下りるのを待つ(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            match tokio::time::timeout_at(deadline, self.便.recv()).await {
                Ok(Ok(ServerMessage::ScreenRelay { relay: None, .. })) => return,
                Ok(Ok(ServerMessage::Error { message, .. })) => panic!("★断りが出た: {message}"),
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(err)) => panic!("配信が閉じた: {err}"),
                Err(_) => panic!("中継が下りない"),
            }
        }
    }

    fn 届いた断り(&mut self) -> Vec<String> {
        std::iter::from_fn(|| self.便.try_recv().ok())
            .filter_map(|sent| match sent {
                ServerMessage::Error { message, .. } => Some(message),
                _ => None,
            })
            .collect()
    }

    fn 端末に届いたキー(&self) -> Vec<String> {
        std::fs::read_to_string(self.置き場.join("tui.sh.keys"))
            .expect("記録がある")
            .lines()
            .map(str::to_string)
            .collect()
    }

    async fn 開く(&mut self, command: &str) -> ScreenRelay {
        self.指示(command).await;
        self.待つ(|relay| !relay.fading && relay.text.contains("Select model"))
            .await
    }

    fn 押す(&self, key: &str, relay: &ScreenRelay) -> Result<(), String> {
        self.manager
            .press_relay_key(self.session.card_id, key, relay.requested_at)
    }
}

fn カーソル行(relay: &ScreenRelay) -> String {
    relay
        .text
        .lines()
        .find(|line| line.trim_start().starts_with('❯'))
        .unwrap_or_default()
        .trim_start()
        .trim_start_matches('❯')
        .trim()
        .to_string()
}

fn 押したキー(relay: &ScreenRelay) -> Vec<String> {
    relay
        .text
        .lines()
        .find_map(|line| line.trim_start().strip_prefix("keys:"))
        .unwrap_or_default()
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

#[tokio::test]
async fn 指示の直後は見回りを待たずに配り_範囲はダイアログだけで飾りが付く() {
    let mut 画面 = 起こす("open").await;
    let 始め = Instant::now();
    let 送る = tokio::spawn({
        let session = 画面.session.clone();
        async move { session.send_instruction("/model").await }
    });
    let relay = 画面
        .待つ(|relay| !relay.fading && relay.text.contains("Select model"))
        .await;
    let かかった = 始め.elapsed();
    送る.await.expect("送信が落ちないこと").expect("送れる");
    eprintln!("指示から配るまで: {かかった:?}");
    assert!(かかった < Duration::from_millis(700), "★遅い: {かかった:?}");

    assert!(
        relay.text.starts_with("  Select model"),
        "★前の出力が混ざる:\n{}",
        relay.text
    );
    assert!(relay.rev.is_some());
    let styled = relay.styled.as_ref().expect("飾りがある");
    let lines: Vec<&str> = relay.text.split('\n').collect();
    assert_eq!(styled.len(), lines.len());
    for (spans, line) in styled.iter().zip(&lines) {
        let 連結: String = spans.iter().map(|span| span.t.as_str()).collect();
        assert_eq!(&連結, line);
    }
    let 探す = |t: &str| -> RelaySpan {
        styled
            .iter()
            .flatten()
            .find(|span| span.t.contains(t))
            .unwrap_or_else(|| panic!("{t} の切れが無い: {styled:?}"))
            .clone()
    };
    assert!(探す("Select model").b);
    assert_eq!(探す("Status").fg.as_deref(), Some("153"));
    assert!(探す("Config").v);
    assert_eq!(探す("1.  Default").fg.as_deref(), Some("#010203"));
    assert!(探す("keys:").d);
    assert_eq!(画面.session.meta().screen_relay, Some(relay));
}

#[tokio::test]
async fn キーを押してから配り直しまでが見回りより明らかに速い() {
    let mut 画面 = 起こす("latency").await;
    let relay = 画面.開く("/model").await;
    tokio::time::sleep(Duration::from_millis(800)).await;

    let 始め = Instant::now();
    画面.押す("down", &relay).expect("送れる");
    let next = 画面.待つ(|next| カーソル行(next) == "2.  Opus").await;
    let かかった = 始め.elapsed();
    eprintln!("キーから配り直しまで: {かかった:?}");
    assert!(かかった < Duration::from_millis(500), "★遅い: {かかった:?}");
    assert!(next.rev > relay.rev);
    assert_eq!(next.requested_at, relay.requested_at);
}

#[tokio::test]
async fn pickは行き先の行まで矢印を送って止まり確定しない_続けて押したキーは後になる() {
    let mut 画面 = 起こす("pick").await;
    let relay = 画面.開く("/model").await;

    画面.押す("pick:4.  Haiku", &relay).expect("受け付ける");
    let next = 画面.待つ(|next| カーソル行(next) == "4.  Haiku").await;
    assert_eq!(押したキー(&next), ["B", "B", "B"], "確定はしない");

    tokio::time::sleep(Duration::from_millis(100)).await;
    画面.押す("pick:2.  Opus", &relay).expect("受け付ける");
    画面.押す("enter", &relay).expect("順番に並ぶ");
    let done = 画面
        .待つ(|next| 押したキー(next).contains(&"enter".to_string()))
        .await;
    assert_eq!(カーソル行(&done), "2.  Opus", "★確定が移動より先に入った");
    assert_eq!(押したキー(&done), ["B", "B", "B", "A", "A", "enter"]);
}

fn 行番号(relay: &ScreenRelay, label: &str) -> usize {
    relay
        .text
        .lines()
        .position(|line| line.contains(label))
        .unwrap_or_else(|| panic!("{label} の行が無い:\n{}", relay.text))
}

#[tokio::test]
async fn toggleは項目まで動かして空白を1回_decideは確定を1回だけ送る() {
    let mut 画面 = 起こす("decide").await;
    let relay = 画面.開く("/model").await;
    assert!(relay.decides, "決定まで任せられると知らせる");

    let haiku = 行番号(&relay, "4.  Haiku");
    画面
        .押す(&format!("toggle@{haiku}:4.  Haiku"), &relay)
        .expect("受け付ける");
    let next = 画面
        .待つ(|next| 押したキー(next).contains(&"space".to_string()))
        .await;
    assert_eq!(押したキー(&next), ["B", "B", "B", "space"]);

    tokio::time::sleep(Duration::from_millis(100)).await;
    let opus = 行番号(&next, "2.  Opus");
    画面
        .押す(&format!("decide@{opus}:2.  Opus"), &next)
        .expect("受け付ける");
    let done = 画面
        .待つ(|next| 押したキー(next).contains(&"enter".to_string()))
        .await;
    assert_eq!(カーソル行(&done), "2.  Opus");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    assert_eq!(
        押したキー(&meta),
        ["B", "B", "B", "space", "A", "A", "enter"]
    );
}

#[tokio::test]
async fn decideは項目まで着けなければ何も確定せずに断る() {
    let mut 画面 = 起こす("decide-stuck").await;
    let relay = 画面.開く("/model").await;
    let haiku = 行番号(&relay, "4.  Haiku");

    画面.打つ("/stuck");
    tokio::time::sleep(Duration::from_millis(700)).await;
    画面
        .押す(&format!("decide@{haiku}:4.  Haiku"), &relay)
        .expect("画面を見るまでは分からない");
    assert_eq!(画面.断りを待つ().await, "その項目まで動かせませんでした");
    tokio::time::sleep(Duration::from_millis(700)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    let keys = 押したキー(&meta);
    assert_eq!(keys, ["B"; 8], "★着かないのに確定した: {keys:?}");
}

#[tokio::test]
async fn stopとsessionは項目に着いてから1文字を送り_着けなければ何も送らない() {
    let mut 画面 = 起こす("stop").await;
    let relay = 画面.開く("/model").await;

    let haiku = 行番号(&relay, "4.  Haiku");
    画面
        .押す(&format!("stop@{haiku}:4.  Haiku"), &relay)
        .expect("受け付ける");
    let next = 画面
        .待つ(|next| 押したキー(next).contains(&"kx".to_string()))
        .await;
    assert_eq!(押したキー(&next), ["B", "B", "B", "kx"]);

    tokio::time::sleep(Duration::from_millis(100)).await;
    let opus = 行番号(&next, "2.  Opus");
    画面
        .押す(&format!("session@{opus}:2.  Opus"), &next)
        .expect("受け付ける");
    let done = 画面
        .待つ(|next| 押したキー(next).contains(&"ks".to_string()))
        .await;
    assert_eq!(カーソル行(&done), "2.  Opus");
    assert_eq!(押したキー(&done), ["B", "B", "B", "kx", "A", "A", "ks"]);

    画面.指示("/stuck").await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    画面
        .押す(&format!("stop@{haiku}:4.  Haiku"), &done)
        .expect("画面を見るまでは分からない");
    assert_eq!(画面.断りを待つ().await, "その項目まで動かせませんでした");
    tokio::time::sleep(Duration::from_millis(700)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    assert!(
        !押したキー(&meta).contains(&"kx".to_string()),
        "★着かないのに止めるキーを送った: {:?}",
        押したキー(&meta)
    );
}

#[tokio::test]
async fn pickは同じ行が2つ_無い行_動かない画面を断る() {
    let mut 画面 = 起こす("refuse").await;
    let relay = 画面.開く("/model").await;

    let err = 画面.押す("pick:twin", &relay).expect_err("2つある");
    assert!(err.contains("動かせませんでした"), "{err}");
    let err = 画面.押す("pick:5.  Luna", &relay).expect_err("無い");
    assert!(err.contains("動かせませんでした"), "{err}");

    画面.打つ("/stuck");
    tokio::time::sleep(Duration::from_millis(700)).await;
    画面
        .押す("pick:4.  Haiku", &relay)
        .expect("画面を見るまでは分からない");
    画面.押す("enter", &relay).expect("並ぶ");
    let 断り = 画面.断りを待つ().await;
    assert_eq!(断り, "その項目まで動かせませんでした");
    tokio::time::sleep(Duration::from_millis(700)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    let keys = 押したキー(&meta);
    assert_eq!(keys, ["B"; 8], "★8回で止まり、後ろの確定は捨てる: {keys:?}");
}

#[tokio::test]
async fn 足したキーが端末へ届き_危ないキーと古い中継のキーは断る() {
    let mut 画面 = 起こす("keys").await;
    let relay = 画面.開く("/model").await;

    let 送る = [
        ("space", "space"),
        ("backspace", "c127"),
        ("delete", "csi3~"),
        ("shift+tab", "csiZ"),
        ("home", "csiH"),
        ("end", "csiF"),
        ("pageup", "csi5~"),
        ("pagedown", "csi6~"),
        ("ctrl+a", "c1"),
        ("text:s", "ks"),
    ];
    for (key, _) in 送る {
        画面
            .押す(key, &relay)
            .unwrap_or_else(|err| panic!("{key}: {err}"));
    }
    let 期待: Vec<&str> = 送る.iter().map(|(_, seen)| *seen).collect();
    let done = 画面.待つ(|next| 押したキー(next).len() >= 期待.len()).await;
    assert_eq!(押したキー(&done), 期待);

    for key in [
        "ctrl+c",
        "ctrl+d",
        "ctrl+z",
        "ctrl+C",
        "text:",
        "text:a\rb",
        "text:\u{1b}",
        "pick:",
        "f1",
    ] {
        let err = 画面.押す(key, &relay).expect_err(key);
        assert!(err.contains("押せないキー"), "{key}: {err}");
    }
    let 古い = ScreenRelay {
        requested_at: relay.requested_at + 1,
        ..relay.clone()
    };
    for key in ["space", "ctrl+a", "text:x", "pick:2.  Opus"] {
        assert_eq!(
            画面.押す(key, &古い),
            Err("画面が変わったので送りませんでした".to_string()),
            "{key}"
        );
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    assert_eq!(押したキー(&meta), 期待, "★断ったキーが端末へ入った");
}

#[tokio::test]
async fn スラッシュでない指示の後は出すまで800ms待つまま() {
    let mut 画面 = 起こす("plain").await;
    let 始め = Instant::now();
    画面.指示("plain").await;
    while 画面.session.meta().screen_relay.is_none() {
        画面.manager.sweep_once();
        assert!(始め.elapsed() < Duration::from_secs(8), "出ない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        始め.elapsed() >= Duration::from_millis(800),
        "★早すぎる: {:?}",
        始め.elapsed()
    );
    画面.待つ(|relay| relay.text.contains("Select model")).await;
}

#[tokio::test]
async fn 閉じるキーの後はすぐ下りて_二度押しは黙って捨てる() {
    let mut 画面 = 起こす("close").await;
    let relay = 画面.開く("/closer").await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    let 始め = Instant::now();
    for key in ["enter", "enter", "down"] {
        画面
            .押す(key, &relay)
            .unwrap_or_else(|err| panic!("{key}: {err}"));
    }
    画面.下りるのを待つ().await;
    let かかった = 始め.elapsed();
    eprintln!("閉じるキーから下りるまで: {かかった:?}");
    assert!(かかった < Duration::from_millis(800), "★遅い: {かかった:?}");

    画面
        .押す("enter", &relay)
        .expect("下りた後の二度押しも黙って捨てる");
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
    assert_eq!(
        画面.端末に届いたキー(),
        ["enter"],
        "★閉じた後の端末へ入った"
    );

    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        画面.押す("enter", &relay),
        Err("画面が変わったので送りませんでした".to_string()),
        "閉じてから時間が経ったキーは断る"
    );
}

#[tokio::test]
async fn 選択画面を閉じたら_画面が立てた権限確認待ちも次の見回りを待たずに下りる() {
    let mut 画面 = 起こす("status").await;
    画面
        .manager
        .handle_hook(&画面.session, &HookInput::new(HookEvent::Stop, json!({})));
    let relay = 画面.開く("/closer").await;
    画面.manager.sweep_once();
    assert_eq!(画面.session.status(), SessionStatus::WaitingPermission);

    while 画面.便.try_recv().is_ok() {}
    画面.押す("enter", &relay).expect("閉じる");
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut 並び = Vec::new();
    while !並び.contains(&"下りた") {
        match tokio::time::timeout_at(deadline, 画面.便.recv()).await {
            Ok(Ok(ServerMessage::Status { status, .. })) => {
                assert_eq!(status, SessionStatus::WaitingInput);
                並び.push("入力待ち");
            }
            Ok(Ok(ServerMessage::ScreenRelay { relay: None, .. })) => 並び.push("下りた"),
            Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
            other => panic!("★下りる知らせが来ない: {other:?}"),
        }
    }
    assert_eq!(
        並び,
        ["入力待ち", "下りた"],
        "★待ちの表示が、台が消えた後まで残る"
    );
    assert_eq!(画面.session.status(), SessionStatus::WaitingInput);
}

#[tokio::test]
async fn 描き直しの途中に押したキーは描き終わってから届く() {
    let mut 画面 = 起こす("redraw").await;
    let relay = 画面.開く("/model").await;
    tokio::time::sleep(Duration::from_millis(3_600)).await;

    画面.打つ("half");
    let deadline = Instant::now() + Duration::from_secs(5);
    while 画面.session.rendered_screen().contains("Select model") {
        assert!(Instant::now() < deadline, "描きかけにならない");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    画面.押す("down", &relay).expect("描きかけでは断らない");
    let next = 画面.待つ(|next| カーソル行(next) == "2.  Opus").await;
    assert_eq!(next.requested_at, relay.requested_at);
}

#[tokio::test]
async fn pickは同じ行が2つあるとき押した行の順番で相手を決める() {
    let mut 画面 = 起こす("twins").await;
    let relay = 画面.開く("/model").await;
    let twins: Vec<usize> = relay
        .text
        .lines()
        .enumerate()
        .filter(|(_, line)| line.trim() == "twin")
        .map(|(index, _)| index)
        .collect();
    assert_eq!(twins.len(), 2, "{}", relay.text);

    let err = 画面.押す("pick@0:twin", &relay).expect_err("行番号が違う");
    assert!(err.contains("2つある"), "{err}");

    画面
        .押す(&format!("pick@{}:twin", twins[1]), &relay)
        .expect("受け付ける");
    画面.待つ(|next| 押したキー(next).len() == 5).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let meta = 画面.session.meta().screen_relay.expect("出ている");
    assert_eq!(押したキー(&meta), ["B"; 5]);

    画面
        .押す(&format!("pick@{}:twin", twins[0]), &relay)
        .expect("受け付ける");
    let back = 画面.待つ(|next| 押したキー(next).len() == 6).await;
    assert_eq!(押したキー(&back), ["B", "B", "B", "B", "B", "A"]);
}

#[tokio::test]
async fn 作業中の行が上に残る画面で開いた選択画面も配る() {
    let mut 画面 = 起こす("busy").await;
    let relay = 画面.開く("/busy").await;
    assert!(画面.session.rendered_screen().contains("esc to interrupt"));
    assert!(relay.text.starts_with("  Select model"), "{}", relay.text);
}

#[tokio::test]
async fn 閉じた直後に次の画面が出ても_二度押しはそこへ入らず_出た後のキーは届く() {
    let mut 画面 = 起こす("confirm").await;
    let relay = 画面.開く("/confirm").await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    for key in ["enter", "enter"] {
        画面
            .押す(key, &relay)
            .unwrap_or_else(|err| panic!("{key}: {err}"));
    }
    let next = 画面
        .待つ(|next| !next.fading && next.text.contains("Switch model?"))
        .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    画面.押す("down", &next).expect("次の画面のキーは通る");
    画面.待つ(|next| カーソル行(next) == "2.  No").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        画面.端末に届いたキー(),
        ["enter", "B"],
        "★二度押しが次の画面へ入った"
    );
}

#[tokio::test]
async fn 閉じる前に一度描き直す画面でも_二度押しは端末へ入らない() {
    let mut 画面 = 起こす("slow").await;
    let relay = 画面.開く("/slow").await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    for key in ["enter", "enter"] {
        画面
            .押す(key, &relay)
            .unwrap_or_else(|err| panic!("{key}: {err}"));
    }
    画面.下りるのを待つ().await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
    assert_eq!(
        画面.端末に届いたキー(),
        ["enter"],
        "★閉じる途中の画面へ入った"
    );
}

impl 画面 {
    async fn フッタを出す(&self) {
        self.指示("footer").await;
        let 締切 = Instant::now() + Duration::from_secs(8);
        while !self.session.scrollback_text().contains("manual mode on") {
            assert!(Instant::now() < 締切, "フッタが出ない");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn モデルを選ぶ(&self, model: &'static str) -> tokio::task::JoinHandle<()> {
        self.フッタを出す().await;
        let (manager, session) = (Arc::clone(&self.manager), Arc::clone(&self.session));
        tokio::spawn(async move {
            manager
                .switch_model(&session, &protocol::ModelId::new(model))
                .await
                .expect("送れる");
        })
    }
}

#[tokio::test]
async fn 本物と同じくカーソル移動で描かれた確かめにも_描き終わってから答えてモデルを切り替える() {
    let 画面 = 起こす("switch-answer").await;
    let 切替 = 画面.モデルを選ぶ("haiku").await;
    let 締切 = Instant::now() + Duration::from_secs(8);
    while !画面.session.scrollback_text().contains("[closed]") {
        assert!(Instant::now() < 締切, "★確かめに答えていない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(画面.端末に届いたキー(), ["enter"]);
    切替.abort();
}

#[tokio::test]
async fn 確かめが出ずにモデルが替わったら_すぐ終わり_続けて別のモデルを選べる() {
    let 画面 = 起こす("switch-twice").await;
    let 切替 = 画面.モデルを選ぶ("sonnet").await;
    let 締切 = Instant::now() + Duration::from_secs(8);
    while 画面.session.meta().model_requested.is_none() {
        assert!(Instant::now() < 締切, "切替を送っていない");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    画面.manager.apply_model_report(
        &画面.session,
        protocol::ModelId::new("claude-sonnet-5-6"),
        None,
    );
    tokio::time::timeout(Duration::from_millis(1_500), 切替)
        .await
        .expect("★替わったのに、次の切り替えを断り続ける")
        .expect("終わる");
}

#[tokio::test]
async fn 確かめの選択肢を読めないときは_何も押さずに切替をやめて台へ渡す() {
    let mut 画面 = 起こす("switch-unreadable").await;
    let 始め = Instant::now();
    画面.モデルを選ぶ("fable").await.await.expect("終わる");
    assert!(
        始め.elapsed() < Duration::from_secs(9),
        "★読めないのに確定を待ち続けた: {:?}",
        始め.elapsed()
    );
    assert_eq!(画面.端末に届いたキー(), Vec::<String>::new());
    assert!(画面.session.meta().model_requested.is_none());
    let 締切 = Instant::now() + Duration::from_secs(8);
    while 画面.session.meta().screen_relay.is_none() {
        画面.manager.sweep_once();
        assert!(Instant::now() < 締切, "★台に出ない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    画面.待つ(|relay| relay.text.contains("Continue")).await;
}

#[tokio::test]
async fn 操作の列からモデルを切り替えている間は_確かめの画面を台に出さない() {
    let mut 画面 = 起こす("switching").await;
    let 切替 = 画面.モデルを選ぶ("opus").await;
    let 締切 = Instant::now() + Duration::from_secs(8);
    while !画面.session.scrollback_text().contains("Select model") {
        assert!(Instant::now() < 締切, "画面が開かない");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let 始め = Instant::now();
    while 始め.elapsed() < Duration::from_millis(1_600) {
        画面.manager.sweep_once();
        assert!(
            画面.session.meta().screen_relay.is_none(),
            "★自動で答えている最中の画面が、台に出た"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        !切替.is_finished(),
        "切替がもう終わっていて、確かめになっていない"
    );
    切替.abort();
    let _ = 切替.await;
    let 締切 = Instant::now() + Duration::from_secs(8);
    while 画面.session.meta().screen_relay.is_none() {
        画面.manager.sweep_once();
        assert!(
            Instant::now() < 締切,
            "★切替が終わっても、残った画面が台に出ない"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    画面.待つ(|relay| relay.text.contains("Select model")).await;
}

#[tokio::test]
async fn エフォートは_スライダーを1段ずつ動かし_このセッションだけのキーで確定する() {
    let 画面 = 起こす("effort").await;
    画面.フッタを出す().await;
    画面.session.request_effort("xhigh").await.expect("替わる");
    assert_eq!(画面.端末に届いたキー(), ["C", "C", "s:xhigh"]);
    画面.フッタを出す().await;
    画面.session.request_effort("low").await.expect("替わる");
    assert_eq!(画面.端末に届いたキー(), ["D", "s:low"]);
}

#[tokio::test]
async fn エフォートの最大は_画面の案内どおり_enter_で確定する() {
    let 画面 = 起こす("effort-max").await;
    画面.フッタを出す().await;
    画面.session.request_effort("max").await.expect("替わる");
    assert_eq!(画面.端末に届いたキー(), ["C", "C", "C", "enter:max"]);
}

#[tokio::test]
async fn 保存するキーしか無いエフォートの画面では_確定せずに閉じて断る() {
    let 画面 = 起こす("effort-save-only").await;
    std::fs::write(画面.置き場.join("tui.sh.nosession"), "").expect("書ける");
    画面.フッタを出す().await;
    let err = 画面.session.request_effort("high").await.expect_err("断る");
    assert!(err.to_string().contains("このセッションの間だけ"), "{err}");
    assert!(
        !画面.session.rendered_screen().contains("tab to toggle"),
        "★断った時点で、画面がまだ開いている（待っていた指示がこの画面へ入る）"
    );
    assert_eq!(画面.端末に届いたキー(), ["C", "esc"]);
}

#[tokio::test]
async fn エフォートの画面を動かしている間に送った指示は_閉じてから届く() {
    let mut 画面 = 起こす("effort-order").await;
    画面.フッタを出す().await;
    let (session, 送る側) = (Arc::clone(&画面.session), Arc::clone(&画面.session));
    let 切替 = tokio::spawn(async move { session.request_effort("xhigh").await });
    let 締切 = Instant::now() + Duration::from_secs(8);
    while !画面.session.scrollback_text().contains("tab to toggle") {
        assert!(Instant::now() < 締切, "画面が開かない");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    送る側
        .send_instruction("/model opus")
        .await
        .expect("送れる");
    切替.await.expect("終わる").expect("替わる");
    画面.待つ(|relay| relay.text.contains("Select model")).await;
    assert_eq!(画面.端末に届いたキー()[..3], ["C", "C", "s:xhigh"]);
}

#[tokio::test]
async fn エフォートの画面を動かしている間は_その画面を台に出さない() {
    let 画面 = 起こす("effort-hidden").await;
    std::fs::write(画面.置き場.join("tui.sh.slowdraw"), "").expect("書ける");
    画面.フッタを出す().await;
    let session = Arc::clone(&画面.session);
    let 始め = Instant::now();
    let 切替 = tokio::spawn(async move { session.request_effort("xhigh").await });
    while !切替.is_finished() {
        画面.manager.sweep_once();
        assert!(
            画面.session.meta().screen_relay.is_none(),
            "★動かしている画面が台に出た"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    切替.await.expect("終わる").expect("替わる");
    assert!(
        始め.elapsed() > Duration::from_millis(1_600),
        "速すぎて、確かめになっていない: {:?}",
        始め.elapsed()
    );
}

#[tokio::test]
async fn 選択画面が開いている間は_モデルもエフォートも打ち込まずに断る() {
    let mut 画面 = 起こす("switch-while-open").await;
    画面.フッタを出す().await;
    画面.開く("/closer").await;
    let 前 = 画面.端末に届いたキー();
    画面.session.request_effort("high").await.expect_err("断る");
    画面
        .session
        .request_model(&protocol::ModelId::new("haiku"), None)
        .await
        .expect_err("断る");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        画面.端末に届いたキー(),
        前,
        "★開いている選択画面へ打ち込んだ"
    );
}

#[tokio::test]
async fn エフォートの画面を動かしている間に頼んだモードの切り替えは_その画面へ打ち込まない() {
    let 画面 = 起こす("effort-mode").await;
    画面.フッタを出す().await;
    let (session, 替える側) = (Arc::clone(&画面.session), Arc::clone(&画面.session));
    let 切替 = tokio::spawn(async move { session.request_effort("xhigh").await });
    let 締切 = Instant::now() + Duration::from_secs(8);
    while !画面.session.scrollback_text().contains("tab to toggle") {
        assert!(Instant::now() < 締切, "画面が開かない");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let モード = tokio::spawn(async move {
        替える側
            .switch_permission_mode(&protocol::PermissionMode::new("plan"))
            .await
    });
    切替.await.expect("終わる").expect("替わる");
    assert_eq!(
        画面.端末に届いたキー()[..3],
        ["C", "C", "s:xhigh"],
        "★モードのキーがエフォートの画面へ入った"
    );
    モード.abort();
}

#[tokio::test]
async fn モデルの確かめが開いたまま残ったら_待っていた指示を打ち込まずに断る() {
    let 画面 = 起こす("switch-left-open").await;
    let 切替 = 画面.モデルを選ぶ("fable").await;
    let 締切 = Instant::now() + Duration::from_secs(8);
    while 画面.session.meta().model_requested.is_none() {
        assert!(Instant::now() < 締切, "切替を送っていない");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let err = 画面
        .session
        .send_instruction("次の指示")
        .await
        .expect_err("★開いたままの確かめへ、指示を打ち込んだ");
    assert!(err.to_string().contains("開いたまま"), "{err}");
    切替.await.expect("終わる");
    assert_eq!(画面.端末に届いたキー(), Vec::<String>::new());
}

#[tokio::test]
async fn 人があとから確かめに答えても_利用者の既定のモデルは元へ戻る() {
    let 画面 = 起こす("switch-recover").await;
    let 設定 = 画面.置き場.join("settings.json");
    std::fs::write(&設定, "{\n  \"model\": \"opus\"\n}\n").expect("書ける");
    画面.manager.claude_settings().refresh_default();
    画面.モデルを選ぶ("fable").await.await.expect("終わる");
    assert!(画面.session.meta().model_requested.is_none());
    std::fs::write(&設定, "{\n  \"model\": \"fable\"\n}\n").expect("書ける");
    画面
        .session
        .write_terminal_input(b"\r")
        .expect("答えられる");
    let 締切 = Instant::now() + Duration::from_secs(8);
    while !std::fs::read_to_string(&設定)
        .expect("読める")
        .contains("opus")
    {
        assert!(Instant::now() < 締切, "★既定のモデルが fable のまま残った");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
