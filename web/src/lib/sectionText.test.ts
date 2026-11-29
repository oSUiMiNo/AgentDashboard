import { describe, expect, it } from 'vitest'

import { sectionText, type SectionText } from './sectionText'

function allStrings(text: SectionText): string[] {
  return [
    text.emptyList,
    text.emptyFiltered('しごと'),
    text.groupLabel('/home/me/.claude'),
    text.removeLabel,
    text.removeTitle(true),
    text.removeTitle(false),
    text.bulkRemoveTitle,
    text.moveUpTitle,
    text.moveDownTitle,
    text.addLabel,
    text.addTitle,
  ]
}

describe('枠の種類ごとの文言', () => {
  it('PJT の文言は今までの画面と同じ', () => {
    const text = sectionText('project')
    expect(text.addLabel).toBe('PJT を追加')
    expect(text.removeLabel).toBe('この PJT を一覧から外す')
    expect(text.removeTitle(false)).toBe('この PJT を一覧から外す（履歴は残ります）')
    expect(text.groupLabel('/a')).toBe('PJT 枠 /a')
    expect(text.emptyList).toBe('セッションはまだありません')
    expect(text.emptyFiltered('しごと')).toBe('「しごと」のセッションはありません')
  })

  it('ハーネスの文言は「設定フォルダ」で言い、PJT と言わない', () => {
    for (const line of allStrings(sectionText('harness'))) {
      expect(line).not.toContain('PJT')
    }
    expect(sectionText('harness').emptyList).toContain('設定フォルダ')
    expect(sectionText('harness').addTitle).toBe('ハーネスに設定フォルダを追加')
    expect(sectionText('harness').addLabel).toBe('設定フォルダを追加')
  })

  it('どちらの文言にも内輪の語を出さない', () => {
    for (const kind of ['project', 'harness'] as const) {
      for (const line of allStrings(sectionText(kind))) {
        expect(line).not.toContain('ユーザスコープ')
      }
    }
  })
})
