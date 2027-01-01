import type { Node, TreeNode } from '@/lib/protocol'
import { revealNode } from './historyReveal'
import {
  BODY_FOLD_GRACE_LINES,
  BODY_FOLD_LINES,
  BODY_FOLD_LINES_BUBBLE,
  BODY_FOLD_LINES_THINKING,
} from '@/lib/markdown'
import type { ActivityRow, FlatRow } from './transcript'
import {
  foldSpansOf,
  panesOf,
  ACTIVITY_ROW_PREFIX,
  appendNodes,
  beginTranscriptEpoch,
  buildFoldRuns,
  clearAllTranscripts,
  commitFoldBatch,
  foldEpoch,
  getNode,
  getRows,
  mountSubagentView,
  resetTranscript,
  setFoldPhaseForTests,
  subagentViewId,
  toggleActivity,
  toggleBody,
  toggleDiff,
  toggleFold,
  toggleNode,
  toggleRaw,
  toggleRewound,
  updateFoldStatus,
} from './transcript'
import type { DiffPreviewRow, FoldRow } from '@/lib/transcriptFold'
import { dueAt } from '@/lib/foldReveal'
import { registerFoldViewport } from './foldScheduler'

/**
 * 構造化ビューのストア（テスト計画フェーズ5「ストア」「TranscriptTree」）。
 *
 * ここが守るべき約束は4つ。
 * - 同じノードIDは**上書き**（ツールコールは結果が届いてから送り直される）
 * - 平らにした並びが**展開状態を反映**する（掘れる表示の土台）
 * - 巻き戻しで**全部捨てる**
 * - `/rewind` で分岐した**古い枝は畳む**（設計§16）
 */

const CARD = '11111111-2222-3333-4444-555555555555'

/** いまの行の並び。 */
const rowsOf = getRows

/**
 * 畳みを全部開く。
 *
 * **検査の中身は変えない。** 作業の行が畳みの一行へ入るようになったので、
 * 「しまう前と同じ部品」を出すために開いてから、元の検査をそのまま続ける。
 * 開いた中にまた畳みが現れたら（開いていた子の下など）、無くなるまで開く。
 */
function openFolds() {
  for (let guard = 0; guard < 10; guard += 1) {
    const closed = rowsOf(CARD).filter(
      (row): row is FoldRow => row.kind === 'fold' && !row.expanded && row.filedCount > 0,
    )
    if (closed.length === 0) {
      return
    }
    for (const row of closed) {
      toggleFold(CARD, row.id)
    }
  }
}

/** ストアは rAF でまとめてから反映するので、テストでは即座に流す。 */
beforeEach(() => {
  clearAllTranscripts()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearAllTranscripts()
})

function node(
  id: string,
  parent: string | null,
  inner: Node,
  branch = 0,
): TreeNode {
  return { id, parent, node: inner, ts: 0, branch }
}

function tool(status: 'pending' | 'ok' | 'error'): Node {
  return {
    kind: 'tool_call',
    name: 'Bash',
    input: { command: 'npm test' },
    result: status === 'pending' ? null : { stdout: status === 'ok' ? '1 passed' : '' },
    status,
    subagent: null,
  }
}

describe('履歴ストア', () => {
  it('無関係な追記で既存の本文を描き直さず、本文の更新や開閉では差し替える', () => {
    appendNodes(CARD, [node('a', null, { kind: 'assistant_text', text: 'A' })])
    const first = rowsOf(CARD)[0]
    appendNodes(CARD, [node('b', null, { kind: 'assistant_text', text: 'B' })])
    expect(rowsOf(CARD)[0]).toBe(first)
    toggleBody(CARD, 'a')
    expect(rowsOf(CARD)[0]).not.toBe(first)
    appendNodes(CARD, [node('a', null, { kind: 'assistant_text', text: 'C' })])
    expect(rowsOf(CARD)[0]).toMatchObject({ node: { text: 'C' }, bodyOpen: true })
  })

  it('同じIDのノードは上書きされる', () => {
    appendNodes(CARD, [node('t1', null, tool('pending'))])
    appendNodes(CARD, [node('t1', null, tool('ok'))])

    const stored = getNode(CARD, 't1')
    expect(stored?.node).toMatchObject({ kind: 'tool_call', status: 'ok' })
  })

  it('巻き戻しで全部捨てる', () => {
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: 'やって' })])
    resetTranscript(CARD)
    expect(getNode(CARD, 'u1')).toBeUndefined()
  })

  it('開け閉めを切り替えられる', () => {
    // ツールコールは既定で閉じている（詳細は開いたときだけ出す）
    appendNodes(CARD, [node('t1', null, tool('ok'))])
    toggleNode(CARD, 't1')
    toggleNode(CARD, 't1')
    // 例外にならず、ノード自体は保持され続ける
    expect(getNode(CARD, 't1')).toBeDefined()
  })

  it('親が届いていない子も保持される', () => {
    // 順不同で届くことがある。捨てると履歴が欠ける
    appendNodes(CARD, [node('child', 'missing-parent', { kind: 'thinking', text: '考え中' })])
    expect(getNode(CARD, 'child')).toBeDefined()
  })

  it('巻き戻し前の枝は既定で畳まれ、開けば読める', () => {
    // `/rewind` は JSONL を巻き戻さず、同じファイルに2つ目の根として追記する（設計§16）。
    // そのまま全部並べると「巻き戻したのに前のやりとりが見えている」ことになる
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: '最初の指示' }, 0),
      node('a1', null, { kind: 'assistant_text', text: 'やりました' }, 0),
      node('u2', null, { kind: 'user_message', text: 'やり直しの指示' }, 1),
      node('a2', null, { kind: 'assistant_text', text: '了解' }, 1),
    ])

    const folded = rowsOf(CARD)
    expect(folded[0]).toMatchObject({ kind: 'rewound', count: 2, expanded: false })
    // 見えるのは見出し1行＋最新の枝2行だけ
    expect(folded.filter((row) => row.kind === 'node').map((row) => row.id)).toEqual([
      'u2',
      'a2',
    ])

    toggleRewound(CARD)
    const opened = rowsOf(CARD)
    expect(opened[0]).toMatchObject({ kind: 'rewound', expanded: true })
    expect(opened.filter((row) => row.kind === 'node').map((row) => row.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
    ])
  })

  it('巻き戻す前の枝を開いたとき、見出しから枝の終わりまでを面の範囲として数え、いまの枝は含めない', () => {
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: '最初の指示' }, 0),
      node('k1', null, { kind: 'thinking', text: '考え' }, 0),
      node('u2', null, { kind: 'user_message', text: 'やり直しの指示' }, 1),
    ])
    expect(foldSpansOf(CARD)).toEqual([])
    toggleRewound(CARD)
    expect(rowsOf(CARD).map((row) => row.kind)).toEqual(['rewound', 'node', 'fold', 'node'])
    expect(foldSpansOf(CARD)).toEqual([{ from: 0, to: 2, level: 0 }])
    toggleRewound(CARD)
    expect(foldSpansOf(CARD)).toEqual([])
  })

  it('巻き戻していなければ見出し行は出ない', () => {
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: 'やって' }, 0),
      node('a1', null, { kind: 'assistant_text', text: 'はい' }, 0),
    ])
    expect(rowsOf(CARD).some((row) => row.kind === 'rewound')).toBe(false)
  })

  it('カードごとに独立している', () => {
    const other = '99999999-9999-9999-9999-999999999999'
    appendNodes(CARD, [node('a', null, { kind: 'assistant_text', text: 'A' })])
    appendNodes(other, [node('b', null, { kind: 'assistant_text', text: 'B' })])

    expect(getNode(CARD, 'b')).toBeUndefined()
    expect(getNode(other, 'b')).toBeDefined()

    resetTranscript(CARD)
    expect(getNode(other, 'b')).toBeDefined()
  })
})

/**
 * 本文の折りたたみ（テスト計画フェーズ3）。
 *
 * ここで守るべき約束は2つ。
 * - **畳む相手かどうかは、本文の長さで決まる**（子がいるかどうかではない）
 * - **本文の開閉と、子の開閉は独立している**（操作を2つに分けたことの、いちばん小さい担保）
 */
