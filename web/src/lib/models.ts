/**
 * 切り替え先として選べるモデルの別名表（設計§3）。
 *
 * `PERMISSION_MODES`（`protocol.ts`）と同じ「**サービスごとの表**」の形にしてある。
 * 将来 codex 等を対象に足すときは、同じ形の表をもう1つ持てばよい。
 *
 * # このファイルを単独にしている理由
 *
 * 表を他の関心事と混ぜないため。設計§8 は「別名が増えたときの追随を自己修復に
 * 担わせる」を検討していて、そのときの修復範囲を**このファイル1つ**に限れるように
 * してある（追随そのものは設計§12 の判断で今回は見送り）。
 *
 * # 表に版番号を書いてはいけない
 *
 * ここに「Opus 5」と書くと2つの意味で壊れる。
 *
 * 1. **古びる。** モデルは定期的に更新される
 * 2. **環境によって違う。** 別名の解決先はプロバイダで変わる（`opus` は Anthropic API
 *    なら Opus 5、Microsoft Foundry なら Opus 4.6）。1つの表に正しい版番号は書けない
 *
 * 版番号は表からではなく CLI から来る。
 *
 * モデル欄では利用者の依頼（2026-12-18）により、選ぶ一覧の項目名に版番号を出さない。版は
 * 組み込みの行の説明の先頭に出す（`Opus 5.6 · …`）。選択時は別名を CLI へ送るため、最新版への
 * 追随は変わらない。**閉じた表示は、いま動いているモデルを版まで出す**（2026-12-28。
 * [`runningModelName`]）。
 *
 * | 何 | どこから |
 * |---|---|
 * | いま動いているモデルの名前 | CLI が `statusLine` でくれる `display_name`（設計§4） |
 * | 組み込みの行の説明の版（`Opus 5.6`） | その PC のセッションホストが CLI へ別名を聞いた答え（設計§13）。**切り替えた結果の覚えは使わない**（次に切り替えるまで前の版のまま） |
 *
 * # 組み込みの後ろに並ぶ行は、CLI と同じ材料から取る
 *
 * CLI の `/model` に並ぶのは、組み込みの別名に、利用者の設定 `~/.claude/settings.json`
 * の `modelPicker` の行を足したもの（`replaceBuiltInOptions` が true なら置き換え）。
 * 画面も同じ材料で並べる（[`modelChoices`]）。**行の追加・並べ替え・名前・説明は
 * 設定が正**で、このファイルは組み込みのぶんだけを持つ。設定の行は `gpt-model_sync`
 * のような仕組みが追随するので、こちらが写し取ると必ず古びる。
 *
 * # 状況で変わる別名には版番号を出さない
 *
 * `default` は**特定のモデル1つを指していない**（「新しいセッションの既定に戻す」）。
 * 実測した1回の結果で置き換えると嘘になるので、説明的なラベルのまま残す。
 * [`ModelInfo.fixed`] がその印で、[`aliasForCurrent`] もこれを見る。
 */

import type { ModelId } from './protocol'

/** 別名1つ分。**版番号は持たない**（このファイル冒頭の理由）。 */
export interface ModelInfo {
  value: ModelId
  label: string
  description: string
  /**
   * 特定のモデル1つを指す別名か。
   *
   * `false` のものは解決先が状況で変わるので、実測した版番号で置き換えてはいけない。
   */
  fixed: boolean
  /**
   * CLI の対応表でいう系統名（設計§13）。
   *
   * ここが埋まっていれば、**まだ一度も選んでいなくても**、CLI がいま答える版を
   * 説明の先頭に出せる（`opus` → `Opus 5.6`）。
   */
  family?: string
}

/**
 * CLI へ別名を聞いた答え1件（設計§13）。`family` が聞いた別名。
 *
 * `opus` → `claude-opus-5-6` / `Opus 5.6`。**こちらが持っている表ではない**ので古びない。
 */
export interface ModelCatalogEntry {
  id: ModelId
  family: string
  display_name: string
}

/**
 * ある別名が、この環境で実際に何に解決されたか。
 *
 * サーバが「切り替えを要求したあと CLI が名乗り直した値」を覚えたもの。
 * **推測では埋めない**ので、一度も選んでいない別名はここに現れない。
 */
export interface ModelAliasSeen {
  /** 送った別名（`opus`） */
  alias: ModelId
  /** CLI が名乗ったフルID（`claude-opus-5`） */
  id: ModelId
  /** CLI が名乗った表示名（`Opus 5`） */
  display_name: string
}

/**
 * 利用者の設定 `~/.claude/settings.json` の `modelPicker` の1行。
 *
 * CLI が `/model` の選択肢に使うのと同じ形。`behavesAs` など、画面が使わないキーは
 * そのまま持っていてよい（解釈しない）。
 */
