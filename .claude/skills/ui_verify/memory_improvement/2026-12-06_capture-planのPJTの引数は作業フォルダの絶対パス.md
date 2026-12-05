# capture-plan の3つ目の引数は、PJT の ID ではなく作業フォルダの絶対パス

## 何が起きたか
2026-12-06、修正ラッシュ_2026-1206-0342 を配る前の検収で、`bin/capture-plan` の3つ目の引数（使い方の表示では `<プロジェクト名>`）に、`agentdashboard project add` が返した PJT の ID を渡した。できた URL（`/p/local/<ID>`）で PJT 専用画面を開くと、セッションの区画が1つも出ず、撮影の台本が `[data-testid=session-view]` の待ちで 30 秒の時間切れになった。撮影を1回やり直した。

## なぜ
PJT 専用画面の道（`web/src/App.tsx` の `GroupPage`）は、URL の `:projectId` を**作業フォルダの絶対パス**として読む（react-router が符号を戻すので、`encodeURIComponent` した絶対パスを渡す）。`capture-plan` の使い方の表示は「プロジェクト名」としか書いておらず、ID・名前・パスのどれを渡すのかが分からない。

## どこを直したか
直していない（この回の検収役は、コード・文書を書き換えない約束で動いていた）。次に `capture-plan` を直すときは、使い方の表示を `<作業フォルダの絶対パス（符号化したもの）>` にするか、絶対パスを受け取って中で `encodeURIComponent` 相当の符号化をするとよい。それまでは、3つ目の引数に `python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1], safe=''))" <絶対パス>` の結果を渡す。
