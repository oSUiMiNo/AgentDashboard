# version_release の手順書（作業役が上から順に実行する）

この手順書は、版上げを任された**作業役**（ローワーカ）が、上から順にそのまま実行するためのものである。
呼び出し側（メイン）の仕事（入口の判定・入力の用意・作業役の起こし方・後始末）は `SKILL.md` に書いてある。

やることは、版を上げてタグを押す（GitHub がリリースを作る）ことと、実機ツリーで新しい実行ファイルを建てることまで。
**走っているダッシュボードを入れ替える（`version restart`）のは、呼び出し側が入口に `--restart` と書いたときだけ**（§R）。

---
<br/>
<br/>

## 決まり（最初に読む）
- **判断しない。** この手順書に書いてある分岐だけを選ぶ。書いていないことが起きたら、推測で続けずに【止まる】
- **コマンドは、書いてある形のまま流す。** パスは全部絶対パスで書いてある。`cd` しない（§R だけ例外）。変数（`$B` など）に入れて使い回さない（Bash の1回ごとに消える）
- `<版>`・`<HEAD>`・`<CHANGELOG>`・`<署名>`・`<名乗り>` は、呼び出し側から渡された値（`<名乗り>` は 0-1 で決める）に置き換える
- **長いもの（道具の準備・門1・門4）は `bg` で切り離して走らせ、`bg wait` を「status: running」が出なくなるまで繰り返して待つ。** `sleep` を単独で流さない。`bg start` が終了 3（「まだ走っている」）を返したら、出力の「走っている命令」を見る。今回流そうとした命令と同じ（同じ `<HEAD>`・同じ `<版>`）なら、前の回の同じ作業がまだ走っている。start をやめて `bg wait` へ進む。違えば【止まる】（別の版上げが走っている）
- **`bg wait` の結果は、終了コードではなく1行目の `status:` で分ける。** 走っている間は `status: running` とともに終了コード 75 が返る。これは「もう一度流す」の合図で、表に出てくる `status: done rc=75`（命令そのものが 75 で終わった。【止まる】）とは別物である
- **`bg wait` の結果を使う前に、2行目の `cmd:` が今回の命令（同じ `<HEAD>`・同じ `<版>`）であることを見る。** 違えば【止まる】（前の回の結果を今回の結果と取り違えないため）
- **`bg wait` と `release-check` は1回で最大2分半待って戻るので、Bash ツールの `timeout` を `300000` にして流す。** 付け忘れて途中で切られても、「裏へ回した」と言われても害は無い（裏の作業は走り続ける）。同じコマンドをもう一度流せばよい
- **札 `__版上げ__` は、2-1 まで取らない。** 門1が赤なら版の番号を選び直すので、先に握ると他のセッションを止める（2026-12-11、作業役が門1の前に取り、すぐ離して取り直した）
- **してはいけないこと**：`version restart`（§R の時だけ）／手で `git commit`・`git push`・`git tag`（例外は3つだけ：0-3 と 3-4 の「タグの push だけを流し直す」と、6-1 の文書のコミットと push）／`gh release create`／`--force` を付ける／テストやコードを直す／`knowledge/known-flaky.txt` に足す／測る用ツリー（`~/.claude/coord/*/measure`）で `git checkout` する／プロセスを止める／実機ツリー（`~/AgentDashboard`）を手で触る

### 【止まる】のやり方（どこで止まっても同じ）
上から順に全部やる。

1. **状態ファイルに書く**（`<段>` は、止まった節の大きい番号。0〜6。§R では書かない）：
   ```
   /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/record-red --phase <段> --version <版> --head <HEAD> --red "<どの門・どのコマンドがどう赤だったかを1行>"
   ```
