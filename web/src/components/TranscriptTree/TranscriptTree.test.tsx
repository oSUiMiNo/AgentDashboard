import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { MessageOrigin, Node, TreeNode } from '@/lib/protocol'
import { BODY_FOLD_GRACE_LINES, BODY_FOLD_LINES, BODY_FOLD_LINES_THINKING, foldDecisionOf } from '@/lib/markdown'
import { TranscriptTree } from './TranscriptTree'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'

/**
 * 構造化ビューの表示（テスト計画フェーズ5「TranscriptTree」「diff表示」）。
 *
 * 確かめたいのは「掘れること」。ツールコールを開くと中身が出て、サブエージェントを開くと
 * その中の作業が見えること、という要件そのものを見る。
 */

const CARD = '11111111-2222-3333-4444-555555555555'

beforeEach(() => {
  clearAllTranscripts()
})

afterEach(() => {
  clearAllTranscripts()
})

/**
 * ストアは rAF でまとめてから反映するので、描画が追いつくまで待つ。
 *
 * rAF を同期実行に差し替える手は使えない。仮想化ライブラリがスクロール位置の
 * 調整に rAF を使っており、同期にすると自分を呼び続けて止まらなくなる。
 */
async function waitForRows(count: number) {
  await waitFor(() => {
    expect(screen.getByTestId('transcript-status').dataset.rowCount).toBe(String(count))
  })
}

function node(
  id: string,
  parent: string | null,
  inner: Node,
  branch = 0,
): TreeNode {
  return { id, parent, node: inner, ts: 0, branch }
}

/** ユーザ → アシスタント → ツールコール → サブエージェント → その中のツールコール。 */
function conversation(): TreeNode[] {
  return [
    node('u1', null, { kind: 'user_message', text: 'テストを直して' }),
    node('a1', null, { kind: 'assistant_text', text: 'まず失敗を確認します' }),
    node('t1', 'a1', {
      kind: 'tool_call',
      name: 'Edit',
      input: { file_path: '/work/calc.py' },
      result: {
        filePath: '/work/calc.py',
        originalFile: 'def add(a, b): return a - b\n',
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-def add(a, b): return a - b', '+def add(a, b): return a + b'],
          },
        ],
      },
      status: 'ok',
      subagent: null,
    }),
    node('t2', 'a1', {
      kind: 'tool_call',
      name: 'Agent',
      input: { description: '調査' },
      result: null,
      status: 'pending',
      subagent: {
        agent_type: 'general-purpose',
        transcript_path: 'subagents/agent-a1.jsonl',
        spawn_depth: 1,
      },
    }),
    node('agent:a1', 't2', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
    node('t3', 'agent:a1', {
      kind: 'tool_call',
      name: 'Read',
      input: { file_path: 'README.md' },
      result: { type: 'file' },
      status: 'ok',
      subagent: null,
    }),
  ]
}

function renderTree() {
  // WebSocket は張らない。購読の送信は繋がっていなければ黙って捨てられる
  const result = render(<TranscriptTree cardId={CARD} />)
  return result
}

function rowsOf(kind?: string) {
  const all = screen.queryAllByTestId('transcript-row')
  return kind ? all.filter((row) => row.dataset.kind === kind) : all
}

/**
 * 畳みを全部開く。
 *
 * **検査の中身は変えない。** 作業の行は畳みの一行へ入るようになったので、
 * 「しまう前と同じ部品」を出すために開いてから、元の検査をそのまま続ける。
 * 開いた中にまた畳みが現れたら（開いていた子の下など）、無くなるまで開く。
 */
async function openFolds() {
  for (let guard = 0; guard < 20; guard += 1) {
    const row = rowsOf('fold').find(
      (candidate) =>
        candidate.dataset.expanded !== 'true' && candidate.dataset.filedCount !== '0',
    )
    if (!row) {
      return
    }
    await userEvent.click(within(row).getByRole('button'))
  }
}

