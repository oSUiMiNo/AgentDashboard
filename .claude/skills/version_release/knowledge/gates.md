# 門の一覧と状態ファイル

`version_release` は、次の門を全部緑で通したときだけ配り終えたとみなす。門1〜門3のどれかが赤なら配らない。門4・門5はタグを押した後の確かめなので、赤でも配布は取り消さない（止まって報告する）。手順は `mainflow.md`、呼び出しの約束は `SKILL.md`。

---
<br/>
<br/>

## 門の一覧
| 門 | 段 | 何を見るか | 道具 | 緑の条件 |
|---|---|---|---|---|
| 門0：汚れ | 段2 | 4ファイル（`server/Cargo.toml`・`server/Cargo.lock`・`docker/compose.yml`・`CHANGELOG.md`）に他のセッションの書きかけが無いか | `git status --porcelain` | 出力が空 |
| 門1：テスト | 段1 | 配るコミットを、共有の測る用ツリー（`~/.claude/coord/*/measure`）で `make ci`（lint → test → build） | `bin/gate1`（measure-run） | 終了 0。流すのは合わせて最大3回（赤が全部既知の揺れのとき・測る用ツリーが動いたときだけ流し直す） |
| 門2：版の整合 | 段2 | bump と changelog-set の後、4ファイルの版がそろい、CHANGELOG の節に仮置きの文が無いか | `bin/check-version` | 全部 OK |
| 門3：サニタイズ | 段3 | 配るコミットの `fixtures/` を一時の場所へ取り出し、`scripts/sanitize-fixtures.py` が0で終わり、何も書き換えないか | `bin/gate3` | 「緑：」 |
| 門4：実機ビルド | 段4 | 実機ツリーで pull → `make build` → 建った実行ファイルの `--version` | `bin/build-live` | 終了 0（版が一致） |
| 門5：配布物 | 段5 | GitHub の Release が組み上がり、配布物が前の版と同じ数以上、目録が載り、latest の目録が新しい版を返すか | `bin/release-check` | `status: ok` |

**門1に E2E（`make e2e`）は入っていない。** 配る差分が `web/` を触っているなら、E2E を流したかを呼び出し側が報告に書く（`SKILL.md` §2-4）。E2E を「版上げの門が回す」と先送りすると、一度も流れないまま配られる（2026-11-23 に実際に起きた）。

**門1（`make ci`）は、落ちた試験だけをその場で2回まで流し直す（2026-12-25 から。`server/.config/nextest.toml` の `ci`・web は `--retry=2`）。** 3回とも落ちたら赤になり、いつも落ちる退行はこれまでどおり止まる。流し直して通った試験は、記録の末尾に `FLAKY`（web は `retry x1`）と出る。きっかけは、0.1.207 の門1が、混んだ PC（負荷 1.5〜2／コア）で、毎回ちがう試験の1本だけの時間切れで4回続けて止まったこと。

**門1は共有ツリーではなく測る用ツリーで測る。** 共有ツリーで `make ci` を流すと、他のセッションの書きかけ（未コミットの変更）を含んだ結果になり、配る物の根拠にならない。measure-run は渡したコミットを取り出して測り、測っている最中にツリーが動いたら無効（終了4）を返す。

**門3は共有ツリーの `fixtures/` を書き換えない。** `sanitize-fixtures.py` は見つけた物を書き換える道具なので、共有ツリーで流すと他のセッションの足元が変わり、しかも書き換えた分は版のコミットに入らない（配る物には機微情報が残ったまま）。

---
<br/>
<br/>

## 状態ファイル
置き場所：`.claude/skills/_shared/state/version_release.json`（git の外）。手で書かず `bin/record-red` で書く。

例（架空の値。実際の記録ではない）：
```json
{
  "phase": "1",
  "version": "0.1.999",
  "head": "0123456789abcdef0123456789abcdef01234567",
  "red": "門1：未知：agentdashboard-core::example 架空のテスト",
  "at": "2099-01-01T00:00:00+09:00"
}
```

- `phase`：止まった段の番号（0〜6）。ship まで済んだら `"shipped"`（`--shipped`）、配り終えたら `"done"`（`--done`）
- `red`：どの門・どのコマンドがどう赤だったかを、次に読む人が原因を辿れる粒度で1行（テストなら落ちた名前、版の整合ならずれていたファイルと値、サニタイズなら書き換えが起きたファイル）
- **途中で終わっていたときは、git のほうが状態ファイルより正。** `phase` を鵜呑みにせず、リモートのタグ・手元のタグの親・版のコミットで見分ける（`mainflow.md` 0-3）。状態ファイルで見るのは `"done"`（配り終えた）かどうかだけ。`shipped` は、ship の後（段4・段5 の30〜90分）に切れたことを人が読むための印

長い命令の記録は `.claude/skills/_shared/state/version_release/runs/<名前>/`（`bin/bg` が置く。git の外）。門1の生の記録は measure-run も `~/.claude/coord/*/logs/` に残す。

---
<br/>
<br/>

## この PC（osuim-pc、素の Ubuntu）での実測（2026-11-29）
- 門1：`d789db1`（0.1.167 の直後）を measure-run で測って緑。テスト用バイナリの事前ビルド約1分＋`make ci` 約6分（Rust 2434本・web 3817本・release ビルド）。負荷の低いときの値
- 新しい PC へ移った直後は、Rust の道具の Docker イメージ（`agentdashboard-rust:<版>`）と開発ツリーの `web/node_modules` が無かった。どちらも `bin/preflight --fix` が作る（`make setup-rust`・`npm ci`）
- 測る用ツリーの `web/node_modules` は、開発ツリーの `web/node_modules` へのリンク。開発ツリーでは通る web の試験が、測る用ツリーでだけ読み込みで落ちることがある。例：2026-12-03、`?inline` で読む BlockNote の CSS を Vite が「Denied ID」で断り（実体が作業場所の外にあるため）、試験ファイル11本が「未知の失敗」になった。`web/vite.config.ts` の `server.fs.allow` に、`node_modules` の実体の場所を足して直した（fc287a7a）。同じ形の赤が出たら、`node_modules` をリンクにした使い捨ての作業場所で再現できるかを先に見る
- 実機のダッシュボードは systemd の user unit `agentdashboard-local` で動き、`~/AgentDashboard/server/target/release/agentdashboard` を走らせている。`make build` はこのファイルを建て直すだけで、走っているプロセスは入れ替わらない（入れ替えは `version restart`。同じ PID のまま新しい版へ移る）
- `~/.local/bin/agentdashboard`（PATH にある方）は 2026-08 の古い実行ファイル。入れ替えのコマンドは実機ツリーの実行ファイルで流す
- GitHub の Release は 0.1.167 で約31分。配布物は16個（目録 `dist-manifest.json` を含む）
- Claude Code の Bash は、`timeout` を 600000 にしても、3分を超えた命令を勝手に裏へ回す（「moved to the background」）。作業役が待ちを見失わないよう、`bg wait` と `release-check` は既定で150秒で一旦戻る