2. **4ファイルを元へ戻すか**を、次の2つが**両方とも**当てはまるかで決める。両方なら戻す。どちらか1つでも外れたら戻さない（戻すと、他のセッションの書きかけや、配った版のコミットを壊す）：
   - 今回、2-2 の門0の出力が空で、そのあと 2-3 の bump を流し、bump の終了が **0 か 1** だった（0 と 1 は自分が書き換えた印。3・4・64 は何も書かずに止まった印なので、戻すと他人の書きかけを消しうる）
   - `git -C /home/osuim/Dev/AgentDashboard log -1 --format=%s` が `chore(release): <版>` ではない（版のコミットはまだ無い）

   戻すコマンド：
   ```
   git -C /home/osuim/Dev/AgentDashboard restore -- server/Cargo.toml server/Cargo.lock docker/compose.yml CHANGELOG.md
   ```
3. **札 `__版上げ__` を離すか**を決める。2-1 で取れていなければ何もしない。取れていたら、次で分ける：
   - 3-4 の「配った後の3つ」を済ませた後なら、もう離してある。何もしない
   - `git -C /home/osuim/Dev/AgentDashboard log -1 --format=%s` が `chore(release): <版>` で、`git -C /home/osuim/Dev/AgentDashboard ls-remote --exit-code --tags origin v<版>` の終了が **0 以外**（2＝リモートにタグが無い、それ以外＝通信できず分からない）→ **離さない。** 押していない版のコミットが手元にあるかもしれないので、他のセッションが上に次の版を積まないよう握ったままにする。報告の「握ったままの札」に `__版上げ__（名乗り <名乗り>）` と書く（同じ `<HEAD>` で起こし直せば、同じ名乗りなので続きから取れる）
   - それ以外 → 離す（出力が何であっても流し直さない。出力は報告に写す）：
     ```
     /home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/claim <名乗り> free __版上げ__
     ```
     （持ち主が違えば「自分のものではない」と断られるだけで、他人の札は外れない）
4. **手順書と現実が食い違ったなら（書いてある出力と違った・書いていないことが起きた・手順のとおりにできなかった）、メモを1つ書く。** 置き場所と型は `memory_improvement/README.md` の「作業役が書くメモ」。門の赤（テストが落ちた等、手順どおりに止まっただけ）は書かなくてよい
5. **報告の型（§7）で返して終わる。** 出力の要点は言い換えずにそのまま貼る

---
<br/>
<br/>

## 0. 準備
### 0-1. 入力がそろっているか
呼び出し側のプロンプトに、次の6つが書いてあるかを見る。1つでも無ければ【止まる】（段0。red は「入力が足りない：<無い物>」）。

| 入力 | 例 |
|---|---|
| 入口 | `--now`／`--tick`／`--restart` |
| `<版>` | `0.1.168` |
| `<HEAD>`（配ってよいコミット。40桁） | `d789db1bf1cd4c186f05700a2f2ca7fa32a3b82c` |
| `<CHANGELOG>`（CHANGELOG の節を書いたファイルの絶対パス） | `/tmp/claude-1000/…/scratchpad/changelog-0.1.168.md` |
| `<署名>`（版のコミットの署名行） | `Claude Haiku 5.5 <noreply@anthropic.com>` |
| E2E を流したか（報告に写すだけ） | 「web/ の差分の E2E を流して緑」／「流していない」 |

入口が `--restart` なら、要る入力は「入口」と `<版>` の2つだけ（ほかは無くてよい）。ここから §R へ飛ぶ。

**`<名乗り>`**（札で使う自分の名前）は `<HEAD の先頭8文字>-vr` とする（例：`d789db1b-vr`）。

