use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const MARKER: &str = "compact_boundary";

const READ_BUFFER_BYTES: usize = 1 << 20;

const HEAD_BYTES: u64 = 4096;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionCounts {
    pub auto: u64,
    pub manual: u64,
    pub other: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    Auto,
    Manual,
    Other,
}

impl CompactionCounts {
    pub fn add(&mut self, trigger: Trigger) {
        match trigger {
            Trigger::Auto => self.auto += 1,
            Trigger::Manual => self.manual += 1,
            Trigger::Other => self.other += 1,
        }
    }
}

pub fn classify(line: &[u8]) -> Option<Trigger> {
    let text = std::str::from_utf8(line).ok()?;
    if !text.contains(MARKER) {
        return None;
    }
    let value: Value = serde_json::from_str(text).ok()?;
    let record = value.as_object()?;
    if record.get("type").and_then(Value::as_str) != Some("system") {
        return None;
    }
    if record.get("subtype").and_then(Value::as_str) != Some(MARKER) {
        return None;
    }
    if record
        .get("forkedFrom")
        .is_some_and(|forked| !forked.is_null())
    {
        return None;
    }
    let trigger = record
        .get("compactMetadata")
        .and_then(|meta| meta.get("trigger"))
        .and_then(Value::as_str);
    Some(match trigger {
        Some("auto") => Trigger::Auto,
        Some("manual") => Trigger::Manual,
        _ => Trigger::Other,
    })
}

pub fn count_lines<R: BufRead>(reader: &mut R, counts: &mut CompactionCounts) -> io::Result<u64> {
    let mut consumed = 0u64;
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        if read == 0 || line.last() != Some(&b'\n') {
            break;
        }
        consumed += read as u64;
        if let Some(trigger) = classify(&line[..read - 1]) {
            counts.add(trigger);
        }
    }
    Ok(consumed)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Progress {
    pub offset: u64,
    pub counts: CompactionCounts,
    pub head: u64,
}

pub fn advance(path: &Path, progress: &mut Progress) -> io::Result<CompactionCounts> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    if len < progress.offset
        || !ends_line_at(&mut file, progress.offset)?
        || head_of(&mut file, progress.offset)? != progress.head
    {
        *progress = Progress::default();
    }
    if len == progress.offset {
        return Ok(progress.counts);
    }
    file.seek(SeekFrom::Start(progress.offset))?;
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
    let mut counts = progress.counts;
    let consumed = count_lines(&mut reader, &mut counts)?;
    let mut file = reader.into_inner();
    progress.offset += consumed;
    progress.counts = counts;
    progress.head = head_of(&mut file, progress.offset)?;
    Ok(counts)
}

fn head_of(file: &mut File, offset: u64) -> io::Result<u64> {
    if offset == 0 {
        return Ok(0);
    }
    let mut head = Vec::new();
    file.seek(SeekFrom::Start(0))?;
    file.by_ref()
        .take(offset.min(HEAD_BYTES))
        .read_to_end(&mut head)?;
    let mut hasher = DefaultHasher::new();
    head.hash(&mut hasher);
    Ok(hasher.finish())
}

fn ends_line_at(file: &mut File, offset: u64) -> io::Result<bool> {
    if offset == 0 {
        return Ok(true);
    }
    file.seek(SeekFrom::Start(offset - 1))?;
    let mut last = [0u8; 1];
    file.read_exact(&mut last)?;
    Ok(last[0] == b'\n')
}

#[derive(Debug, Default)]
pub struct CompactionTally {
    files: Mutex<HashMap<PathBuf, Arc<Mutex<Progress>>>>,
}

