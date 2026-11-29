//! 画像のヘッダから幅と高さを読む（追加要件。claude が読めない画素数の画像を、置く前に断るため）。
//!
//! 中身は解かない。先頭の決まった場所の数を読むだけ。読めなければ `None`（通す）——
//! 断るのは「読めて、しかも多すぎる」ときだけにする。外したときに正しい画像を断らないため。

/// 幅と高さ。読めなければ `None`。`media_type` は見ず、先頭のバイト列で形式を見分ける。
pub fn 寸法(bytes: &[u8]) -> Option<(u32, u32)> {
    png(bytes)
        .or_else(|| gif(bytes))
        .or_else(|| webp(bytes))
        .or_else(|| jpeg(bytes))
}

fn u16_be(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 2)?;
    Some(u32::from(u16::from_be_bytes([slice[0], slice[1]])))
}

fn u16_le(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 2)?;
    Some(u32::from(u16::from_le_bytes([slice[0], slice[1]])))
}

fn u24_le(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 3)?;
    Some(u32::from(slice[0]) | (u32::from(slice[1]) << 8) | (u32::from(slice[2]) << 16))
}

fn u32_be(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn u32_le(bytes: &[u8], at: usize) -> Option<u32> {
    let slice = bytes.get(at..at + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// 先頭8バイトが署名、12〜16 が `IHDR`。幅は 16〜20、高さは 20〜24（どちらも u32 BE）。
fn png(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..8)? != b"\x89PNG\r\n\x1a\n" || bytes.get(12..16)? != b"IHDR" {
        return None;
    }
    Some((u32_be(bytes, 16)?, u32_be(bytes, 20)?))
}

/// 先頭6バイトが `GIF87a`／`GIF89a`。幅は 6〜8、高さは 8〜10（どちらも u16 LE）。
fn gif(bytes: &[u8]) -> Option<(u32, u32)> {
    let head = bytes.get(..6)?;
    if head != b"GIF87a" && head != b"GIF89a" {
        return None;
    }
    Some((u16_le(bytes, 6)?, u16_le(bytes, 8)?))
}

/// `RIFF`（0〜4）・`WEBP`（8〜12）のあと、12〜16 の枠の名前で `VP8 `・`VP8L`・`VP8X` に分かれる。
fn webp(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WEBP" {
        return None;
    }
    match bytes.get(12..16)? {
        b"VP8 " => {
            if bytes.get(23..26)? != [0x9D, 0x01, 0x2A] {
                return None;
            }
            Some((u16_le(bytes, 26)? & 0x3FFF, u16_le(bytes, 28)? & 0x3FFF))
        }
        b"VP8L" => {
            if *bytes.get(20)? != 0x2F {
                return None;
            }
            let packed = u32_le(bytes, 21)?;
            Some(((packed & 0x3FFF) + 1, ((packed >> 14) & 0x3FFF) + 1))
        }
        b"VP8X" => Some((u24_le(bytes, 24)? + 1, u24_le(bytes, 27)? + 1)),
        _ => None,
    }
}

/// 先頭が `FF D8`。区切り（マーカー）を順にたどり、最初の SOF（枠の大きさを持つもの）から
/// 高さ（`i+3`〜）と幅（`i+5`〜）を読む。
fn jpeg(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut at = 2;
    loop {
        if *bytes.get(at)? != 0xFF {
            return None;
        }
        // 詰め物の 0xFF が続く間は進める
        while *bytes.get(at)? == 0xFF {
            at += 1;
        }
        let marker = *bytes.get(at)?;
        at += 1;
        match marker {
            // 長さを持たない
            0xD8 | 0x01 | 0xD0..=0xD7 => continue,
            // 終わり／画像の本体の始まり（ここから先に枠の大きさは無い）
            0xD9 | 0xDA => return None,
            _ => {}
        }
        let len = u16_be(bytes, at)? as usize;
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            return Some((u16_be(bytes, at + 5)?, u16_be(bytes, at + 3)?));
        }
        if len < 2 {
            return None;
        }
        at += len;
    }
}

#[cfg(test)]
mod tests {
    #![allow(non_snake_case)]
    use super::*;

    fn png_of(幅: u32, 高さ: u32) -> Vec<u8> {
        let mut body = b"\x89PNG\r\n\x1a\n".to_vec();
        body.extend_from_slice(&[0, 0, 0, 13]);
        body.extend_from_slice(b"IHDR");
        body.extend_from_slice(&幅.to_be_bytes());
        body.extend_from_slice(&高さ.to_be_bytes());
        body.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        body
    }

    #[test]
    fn pngの幅と高さを読む() {
        assert_eq!(寸法(&png_of(16384, 16384)), Some((16384, 16384)));
        assert_eq!(寸法(&png_of(12000, 3000)), Some((12000, 3000)));
    }

    #[test]
    fn gifの幅と高さを読む() {
        let mut body = b"GIF89a".to_vec();
        body.extend_from_slice(&300u16.to_le_bytes());
        body.extend_from_slice(&200u16.to_le_bytes());
        body.extend_from_slice(&[0x80, 0, 0]);
        assert_eq!(寸法(&body), Some((300, 200)));
        let mut old = b"GIF87a".to_vec();
        old.extend_from_slice(&1u16.to_le_bytes());
        old.extend_from_slice(&2u16.to_le_bytes());
        assert_eq!(寸法(&old), Some((1, 2)));
    }

