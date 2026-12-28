import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { enterEnds, hasNumberedOptions, parseRelayScreen, pickOf } from './relayScreen'

const fixture = (path: string) => readFileSync(resolve(__dirname, '../../../fixtures', path), 'utf8')
const v354 = (name: string) => parseRelayScreen(fixture(`v2.1.354/screens/${name}.txt`))
const names = (screen: ReturnType<typeof parseRelayScreen>) => screen.options.map((option) => option.name)
const keys = (screen: ReturnType<typeof parseRelayScreen>) => screen.actions.map((action) => action.key)
const mono = (screen: ReturnType<typeof parseRelayScreen>) =>
  [...screen.before, ...screen.after]
    .flatMap((block) => (block.kind === 'mono' ? screen.lines.slice(block.start, block.end) : []))
    .join('\n')
const prose = (screen: ReturnType<typeof parseRelayScreen>) =>
  [...screen.before, ...screen.after].flatMap((block) => (block.kind === 'prose' ? [block.text] : []))

describe('/model の画面', () => {
  const screen = v354('select-model')

  it('前のコマンドの跡を切り、題・説明・選択肢・残りの件数・力の入れ具合・操作を読む', () => {
    expect(screen.lines.join('\n')).not.toContain('Claude Code v2.1.354')
    expect(screen.title).toBe('Select model')
    expect(prose(screen)).toEqual(['Your pick is the default for new sessions. For other models, use --model.'])
    expect(names(screen)).toEqual([
      'Default (recommended)',
      'Opus',
      'Fable',
      'Sonnet',
      'Haiku',
      'Astra',
      'Sol',
      'Terra',
      'Luna',
      'DeepSeek',
    ])
    expect(screen.options.map((option) => option.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(screen.cursor).toBe(4)
    expect(screen.options[4]).toMatchObject({ current: true, detail: 'Haiku 5.5 · Fastest for quick answers' })
    expect(screen.options[6].detail).toBe(
      'Extra-B · Fast, go-to model for coding and everyday work. · Sample subscription · auto-sync',
    )
    expect(screen.below).toBe(4)
    expect(screen.above).toBe(0)
    expect(screen.adjust).toEqual({ label: '◐ Medium effort (default)' })
    expect(screen.actions.map((action) => [action.key, action.keyLabel, action.label])).toEqual([
      ['enter', 'Enter', '既定として保存'],
      ['text:s', 's', 'この会話だけで使う'],
      ['esc', 'Esc', 'やめる'],
    ])
    expect(screen.movement).toEqual([])
  })

  it('pick に使う行の文字は、カーソルの印と前後の空白だけを外したもの', () => {
    expect(screen.options[4].pick).toBe(
      '5.  Haiku ✔                Haiku 5.5 · Fastest for quick answers',
    )
    expect(screen.options[1].pick).toBe(
      '2.  Opus                   Opus 5.6 · For complex work and everyday tasks',
    )
    expect(pickOf('  ↓ 入力欄の直し  ')).toBe('入力欄の直し')
    expect(pickOf('  ❯ ✔ Dark mode')).toBe('✔ Dark mode')
  })
})

const searchableModel = (cursor: boolean) => {
  const text = fixture('v2.1.354/screens/select-model.txt').replace(
    'use --model.\n',
    'use --model.\n\n  ╭──────────────────────────╮\n  │ ⌕ Search models…         │\n  ╰──────────────────────────╯\n',
  )
  return cursor ? text : text.replace('  ❯ 5.  Haiku', '    5.  Haiku')
}

describe('行が多くて検索欄が出た /model', () => {
  it.each([true, false])('カーソルが一覧に%sでも、検索欄を残したまま選択肢を読む', (cursor) => {
    const screen = parseRelayScreen(searchableModel(cursor))
    expect(screen.title).toBe('Select model')
    expect(screen.options).toHaveLength(10)
    expect(screen.cursor).toBe(cursor ? 4 : -1)
    expect(screen.search).toBe(true)
    expect(mono(screen)).toContain('⌕ Search models…')
    expect(screen.options[1].pick).toBe('2.  Opus                   Opus 5.6 · For complex work and everyday tasks')
  })

  it('検索欄の無い画面は、検索欄ありにしない', () => {
    expect(v354('select-model').search).toBe(false)
  })
})

describe('ほかの本物の画面', () => {
  it('テーマ：番号の無い一覧を読み、差分の見本は等幅で残す', () => {
    const screen = v354('theme')
    expect(screen.title).toBe('Theme')
    expect(names(screen)).toEqual([
      'Auto (match terminal)',
      'Dark mode',
      'Light mode',
      'Dark mode (colorblind-friendly)',
      'Light mode (colorblind-friendly)',
      'Dark mode (ANSI colors only)',
      'Light mode (ANSI colors only)',
      'New custom theme…',
    ])
    expect(screen.cursor).toBe(1)
    expect(screen.options[1].current).toBe(true)
    expect(mono(screen)).toContain('console.log("Hello, Claude!");')
    expect(prose(screen)).toContain('Syntax theme: Monokai Extended (ctrl+t to disable)')
    expect(keys(screen)).toEqual(['enter', 'esc'])
  })

  it('会話の再開：2行ずつの項目を読み、下に続きがある印と、折り返した操作の案内を読む', () => {
    const screen = v354('resume')
    expect(screen.title).toBe('Resume session (1 of 26)')
    expect(names(screen)).toEqual([
      'READMEの直し',
      'テストの追加',
      '画面の崩れの調査',
      '設定の見直し',
      'ログの整理',
      '版上げ',
      '依存の更新',
      '名前の変更',
      '入力欄の直し',
    ])
    expect(screen.cursor).toBe(0)
    expect(screen.options[0].detail).toBe('35 seconds ago · main · 92.8MB')
    expect(screen.moreBelow).toBe(true)
    expect(mono(screen)).toContain('type to search')
    expect(keys(screen)).toEqual(['enter', 'space', 'ctrl+a', 'ctrl+b', 'ctrl+w', 'ctrl+r', 'ctrl+e', 'esc'])
    expect(screen.actions.find((action) => action.key === 'ctrl+w')?.label).toBe('全部の作業ツリー')
  })

  it('effort：目盛りと語を段として読み、両端の言葉・Ultracode の切り替え・説明を残す', () => {
    const screen = v354('select-effort')
    expect(screen.title).toBe('Effort')
    expect(screen.options).toEqual([])
    expect(screen.slider).toEqual({
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      current: 1,
      ends: ['Faster', 'Smarter'],
    })
    expect(prose(screen)).toEqual(['The default effort for this model'])
    expect(mono(screen)).toBe('')
    expect(screen.adjust).toBeNull()
    expect(screen.actions.map((action) => [action.key, action.label])).toEqual([
      ['enter', '既定として保存'],
      ['text:s', 'この会話だけで使う'],
      ['tab', 'Ultracode を切り替える（いま off）'],
      ['esc', 'やめる'],
    ])
  })

  it.each([
    ['▲ が無い', '  Effort\n  ──────────\n  low   high'],
    ['語が足りない', '  Effort\n  ─────▲────\n  low'],
    ['知らない右端の文字がある', '  Effort\n  ─────▲────    何か\n  low    high'],
  ])('目盛りが読めない（%s）ときは、文字のまま出す', (_, text) => {
    expect(parseRelayScreen(text).slider).toBeNull()
  })

  it('押せる行は、カーソルのある行と同じ字下げの行。説明・見出し・タブ・検索欄は押せない', () => {
    const pressed = (name: string) => {
      const screen = v354(name)
      return screen.pressable.map((at) => screen.lines[at].trim())
    }
    const config = pressed('settings-config')
    expect(config[0]).toMatch(/^❯ Auto-compact\s+on$/)
    expect(config.some((row) => row.startsWith('Auto-compact window'))).toBe(true)
    expect(config.some((row) => /⚠|credentials|more|Settings|⌕/.test(row))).toBe(false)
    expect(pressed('memory')).toEqual([])
    expect(pressed('permissions')).toEqual(['❯ Add a new rule…'])
    expect(pressed('select-model')).toEqual([])
    expect(pressed('select-effort')).toEqual([])
  })

  it('いまの行の印が2つある画面は、灰色でない方をいまの行と読み、両方の群の行を押せる', () => {
    const text = v354('memory').lines.join('\n')
    const rows = text.split('\n')
    const marks = rows.flatMap((row, at) => (/^\s+❯/.test(row) ? [at] : []))
    expect(marks).toHaveLength(2)
    const colored = (lit: number) =>
      rows.map((row, at) => {
        const cut = row.indexOf('❯')
        if (cut < 0) return [{ t: row }]
        return [{ t: row.slice(0, cut) }, { t: '❯', fg: at === lit ? '153' : '248' }, { t: row.slice(cut + 1) }]
      })
    for (const lit of marks) {
      const screen = parseRelayScreen(text, colored(lit))
      expect(screen.cursorLine).toBe(lit)
      expect(screen.lines).toEqual(rows)
      const pressed = screen.pressable.map((at) => screen.lines[at].trim())
      expect(pressed.some((row) => row.includes('Auto-memory'))).toBe(true)
      expect(pressed.some((row) => row.includes('User instructions'))).toBe(true)
    }
    expect(parseRelayScreen(text, rows.map((row) => [{ t: row, fg: '248' }])).pressable).toEqual([])
  })

  it.each([
    ['settings-config', 'Settings', ['Status', 'Config', 'Usage', 'Stats'], 'Auto-compact window', ['esc']],
    [
      'permissions',
      'Permissions',
      ['Recently blocked', 'Allow', 'Ask', 'Deny', 'Auto mode', 'Workspace'],
      'Add a new rule…',
      ['text:/', 'esc'],
    ],
    ['memory', 'Memory', null, 'User instructions', ['enter', 'esc']],
    ['tasks-empty', 'Background', null, 'No tasks currently running', ['esc']],
  ] as const)('%s：選択肢として読めないので、等幅の文字で残す', (name, title, tabs, inside, actionKeys) => {
    const screen = v354(name)
    expect(screen.title).toBe(title)
    expect(screen.tabs).toEqual(tabs)
    expect(screen.options).toEqual([])
    expect(mono(screen)).toContain(inside)
    expect(keys(screen)).toEqual(actionKeys)
  })

  it('permissions の左右は、タブの切り替えとして出す', () => {
    expect(v354('permissions').adjust).toEqual({ label: 'タブを切り替え' })
    expect(v354('settings-config').adjust).toBeNull()
    expect(v354('settings-config').movement).toEqual(['↓ で移動', '↑ でタブを切り替え'])
  })
})

describe('ほかの版・合成の画面', () => {
  it('権限確認：区切り線の前の跡を分けて、番号の選択肢と操作を読む', () => {
    const screen = parseRelayScreen(fixture('v2.1.232/screens/permission.txt'))
    expect(screen.title).toBe('Create file')
    expect(names(screen)).toEqual(['Yes', 'Yes, allow all edits during this session (shift+tab)', 'No'])
    expect(screen.cursor).toBe(0)
    expect(keys(screen)).toEqual(['tab', 'esc'])
    expect(screen.history).not.toBeNull()
    expect(prose(screen)).toContain('Do you want to create report.txt?')
  })

  it('コマンドの許可：字下げしたコマンドと説明は、つなげずに画面の行のまま出す', () => {
    const text = [
      '● 古いビルドを片付けます。',
      '─'.repeat(100),
      ' Bash command',
      '',
      '   rm -rf /tmp/old-build',
      '   Remove the old build folder',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      '',
      ' tab to amend · esc to cancel',
    ].join('\n')
    const screen = parseRelayScreen(text)
    expect(screen.title).toBe('Bash command')
    expect(prose(screen)).toEqual(['Do you want to proceed?'])
    const [command] = screen.before.filter((block) => block.kind === 'mono')
    expect(screen.lines.slice(command.start, command.end).map((line) => line.trim())).toEqual([
      'rm -rf /tmp/old-build',
      'Remove the old build folder',
    ])
    expect(names(screen)).toEqual(['Yes', 'No'])
  })

  it('複数選択：四角の印の一覧として読む', () => {
    const screen = parseRelayScreen(fixture('v2.1.232/screens/multi-select.txt'))
    expect(screen.title).toBe('2 new MCP servers found in this project')
    expect(screen.checkbox).toBe(true)
    expect(screen.options.map((option) => [option.name, option.checked])).toEqual([
      ['probe-alpha', true],
      ['probe-beta', true],
    ])
    expect(screen.options[0].pick).toBe('[✔] probe-alpha')
    expect(keys(screen)).toEqual(['enter', 'space', 'esc'])
  })

  it('質問：折り返した説明と、区切り線の下の項目まで読む', () => {
    const screen = parseRelayScreen(fixture('synthetic/screens/ask-user-question.txt'))
    expect(screen.title).toBe('15秒おきの確認を、どうやって行いますか？（3分30秒で14回になります）')
    expect(screen.options.map((option) => option.number)).toEqual([1, 2, 3, 4])
    expect(screen.options[0].detail).toContain('ログイン用のタブが遷移する')
    expect(screen.options[3].name).toBe('Chat about this')
    expect(keys(screen)).toEqual(['enter', 'esc'])
  })

  it.each(['bypass-notice-no-first', 'trust-no-first'])('%s：字下げの無いカーソルの2択を読む', (name) => {
    const screen = parseRelayScreen(fixture(`synthetic/screens/${name}.txt`))
    expect(screen.options).toHaveLength(2)
    expect(screen.cursor).toBe(0)
    expect(keys(screen)).toEqual(['enter', 'esc'])
  })

  it('巻き戻し：番号の無い長い一覧を2行ずつ読み、上下の件数を読む', () => {
    const screen = parseRelayScreen(fixture('v2.1.353/screens/rewind-menu-middle.txt'))
    expect(screen.title).toBe('Rewind')
    expect(screen.above).toBe(5)
    expect(screen.below).toBe(9)
    expect(screen.options.length).toBeGreaterThan(5)
    expect(screen.options[screen.cursor].name).toContain('ExitPlanMode')
    expect(screen.options[screen.cursor].detail).toBe('2 files changed +12 -1')
  })

  it('巻き戻し：1行だけの「いまの状態」があっても、変更の有無は説明として読む', () => {
    for (const name of ['rewind-menu-short', 'rewind-menu-top-current']) {
      const screen = parseRelayScreen(fixture(`v2.1.353/screens/${name}.txt`))
      expect(screen.options.at(-1)?.name).toBe('(current)')
      expect(screen.cursor).toBe(screen.options.length - 1)
      expect(screen.options.map((option) => option.name)).not.toContain('No code changes')
      for (const option of screen.options.slice(0, -1)) expect(option.detail).not.toBe('')
    }
  })

  it('入力欄だけの画面や作業の出力は、選択肢にしない', () => {
    expect(parseRelayScreen(fixture('synthetic/screens/held-peer-notice.txt')).options).toEqual([])
  })
})

describe('空・壊れた文字', () => {
  it.each(['', '\n\n', '   ', '❯', '▔▔▔▔▔▔▔▔▔▔▔▔', '\u0000\ud800 ❯ \u001b[31m', 'x'.repeat(5000)])(
    '%j でも落ちない',
    (text) => {
      const screen = parseRelayScreen(text)
      expect(screen.options).toEqual([])
      expect(screen.cursor).toBe(-1)
    },
  )

  it('番号の一覧はカーソルが無くても読み、ばらばらの番号は読まない', () => {
    expect(parseRelayScreen('  1) 続ける\n  2) やめる').options).toHaveLength(2)
    expect(parseRelayScreen('  ❯ [1] 続ける').options).toHaveLength(1)
    expect(parseRelayScreen(' ファイル v1.2.3\n 1.5秒\n 12. 何か').options).toEqual([])
    expect(hasNumberedOptions('1. 確認\n2. 修正\nRewind\n ❯ 12:34 発言\n   13:00 別')).toBe(false)
    expect(hasNumberedOptions('  Trust?\n  › 1. Yes\n    2. No')).toBe(true)
  })

  it('字下げの無い > の行は、入力として扱う', () => {
    const screen = parseRelayScreen('  Pick one\n    1. Yes\n    2. No\n> 入力中の文')
    expect(screen.cursor).toBe(-1)
    expect(screen.options).toHaveLength(2)
  })
})

describe('本物の画面で足した読み取り', () => {
  it('行頭の印（前に打ったコマンドの跡）は、いまの行の印に数えない', () => {
    const screen = parseRelayScreen('❯ /model\n  Menu\n\n  ❯ one\n    two\n\n  Enter to select · Esc to close')
    expect([...screen.options.map((one) => one.name), ...screen.pressable.map((at) => screen.lines[at].trim())]).toContain('two')
  })

  it('印の付いた行が並ぶ一覧（mcp）は、空行をまたいで印の行だけを押せる', () => {
    const screen = v354('mcp')
    expect(screen.title).toBe('MCP servers')
    expect(screen.cursorLine).toBeGreaterThan(0)
    expect(screen.pressable.map((at) => screen.lines[at].trim().split(/\s+/u).slice(0, 3).join(' '))).toEqual([
      expect.stringContaining('sample-diagram'),
      expect.stringContaining('sample-workspace'),
      expect.stringContaining('claude.ai Sample'),
      expect.stringContaining('sample-gui'),
      expect.stringContaining('other-mcp'),
      expect.stringContaining('plugin:sample-a'),
      expect.stringContaining('plugin:sample-b'),
    ])
    expect(screen.scrolls).toBe(false)
  })

  it.each([
    ['clear', 'Esc to clear', '検索を消す'],
    ['toggle', 'Space to toggle', '切り替える'],
    ['exit', 'Esc to exit', '終わる'],
  ])('案内の %s を日本語にする', (_, footer, label) => {
    const screen = parseRelayScreen(`  Settings\n\n  ❯ Theme\n\n  ${footer}`)
    expect(screen.actions.map((action) => action.label)).toContain(label)
  })

  it('探す案内は、押す操作ではなく日本語の説明にする', () => {
    const screen = parseRelayScreen('  Settings\n\n  ❯ Theme\n\n  Type to search · Esc to close')
    expect(screen.movement).toContain('文字を打つと探せる')
  })

  it('カーソルも上下の案内も無い画面は、台の中を送る。上下の案内があれば端末へ送る', () => {
    expect(parseRelayScreen('  Settings  Status  Config\n\n  Version: 1\n\n  ←/→ to switch · Esc to close').scrolls).toBe(true)
    expect(parseRelayScreen('  Stats\n\n  Total: 1\n\n  ↑/↓ to scroll · Esc to close').scrolls).toBe(false)
  })
})

describe('見出しに焦点がある窓・閉じる Enter', () => {
  const screen = (path: string) => parseRelayScreen(fixture(path))

  it.each([
    ['v2.1.354/screens/settings-config.txt', true],
    ['v2.1.354/screens/permissions.txt', true],
    ['v2.1.358/screens/permissions-heading.txt', true],
    ['v2.1.358/screens/sandbox.txt', true],
    ['v2.1.358/screens/permissions-list.txt', false],
    ['v2.1.358/screens/sandbox-list.txt', false],
    ['v2.1.358/screens/settings-config-toggle.txt', false],
    ['v2.1.358/screens/settings-config-open.txt', false],
    ['v2.1.354/screens/mcp.txt', false],
    ['v2.1.354/screens/select-model.txt', false],
  ])('%s の見出しの焦点は %s', (path, heading) => {
    expect(screen(path).heading).toBe(heading)
  })

  it.each([
    ['v2.1.354/screens/select-model.txt', true],
    ['v2.1.354/screens/select-effort.txt', true],
    ['v2.1.354/screens/theme.txt', true],
    ['v2.1.354/screens/resume.txt', true],
    ['v2.1.353/screens/rewind-options-edit.txt', true],
    ['v2.1.358/screens/settings-auto-compact-window.txt', false],
    ['v2.1.358/screens/trust-folder.txt', true],
    ['v2.1.232/screens/multi-select.txt', true],
    ['v2.1.353/screens/rewind-menu-short.txt', false],
    ['v2.1.354/screens/mcp.txt', false],
    ['v2.1.354/screens/memory.txt', false],
    ['v2.1.354/screens/settings-config.txt', false],
    ['v2.1.358/screens/settings-config-open.txt', false],
    ['v2.1.358/screens/permissions-list.txt', false],
    ['v2.1.358/screens/sandbox-list.txt', false],
    ['v2.1.358/screens/vscode-welcome.txt', false],
    ['v2.1.358/screens/plugin-discover.txt', false],
    ['v2.1.358/screens/export.txt', false],
    ['v2.1.358/screens/hooks.txt', false],
    ['v2.1.358/screens/add-dir.txt', false],
  ])('%s の Enter で窓が終わるのは %s', (path, ends) => {
    expect(enterEnds(screen(path))).toBe(ends)
  })

  it('値の列がある窓を見分ける', () => {
    expect(screen('v2.1.358/screens/settings-config-toggle.txt').valued).toBe(true)
    expect(screen('v2.1.354/screens/settings-config.txt').valued).toBe(true)
    expect(screen('v2.1.358/screens/permissions-list.txt').valued).toBe(false)
    expect(screen('v2.1.358/screens/sandbox-list.txt').valued).toBe(false)
    expect(screen('v2.1.358/screens/settings-auto-compact-window.txt').valued).toBe(false)
  })
})
