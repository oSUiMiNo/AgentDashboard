import {
  MODELS,
  aliasForCurrent,
  modelChoices,
  modelInfo,
  modelLabel,
  modelOptionLabel,
  pickerDisplayName,
  runningModelName,
  withoutFamilyVersion,
  type ModelAliasSeen,
  type ModelCatalogEntry,
} from './models'

describe('モデルの別名表', () => {
  it('表の全別名が値から引ける', () => {
    for (const entry of MODELS) {
      expect(modelInfo(entry.value)).toBe(entry)
    }
  })

  it('表に無いモデルでも落ちずにそのまま表示する', () => {
    // モデルは権限モードよりずっと頻繁に増える。union 型にしなかった理由そのもの。
    // 利用者が端末で直接フルIDを打つ場面も、ここを通る
    const info = modelInfo('claude-opus-4-6')
    expect(info.label).toBe('claude-opus-4-6')
    expect(info.description).not.toBe('')
    expect(modelLabel('claude-opus-4-6')).toBe('claude-opus-4-6')
  })

  it('表に版番号が書かれていない', () => {
    // 別名の解決先はプロバイダで変わるので、1つの表に正しい版番号は書けない
    // （設計§3）。版番号は必ず実測から来る
    const text = MODELS.map((entry) => `${entry.label} ${entry.description}`).join(' ')
    expect(text).not.toMatch(/(Opus|Sonnet|Haiku|Fable|Mythos)\s*\d/)
  })

  it('default はモデル名ではなく指定を消す値として説明される', () => {
    expect(modelInfo('default').description).toContain('既定')
  })
})

describe('表示用に系統名から版番号を落とす', () => {
  it.each([
    ['Opus 5.5', 'Opus'],
    ['Opus 5.5 (1M context)', 'Opus (1M context)'],
    ['Fable 5.2', 'Fable'],
    ['Sonnet 5.5', 'Sonnet'],
    ['Haiku 4.5', 'Haiku'],
    ['Mythos 5.2', 'Mythos'],
    ['fAbLe 5.2 (1M context)', 'fAbLe (1M context)'],
  ])('%s を %s にする', (name, expected) => {
    expect(withoutFamilyVersion(name)).toBe(expected)
  })

  it.each(['GPT-6.2-Sol', 'claude-opus-4-6', 'Unknown Model 5.5'])(
    '%s はそのまま返す',
    (name) => {
      expect(withoutFamilyVersion(name)).toBe(name)
    },
  )
})

describe('いま動いているモデルの表示', () => {
  it('CLI がくれた表示名を優先する', () => {
    // 版番号を持っているのは表示名だけ。値のほうを出すと「Opus 5」ではなく
    // 「claude-opus-5」になってしまう
    expect(modelLabel('claude-opus-5', 'Opus 5')).toBe('Opus 5')
  })

  it('表示名が無ければ値そのものを出す', () => {
    expect(modelLabel('claude-opus-5', null)).toBe('claude-opus-5')
  })

  it('まだ名乗っていないときは「不明」と出す', () => {
    // 空欄にすると「モデルが無い」と読めてしまう
    expect(modelLabel(null, null)).toBe('不明')
  })
})

