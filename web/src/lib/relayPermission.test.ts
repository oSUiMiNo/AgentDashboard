import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseRelayScreen } from './relayScreen'
import { readPermissionDialog, subChoiceOf, type RelayDecision } from './relayPermission'

const fixture = (path: string) => readFileSync(resolve(__dirname, '../../../fixtures', path), 'utf8')
const read = (text: string) => readPermissionDialog(parseRelayScreen(text))!
const v358 = (name: string) => read(fixture(`v2.1.358/screens/${name}.txt`))
const code = (decision: RelayDecision) => (decision.body?.kind === 'code' ? decision.body.text : '')
const subs = (decision: RelayDecision) => decision.yesSubs.map((option) => subChoiceOf(option, code(decision) || null))

describe('許可の窓を読む', () => {
  it('作業役の命令：柱を外し、端末の幅で折られた行をつなぐ', () => {
    const decision = v358('permission-bash-subagent')
    expect(decision).toMatchObject({
      kind: 'command',
      agentType: 'general-purpose',
      heading: 'Run cmd.txt lines once in the work folder',
      reason: [],
      autoDenySeconds: null,
      hiddenLines: 0,
    })
    const lines = code(decision).split('\n')
    expect(lines[0]).toBe('cd /home/user/project')
    expect(lines).toContain('    global s')
    expect(lines.find((line) => line.startsWith('rep("- **読み取り'))).toBe(
      'rep("- **読み取り：**","""- **権限のきまり：** `Write(path)` のように効かないきまりを保存したとき、効かないことが知らされるようになった。確認が出る不具合も直った。長い説明の行は、端末の幅で折り返して表示される',
    )
    expect(lines.at(-1)).toBe("grep -n -A6 '^# ' memo.md; grep -n '^確認' memo.md | cut -c1-400")
    expect(code(decision)).not.toMatch(/[│╌]/u)
    expect(decision.yes.name).toBe('Yes')
    expect(decision.no.name).toBe('No')
    expect(subs(decision)).toEqual([
      { icon: 'loop', label: '次から聞かない', code: 'python3 -', tail: 'で始まる命令' },
      { icon: 'check', label: '自動モードに切り替えて許可' },
    ])
  })

  it('消す命令の注意：理由と残り時間を分けて読み、字下げを保つ', () => {
    const decision = v358('permission-bash-safety')
    expect(decision.heading).toBe('Run cmd2.txt contents verbatim in one Bash call')
    expect(decision.autoDenySeconds).toBe(117)
    expect(decision.reason.join(' ')).toContain("can't rule out a dangerous removal")
    expect(decision.reason.join(' ')).not.toContain('automatically block')
    expect(code(decision).split('\n')).toEqual([
      "cat > note.md <<-'E'",
      '        `$$(` という書き方の説明。長い行は端末の幅で折り返す。これは表示の確かめのための、何も消さない文です。',
      '        E',
      "echo \"$$(date)\" ; grep -n '^' note.md | cut -c1-200",
    ])
    expect(decision.yesSubs).toEqual([])
  })

  it('1つの命令の「次から聞かない」は、命令をそのまま出す', () => {
    const decision = v358('permission-bash-short')
    expect(code(decision)).toBe('bash cmd.txt')
    expect(subs(decision)[0]).toEqual({ icon: 'loop', label: '次から聞かない', code: 'bash cmd.txt' })
  })

  it('書き換え：ファイル名と差分の行を読む', () => {
    const decision = v358('permission-edit')
    expect(decision.kind).toBe('edit')
    expect(decision.heading).toBe('table.md')
    expect(decision.body).toEqual({
      kind: 'diff',
      lines: [
        { number: 1, mark: ' ', text: '合計を出す表' },
        { number: 2, mark: ' ', text: '' },
        { number: 3, mark: '-', text: '- りんご 3' },
        { number: 3, mark: '+', text: '- りんご 4' },
        { number: 4, mark: ' ', text: '- みかん 6（追加分を含む）' },
      ],
    })
    expect(subs(decision)).toEqual([{ icon: 'loop', label: '書き換えを自動で許可', tail: 'このセッションの間' }])
  })

  it.each(['v2.1.358/screens/permission-write.txt', 'v2.1.232/screens/permission.txt'])(
    '書き込み：行番号を外して中身を読む（%s）',
    (path) => {
      const decision = read(fixture(path))
      expect(decision.kind).toBe('write')
      expect(decision.heading).toMatch(/\.(md|txt)$/u)
      expect(code(decision)).toMatch(/^(りんご\nみかん\nぶどう\nもも\nなし|ok)$/u)
      expect(subs(decision)[0].label).toBe('書き換えを自動で許可')
    },
  )

  it('ウェブの読み取り：ドメインと、URL と問いの組を読む', () => {
    const decision = v358('permission-webfetch')
    expect(decision).toMatchObject({ kind: 'fetch', heading: 'example.com' })
    expect(decision.body).toEqual({
      kind: 'pairs',
      pairs: [
        ['url', 'https://example.com/'],
        ['prompt', 'このページの題（title・見出し）だけを答えてください。'],
      ],
    })
    expect(subs(decision)).toEqual([{ icon: 'loop', label: '次から聞かない', code: 'example.com' }])
    expect(decision.no.name).toBe('No, and tell Claude what to do differently')
  })

  it('窓の頭が切れた写しは、切れ端を見出しにせず other で読む', () => {
    const cut = fixture('v2.1.358/screens/permission-bash-safety.txt').split('\n')
    const from = cut.findIndex((line) => line.includes('`$$(` という書き方'))
    const at = cut.findLastIndex((line) => line.includes('`$$(` という書き方'))
    const decision = read(cut.slice(at > from ? at : from).join('\n'))
    expect(decision).toMatchObject({ kind: 'other', tool: null, heading: null, autoDenySeconds: 117 })
    expect(code(decision)).not.toMatch(/[│╌]/u)
    expect(decision.reason.join(' ')).toContain('dangerous removal')
  })

  it('隠れた行の数は、操作の行から読む', () => {
    const text = fixture('v2.1.358/screens/permission-bash-safety.txt').replace(
      ' tab to amend ·',
      ' ↑ 6 more lines  tab to amend ·',
    )
    expect(read(text).hiddenLines).toBe(6)
  })

  it.each(['trust-folder', 'bypass-notice', 'teach-auto-mode'])('%s は許可の窓として読まない', (name) => {
    expect(readPermissionDialog(parseRelayScreen(fixture(`v2.1.358/screens/${name}.txt`)))).toBeNull()
  })

  it('知らない選択肢の文は、Yes, and を外して出す', () => {
    const option = { name: 'Yes, and allow access to tmp/ from this project', detail: '' }
    expect(subChoiceOf(option as never, null)).toEqual({ icon: 'check', label: 'allow access to tmp/ from this project' })
  })
})