describe('構造化ビュー', () => {
  it('履歴が無いときは案内を出す', () => {
    renderTree()
    expect(screen.getByText(/まだ履歴がありません/)).toBeInTheDocument()
  })

  it('中身はまるごと 0.9 倍の器に入り、測る器はその外にある（要望73）', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)

    const rows = rowsOf()
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      // 行の中身は縮める器の中
      expect(row.closest('.transcript-scaled')).not.toBeNull()
      /*
        **測る器（`data-index` を持つ仮想表示の入れ物）は、縮める器の外。**
        中へ入れると、測った高さまで 0.9 倍になり、`translateY` が二重に縮む
      */
      const 測る器 = row.closest('[data-index]')
      expect(測る器).not.toBeNull()
      expect(測る器?.closest('.transcript-scaled')).toBeNull()
    }
  })

  it('会話の本文は既定で見えており、活動は1行にまとまる', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    // 発言2つ＋畳み1つ＋結果待ちの活動1つ。完了した編集は畳みへ入り、
    // 結果待ちの Agent は外に残る（設計§2・§5）
    await waitForRows(4)

    expect(rowsOf('user_message')).toHaveLength(1)
    expect(rowsOf('assistant_text')).toHaveLength(1)
    expect(rowsOf('tool_call')).toHaveLength(0)
    // しまえる物ができた時点で、畳みの見出しが場所を取る
    expect(rowByKind('fold').textContent).toContain('編集 1')
    expect(rowsOf('activity')).toHaveLength(1)
    expect(rowsOf('activity')[0].dataset.memberCount).toBe('1')

    // 開くと、束ねられていたツールコールが1行のまま2件になる（設計§2-3）
    await openFolds()
    expect(rowsOf('activity')[0].dataset.memberCount).toBe('2')
  })

  it('まとめ行を開くと、束ねられていたツールコールが並ぶ', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)

    await openFolds()
    const bundled = rowsOf('activity')[0]
    expect(bundled.dataset.expanded).toBe('false')
    await userEvent.click(within(bundled).getByRole('button'))
    expect(rowsOf('tool_call')).toHaveLength(2)
  })

  it('ツールコールは既定で閉じており、開くと中身が出る', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)
    await openFolds()
    await userEvent.click(within(rowsOf('activity')[0]).getByRole('button'))

    const edit = rowsOf('tool_call')[0]
    expect(edit.dataset.expanded).toBe('false')
    expect(within(edit).queryByTestId('diff-view')).toBeNull()

    await userEvent.click(within(edit).getByRole('button'))
    const opened = rowsOf('tool_call')[0]
    expect(opened.dataset.expanded).toBe('true')
    expect(within(opened).getByTestId('diff-view')).toBeInTheDocument()
  })

  it('サブエージェントを持つ呼び出しを開くと、中の会話がそのまま出て、中の作業まで掘れる', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)
    await openFolds()
    await userEvent.click(within(rowsOf('activity')[0]).getByRole('button'))

    expect(rowsOf('subagent')).toHaveLength(0)
    await userEvent.click(within(rowsOf('tool_call')[1]).getByRole('button'))
    expect(rowsOf('subagent')).toHaveLength(1)
    const pane = screen.getByRole('region', { name: 'サブエージェント「調査」の会話' })

    await openFolds()
    fireEvent.scroll(screen.getByTestId('transcript-tree'), { target: { scrollTop: 100_000 } })
    const inner = within(pane).getAllByTestId('transcript-row').find((row) => (row.textContent ?? '').includes('README.md'))
    if (!inner) {
      throw new Error('サブエージェントの中のまとめ行が無い')
    }

    // さらに開くと、中のツールコールそのものまで掘れる
    await userEvent.click(within(inner).getByRole('button'))
    const names = rowsOf('tool_call').map((row) => row.textContent ?? '')
    expect(names.some((text) => text.includes('Read'))).toBe(true)
  })

  it('「入力・結果」を開くと入力・結果・生の JSON が出て、閉じると消える', async () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '任せます' }),
      node('call', 'a1', { kind: 'tool_call', name: 'Agent', input: { description: '調査', prompt: '合言葉の指示' }, result: '起こした結果の字', status: 'ok', subagent: null }),
      node('s1', 'call', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
      node('c1', 's1', { kind: 'assistant_text', text: '子の返答' }),
    ])
    renderTree()
    await waitForRows(1)
    await openFolds()
    await userEvent.click(within(rowsOf('activity')[0]).getByRole('button'))
    const detail = () => rowsOf('agent-detail')[0]
    expect(detail().textContent).toContain('入力・結果')
    expect(screen.queryByText(/合言葉の指示/)).toBeNull()

    await userEvent.click(within(detail()).getByRole('button', { name: /入力・結果/ }))
    expect(detail().dataset.expanded).toBe('true')
    expect(within(detail()).getByText(/合言葉の指示/)).toBeInTheDocument()
    expect(within(detail()).getByText(/起こした結果の字/)).toBeInTheDocument()
    expect(within(detail()).getByRole('button', { name: /生の JSON/ })).toBeInTheDocument()

    await userEvent.click(within(detail()).getByRole('button', { name: /入力・結果/ }))
    expect(screen.queryByText(/合言葉の指示/)).toBeNull()
  })

  it('まとめ行の中身がサブエージェントの呼び出し1件なら、まとめ行を開くと中の会話まで出る', async () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '任せます' }),
      node('call', 'a1', { kind: 'tool_call', name: 'Agent', input: { description: '調査' }, result: '起こした', status: 'ok', subagent: null }),
      node('s1', 'call', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
      node('c1', 's1', { kind: 'assistant_text', text: '子の返答' }),
    ])
    renderTree()
    await waitForRows(1)
    await openFolds()
    await userEvent.click(within(rowsOf('activity')[0]).getByRole('button'))

    expect(within(screen.getByTestId('agent-pane')).getByText('子の返答')).toBeInTheDocument()
  })

  it('サブエージェントの会話の面のすぐ下の吹き出しは、面の中の行ではなく面の端を隣と見る', async () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '任せます' }),
      node('s1', 'a1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
      node('c1', 's1', { kind: 'assistant_text', text: '子の返答' }),
      node('p1', null, { kind: 'user_message', text: '隣の連絡', origin: { kind: 'peer', name: '隣' } } as Node),
      node('a2', null, { kind: 'assistant_text', text: '終わりました' }),
    ])
    renderTree()
    await waitForRows(2)
    await openFolds()
    await userEvent.click(within(rowsOf('subagent')[0]).getByRole('button', { name: /サブエージェント/ }))
    expect(within(screen.getByTestId('agent-pane')).getByText('子の返答')).toBeInTheDocument()
    expect(screen.getByText('隣の連絡').closest<HTMLElement>('[data-row-id]')!.dataset.above).toBe('face')
  })

  it('入れ子の深さが行に出る', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)
    expect(rowsOf('assistant_text')[0].dataset.depth).toBe('0')
    // 畳みは挟む回答の行と同じ深さ、まとめ行は束ねた子と同じ深さに置く（設計§2-4）
    expect(rowByKind('fold').dataset.depth).toBe('0')
    await openFolds()
    expect(rowsOf('activity')[0].dataset.depth).toBe('0')

    // 開いても深さは増えない
    await userEvent.click(within(rowsOf('activity')[0]).getByRole('button'))
    expect(rowsOf('activity')[0].dataset.depth).toBe('0')
    expect(rowsOf('tool_call')[0].dataset.depth).toBe('0')
  })

  it('行数を E2E から読めるように出しておく', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    // 仮想化していると DOM に全行が無いので、件数は属性で見せる
    await waitForRows(4)
  })

  it('パーサが縮退していても、セッションごとには知らせない（アプリ上部の1つに任せる）', () => {
    useWsStore.setState({ parserState: 'degraded', parserDetail: 'パーサが終了しました' })
    renderTree()
    expect(screen.queryByTestId('parser-degraded')).toBeNull()
    expect(screen.queryByText(/縮退/)).toBeNull()
    useWsStore.setState({ parserState: 'ok', parserDetail: null })
  })
})

/**
 * 本文の見せ方（テスト計画フェーズ4）。
 *
 * 確かめたいのは3つ。**整形されて出ること**、**同じ文字が二重に出ないこと**、そして
 * **`▸▾` と「続きを読む」が別の操作であること**。
 */

/** マークダウンの記法を一通り含む本文。 */
const MARKDOWN = [
  '## 見出し',
  '',
  '- 箇条書き1',
  '- 箇条書き2',
  '',
  '**強調**した文。',
  '',
  '| 列A | 列B |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '```js',
  'const a = 1',
  '```',
].join('\n')

/**
 * しきい値を超える本文。冒頭は必ず整形できる形にしてある。
 *
 * 長さを**しきい値から作る**ので、実機で 75行 を決め直してもこの土台は追随する。
 * **猶予まで含めて1行超える**ようにしてある（超えないと畳まれない）。
 */
const LONG = `${MARKDOWN}\n\n${Array.from(
  { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 1 },
  () => 'ながい本文。',
).join('\n')}`

/**
 * 行の見出しや開け閉めのボタン。**発言に足したコピーのボタン（`copy-message`）・巻き戻しの入口
 * （`rewind-open`）と、コードブロックのコピーのボタン（`copy-code`）は数えない**——これらの試験が見ているのは「見出しの行が無い」ことで、
 * ボタンが1つも無いことではない。
 */