export interface ModelPickerOption {
  model?: string
  label?: string
  description?: string
}

/** 利用者の設定 `modelPicker` そのもの。 */
export interface ModelPickerSettings {
  options?: ModelPickerOption[]
  /**
   * 組み込みの行を、設定の行で**置き換える**か。
   *
   * false（既定）なら足すだけ、true なら組み込み（`既定` を含む）を出さない。
   * CLI のピッカーの見え方に合わせる。
   */
  replaceBuiltInOptions?: boolean
}

/** 選択欄に並ぶ1行。組み込みと設定の行を同じ形にしたもの。 */
export interface ModelChoice {
  value: ModelId
  label: string
  description: string
  /** 特定のモデル1つを指すか（`default` だけが false）。 */
  fixed: boolean
}

/**
 * 組み込みの別名。**並びは CLI の `/model` の並びに合わせる。**
 *
 * 設定 `modelPicker` の行は、この後ろに続く（[`modelChoices`]）。
 * `default` はモデル名ではなく「指定を消して既定へ戻す」特別な値。
 */
export const MODELS: ModelInfo[] = [
  {
    value: 'default',
    label: '既定',
    description: '指定を消し、新しいセッションの既定（アカウントの既定）に戻す。モデル名ではない',
    fixed: false,
  },
  {
    value: 'opus',
    family: 'opus',
    label: 'Opus',
    description: '複雑な仕事と日常の作業向け',
    fixed: true,
  },
  {
    value: 'fable',
    family: 'fable',
    label: 'Fable',
    description: 'いちばん難しく、長く走らせる作業向けで、最も高性能',
    fixed: true,
  },
  {
    value: 'sonnet',
    family: 'sonnet',
    label: 'Sonnet',
    description: '軽めの作業をいちばん効率よくこなす',
    fixed: true,
  },
  {
    value: 'haiku',
    family: 'haiku',
    label: 'Haiku',
    description: 'すばやい答えにいちばん速い',
    fixed: true,
  },
]

/**
 * 別名の情報を引く。**表に無い値でも落ちない。**
 *
 * 表に無い値が届く場面は3つあり、どれも「知らないから表示できない」で止まっては
 * いけない（設計§3）。
 *
 * - 利用者が端末ペインで直接 `/model claude-opus-4-6` のようにフルIDを打った
 * - 組織の管理者が `availableModels` で候補を絞っている
 * - 新しい別名が出て、まだこの表が追いついていない
 */
export function modelInfo(value: ModelId): ModelInfo {
  const known = MODELS.find((entry) => entry.value === value)
  if (known) {
    return known
  }
  return {
    value,
    label: value,
    description: 'このダッシュボードが知らないモデルです',
    fixed: true,
  }
}

/**
 * いま動いているモデルとして画面に出す文字列。
 *
 * 優先順は **CLI がくれた表示名 → 値そのもの → 「不明」**。`label` を先に使うのは、
 * そちらだけが版番号を持っているため（`claude-opus-5` ではなく `Opus 5` と出したい）。
 *
 * `null` を「不明」と出すのは、**まだ CLI が名乗っていない**という意味であって
 * 「モデルが無い」ではない。空欄にすると、その区別が画面から消える。
 */
export function modelLabel(
  model: ModelId | null,
  label?: string | null,
): string {
  if (label) {
    return label
  }
  return model === null ? '不明' : modelInfo(model).label
}

export function withoutFamilyVersion(name: string): string {
  return name.replace(
    /^(Opus|Fable|Sonnet|Haiku|Mythos)\s+\d+(?:\.\d+)*(?=\s|$)/i,
    '$1',
  )
}

/**
 * その系統でいちばん新しいモデルを、CLI の対応表から引く（設計§13）。
 *
 * 版番号は id から作らない。`claude-haiku-4-5-20251001` のように日付が付くものが
 * あるので、**id を人が読む名前へ変換してはいけない**。並び順の比較にだけ数字を使う。
 */
function newestOfFamily(
  family: string,
  catalog: ModelCatalogEntry[],
): ModelCatalogEntry | undefined {
  const numbers = (id: ModelId) =>
    (id.match(/\d+/g) ?? []).map((part) => Number(part))
  const newer = (a: number[], b: number[]) => {
    for (let at = 0; at < Math.max(a.length, b.length); at += 1) {
      const left = a[at] ?? 0
      const right = b[at] ?? 0
      if (left !== right) {
        return left > right
      }
    }
    return false
  }

  return catalog
    .filter((entry) => entry.family === family)
    .reduce<ModelCatalogEntry | undefined>(
      (best, entry) =>
        best === undefined || newer(numbers(entry.id), numbers(best.id))
          ? entry
          : best,
      undefined,
    )
}