impl CompactionTally {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn count(&self, path: &Path) -> io::Result<CompactionCounts> {
        let slot = {
            let mut files = self.files.lock().expect("ロックが壊れていない");
            Arc::clone(files.entry(path.to_path_buf()).or_default())
        };
        let result = {
            let mut progress = slot.lock().expect("ロックが壊れていない");
            advance(path, &mut progress)
        };
        if result
            .as_ref()
            .is_err_and(|err| err.kind() == io::ErrorKind::NotFound)
        {
            let mut files = self.files.lock().expect("ロックが壊れていない");
            if files
                .get(path)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                files.remove(path);
            }
        }
        result
    }

    pub fn progress_of(&self, path: &Path) -> Option<Progress> {
        let slot = self
            .files
            .lock()
            .expect("ロックが壊れていない")
            .get(path)
            .cloned()?;
        let progress = *slot.lock().expect("ロックが壊れていない");
        Some(progress)
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]

    use super::*;
    use std::io::{Cursor, Write};

    fn boundary(trigger: Option<&str>) -> String {
        match trigger {
            Some(trigger) => format!(
                r#"{{"type":"system","subtype":"compact_boundary","uuid":"a","content":"Conversation compacted","compactMetadata":{{"trigger":"{trigger}","preTokens":100}}}}"#
            ),
            None => r#"{"type":"system","subtype":"compact_boundary","uuid":"b","content":"Conversation compacted"}"#.to_string(),
        }
    }

    fn user(text: &str) -> String {
        serde_json::json!({
            "type": "user",
            "uuid": "u",
            "message": { "role": "user", "content": text },
        })
        .to_string()
    }

    fn count_text(text: &str) -> (CompactionCounts, u64) {
        let mut counts = CompactionCounts::default();
        let consumed =
            count_lines(&mut Cursor::new(text.as_bytes()), &mut counts).expect("読めること");
        (counts, consumed)
    }

    #[test]
    fn 自動と手動とトリガ無しを分けて数える() {
        let text = format!(
            "{}\n{}\n{}\n{}\n{}\n",
            boundary(Some("auto")),
            boundary(Some("manual")),
            boundary(None),
            boundary(Some("auto")),
            boundary(Some("scheduled")),
        );
        let (counts, consumed) = count_text(&text);
        assert_eq!(
            counts,
            CompactionCounts {
                auto: 2,
                manual: 1,
                other: 2,
            }
        );
        assert_eq!(consumed, text.len() as u64);
    }

    #[test]
    fn 圧縮の境目でない行は数えない() {
        let text = format!(
            "{}\n{}\n{}\n",
            user("こんにちは"),
            r#"{"type":"system","subtype":"turn_duration","durationMs":5}"#,
            r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"はい"}]}}"#,
        );
        assert_eq!(count_text(&text).0, CompactionCounts::default());
    }

    #[test]
    fn 枝分かれで親から引き継いだ行は数えない() {
        let forked = r#"{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto"},"forkedFrom":{"sessionId":"s","messageUuid":"m"}}"#;
        let forked_string = r#"{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"manual"},"forkedFrom":"s"}"#;
        let own = boundary(Some("manual"));
        let text = format!("{forked}\n{forked_string}\n{own}\n");
        assert_eq!(
            count_text(&text).0,
            CompactionCounts {
                auto: 0,
                manual: 1,
                other: 0,
            }
        );
    }

    #[test]
    fn forkedFromがnullなら自分の行として数える() {
        let line = r#"{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto"},"forkedFrom":null}"#;
        assert_eq!(classify(line.as_bytes()), Some(Trigger::Auto));
    }

    #[test]
    fn 発言の本文に語があるだけでは数えない() {
        let mention = user("compact_boundary の行を数えて。subtype は compact_boundary");
        let nested = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": {
                    "type": "system",
                    "subtype": "compact_boundary",
                    "compactMetadata": { "trigger": "auto" },
                },
            },
        })
        .to_string();
        let text = format!("{mention}\n{nested}\n");
        assert_eq!(count_text(&text).0, CompactionCounts::default());
    }

    #[test]
    fn 最上位が物でない行は数えない() {
        let text = "\"compact_boundary\"\n[\"system\",\"compact_boundary\"]\n";
        let (counts, consumed) = count_text(text);
        assert_eq!(counts, CompactionCounts::default());
        assert_eq!(consumed, text.len() as u64);
    }

    #[test]
    fn 壊れた行は飛ばして次を数える() {
        let text = format!(
            "{}\n{}\n{}\n",
            r#"{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"au"#,
            "\u{fffd}compact_boundary{{{",
            boundary(Some("auto")),
        );
        let mut bytes = text.into_bytes();
        bytes.splice(0..0, [0xff, 0xfe]);
        bytes.extend_from_slice(b"\xffcompact_boundary\n");
        let mut counts = CompactionCounts::default();
        let consumed = count_lines(&mut Cursor::new(&bytes), &mut counts).expect("読めること");
        assert_eq!(
            counts,
            CompactionCounts {
                auto: 1,
                manual: 0,
                other: 0,
            }
        );
        assert_eq!(consumed, bytes.len() as u64);
    }

    #[test]
    fn 改行で終わらない最後の行は数えず位置も進めない() {
        let complete = format!("{}\n", boundary(Some("auto")));
        let text = format!("{complete}{}", boundary(Some("manual")));
        let (counts, consumed) = count_text(&text);
        assert_eq!(
            counts,
            CompactionCounts {
                auto: 1,
                manual: 0,
                other: 0,
            }
        );
        assert_eq!(consumed, complete.len() as u64);
    }

    #[test]
    fn CRLFで終わる行も数える() {
        let text = format!("{}\r\n", boundary(Some("manual")));
        let (counts, consumed) = count_text(&text);
        assert_eq!(counts.manual, 1);
        assert_eq!(consumed, text.len() as u64);
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "agentdashboard-compactions-{label}-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).expect("一時ディレクトリを作れること");
            Self(dir)
        }

        fn file(&self) -> PathBuf {
            self.0.join("session.jsonl")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    fn append(path: &Path, text: &str) {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .expect("開けること");
        file.write_all(text.as_bytes()).expect("書けること");
    }

    #[test]
    fn 控えた位置からは続きだけを読む() {
        let scratch = Scratch::new("resume");
        let path = scratch.file();
        let head = user(&"あ".repeat(2000));
        let first = format!("{head}\n{}\n", boundary(Some("auto")));
        assert!(head.len() as u64 > HEAD_BYTES);
        append(&path, &first);

        let tally = CompactionTally::new();
        assert_eq!(tally.count(&path).expect("読めること").auto, 1);
        assert_eq!(
            tally.progress_of(&path).expect("控えがあること").offset,
            first.len() as u64
        );

        let filler = format!("{head}\n{}\n", " ".repeat(first.len() - head.len() - 2));
        assert_eq!(filler.len(), first.len());
        std::fs::write(&path, &filler).expect("書けること");
        let second = format!("{}\n{}\n", boundary(Some("manual")), user("つづき"));
        append(&path, &second);

        let counts = tally.count(&path).expect("読めること");
        assert_eq!(
            counts,
            CompactionCounts {
                auto: 1,
                manual: 1,
                other: 0,
            },
            "頭から読み直していれば auto は 0 になる"
        );
        assert_eq!(
            tally.progress_of(&path).expect("控えがあること").offset,
            (first.len() + second.len()) as u64
        );
    }

    #[test]
    fn 続きは前回の数に足される() {
        let scratch = Scratch::new("carry");
        let path = scratch.file();
        append(&path, &format!("{}\n", boundary(Some("auto"))));

        let mut progress = Progress::default();
        advance(&path, &mut progress).expect("読めること");
        let after_first = progress;

        append(&path, &format!("{}\n", boundary(None)));
        let counts = advance(&path, &mut progress).expect("読めること");
        assert_eq!(
            counts,
            CompactionCounts {
                auto: 1,
                manual: 0,
                other: 1,
            }
        );
        assert!(progress.offset > after_first.offset);

        let unchanged = advance(&path, &mut progress).expect("読めること");
        assert_eq!(unchanged, counts, "増えていなければ同じ数を返す");
    }

    #[test]
    fn 書きかけの最後の行は書き終わってから数える() {
        let scratch = Scratch::new("partial");
        let path = scratch.file();
        let line = boundary(Some("manual"));
        let (head, tail) = line.split_at(line.len() / 2);
        append(&path, head);

        let tally = CompactionTally::new();
        assert_eq!(
            tally.count(&path).expect("読めること"),
            CompactionCounts::default()
        );
        assert_eq!(tally.progress_of(&path).expect("控えがあること").offset, 0);

        append(&path, &format!("{tail}\n"));
        assert_eq!(tally.count(&path).expect("読めること").manual, 1);
    }

    #[test]
    fn ファイルが控えより短くなったら最初から数え直す() {
        let scratch = Scratch::new("shrink");
        let path = scratch.file();
        append(
            &path,
            &format!(
                "{}\n{}\n{}\n",
                boundary(Some("auto")),
                boundary(Some("auto")),
                boundary(Some("auto"))
            ),
        );
        let tally = CompactionTally::new();
        assert_eq!(tally.count(&path).expect("読めること").auto, 3);

        std::fs::write(&path, format!("{}\n", boundary(Some("manual")))).expect("書けること");
        assert_eq!(
            tally.count(&path).expect("読めること"),
            CompactionCounts {
                auto: 0,
                manual: 1,
                other: 0,
            }
        );
    }

    #[test]
    fn 置き換わって控えより長くなったファイルも最初から数え直す() {
        let scratch = Scratch::new("replaced");
        let path = scratch.file();
        append(&path, &format!("{}\n", boundary(Some("auto"))));
        let tally = CompactionTally::new();
        assert_eq!(tally.count(&path).expect("読めること").auto, 1);

        std::fs::write(
            &path,
            format!(
                "{}{}\n{}\n",
                "x".repeat(7),
                boundary(Some("manual")),
                boundary(Some("manual"))
            ),
        )
        .expect("書けること");
        assert_eq!(
            tally.count(&path).expect("読めること"),
            CompactionCounts {
                auto: 0,
                manual: 1,
                other: 0,
            }
        );
    }

    #[test]
    fn 置き換わった中身の同じ位置に改行があっても最初から数え直す() {
        let scratch = Scratch::new("replaced-aligned");
        let path = scratch.file();
        let first = format!("{}\n", boundary(Some("auto")));
        append(&path, &first);
        let tally = CompactionTally::new();
        assert_eq!(tally.count(&path).expect("読めること").auto, 1);

        let filler = format!("{}\n", "y".repeat(first.len() - 1));
        std::fs::write(&path, format!("{filler}{}\n", boundary(Some("manual"))))
            .expect("書けること");
        assert_eq!(
            tally.count(&path).expect("読めること"),
            CompactionCounts {
                auto: 0,
                manual: 1,
                other: 0,
            }
        );
    }

    #[test]
    fn 無いファイルは見つからないと返し控えを残さない() {
        let scratch = Scratch::new("missing");
        let path = scratch.file();
        let tally = CompactionTally::new();
        let err = tally.count(&path).expect_err("無いこと");
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert!(tally.progress_of(&path).is_none());
    }

    #[test]
    fn 数はjsonで3つの欄になる() {
        let json = serde_json::to_value(CompactionCounts {
            auto: 3,
            manual: 1,
            other: 0,
        })
        .expect("書けること");
        assert_eq!(
            json,
            serde_json::json!({ "auto": 3, "manual": 1, "other": 0 })
        );
    }
}