function 見出しのボタン(row: HTMLElement) {
  return within(row)
    .queryAllByRole('button')
    .filter((button) => {
      const id = button.getAttribute('data-testid')
      return id !== 'copy-message' && id !== 'copy-code' && id !== 'rewind-open'
    })
}

function rowByKind(kind: string) {
  const row = rowsOf(kind)[0]
  if (!row) {
    throw new Error(`行が無い：${kind}`)
  }
  return row
}

describe('本文を整形して出す', () => {
  it('アシスタントの本文が要素として出る', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: MARKDOWN })])
    renderTree()
    await waitForRows(1)

    const row = rowByKind('assistant_text')
    expect(within(row).getByRole('heading', { level: 2 })).toHaveTextContent('見出し')
    expect(within(row).getAllByRole('listitem')).toHaveLength(2)
    expect(within(row).getByRole('table')).toBeInTheDocument()
    expect(within(row).getByText('強調').tagName).toBe('STRONG')
    expect(row.querySelector('pre code')).not.toBeNull()
    // 記号のまま並んでいないこと（`##` や `**` が字面で出ていたら整形されていない）
    expect(row.textContent).not.toContain('## 見出し')
  })

  it('利用者の本文も同じように整形される', async () => {
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: MARKDOWN })])
    renderTree()
    await waitForRows(1)
    expect(within(rowByKind('user_message')).getByRole('heading', { level: 2 })).toBeInTheDocument()
  })

  it('行が空いていなくても、改行が改行として出る', async () => {
    // マークダウンの決まりでは素の改行は繋がってしまう。**打ったとおりに見せる**ほうを採る
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'あいう\nかきく\nさしす' })])
    renderTree()
    await waitForRows(1)

    const body = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(body.querySelectorAll('br')).toHaveLength(2)
  })

  it('利用者の本文でも改行が出る', async () => {
    // **同じ部品・同じ配列を通る**ので、片方だけ直る形が構造的に作れない
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: 'あいう\nかきく' })])
    renderTree()
    await waitForRows(1)

    const body = within(rowByKind('user_message')).getByTestId('row-body')
    expect(body.querySelectorAll('br')).toHaveLength(1)
  })

  it('囲みコードと表の中では、改行が二重にならない', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: MARKDOWN })])
    renderTree()
    await waitForRows(1)

    const row = rowByKind('assistant_text')
    expect(row.querySelector('pre')?.querySelectorAll('br')).toHaveLength(0)
    expect(within(row).getByRole('table').querySelectorAll('br')).toHaveLength(0)
  })

  it('思考は押さなくても全文が整形されて出て、見出しも札も持たない', async () => {
    // 2026-12-03 の利用者の指定「『思考 >』っていうの要らない。思考の本文はちゃんと表示しといて
    // ほしい」。**かつては先頭1行だけを覗かせ、見出しの記号で全文を開いていた**
    appendNodes(CARD, [node('k1', null, { kind: 'thinking', text: MARKDOWN })])
    renderTree()
    await waitForRows(1)
    await openFolds()

    const row = rowByKind('thinking')
    expect(within(row).getByRole('heading', { level: 2 })).toBeInTheDocument()
    expect(within(row).getAllByRole('listitem')).toHaveLength(2)
    expect(within(row).getByRole('table')).toBeInTheDocument()

    // 2026-12-28 の利用者の指定「この「思考」って表示はもう不要」
    expect(見出しのボタン(row)).toHaveLength(0)
    expect(row.textContent).not.toContain('思考')
    expect(row.querySelector('.chevron-mark')).toBeNull()
    expect(row.dataset.expandable).toBe('false')
    // 短い思考は畳まない（「続きを読む」も出ない）
    expect(within(row).queryByTestId('body-toggle')).toBeNull()
  })

  it('ツールコールの中身は整形しない', async () => {
    // 入力・結果・差分は本文ではない。ここまで整形すると、JSON の記号が消えて読めなくなる。
    // **組で出すのは「項目名と値に分ける」だけで、マークダウンは掛けない**
    appendNodes(CARD, [
      node('t1', null, {
        kind: 'tool_call',
        name: 'Bash',
        input: { command: '## echo **hi**' },
        result: null,
        status: 'ok',
        subagent: null,
      }),
    ])
    renderTree()
    // 根の直下のツールコールも束ねられるので、まず開く（設計§2-3）
    await waitForRows(1)
    await openFolds()
    await userEvent.click(within(rowByKind('activity')).getByRole('button'))

    await userEvent.click(within(rowByKind('tool_call')).getByRole('button'))
    const row = rowByKind('tool_call')
    // 整形する本文には `row-body` の器が付く。ツールの中身は素の値のまま
    expect(within(row).queryByTestId('row-body')).toBeNull()
    // 項目名と値の組で出る（記号はそのまま）
    expect(row.querySelector('.record-fields')).not.toBeNull()
    expect(row.textContent).toContain('command')
    expect(row.textContent).toContain('## echo **hi**')
    // マークダウンの見出しになっていない
    expect(within(row).queryByRole('heading')).toBeNull()
    // 字面をそのまま確かめたいときのために、生の JSON も開ける（値を削らない）
    expect(within(row).getByTestId('raw-json-toggle')).toBeInTheDocument()
    await userEvent.click(within(row).getByTestId('raw-json-toggle'))
    expect(rowByKind('tool_call').querySelector('pre')?.textContent).toContain(
      '"command": "## echo **hi**"',
    )
  })

  it('未知のレコードは、開くと項目名と値の組で出て、生の JSON も全文で読める', async () => {
    const raw = {
      type: 'mystery',
      hash: 'abcdef',
      message: { role: 'user' },
      tail: ['x', 'y'],
    }
    appendNodes(CARD, [node('x1', null, { kind: 'unknown', record_type: 'mystery', raw })])
    renderTree()
    await waitForRows(1)
    // 未知のレコードもまとめ行へ束ねられる。畳みを開き、まとめ行を開くと中の行が出る
    await openFolds()
    await userEvent.click(within(rowByKind('activity')).getByRole('button'))
    // 行そのものも開く（中身は開いたときだけ出る）
    await userEvent.click(within(rowByKind('unknown')).getByRole('button'))

    const row = rowByKind('unknown')
    // 高さの上限を持つ箱に入れる（1件の記録が画面を丸ごと占有しない）
    expect(row.querySelector('.max-h-64')).not.toBeNull()
    // 種別名は見出しの札として残る
    expect(within(row).getByTestId('record-type').textContent).toBe('mystery')
    // 項目名と値
    expect(within(row).getByText('hash')).toBeInTheDocument()
    expect(within(row).getByText('abcdef')).toBeInTheDocument()
    expect(within(row).getByText('role')).toBeInTheDocument()
    expect(within(row).getByText('user')).toBeInTheDocument()
    // 生の JSON は畳んであり、押すと全文が出る（開いた状態はストアが持つ）
    expect(row.textContent).not.toContain('"tail"')
    await userEvent.click(within(row).getByTestId('raw-json-toggle'))
    const opened = rowByKind('unknown')
    expect(within(opened).getByTestId('raw-json-toggle')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(opened.querySelector('pre')?.textContent).toBe(JSON.stringify(raw, null, 2))
  })
})

