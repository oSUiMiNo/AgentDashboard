---
name: version_release
description: このPJT（AgentDashboard）の新版を配る（版を上げてタグを押し、実機ツリーで新しい実行ファイルを建てる）ときに使う。「版を上げて」「リリースして」「配って」「新版配布」のような依頼、または periodic の6時間毎の巡回（`--tick`）から使う。呼び出し側（メイン）が入力を用意してローワーカ（Haiku 5.5 xhigh）を1体起こし、作業役は mainflow.md を上から順に実行する。門（テスト・版の整合・サニタイズ・実機ビルド・配布物）のどれかが赤なら配らずに理由を残して止まる。走っているダッシュボードの入れ替えは `--restart` のときだけ。
argument-hint: "[--now | --tick | --stop | --restart]"
---

# version_release

このPJT専用の・新版配布 スキル。PJT の CLAUDE.md の段1（版を上げてタグを押す。GitHub がリリースを作る）と段3（実機ツリー `~/AgentDashboard` で pull → `make build`）までを行う。段4（走っているダッシュボードを入れ替える＝抱えている claude が道連れになる）は、人に頼まれて `--restart` で呼ばれたときだけ行う。

**このファイルは呼び出し側（メイン）が読む。** 作業役（ローワーカ）が実行する手順は `mainflow.md` にある。

---
<br/>
<br/>

## 誰が何をするか
判断（何を配るか・版の番号・CHANGELOG の文・止まった後の扱い・手順書の直し）は呼び出し側が持ち、作業役には判断の要らない手順だけを渡す。作業役はローワーカなので、判断を任せると誤る。

| 誰が | 何を |
|---|---|
| **呼び出し側（メイン）** | 入口の判定（§1）・入力の用意（§2）・作業役を起こす（§3）・報告の検分と後始末（§4）・進化（§5） |
| **作業役（ローワーカ）** | `mainflow.md` を上から順に実行する（段0〜段6。§R は `--restart` のときだけ） |

**ワーカをローにする方法は、Agent ツールで起こすこと（§3）。** フロントマターに `model:` は書かない。`context: fork` なしの `model:` は、呼び出し側自身のモデルをそのターンの残りだけ差し替える（作業役が別に立たない）。`context: fork` にすると、エフォートを呼び出し側から渡せず、裏で走り、`CronCreate` を持たない作業役になる。

---
<br/>
<br/>

## 1. 入口
| 入口 | 呼び出し側がすること |
|---|---|
| **`--now`**（人が頼んだ） | §2 → §3。終わったら §4（後始末に「`periodic tick` を1回」を含む） |
| **`--tick`**（periodic の cron から） | `/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/periodic tick version_release` を流す。出力が `run` のときだけ §2 → §3 → §4。それ以外は何もしない。**`run` でも、`since-tag` が `コード: 0件` なら配らない**（§2-1）——そのときは §4-2 の arm だけして終わる |
| **引数なし** | `/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/periodic status version_release` を流す。`run-now` なら `--now` と同じ。`wait <時刻>` ならその時刻を言って終わる。`unarmed` なら §4 の arm だけ行う |
| **`--stop`** | `/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/periodic stop version_release` を流すだけ。人が止めるよう頼んだときだけ使う |
| **`--restart`**（人が「入れ替えて」と頼んだ） | 作業役を入口 `--restart` で起こす（`mainflow.md` §R）。入力は入口と `<版>`（実機ツリーに建ててある版）だけでよい。作業役は実機の実行ファイルの版を確かめてから入れ替える |

---
<br/>
<br/>