### 0-2. 道具がそろっているか
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/preflight
```
- 終了 0 → 0-3 へ
- 終了 1 で、NG の行の下の「どうする：」が**全部**「preflight --fix を流す」で始まっているなら、直す（数分かかるので切り離す）：
  ```
  /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg start preflight-fix -- /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/preflight --fix
  /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg wait preflight-fix
  ```
  `bg wait` を「status: running」が出なくなるまで繰り返す（12回まで。12回目も running なら【止まる】（段0））。`status: done rc=0` なら 0-3 へ。それ以外なら【止まる】（段0。red に NG の行を写す）
- 終了 1 で、「どうする：」が「止まる」で始まる NG が1つでもあれば【止まる】（段0。red に NG の行を写す）

### 0-3. 同じ版がもう配られていないか・前の回が途中で切れていないか
上から順に4つ流す：
```
git -C /home/osuim/Dev/AgentDashboard ls-remote --exit-code --tags origin v<版>
cat /home/osuim/Dev/AgentDashboard/.claude/skills/_shared/state/version_release.json
git -C /home/osuim/Dev/AgentDashboard log -1 --format=%s
git -C /home/osuim/Dev/AgentDashboard tag -l v<版>
```
- 1つ目：終了 0 なら「リモートのタグ：ある」、終了 2 なら「ない」。それ以外（通信の失敗など）なら【止まる】（段0。red は「リモートを読めない」と出力）
- 2つ目で `No such file or directory` と出たら、状態ファイルは「無い」
- 4つ目：行が出たら「手元のタグ：ある」

次の表を上の行から見て、最初に当てはまった行に従う。

| リモートのタグ | 手元のタグ・状態ファイル・HEAD の件名 | どうする |
|---|---|---|
| ある | 手元のタグがあり、`git -C /home/osuim/Dev/AgentDashboard rev-parse v<版>^` が `<HEAD>` と同じ（今回の `<HEAD>` の上に打った版のタグ）で、状態ファイルの `"phase"` が `"done"` | もう配り終えている。何もせず、報告の結果を「配り終えている（前の回）」として返す |
| ある | 手元のタグがあり、`git -C /home/osuim/Dev/AgentDashboard rev-parse v<版>^` が `<HEAD>` と同じで、`"phase"` が `"done"` 以外か状態ファイルが無い | 配った後で切れている（git が正。状態ファイルが途中を書き損ねていても同じ）。`/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/claim <名乗り> free __版上げ__` を流してから（握ったまま切れていたときのため。出力は問わない）、**段4へ飛ぶ** |
| ある | それ以外（手元のタグが無い・親が `<HEAD>` と違う） | その版の番号はもう別のコミットで使われている。【止まる】（段0。red は「タグ v<版> はもうある。版の番号を決め直す」） |
| ない | HEAD の件名が `chore(release): <版>` | 版のコミットまで済んで、push の前後で切れている。下の「版のコミットの確かめ」へ |
| ない | それ以外 | 段1へ |

**版のコミットの確かめ**（上の表の4行目のときだけ）。上から順に2つ流す：
```
git -C /home/osuim/Dev/AgentDashboard rev-parse HEAD^
git -C /home/osuim/Dev/AgentDashboard show --name-only --format= HEAD
```
1つ目が `<HEAD>` と同じで、2つ目に出るファイルがちょうど `server/Cargo.toml`・`server/Cargo.lock`・`docker/compose.yml`・`CHANGELOG.md` の4つ（順は問わない。ほかのファイルが無い）なら、続きから配る。どちらかが違えば【止まる】（段0。red は「版のコミットが残っているが、中身か親が違う」）
- 手元のタグが「ない」→ 2-1（札を取る）をしてから 3-3（ship）へ飛ぶ（ship はコミットを飛ばして push から続ける）
- 手元のタグが「ある」→ main の push は済み、タグの push だけが残っている。`git -C /home/osuim/Dev/AgentDashboard rev-parse v<版>^{commit}` と `git -C /home/osuim/Dev/AgentDashboard rev-parse HEAD` が同じことを見る（違えば【止まる】（段0））。同じなら 2-1（札を取る）をしてから、`git -C /home/osuim/Dev/AgentDashboard push origin v<版>` を1回だけ流す（決まりの例外）。成功なら 3-4 の「配った後の3つ」をして段4へ。失敗なら【止まる】（段0）

0-3 から続きで入ったときは（上の表の2行目で段4へ飛んだとき・この確かめの道）、それより前の段を今回は流していない。報告の該当する行には「前の回で通った（今回は流していない）」と書く

---
<br/>
<br/>

## 1. 配るものの確かめと、門1（テスト）
### 1-1. HEAD が渡された値と同じか
40桁を目で見比べない（読み違えて先へ進んだことがある。2026-12-20）。次の1行が「同じ」か「違う」を言う。
```
h=$(git -C /home/osuim/Dev/AgentDashboard rev-parse HEAD); [ "$h" = "<HEAD>" ] && echo "HEAD：同じ" || echo "HEAD：違う 実際=$h"
```
- `HEAD：同じ` → 1-2 へ
- `HEAD：違う` → 【止まる】（段1。red は「HEAD が動いた：期待 <HEAD>／実際 <出力の実際=の後ろ>」）。呼び出し側が測る物を決め直す。1-2 以降（とくに 1-3 の門1）は流さない

### 1-2. 前のタグからの差分
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/since-tag
```
出力の2行目 `since_tag: N件（コード: M件）` の **M**（括弧の中の数）で分ける。
- 終了が 0 以外（「タグが見つかりません」など）→ 【止まる】（段1）
- `コード: 0件` → 配るものが無い。状態ファイルは書かずに、報告（§7）の結果を「配るものが無かった」として返す
- `コード: 1件以上` → 出力を報告用に控えて、1-3 へ（`unpushed:` に並ぶコミットも一緒に配られる。呼び出し側が承知で `<HEAD>` を決めているので止まらない）