describe('二重が消えて、全文が読める', () => {
  it.each([
    ['user_message', { kind: 'user_message', text: '一度きりの文' } as Node],
    ['assistant_text', { kind: 'assistant_text', text: '一度きりの文' } as Node],
  ])('%s には見出しの行が無く、本文が1度だけ出る', async (kind, inner) => {
    // **発言には見出しを付けない**（設計§5-3）。利用者は右の吹き出し、アシスタントは
    // 本文そのもので読み分けるので、横に同じ文字を並べる余地がそもそも無くなった
    appendNodes(CARD, [node('n1', null, inner)])
    renderTree()
    await waitForRows(1)

    const row = rowByKind(kind)
    expect(見出しのボタン(row)).toHaveLength(0)
    expect(row.textContent).toContain('一度きりの文')
    // 本文は `row-body` の器に1つだけ
    expect(within(row).getAllByTestId('row-body')).toHaveLength(1)
  })

  it('利用者の発言は右寄せの吹き出しになる', async () => {
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: 'こちらの指示' })])
    renderTree()
    await waitForRows(1)
    expect(within(rowByKind('user_message')).getByTestId('user-bubble')).toBeInTheDocument()
  })

  it('アシスタントの本文は吹き出しにしない', async () => {
    // 吹き出しは利用者の発言だけ。両方を箱に入れると、どちらが誰か読めなくなる
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'あちらの返事' })])
    renderTree()
    await waitForRows(1)
    expect(within(rowByKind('assistant_text')).queryByTestId('user-bubble')).toBeNull()
  })

  it('まとめ行は「やったこと」を出し、ツールの要約は開けば残る', async () => {
    // 否定側だけを見ていると、要約を丸ごと消す実装でも通ってしまう
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)

    // 畳みの一行はツール名を出さず、種類と件数で「やったこと」を書く（設計§3）
    const fold = rowByKind('fold')
    expect(fold.textContent).toContain('編集 1')
    // 差分の合計も出る（+1 −1）
    expect(within(fold).getByTestId('fold-diff').textContent).toContain('+1')

    // 開いた中は、しまう前と同じ「編集済み calc.py」
    await openFolds()
    const bundled = rowsOf('activity')[0]
    expect(bundled.textContent).toContain('編集済み calc.py')
    expect(within(bundled).getByTestId('activity-diff').textContent).toContain('+1')

    await userEvent.click(within(bundled).getByRole('button'))
    expect(within(rowsOf('tool_call')[0]).getAllByRole('button')[0].textContent).toContain(
      '/work/calc.py',
    )
  })

  it('子を持たない本文でも全文が読める', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: '子のいない報告' })])
    renderTree()
    await waitForRows(1)
    expect(rowByKind('assistant_text').textContent).toContain('子のいない報告')
  })

  it('子を持つ本文（途中の発言）でも、畳みを開けば全文が読める', async () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '子のいる前置き' }),
      node('t1', 'a1', {
        kind: 'tool_call',
        name: 'Read',
        input: { file_path: 'x' },
        result: null,
        status: 'ok',
        subagent: null,
      }),
      node('a2', null, { kind: 'assistant_text', text: '最終回答' }),
    ])
    renderTree()
    await waitForRows(2)
    await openFolds()
    expect(rowByKind('assistant_text').textContent).toContain('子のいる前置き')
  })
})

describe('子の開け閉めと「続きを読む」は別の操作', () => {
  it('しきい値以内の本文には、本文を開く操作が出ない', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'みじかい' })])
    renderTree()
    await waitForRows(1)
    expect(screen.queryByTestId('body-toggle')).toBeNull()
  })

  it('しきい値を超えると「続きを読む」が出て、押すと全文になる', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    const folded = rowByKind('assistant_text').textContent ?? ''
    expect(folded.length).toBeLessThan(LONG.length)
    expect(screen.getByTestId('body-toggle')).toHaveTextContent('続きを読む')

    await userEvent.click(screen.getByTestId('body-toggle'))
    expect(screen.getByTestId('body-toggle')).toHaveTextContent('畳む')
    expect((rowByKind('assistant_text').textContent ?? '').length).toBeGreaterThan(folded.length)
  })

  it('まとめ行を開け閉めしても、本文は隠れない', async () => {
    // 本文を `expanded` で囲い直すと、ここだけが落ちる
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: '畳んでも読める本文' }),
      node('t1', 'a1', {
        kind: 'tool_call',
        name: 'Read',
        input: { file_path: 'x' },
        result: null,
        status: 'ok',
        subagent: null,
      }),
      node('a2', null, { kind: 'assistant_text', text: '最終回答' }),
    ])
    renderTree()
    await waitForRows(2)
    await openFolds()

    await userEvent.click(within(rowByKind('activity')).getByRole('button'))
    expect(rowsOf('tool_call')).toHaveLength(1)
    await userEvent.click(within(rowByKind('activity')).getByRole('button'))
    // 子は畳まれ、本文は残る
    expect(rowsOf('tool_call')).toHaveLength(0)
    expect(rowByKind('assistant_text').textContent).toContain('畳んでも読める本文')
  })

  it('子を持つ本文にも、開け閉めのボタンが出ない', async () => {
    // 子はまとめ行へ移ったので、本文の行は「開けば出るもの」を持たない（設計§2-5）。
    // 要望1（本文にトグルを出さない）が、この帰結として満たされる
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: 'ひとりごと' }),
      node('t1', 'a1', {
        kind: 'tool_call',
        name: 'Read',
        input: { file_path: 'x' },
        result: null,
        status: 'ok',
        subagent: null,
      }),
      node('a2', null, { kind: 'assistant_text', text: '最終回答' }),
    ])
    renderTree()
    await waitForRows(2)
    await openFolds()
    expect(見出しのボタン(rowByKind('assistant_text'))).toHaveLength(0)
  })

  it('利用者の本文に子がついても、本文は隠れない', async () => {
    // 未知レコードは直前の利用者の本文の子になる（フェーズ1 の実測）
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: '子がついた指示' }),
      node('x1', 'u1', { kind: 'unknown', record_type: 'mystery', raw: {} }),
    ])
    renderTree()
    await waitForRows(2)
    await openFolds()

    // 未知のレコードもまとめ行へ束ねられる。開け閉めしても発言は残る
    await userEvent.click(within(rowByKind('activity')).getByRole('button'))
    expect(rowByKind('user_message').textContent).toContain('子がついた指示')
  })
})

