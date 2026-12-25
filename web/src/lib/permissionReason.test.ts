import { describe, expect, it } from 'vitest'
import { permissionReason } from './permissionReason'

const unsure = {
  title: 'ファイルを消す命令が混ざっていないか、確かめきれません',
  detail: '読んで分からなければ、拒否してください',
}

describe('許可の確認の理由', () => {
  it.each([
    [
      "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
      "Read the command, and don't go ahead if you can't tell what it does.",
    ],
    ['This command could not be checked for dangerous rm operations: the shell may read it differently than it was parsed.'],
    ['This command could not be fully checked for dangerous rm operations: not all of its nested commands could be analyzed.'],
    ['Dangerous rm operation not ruled out — the shell may read this command differently than it was checked.'],
    ["Claude Code can't be sure, so it can’t rule out a", 'dangerous removal.'],
  ])('確かめきれないという理由は日本語にする：%s', (...lines) => {
    expect(permissionReason(lines)).toEqual(unsure)
  })

  it.each([
    ['Dangerous rm operation on critical system directory: /usr', '/usr'],
    ["Dangerous rm operation on drive root: '/'. This requires explicit approval.", '/'],
    ['Dangerous rmdir operation on possibly-empty variable path: ${DIR}/build', '${DIR}/build'],
    ['Dangerous rm operation on /home', '/home'],
  ])('消す先がある理由は、対象を添える：%s', (line, target) => {
    expect(permissionReason([line])).toEqual({ title: '消すと戻せない場所を消そうとしています', detail: target })
  })

  it('流すまで決まらない部分がある理由は日本語にする', () => {
    expect(permissionReason(['Contains expansion'])?.title).toBe('流すまで中身が決まらない部分があります')
    expect(permissionReason(['Contains command substitution.'])?.title).toBe('流すまで中身が決まらない部分があります')
  })

  it('知らない理由は、英語を見出しにせず、原文を下の行に出す', () => {
    expect(permissionReason(['Something new happened.', 'Read it.'])).toEqual({
      title: 'Claude Code からの注意',
      detail: 'Something new happened. Read it.',
    })
    expect(permissionReason(['', '   '])).toBeNull()
    expect(permissionReason([])).toBeNull()
  })
})
