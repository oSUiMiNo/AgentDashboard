---
<br/>
<br/>

## 概要表（改善案提出スキルが必ず記載）
| # | 完了ステータス | 追加日時 | 問い合わせ先セッションID | 要約 |
|---|---|---|---|---|
| 1 | [ ] | 2026-1130-0258 | 6264a03b-7cc6-42cd-8ff2-6236a0ce60f9 | revert-check（戻すと落ちる検査）の一時 worktree をスクラッチパッド（/tmp）ではなくリポジトリの… |
<!-- proposal_submit:summary-rows -->

---
<br/>
<br/>

## 案詳細（改善案提出スキルが必ず記載）

### 1
提案：revert-check（戻すと落ちる検査）の一時 worktree をスクラッチパッド（/tmp）ではなくリポジトリの中の無視済みの場所に作り、ビルドの成果物も既存の target を使い回せるようにする。あわせて、閉じる本人が作業役（サブエージェント）で孫を起こせない場合の流し方を mainflow に書く
担当イシュー：無し
背景：2026-11-30、差し替えたパーサで履歴が届かない輪が再発した を閉じたとき、新しい PC（素の Ubuntu）では /tmp が容量に上限のある tmpfs で、make build-web build-debug を伴う一時 worktree を置けず、dry-run までで止めた。scripts/cargo はリポジトリだけをコンテナへマウントするので、worktree はリポジトリの中でないと cargo から見えない。閉じたのは作業役で、mainflow が求める Sonnet のワーカへの委譲もできなかった。台帳の8行は verified = false で載せた
特記事項：無し
<!-- proposal_submit:detail-sections -->

---
<br/>
<br/>

## 変更ログ（PROPOSAL.md 整備スキルが本ドキュメントを更新した際に必ず記載。）
| 更新日時 | 要約 |
|---|---|
<!-- proposal_maintain:changelog-rows -->