describe('生の HTML', () => {
  it('`<br/>` は改行として出る', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'まえ<br/>あと' })])
    renderTree()
    await waitForRows(1)

    const row = rowByKind('assistant_text')
    expect(row.querySelector('br')).not.toBeNull()
    expect(row.textContent).not.toContain('<br/>')
  })

  it('それ以外の HTML は字面として出る', async () => {
    // ここで消すと、消えたことに利用者が気づけない（履歴には「生テキストで見る」が無い）
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'まえ<span>なか</span>あと' })])
    renderTree()
    await waitForRows(1)

    const body = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(body.textContent).toContain('<span>')
    expect(body.querySelector('span')).toBeNull()
  })

  it('`<script>` は要素として描かれない', async () => {
    appendNodes(CARD, [
      node('a1', null, { kind: 'assistant_text', text: 'まえ<script>alert(1)</script>あと' }),
    ])
    renderTree()
    await waitForRows(1)

    const row = rowByKind('assistant_text')
    expect(row.querySelector('script')).toBeNull()
    expect(row.textContent).toContain('<script>')
  })
})

/**
 * 見出しと記号（テスト計画フェーズ5「見出しと記号」「吹き出しと主従」・設計§5）。
 *
 * **無くなったことは、無くなった側で見ないと守れない。** 絵文字も `▸▾` も「出ていない」が
 * 約束なので、置き換えたほうだけを見ていると、うっかり戻したときに誰も気づかない。
 */
describe('見出しと記号', () => {
  /** 全廃した絵文字（設計§5-1）。 */
  const 消した絵文字 = ['👤', '🤖', '💭', '🔧', '🧩', '❔']

  it('絵文字も `▸▾` も、どこにも出ていない', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)
    await openFolds()

    // まとめ行を開いて、ツールコールとサブエージェントの見出しまで出しておく
    for (const row of rowsOf('activity')) {
      await userEvent.click(within(row).getByRole('button'))
    }
    const 画面 = rowsOf()
      .map((row) => row.textContent ?? '')
      .join('')
    for (const 絵文字 of [...消した絵文字, '▸', '▾']) {
      expect(画面).not.toContain(絵文字)
    }
  })

  it('記号は `›`／`⌄` で、テキストの後ろに置かれる', async () => {
    // **右端揃えにしない**（設計§5-2）。深いところで字下げが積み上がると尻の記号が潰れ、
    // 横並びでは列が狭くてテキストと遠く離れる
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)

    const まとめ = rowsOf('activity')[0]!
    const ボタン = within(まとめ).getByRole('button')
    expect(ボタン.textContent).toContain('›')
    // 記号は中身の最後。間に伸びる詰め物（`flex-1`）を挟むと右端へ飛ぶ
    expect(ボタン.lastElementChild?.textContent).toBe('›')

    await userEvent.click(ボタン)
    expect(within(rowsOf('activity')[0]!).getByRole('button').textContent).toContain('⌄')
  })

  it('見出しは、発言以外にだけ残る', async () => {
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)
    await openFolds()

    // 発言には見出しの行が無い（本文だけ）
    expect(見出しのボタン(rowByKind('user_message'))).toHaveLength(0)
    expect(見出しのボタン(rowByKind('assistant_text'))).toHaveLength(0)
    // まとめ行には見出しが残る
    expect(within(rowByKind('activity')).getByRole('button').textContent).toContain('編集済み')
  })

  it('吹き出しは幅いっぱいにならない', async () => {
    // 幅いっぱいだと右寄せであることが読み取れない（設計§5-3）
    appendNodes(CARD, [node('u1', null, { kind: 'user_message', text: 'みじかい' })])
    renderTree()
    await waitForRows(1)

    expect(screen.getByTestId('user-bubble').className).toContain('max-w-[70%]')
  })

  it('主従はウェイトと明度で付ける（発言は強く、活動は弱く）', async () => {
    // **箱にも罫線にも頼らない**（設計§5-3）。同じ見た目になったらこの行が落ちる
    appendNodes(CARD, conversation())
    renderTree()
    await waitForRows(4)

    const 発言 = within(rowByKind('assistant_text')).getByTestId('row-body').className
    const 活動 = within(rowByKind('activity')).getByRole('button').textContent
    // **アシスタントの本文は 350**（利用者の指定・2026-12-03・2026-12-06）。主従は明度（`text-foreground` と `text-fold-muted`）で付けている
    expect(発言).toContain('font-[350]')
    expect(発言).not.toContain('font-medium')
    expect(発言).toContain('text-foreground')
    // 利用者の吹き出しは頼まれていないので据え置き
    expect(within(rowByKind('user_message')).getByTestId('row-body').className).toContain(
      'font-medium',
    )
    expect(活動).toBeTruthy()
    // **畳まれた行の要約は専用のトークンで沈める**（細かい修正 項目8）。
    // `--muted-foreground` から `--fold-muted` へ移したのは、あちらが30ファイル・
    // 117箇所で使われており、動かすと画面中が同じだけ沈むため。
    // **この行が見ているのは「発言より弱いこと」**で、そこは変わっていない
    expect(
      within(rowByKind('activity')).getByRole('button').firstElementChild?.className,
    ).toContain('text-fold-muted')
  })
})

/**
 * 畳んだ本文の末尾に敷くフェード（テスト計画フェーズ5「マスク」・設計§6）。
 *
 * **見た目そのものは jsdom では測れない**（`mask-image` の効きも帯の高さも実際には描かれない）。
 * ここで固定するのは**どの行に出て、どの行に出ないか**——マスクの有無が「続きがあるか」と
 * 1対1であること、という約束のほうである。実際に帯が見えるかは E2E と実機の仕事。
 */