### 1-3. 門1：配るコミットを make ci に通す
`<HEAD>` を、共有の測る用ツリーでそのまま `make ci`（lint → test → build）に通す。他のセッションの書きかけは混ざらない。
**E2E（`make e2e`）は門1に入っていない。**

門1は、始める前に次の3つをする。どれも正常なので、そのまま待つ：札 `__重いテスト__` を取る（終わると離す）・PC が混んでいれば静かになるまで最大20分待つ（待ち切れなければ混んだまま測る）・壊れた空のビルド成果物を消す。

```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg start gate1 -- /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/gate1 <HEAD>
```
続けて、次を「status: running」が出なくなるまで繰り返す（1回で最大2分半待って戻る。この PC で 7〜15 分、混んでいると1時間かかる。1回の門1につき `bg wait` は40回まで。40回目も running なら【止まる】（段1。red は「門1が1時間半で終わらない」））：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg wait gate1
```
1行目の `rc=` で分ける。**門1を流すのは合わせて最大3回**（`bg start gate1 …` を流した回数で数える。下の表の「やり直す」と 1-4 の「流し直す」は、どちらも1回に数える）。

| 1行目 | どうする |
|---|---|
| `status: done rc=0` | 緑。段2へ |
| `status: done rc=4` | 測っている最中に測る用ツリーが動いた。流した回数が3回未満なら、上の `bg start gate1 …` からやり直す。3回目なら【止まる】（段1） |
| `status: done rc=3`・`rc=8`・`rc=9`・`rc=75` | 【止まる】（段1。red に `bg wait` の末尾の行を写す） |
| `status: done rc=` それ以外（`rc=2` を含む。make は赤のとき 2 を返す） | テストか lint が赤。下の 1-4 へ |
| `status: died`・`status: none` | 【止まる】（段1。手順と現実の食い違いとしてメモも書く） |

### 1-4. 赤が既知の揺れかを見る
`bg wait` の出力の `log:` の行のパスを渡す：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/gate1-failures /home/osuim/Dev/AgentDashboard/.claude/skills/_shared/state/version_release/runs/gate1/log
```
| 終了 | どうする |
|---|---|
| 0（全部「既知：」） | 既知の揺れ（機械が混んだときだけ落ちるテスト）。門1を流した回数が3回未満なら、1-3 の `bg start gate1 …` から流し直す。3回目も赤なら【止まる】（段1） |
| 1（「未知：」がある） | 【止まる】（段1。red には「未知：」の行を全部、「／」でつないで1行にして写す） |
| 2（名前を読み取れない） | lint・型検査・ビルドの失敗か、テストの外のエラー（出力の1行目が「落ちたテストは無い。Vitest がテストの外のエラー…」）。どちらも【止まる】（段1。red に出力の1行目と末尾を写す）。流し直さない（揺れか本物かは呼び出し側が決める） |

