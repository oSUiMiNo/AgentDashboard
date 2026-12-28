//! 送った画像の置き場所を、読まれるのを待っている行へ付ける。
//!
//! 記録（`queue-operation`）に載るのは `[Image #N]` という番号だけで、絵の置き場所は
//! 読まれるまで書かれない。置き場所を知っているのは、送った側（ここ）だけである。

use protocol::{Node, QueuedImage, Timestamp, TreeNode};
use std::collections::{BTreeSet, VecDeque};

use super::input;

const KEPT: usize = 32;
const WRITTEN_WITHIN_MS: Timestamp = 60_000;

#[derive(Default)]
pub struct SentImages {
    sent: VecDeque<Sent>,
}

struct Sent {
    at: Timestamp,
    text: String,
    typed: BTreeSet<u64>,
    paths: Vec<String>,
}

impl SentImages {
    pub fn note(&mut self, at: Timestamp, text: &str, paths: Vec<String>) {
        if paths.is_empty() {
            return;
        }
        self.sent.push_back(Sent {
            at,
            text: words_of(text),
            typed: input::image_mark_numbers(text),
            paths,
        });
        while self.sent.len() > KEPT {
            self.sent.pop_front();
        }
    }

    pub fn attach(&self, item: &mut TreeNode) {
        let ts = item.ts;
        let Node::QueuedMessage {
            text,
            taken: false,
            images,
            ..
        } = &mut item.node
        else {
            return;
        };
        if !images.is_empty() || self.sent.is_empty() {
            return;
        }
        let marks = input::image_mark_numbers(text);
        if marks.is_empty() {
            return;
        }
        let words = words_of(text);
        let found = self.sent.iter().rev().find_map(|sent| {
            if sent.at > ts || ts - sent.at > WRITTEN_WITHIN_MS || sent.text != words {
                return None;
            }
            let fresh: Vec<u64> = marks.difference(&sent.typed).copied().collect();
            (fresh.len() == sent.paths.len()).then_some((sent, fresh))
        });
        if let Some((sent, numbers)) = found {
            *images = sent
                .paths
                .iter()
                .zip(numbers)
                .map(|(path, number)| QueuedImage {
                    path: path.clone(),
                    number: u32::try_from(number).ok(),
                })
                .collect();
        }
    }
}

fn words_of(text: &str) -> String {
    let bare = without_paste_marks(text);
    let mut rest = bare.as_str();
    let mut words = String::with_capacity(text.len());
    while let Some(at) = rest.find("[Image #") {
        let (before, mark) = rest.split_at(at);
        words.extend(
            before
                .chars()
                .filter(|ch| !ch.is_whitespace() && *ch != '\u{1b}'),
        );
        let body = &mark["[Image #".len()..];
        let digits = body.chars().take_while(char::is_ascii_digit).count();
        if digits > 0 && body[digits..].starts_with(']') {
            rest = &body[digits + 1..];
        } else {
            words.push_str("[Image#");
            rest = body;
        }
    }
    words.extend(
        rest.chars()
            .filter(|ch| !ch.is_whitespace() && *ch != '\u{1b}'),
    );
    words
}

/// claude は、分けて貼った改行のある文を `<pasted_content id="…">` の行で挟んで記録する。
fn without_paste_marks(text: &str) -> String {
    text.lines()
        .filter(|line| !is_paste_mark(line.trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_paste_mark(line: &str) -> bool {
    let Some(tag) = line
        .strip_prefix('<')
        .and_then(|rest| rest.strip_suffix('>'))
    else {
        return false;
    };
    let Some(rest) = tag
        .strip_prefix('/')
        .unwrap_or(tag)
        .strip_prefix("pasted_content")
    else {
        return false;
    };
    rest.is_empty()
        || rest
            .strip_prefix(" id=\"")
            .and_then(|rest| rest.strip_suffix('"'))
            .is_some_and(|id| !id.contains('"'))
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use protocol::NodeId;

    fn 待ち(ts: Timestamp, text: &str) -> TreeNode {
        TreeNode {
            id: NodeId("queue:s:0".to_string()),
            parent: None,
            node: Node::QueuedMessage {
                text: text.to_string(),
                taken: false,
                images: Vec::new(),
                ended: None,
            },
            ts,
            branch: 0,
        }
    }

    fn 絵(sent: &SentImages, ts: Timestamp, text: &str) -> Vec<(String, Option<u32>)> {
        let mut item = 待ち(ts, text);
        sent.attach(&mut item);
        let Node::QueuedMessage { images, .. } = item.node else {
            panic!("待ちの行のまま");
        };
        images
            .into_iter()
            .map(|image| (image.path, image.number))
            .collect()
    }

    fn 道(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| (*path).to_string()).collect()
    }

    #[test]
    fn 待ちの行へ_送った画像の置き場所が番号の順に付く() {
        let mut sent = SentImages::default();
        sent.note(1_000, "これを\nこう 直して", 道(&["/a.png", "/b.png"]));
        assert_eq!(
            絵(&sent, 1_500, "[Image #56] [Image #57] これを\nこう 直して"),
            vec![
                ("/a.png".to_string(), Some(56)),
                ("/b.png".to_string(), Some(57))
            ]
        );
    }

    #[test]
    fn 文の途中へ入れた画像と_利用者が打った印を取り違えない() {
        let mut sent = SentImages::default();
        sent.note(1_000, "[Image #3] の右を直して", 道(&["/a.png"]));
        assert_eq!(
            絵(&sent, 1_500, "[Image #3] の右を[Image #9]直して"),
            vec![("/a.png".to_string(), Some(9))]
        );
    }

    #[test]
    fn 貼り付けの印で挟まれて記録された文にも付く() {
        let mut sent = SentImages::default();
        sent.note(1_000, "1行目\n\n    3行目", 道(&["/a.png"]));
        assert_eq!(
            絵(
                &sent,
                1_500,
                "[Image #1] \n\n<pasted_content id=\"c7b8\">\n1行目\n\n    3行目\n</pasted_content id=\"c7b8\">"
            ),
            vec![("/a.png".to_string(), Some(1))]
        );
    }

    #[test]
    fn 文が違う_枚数が違う_古い送信には付けない() {
        let mut sent = SentImages::default();
        sent.note(1_000, "これを直して", 道(&["/a.png"]));
        assert!(絵(&sent, 1_500, "[Image #1] 別の話").is_empty());
        assert!(絵(&sent, 1_500, "[Image #1] [Image #2] これを直して").is_empty());
        assert!(絵(&sent, 900, "[Image #1] これを直して").is_empty());
        assert!(絵(&sent, 100_000, "[Image #1] これを直して").is_empty());
        assert!(絵(&sent, 1_500, "これを直して").is_empty());
    }

    #[test]
    fn 同じ文を続けて送ったら_それぞれの時刻の直前の画像が付く() {
        let mut sent = SentImages::default();
        sent.note(1_000, "", 道(&["/a.png"]));
        sent.note(3_000, "", 道(&["/b.png"]));
        assert_eq!(
            絵(&sent, 1_200, "[Image #1]"),
            vec![("/a.png".to_string(), Some(1))]
        );
        assert_eq!(
            絵(&sent, 3_200, "[Image #2]"),
            vec![("/b.png".to_string(), Some(2))]
        );
    }
}