## 2. 起こす前に用意するもの（呼び出し側の判断）
### 2-1. 配ってよい HEAD
```
git -C /home/osuim/Dev/AgentDashboard rev-parse HEAD
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/since-tag
git -C /home/osuim/Dev/AgentDashboard status --short -- server/ web/
```
- `unpushed:` に並ぶコミットは、版と一緒に配られる。他のセッションの作りかけが混ざっていないかを見て、区切りと判断した HEAD を渡す。混ざっていたら、相手のセッションに区切りを聞いてから起こす
- `server/`・`web/` の書きかけは門1に混ざらない（門1は測る用ツリーで `<HEAD>` を測る）。ただし相手が門1の途中でコミットすると HEAD が動き、作業役は段3の ship で止まる（終了6）。そのときは HEAD を決め直して起こし直す
- `コード: 0件` なら配るものが無い。起こさない
- **起こす前に、数秒で終わる門を先に流す**：`bin/gate3 <HEAD>`（公開に載せてよい中身か）と `scripts/cargo fmt --all -- --check`。作業役の手順では門3が門1（15〜40分）の後に来るので、ここで赤なら門1を丸ごと捨てることになる（2026-12-25、0.1.207 の3回目の配布で、門1が緑になった後に、画面の見本に残っていた手元のソケットの置き場所の綴りで門3が止まった）
- **他のセッションが版上げの途中でないかを見る**（札の台帳 `/home/osuim/.claude/coord/*/台帳.md` の末尾と、`claim status`、測る用ツリーの `gate1` の有無）。**同じ版の番号を2つのセッションが同時に選ぶと、先に着いた側だけが配れ、後から来た側は門1（7〜15分）を丸ごと捨てて ship のタグ衝突で止まる。** 途中のセッションがあれば、そのセッションの HEAD と版を見て、**こちらは待つ**（相手が `<HEAD>` を配り終えてから、こちらの HEAD で次の版を起こす）

### 2-2. 版の番号
既定は今の版のパッチを +1。`/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bump --dry-run` の `[server/Cargo.toml]` の下の `+ version = "…"` の行が、その値。リモートにもう同じ版のタグがあれば（`git ls-remote --tags origin v<版>`）、作業役は段0で止まる

### 2-3. CHANGELOG の節
`bump` が入れるのはコミットの件名の一覧と仮置きの文だけで、そのままだと利用者向けの本文（dist がリリースの本文に載せる）に実装の言葉が出る。**呼び出し側が利用者向けの文を書き、ファイルにして渡す。** 作業役は書き起こさない（`changelog-set` で差し替えるだけ）。

- 置き場所：スクラッチパッドなどの一時の場所（例：`<スクラッチパッド>/changelog-<版>.md`）
- 1行目は `## <版>`。2行目に、その版で何が変わったかの太字の1文。続けて箇条書き。見本は `CHANGELOG.md` の直前の版の節
- 決まり（`CHANGELOG.md` の冒頭）：実装の言葉ではなく「触って何が変わるか」を書く。**前の版へ戻せるか**（記録の形＝DB の表を変えたか）を必ず書く。文書・テスト・改善案だけのコミットは書かない
- `（触って何が変わるかを1文で）`・`<!-- 実装語 -->` を残さない（`changelog-set` が断る）

### 2-4. 署名行と E2E、Mac と Windows の組み立て
- **Mac と Windows の組み立ては、門1では試されない**（門1は Linux だけ。落ちるのはタグを押した後の GitHub の Release で、リリースが作られない）。作業役を起こす前に、`git -C /home/osuim/Dev/AgentDashboard diff v<前の版>..<HEAD> -- server | grep -E '^\+' | grep -E 'os::unix|PermissionsExt|ExitStatusExt|symlink'` を流し、出た行が `#[cfg(unix)]` の中にあるかを見る。大文字と小文字だけが違うファイル名は、`web/src/fileNames.test.ts` が門1で止める
- 署名行：作業役が作るコミットの末尾に付ける。作業役はローワーカなので `Claude Haiku 5.5 <noreply@anthropic.com>`
- E2E：門1（`make ci`）は E2E を流さない。配る差分が `web/` を触っているなら、呼び出し側がイシューの作業の中で E2E を流したか（流した spec と結果）を書く。流していなければ「流していない」と書く。作業役は報告に写すだけ

---
<br/>
<br/>

## 3. 作業役を起こす
Agent ツールで、次の形で1体起こす（メインの Agent ツールにだけ `effort` 欄がある。サブエージェントから起こすとエフォートを渡せない）。

```
subagent_type: "general-purpose"
model: "haiku"
effort: "xhigh"
```

プロンプトは次をそのまま使い、`<…>` を埋める。**手順の要約や補足を足さない**（手順書と食い違う指示を渡すと、ローワーカはどちらに従うか迷う）。

```
あなたは AgentDashboard の新版配布の作業役です。次の手順書を最初から最後まで読み、上から順にそのまま実行してください。
手順書：/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/mainflow.md
手順書に書いていない判断はしないでください。書いていないことが起きたら、手順書の【止まる】のやり方で止まって報告してください。
作業役（サブエージェント）は起こさないでください。全部を自分で、手順書のコマンドで行ってください。

入力：
- 入口：<--now／--tick／--restart>
- 版：<0.1.xxx>
- HEAD：<40桁のハッシュ>
- CHANGELOG：<CHANGELOG の節を書いたファイルの絶対パス>
- 署名：Claude Haiku 5.5 <noreply@anthropic.com>
- E2E：<流した spec と結果／流していない>

最後の返答は、手順書の「7. 報告の型」で書いてください。
```

