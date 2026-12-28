/**
 * CLI 自身が持つスラッシュコマンドの表（設計§2-3）。
 *
 * **組み込みのコマンドはディスクのどこにも無い。** 利用者のコマンドもスキルも
 * プラグインもファイルとして数えられるが、`/clear` や `/model` は claude の
 * 実行ファイルの中にあるので、フォルダを何度舐めても出てこない。**数えられない
 * ものは、手で書くしかない。**
 *
 * **先例がある。** `models.ts` が同じ形で、CLI が名乗るものを表として持ち、
 * **表だけを書き換える**作りにしてある。今回もそれに倣う。
 *
 * ## ここに知識を閉じ込める
 * **組み込みの知識を、このファイルの外へ散らさないこと。** 散らすと、CLI の版が
 * 上がったときに直す場所が増え、直し漏れたぶんだけ嘘の候補が残る。集める側
 * （`slashCandidates.ts`）はこの表を「もう1つの出どころ」として受け取るだけで、
 * 中身を知らない。
 *
 * ## この表はずれる
 * **CLI の版が上がれば古くなる。** 消えたコマンドが候補に残り、増えたコマンドは
 * 出ない。**隠さず画面に書く**（設計§6-4）ところまでが今回の範囲で、追随を
 * 自動化するかは決めない（設計§14）。
 *
 * したがって**網羅を狙わない。** 全部載せようとすると、載せ損ねたものと消えた
 * ものの区別が付かなくなるうえ、版ずれの被害だけが増える。**打つ頻度が高く、
 * 名前が安定しているものだけ**を選んである。
 *
 * ## 「組み込みか、同梱スキルか」は問わない
 * 公式には `/doctor` のような**同梱スキル**と `/help` のような**組み込み**が
 * 区別されるが、**打つ人から見れば同じ**である。どちらも実行ファイルの中にあって
 * ディスクから数えられない——**ここに書くかどうかの基準は、その区別ではなく、
 * 上の「打つ頻度が高く、名前が安定しているか」だけ**である。
 */

/** 組み込みコマンド1つ。 */
export interface BuiltinCommand {
  /** `/` に続けて打つ名前 */
  name: string
  /** 一覧の2行目に出す説明 */
  description: string
}

/**
 * 手で書いた表（2026-12-29 時点。Claude Code v2.1.358 の実物の候補一覧と、公式の
 * コマンド一覧の両方で、名前の実在を1つずつ確かめてある）。
 *
 * 端末の見た目だけを変えるもの（`/theme`・`/focus`・`/tui`）と、この画面からセッションが
 * 離れるもの（`/background`・`/teleport`・`/desktop`）は載せていない。打てば動く。
 *
 * **`claude --help` から引いていない。** 引くと「いま繋がっている CLI が答えた
 * もの」になり、ブラウザから見ているセッションの CLI とは限らない——それに、
 * 引ける道があるなら表そのものが要らない。**ここは意図的に静的な表である。**
 *
 * **推測で足さないこと。** 名前を1つ間違えると、打っても動かない候補が
 * 出続ける。**消えたコマンドを載せたままにするのと同じくらい悪い**ので、
 * 足すときは必ず実物と公式の両方で裏を取る。
 */
export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = [
  { name: 'add-dir', description: '作業フォルダの外のフォルダも、読み書きできるようにする' },
  { name: 'autocompact', description: 'どこまで埋まったら自動で要約するかを決める' },
  { name: 'branch', description: '会話をここで枝分かれさせる' },
  { name: 'btw', description: '作業を止めずに、横道の質問をする（会話には残らない）' },
  { name: 'changelog', description: '版ごとに変わったことを見る' },
  { name: 'clear', description: '会話の履歴を消して、最初からやり直す' },
  { name: 'code-review', description: 'いまの変更をレビューする' },
  { name: 'compact', description: '会話を要約して、コンテキストの空きを作る' },
  { name: 'config', description: '設定の画面を開く' },
  { name: 'context', description: 'いまコンテキストを何が占めているかを出す' },
  { name: 'cost', description: 'このセッションで使ったトークンと費用を出す' },
  { name: 'diff', description: '会話の横に、未コミットの差分を映す' },
  { name: 'doctor', description: '入れ方や設定の不調を調べて、直す' },
  { name: 'effort', description: 'モデルがどれだけ考えるか（努力レベル）を切り替える' },
  { name: 'exit', description: 'セッションを終える' },
  { name: 'export', description: '会話をファイルへ書き出す' },
  { name: 'fast', description: '速く答えるモードに切り替える' },
  { name: 'goal', description: '決めた条件を満たすまで、作業を続けさせる' },
  { name: 'help', description: '使い方と、打てるコマンドの一覧を出す' },
  { name: 'hooks', description: 'フックの設定を見る' },
  { name: 'init', description: 'このリポジトリの CLAUDE.md を作る' },
  { name: 'insights', description: 'これまでの使い方をまとめた報告を作る' },
  { name: 'login', description: 'Anthropic のアカウントに入る・切り替える' },
  { name: 'logout', description: 'Anthropic のアカウントから出る' },
  { name: 'loop', description: '同じ指示を、間を置いて繰り返す' },
  { name: 'mcp', description: 'MCP サーバの繋がりを見る・繋ぎ直す' },
  { name: 'memory', description: '覚えていることを見る・直す' },
  { name: 'model', description: 'このセッションのモデルを切り替える' },
  { name: 'output-style', description: '答え方の型を選ぶ' },
  { name: 'permissions', description: '許可と拒否の規則を見る・直す' },
  { name: 'plan', description: 'プランモードに入る' },
  { name: 'plugin', description: 'プラグインを入れる・外す' },
  { name: 'recap', description: 'ここまでの要点を1行で出す' },
  { name: 'reload-plugins', description: 'プラグインの変更を、この会話へ読み込む' },
  { name: 'reload-skills', description: '足した・直したスキルを、この会話へ読み込む' },
  { name: 'rename', description: 'この会話に名前を付ける' },
  { name: 'resume', description: '前の会話を選んで続きから始める' },
  { name: 'rewind', description: '会話を巻き戻す（ファイルの変更も戻せる）' },
  { name: 'security-review', description: 'いまの枝の変更を、安全の面から見直す' },
  { name: 'simplify', description: '変更したコードを、動きを変えずに整える' },
  { name: 'skills', description: '使えるスキルの一覧を出す' },
  { name: 'status', description: 'いまの版・モデル・繋がっている先を出す' },
  { name: 'subtask', description: 'この会話を引き継いだサブエージェントに、1つ任せる' },
  { name: 'tasks', description: '裏で動いている作業を見る・止める' },
  { name: 'usage', description: '利用量と上限までの残りを出す' },
  { name: 'verify', description: '直した所を、動かして確かめる' },
  { name: 'workflows', description: '動いている・終わったワークフローを見る' },
]
