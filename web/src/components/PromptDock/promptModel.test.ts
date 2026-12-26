import { describe, expect, it } from 'vitest'
import {
  EMPTY_DRAFT,
  buildQuestionAnswers,
  cardHead,
  displayToolName,
  draftValues,
  isAnswered,
  parseQuestions,
  permissionBody,
  suggestionView,
} from './promptModel'

const item = (multiSelect: boolean) => ({
  question: 'Q',
  header: 'H',
  multiSelect,
  options: [
    { label: 'a', description: '' },
    { label: 'b', description: '' },
    { label: 'c', description: '' },
  ],
})

describe('質問の読み取り', () => {
  it('壊れた入力でも落ちず、読める分だけ返す', () => {
    expect(parseQuestions(null)).toEqual([])
    expect(parseQuestions({ questions: 3 })).toEqual([])
    expect(parseQuestions({ questions: [{ header: 'x' }, { question: 'Q', options: 'z' }] })).toEqual([
      { question: 'Q', header: '', multiSelect: false, options: [] },
    ])
  })

  it('options[].preview は読まない', () => {
    const [first] = parseQuestions({
      questions: [
        { question: 'Q', options: [{ label: 'a', description: 'd', preview: '<b>x</b>' }] },
      ],
    })
    expect(first.options[0]).toEqual({ label: 'a', description: 'd' })
  })
})

describe('下書きから答えを作る', () => {
  it('未選択は未回答、選べば回答済み', () => {
    expect(isAnswered(item(false), EMPTY_DRAFT)).toBe(false)
    expect(isAnswered(item(false), { ...EMPTY_DRAFT, picked: ['a'] })).toBe(true)
  })

  it('自由入力を選んでも空文字なら未回答', () => {
    expect(isAnswered(item(false), { picked: [], otherOn: true, otherText: '  ' })).toBe(false)
    expect(isAnswered(item(false), { picked: [], otherOn: true, otherText: 'x' })).toBe(true)
  })

  it('複数選択は選択肢の順に並び、自由入力が最後に付く', () => {
    expect(
      draftValues(item(true), { picked: ['c', 'a'], otherOn: true, otherText: 'zzz' }),
    ).toEqual(['a', 'c', 'zzz'])
  })

  it('単一選択で自由入力を選んだら、それだけが答えになる', () => {
    expect(draftValues(item(false), { picked: ['a'], otherOn: true, otherText: 'zzz' })).toEqual([
      'zzz',
    ])
  })

  it('answers は質問の順に、質問文と値の組で出る', () => {
    expect(
      buildQuestionAnswers([item(false), item(true)], [
        { ...EMPTY_DRAFT, picked: ['b'] },
        { ...EMPTY_DRAFT, picked: ['a', 'b'] },
      ]),
    ).toEqual([
      { question: 'Q', values: ['b'] },
      { question: 'Q', values: ['a', 'b'] },
    ])
  })
})

describe('権限確認の本文', () => {
  it('Bash は命令をそのまま', () => {
    expect(permissionBody('Bash', { command: 'ls\npwd', description: 'd' })).toMatchObject({
      kind: 'command',
      command: 'ls\npwd',
    })
  })

  it('Write は差分に、WebFetch は URL に、それ以外は JSON になる', () => {
    expect(
      permissionBody('Write', { file_path: '/a.txt', content: 'hi' }).kind,
    ).toBe('write')
    expect(
      permissionBody('Edit', { file_path: '/a.txt', old_string: 'a', new_string: 'b' }).kind,
    ).toBe('diff')
    expect(permissionBody('WebFetch', { url: 'https://x.test' }).kind).toBe('url')
    expect(permissionBody('Foo', { a: 1 })).toMatchObject({ kind: 'args' })
    expect(permissionBody('Foo', null)).toMatchObject({ kind: 'json' })
  })

  it('MultiEdit は、編集ごとに独立した差分になり、編集ごとの replace_all を持つ', () => {
    const body = permissionBody('MultiEdit', {
      file_path: '/a.ts',
      edits: [
        { old_string: 'const a = 1', new_string: 'const a = 2' },
        { old_string: 'updateA()', new_string: 'updateB()', replace_all: true },
      ],
    })
    if (body.kind !== 'diff') {
      throw new Error(`diff のはずが ${body.kind}`)
    }
    expect(body.edits).toHaveLength(2)
    expect(body.edits.map((edit) => edit.replaceAll)).toEqual([false, true])
    expect(body.edits.map((edit) => edit.source.hunks.length)).toEqual([1, 1])
    expect(body.edits[1].source.hunks[0].changes.map((change) => change.content)).toEqual([
      'updateA()',
      'updateB()',
    ])
    expect(body.extras).toEqual([])
  })

  it('Edit は1つの差分で、トップの replace_all を持つ', () => {
    const body = permissionBody('Edit', {
      file_path: '/a.ts',
      old_string: 'a',
      new_string: 'b',
      replace_all: true,
    })
    expect(body).toMatchObject({ kind: 'diff', edits: [{ replaceAll: true }] })
  })

  it('MultiEdit の編集に読めないものが1つでもあれば、全部の引数の表示へ落とす', () => {
    const body = permissionBody('MultiEdit', {
      file_path: '/a.ts',
      edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c' }],
    })
    expect(body.kind).toBe('args')
  })

  it('url や command を持っても、道具が分かっていなければ専用の見せ方にしない', () => {
    expect(permissionBody('mcp__s__r', { url: 'https://x.test', method: 'POST' }).kind).toBe('args')
    expect(permissionBody('mcp__s__r', { command: 'ls', cwd: '/' }).kind).toBe('args')
  })

  it('専用の見せ方で見せていない引数は extras に残る', () => {
    const body = permissionBody('Bash', { command: 'ls', description: 'd', timeout: 5 })
    expect(body).toMatchObject({ kind: 'command', extras: [{ name: 'timeout', text: '5' }] })
  })

  it('MCP のツール名は「サーバ › ツール」に直す', () => {
    expect(displayToolName('mcp__srv__do_it')).toBe('srv › do_it')
    expect(displayToolName('Bash')).toBe('Bash')
  })
})