describe('畳んだ本文のフェード', () => {
  /** ちょうど猶予に収まり、畳まれない本文。 */
  const GRACE = Array.from(
    { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES },
    () => 'ぎりぎり',
  ).join('\n')

  /**
   * 帯を敷く**器**を引く（フェーズ11・設計§6-7-2）。
   *
   * 帯は本文の箱（`row-body`）ではなく**器そのもの**に敷く。本文の箱に敷くと、
   * 吹き出しの内側余白のぶんだけ左右と下が届かず「中に貼った紙」に見える。
   */
  function shellOf(kind: 'assistant_text' | 'user_message'): HTMLElement {
    const row = rowByKind(kind)
    const shell =
      kind === 'user_message'
        ? within(row).getByTestId('user-bubble')
        : row.querySelector<HTMLElement>('.body-shell')
    if (!shell) {
      throw new Error(`帯の器が見つからない（${kind}）`)
    }
    return shell
  }

  it('畳んだ本文にだけフェードが付く', async () => {
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    const body = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(body.dataset.fade).toBe('shallow')
    expect(shellOf('assistant_text').className).toContain('body-fade')
  })

  it('帯は器に敷き、本文の箱には敷かない', async () => {
    // **これが落ちるのは、帯を `row-body` へ戻したとき**（壊し方①）。器へ敷いていないと
    // 吹き出しの内側余白のぶんだけ左右と下が届かず、要望①が満たせない
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: LONG }),
      node('a1', null, { kind: 'assistant_text', text: LONG }),
    ])
    renderTree()
    await waitForRows(2)

    for (const kind of ['user_message', 'assistant_text'] as const) {
      expect(shellOf(kind).className).toContain('body-fade')
      expect(within(rowByKind(kind)).getByTestId('row-body').className).not.toContain('body-fade')
    }
  })

  it('畳んでいるあいだだけ、帯に押す面が出る', async () => {
    // 要望10。**擬似要素では押せない**ので実要素で足してある（設計§6-7-5）。
    // 開けば帯が無くなるので、押す面も消える
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    expect(screen.getByTestId('body-hitbox')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('body-toggle'))
    expect(screen.queryByTestId('body-hitbox')).toBeNull()
  })

  it('押す面を押すと本文が開く', async () => {
    // **これが要望10 の本体。**「続きを読む」の文字をピンポイントで突かなくても開く
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    await userEvent.click(screen.getByTestId('body-hitbox'))
    expect(screen.getByTestId('body-toggle')).toHaveTextContent('畳む')
  })

  it('畳まない本文には押す面を出さない', async () => {
    // 帯が無いところに押す面だけ在ると、**押しても何も起きない面**になる
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 'みじかい' })])
    renderTree()
    await waitForRows(1)

    expect(screen.queryByTestId('body-hitbox')).toBeNull()
  })

  it('「続きを読む」は帯の上へ重なり、開くと流れへ戻る', async () => {
    // 要望②（マスクの中に書いてある感じ）。**重ねるのは畳んでいるあいだだけ**——
    // 開いているときは重ねる相手（帯）が無い
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    const toggle = screen.getByTestId('body-toggle')
    expect(toggle.className).toContain('body-toggle-float')

    await userEvent.click(toggle)
    expect(screen.getByTestId('body-toggle').className).not.toContain('body-toggle-float')
  })

  it('開くとフェードが消え、畳み直すと戻る', async () => {
    // 「フェードしている＝まだ続きがある」を守るのは、開いた側でも同じ（設計§6-4）
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    await userEvent.click(screen.getByTestId('body-toggle'))
    const opened = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(opened.dataset.fade).toBeUndefined()
    expect(shellOf('assistant_text').className).not.toContain('body-fade')

    await userEvent.click(screen.getByTestId('body-toggle'))
    expect(within(rowByKind('assistant_text')).getByTestId('row-body').dataset.fade).toBe('shallow')
  })

  it('猶予に入って畳まなかった本文には出ない', async () => {
    // **これが落ちるのは、畳んだかどうかではなく長さでフェードを決めたとき。**
    // 猶予の本文は最後まで出ているので、フェードすると「続きがある」という嘘になる
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: GRACE })])
    renderTree()
    await waitForRows(1)

    expect(screen.queryByTestId('body-toggle')).toBeNull()
    const body = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(body.dataset.fade).toBeUndefined()
    expect(shellOf('assistant_text').className).not.toContain('body-fade')
  })

  it('長い思考は発言と同じく畳まれ、思考の箱に帯と「続きを読む」が出て、押すと全文になる', async () => {
    // 2026-12-03 の利用者の指定「長い吹き出しをおりたたんでいる仕組みと同じように、それぞれの
    // 思考文の下部に、展開トグルボタンみたいなのを付ければシンプルに済む」。
    //
    // **帯は思考の箱（器を持たない `row-shell`）に敷く。** 敷き忘れると `--fade-band` と
    // `position: relative` が無く、押す面と「続きを読む」が思考の外へ飛ぶ（jsdom は位置を
    // 測れないので、ここではクラスが付いていることまでを見る）
    const 長い思考 = Array.from(
      { length: BODY_FOLD_LINES_THINKING + BODY_FOLD_GRACE_LINES + 1 },
      (_, i) => `考えの${i}行目`,
    ).join('\n')
    appendNodes(CARD, [node('t1', null, { kind: 'thinking', text: 長い思考 })])
    renderTree()
    await waitForRows(1)
    await openFolds()

    const row = rowByKind('thinking')
    const body = within(row).getByTestId('row-body')
    expect(body.dataset.fade).toBe('shallow')
    expect(body.parentElement?.className).toContain('body-fade')
    expect(within(row).getByTestId('body-hitbox')).toBeInTheDocument()
    expect(row.textContent).not.toContain(`考えの${BODY_FOLD_LINES_THINKING + 1}行目`)

    await userEvent.click(within(row).getByTestId('body-toggle'))
    const opened = rowByKind('thinking')
    expect(opened.textContent).toContain(`考えの${BODY_FOLD_LINES_THINKING + BODY_FOLD_GRACE_LINES}行目`)
    expect(within(opened).getByTestId('body-toggle')).toHaveTextContent('畳む')
    expect(within(opened).getByTestId('row-body').dataset.fade).toBeUndefined()
  })

  it('猶予に収まる思考は畳まない', async () => {
    const ぎりぎり = Array.from(
      { length: BODY_FOLD_LINES_THINKING + BODY_FOLD_GRACE_LINES },
      (_, i) => `考えの${i}行目`,
    ).join('\n')
    appendNodes(CARD, [node('t1', null, { kind: 'thinking', text: ぎりぎり })])
    renderTree()
    await waitForRows(1)
    await openFolds()

    const row = rowByKind('thinking')
    expect(within(row).queryByTestId('body-toggle')).toBeNull()
    expect(within(row).getByTestId('row-body').dataset.fade).toBeUndefined()
  })

  it('残りが多い本文では深い段になる', async () => {
    // 3段が実際に描き分けられていること（`fadeDepth` の単体だけでは配線を見ていない）
    const 度を超えて長い = Array.from({ length: 400 }, () => 'ながい本文。').join('\n')
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: 度を超えて長い })])
    renderTree()
    await waitForRows(1)

    const body = within(rowByKind('assistant_text')).getByTestId('row-body')
    expect(body.dataset.fade).toBe('deep')
    expect(shellOf('assistant_text').className).toContain('body-fade-deep')
  })
})