    fn webp_head(kind: &[u8; 4]) -> Vec<u8> {
        let mut body = b"RIFF".to_vec();
        body.extend_from_slice(&[0, 0, 0, 0]);
        body.extend_from_slice(b"WEBP");
        body.extend_from_slice(kind);
        body
    }

    #[test]
    fn webpの3種の幅と高さを読む() {
        // VP8 （損失あり）：12〜16 が枠の名前、16〜20 が長さ、20〜23 がフレームタグ、
        // 23〜26 が開始符号、26〜30 が幅と高さ（14 ビット）
        let mut lossy = webp_head(b"VP8 ");
        lossy.extend_from_slice(&[0, 0, 0, 0]);
        lossy.extend_from_slice(&[0, 0, 0]);
        lossy.extend_from_slice(&[0x9D, 0x01, 0x2A]);
        lossy.extend_from_slice(&(640u16 | 0xC000).to_le_bytes());
        lossy.extend_from_slice(&480u16.to_le_bytes());
        assert_eq!(寸法(&lossy), Some((640, 480)));

        // VP8L（損失なし）：20 が 0x2F、21〜25 に幅-1（14 ビット）と高さ-1（14 ビット）
        let mut lossless = webp_head(b"VP8L");
        lossless.extend_from_slice(&[0, 0, 0, 0]);
        lossless.push(0x2F);
        let packed: u32 = 799 | (599 << 14);
        lossless.extend_from_slice(&packed.to_le_bytes());
        assert_eq!(寸法(&lossless), Some((800, 600)));

        // VP8X（拡張）：24〜27 に幅-1、27〜30 に高さ-1（24 ビット）
        let mut extended = webp_head(b"VP8X");
        // 16〜20 が長さ、20〜24 が旗
        extended.extend_from_slice(&[0, 0, 0, 0]);
        extended.extend_from_slice(&[0, 0, 0, 0]);
        extended.extend_from_slice(&[0x1F, 0x4E, 0x00]);
        extended.extend_from_slice(&[0x0F, 0x27, 0x00]);
        assert_eq!(寸法(&extended), Some((20000, 10000)));
    }

    fn jpeg_with(segments: &[&[u8]], sof: &[u8]) -> Vec<u8> {
        let mut body = vec![0xFF, 0xD8];
        for segment in segments {
            body.extend_from_slice(segment);
        }
        body.extend_from_slice(sof);
        body
    }

    fn app0() -> Vec<u8> {
        let mut segment = vec![0xFF, 0xE0, 0x00, 0x10];
        segment.extend_from_slice(&[0u8; 14]);
        segment
    }

    fn sof0(幅: u16, 高さ: u16) -> Vec<u8> {
        let mut segment = vec![0xFF, 0xC0, 0x00, 0x11, 0x08];
        segment.extend_from_slice(&高さ.to_be_bytes());
        segment.extend_from_slice(&幅.to_be_bytes());
        segment.extend_from_slice(&[0u8; 10]);
        segment
    }

    #[test]
    fn jpegの幅と高さを読む() {
        let body = jpeg_with(&[&app0()], &sof0(4000, 3000));
        assert_eq!(寸法(&body), Some((4000, 3000)));
    }

    #[test]
    fn jpegはsofの前にdhtがあっても読める() {
        // DHT（FF C4）は SOF ではない。長さを持つ別の区切りとして読み飛ばす
        let mut dht = vec![0xFF, 0xC4, 0x00, 0x08];
        dht.extend_from_slice(&[0u8; 6]);
        let body = jpeg_with(&[&app0(), &dht], &sof0(16384, 100));
        assert_eq!(寸法(&body), Some((16384, 100)));
    }

    #[test]
    fn jpegは詰め物の_ff_があっても読める() {
        let mut body = vec![0xFF, 0xD8, 0xFF, 0xFF];
        body.extend_from_slice(&app0()[1..]);
        body.extend_from_slice(&sof0(50, 60));
        assert_eq!(寸法(&body), Some((50, 60)));
    }

    #[test]
    fn 壊れたものや短いものは_none_でパニックしない() {
        let cases: Vec<Vec<u8>> = vec![
            vec![],
            b"\x89PNG".to_vec(),
            b"\x89PNG\r\n\x1a\n".to_vec(),
            b"GIF89".to_vec(),
            b"RIFF".to_vec(),
            b"RIFF\0\0\0\0WEBPVP8 ".to_vec(),
            b"RIFF\0\0\0\0WEBPVP8L".to_vec(),
            b"RIFF\0\0\0\0WEBPVP8X".to_vec(),
            vec![0xFF, 0xD8],
            vec![0xFF, 0xD8, 0xFF],
            vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00],
            vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x00],
            vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08],
            vec![3, 141, 59, 26, 53, 58, 97, 93, 23, 84],
        ];
        for case in cases {
            assert_eq!(寸法(&case), None, "{case:?}");
        }
    }

    #[test]
    fn 長さ0の区切りで止まらずに終わる() {
        // 長さが 2 未満の区切りは進めなくなるので None にする（無限に回らないこと）
        let body = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x00, 0xFF, 0xC0];
        assert_eq!(寸法(&body), None);
    }
}