既知の揺れの一覧は `knowledge/known-flaky.txt`。作業役は足さない。

---
<br/>
<br/>

## 2. 版を上げる（門0・門2）
### 2-1. 札 `__版上げ__` を取る
```
/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/claim <名乗り> take __版上げ__ "version_release <版>"
```
- 終了 0（「取れた」「既に自分が持っている」）→ 2-2 へ。**この札は段3の ship が終わるまで握ったまま**
  - **ただし、0-3 から「2-1（札を取る）をしてから〜へ飛ぶ」と言われて来たときは、2-2 へ進まず、0-3 で言われた所（3-3 の ship か、タグの push）へ飛ぶ。** 2-2・2-3・3-1・3-2 は流さない（版のコミットはもうあるので、bump を流すと同じ版を二重に書く）
- 終了 1（「取れない」）→ 他のセッションが版上げ中。【止まる】（段2。red に出力を写す）
- 終了 3 → 【止まる】（段2）

### 2-2. 門0：4ファイルに書きかけが無いか
```
git -C /home/osuim/Dev/AgentDashboard status --porcelain -- server/Cargo.toml server/Cargo.lock docker/compose.yml CHANGELOG.md
```
- 出力が空 → 2-3 へ
- 何か出る → 書きかけがある（他のセッションの物か、前の回が bump の後に切れた残り。作業役には見分けられない）。【止まる】（段2。red に出力を写す。bump をまだ流していないので、【止まる】の手順2では戻さない。札は離す）

### 2-3. bump → CHANGELOG の差し替え → 門2
上から順に流す。

```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bump --version <版>
```
- 終了 0 で、出力に `bump: <今の版> -> <版>` の行が出た → 次へ。それ以外 →【止まる】（段2）。どちらでも bump の終了コードを覚えておく（【止まる】の手順2で使う）

```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/changelog-set --version <版> --from <CHANGELOG>
```
- 終了 0 → 次へ。終了 5（ファイルが決まりに合わない）・1・64（ファイルが無い）→ 【止まる】（段2。呼び出し側が CHANGELOG のファイルを直す）

```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/check-version --version <版>
```
- 終了 0（全部 OK）→ 段3へ
- 終了 1 → 【止まる】（段2。red に NG の行を写す）

---
<br/>
<br/>

## 3. 配る（門3・ship）
### 3-1. 門3：サニタイズ
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/gate3 <HEAD>
```
- 終了 0（「緑：」）→ 3-2 へ
- それ以外 → 【止まる】（段3。red に「赤：」の行を写す）
- 出力に「環境情報を持つレコード（…）を N 件除去」「走査 N ファイル / 置換 0 ファイル」の行が出るのは、いつものこと（写しの上で数えた数。緑かどうかは、写しと元のファイルが同じかで決まり、「緑：」の行に出る）。メモは書かない

### 3-2. ship の下見
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/ship --version <版> --expect-head <HEAD> --co-author "<署名>" --dry-run
```
- 終了 0 で、4行（commit・push main・tag・push tag）が出る → 3-3 へ
- 終了 2（タグが既にある）→ 3-4 の表の「2」の行と同じ確かめをして、そこに書いてあるとおりにする
- 終了 6（HEAD が違う）・その他 → 【止まる】（段3）