describe('選択肢に出す名前', () => {
  const seen: ModelAliasSeen[] = [
    { alias: 'opus', id: 'claude-opus-5', display_name: 'Opus 5' },
  ]
  const catalog: ModelCatalogEntry[] = [
    { id: 'claude-opus-4-6', family: 'opus', display_name: 'Opus 4.6' },
    { id: 'claude-opus-5', family: 'opus', display_name: 'Opus 5' },
    { id: 'claude-sonnet-4-6', family: 'sonnet', display_name: 'Sonnet 4.6' },
    { id: 'claude-sonnet-5', family: 'sonnet', display_name: 'Sonnet 5' },
    { id: 'claude-3-5-haiku', family: 'haiku', display_name: 'Haiku 3.5' },
    { id: 'claude-haiku-4-5', family: 'haiku', display_name: 'Haiku 4.5' },
  ]

  it('実測があればそれをそのまま出す', () => {
    expect(modelOptionLabel('opus', seen, catalog)).toBe('Opus 5')
  })

  it('実測が無くても対応表から版番号を出せる', () => {
    // **一度も選んでいない別名にも版番号が出る**（設計§13）。
    // 対応表は CLI 自身から取り出したもので、こちらの表には版番号を持たない
    expect(modelOptionLabel('sonnet', [], catalog)).toBe('Sonnet 5')
    expect(modelOptionLabel('haiku', [], catalog)).toBe('Haiku 4.5')
  })

  it('系統でいちばん新しいものを選ぶ', () => {
    // 並び順ではなく数字で比べる。`claude-3-5-haiku` と `claude-haiku-4-5` のように
    // 桁の並びが違う古い形式が混ざっている
    expect(modelOptionLabel('opus', [], catalog)).toBe('Opus 5')
    expect(modelOptionLabel('haiku', [], catalog)).toBe('Haiku 4.5')
  })

  it('実測は対応表より優先される', () => {
    // 対応表は「別名＝系統の最新」という推測。組織の設定で候補が絞られていれば外れる
    const measured: ModelAliasSeen[] = [
      { alias: 'opus', id: 'claude-opus-4-6', display_name: 'Opus 4.6' },
    ]
    expect(modelOptionLabel('opus', measured, catalog)).toBe('Opus 4.6')
  })

  it('何も分からなければ表のラベルを出す', () => {
    expect(modelOptionLabel('sonnet', [], [])).toBe('Sonnet')
  })

  it('解決先が状況で変わる別名には版番号を出さない', () => {
    // `既定` は特定のモデルを指さないので、実測が出ても置き換えない
    const meta: ModelAliasSeen[] = [
      { alias: 'default', id: 'claude-opus-5', display_name: 'Opus 5' },
    ]
    expect(modelOptionLabel('default', meta, catalog)).toBe('既定')
  })
})

describe('モデル欄に出す名前', () => {
  const choices = modelChoices([], [], {
    options: [
      { model: 'deepseek', label: 'DeepSeek' },
      { model: 'sol', label: 'Sol' },
      { model: 'claude', label: 'Claude' },
    ],
  })
  const seen: ModelAliasSeen[] = [
    {
      alias: 'deepseek',
      id: 'deepseek-v4.1-flash',
      display_name: 'deepseek-v4.1-flash',
    },
  ]

  it('版番号を含む表示名から、系統名と残りを保つ', () => {
    expect(pickerDisplayName('claude-opus-5-5', 'Opus 5.5', [], choices)).toBe(
      'Opus',
    )
  })

  it('表示名が無いとき、実測した別名から設定の名前を引く', () => {
    expect(
      pickerDisplayName('deepseek-v4.1-flash', null, seen, choices),
    ).toBe('DeepSeek')
  })

  it('表示名がフルIDなら、実測した別名から設定の名前を引く', () => {
    expect(
      pickerDisplayName(
        'deepseek-v4.1-flash',
        'deepseek-v4.1-flash',
        seen,
        choices,
      ),
    ).toBe('DeepSeek')
  })

  it('別名の文字がID内にあっても、語として一致しなければ引かない', () => {
    expect(pickerDisplayName('gpt-console-6', null, [], choices)).toBe(
      'gpt-console-6',
    )
  })

  it('一致する別名がないモデルIDは、そのまま表示する', () => {
    expect(pickerDisplayName('vendor-model-x', null, [], choices)).toBe(
      'vendor-model-x',
    )
  })

  it('複数の語が一致したら、最も長い別名の名前を使う', () => {
    expect(pickerDisplayName('claude-opus-5-5', null, [], choices)).toBe(
      'Claude',
    )
  })

  it('切替中の別名そのものから設定の名前を引く', () => {
    expect(pickerDisplayName('deepseek', null, [], choices)).toBe('DeepSeek')
  })
})

