import type { ProjectKind } from '@/lib/protocol'

export interface SectionText {
  emptyList: string
  emptyFiltered: (filter: string) => string
  groupLabel: (path: string) => string
  removeLabel: string
  removeTitle: (busy: boolean) => string
  bulkRemoveTitle: string
  removeAsk: (name: string) => string
  removeDetail: (sessions: number) => string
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
      ? 'この PJT を一覧から外す（中のセッションも止めて外します。履歴は残ります）'
      : 'この PJT を一覧から外す（履歴は残ります）',
  bulkRemoveTitle: '選んだ PJT 枠を外します（中のセッションも止めて外します。履歴は残ります）',
  removeAsk: (name) => `「${name}」を一覧から外しますか？`,
  removeDetail: (sessions) =>
    sessions > 0
      ? `中の ${sessions}セッションも止めて、一覧から外します。フォルダの中身と会話の履歴は残ります。`
      : 'フォルダの中身と会話の履歴は残ります。',
  moveUpTitle: '選んだ PJT 枠を1つ上へ動かします（掴んで運ぶのと同じ結果になります）',
  moveDownTitle: '選んだ PJT 枠を1つ下へ動かします（掴んで運ぶのと同じ結果になります）',
  addLabel: 'PJT を追加',
  addTitle: 'PJT を追加',
}

const HARNESS: SectionText = {
  emptyList: '設定フォルダはまだありません',
  emptyFiltered: (filter) => `「${filter}」の設定フォルダのセッションはありません`,
  groupLabel: (path) => `設定フォルダの枠 ${path}`,
  removeLabel: 'この設定フォルダを一覧から外す',
  removeTitle: (busy) =>
    busy
      ? 'この設定フォルダを一覧から外す（中のセッションも止めて外します。履歴は残ります）'
      : 'この設定フォルダを一覧から外す（履歴は残ります）',
  bulkRemoveTitle: '選んだ設定フォルダの枠を外します（中のセッションも止めて外します。履歴は残ります）',
  removeAsk: (name) => `設定フォルダ「${name}」を一覧から外しますか？`,
  removeDetail: (sessions) =>
    sessions > 0
      ? `中の ${sessions}セッションも止めて、一覧から外します。フォルダの中身と会話の履歴は残ります。`
      : 'フォルダの中身と会話の履歴は残ります。',
  moveUpTitle: '選んだ設定フォルダの枠を1つ上へ動かします（掴んで運ぶのと同じ結果になります）',
  moveDownTitle: '選んだ設定フォルダの枠を1つ下へ動かします（掴んで運ぶのと同じ結果になります）',
  addLabel: '設定フォルダを追加',
  addTitle: 'ハーネスに設定フォルダを追加',
}

export function sectionText(kind: ProjectKind): SectionText {
  return kind === 'harness' ? HARNESS : PROJECT
}
