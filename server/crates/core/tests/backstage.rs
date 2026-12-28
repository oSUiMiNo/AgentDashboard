//! 画面が捨てる記録の一覧は、サーバと画面で同じでなければならない。
//!
//! サーバは一覧の種類の中身を空にして送り（`server_core::transcript::BACKSTAGE_RECORDS`）、
//! 画面は一覧の種類の行を受け取った直後に捨てる（`web/src/lib/readableNodes.ts`）。
//! サーバにだけある種類は**画面に出るのに中身が空**になり、画面にだけある種類は
//! 捨てるものを送り続ける。どちらも動いて見えるので、ここで突き合わせる。

#![allow(non_snake_case)]

use std::collections::BTreeSet;
use std::path::Path;

fn 画面の一覧() -> BTreeSet<String> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../web/src/lib/readableNodes.ts");
    let source = std::fs::read_to_string(&path).expect("画面の一覧を読めること");
    let (_, rest) = source
        .split_once("const BACKSTAGE_RECORDS = new Set([")
        .expect("画面の一覧の宣言が見つからない");
    let (body, _) = rest
        .split_once("])")
        .expect("画面の一覧の終わりが見つからない");
    let listed: BTreeSet<String> = body
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| {
            item.strip_prefix('\'')
                .and_then(|item| item.strip_suffix('\''))
                .unwrap_or_else(|| panic!("文字列ではない項目: {item}"))
                .to_string()
        })
        .collect();
    assert!(!listed.is_empty(), "画面の一覧が空");
    listed
}

#[test]
fn 画面が捨てる記録の一覧はサーバと画面で一致する() {
    let server: BTreeSet<String> = server_core::transcript::BACKSTAGE_RECORDS
        .iter()
        .map(|item| item.to_string())
        .collect();
    assert_eq!(server, 画面の一覧());
}