describe('状態の持ち場', () => {
  it('本文を開け閉めしても、行が作り直されない', async () => {
    // 行の同一性はノードIDで見ている。添字にすると、実測した高さが捨てられる
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    renderTree()
    await waitForRows(1)

    const before = rowByKind('assistant_text')
    await userEvent.click(screen.getByTestId('body-toggle'))
    expect(rowByKind('assistant_text')).toBe(before)
  })

  it('描き直しても畳み方が変わらない', async () => {
    // 開閉をコンポーネントの状態に置くと、画面の外へ出た行が戻ってきたときに畳み直される。
    // ストアに置いてあるので、丸ごと作り直しても残る
    appendNodes(CARD, [node('a1', null, { kind: 'assistant_text', text: LONG })])
    const first = renderTree()
    await waitForRows(1)
    await userEvent.click(screen.getByTestId('body-toggle'))
    expect(screen.getByTestId('body-toggle')).toHaveTextContent('畳む')

    first.unmount()
    renderTree()
    await waitForRows(1)
    expect(screen.getByTestId('body-toggle')).toHaveTextContent('畳む')
  })
})

/** 実効行数がちょうど `count` になる本文（畳みの境目を字で書くため）。 */
function linesOf(count: number): string {
  return Array.from({ length: count }, (_, i) => `${i + 1}行目`).join('\n')
}

/**
 * 人が打っていないものの見分け
 * （`人が打っていないものを、人の発言として出さない` テスト計画フェーズ6）。
 *
 * **要件の最優先事項は「人が打った文を機械側へ落とさない」こと。** 器・左右・畳み・
 * トグルは、その見分けが画面に出ているかを確かめるためにある。
 */
describe('誰が入れたか', () => {
  const 人 = (text: string): Node => ({ kind: 'user_message', text, origin: { kind: 'human' } })
  const 機械 = (text: string, origin: MessageOrigin): Node => ({
    kind: 'user_message',
    text,
    origin,
  })

  async function 出す(inner: Node) {
    appendNodes(CARD, [node('n1', null, inner)])
    renderTree()
    await waitFor(() => expect(rowsOf().length).toBeGreaterThan(0))
    await openFolds()
    await waitFor(() => expect(rowsOf('user_message')).toHaveLength(1))
    return within(rowsOf('user_message')[0])
  }

  it('人の発言は右寄せの吹き出しのまま', async () => {
    const row = await 出す(人('こちらの指示'))
    const bubble = row.getByTestId('user-bubble')
    expect(bubble).toBeInTheDocument()
    expect(bubble.className).not.toContain('speech-bubble-machine')
    expect(bubble.parentElement?.className).toContain('justify-end')
    expect(row.queryByTestId('origin-label')).not.toBeInTheDocument()
  })

  it('印が1つも無い記録も、人の発言のまま', async () => {
    // **安全側の門。** ここに人が打った `/clear` `/model` が来る（設計§1-3）
    const row = await 出す({ kind: 'user_message', text: '/clear' })
    expect(row.getByTestId('user-bubble').className).not.toContain('speech-bubble-machine')
    expect(row.queryByTestId('origin-label')).not.toBeInTheDocument()
  })

  it('機械が入れたものは左寄せの吹き出しになる', async () => {
    const row = await 出す(機械('通知です', { kind: 'task_notification' }))
    const bubble = row.getByTestId('user-bubble')
    expect(bubble.className).toContain('speech-bubble-machine')
    expect(bubble.parentElement?.className).toContain('justify-start')
    expect(bubble.dataset.origin).toBe('task_notification')
  })

  it('機械が入れたものは、名乗りを画面に出す', async () => {
    // **7種の文言そのものは純関数の側で見る**（`messageOrigin.test.ts`）。
    // ここで確かめるのは「名乗りが画面へ配線されていること」だけ
    const row = await 出す(機械('連絡', { kind: 'peer', name: 'sample-peer-session' }))
    expect(row.getByTestId('origin-label').textContent).toBe(
      '他セッションから（sample-peer-session）',
    )
  })

  it('サブエージェントの報告は、どの作業の報告かを名札に出す', async () => {
    appendNodes(CARD, [
      node('t1', null, {
        kind: 'tool_call',
        name: 'Agent',
        input: { description: '見出しを読む', prompt: '読んで' },
        result: null,
        status: 'ok',
        subagent: null,
      }),
      node('agent:a6bf', 't1', { kind: 'subagent', agent_type: 'general-purpose', spawn_depth: 1 }),
    ])
    const row = await 出す(
      機械(
        '<agent-message from="a6bf">\n[Subagent hand-back] The text below is the final report. The report follows:\n  2件です\n</agent-message>',
        { kind: 'peer', name: 'general-purpose' },
      ),
    )
    expect(row.getByTestId('origin-label')).toHaveClass('font-bold')
    expect(row.getByTestId('origin-label').textContent).toBe('サブエージェントの報告「見出しを読む」')
    expect(row.getByTestId('user-bubble')).toHaveTextContent('2件です')
    expect(row.getByTestId('user-bubble')).not.toHaveTextContent('hand-back')
  })

  it('知らない名乗りは、その名前のまま出る', async () => {
    // 丸めると**記録が名乗ったことを捨てる**ことになる（設計§2-3）
    const row = await 出す(機械('調整', { kind: 'other', name: 'future-kind' }))
    expect(row.getByTestId('origin-label').textContent).toBe('future-kind')
  })

  it('機械が入れたものは11行で畳まれる', async () => {
    const row = await 出す(機械(linesOf(11), { kind: 'injected' }))
    expect(row.getByTestId('body-toggle')).toBeInTheDocument()
  })

  it('12行の機械も畳まれる（猶予を当てない）', async () => {
    // **既存の原則を1つ外している**（設計§6-6）。猶予は高さの話、こちらは格の話
    const row = await 出す(機械(linesOf(12), { kind: 'injected' }))
    expect(row.getByTestId('body-toggle')).toBeInTheDocument()
  })

  it('10行の機械は畳まれない', async () => {
    const row = await 出す(機械(linesOf(10), { kind: 'injected' }))
    expect(row.queryByTestId('body-toggle')).not.toBeInTheDocument()
  })

  it('人の発言は、同じ行数でも畳まれない', async () => {
    // 畳みの規則は機械だけのもの。人へ当てると、短い指示まで畳まれる
    const row = await 出す(人(linesOf(12)))
    expect(row.queryByTestId('body-toggle')).not.toBeInTheDocument()
  })

  it('打った形は、本文ではなく押せる部品として出る', async () => {
    // **§6-8 を覆した**（設計§11-4）。行のどこを押しても本文が開く画面では、
    // 本文の中の字を押させると押し分けが成り立たない
    const inner: Node = {
      kind: 'user_message',
      text: '/sample-skill-1 calc.py',
      origin: { kind: 'human' },
      command: { typed: '/sample-skill-1 calc.py', expansion: '指定されたファイルを読め。' },
    }
    const row = await 出す(inner)
    expect(row.getByTestId('slash-command').textContent).toContain('/sample-skill-1 calc.py')
    // **本文には打った形が入らない**（同じ字が2つ並ばない）
    const body = row.getByTestId('row-body')
    expect(body.textContent).not.toContain('/sample-skill-1 calc.py')
    // **生のタグが1文字も出ない**
    expect(body.textContent).not.toContain('command-name')
    expect(body.textContent).toContain('指定されたファイルを読め。')
    expect(row.queryByTestId('body-toggle')).not.toBeInTheDocument()
  })

  it('コマンドの中身が3行を超えるときだけ、3行を見せて「続きを読む」を出す', async () => {
    const 中身 = (行数: number): Node => ({
      kind: 'user_message',
      text: '/sample-skill-1',
      origin: { kind: 'human' },
      command: { typed: '/sample-skill-1', expansion: linesOf(行数) },
    })
    expect(foldDecisionOf(中身(3))).toEqual({ fold: false, lines: 3 })
    expect(foldDecisionOf(中身(4))).toEqual({ fold: true, lines: 3 })
    const row = await 出す(中身(4))
    expect(row.getByTestId('body-toggle')).toBeInTheDocument()
  })

  it('展開が無いコマンドでも、打った形は消えない', async () => {
    // **展開が無いほうが多数派である**（実測67%。設計§3-4）。本文が空になるので、
    // 打った形を部品にしていなければ**画面から消える**——ここがこの直しの要
    const inner: Node = {
      kind: 'user_message',
      text: '/clear',
      origin: { kind: 'human' },
      command: { typed: '/clear', expansion: null },
    }
    const row = await 出す(inner)
    expect(row.getByTestId('slash-command').textContent).toContain('/clear')
    expect(row.queryByTestId('body-toggle')).not.toBeInTheDocument()
  })

  it('押すまでカードは出ず、押すと出る', async () => {
    // **押したときにだけ読みに行く**（設計§11）。履歴にはコマンドがいくつも並ぶので、
    // 出しっぱなしにすると開いてもいないぶんまでディスクを読む
    const inner: Node = {
      kind: 'user_message',
      text: '/clear',
      origin: { kind: 'human' },
      command: { typed: '/clear', expansion: null },
    }
    const row = await 出す(inner)
    expect(row.queryByTestId('slash-command-card')).not.toBeInTheDocument()
    expect(row.getByTestId('slash-command').getAttribute('data-open')).toBe('false')

    await userEvent.click(row.getByTestId('slash-command'))
    expect(row.getByTestId('slash-command-card')).toBeInTheDocument()
    expect(row.getByTestId('slash-command').getAttribute('data-open')).toBe('true')

    // もう一度押すと畳まる
    await userEvent.click(row.getByTestId('slash-command'))
    expect(row.queryByTestId('slash-command-card')).not.toBeInTheDocument()
  })

  it('コマンドでない発言には、押せる部品が出ない', async () => {
    // **`command` が無い側を巻き込まない**
    const inner: Node = { kind: 'user_message', text: 'ただの指示', origin: { kind: 'human' } }
    const row = await 出す(inner)
    expect(row.queryByTestId('slash-command')).not.toBeInTheDocument()
    expect(row.getByTestId('row-body').textContent).toContain('ただの指示')
  })
})

