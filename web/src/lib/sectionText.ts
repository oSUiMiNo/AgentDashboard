import type { ProjectKind } from '@/lib/protocol'

export interface SectionText {
  emptyList: string
  emptyFiltered: (filter: string) => string
  groupLabel: (path: string) => string
  removeLabel: string
  removeTitle: (busy: boolean) => string
  bulkRemoveTitle: string
  moveUpTitle: string
  moveDownTitle: string
  addLabel: string
  addTitle: string
}

const PROJECT: SectionText = {
  emptyList: 'セッションはまだありません',
  emptyFiltered: (filter) => `「${filter}」のセッションはありません`,
  groupLabel: (path) => `PJT 枠 ${path}`,
  removeLabel: 'この PJT を一覧から外す',
  removeTitle: (busy) =>
    busy
      ? 'セッションが動いているので外せません（先にセッションを終了してください）'
      : 'この PJT を一覧から外す（履歴は残ります）',
  bulkRemoveTitle: '選んだ PJT 枠を外します（セッションが動いている枠は外せません）',
  moveUpTitle: '選んだ PJT 枠を1つ上へ動かします（掴んで運ぶのと同じ結果になります）',
  moveDownTitle: '選んだ PJT 枠を1つ下へ動かします（掴んで運ぶのと同じ結果になります）',
  addLabel: 'PJT を追加',
  addTitle: 'PJT を追加',
}

const HARNESS: SectionText = {
  emptyList: '設定フォルダはまだありません。＋から追加できます',
  emptyFiltered: (filter) => `「${filter}」の設定フォルダのセッションはありません`,
  groupLabel: (path) => `設定フォルダの枠 ${path}`,
  removeLabel: 'この設定フォルダを一覧から外す',
  removeTitle: (busy) =>
    busy
      ? 'セッションが動いているので外せません（先にセッションを終了してください）'
      : 'この設定フォルダを一覧から外す（履歴は残ります）',
  bulkRemoveTitle: '選んだ設定フォルダの枠を外します（セッションが動いている枠は外せません）',
  moveUpTitle: '選んだ設定フォルダの枠を1つ上へ動かします（掴んで運ぶのと同じ結果になります）',
  moveDownTitle: '選んだ設定フォルダの枠を1つ下へ動かします（掴んで運ぶのと同じ結果になります）',
  addLabel: 'ハーネスに設定フォルダを追加',
  addTitle: 'ハーネスに設定フォルダを追加',
}

export function sectionText(kind: ProjectKind): SectionText {
  return kind === 'harness' ? HARNESS : PROJECT
}
