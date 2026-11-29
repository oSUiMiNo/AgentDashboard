# release-check の途中の表示が構文エラー
日時：2026-11-30 01:23
段：5（mainflow.md の「5. GitHub のリリースを確かめる（門5）」）
流したコマンド：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/release-check --version 0.1.168 --rerun-transient
```
（同じコマンドを5回流した。5回とも、1行目は `status: running` で、出力の後ろに次の構文エラーが出た。6回目は `status: ok` で、構文エラーは出なかった）
出力の要点：
```
status: running
  File "<string>", line 1
    import sys,json; r=json.load(sys.stdin)[0]; print(f"Release の作業 {r[\"databaseId\"]}（試み {r[\"attempt\"]}）：{r[\"status\"]}  {r[\"url\"]}")
                                                                        ^
SyntaxError: unexpected character after line continuation character
```
（exit は 75。6回目の出力は次のとおり）
```
status: ok
Release 46282312453（試み 1）：success  https://github.com/oSUiMiNo/AgentDashboard/actions/runs/46282312453
配布物：16 個（前の版 v0.1.167：16 個）
目録 dist-manifest.json：載っている
latest の目録が返す版：v0.1.168（期待 v0.1.168）
```
手順書に書いてあったこと：
「`status: running`・`status: rerun-requested` | 同じコマンドをもう一度流す」
どうしたか：止まらず続けた。1行目が `status: running` だったので、手順どおり同じコマンドを流し直し、6回目で `status: ok` になった（release-check は合計6回流した。上限は36回）

---
<br/>
<br/>

## 呼び出し側の反映（2026-11-30）
なぜ起きたか：`bin/release-check` の85行目（Release の作業が走っている間だけ通る、途中の表示）で、bash の単引用符の中の `python3 -c` に `r[\"databaseId\"]` と書いていた。単引用符の中では `\"` がそのまま Python へ渡り、Python は `\` を行の続きの印と読んで構文エラーになる。終わった後の表示（`status: ok`）は別の行を通るので、6回目は出なかった。止まる判定（1行目の `status:`）には影響しない。
直した内容：その1行を、先に変数へ取り出してから f 文字列に入れる形（`i,a,s,u=r["databaseId"],…`）に直した。`bash -n` と、走っている最中を模した JSON を流して表示が出ること、直す前の形が同じ構文エラーを出すことを確かめた。