### 3-3. ship
`ship` が、4ファイルのコミット → main の push → タグ → タグの push を一続きで行う。タグを押すと GitHub の Release（release.yml）がリリースを作り始める。**`ship` の前後に手でコミット・push・タグをしない。**
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/ship --version <版> --expect-head <HEAD> --co-author "<署名>"
```

### 3-4. ship の結果で分ける
| 終了 | どうする |
|---|---|
| 0 | 配った。下の「配った後の3つ」をしてから段4へ |
| 1 で「push origin main が失敗した」 | 版のコミットは手元にある。**同じ ship のコマンドをもう1回だけ**流す。0 なら上の行へ。また失敗したら【止まる】（段3） |
| 1 で「push origin v<版> が失敗した」 | `git -C /home/osuim/Dev/AgentDashboard push origin v<版>` を1回だけ流す（決まりの例外）。成功なら上の「0」と同じ。失敗したら【止まる】（段3） |
| 1 でそれ以外 | 【止まる】（段3） |
| 2（タグが既にある） | `git -C /home/osuim/Dev/AgentDashboard log -1 --format=%s` が `chore(release): <版>` であることを見る。違えば【止まる】（段3）。同じなら `git -C /home/osuim/Dev/AgentDashboard ls-remote --exit-code --tags origin v<版>` を流す：終了 0（リモートにある）→ もう配り終えている。上の「0」と同じ。終了 2（リモートに無い）→ タグの push だけが残っている。上の「push origin v<版> が失敗した」の行と同じ（`git push origin v<版>` を1回）。それ以外 → 【止まる】（段3） |
| 5・6・64 | 【止まる】（段3） |

4ファイルを戻すかは、どの行でも【止まる】の手順2で決める（版のコミットができていれば戻さない）。

**配った後の3つ**（上から順に）：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/claim <名乗り> free __版上げ__
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/record-red --shipped --version <版> --head <HEAD>
git -C /home/osuim/Dev/AgentDashboard rev-parse v<版>^{commit}
```
3つ目の出力（版のコミットのハッシュ）を、報告の「配ったコミット」に写す。

---
<br/>
<br/>

## 4. 実機ツリーで建てる（門4）
実機ツリー（`~/AgentDashboard`。常駐のダッシュボードが走らせている実行ファイルの置き場所）で pull と `make build` をする。**建てるだけ**で、走っているダッシュボードは止めない。`build-live` は札 `__重いテスト__` を取ってから建てる（他のセッションが握っていれば最大40分待つので、そのあいだ `bg wait` は running のまま）。

```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg start build-live -- /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/build-live --expect-version <版>
```
続けて、「status: running」が出なくなるまで繰り返す（40回まで。札の待ち40分と建てる時間を含む。40回目も running なら【止まる】（段4））：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/bg wait build-live
```
| 1行目 | どうする |
|---|---|
| `status: done rc=0` | 段5へ |
| `status: done rc=` それ以外・`status: died`・`status: none` | 【止まる】（段4。red に末尾の行を写す。**配布はもう済んでいる**ので、報告の結果は「配ったが実機で建てられなかった」） |

---
<br/>
<br/>

## 5. GitHub のリリースを確かめる（門5）
タグを押すと、GitHub の Release が10〜30分かけて、各 OS 向けの配布物と目録（dist-manifest.json。ダッシュボードの「新しい版があります」の確かめが読む）をリリースに載せる。
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/release-check --version <版> --rerun-transient
```
1行目で分ける。**この節で release-check を流すのは合わせて36回まで**（1回で最大2分半なので、およそ1時間半）。36回目も `running` なら【止まる】（段5。red は「Release が1時間半で終わらない」）。