/**
 * API のエラーを赤く出す（設計§14-2）。
 *
 * **この組でいちばん大事なのは2本目**——`No response requested.` は印を持たない
 * ただの短い返事で、`Request timed out` と**画面上まったく同じ姿**で並ぶ。
 * 本文の字面で判定する実装に変えると、ここだけが落ちる。
 */
describe('APIのエラーを赤く出す', () => {
  async function 描く(inner: Node) {
    appendNodes(CARD, [node('a1', null, inner)])
    renderTree()
    await waitForRows(1)
    return rowByKind('assistant_text')
  }

  it('記録が名乗ったエラーは、赤い字と地で出る', async () => {
    const row = await 描く({ kind: 'assistant_text', text: 'Request timed out', error: true })
    // 字は赤（この画面が既にエラーへ当てている色）
    expect(row.querySelector('.text-red-400')).not.toBeNull()
    // **地も1枚持つ。** 赤い字だけでは「もう少し目立たせて」に届かない
    expect(row.querySelector('.body-shell-error')).not.toBeNull()
  })

  it('印を持たない短い返事は、赤くならない', async () => {
    // **落とせない1本。** `Request timed out` と見た目が同じで、違うのは欄だけである
    const row = await 描く({
      kind: 'assistant_text',
      text: 'No response requested.',
      error: false,
    })
    expect(row.querySelector('.text-red-400')).toBeNull()
    expect(row.querySelector('.body-shell-error')).toBeNull()
  })

  it('エラーらしい字でも、印が無ければ赤くならない', async () => {
    // 利用者が同じ字を引用しただけのものを赤くしない（設計§1-4 と同じ形）
    const row = await 描く({ kind: 'assistant_text', text: 'API Error: 529 Overloaded' })
    expect(row.querySelector('.text-red-400')).toBeNull()
    expect(row.querySelector('.body-shell-error')).toBeNull()
  })
})

/** 読まれる前に取り消された発言の見た目（設計§15-2）。 */
describe('読まれる前に取り消された発言', () => {
  it('取り消された発言は、打ち消しの印が付く', async () => {
    appendNodes(CARD, [
      node('u1', null, {
        kind: 'user_message',
        text: 'やっぱりやめる',
        origin: { kind: 'human' },
        cancelled: true,
      }),
      node('i1', null, { kind: 'user_message', text: '[Request interrupted by user]', origin: { kind: 'interrupted' } }),
    ])
    renderTree()
    await waitForRows(2)
    const bubble = within(rowByKind('user_message')).getByTestId('user-bubble')
    expect(bubble.className).toContain('speech-bubble-cancelled')
  })

  it('取り消されていない発言には付かない', async () => {
    appendNodes(CARD, [
      node('u1', null, { kind: 'user_message', text: 'やって', origin: { kind: 'human' } }),
    ])
    renderTree()
    await waitForRows(1)
    const bubble = within(rowByKind('user_message')).getByTestId('user-bubble')
    expect(bubble.className).not.toContain('speech-bubble-cancelled')
  })
})