/**
 * 選択肢1つ分の表示。
 *
 * 名前の出どころは3段階で、**確かなものから順に**使う。
 *
 * | 順 | 出どころ | 例 |
 * |---|---|---|
 * | 1 | その別名で切り替えて CLI が名乗った値（実測） | `Opus 5 (1M context)` |
 * | 2 | CLI へ別名を聞いた答え（通称を作れた id のときだけ） | `Opus 5.6` |
 * | 3 | こちらの表のラベル（何も分からないとき） | `Opus` |
 *
 * 実測があるうちはそちらを先に使う（そのセッション群が実際に名乗った値）。
 *
 * [`ModelInfo.fixed`] が `false` の別名（`既定`）はどの段階も使わない。
 * 解決先が状況で変わるので、1つの名前に決めると嘘になる。
 */
export function modelOptionLabel(
  value: ModelId,
  seen: ModelAliasSeen[],
  catalog: ModelCatalogEntry[] = [],
): string {
  const info = modelInfo(value)
  if (!info.fixed) {
    return info.label
  }

  const measured = seen.find((entry) => entry.alias === value)?.display_name
  if (measured) {
    return measured
  }

  if (info.family) {
    const newest = newestOfFamily(info.family, catalog)
    // 通称を作れなかった id（`display_name` が id のまま）を項目名にしない
    if (newest && newest.display_name !== newest.id) {
      return newest.display_name
    }
  }
  return info.label
}

/**
 * 選択欄に並べる行を組み立てる。**CLI の `/model` と同じ材料・同じ順にする。**
 *
 * 1. 組み込みの別名（[`MODELS`]）
 * 2. 利用者の設定 `modelPicker.options` の行（設定の順のまま）
 *
 * `replaceBuiltInOptions` の扱いは CLI の実測に合わせる（v2.1.346 で確認）。
 *
 * | 設定 | CLI の一覧 |
 * |---|---|
 * | 置換あり・行あり | `既定` ＋ 設定の行 |
 * | 置換あり・行が空（または options 無し） | 組み込みの5行 |
 * | 置換なし | 組み込みの5行 ＋ 設定の行 |
 *
 * **`既定`（指定を消してアカウントの既定へ戻す）は置換でも残る。** 空の設定で
 * モデルを選べなくなることも無い（組み込みへ戻る）。
 *
 * 設定の行の名前と説明は**そのまま使う**。CLI のピッカーに出ているのと同じ文字に
 * なるので、画面と CLI で見え方が食い違わない。値が組み込みと同じ行は二重に並べない。
 *
 * 組み込みの行の説明には、CLI がいま答える版を先頭に付ける（`Opus 5.6 · …`）。
 * **実測（`seen`）は使わない**——前に切り替えたときの版なので古びる。
 */
export function modelChoices(
  seen: ModelAliasSeen[],
  catalog: ModelCatalogEntry[] = [],
  picker?: ModelPickerSettings | null,
): ModelChoice[] {
  const custom: ModelChoice[] = []
  const rows = Array.isArray(picker?.options) ? picker.options : []
  for (const row of rows) {
    const value = typeof row?.model === 'string' ? row.model.trim() : ''
    if (value === '' || custom.some((choice) => choice.value === value)) {
      continue
    }
    custom.push({
      value,
      label:
        typeof row.label === 'string' && row.label.trim() !== ''
          ? row.label
          : value,
      description: typeof row.description === 'string' ? row.description : '',
      fixed: true,
    })
  }

  // 置換は「設定の行が1つ以上あるとき」だけ効く（空なら CLI は組み込みへ戻る）
  const replace = picker?.replaceBuiltInOptions === true && custom.length > 0
  const sources: ModelInfo[] = replace
    ? MODELS.filter((entry) => entry.value === 'default')
    : MODELS
  const builtin: ModelChoice[] = sources.map((entry) => {
    const current = entry.family
      ? newestOfFamily(entry.family, catalog)
      : undefined
    return {
      value: entry.value,
      label: modelOptionLabel(entry.value, seen, catalog),
      description: current
        ? `${current.display_name} · ${entry.description}`
        : entry.description,
      fixed: entry.fixed,
    }
  })

  const used = new Set(builtin.map((choice) => choice.value))
  return [...builtin, ...custom.filter((choice) => !used.has(choice.value))]
}