describe('本文の折りたたみ', () => {
  // 実効行数で作る。**猶予まで含めたところが境目**なので、そこちょうどと1行超えを並べる
  const linesOf = (count: number) => Array.from({ length: count }, () => 'あ').join('\n')
  const short = linesOf(BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES)
  const long = linesOf(BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 1)
  /** 吹き出しだけが畳まれる長さ。アシスタントの本文はまだ1段目に届いていない */
  const 吹き出しだけ = linesOf(BODY_FOLD_LINES_BUBBLE + BODY_FOLD_GRACE_LINES + 1)

  function rowOf(id: string) {
    openFolds()
    const row = rowsOf(CARD).find((candidate) => candidate.kind === 'node' && candidate.id === id)
    if (!row || row.kind !== 'node') {
      throw new Error(`行が無い：${id}`)
    }
    return row
  }

  it('しきい値を超えた本文だけが畳む相手になる', () => {
    appendNodes(CARD, [
      node('a0', null, { kind: 'assistant_text', text: short }),
      node('a1', null, { kind: 'assistant_text', text: long }),
    ])
    // 猶予まで含めてちょうどは畳まない（`foldDecision` と同じ境目であることの確認でもある）。
    // **同じ器どうしで比べる**——1段目は器ごとに違うので、種別を混ぜると境目が2つになる
    expect(rowOf('a0').foldable).toBe(false)
    expect(rowOf('a1').foldable).toBe(true)
  })

  it('1段目だけが器ごとに違い、猶予は同じ（設計§4-6）', () => {
    // **数字が2つあるのは書き忘れではない。** 実効行数は代表幅80桁で数えるが、吹き出しの
    // 幅は本文の70%が上限なので、同じ実効行数でも吹き出しのほうが実際には高い。
    // 75 × 0.7 ≒ 52.5 → 50 で「同じ高さで畳まれる」ように揃えてある
    appendNodes(CARD, [
      node('u2', null, { kind: 'user_message', text: short }),
      node('a2', null, { kind: 'assistant_text', text: short }),
      node('u3', null, { kind: 'user_message', text: long }),
      node('a3', null, { kind: 'assistant_text', text: long }),
    ])
    // 1段目を超えれば、どちらも畳まれる
    expect(rowOf('u3').foldable).toBe(true)
    expect(rowOf('a3').foldable).toBe(true)
    // `short` はアシスタントの猶予ちょうど＝畳まないが、**吹き出しは既に超えている**
    expect(rowOf('a2').foldable).toBe(false)
    expect(rowOf('u2').foldable).toBe(true)
  })

  it('吹き出しだけが先に畳まれる境目がある（設計§4-6）', () => {
    // ストア側が種別を渡していないと、ここで両方とも `false` になる
    appendNodes(CARD, [
      node('u4', null, { kind: 'user_message', text: 吹き出しだけ }),
      node('a4', null, { kind: 'assistant_text', text: 吹き出しだけ }),
    ])
    expect(rowOf('u4').foldable).toBe(true)
    expect(rowOf('a4').foldable).toBe(false)
  })

  it('本文を持たない種別は、どれだけ子がいても畳む相手にならない', () => {
    appendNodes(CARD, [
      node('t1', null, tool('ok')),
      node('s1', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
    ])
    // ツールコールは**根の直下でも**まとめ行へ束ねられる（設計§2-3）。開かないと行が並ばない
    toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}t1`)
    // ツールコールは既定で閉じているので、子のサブエージェントは開かないと並ばない
    toggleNode(CARD, 't1')
    expect(rowOf('t1').foldable).toBe(false)
    expect(rowOf('s1').foldable).toBe(false)
  })

  it('思考も長さで畳む相手になり、1段目は10行（2026-12-03）', () => {
    // かつて思考は「読まなくてよいもの」として見出しの記号で畳み、長さの規則を当てなかった。
    // 利用者の指定で、発言と同じ「続きを読む」の道へ移した。**1段目は器ごとの表が持つ**ので、
    // 発言の75行（`long` の長さ）では測らない
    const 考え = (n: number) => Array.from({ length: n }, (_, i) => `考えの${i}行目`).join('\n')
    appendNodes(CARD, [
      node('k0', null, { kind: 'thinking', text: 考え(BODY_FOLD_LINES_THINKING + BODY_FOLD_GRACE_LINES) }),
      node('k1', null, { kind: 'thinking', text: 考え(BODY_FOLD_LINES_THINKING + BODY_FOLD_GRACE_LINES + 1) }),
    ])
    expect(rowOf('k0').foldable).toBe(false)
    expect(rowOf('k1').foldable).toBe(true)
    // 開け閉めは発言と同じ `toggleBody`
    toggleBody(CARD, 'k1')
    expect(rowOf('k1').bodyOpen).toBe(true)
    // 本文は常に出るので、記号（`expanded`）では開け閉めしない。子が無ければ開けない
    expect(rowOf('k1').expandable).toBe(false)
  })

  it('`toggleBody` で開け閉めできる', () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: long })])
    expect(rowOf('a1').bodyOpen).toBe(false)
    toggleBody(CARD, 'a1')
    expect(rowOf('a1').bodyOpen).toBe(true)
    toggleBody(CARD, 'a1')
    expect(rowOf('a1').bodyOpen).toBe(false)
  })

  it('本文の開閉と子の開閉は独立している', () => {
    // 同じ集合で持つと、`▸▾` を押した瞬間に本文まで畳まれる（＝操作を2つに分けた意味が消える）
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: long }),
      node('k1', 'a1', { kind: 'thinking', text: '考え' }),
    ])
    expect(rowOf('a1')).toMatchObject({ expanded: true, bodyOpen: false })

    toggleBody(CARD, 'a1')
    expect(rowOf('a1')).toMatchObject({ expanded: true, bodyOpen: true })

    toggleNode(CARD, 'a1')
    expect(rowOf('a1')).toMatchObject({ expanded: false, bodyOpen: true })
  })

  it('巻き戻しと後片付けで、本文の開閉も消える', () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: long })])
    toggleBody(CARD, 'a1')
    expect(rowOf('a1').bodyOpen).toBe(true)

    resetTranscript(CARD)
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: long })])
    expect(rowOf('a1').bodyOpen).toBe(false)
  })
})

/**
 * この工事で**変えていない**判定（テスト計画フェーズ3「変えていないもの」）。
 *
 * `▸▾` が子へ寄るのは、**本文を `expanded` で隠さなくなった結果**であって、開閉の判定を
 * 直した結果ではない。判定を2箇所で直すと、どちらが効いているのか後から読めなくなる。
 */
describe('開閉の判定は動かしていない', () => {
  const KINDS: [string, Node][] = [
    ['user_message', { kind: 'user_message', text: 'x' }],
    ['assistant_text', { kind: 'assistant_text', text: 'x' }],
    ['thinking', { kind: 'thinking', text: 'x' }],
    ['tool_call', tool('ok')],
    ['subagent', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }],
    ['unknown', { kind: 'unknown', record_type: 'mystery', raw: {} }],
  ]

  /**
   * 種別 × 子の有無の総当たり。
   *
   * **判定式（`isExpandable`）は、この工事では1文字も変えていない**（後の 2026-12-03 に思考だけを
   * 外した。下の段落）。変わったのは**渡す引数**だけで、
   * 活動の子は「開けば出るもの」として数えなくなった（設計§2-5）——子がまとめ行へ移る
   * ためである。
   *
   * **「子あり」が偽へ反転したのは、本文を持つ2種別だけ。** 子として付けているのが
   * `tool_call` 1件＝**100%活動**なので、渡す引数が偽になる。`assistant_text` の行が
   * これで**要望1（本文にトグルを出さない）を自動的に満たす**。
   *
   * **`subagent` は反転しない。** 全種別へ当てると、子がツールコールだけのサブエージェントが
   * 開けなくなり、その下のまとめ行へ辿り着けなくなる。残り2種別（`tool_call` ／ `unknown`）は
   * **種別そのものが判定式のフォールバックに入っている**ので動かない。
   *
   * **`thinking` は開け閉めしない（2026-12-28）。** 本文を常に出し、見出しを持たず、子は
   * 思考を開かなくても同じ段に並ぶ——本文を持つ2種別と同じ並びになる。
   */
  const EXPECTED: Record<string, { expandable: [boolean, boolean]; expanded: [boolean, boolean] }> = {
    // [子なし, 子あり]。assistant_text の子ありは途中の発言になり、畳みの中で開閉の無い行になる
    user_message: { expandable: [false, false], expanded: [true, true] },
    assistant_text: { expandable: [false, false], expanded: [true, false] },
    thinking: { expandable: [false, false], expanded: [false, false] },
    tool_call: { expandable: [true, true], expanded: [false, false] },
    subagent: { expandable: [false, true], expanded: [false, false] },
    unknown: { expandable: [true, true], expanded: [false, false] },
  }

  it.each(KINDS)('%s の答えが、子の有無にかかわらず変わっていない', (name, inner) => {
    for (const [index, withChild] of [false, true].entries()) {
      clearAllTranscripts()
      const nodes = [node('n1', null, inner)]
      if (withChild) {
        nodes.push(node('n2', 'n1', tool('ok')))
      }
      appendNodes(CARD, nodes)

      // 活動そのもの（ツールコール・未知）は1件でもまとめ行へ束ねられるので、
      // 開かないと実ノードの行が並ばない（設計§2-3）
      openFolds()
      const bundled = rowsOf(CARD).find(
        (candidate) => candidate.kind === 'activity' && candidate.members.includes('n1'),
      )
      if (bundled) {
        toggleActivity(CARD, bundled.id)
      }

      const row = rowsOf(CARD).find((candidate) => candidate.kind === 'node' && candidate.id === 'n1')
      if (!row || row.kind !== 'node') {
        throw new Error('行が無い')
      }
      expect(row.expandable, `${name} / 子${withChild ? 'あり' : 'なし'}`).toBe(
        EXPECTED[name].expandable[index],
      )
      expect(row.expanded, `${name} / 子${withChild ? 'あり' : 'なし'}の既定`).toBe(
        EXPECTED[name].expanded[index],
      )
    }
  })
})

/**
 * 発言と発言の間の活動を1行に束ねる（テスト計画フェーズ3・設計§2・§3）。
 *
 * **仮想化の跳ねは目で見ても再現しにくい**ので、`id` が不変であることはここで機械が見る。
 */
describe('活動をまとめた行', () => {
  /** アシスタント本文1つと、その下の活動。いちばんよく使う形。 */
  const said = (id: string, text = 'やります') =>
    node(id, null, { kind: 'assistant_text', text })

  /** 差分の付いた編集の結果。`structuredPatch` があるものだけが合計に入る（設計§3-2）。 */
  function edit(path: string, added: number, removed: number): Node {
    return {
      kind: 'tool_call',
      name: 'Edit',
      input: { file_path: path },
      result: {
        filePath: path,
        originalFile: 'もとの中身',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: removed,
            newStart: 1,
            newLines: added,
            lines: [
              ...Array.from({ length: added }, (_, index) => `+足した ${index}`),
              ...Array.from({ length: removed }, (_, index) => `-消した ${index}`),
            ],
          },
        ],
      },
      status: 'ok',
      subagent: null,
    }
  }

  function activities(): ActivityRow[] {
    openFolds()
    return rowsOf(CARD).filter((row): row is ActivityRow => row.kind === 'activity')
  }

  function activityOf(index = 0): ActivityRow {
    const row = activities()[index]
    if (!row) {
      throw new Error(`まとめ行が無い：${index}`)
    }
    return row
  }

  function nodeRowOf(id: string) {
    openFolds()
    const row = rowsOf(CARD).find((candidate) => candidate.kind === 'node' && candidate.id === id)
    if (!row || row.kind !== 'node') {
      throw new Error(`行が無い：${id}`)
    }
    return row
  }

  describe('まとめる規則', () => {
    it('同じ親の下で連続する活動が、1行にまとまる', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('t2', 'a1', tool('ok')),
        node('t3', 'a1', tool('ok')),
      ])
      expect(activities()).toHaveLength(1)
      expect(activityOf().members).toEqual(['t1', 't2', 't3'])
    })

    it('ツールコールと未知のレコードが混ざっても、1行のままである', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('x1', 'a1', { kind: 'unknown', record_type: 'mystery', raw: {} }),
        node('t2', 'a1', tool('ok')),
      ])
      expect(activities()).toHaveLength(1)
      expect(activityOf().members).toEqual(['t1', 'x1', 't2'])
      expect(activityOf().counts.unknown).toBe(1)
    })

    it('発言が境目になり、親が変われば別のまとめ行になる', () => {
      appendNodes(CARD, [
        said('a1', 'A'),
        node('t1', 'a1', tool('ok')),
        node('t2', 'a1', tool('ok')),
        said('a2', 'B'),
        node('t3', 'a2', tool('ok')),
      ])
      expect(activities().map((row) => row.members)).toEqual([['t1', 't2'], ['t3']])
    })

    it('親をまたいでまとめない（根の直下の活動と、発言の下の活動）', () => {
      // パーサは直前にアシスタント本文が無ければツールコールを根の直下へ置く。
      // 根の並びも束ねる相手だが、親が違う以上ひとつにしない
      appendNodes(CARD, [node('t0', null, tool('ok')), said('a1'), node('t1', 'a1', tool('ok'))])
      expect(activities().map((row) => row.members)).toEqual([['t0'], ['t1']])
    })

    it('同じ親の下でも、間に別の種別が挟まれば別のまとめ行になる', () => {
      // 束ねるのは**連続する**並びである。飛び石を1つにまとめると、間に挟まったものが
      // どちらのまとまりに属するのか読めなくなる
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('k1', 'a1', { kind: 'thinking', text: '考え中' }),
        node('t2', 'a1', tool('ok')),
      ])
      expect(activities().map((row) => row.members)).toEqual([['t1'], ['t2']])
    })

    it('活動が1件でも、まとめ行になる', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(activityOf().members).toEqual(['t1'])
    })

    it('サブエージェントの中でも、同じ規則が効く', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('s1', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
        node('sa1', 's1', { kind: 'assistant_text', text: '中の発言' }),
        node('st1', 'sa1', tool('ok')),
        node('st2', 'sa1', tool('ok')),
      ])
      toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}t1`)
      toggleNode(CARD, 't1')
      toggleNode(CARD, 's1')
      const inner = activities().find((row) => row.members.includes('st1'))
      expect(inner?.members).toEqual(['st1', 'st2'])
    })

    it('発言・思考・サブエージェントは、まとめ行に入らない', () => {
      appendNodes(CARD, [
        node('u1', null, { kind: 'user_message', text: 'x' }),
        said('a1'),
        node('k1', null, { kind: 'thinking', text: 'x' }),
        node('t1', null, tool('ok')),
        node('s1', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
      ])
      expect(activities().map((row) => row.members)).toEqual([['t1']])
      toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}t1`)
      toggleNode(CARD, 't1')
      // サブエージェントが出てきても、新しいまとめ行にはならない
      expect(activities().map((row) => row.members)).toEqual([['t1']])
    })
  })

  describe('id の安定', () => {
    it('まとめ行の id は `#` で始まる（実ノードのIDとぶつからない）', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(activityOf().id).toBe(`${ACTIVITY_ROW_PREFIX}t1`)
      expect(activityOf().id.startsWith('#')).toBe(true)
    })

    it('活動が後から増えても、まとめ行の id が変わらない', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      const before = activityOf().id
      appendNodes(CARD, [node('t2', 'a1', tool('ok')), node('t3', 'a1', tool('ok'))])
      expect(activityOf().members).toEqual(['t1', 't2', 't3'])
      expect(activityOf().id).toBe(before)
    })

    it('上に別のまとめ行が現れても、下のまとめ行の id が変わらない', () => {
      // 巻き戻し前の枝を開くと、行が**上に**増える（新しいノードは末尾にしか付かないので、
      // 上に増える形はこれで作る）
      appendNodes(CARD, [
        node('a0', null, { kind: 'assistant_text', text: '前の枝' }, 0),
        node('t0', 'a0', tool('ok'), 0),
        node('a1', null, { kind: 'assistant_text', text: '今の枝' }, 1),
        node('t1', 'a1', tool('ok'), 1),
      ])
      const before = activityOf().id
      toggleRewound(CARD)
      expect(activities().map((row) => row.members)).toEqual([['t0'], ['t1']])
      expect(activityOf(1).id).toBe(before)
    })
  })

  describe('深さと開閉', () => {
    it('まとめ行は、親の発言と同じ深さに置く', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(nodeRowOf('a1').depth).toBe(0)
      expect(activityOf().depth).toBe(0)
    })

    it('開いても、子の深さは親の発言のまま', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      toggleActivity(CARD, activityOf().id)
      expect(activityOf().depth).toBe(0)
      expect(nodeRowOf('t1').depth).toBe(0)
    })

    it('思考の子は、思考を開かなくても同じ段に並ぶ', () => {
      appendNodes(CARD, [
        node('k1', null, { kind: 'thinking', text: '考え中' }),
        node('t1', 'k1', tool('ok')),
      ])
      const thought = nodeRowOf('k1')
      expect(thought.expandable).toBe(false)
      expect(activityOf().members).toEqual(['t1'])
      expect(activityOf().depth).toBe(thought.depth)
    })

    it('動いている最中のまとめ行は、親が思考でも発言でも無しでも、終わった行と同じ段に並ぶ', () => {
      appendNodes(CARD, [
        node('k1', null, { kind: 'thinking', text: '考え中' }),
        node('t1', 'k1', tool('pending')),
        said('a1'),
        node('t2', 'a1', tool('pending')),
        node('k2', 't2', { kind: 'thinking', text: '次の考え' }),
        node('t3', 'k2', tool('pending')),
        node('a2', 't3', { kind: 'assistant_text', text: '次の発言' }),
        node('t4', 'a2', tool('ok')),
      ])
      const depths = rowsOf(CARD).flatMap((row) => ('depth' in row ? [[row.id, row.depth] as const] : []))
      expect(depths.length).toBeGreaterThanOrEqual(4)
      expect(depths.filter(([, depth]) => depth !== 0)).toEqual([])
      expect(rowsOf(CARD).filter((row) => row.kind === 'activity').length).toBeGreaterThanOrEqual(2)
    })

    it('まとめ行の開閉が、ノードの開閉と混ざらない', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      toggleActivity(CARD, activityOf().id)
      expect(activityOf().expanded).toBe(true)
      // ツールコールは既定で閉じたまま——まとめ行を開いただけでは動かない
      expect(nodeRowOf('t1').expanded).toBe(false)
      toggleNode(CARD, 't1')
      expect(nodeRowOf('t1').expanded).toBe(true)
      expect(activityOf().expanded).toBe(true)
    })

    it('アシスタント本文の expandable が偽になる（子がまとめ行へ移るため）', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(nodeRowOf('a1').expandable).toBe(false)
      // 構造としては子を持っている。数えなくなったのは「開けば出るもの」のほうだけ
      expect(nodeRowOf('a1').hasChildren).toBe(true)
    })

    it('子がツールコールだけのサブエージェントも、中のまとめ行まで出る', () => {
      // 中のまとめ行へ辿り着く道が無くなると、「サブエージェント → ツールコール → 差分」と掘れなくなる
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('s1', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
        node('st1', 's1', tool('ok')),
      ])
      openFolds()
      toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}t1`)
      expect(nodeRowOf('s1').expandable).toBe(false)
      expect(nodeRowOf('s1').expanded).toBe(true)
      expect(rowsOf(CARD).some((row) => row.id === `${ACTIVITY_ROW_PREFIX}st1`)).toBe(true)
    })

    it('まとめ行の開閉が、描き直しをまたいで残る', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      toggleActivity(CARD, activityOf().id)
      appendNodes(CARD, [said('a2', 'あとから来た発言')])
      expect(activityOf().expanded).toBe(true)
    })
  })

  describe('失敗の数', () => {
    it('失敗したツールコールの数を数える', () => {
      appendNodes(CARD, [
        said('a1'),
        node('f1', 'a1', tool('error')),
        node('t1', 'a1', tool('ok')),
        node('f2', 'a1', tool('error')),
      ])
      expect(activityOf().failed).toBe(2)
    })

    it('失敗が無いまとめ行は 0 件', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(activityOf().failed).toBe(0)
    })

    it('結果が無く実行中のツールは失敗に数えない', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('pending'))])
      expect(activityOf().waiting).toBe('実行中 1件')
      expect(activityOf().failed).toBe(0)
    })

    it('止まったセッションの結果の無いツールは、実行中とも答え待ちとも言わない', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('pending')),
        node('q1', 'a1', { ...tool('pending'), name: 'AskUserQuestion' } as Node),
        node('p1', 'a1', { ...tool('pending'), name: 'ExitPlanMode' } as Node),
      ])
      expect(activityOf().waiting).toBe('実行中 1件・回答待ち 1件・承認待ち 1件')
      updateFoldStatus(CARD, { kind: 'ended', ok: true }, 0)
      expect(activityOf().waiting).toBe('途中で止まった操作 3件')
      expect(activityOf().runningIds).toBeUndefined()
      updateFoldStatus(CARD, { kind: 'working' }, 0)
      expect(activityOf().waiting).toBe('実行中 1件・回答待ち 1件・承認待ち 1件')
    })
  })

  describe('差分の合計', () => {
    it('まとめ行の差分は、子の合計になる', () => {
      appendNodes(CARD, [
        said('a1'),
        node('e1', 'a1', edit('src/one.ts', 3, 1)),
        node('e2', 'a1', edit('src/two.ts', 4, 2)),
      ])
      expect(activityOf().diff).toEqual({ added: 7, removed: 3 })
      expect(activityOf().counts.edited).toEqual(['src/one.ts', 'src/two.ts'])
    })

    it('編集を1つも含まないまとめ行には、差分が出ない', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(activityOf().diff).toBeNull()
      expect(activityOf().counts.ran).toBe(1)
    })

    it('`structuredPatch` が届かない子は、合計に数えない', () => {
      const truncated: Node = {
        kind: 'tool_call',
        name: 'Edit',
        input: { file_path: 'src/big.ts' },
        // 巨大な差分はパーサ側で切り詰められ、structuredPatch ごと消える
        result: { filePath: 'src/big.ts' },
        status: 'ok',
        subagent: null,
      }
      appendNodes(CARD, [
        said('a1'),
        node('e1', 'a1', edit('src/one.ts', 2, 0)),
        node('e2', 'a1', truncated),
      ])
      // 合計は実際より小さくなる。**嘘の数を出すよりよい**（設計§3-2）
      expect(activityOf().diff).toEqual({ added: 2, removed: 0 })
      // 数えられなかった子も、件数のほうには出る
      expect(activityOf().counts.edited).toEqual(['src/one.ts', 'src/big.ts'])
    })
  })

  it(
    '活動が数万件でも平らにできる',
    () => {
      // **既存の規模テストは `assistant_text` だけ**なので、束ねも差分の合計も一度も
      // 通っていない。差分は `flatten()` のたびに全部数え直しうるので、ここで通す
      const nodes: TreeNode[] = [said('a1')]
      for (let index = 0; index < 30_000; index += 1) {
        nodes.push(node(`e${index}`, 'a1', edit(`src/file${index}.ts`, 2, 1)))
      }
      appendNodes(CARD, nodes)
      expect(activityOf().members).toHaveLength(30_000)
      expect(activityOf().diff).toEqual({ added: 60_000, removed: 30_000 })
      // 無関係なノードが1件届いて作り直しても、同じ答えが同じ速さで返ること
      appendNodes(CARD, [said('a2', 'あと')])
      expect(activityOf().diff).toEqual({ added: 60_000, removed: 30_000 })
    },
    20_000,
  )
})

describe('規模', () => {
  it(
    '数万件でも平らにできる',
    () => {
      // **数万件はここで通す。** DOM が要らないぶん速く、ブラウザ側では踏めない大きさまで
      // 見られる。時間のしきい値は置かない——他のテストと資源を取り合うと落ちる数字は
      // 役に立たない（PJTガイドライン）。O(n²) になればテスト自体の上限で落ちる
      const nodes: TreeNode[] = []
      for (let index = 0; index < 30_000; index += 1) {
        nodes.push(node(`n${index}`, null, { kind: 'assistant_text', text: `本文 ${index}` }))
      }
      appendNodes(CARD, nodes)
      expect(rowsOf(CARD)).toHaveLength(30_000)
    },
    20_000,
  )
})

/**
 * 中身の無い思考を落とす（設計§8-2・§8-3）。
 *
 * **Claude Code は思考の本文を JSONL へ書かない**（暗号化された署名だけが入る）。
 * 開いても何も出ない行は壊れているのと見分けが付かないので、行にしない。
 *
 * **落とす場所が「束ねるより前」であることが、この節の主眼である。** 描くときに
 * 隠すだけでは、思考が境目として残って前後の活動が別々のまとめ行に割れる。
 */
describe('中身の無い思考', () => {
  const 空の思考 = (id: string, parent: string | null = null) =>
    node(id, parent, { kind: 'thinking', text: '' })

  it('本文が空の思考は、行にならない', () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: 'ひとこと' }),
      空の思考('k1'),
      空の思考('k2'),
    ])

    expect(rowsOf(CARD)).toHaveLength(1)
    expect(rowsOf(CARD)[0].id).toBe('a1')
  })

  it('空白だけの思考も落とす（改行や全角空白を含む）', () => {
    appendNodes(CARD, [node('k1', null, { kind: 'thinking', text: ' \n　\t' })])

    expect(rowsOf(CARD)).toHaveLength(0)
  })

  /**
   * **種別で決め打っていないこと。**
   *
   * Claude Code が本文を書くようになるか、暗号化思考でないモデルを使えば中身は入る。
   * `kind === 'thinking'` で落とす実装だと、そのとき**本物の思考まで消え、しかも
   * 誰も気づかない**。ここが落ちたら、判定が種別へ寄っている。
   */
  it('本文がある思考は、今までどおり行になる', () => {
    appendNodes(CARD, [
      空の思考('k1'),
      node('k2', null, { kind: 'thinking', text: 'まず失敗を見る' }),
      空の思考('k3'),
    ])

    // 作業の行は畳みの一行へ入る（設計§2）。**開けば本文のある思考の行が出る**
    const rows = rowsOf(CARD)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('fold')
    openFolds()
    const thinking = rowsOf(CARD).filter((row) => row.kind === 'node')
    expect(thinking.map((row) => row.id)).toEqual(['k2'])
  })

  /**
   * **子を持つ空の思考は、行にせず子だけを並べる。** 見出しが無い（2026-12-28）ので、
   * 行にすると何も出ない1行になる。子は置き場所を失わせない。
   *
   * 実データでは1件も無いが、パーサは直前に出したノードを次のレコードの親にするので
   * （`transcript-parser` の `last_emitted`）、思考が親になりうる。
   */
  it('本文の無い思考は行にならず、子だけが並ぶ', () => {
    appendNodes(CARD, [空の思考('k1'), node('t1', 'k1', tool('ok'))])

    openFolds()
    expect(rowsOf(CARD).filter(row => row.kind !== 'fold').map(row => row.id)).toEqual([`${ACTIVITY_ROW_PREFIX}t1`])
  })

  /**
   * **この節の肝。**
   *
   * 思考を挟んだ活動が、ひと続きの1つのまとめ行になること。**落とす場所を「束ねた後」へ
   * 動かすと、ここだけが落ちる**——思考が境目として残り、2つのまとめ行に割れるためである。
   */
  it('思考を挟んだ活動が、ひと続きの1つのまとめ行になる', () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '作業する' }),
      node('t1', 'a1', tool('ok')),
      node('t2', 'a1', tool('ok')),
      空の思考('k1', 'a1'),
      空の思考('k2', 'a1'),
      node('t3', 'a1', tool('ok')),
      node('t4', 'a1', tool('ok')),
      node('t5', 'a1', tool('ok')),
    ])

    openFolds()
    const activities = rowsOf(CARD).filter((row): row is ActivityRow => row.kind === 'activity')
    expect(activities).toHaveLength(1)
    expect(activities[0].members).toEqual(['t1', 't2', 't3', 't4', 't5'])
  })

  it('思考しか無い区間に、空のまとめ行や隙間が残らない', () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: 'ひとこと' }),
      空の思考('k1', 'a1'),
      空の思考('k2', 'a1'),
    ])

    // 子が中身の無い思考だけなら、開く操作そのものを出さない
    // （出すと「開いても何も出ない」が1つ内側で再発する）
    const [row] = rowsOf(CARD)
    expect(row.kind === 'node' && row.expandable).toBe(false)
    expect(rowsOf(CARD)).toHaveLength(1)
  })

  it('サブエージェントの中でも落ちる', () => {
    appendNodes(CARD, [
      node('s1', null, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
      node('t1', 's1', tool('ok')),
      空の思考('k1', 's1'),
      node('t2', 's1', tool('ok')),
    ])
    toggleNode(CARD, 's1')

    openFolds()
    const activities = rowsOf(CARD).filter((row): row is ActivityRow => row.kind === 'activity')
    expect(activities).toHaveLength(1)
    expect(activities[0].members).toEqual(['t1', 't2'])
  })
})

describe('送った画像は、その発言の行が持つ', () => {
  const 画像 = (id: string, path: string | null = `/state/${id}.png`): TreeNode =>
    node(id, null, { kind: 'image', path, media_type: 'image/png', file_name: null })
  const 発言 = (id: string, text = 'これを見て'): TreeNode =>
    node(id, null, { kind: 'user_message', text, origin: { kind: 'human' } })
  const 返事 = (id: string): TreeNode => node(id, null, { kind: 'assistant_text', text: '見ました' })
  const 持つ画像 = (row: FlatRow | undefined) =>
    row?.kind === 'node' ? row.images?.map((image) => image.id) : undefined

  it('同じ記録で送った画像は、別の行にならず、送った順で発言の行に付く', () => {
    appendNodes(CARD, [発言('a.0'), 画像('a.1'), 画像('a.2'), 返事('b.0')])
    const rows = rowsOf(CARD)
    expect(rows.map((row) => row.id)).toEqual(['a.0', 'b.0'])
    expect(持つ画像(rows[0])).toEqual(['a.1', 'a.2'])
  })

  it('画像が文より先に書かれた記録でも、その発言の行に付く', () => {
    appendNodes(CARD, [画像('a.0'), 発言('a.1')])
    const rows = rowsOf(CARD)
    expect(rows.map((row) => row.id)).toEqual(['a.1'])
    expect(持つ画像(rows[0])).toEqual(['a.0'])
  })

  it('別の記録の画像は、前の発言に付けず、今までどおり自分の行で出す', () => {
    appendNodes(CARD, [発言('a.0'), 画像('b.0'), 画像('c.0')])
    const rows = rowsOf(CARD)
    expect(rows.map((row) => row.kind)).toEqual(['node', 'images'])
    expect(持つ画像(rows[0])).toBeUndefined()
  })

  it('続けて送った2つの発言は、それぞれ自分の画像だけを持つ', () => {
    appendNodes(CARD, [発言('a.0'), 画像('a.1'), 発言('b.0', '次'), 画像('b.1')])
    const rows = rowsOf(CARD)
    expect(rows.map((row) => row.id)).toEqual(['a.0', 'b.0'])
    expect(rows.map(持つ画像)).toEqual([['a.1'], ['b.1']])
  })

  it('発言が持つ画像の下にぶら下がった記録も、発言の下の畳みから辿れる', () => {
    appendNodes(CARD, [
      発言('a.0'),
      画像('a.1'),
      node('x', 'a.1', { kind: 'unknown', record_type: 'mystery', raw: {} }),
    ])
    openFolds()
    const まとめ = rowsOf(CARD).filter((row): row is ActivityRow => row.kind === 'activity')
    expect(まとめ.map((row) => row.members)).toEqual([['x']])
  })

  it('画像の置き場所が後から届いたら行を作り直し、何も変わらなければ同じ行を使い回す', () => {
    appendNodes(CARD, [発言('a.0'), 画像('a.1', null)])
    const 前 = rowsOf(CARD)[0]
    appendNodes(CARD, [返事('b.0')])
    expect(rowsOf(CARD)[0]).toBe(前)
    appendNodes(CARD, [画像('a.1')])
    const 後 = rowsOf(CARD)[0]
    expect(後).not.toBe(前)
    expect(後?.kind === 'node' && 後.images?.[0]?.node).toMatchObject({ path: '/state/a.1.png' })
  })

  it('画像の付いた発言の前後で、作業の畳みは今までどおり分かれる', () => {
    appendNodes(CARD, [node('t1', null, tool('ok')), 発言('a.0'), 画像('a.1'), node('t2', null, tool('ok'))])
    expect(rowsOf(CARD).map((row) => row.kind)).toEqual(['fold', 'node', 'fold'])
  })
})

describe('画像の束ね（要望66）と、子を持つ画像（レビュー2回目）', () => {
  function 画像(id: string, parent: string | null = null): TreeNode {
    return node(id, parent, {
      kind: 'image',
      path: `/state/${id}.png`,
      media_type: 'image/png',
      file_name: `${id}.png`,
    })
  }

  it('続けて届いた画像は1行にまとめる', () => {
    appendNodes(CARD, [画像('i1'), 画像('i2')])
    const rows = rowsOf(CARD)
    expect(rows).toHaveLength(1)
    expect(rows[0].kind).toBe('images')
  })

  it('子を持つ画像は束ねず、その子を開けるようにする', () => {
    // パーサは直前に出したノードを次の記録の親にするので、画像が親になりうる。
    // 束ねると、その子を画面から開く道が消える
    appendNodes(CARD, [
      画像('i1'),
      画像('i2'),
      node('x1', 'i2', { kind: 'unknown', record_type: 'mystery', raw: {} }),
    ])
    const rows = rowsOf(CARD)
    expect(rows.filter((row) => row.kind === 'images')).toHaveLength(0)
    const ノード行 = rows.filter((row) => row.kind === 'node')
    expect(ノード行.map((row) => row.id)).toEqual(['i1', 'i2'])
    const 二枚目 = ノード行[1]
    expect(二枚目.kind === 'node' && 二枚目.hasChildren).toBe(true)
    expect(二枚目.kind === 'node' && 二枚目.expandable).toBe(true)
  })
})

/**
 * 作業の記録を、回答と回答のあいだの一行へ畳む（設計§2・§3・§10・§11「土台・並び」）。
 *
 * **土台の既定は「保護なら held、それ以外は filed」**なので、届いた作業はすぐ畳まれる。
 * 見せてからしまう動きは演出の担当で、ここでは「畳んだ完成形」と「開き直せること」を
 * 構造で守る。
 */
describe('作業の記録の畳み', () => {
  const said = (id: string, text = 'やります', parent: string | null = null) =>
    node(id, parent, { kind: 'assistant_text', text })

  function editNode(id: string, path: string, added: number, removed: number, parent: string | null = null): TreeNode {
    return node(id, parent, {
      kind: 'tool_call',
      name: 'Edit',
      input: { file_path: path },
      result: {
        filePath: path,
        originalFile: 'もと',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: removed,
            newStart: 1,
            newLines: added,
            lines: [
              ...Array.from({ length: removed }, (_, index) => `-消した ${index}`),
              ...Array.from({ length: added }, (_, index) => `+足した ${index}`),
            ],
          },
        ],
      },
      status: 'ok',
      subagent: null,
    })
  }

  function folds(): FoldRow[] {
    return rowsOf(CARD).filter((row): row is FoldRow => row.kind === 'fold')
  }

  function foldOf(index = 0): FoldRow {
    const row = folds()[index]
    if (!row) {
      throw new Error(`畳みが無い：${index}`)
    }
    return row
  }

  function idsOfRows(): string[] {
    const ids: string[] = []
    for (const row of rowsOf(CARD)) {
      if (row.kind === 'node') {
        ids.push(row.id)
      } else if (row.kind === 'activity') {
        ids.push(...row.members)
      } else if (row.kind === 'diff-preview') {
        ids.push(row.ownerId)
      }
    }
    return ids
  }

  describe('並びと区切り', () => {
    it('途中の発言 → 子のRead → 根の思考 → 編集 → 最終回答 で、最終回答だけが外に残り、畳み1行になる', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('k1', null, { kind: 'thinking', text: '考え中' }),
        editNode('e1', 'a.ts', 2, 1),
        said('a2', '終わりました'),
      ])

      const rows = rowsOf(CARD)
      expect(rows.map((row) => (row.kind === 'node' ? row.id : row.kind))).toEqual([
        'fold',
        'a2',
      ])
      expect(foldOf().counts).toMatchObject({ remark: 1, ran: 1, thinking: 1, edited: 1 })
      expect(foldOf().filedCount).toBe(4)
      expect(foldOf().diff).toEqual({ added: 2, removed: 1 })
    })

    it('中身の無い思考と、読まれた待ちは区切りにしない', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('k1', 'a1', { kind: 'thinking', text: '  ' }),
        node('t2', 'a1', tool('ok')),
        node('q1', 'a1', { kind: 'queued_message', text: '読まれた', taken: true }),
        node('t3', 'a1', tool('ok')),
      ])

      expect(folds()).toHaveLength(1)
      expect(foldOf().counts.ran).toBe(3)
      expect(foldOf().counts.remark).toBe(1)
      expect(foldOf().filedCount).toBe(4)
    })

    it('発言・画像は区切る', () => {
      appendNodes(CARD, [
        node('t1', null, tool('ok')),
        node('u1', null, { kind: 'user_message', text: '割り込み' }),
        node('t2', null, tool('ok')),
        node('i1', null, { kind: 'image', path: null, media_type: null, file_name: 'a.png' }),
        node('t3', null, tool('ok')),
      ])
      // 発言の前後・画像の前後で、それぞれ別の畳みになる
      expect(folds().length).toBe(3)
      expect(folds().map((row) => row.counts.ran)).toEqual([1, 1, 1])
    })

    it('作業が1つも無ければ、畳みの行は出ない', () => {
      appendNodes(CARD, [said('a1'), said('a2')])
      expect(folds()).toHaveLength(0)
    })

    it('作業だけの履歴では、先頭に畳みが1行だけ出る', () => {
      appendNodes(CARD, [node('t1', null, tool('ok'))])
      const rows = rowsOf(CARD)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.kind).toBe('fold')
    })

    it('最後が作業でも、畳みが最後に残る', () => {
      appendNodes(CARD, [
        node('u1', null, { kind: 'user_message', text: 'お願い' }),
        said('a1'),
        node('t1', 'a1', tool('ok')),
      ])
      const rows = rowsOf(CARD)
      expect(rows.map((row) => (row.kind === 'node' ? row.id : row.kind))).toEqual([
        'u1',
        'fold',
      ])
    })

    it('巻き戻し前の枝と今の枝は、別の範囲の畳みになる', () => {
      appendNodes(CARD, [
        said('a0', '前の枝', null),
        node('t0', 'a0', tool('ok')),
        node('a1', null, { kind: 'assistant_text', text: '今の枝' }, 1),
        node('t1', 'a1', tool('ok'), 1),
      ])
      toggleRewound(CARD)
      const texts = folds().map((row) => row.id)
      expect(texts).toHaveLength(2)
      expect(new Set(texts).size).toBe(2)
    })
  })

  describe('IDの安定', () => {
    it('後ろへの追加・丸ごとの再送で、同じ区間のIDが変わらない', () => {
      appendNodes(CARD, [
        node('u1', null, { kind: 'user_message', text: 'お願い' }),
        said('a1'),
        node('t1', 'a1', tool('ok')),
      ])
      const before = foldOf().id
      // 同じIDの再送（結果が届いて上書きされる形）
      appendNodes(CARD, [node('t1', 'a1', tool('ok'))])
      expect(foldOf().id).toBe(before)
      appendNodes(CARD, [node('t2', 'a1', tool('ok')), node('t3', 'a1', tool('ok'))])
      expect(foldOf().id).toBe(before)
      expect(foldOf().filedCount).toBe(4)
    })

    it('先頭の単位がしまわれても（回収されても）、IDが変わらない', () => {
      appendNodes(CARD, [
        node('u1', null, { kind: 'user_message', text: 'お願い' }),
        node('k1', null, { kind: 'thinking', text: '考え' }),
      ])
      const before = foldOf().id
      // 先頭だった思考と同じ区間に、別の作業が加わる。左隣（u1）は動かない
      appendNodes(CARD, [node('t1', null, tool('ok'))])
      expect(foldOf().id).toBe(before)
      expect(foldOf().counts).toMatchObject({ thinking: 1, ran: 1 })
    })
  })

  describe('集計と開閉', () => {
    it('閉じている間は完了分だけを数え、結果待ちは外に残す', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        editNode('e1', 'a.ts', 1, 1, 'a1'),
        node('t2', 'a1', tool('pending')),
      ])
      expect(foldOf().filedCount).toBe(2)
      expect(foldOf().counts).toMatchObject({ ran: 1, edited: 1 })
      const visible = rowsOf(CARD).filter(
        (row): row is ActivityRow => row.kind === 'activity',
      )
      expect(visible).toHaveLength(1)
      expect(visible[0].members).toEqual(['t2'])
      // 完了した2件は、外の行には現れない（要約の中だけ）
      expect(idsOfRows()).toEqual(['a1', 't2'])
    })

    it('開くと全員が元の順で1か所ずつ出て、閉じると戻る', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        editNode('e1', 'a.ts', 1, 1, 'a1'),
        node('t2', 'a1', tool('pending')),
      ])
      toggleFold(CARD, foldOf().id)
      const activity = rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')
      expect(activity?.members).toEqual(['t1', 'e1', 't2'])
      toggleFold(CARD, foldOf().id)
      expect(rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')?.members).toEqual([
        't2',
      ])
    })

    it('畳み・まとめ行・本文・生のJSON・差分の開閉は、それぞれ独立している', () => {
      appendNodes(CARD, [
        node('a1', null, { kind: 'assistant_text', text: '本文' }),
        node('t1', 'a1', tool('ok')),
        editNode('e1', 'a.ts', 1, 0, 'a1'),
      ])
      const foldId = foldOf().id
      toggleFold(CARD, foldId)
      const activityId = `${ACTIVITY_ROW_PREFIX}t1`
      toggleActivity(CARD, activityId)
      toggleNode(CARD, 'e1')
      toggleRaw(CARD, 'e1')
      toggleDiff(CARD, 'e1')

      // 畳みを閉じても、それぞれの旗は残る（別の集合）
      toggleFold(CARD, foldId)
      toggleFold(CARD, foldId)
      const activity = rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')
      expect(activity?.expanded).toBe(true)
      const e1 = rowsOf(CARD).find((row) => row.kind === 'node' && row.id === 'e1')
      expect(e1?.kind === 'node' && e1.expanded).toBe(true)
      expect(e1?.kind === 'node' && e1.rawOpen).toBe(true)
      // 本文は開け閉めしていない
      const a1 = rowsOf(CARD).find((row) => row.kind === 'node' && row.id === 'a1')
      expect(a1?.kind === 'node' && a1.bodyOpen).toBe(false)
    })

    it('畳みのIDから、しまった中身も含めた元IDを引ける（buildFoldRuns）', () => {
      appendNodes(CARD, [
        said('a1'),
        node('t1', 'a1', tool('ok')),
        node('t2', 'a1', tool('pending')),
      ])
      expect(buildFoldRuns(CARD).get(foldOf().id)).toEqual(['a1', 't1', 't2'])
    })

    it('カードが違えば、同じIDでも畳みの開閉は混ざらない', () => {
      const other = '99999999-9999-9999-9999-999999999999'
      const nodes = [said('a1'), node('t1', 'a1', tool('ok'))]
      appendNodes(CARD, nodes)
      appendNodes(other, nodes)
      const id = foldOf().id
      toggleFold(CARD, id)
      expect(folds()[0]?.expanded).toBe(true)
      expect(
        rowsOf(other).find((row): row is FoldRow => row.kind === 'fold')?.expanded,
      ).toBe(false)
      resetTranscript(other)
    })

    it('読み込み直し（reset）で、畳みの開閉も初期化される', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      const id = foldOf().id
      toggleFold(CARD, id)
      expect(foldOf().expanded).toBe(true)
      resetTranscript(CARD)
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(foldOf().expanded).toBe(false)
    })

    it('試験から showing／filing を注入でき、reset で既定へ戻る', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(foldOf().filedCount).toBe(2)
      setFoldPhaseForTests(CARD, () => 'showing')
      // 見せている途中は外に出て、要約には入らない。
      // **着地点の見出しは先に置く**（数字は0のまま。設計§3）
      expect(folds()).toHaveLength(1)
      expect(foldOf().filedCount).toBe(0)
      expect(foldOf().counts.ran).toBe(0)
      expect(
        rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')?.members,
      ).toEqual(['t1'])
      resetTranscript(CARD)
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok'))])
      expect(foldOf().filedCount).toBe(2)
    })
  })

  describe('開かずに見せる差分', () => {
    it('見せている編集中は、まとめ行の直下に差分の行が1つ出る', () => {
      setFoldPhaseForTests(CARD, (id) => (id === 'e1' ? 'showing' : 'filed'))
      appendNodes(CARD, [
        said('a1'),
        node('r1', 'a1', tool('ok')),
        editNode('e1', 'src/a.ts', 2, 1, 'a1'),
      ])
      const preview = rowsOf(CARD).find(
        (row): row is DiffPreviewRow => row.kind === 'diff-preview',
      )
      expect(preview).toMatchObject({
        ownerId: 'e1',
        activityId: `${ACTIVITY_ROW_PREFIX}r1`,
        expanded: false,
      })
      expect(preview?.id).toBe('#diff:e1')
      expect(preview?.foldId).toBe(foldOf().id)
    })

    it('差分は、ツールの詳細を開くと二重に出さない', () => {
      setFoldPhaseForTests(CARD, () => 'showing')
      appendNodes(CARD, [said('a1'), editNode('e1', 'src/a.ts', 2, 1, 'a1')])
      expect(rowsOf(CARD).some((row) => row.kind === 'diff-preview')).toBe(true)
      toggleNode(CARD, 'e1')
      expect(rowsOf(CARD).some((row) => row.kind === 'diff-preview')).toBe(false)
    })

    it('複数の編集は、それぞれ別の行になる（順番は元の並び）', () => {
      setFoldPhaseForTests(CARD, (id) => (id === 'e1' || id === 'e2' ? 'showing' : 'filed'))
      appendNodes(CARD, [
        said('a1'),
        editNode('e1', 'src/a.ts', 1, 0, 'a1'),
        editNode('e2', 'src/b.ts', 2, 0, 'a1'),
      ])
      const previews = rowsOf(CARD).filter(
        (row): row is DiffPreviewRow => row.kind === 'diff-preview',
      )
      expect(previews.map((row) => row.ownerId)).toEqual(['e1', 'e2'])
    })

    it('開いた畳みの中でも、同じ差分の行が出る', () => {
      appendNodes(CARD, [said('a1'), editNode('e1', 'src/a.ts', 2, 1, 'a1')])
      toggleFold(CARD, foldOf().id)
      const owners = rowsOf(CARD)
        .filter((row): row is DiffPreviewRow => row.kind === 'diff-preview')
        .map((row) => row.ownerId)
      expect(owners).toEqual(['e1'])
    })

    it('差分の全文は toggleDiff で開き、まとめ行の開閉とは別', () => {
      setFoldPhaseForTests(CARD, () => 'showing')
      appendNodes(CARD, [said('a1'), editNode('e1', 'src/a.ts', 2, 1, 'a1')])
      toggleDiff(CARD, 'e1')
      const preview = rowsOf(CARD).find(
        (row): row is DiffPreviewRow => row.kind === 'diff-preview',
      )
      expect(preview?.expanded).toBe(true)
      // まとめ行は閉じたまま
      const activity = rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')
      expect(activity?.expanded).toBe(false)
    })
  })

  describe('途中の発言と最終回答', () => {
    const user = (id: string) => node(id, null, { kind: 'user_message', text: 'お願い' })
    const think = (id: string) => node(id, null, { kind: 'thinking', text: '考え中' })
    const shape = () =>
      rowsOf(CARD).map((row) => (row.kind === 'node' ? row.id : row.kind === 'activity' ? row.id : row.kind))

    it('自分の子にツールがある発言は畳みに入り、最後の最終回答だけが外に残る', () => {
      appendNodes(CARD, [user('u1'), said('a1', '調べます'), node('t1', 'a1', tool('ok')), said('a2', '終わりました')])
      expect(shape()).toEqual(['u1', 'fold', 'a2'])
      expect(foldOf().counts).toMatchObject({ remark: 1, ran: 1 })
    })

    it('後ろの兄弟にツールがある発言も畳みに入る', () => {
      appendNodes(CARD, [user('u1'), said('a1', '調べます'), node('t1', null, tool('ok')), said('a2', '終わりました')])
      expect(shape()).toEqual(['u1', 'fold', 'a2'])
      expect(foldOf().counts).toMatchObject({ remark: 1, ran: 1 })
    })

    it('利用者の発言の後ろにしかツールが無い発言は、最終回答のまま', () => {
      appendNodes(CARD, [user('u1'), said('a1', '答えです'), user('u2'), node('t1', null, tool('ok'))])
      expect(shape()).toEqual(['u1', 'a1', 'u2', 'fold'])
      expect(foldOf().counts.remark).toBe(0)
    })

    it('後ろに未知のレコードだけがあっても、最終回答は外に残る', () => {
      appendNodes(CARD, [
        user('u1'),
        said('a1', '答えです'),
        node('x1', null, { kind: 'unknown', record_type: 'mystery', raw: {} }),
      ])
      expect(shape()).toEqual(['u1', 'a1', 'fold'])
      expect(foldOf().counts).toMatchObject({ remark: 0, unknown: 1 })
    })

    it('利用者 → 思考 → A（ツール）→ 思考 → B（ツール）→ C は、畳み1つと C になり、開くと元の順で二重なく出る', () => {
      appendNodes(CARD, [
        user('u1'),
        think('k1'),
        said('A', 'Aです'),
        node('tA', 'A', tool('ok')),
        think('k2'),
        said('B', 'Bです'),
        node('tB', 'B', tool('ok')),
        said('C', '最終回答です'),
      ])
      expect(shape()).toEqual(['u1', 'fold', 'C'])
      expect(foldOf().counts).toMatchObject({ thinking: 2, remark: 2, ran: 2 })
      expect(foldOf().filedCount).toBe(6)

      toggleFold(CARD, foldOf().id)
      expect(shape()).toEqual([
        'u1',
        'fold',
        'k1',
        'A',
        `${ACTIVITY_ROW_PREFIX}tA`,
        'k2',
        'B',
        `${ACTIVITY_ROW_PREFIX}tB`,
        'C',
      ])
      const activities = rowsOf(CARD).filter((row): row is ActivityRow => row.kind === 'activity')
      expect(activities.flatMap((row) => row.members)).toEqual(['tA', 'tB'])
      const remark = rowsOf(CARD).find((row) => row.kind === 'node' && row.id === 'A')
      expect(remark?.kind === 'node' && remark.expanded).toBe(false)
      expect(remark?.kind === 'node' && remark.expandable).toBe(false)
      const last = rowsOf(CARD).find((row) => row.kind === 'node' && row.id === 'C')
      expect(last?.kind === 'node' && last.expanded).toBe(true)
    })

    it('結果待ちのツールを持つ発言は、畳みの外に残る', () => {
      appendNodes(CARD, [
        user('u1'),
        said('a1', '先に済んだ話'),
        node('t1', 'a1', tool('ok')),
        said('a2', 'いま実行します'),
        node('t2', 'a2', tool('pending')),
      ])
      expect(shape()).toEqual(['u1', 'fold', 'a2', `${ACTIVITY_ROW_PREFIX}t2`])
      expect(foldOf().counts).toMatchObject({ remark: 1, ran: 1 })
    })

    it('サブエージェントの中の途中の発言にも同じ規則が当たる', () => {
      appendNodes(CARD, [
        node('s1', null, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
        said('b1', 'やります', 's1'),
        node('t2', 'b1', tool('ok')),
        said('b2', '終わりました', 's1'),
      ])
      toggleFold(CARD, foldOf().id)
      toggleNode(CARD, 's1')
      expect(foldOf(1).counts.remark).toBe(1)
      expect(
        rowsOf(CARD).some((row) => row.kind === 'node' && row.id === 'b2'),
      ).toBe(true)
      expect(
        rowsOf(CARD).some((row) => row.kind === 'node' && row.id === 'b1'),
      ).toBe(false)
    })
  })

  describe('人以外が入れた吹き出し', () => {
    const user = (id: string) => node(id, null, { kind: 'user_message', text: 'お願い' })
    const bubble = (id: string, origin: Extract<Node, { kind: 'user_message' }>['origin'], parent: string | null = null) =>
      node(id, parent, { kind: 'user_message', text: '吹き出し', origin })
    const shape = () =>
      rowsOf(CARD).map((row) => (row.kind === 'node' ? row.id : row.kind === 'activity' ? row.id : row.kind))

    it.each([
      ['task_notification', { kind: 'task_notification' }],
      ['compact_summary', { kind: 'compact_summary' }],
    ] as const)('名乗りが %s の吹き出しは続きとみなし、前の本文も一緒に1つの畳みへ入れる', (_name, origin) => {
      appendNodes(CARD, [user('u1'), said('f1', '待っています'), bubble('b1', origin), said('g1', '本文G')])
      expect(shape()).toEqual(['u1', 'fold', 'g1'])
      expect(foldOf().counts).toMatchObject({ bubble: 1, remark: 1 })
      expect(foldOf().filedCount).toBe(2)
    })

    it.each([
      ['peer', { kind: 'peer', name: 'other' }],
      ['other', { kind: 'other', name: 'unknown-origin' }],
      ['injected', { kind: 'injected' }],
    ] as const)('名乗りが %s の吹き出しは、裏の作業が残っていなければ新しい依頼とみなし、前の最終回答を外に残す', (_name, origin) => {
      appendNodes(CARD, [user('u1'), said('f1', '最終回答F'), bubble('b1', origin), said('g1', '本文G')])
      expect(shape()).toEqual(['u1', 'f1', 'fold', 'g1'])
      expect(foldOf().counts).toMatchObject({ bubble: 1, remark: 0 })
    })

    const 裏 = (id: string, result: unknown, name = 'Bash'): TreeNode => {
      const base = tool('ok')
      return node(id, null, base.kind === 'tool_call' ? { ...base, name, result } : base)
    }
    const 知らせ = (id: string, task: string, status = '<status>completed</status>') =>
      node(id, null, {
        kind: 'user_message',
        text: `<task-notification><task-id>${task}</task-id>${status}</task-notification>`,
        origin: { kind: 'task_notification' },
      })

    it.each([
      ['Bash', { backgroundTaskId: 'w1' }],
      ['Monitor', { taskId: 'w1' }],
      ['Agent', { status: 'async_launched', agentId: 'w1' }],
      ['SendMessage', { resumedAgentId: 'w1' }],
    ])('裏の作業（%s）を待つ間に届いた他のセッションの連絡は、続きとみなす', (name, result) => {
      appendNodes(CARD, [
        user('u1'), 裏('t1', result, name), said('f1', '待っています'),
        bubble('b1', { kind: 'peer', name: 'other' }), said('g1', '了解'),
      ])
      expect(shape().filter((id) => id !== `${ACTIVITY_ROW_PREFIX}t1`)).toEqual(['u1', 'fold', 'g1'])
    })

    it('裏の作業が終わった後の連絡は、新しい依頼とみなす。途中経過の知らせでは終わったとみなさない', () => {
      const 前 = [user('u1'), 裏('t1', { backgroundTaskId: 'w1' }), said('a1', '待っています')]
      const 後 = [said('f1', '最終回答F'), bubble('b1', { kind: 'peer', name: 'other' }), said('g1', '了解')]
      appendNodes(CARD, [...前, 知らせ('n1', 'w1'), ...後])
      expect(shape()).toEqual(['u1', 'fold', 'f1', 'fold', 'g1'])
      resetTranscript(CARD)
      appendNodes(CARD, [...前, 知らせ('n1', 'w1', ''), ...後])
      expect(shape()).toEqual(['u1', 'fold', 'g1'])
    })

    it('止めた裏の作業は、残っていないものとして数える', () => {
      const 止める = node('s1', null, { kind: 'tool_call', name: 'TaskStop', input: { task_id: 'w1' }, result: null, status: 'ok', subagent: null })
      appendNodes(CARD, [
        user('u1'), 裏('t1', { backgroundTaskId: 'w1' }), 止める, said('f1', '最終回答F'),
        bubble('b1', { kind: 'peer', name: 'other' }), said('g1', '了解'),
      ])
      expect(shape()).toEqual(['u1', 'fold', 'f1', 'fold', 'g1'])
    })

    it('停止フックの差し戻しでは、裏の作業が残っていなければ、前の最終回答を隠さない', () => {
      const 差し戻し = node('b1', null, { kind: 'user_message', text: 'Stop hook feedback:\n後処理を行ってください', origin: { kind: 'injected' } })
      appendNodes(CARD, [user('u1'), said('f1', '最終回答F'), 差し戻し, said('g1', '後処理は要りません')])
      expect(shape()).toEqual(['u1', 'f1', 'fold', 'g1'])
    })

    it('やること一覧の道具が返す番号は、裏の作業に数えない', () => {
      appendNodes(CARD, [
        user('u1'), 裏('t1', { success: true, taskId: '1' }, 'TaskUpdate'), said('f1', '最終回答F'),
        bubble('b1', { kind: 'peer', name: 'other' }), said('g1', '了解'),
      ])
      expect(shape()).toEqual(['u1', 'fold', 'f1', 'fold', 'g1'])
    })

    it('知らせが届いただけで返事がまだ無い間は、前の本文を外に残す', () => {
      appendNodes(CARD, [user('u1'), said('f1', '待っています'), 知らせ('n1', 'w1')])
      expect(shape()).toEqual(['u1', 'f1', 'fold'])
      appendNodes(CARD, [node('k1', null, { kind: 'thinking', text: '考え' })])
      expect(shape()).toEqual(['u1', 'fold'])
    })

    it('返事をしなかった印だけの文では、前の最終回答を押し出さない', () => {
      appendNodes(CARD, [user('u1'), said('f1', '最終回答F'), 知らせ('n1', 'w1'), said('g1', 'No response requested.')])
      expect(shape()).toEqual(['u1', 'f1', 'fold'])
      expect(foldOf().counts).toMatchObject({ bubble: 1, remark: 1 })
    })

    it.each([
      ['考えた', () => [node('k1', null, { kind: 'thinking', text: '返事は要らない' })]],
      ['作業をした', () => [裏('t1', null)]],
    ])('返事をせずに%sだけのときも、前の最終回答が外に残る', (_name, 間) => {
      appendNodes(CARD, [user('u1'), said('f1', '最終回答F'), 知らせ('n1', 'w1'), ...間(), said('g1', 'No response requested.')])
      expect(shape()).toEqual(['u1', 'f1', 'fold'])
    })

    it('作業の直後に返事をしなかった印だけで終わったら、その印を外に残して何も無い依頼にしない', () => {
      appendNodes(CARD, [user('u1'), said('a1', '調べます'), 裏('t1', null), said('g1', 'No response requested.')])
      expect(shape()).toEqual(['u1', 'fold', 'g1'])
    })

    describe('開いたときの2段', () => {
      const 長い依頼 = () => [
        user('u1'), node('k1', null, { kind: 'thinking', text: '考え1' }), 裏('t1', { backgroundTaskId: 'w1' }), said('r1', '1つ目を待っています'),
        知らせ('n1', 'w1'), 裏('t2', { backgroundTaskId: 'w2' }), said('r2', '2つ目を待っています'),
        知らせ('n2', 'w2'), 裏('t3', null), said('g1', '終わりました'),
      ]
      const folds = () => rowsOf(CARD).filter((row) => row.kind === 'fold')

      it('閉じていれば1つの畳みと最終回答だけ。開くと、途中の報告と、その間の小さい畳みが今までどおり並ぶ', () => {
        appendNodes(CARD, 長い依頼())
        expect(shape()).toEqual(['u1', 'fold', 'g1'])
        expect(foldOf().counts).toMatchObject({ thinking: 1, remark: 2, bubble: 2, ran: 3 })
        toggleFold(CARD, foldOf().id)
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'r1', 'fold', 'r2', 'fold', 'fold-end', 'g1'])
        expect(folds().map((row) => row.kind === 'fold' && row.expanded)).toEqual([true, false, false, false])
        expect(foldSpansOf(CARD)).toEqual([{ from: 1, to: 7, level: 0 }])
      })

      it('中の小さい畳みとまとめ行を開いたとき、その範囲も1段深い面の範囲として数え、閉じると外の1つに戻る', () => {
        appendNodes(CARD, 長い依頼())
        toggleFold(CARD, foldOf().id)
        toggleFold(CARD, folds()[2]!.id)
        expect(foldSpansOf(CARD)).toEqual([{ from: 1, to: 9, level: 0 }, { from: 4, to: 6, level: 1 }])
        toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}t2`)
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'r1', 'fold', 'n1', `${ACTIVITY_ROW_PREFIX}t2`, 't2', 'r2', 'fold', 'fold-end', 'g1'])
        expect(foldSpansOf(CARD)).toEqual([{ from: 1, to: 10, level: 0 }, { from: 4, to: 7, level: 1 }, { from: 6, to: 7, level: 2 }])
        toggleFold(CARD, folds()[2]!.id)
        expect(foldSpansOf(CARD)).toEqual([{ from: 1, to: 7, level: 0 }])
      })

      it('中の小さい畳みは1つだけ開き、外を閉じると中も閉じる', () => {
        appendNodes(CARD, 長い依頼())
        const outer = foldOf().id
        toggleFold(CARD, outer)
        toggleFold(CARD, folds()[2]!.id)
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'r1', 'fold', 'n1', `${ACTIVITY_ROW_PREFIX}t2`, 'r2', 'fold', 'fold-end', 'g1'])
        toggleFold(CARD, folds()[2]!.id)
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'r1', 'fold', 'r2', 'fold', 'fold-end', 'g1'])
        toggleFold(CARD, folds()[2]!.id)
        toggleFold(CARD, outer)
        expect(shape()).toEqual(['u1', 'fold', 'g1'])
        toggleFold(CARD, outer)
        expect(folds().map((row) => row.kind === 'fold' && row.expanded)).toEqual([true, false, false, false])
      })

      it('読んでいる間に次の返事が届いても、開いていた中身は閉じない', () => {
        appendNodes(CARD, 長い依頼().slice(0, 4))
        toggleFold(CARD, foldOf().id)
        expect(shape()).toEqual(['u1', 'fold', 'k1', `${ACTIVITY_ROW_PREFIX}t1`, 'r1'])
        appendNodes(CARD, 長い依頼().slice(4, 7))
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'k1', `${ACTIVITY_ROW_PREFIX}t1`, 'r1', 'fold', 'fold-end', 'r2'])
      })

      it('後ろの畳みを開いて読んでいる間に前の報告が途中に変わったら、外を開いた形にして中身を見せ続ける', () => {
        appendNodes(CARD, 長い依頼().slice(0, 5))
        expect(shape()).toEqual(['u1', 'fold', 'r1', 'fold'])
        toggleFold(CARD, folds()[1]!.id)
        expect(shape()).toEqual(['u1', 'fold', 'r1', 'fold', 'n1'])
        appendNodes(CARD, 長い依頼().slice(5))
        expect(shape()).toEqual(['u1', 'fold', 'fold', 'r1', 'fold', 'n1', `${ACTIVITY_ROW_PREFIX}t2`, 'r2', 'fold', 'fold-end', 'g1'])
        toggleFold(CARD, folds()[2]!.id)
        expect(folds()[0]).toMatchObject({ expanded: true })
      })

      it('履歴の検索で、中の小さい畳みの奥の行まで開ける', () => {
        appendNodes(CARD, 長い依頼())
        expect(revealNode(CARD, 't2')).toBe(true)
        expect(rowsOf(CARD).some((row) => row.kind === 'node' && row.id === 't2')).toBe(true)
        expect(folds().map((row) => row.kind === 'fold' && row.expanded)).toEqual([true, false, true, false])
      })
    })

    it.each([
      ['human', { kind: 'human' }],
      ['unmarked', { kind: 'unmarked' }],
      ['sdk', { kind: 'sdk' }],
      ['subagent_prompt', { kind: 'subagent_prompt' }],
      ['interrupted', { kind: 'interrupted' }],
    ] as const)('名乗りが %s の吹き出しは外に残って区切りになる', (_name, origin) => {
      appendNodes(CARD, [said('f1', '最終回答F'), bubble('b1', origin), said('g1', '本文G')])
      expect(shape()).toEqual(['f1', 'b1', 'g1'])
    })

    it('スラッシュコマンドは、名乗りが機械でも外に残る', () => {
      appendNodes(CARD, [
        said('f1', '最終回答F'),
        node('c1', null, {
          kind: 'user_message',
          text: '/context',
          origin: { kind: 'injected' },
          command: { typed: '/context' },
        }),
        said('g1', '本文G'),
      ])
      expect(shape()).toEqual(['f1', 'c1', 'g1'])
    })

    it('本文・畳み・圧縮の要約・作業は、1つの畳みにまとまる', () => {
      appendNodes(CARD, [
        user('u1'),
        said('a1', '調べます'),
        node('t1', 'a1', tool('ok')),
        bubble('c1', { kind: 'compact_summary' }),
        node('t2', null, tool('ok')),
      ])
      expect(shape()).toEqual(['u1', 'fold'])
      expect(foldOf().counts).toMatchObject({ remark: 1, bubble: 1, ran: 2 })
      expect(foldOf().filedCount).toBe(4)
    })

    it('吹き出しの子のツールも同じ畳みに入り、開くと吹き出しは開閉の無い行で二重に出ない', () => {
      appendNodes(CARD, [
        user('u1'),
        bubble('b1', { kind: 'peer', name: null }),
        node('t1', 'b1', tool('ok')),
        said('g1', '終わりました'),
      ])
      expect(shape()).toEqual(['u1', 'fold', 'g1'])
      expect(foldOf().counts).toMatchObject({ bubble: 1, ran: 1 })
      toggleFold(CARD, foldOf().id)
      expect(shape()).toEqual(['u1', 'fold', 'b1', `${ACTIVITY_ROW_PREFIX}t1`, 'g1'])
      const row = rowsOf(CARD).find((candidate) => candidate.kind === 'node' && candidate.id === 'b1')
      expect(row?.kind === 'node' && row.expanded).toBe(false)
      expect(row?.kind === 'node' && row.expandable).toBe(false)
    })

    it('知らせの後に作業が始まったら、前の本文も途中の発言として1つの畳みへ入る', () => {
      appendNodes(CARD, [user('u1'), said('f1', '待っています'), bubble('b1', { kind: 'task_notification' }), node('t1', null, tool('ok'))])
      expect(shape()).toEqual(['u1', 'fold'])
      expect(foldOf().counts).toMatchObject({ bubble: 1, ran: 1, remark: 1 })
    })
  })

  describe('途中の発言を見せてからしまう', () => {
    const at = (id: string, parent: string | null, inner: Node): TreeNode => ({
      id,
      parent,
      node: inner,
      ts: 10,
      branch: 0,
    })
    const text = 'あ'.repeat(100)

    function stream(nodes: TreeNode[]) {
      const epoch = foldEpoch(CARD)!.epoch
      appendNodes(CARD, nodes, { source: 'stream', epoch })
    }

    beforeEach(() => {
      beginTranscriptEpoch(CARD, 1)
    })

    it('先に届いた発言に後からツールが届くと、入場済みの途中の発言の控えになり、結果待ちの間は外に残る', () => {
      stream([at('u1', null, { kind: 'user_message', text: 'お願い' }), at('a1', null, { kind: 'assistant_text', text })])
      expect(foldEpoch(CARD)!.entries.size).toBe(0)
      stream([at('t1', 'a1', tool('pending'))])
      const entry = foldEpoch(CARD)!.entries.get('a1')
      expect(entry).toMatchObject({ phase: 'held', remark: true, eligible: true, entered: true })
      expect(entry?.runningSince).toBeNull()
      expect(
        rowsOf(CARD).some((row) => row.kind === 'node' && row.id === 'a1'),
      ).toBe(true)
    })

    it('同じ届きでツールが付いた発言は、まだ入場していない', () => {
      stream([at('a1', null, { kind: 'assistant_text', text }), at('t1', 'a1', tool('pending'))])
      expect(foldEpoch(CARD)!.entries.get('a1')).toMatchObject({ remark: true, entered: false })
    })

    it('ツールの結果が届くと、思考やコマンドと同じ時間だけ見せる状態へ移る', () => {
      stream([at('a1', null, { kind: 'assistant_text', text }), at('t1', 'a1', tool('pending'))])
      stream([at('t1', 'a1', tool('ok'))])
      const entry = foldEpoch(CARD)!.entries.get('a1')
      expect(entry?.phase).toBe('showing')
      expect(entry?.remainingMs).toBe(4000)
    })

    it('反映を待つ間に4秒を過ぎた束は、開いた姿を作らずに畳みへ入れる', () => {
      const frames: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
      const unregister = registerFoldViewport(CARD, {
        before: () => {}, reset: () => {}, tick: () => {}, deadline: () => Infinity, busy: () => false,
      })
      stream([at('h1', null, { kind: 'thinking', text: '一つ目' })])
      now.mockReturnValue(3000)
      stream([at('h2', null, { kind: 'thinking', text: '二つ目' })])
      now.mockReturnValue(6000)
      for (const frame of frames.splice(0)) frame(0)
      expect(shape()).toEqual(['fold', 'h2'])
      expect(foldEpoch(CARD)!.entries.has('h1')).toBe(false)
      expect(dueAt(foldEpoch(CARD)!.entries.get('h2')!)).toBe(7000)
      unregister()
      now.mockRestore()
      vi.unstubAllGlobals()
    })

    it('履歴として読んだ発言には控えを作らず、最初から畳んだ形のまま', () => {
      appendNodes(CARD, [
        at('u1', null, { kind: 'user_message', text: 'お願い' }),
        at('a1', null, { kind: 'assistant_text', text }),
        at('t1', 'a1', tool('ok')),
        at('a2', null, { kind: 'assistant_text', text: '最終回答' }),
      ])
      expect(foldEpoch(CARD)!.entries.size).toBe(0)
      expect(shape()).toEqual(['u1', 'fold', 'a2'])
    })


    it('ストリームで届いた他セッションの吹き出しは、入場する控えを作り、見せてから畳みへしまわれる', () => {
      stream([
        at('b1', null, { kind: 'user_message', text, origin: { kind: 'peer', name: null } }),
      ])
      const entry = foldEpoch(CARD)!.entries.get('b1')
      expect(entry).toMatchObject({ remark: true, eligible: true, entered: false })
      expect(entry?.runningSince).not.toBeNull()
      expect(entry?.phase).toBe('showing')
      expect(entry?.remainingMs).toBe(4000)
      expect(shape()).toEqual(['fold', 'b1'])
      commitFoldBatch(CARD, foldEpoch(CARD)!.epoch, ['b1'], 'timeout')
      expect(foldEpoch(CARD)!.entries.has('b1')).toBe(false)
      expect(shape()).toEqual(['fold'])
    })

    it('吹き出しの子のツールが結果待ちの間は、吹き出しも外に残る', () => {
      stream([
        at('b1', null, { kind: 'user_message', text, origin: { kind: 'injected' } }),
        at('t1', 'b1', tool('pending')),
      ])
      expect(foldEpoch(CARD)!.entries.get('b1')?.phase).toBe('held')
      stream([at('t1', 'b1', tool('ok'))])
      expect(foldEpoch(CARD)!.entries.get('b1')?.phase).toBe('showing')
    })

    it('人が打った吹き出しには控えを作らない', () => {
      stream([at('u1', null, { kind: 'user_message', text, origin: { kind: 'human' } })])
      expect(foldEpoch(CARD)!.entries.size).toBe(0)
    })

    it('履歴として読んだ吹き出しは、最初から畳んだ形のまま', () => {
      appendNodes(CARD, [
        at('b1', null, { kind: 'user_message', text, origin: { kind: 'compact_summary' } }),
        at('a1', null, { kind: 'assistant_text', text: '本文' }),
      ])
      expect(foldEpoch(CARD)!.entries.size).toBe(0)
      expect(shape()).toEqual(['fold', 'a1'])
    })

    function shape() {
      return rowsOf(CARD).map((row) => (row.kind === 'node' ? row.id : row.kind))
    }
  })

  describe('畳みの行の深さ', () => {
    it('回答の子のツールをまとめた畳みは、回答と同じ深さ0になる', () => {
      appendNodes(CARD, [said('a1'), node('t1', 'a1', tool('ok')), said('a2', '終わりました')])
      expect(folds()).toHaveLength(1)
      expect(foldOf().depth).toBe(0)
      toggleFold(CARD, foldOf().id)
      const activity = rowsOf(CARD).find((row): row is ActivityRow => row.kind === 'activity')
      expect(activity?.depth).toBe(0)
    })

    it('根の思考から始まる畳みは、深さ0のまま', () => {
      appendNodes(CARD, [
        said('a1'),
        node('k1', null, { kind: 'thinking', text: '考え中' }),
        said('a2', '終わりました'),
      ])
      expect(folds()).toHaveLength(1)
      expect(foldOf().depth).toBe(0)
    })

    it('開いたサブエージェントの中の畳みは、挟む回答の行と同じ深さになる', () => {
      appendNodes(CARD, [
        node('s1', null, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
        said('b1', 'やります', 's1'),
        node('t2', 'b1', tool('ok')),
        said('b2', '終わりました', 's1'),
      ])
      toggleFold(CARD, foldOf().id)
      toggleNode(CARD, 's1')
      toggleFold(CARD, foldOf(1).id)
      const b1 = rowsOf(CARD).find((row) => row.kind === 'node' && row.id === 'b1')
      expect(b1?.kind === 'node' ? b1.depth : undefined).toBe(0)
      expect(folds()).toHaveLength(2)
      expect(foldOf(1).depth).toBe(0)
    })
  })
})