| 1行目 | どうする |
|---|---|
| `status: ok` | 段6へ |
| `status: running`・`status: rerun-requested` | 同じコマンドをもう一度流す |
| `status: no-manifest` で「--fix-manifest を付けて」と出た | `--rerun-transient` の代わりに `--fix-manifest` を付けて1回だけ流す。その後、元のコマンド（`--rerun-transient`）に戻して流す。戻した後にまた「--fix-manifest を付けて」と出たら【止まる】（段5。報告の結果は「配ったがリリースの配布物がそろっていない」） |
| `status: no-manifest` でそれ以外の文 | 元のコマンドをあと2回まで流す（1回で最大2分半、latest が変わるのを待つ）。それでも `no-manifest` なら【止まる】（段5。報告の結果は「配ったがリリースの配布物がそろっていない」） |
| `status: failed`・`status: fewer-assets`・`status: fix-refused` | 【止まる】（段5。red に1行目と「落ちた作業：」の行を写す。**配布はもう済んでいる**ので、報告の結果は「配ったがリリースの配布物がそろっていない」） |

---
<br/>
<br/>

## 6. 状態の文書を直し、入れ替えの直前で止まる
### 6-1. 状態の文書（いま動いているもの.html）
文書に他のセッションの書きかけがあるかを見る：
```
git -C /home/osuim/Dev/AgentDashboard status --porcelain -- .claude/docs/knowledge/いま動いているもの.html
```
- 何か出る → 文書には触らない。報告に「状態の文書：書きかけがあったので触らなかった」と書いて 6-2 へ
- 空 → 次を流す：
  ```
  /home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/state-doc-update
  ```
  終了で分ける。出力に「手で直す：…」の行があれば、どの場合も全部を報告に写す（止まらない）。
  - 終了 1 → 報告に「状態の文書：state-doc-update が失敗（古いまま）」と出力の末尾を写して 6-2 へ
  - 終了 4 → 報告に「状態の文書：確定しない欄があって書かなかった（古いまま）」と写して 6-2 へ
  - 終了 0 → もう一度さっきの `git status --porcelain -- …いま動いているもの.html` を流す：
    - 空 → 書き換えは無かった。報告に「状態の文書：値が同じだった」と書いて 6-2 へ
    - 何か出る → 文書だけをコミットして押す（上から順に）：
      ```
      git -C /home/osuim/Dev/AgentDashboard commit -m "docs(knowledge): いま動いているものを <版> の実測値に直す" -m "Co-Authored-By: <署名>" -- .claude/docs/knowledge/いま動いているもの.html
      git -C /home/osuim/Dev/AgentDashboard show --stat --format=%H HEAD
      git -C /home/osuim/Dev/AgentDashboard log --oneline origin/main..HEAD
      ```
      （2つ目の1行目が文書のコミットのハッシュ。報告に写す。3つを流してから、下の2つの確かめを通ったときだけ `git -C /home/osuim/Dev/AgentDashboard push origin main` を流す）
      `show --stat` に出るファイルが `いま動いているもの.html` の1つだけであることを見る。2つ以上なら push せずに【止まる】（段6。手順と現実の食い違いとしてメモも書く）。
      push の前に、押すものが文書のコミットだけかを見る：`git -C /home/osuim/Dev/AgentDashboard log --oneline origin/main..HEAD` が1行（文書のコミット）だけなら push する。2行以上なら、他のセッションの押していないコミットまで運んでしまうので push しない。報告に「文書のコミットは手元だけ（他のセッションの未 push のコミットがあったので押さなかった）」と書いて 6-2 へ。
      push が失敗したら、報告に「文書のコミットは手元だけ（push 失敗）」と書いて 6-2 へ（流し直さない）

