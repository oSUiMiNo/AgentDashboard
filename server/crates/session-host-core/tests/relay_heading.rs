#![allow(non_snake_case)]
#![cfg(unix)]

mod common;

use protocol::{ScreenRelay, ws::ServerMessage};
use session_host_core::{
    config::SessionHostConfig,
    session::{Session, SessionManager},
};
use std::{os::unix::fs::PermissionsExt, path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::broadcast, time::Instant};

const 偽の見出しつきの窓: &str = r#"#!/bin/bash
stty -icanon -echo -icrnl min 1 time 0
items=("Alpha" "Beta" "Gamma")
cursor=0
open=0
list=0
deaf=0
style=permissions
keys="$0.keys"
buf=""
draw() {
  printf '\033[H\033[2J'
  printf '▔▔▔▔▔▔\r\n'
  printf '  Permissions  Allow  Ask  Deny\r\n\r\n'
  for i in "${!items[@]}"; do
    if ((i != cursor)); then
      printf '    %s\r\n' "${items[i]}"
    elif ((list)); then
      printf '  ❯ %s\r\n' "${items[i]}"
    else
      printf '  \033[38;5;244m❯\033[0m %s\r\n' "${items[i]}"
    fi
  done
  printf '\r\n'
  if ((!list)); then
    printf '  ↓ to navigate · ←/→ to switch · esc to close\r\n'
  elif [[ $style == sandbox ]]; then
    printf '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to close\r\n'
  else
    printf '  ←/→ to switch · / to search · enter to select · esc to close\r\n'
  fi
}
start() {
  open=1
  list=0
  deaf=0
  style=$1
  cursor=$2
  : >"$keys"
  draw
}
note() {
  printf '%s\n' "$1" >>"$keys"
  if ((open)); then draw; fi
}
printf '────────────────────\r\n❯ \r\n────────────────────\r\n'
echo "[fake-claude] ready"
while IFS= read -rsn1 -d '' ch; do
  if [[ $ch == $'\033' ]]; then
    c2=""
    IFS= read -rsn1 -t 0.05 -d '' c2
    if [[ $c2 != "[" ]]; then
      open=0
      printf '\033[H\033[2J[closed]\r\n'
      continue
    fi
    seq=""
    while IFS= read -rsn1 -t 0.05 -d '' c3; do
      seq="$seq$c3"
      [[ $c3 == [A-Za-z~] ]] && break
    done
    case "$seq" in
      A) if ((list && cursor > 0)); then cursor=$((cursor - 1)); fi; note A ;;
      B) if ((!list)); then
           if ((!deaf)); then list=1; fi
         elif ((cursor < ${#items[@]} - 1)); then
           cursor=$((cursor + 1))
         fi
         note B ;;
      200~|201~) ;;
      *) note "csi$seq" ;;
    esac
  elif [[ $ch == $'\r' || $ch == $'\n' ]]; then
    if ((open)); then
      if ((list)); then
        open=0
        note "enter:${items[cursor]}"
        printf '\033[H\033[2J[closed]\r\n'
      else
        note dropped-enter
      fi
    else
      case "$buf" in
        /permissions) start permissions 0 ;;
        /sandbox) start sandbox 2 ;;
        /deaf) start permissions 0; deaf=1 ;;
      esac
    fi
    buf=""
  elif [[ $ch == $'\025' ]]; then
    buf=""
  elif ((open)) && [[ $ch == " " ]]; then
    if ((list)); then note "space:${items[cursor]}"; else note dropped-space; fi
  else
    buf="$buf$ch"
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
    let 置き場 = std::env::temp_dir().join(format!("relay-heading-{}-{名}", std::process::id()));
    std::fs::create_dir_all(&置き場).expect("置き場を作れる");
    let program = 置き場.join("tui.sh");
    std::fs::write(&program, 偽の見出しつきの窓).expect("偽の画面を書ける");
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
    async fn 断りを待つ(&mut self) -> String {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            match tokio::time::timeout_at(deadline, self.便.recv()).await {
                Ok(Ok(ServerMessage::Error { message, .. })) => return message,
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(err)) => panic!("配信が閉じた: {err}"),
                Err(_) => panic!(
                    "断りが届かなかった。端末に届いたキー: {:?}",
                    self.端末に届いたキー()
                ),
            }
        }
    }

    async fn 待つ(&mut self, expected: impl Fn(&ScreenRelay) -> bool) -> ScreenRelay {
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut 最後 = None;
        loop {
            match tokio::time::timeout_at(deadline, self.便.recv()).await {
                Ok(Ok(ServerMessage::ScreenRelay {
                    relay: Some(relay), ..
                })) => {
                    if expected(&relay) {
                        return relay;
                    }
                    最後 = Some(relay.text);
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(err)) => panic!("配信が閉じた: {err}"),
                Err(_) => panic!(
                    "期待した中継が届かなかった。端末に届いたキー: {:?}\n最後の中継:\n{最後:?}",
                    self.端末に届いたキー()
                ),
            }
        }
    }

    async fn 開く(&mut self, command: &str) -> ScreenRelay {
        self.session
            .send_instruction(command)
            .await
            .expect("送れる");
        self.待つ(|relay| !relay.fading && relay.text.contains("↓ to navigate"))
            .await
    }

    fn 行へ押す(&self, kind: &str, label: &str, relay: &ScreenRelay) {
        let line = relay
            .text
            .lines()
            .position(|line| line.contains(label))
            .unwrap_or_else(|| panic!("{label} の行が無い:\n{}", relay.text));
        self.manager
            .press_relay_key(
                self.session.card_id,
                &format!("{kind}@{line}:{label}"),
                relay.requested_at,
            )
            .expect("受け付ける");
    }

    fn 端末に届いたキー(&self) -> Vec<String> {
        std::fs::read_to_string(self.置き場.join("tui.sh.keys"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    async fn キーが落ち着くのを待つ(&self) -> Vec<String> {
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut 前 = self.端末に届いたキー();
        let mut 変わった = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let 今 = self.端末に届いたキー();
            if 今 != 前 {
                前 = 今;
                変わった = Instant::now();
            } else if !前.is_empty() && 変わった.elapsed() >= Duration::from_secs(1) {
                return 前;
            }
            assert!(Instant::now() < deadline, "キーが落ち着かない: {前:?}");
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
}

#[tokio::test]
async fn decideは見出しに焦点がある窓で先に一覧へ入ってから1回で決まる() {
    let mut 画面 = 起こす("decide").await;
    let relay = 画面.開く("/permissions").await;

    画面.行へ押す("decide", "Alpha", &relay);
    assert_eq!(画面.キーが落ち着くのを待つ().await, ["B", "enter:Alpha"]);
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
}

#[tokio::test]
async fn toggleも見出しに焦点がある窓では先に一覧へ入る() {
    let mut 画面 = 起こす("toggle").await;
    let relay = 画面.開く("/permissions").await;

    画面.行へ押す("toggle", "Beta", &relay);
    assert_eq!(
        画面.キーが落ち着くのを待つ().await,
        ["B", "B", "space:Beta"]
    );
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
}

#[tokio::test]
async fn decideは見出しに焦点がある窓でも上の行へ着いて決まる() {
    let mut 画面 = 起こす("upward").await;
    let relay = 画面.開く("/sandbox").await;

    画面.行へ押す("decide", "Alpha", &relay);
    assert_eq!(
        画面.キーが落ち着くのを待つ().await,
        ["B", "A", "A", "enter:Alpha"]
    );
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
}

#[tokio::test]
async fn pickは見出しに焦点がある窓でいまの行を押しても一覧へ入る() {
    let mut 画面 = 起こす("pick").await;
    let relay = 画面.開く("/permissions").await;

    画面.行へ押す("pick", "Alpha", &relay);
    let next = 画面
        .待つ(|next| next.text.contains("enter to select"))
        .await;
    assert_eq!(next.requested_at, relay.requested_at);
    assert_eq!(画面.キーが落ち着くのを待つ().await, ["B"]);
    assert_eq!(画面.届いた断り(), Vec::<String>::new());
}

#[tokio::test]
async fn 一覧へ入れない窓では2回で諦めて何も確定しない() {
    let mut 画面 = 起こす("deaf").await;
    let relay = 画面.開く("/deaf").await;

    画面.行へ押す("decide", "Alpha", &relay);
    assert_eq!(画面.断りを待つ().await, "その項目まで動かせませんでした");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(画面.端末に届いたキー(), ["B", "B"]);
}