describe('同じ子の会話を2つの画面が開いているとき', () => {
  it('片方が閉じても行は残り、両方閉じたら捨てる', () => {
    appendNodes(CARD, [
      node('agent', null, tool('ok')),
      node('said', 'agent', { kind: 'assistant_text', text: '子の返事' }),
    ])
    const viewId = subagentViewId(CARD, 'agent')
    const first = mountSubagentView(CARD, 'agent')
    const second = mountSubagentView(CARD, 'agent')
    expect(getRows(viewId)).not.toHaveLength(0)
    first()
    expect(getRows(viewId)).not.toHaveLength(0)
    second()
    expect(getRows(viewId)).toHaveLength(0)
  })
})

describe('サブエージェントの会話の面', () => {
  const said = (id: string, text: string, parent: string | null = null) => node(id, parent, { kind: 'assistant_text', text })
  const agent = (id: string, parent: string) =>
    node(id, parent, { kind: 'tool_call', name: 'Agent', input: { description: '調査' }, result: '起こした', status: 'ok', subagent: null })
  const sub = (id: string, parent: string) =>
    node(id, parent, { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 })
  const ids = () => rowsOf(CARD).map((row) => row.id)
  const rowAt = (id: string) => rowsOf(CARD).find((row) => row.id === id)!

  it('見出し、開け閉めしないサブエージェントの見出し、面の中の会話、閉じた「入力・結果」の順に並ぶ', () => {
    appendNodes(CARD, [said('a1', '任せます'), agent('call', 'a1'), sub('s1', 'call'), said('c1', '子の返答', 's1')])
    openFolds()
    toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}call`)

    expect(ids().slice(ids().indexOf('call'))).toEqual(['call', 's1', 'c1', '#agent-detail:call'])
    expect(rowAt('call')).toMatchObject({ apart: true, expanded: true })
    expect(rowAt('s1')).toMatchObject({ expandable: false, expanded: true })
    expect(rowAt('#agent-detail:call')).toMatchObject({ kind: 'agent-detail', ownerId: 'call', expanded: false, depth: 0 })
    const s1 = ids().indexOf('s1')
    expect(panesOf(CARD)).toEqual([{ from: s1, to: s1 + 1, nest: 0, spans: [], panes: [] }])
  })

  it('サブエージェントの行が無い呼び出しは、行の中に入力と結果を出すまま', () => {
    appendNodes(CARD, [said('a1', '任せます'), agent('call', 'a1')])
    openFolds()
    toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}call`)
    toggleNode(CARD, 'call')

    expect((rowAt('call') as Extract<FlatRow, { kind: 'node' }>).apart).toBeUndefined()
    expect(rowsOf(CARD).some((row) => row.kind === 'agent-detail')).toBe(false)
    expect(panesOf(CARD)).toEqual([])
  })

  it('2体以上は見出しごとに開け閉めでき、開いた物だけが面を持つ', () => {
    appendNodes(CARD, [
      said('a1', '任せます'), agent('call', 'a1'),
      sub('s1', 'call'), said('c1', '1体目の返答', 's1'),
      sub('s2', 'call'), said('c2', '2体目の返答', 's2'),
    ])
    openFolds()
    toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}call`)
    expect(rowAt('s1')).toMatchObject({ expandable: true, expanded: false })
    expect(panesOf(CARD)).toEqual([])

    toggleNode(CARD, 's2')
    expect(ids().slice(ids().indexOf('s1'))).toEqual(['s1', 's2', 'c2', '#agent-detail:call'])
    expect(panesOf(CARD).map((pane) => [pane.from, pane.to])).toEqual([[ids().indexOf('s2'), ids().indexOf('c2')]])
  })

  it('面の中の畳みは面が段0から持ち、入れ子のサブエージェントは中の面になる', () => {
    appendNodes(CARD, [
      said('a1', '任せます'), agent('call', 'a1'), sub('s1', 'call'),
      said('c1', 'やります', 's1'), node('ct', 'c1', tool('ok')), said('c2', '起こします', 's1'),
      agent('call2', 'c2'), sub('s2', 'call2'), said('g1', '孫の返答', 's2'),
    ])
    openFolds()
    toggleActivity(CARD, `${ACTIVITY_ROW_PREFIX}call`)
    const outer = foldSpansOf(CARD).map(({ from, to, level }) => [from, to, level])
    const pane = panesOf(CARD)[0]!
    const closed = rowsOf(CARD).find((row): row is FoldRow => row.kind === 'fold' && ids().indexOf(row.id) > pane.from)!
    toggleFold(CARD, closed.id)

    const opened = panesOf(CARD)[0]!
    expect(foldSpansOf(CARD).map(({ from, level }) => [from, level])).toEqual(outer.map(([from, , level]) => [from, level]))
    expect(opened.spans[0]!.level).toBe(0)
    const call2 = rowsOf(CARD).find((row) => row.kind === 'activity' && row.members.includes('call2'))!
    toggleActivity(CARD, call2.id)
    const inner = panesOf(CARD)[0]!.panes[0]!
    expect(inner.nest).toBe(1)
    expect(rowsOf(CARD)[inner.from]!.id).toBe('s2')
    expect(rowsOf(CARD)[inner.to]!.id).toBe('g1')
  })

  it('面の中の行が増えても、面の下の畳みのIDは変わらない', () => {
    appendNodes(CARD, [
      said('a1', '任せます'), sub('s1', 'a1'), said('c1', '子の返答', 's1'),
      { ...node('t1', 'a1', tool('ok')), branch: 1 }, said('b2', '終わりました'),
    ])
    const folds = () => rowsOf(CARD).filter((row) => row.kind === 'fold').map((row) => row.id)
    toggleFold(CARD, folds()[0]!)
    toggleNode(CARD, 's1')
    expect(ids()).toContain('c1')
    const before = folds()
    expect(before).toHaveLength(2)
    appendNodes(CARD, [said('c2', '子の続き', 's1')])
    expect(ids()).toContain('c2')
    expect(folds()).toEqual(before)
  })
})