入口が `--restart` のときは、入力の「HEAD」「CHANGELOG」「署名」「E2E」の行を消して渡す。

作業役は、門1（この PC で 7〜15 分）・実機ビルド・GitHub の Release（10〜30 分）を待つので、合わせて30分〜1時間半かかる。待っている間に、同じツリーで版を動かす作業（コミット・push）をしない。

**門1が走っている間は、呼び出し側も重い作業（cargo の組み立て・全体の試験・画面の試験）を流さない。** 門1の試験は時間切れで落ちやすく、流すと毎回違う1〜2件が赤になる（2026-12-23、次の直しの組み立てを同時に流していて、門1が3回とも赤になり、配布を止めて起こし直した）。次の直しは、門1が終わってから確かめる。

---
<br/>
<br/>

## 4. 報告を受けたら（呼び出し側）
### 4-1. 検分
- 報告の「結果」と、各門の行を読む。**作業役の「配った」を鵜呑みにしない**：`git -C /home/osuim/Dev/AgentDashboard log -1 --format=%s origin/main`（`chore(release): <版>` か、その後の文書のコミット）と `/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/release-check --version <版> --max 5` の1行目（`status: ok`）を自分で見る
- 「止まった」なら、red と出力の要点から、止まった理由を判断する。直せるもの（CHANGELOG のファイルの誤り・HEAD が動いた）は直して起こし直す。テストの赤が本物なら、配らずに利用者へ伝える
- 段2の門0（4ファイルの書きかけ）で止まったら、`git -C /home/osuim/Dev/AgentDashboard diff -- server/Cargo.toml server/Cargo.lock docker/compose.yml CHANGELOG.md` を見る。前の回の作業役が bump の後に切れた残り（版の番号と CHANGELOG の仮の節だけの差分）なら、呼び出し側が `git restore` で戻してから起こし直す。他のセッションの書きかけなら、相手の作業が終わるのを待つ
- 門1が「落ちたテストは無い。Vitest がテストの外のエラー（Unhandled Errors）…」で止まったら、テストは全部通っていて、テストの後片付けの後に走った遅い呼び出しなどが拾われている。出力の「This error originated in」のファイルを単独で数回、web の試験の全体を1回流し、出なければ負荷による揺れとして起こし直す（2026-12-17、`TranscriptTree.scroll.test.tsx` で、表示の仮想化の部品の遅らせた呼び出しが試験の環境の片付けの後に走り `window is not defined`。門1の間は負荷の平均が約19。単独で5回・全体で1回流して出なかった）。何度も出るなら、試験の後片付けを直す
- 門1が「未知：」で止まったら、落ちたテストの crate を、配る差分が触っているかを先に見る（`git -C /home/osuim/Dev/AgentDashboard diff --stat v<前の版>..<HEAD> -- server/crates/<crate>/`）。触っていなければ、前の版と同じコードの揺れの見込み。そのテストを単独で数回流して通り、門1の記録（`/home/osuim/.claude/coord/*/logs/`）で同じ名前の失敗が初めてなら、一覧には足さず、同じ HEAD で1回だけ起こし直す（2026-12-17、`server-core::gateway` の「指示が詰まっても_ack_は捨てられず先に出て線も切れない」。記録194本で初めて、単独で10回とも緑、負荷の平均は約17。起こし直した回は1回目で緑）
- 配れたら、門1の記録の `FLAKY` の行（その場の流し直しで通った試験）を読む：`grep -h FLAKY ~/.claude/coord/*/logs/<その回の記録>`。今回の差分が触った所の試験や、前の回にも出た名前なら、混雑のせいと決めつけずに原因を調べるか、イシューに残す
- 門1の赤で止まった作業役を、同じ HEAD のまま何度も起こし直さない。起こし直すと流した回数が0に戻り、既知の揺れの上限（3回）が効かなくなる。赤の中身を読んで、本物の退行か揺れかを呼び出し側が判断してから起こす
- 「手順と現実が食い違った所：あり」なら §5 を回す
- 「握ったままの札」に `__版上げ__` があれば、押していない版のコミットが手元にある（push の失敗で止まった）。通信が戻ったら、同じ `<HEAD>`・同じ `<版>` で作業役を起こし直す（段0の 0-3 が続きから配る）。配るのをやめるなら、札を離し（`claim <名乗り> free __版上げ__`）、版のコミットの扱いを利用者と決める

