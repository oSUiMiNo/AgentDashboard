# 版上げの作業役を Claude モデルで起こせないとき、メインが手順をなぞる（2026-12-01）

## 状況
Claude モデルが週の使用上限（HTTP 429、12月3日 1:00 まで）で、`version_release` の作業役（Haiku）を起こせなかった。呼び出し側（メイン）が `mainflow.md` を上から順になぞって版を配った（0.1.173・0.1.174・0.1.175）。

## 手順書との食い違い
- 署名行：手順書の例は `Claude Haiku 5.5 <noreply@anthropic.com>`。実際は `Claude Code <noreply@anthropic.com>` で版のコミットを作った。
- それ以外（門1〜門5・ship・build-live・release-check）は手順書のまま。

## 0.1.175 で止まった所（記録）
- 門5（GitHub の Release）が `status: failed`。落ちた作業：`build-local-artifacts (aarch64-apple-darwin)：cancelled`。
- 見立ては「一時の不調の印が無い」だったため、`--rerun-transient` では直らず【止まる】に従って止めた。状態ファイルの phase は `5`。
- 配布（タグ・main の push）と実機ツリーの 0.1.175 は済んでいる。
