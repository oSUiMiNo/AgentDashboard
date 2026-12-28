# 大文字と小文字だけ違う名前で、Mac と Windows の組み立てが落ちた
日時：2026-12-29 00:08（0.1.210）
段：5（release-check）

起きたこと：門1〜門4は緑でタグまで押したが、GitHub の Release で macOS 2つ・Windows 1つの「web をビルドする」が落ち、リリースが作られなかった。`web/src/components/ScreenRelay/` に `RelayAmend.tsx` と `relayAmend.ts` が並んでいて、`import … from './relayAmend'` が、大文字と小文字を区別しない OS では `RelayAmend.tsx` に当たった。

なぜ門で止まらなかったか：門1（make ci）は Linux だけで組み立てる。Linux は大文字と小文字を区別するので、2つは別のファイルとして正しく組み上がる。

直した内容：名前を `amendState.ts` に変えた。`web/src/fileNames.test.ts` が、`web/src` と `web/e2e` の同じフォルダに、大文字と小文字だけ違う名前・拡張子を省くと重なる名前があると落ちる。`npm test` に入るので、門1で止まる（名前を元へ戻すと落ちることを確かめた）。

残る穴：Rust の側で Windows・macOS でだけ落ちる書き方（`std::os::unix` など）は、今も門1では見つからない。呼び出し側が、配る差分を `git diff <前のタグ>..<HEAD> -- server | grep -E 'os::unix|PermissionsExt|ExitStatusExt|symlink'` で見る。