### 4-2. 後始末
- `--now` で入ったときは、先に `/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/periodic tick version_release` を1回流す（`--now` は tick を通らないので、流さないと次の arm が「いま＋1分」になり、配った直後にまた定期実行が起きる。2026-09-28 に実測）
- 通しの実行（引数なし／`--now`／`--tick`）が終わったら、`/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/periodic arm version_release` を流し、出た cron 式で `CronCreate`（`recurring: false`、プロンプト `/version_release --tick`）を1本作る
- 利用者への報告には、入れ替えのコマンド（`cd ~/AgentDashboard && ./server/target/release/agentdashboard version restart`）と生きたカードの数を、そのまま貼れる形で添える。入れ替えは人が決める（PJT の CLAUDE.md の段4）

---
<br/>
<br/>

## 5. 進化（手順書を現実に合わせ続ける）
作業役はローワーカなので、手順書と現実が食い違うと、判断できずに止まる（止まるのが正しい）。食い違いを次の回へ持ち越さないために、次の順で回す。

| いつ | 誰が | 何を |
|---|---|---|
| 食い違いに当たって止まるとき | 作業役 | `memory_improvement/inbox/` に事実だけのメモを1つ書く（型は `memory_improvement/README.md`） |
| 報告を受けたとき | 呼び出し側 | inbox のメモを読み、`mainflow.md`・`bin/`・`knowledge/` を直す。直したら、メモを `memory_improvement/` 直下へ移して「なぜ起きたか」「直した内容」を書き足す（判断は呼び出し側がする） |
| 門1が新しい揺れで赤になったとき | 呼び出し側 | 単独で流して緑か・同じ名前で何度落ちたかを記録で確かめてから、`knowledge/known-flaky.txt` に1行足す（作業役は足さない。足しすぎると本物の退行を揺れとして通す） |
| 改善の種があるが今は直さないとき | 呼び出し側 | `PROPOSAL.md` へ（スキル `proposal_submit`） |

スキル自身の動作の問題か、PJT 固有のワークフローの問題かで書き先を分ける。判断の問いは「この改善は、このスキルが全く別のプロジェクトで使われても同様に必要か」——YES なら `memory_improvement/`、NO なら PJT ガイドライン（`.claude/docs/guideline.md`）。

---
<br/>
<br/>

## ディレクトリ構成
```
version_release/
├── SKILL.md                 呼び出し側（メイン）が読む：入口・入力・起こし方・後始末・進化
├── mainflow.md              作業役（ローワーカ）が上から順に実行する手順書
├── PROPOSAL.md              改善案の台帳（proposal_submit が書き、proposal_maintain が片付ける）
├── knowledge/
│   ├── gates.md             門の一覧・状態ファイルの形・この PC での実測
│   └── known-flaky.txt      門1の既知の揺れ（gate1-failures が読む。呼び出し側だけが足す）
├── memory_improvement/
│   ├── README.md            進化の記録の書き方（作業役のメモの型と、呼び出し側の反映）
│   └── inbox/               作業役が書く、まだ反映していないメモ
└── bin/
    ├── preflight            段0：道具と場所がそろっているか（--fix で2つだけ直す）
    ├── since-tag            前のタグからの差分（読むだけ）
    ├── bg                   長い命令を切り離して走らせ、待つ
    ├── gate1                門1：配るコミットを測る用ツリーで make ci（measure-run）
    ├── gate1-failures       門1の赤が既知の揺れかを見る
    ├── bump                 4ファイルの版を書き換え、CHANGELOG に仮の節を入れる
    ├── changelog-set        CHANGELOG の節を、呼び出し側が書いた文に差し替える
    ├── check-version        門2：4ファイルの版の整合と、仮置きの文の残り
    ├── gate3                門3：配るコミットの fixtures のサニタイズ（共有ツリーは書き換えない）
    ├── ship                 版のコミット → main の push → タグ → タグの push（HEAD の照合つき）
    ├── build-live           門4：実機ツリーで pull → make build → 版の照合
    ├── release-check        門5：GitHub の Release・配布物の数・目録
    ├── state-doc-update     いま動いているもの.html の現況の欄を実測値に直す
    └── record-red           状態ファイルへ結末（赤／配り終え）を書く
```