### 6-2. 入れ替えの直前で止まる
```
/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/running-state --json
```
出力の `"version"` と `"sessions"` の値を報告に写す。そして状態ファイルに配り終えたことを書く：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/version_release/bin/record-red --done --version <版> --head <HEAD>
```
**ここで終わる。** `version restart` は流さない（走っているダッシュボードを入れ替えると、ダッシュボードが抱えている claude が全部道連れになる。いつ入れ替えるかは人が決める）。§7 の報告で返す。

---
<br/>
<br/>

## R. 入口が `--restart` のときだけ：走っているダッシュボードを入れ替える
呼び出し側が入口に `--restart` と書いたときだけ流す。この節では状態ファイルを書かない（【止まる】の手順1〜3は飛ばし、4・5 だけ行う）。

まず、実機の実行ファイルが `<版>` かを見る：
```
/home/osuim/AgentDashboard/server/target/release/agentdashboard --version
```
- `agentdashboard <版>` と出た → 次へ
- 違う版が出た → 入れ替えると別の版になるので、流さずに止まって報告する（報告の「止まったとき」に出力を写す）

次に、版の予約が無いかを見る（予約があると、入れ替えたときに予約の版へ乗り換わる）：
```
/home/osuim/Dev/AgentDashboard/.claude/skills/_shared/bin/running-state --json
```
- `"state_dir"` の値が `予約：なし` で終わる → 次へ
- それ以外 → 流さずに止まって報告する（`"state_dir"` の値を写す）

入れ替える（ここだけ `cd` する。実機ツリーの config.toml を読ませるため）：
```
cd /home/osuim/AgentDashboard && ./server/target/release/agentdashboard version restart
```
- 「生きたカードが N 枚」と言って止まったら、**そのまま報告して終わる。`--force` を付けて流し直さない**
- 入れ替わったら、`curl -s http://127.0.0.1:8787/api/me` を流し、`"version"` が `<版>` かを見る。同じなら報告の結果は「入れ替えた」。違えば「入れ替えたが版が違う」と書き、出力を写す
- それ以外の出力・終了なら、出力をそのまま報告に写して終わる（流し直さない）
- **この作業役自身が、ダッシュボードの抱えている claude の子であることがある。** そのときは入れ替えで自分も止まる。止まって報告が届かなければ、呼び出し側が `api/me` で結果を見る

---
<br/>
<br/>

## 7. 報告の型
最後の返答は、次の型で書く。
- **行は消さない。** その回に流していない門・手順の行は「—（今回は流していない）」と書く。0-3 から続きで入ったときに飛ばした行は「前の回で通った（今回は流していない）」と書く
- 「いま走っている版」「生きたカード」は 6-2 まで進んだときだけ書く。途中で止まったら「—」
- 入口が `--restart` のときは、「結果」に「入れ替えた／入れ替えたが版が違う／入れ替えなかった（理由）」を書き、§R に無い行（門・ship・状態の文書・E2E）は「—」にする
- 門1が赤で止まったときは、門1の行に、流した回数と、各回の `rc=` と、最後の回の gate1-failures の「既知：」「未知：」の行を書く

```
## version_release の報告
結果：配った／配るものが無かった／配り終えている（前の回）／止まった（段N）／配ったが実機で建てられなかった／配ったがリリースの配布物がそろっていない／入れ替えた／入れ替えたが版が違う／入れ替えなかった（理由）
版：<版>（タグ v<版>）  配ったコミット：<版のコミットのハッシュ>（親 <HEAD>）／版のコミットは手元だけ（未 push）：<ハッシュ>／—
since-tag：<1-2 の出力の「since_tag:」と「unpushed:」の行>
門0：OK／—
門1：緑（N回目で緑。流し直した理由：既知の揺れ <テスト名>）／赤
門2：OK／NG <行>
門3：緑／赤
ship：終了 0（コミットと push の出力が出る）／終了コードとメッセージ
門4：実機の実行ファイル <版>／赤
門5：ok（配布物 N 個・目録あり・latest <版>）／<1行目>
状態の文書：直してコミットした <ハッシュ>（push 済み／手元だけ：理由）／値が同じだった／書かなかった・失敗（古いまま）／触らなかった（理由）　手で直す欄：…
いま走っている版：<running-state の version>  生きたカード：<running-state の sessions>
効かせるには（人が決める）：cd ~/AgentDashboard && ./server/target/release/agentdashboard version restart
E2E：<呼び出し側の申告をそのまま>
止まったとき：止まった所／出力の要点（そのまま貼る）／状態ファイルに書いた red／握ったままの札（無いはず）
手順と現実が食い違った所：無し／あり（書いたメモのパス）
```