/**
 * いま動いているモデルが、選択肢のどの別名にあたるか。分からなければ `null`。
 *
 * これが引けると、選択欄に「現在値」の行を別に足さずに済む——引けた別名の行が
 * そのまま選択状態になる。足してしまうと `Opus 5` の行が2つ並んで紛らわしい。
 *
 * **実測だけで判断する。** 対応表からの推測で当てにいくと、同じモデルへ落ちる
 * 別名のどちらを指しているのか決められない場面で取り違える。
 */
export function aliasForCurrent(
  model: ModelId | null,
  seen: ModelAliasSeen[],
  choices: ModelChoice[] = MODELS.map((entry) => ({
    value: entry.value,
    label: entry.label,
    description: entry.description,
    fixed: entry.fixed,
  })),
): ModelId | null {
  if (model === null) {
    return null
  }
  const fixed = new Set(
    choices.filter((choice) => choice.fixed).map((choice) => choice.value),
  )
  const hit = seen.find((entry) => entry.id === model && fixed.has(entry.alias))
  return hit?.alias ?? null
}

export function pickerDisplayName(
  model: ModelId | null,
  label: string | null | undefined,
  seen: ModelAliasSeen[],
  choices: ModelChoice[],
): string {
  if (
    label &&
    label !== model &&
    !/^[a-z0-9]+(?:[-.][a-z0-9]+)+$/.test(label)
  ) {
    return withoutFamilyVersion(label)
  }

  const measuredAlias = aliasForCurrent(model, seen, choices)
  if (measuredAlias !== null) {
    const measuredChoice = choices.find(
      (choice) => choice.value === measuredAlias,
    )
    if (measuredChoice) {
      return withoutFamilyVersion(measuredChoice.label)
    }
  }

  const matching = model === null ? undefined : choiceNamedIn(model, choices)
  if (matching) {
    return withoutFamilyVersion(matching.label)
  }

  return withoutFamilyVersion(modelLabel(model, label))
}

function choiceNamedIn(model: ModelId, choices: ModelChoice[]): ModelChoice | undefined {
  const modelParts = model.toLowerCase().split(/[-._/]/)
  return choices
    .filter((choice) => {
      if (choice.value === 'default') {
        return false
      }
      const aliasParts = choice.value.toLowerCase().split(/[-._/]/)
      return modelParts.some((_, start) => aliasParts.every((part, offset) => modelParts[start + offset] === part))
    })
    .sort((a, b) => b.value.length - a.value.length)[0]
}

const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** 版が読み取れる id だけを名前にする。末尾の日付（8桁）は版ではないので落とす */
function nameFromId(model: ModelId): string | null {
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model)
  if (claude) {
    return `${capitalized(claude[1]!)} ${claude[3] ? `${claude[2]}.${claude[3]}` : claude[2]}`
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)[- ]([a-z]+)$/i.exec(model)
  return gpt ? `GPT-${gpt[1]} ${capitalized(gpt[2]!)}` : null
}

const NAME_MAX = 32

/** 設定の行は、名前に版が無く（`Luna`）、説明の先頭に在る（`GPT-6-Luna · …`） */
function versionInDescription(choice: ModelChoice): string | null {
  const head = choice.description.split(' · ')[0]!.trim()
  if (head.length > NAME_MAX || !/\d/.test(head)) {
    return null
  }
  return nameFromId(head) ?? head
}

/**
 * いま動いているモデルの名前。**版まで出す**（`Opus 5.6`・`GPT-6.3 Astra`）。
 *
 * 選ぶ一覧の項目名は版を出さない（利用者の依頼 2026-12-18）が、動いている物の表示は
 * 「どのモデルが動いているか」を答える所なので、端末の表示と同じく版まで言う（2026-12-28）。
 */
export function runningModelName(
  model: ModelId | null,
  label: string | null | undefined,
  table: { aliases?: ModelAliasSeen[]; catalog?: ModelCatalogEntry[]; picker?: ModelPickerSettings | null },
): string {
  const spoken = label && label !== model && !/^[a-z0-9]+(?:[-.][a-z0-9]+)+$/.test(label) ? label : null
  const given = spoken?.replace(/\s*\([^)]*\)$/, '') ?? null
  if (given !== null && /\d/.test(given)) {
    return given
  }
  if (model === null) {
    return given ?? '不明'
  }
  const bare = model.replace(/\[[^\]]*\]$/, '')
  const catalog = table.catalog ?? []
  const listed = catalog.find((entry) => entry.id === bare)
  if (listed && listed.display_name !== listed.id) {
    return listed.display_name
  }
  const read = nameFromId(bare)
  if (read !== null) {
    return read
  }
  const choice = choiceNamedIn(bare, modelChoices([], catalog, table.picker))
  return (choice && versionInDescription(choice)) ?? given ?? choice?.label ?? model
}