describe('選択欄に並べる行', () => {
  it('組み込みの並びは CLI の /model と同じで、既定が先頭', () => {
    // 実物のピッカーは「既定 → Opus → Fable → Sonnet → Haiku」の順。
    // ここがずれると、画面と CLI で同じものが違う位置に出る
    const choices = modelChoices([], [])
    expect(choices.map((choice) => choice.value)).toEqual([
      'default',
      'opus',
      'fable',
      'sonnet',
      'haiku',
    ])
  })

  it('設定 modelPicker の行が、組み込みの後ろへ設定の順で続く', () => {
    const choices = modelChoices([], [], {
      options: [
        { model: 'sol', label: 'Sol', description: 'GPT の速いモデル' },
        { model: 'astra', label: 'Astra', description: 'GPT の上位' },
        { model: 'luna' },
      ],
    })

    expect(choices.map((choice) => choice.value)).toEqual([
      'default',
      'opus',
      'fable',
      'sonnet',
      'haiku',
      'sol',
      'astra',
      'luna',
    ])
    // 名前と説明は設定の行をそのまま使う（CLI のピッカーと同じ文字になる）
    expect(choices[5]).toMatchObject({
      value: 'sol',
      label: 'Sol',
      description: 'GPT の速いモデル',
    })
    // 名前が無ければ値で見せる
    expect(choices[7].label).toBe('luna')
  })

  it('値が組み込みと同じ行は二重に並べない', () => {
    const choices = modelChoices([], [], {
      options: [{ model: 'opus', label: 'Opus（設定）' }],
    })
    expect(choices.filter((choice) => choice.value === 'opus')).toHaveLength(1)
  })

  it('replaceBuiltInOptions が true でも、既定は残り、設定の行が続く', () => {
    // CLI（v2.1.346）の実測に合わせる。置換ありでも `既定`（指定を消して
    // アカウントの既定へ戻す）は消えない
    const choices = modelChoices([], [], {
      replaceBuiltInOptions: true,
      options: [{ model: 'sol', label: 'Sol' }],
    })
    expect(choices.map((choice) => choice.value)).toEqual(['default', 'sol'])
  })

  it('replaceBuiltInOptions が true でも、行が空なら組み込みの5行へ戻る', () => {
    // 空の設定でモデルを選べなくなると、CLI と食い違う
    for (const options of [[], undefined]) {
      const choices = modelChoices([], [], {
        replaceBuiltInOptions: true,
        options,
      })
      expect(choices.map((choice) => choice.value)).toEqual([
        'default',
        'opus',
        'fable',
        'sonnet',
        'haiku',
      ])
    }
  })

  const 今の版: ModelCatalogEntry[] = [
    { id: 'claude-opus-5-6', family: 'opus', display_name: 'Opus 5.6' },
    { id: 'claude-haiku-5-5', family: 'haiku', display_name: 'Haiku 5.5' },
  ]
  const 説明 = (value: string) =>
    MODELS.find((entry) => entry.value === value)!.description

  it('組み込みの行の説明は、CLI が答えた版が先頭に付く', () => {
    const choices = modelChoices([], 今の版, {
      options: [{ model: 'sol', label: 'Sol', description: 'GPT-6.3 · 速い' }],
    })
    const of = (value: string) =>
      choices.find((choice) => choice.value === value)!.description

    expect(of('opus')).toBe(`Opus 5.6 · ${説明('opus')}`)
    expect(of('haiku')).toBe(`Haiku 5.5 · ${説明('haiku')}`)
    // 版を聞けていない系統・特定のモデルを指さない行・設定の行はそのまま
    expect(of('sonnet')).toBe(説明('sonnet'))
    expect(of('default')).toBe(説明('default'))
    expect(of('sol')).toBe('GPT-6.3 · 速い')
  })

  it('覚えていた実測が古い版でも、説明には出さない', () => {
    const 古い実測: ModelAliasSeen[] = [
      { alias: 'opus', id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      { alias: 'sonnet', id: 'claude-sonnet-5', display_name: 'Sonnet 5' },
    ]
    const choices = modelChoices(古い実測, 今の版)
    const of = (value: string) =>
      choices.find((choice) => choice.value === value)!.description

    expect(of('opus')).toBe(`Opus 5.6 · ${説明('opus')}`)
    expect(of('sonnet')).toBe(説明('sonnet'))
  })

  it('通称を作れない id は説明にだけ出し、項目名にはしない', () => {
    const choices = modelChoices(
      [],
      [{ id: 'gateway-opus', family: 'opus', display_name: 'gateway-opus' }],
    )
    const opus = choices.find((choice) => choice.value === 'opus')!

    expect(opus.label).toBe('Opus')
    expect(opus.description).toBe(`gateway-opus · ${説明('opus')}`)
  })

  it('設定が無い・壊れているときは組み込みだけで並べる', () => {
    expect(modelChoices([], [], null).map((choice) => choice.value)).toContain(
      'opus',
    )
    expect(modelChoices([], [], {}).map((choice) => choice.value)).toContain(
      'opus',
    )
  })
})

describe('いま動いているモデルに対応する別名', () => {
  const seen: ModelAliasSeen[] = [
    { alias: 'opus', id: 'claude-opus-5', display_name: 'Opus 5' },
    { alias: 'default', id: 'claude-fable-5', display_name: 'Fable 5' },
  ]

  it('実測から引ける', () => {
    expect(aliasForCurrent('claude-opus-5', seen)).toBe('opus')
  })

  it('覚えていなければ引けない', () => {
    expect(aliasForCurrent('claude-haiku-4-5', seen)).toBeNull()
    expect(aliasForCurrent(null, seen)).toBeNull()
  })

  it('モデル1つを指さない別名は候補にしない', () => {
    // `既定` は同じモデルへ解決されうるので、どちらを指すのか決められない
    expect(aliasForCurrent('claude-fable-5', seen)).toBeNull()
  })

  it('設定の行の別名も引ける', () => {
    // 組み込みに無い値でも、選択肢に並んでいるなら印を付けてよい
    const choices = modelChoices([], [], {
      options: [{ model: 'sol', label: 'Sol' }],
    })
    const measured: ModelAliasSeen[] = [
      { alias: 'sol', id: 'gpt-6.2-sol', display_name: 'Sol' },
    ]
    expect(aliasForCurrent('gpt-6.2-sol', measured, choices)).toBe('sol')
  })
})

describe('いま動いているモデルの名前（版つき）', () => {
  const 表 = {
    catalog: [{ id: 'claude-opus-5-6', family: 'opus', display_name: 'Opus 5.6' }],
    picker: {
      options: [
        { model: 'astra', label: 'Astra', description: 'GPT-6.3-Astra · 説明 · auto-sync' },
        { model: 'deepseek', label: 'DeepSeek', description: 'DeepSeek V4.1 Flash 1214 · auto-sync' },
        { model: 'plain', label: 'Plain', description: '版の書いていない説明' },
      ],
    },
  }

  it('CLI が版つきで名乗ったら、括弧の補足だけ落としてそのまま出す', () => {
    expect(runningModelName('claude-opus-5-6', 'Opus 5.6', 表)).toBe('Opus 5.6')
    expect(runningModelName('claude-opus-5-6[1m]', 'Opus 5.6 (1M context)', 表)).toBe('Opus 5.6')
  })

  it('名乗りが無ければ、対応表と id の形から版まで読む', () => {
    expect(runningModelName('claude-opus-5-6', null, 表)).toBe('Opus 5.6')
    expect(runningModelName('claude-haiku-4-5-20251001', null, 表)).toBe('Haiku 4.5')
    expect(runningModelName('claude-sonnet-5', null, 表)).toBe('Sonnet 5')
    expect(runningModelName('gpt-6.3-astra', null, 表)).toBe('GPT-6.3 Astra')
  })

  it('別名だけの名乗りは、設定の説明の先頭に在る版を使う', () => {
    expect(runningModelName('astra', 'astra', 表)).toBe('GPT-6.3 Astra')
    expect(runningModelName('astra', 'Astra', 表)).toBe('GPT-6.3 Astra')
    expect(runningModelName('deepseek', null, 表)).toBe('DeepSeek V4.1 Flash 1214')
  })

  it('版がどこにも無ければ名前だけ、手がかりが無ければ id をそのまま出す', () => {
    expect(runningModelName('plain', null, 表)).toBe('Plain')
    expect(runningModelName('some-new-model', null, 表)).toBe('some-new-model')
    expect(runningModelName(null, null, 表)).toBe('不明')
  })
})