describe('許可の候補の言い方', () => {
  it('命令の決まりは、範囲を上の行に言い切り、下の行は対象だけにする', () => {
    const view = suggestionView({
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
      behavior: 'allow',
      destination: 'session',
    })
    expect(view).toEqual({ label: 'このセッションの間は聞かない', code: 'npm test', tail: 'で始まる命令' })
  })

  it('保存先ごとに範囲の言葉を変え、分からなければ「次から聞かない」', () => {
    const label = (destination?: string) =>
      suggestionView({ type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination }).label
    expect(label('localSettings')).toBe('この PJT ではもう聞かない')
    expect(label('projectSettings')).toBe('この PJT ではもう聞かない')
    expect(label('userSettings')).toBe('この PC ではもう聞かない')
    expect(label()).toBe('次から聞かない')
  })

  it('毎回聞く候補は、「聞かない」と逆の意味にならない言い方にする', () => {
    const label = (destination?: string) =>
      suggestionView({ type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'ask', destination }).label
    expect(label('session')).toBe('このセッションの間は毎回聞く')
    expect(label('localSettings')).toBe('この PJT では毎回聞く')
    expect(label('projectSettings')).toBe('この PJT では毎回聞く')
    expect(label('userSettings')).toBe('この PC では毎回聞く')
    expect(label('cliArg')).toBe('この起動の間は毎回聞く')
    expect(label()).toBe('次から毎回聞く')
  })

  it('権限モードを変える候補は、モードの綴りでなく画面の表示名で見せ、範囲は下の行', () => {
    expect(suggestionView({ type: 'setMode', mode: 'acceptEdits', destination: 'session' })).toEqual({
      label: '書き換えを自動で許可',
      code: null,
      tail: 'このセッションの間',
    })
    expect(suggestionView({ type: 'setMode', mode: 'futureMode', destination: 'session' }).label).toBe(
      '権限モードを「futureMode」にして許可',
    )
  })

  it('どの候補の言い方にも、括弧の補足を入れない', () => {
    const views = ['session', 'localSettings', 'projectSettings', 'userSettings', 'cliArg'].flatMap((destination) => [
      suggestionView({ type: 'addRules', rules: [{ toolName: 'Write', ruleContent: 'a/**' }], destination }),
      suggestionView({ type: 'setMode', mode: 'acceptEdits', destination }),
      suggestionView({ type: 'addDirectories', directories: ['/srv/data'], destination }),
    ])
    for (const view of views) expect(`${view.label}${view.code ?? ''}${view.tail ?? ''}`).not.toMatch(/[（）()]/)
  })

  it('知らない形は JSON の要約で出し、落ちない', () => {
    const view = suggestionView({ type: 'somethingNew', x: 1 })
    expect(view.label).toBe('候補のとおりに許可')
    expect(view.code).toContain('somethingNew')
  })
})

describe('説明の無い命令の見出し', () => {
  const title = (command: string) =>
    cardHead({ request_id: 'r', kind: 'permission', tool_name: 'Bash', tool_input: { command }, suggestions: [], requested_at: 1 }).title

  it('先頭の記号と引用符を外して実行ファイルの名前を出し、取れなければ決まった言い方にする', () => {
    expect(title('(cd /x && ls)')).toBe('cd を実行する')
    expect(title('"my tool" --x')).toBe('my tool を実行する')
    expect(title('"my')).toBe('コマンドを実行する')
    expect(title('[ -f a ] && echo ok')).toBe('コマンドを実行する')
    expect(title('npm run build')).toBe('npm を実行する')
  })
})
