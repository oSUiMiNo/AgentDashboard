import { describe, expect, it } from 'vitest'
import { readableNodes } from './readableNodes'
import type { MessageOrigin, Node, NodeId, SessionStatus, TreeNode } from './protocol'
import {
  REWIND_OPTIONS,
  computeRewindTargets,
  headsMatch,
  newOpId,
  optionsFor,
  rewindBlockOf,
  textHeadOf,
  type RewindSource,
} from './rewind'

let tick = 0

function node(
  id: string,
  parent: string | null,
  body: Node,
  extra: Partial<Pick<TreeNode, 'branch' | 'ts'>> = {},
): TreeNode {
  tick += 1
  return { id, parent, node: body, ts: extra.ts ?? tick * 1000, branch: extra.branch ?? 0 }
}

function human(id: string, parent: string | null, text: string, extra = {}): TreeNode {
  return node(id, parent, { kind: 'user_message', text, origin: { kind: 'human' } }, extra)
}

function assistant(id: string, parent: string | null): TreeNode {
  return node(id, parent, { kind: 'assistant_text', text: '返事' })
}

function tool(
  id: string,
  parent: string | null,
  name: string,
  input: unknown = {},
  status: 'ok' | 'error' | 'pending' = 'ok',
): TreeNode {
  return node(id, parent, {
    kind: 'tool_call',
    name,
    input,
    result: null,
    status,
    subagent: null,
  })
}

function sourceOf(nodes: TreeNode[]): RewindSource {
  const byId = new Map<NodeId, TreeNode>()
  for (const item of nodes) {
    byId.set(item.id, item)
  }
  return { byId }
}

describe('巻き戻す先の数え方', () => {
  it('貼り付けた発言は、目印を除いた文を手掛かりにする（一覧には目印なしで載る）', () => {
    const 貼った = '\n\n<pasted_content id="2036">\n貼った文の1行目です\n2行目\n</pasted_content id="2036">\n'
    const info = computeRewindTargets(sourceOf(readableNodes([human('p', null, 貼った)]))).get('p')
    expect(info?.target.text_head).toBe('貼った文の1行目です\n2行目')
    expect(headsMatch('貼った文の1行目です…', info!.target.text_head)).toBe(true)
  })

  it('人の発言を最新から数え、最新が 0 になる', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
        human('u3', null, '三つ目'),
      ]),
    )
    expect([...targets.values()].map((info) => [info.nodeId, info.target.nth_from_latest])).toEqual([
      ['u1', 2],
      ['u2', 1],
      ['u3', 0],
    ])
    expect(targets.get('u2')?.target.text_head).toBe('二つ目')
  })

  it('人以外の発言・スラッシュコマンド・サブエージェントへの指示は数えない', () => {
    tick = 0
    const machine = (id: string, parent: string, origin: MessageOrigin) =>
      node(id, parent, { kind: 'user_message', text: '機械の文', origin })
    const slash = node('u-cmd', 'a1', {
      kind: 'user_message',
      text: '',
      origin: { kind: 'human' },
      command: { typed: '/context' },
    })
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        machine('m1', 'a1', { kind: 'task_notification' }),
        machine('m2', 'a1', { kind: 'subagent_prompt' }),
        machine('m3', 'a1', { kind: 'peer', name: 'x' }),
        slash,
        human('u2', null, '二つ目'),
      ]),
    )
    expect([...targets.keys()]).toEqual(['u1', 'u2'])
    expect(targets.get('u1')?.target.nth_from_latest).toBe(1)
  })

  it('名乗りの無い発言は人の発言として数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([node('u1', null, { kind: 'user_message', text: '名乗り無し' })]),
    )
    expect(targets.get('u1')?.target.nth_from_latest).toBe(0)
  })

  it('実物の履歴と同じく、親が全部空の平らな並びでも、時刻の順に数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
        human('u3', null, '三つ目'),
      ]),
    )
    expect([...targets.values()].map((info) => [info.nodeId, info.target.nth_from_latest])).toEqual([
      ['u1', 2],
      ['u2', 1],
      ['u3', 0],
    ])
  })

  it('最新の枝より前の根は数えない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '前の枝', { branch: 0 }),
        human('u2', null, '今の枝', { branch: 1 }),
      ]),
    )
    expect([...targets.keys()]).toEqual(['u2'])
  })

  it('本文の先頭は 60 文字までで切る', () => {
    expect(textHeadOf('あ'.repeat(100))).toBe('あ'.repeat(60))
    expect(textHeadOf('短い')).toBe('短い')
    expect(textHeadOf('😀'.repeat(70))).toBe('😀'.repeat(60))
  })

  it('発言が無ければ空', () => {
    expect(computeRewindTargets(sourceOf([assistant('a', null)])).size).toBe(0)
  })
})

describe('編集がある発言の判定', () => {
  it('次の人の発言までの間に、編集の道具の呼び出しがあれば真', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '編集あり'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit'),
        human('u2', null, '編集なし'),
        assistant('a2', null),
        tool('t2', 'a2', 'Read'),
        tool('t3', 'a2', 'Bash'),
        human('u3', null, 'Write あり'),
        tool('t4', null, 'Write'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
    expect(targets.get('u2')?.hasEdits).toBe(false)
    expect(targets.get('u3')?.hasEdits).toBe(true)
  })

  it('4つの編集の道具（Edit・Write・NotebookEdit・MultiEdit）のどれでも真', () => {
    for (const name of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit']) {
      tick = 0
      const targets = computeRewindTargets(
        sourceOf([human('u1', null, '文'), assistant('a1', null), tool('t1', 'a1', name)]),
      )
      expect(targets.get('u1')?.hasEdits, name).toBe(true)
    }
  })

  it('サブエージェントの中の編集も、起こした発言の編集として数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '委任'),
        assistant('a1', null),
        tool('t-agent', 'a1', 'Agent'),
        node('sub', 't-agent', { kind: 'subagent', agent_type: 'general', spawn_depth: 1 }),
        tool('t-in', 'sub', 'Edit'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
  })

  it('親が空の平らな履歴では、編集は直前の人の発言のものになる', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目'),
        tool('t1', null, 'Edit'),
        assistant('a1', null),
        human('u2', null, '二つ目'),
        assistant('a2', null),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
    expect(targets.get('u2')?.hasEdits).toBe(false)
  })

  it('最新の枝より前の発言の編集は、数えない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('old', null, '前の枝', { branch: 0 }),
        tool('t-old', null, 'Edit'),
        human('new', null, '今の枝', { branch: 1 }),
      ]),
    )
    expect([...targets.keys()]).toEqual(['new'])
    expect(targets.get('new')?.hasEdits).toBe(false)
  })
})

describe('同じ本文の発言を見分ける数', () => {
  const sameAfter = (targets: ReturnType<typeof computeRewindTargets>, id: string) =>
    targets.get(id)?.target.same_text_after

  it('同じ枝で、その発言より後ろにある、同じ本文の人の発言の数を送る', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, 'お願いします、続きをやって'),
        assistant('a1', null),
        human('u2', null, '別のお願いをここに書きます'),
        assistant('a2', null),
        human('u3', null, 'お願いします、続きをやって'),
        assistant('a3', null),
        human('u4', null, 'お願いします、続きをやって'),
      ]),
    )
    expect(sameAfter(targets, 'u1')).toBe(2)
    expect(sameAfter(targets, 'u2')).toBe(0)
    expect(sameAfter(targets, 'u3')).toBe(1)
    expect(sameAfter(targets, 'u4')).toBe(0)
  })

  it('スラッシュコマンドは数えない（サーバは一覧のコマンドの行を本文で飛ばす）', () => {
    tick = 0
    const slash = node('u-cmd', 'a1', {
      kind: 'user_message',
      text: '/model haiku',
      origin: { kind: 'human' },
      command: { typed: '/model haiku' },
    })
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '一つ目のお願いです'),
        assistant('a1', null),
        slash,
        human('u2', null, '一つ目のお願いです'),
      ]),
    )
    expect([...targets.keys()]).toEqual(['u1', 'u2'])
    expect(sameAfter(targets, 'u1')).toBe(1)
  })

  it('空白の違いと、本文が長い方の先頭と一致する短い方は同じ本文として数える（サーバの突き合わせと同じ）', () => {
    expect(headsMatch('a   b  c  dddd eeee', 'a b c dddd eeee')).toBe(true)
    expect(headsMatch('AskUserQuestion の選択肢に preview を付けて', 'AskUserQuestion の選択肢に')).toBe(true)
    expect(headsMatch('こんにちは、とだけ答えて', 'さようなら、とだけ答えて')).toBe(false)
    expect(headsMatch('こん', 'こんにちは、とだけ答えて')).toBe(false)
    expect(headsMatch('はい', 'はい')).toBe(true)
    expect(headsMatch('', 'はい')).toBe(false)
  })

  it('サーバの突き合わせと同じ表で、一覧の行の末尾の「…」は外して比べる（Rust の heads_match の試験と同じ組）', () => {
    const cases: { menu: string; head: string; expected: boolean }[] = [
      { menu: 'a   b  c  dddd eeee', head: 'a b c dddd eeee', expected: true },
      { menu: 'こんにちは、とだけ答えて', head: 'さようなら、とだけ答えて', expected: false },
      { menu: 'こんにちは、とだけ答えて', head: 'こん', expected: false },
      { menu: 'はい', head: 'はい', expected: true },
      { menu: 'こんにちは', head: '', expected: false },
      { menu: '', head: 'こんにちは', expected: false },
      { menu: '報告書を作ってください…', head: '報告書を作ってくださいA', expected: true },
      { menu: '報告書を作ってください……', head: '報告書を作ってくださいA', expected: true },
      { menu: '報告書を作ってくださいA', head: '報告書を作ってください…', expected: false },
    ]
    for (const item of cases) {
      expect(headsMatch(item.menu, item.head), `${item.menu} / ${item.head}`).toBe(item.expected)
    }
  })

  it('後ろの発言の末尾が「…」でも、サーバが同じ行と見なす発言は同じ本文として数える', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '報告書を作ってくださいA'),
        assistant('a1', null),
        human('u2', null, '報告書を作ってください…'),
      ]),
    )
    expect(sameAfter(targets, 'u1')).toBe(1)
    expect(sameAfter(targets, 'u2')).toBe(0)
  })

  it('巻き戻し済みで確定待ちの発言は、対象にも「後ろの同じ本文」にも数えない', () => {
    tick = 0
    const nodes = [
      human('u1', null, 'お願いします、続きをやって'),
      assistant('a1', null),
      human('u2', null, 'お願いします、続きをやって'),
    ]
    const targets = computeRewindTargets({
      ...sourceOf(nodes),
      pendingRewound: new Set(['u2']),
    })
    expect([...targets.keys()]).toEqual(['u1'])
    expect(sameAfter(targets, 'u1')).toBe(0)
    expect(targets.get('u1')?.target.nth_from_latest).toBe(0)
  })

  it('最新の枝より前の同じ本文は数えない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('old', null, '同じお願いを何度もします', { branch: 0 }),
        human('new1', null, '同じお願いを何度もします', { branch: 1 }),
        human('new2', null, '同じお願いを何度もします', { branch: 1 }),
      ]),
    )
    expect(sameAfter(targets, 'new1')).toBe(1)
    expect(sameAfter(targets, 'new2')).toBe(0)
  })
})

describe('戻るファイルの名前', () => {
  it('その発言から後（同じ枝）で、編集の道具が変えたファイルを重ならずに並べる', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '最初の発言です'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit', { file_path: '/work/a.ts' }),
        human('u2', null, '二つ目の発言です'),
        assistant('a2', null),
        tool('t2', 'a2', 'Write', { file_path: '/work/b.ts' }),
        tool('t3', 'a2', 'Edit', { file_path: '/work/a.ts' }),
        human('u3', null, '三つ目の発言です'),
        assistant('a3', null),
        tool('t4', 'a3', 'NotebookEdit', { notebook_path: '/work/n.ipynb' }),
      ]),
    )
    expect(targets.get('u1')?.editedFiles).toEqual(['/work/a.ts', '/work/b.ts', '/work/n.ipynb'])
    expect(targets.get('u2')?.editedFiles).toEqual(['/work/a.ts', '/work/b.ts', '/work/n.ipynb'])
    expect(targets.get('u3')?.editedFiles).toEqual(['/work/n.ipynb'])
  })

  it('失敗した編集・実行中の編集・パスが読めない編集は、名前に入れない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '最初の発言です'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit', { file_path: '/work/failed.ts' }, 'error'),
        tool('t2', 'a1', 'Edit', { file_path: '/work/pending.ts' }, 'pending'),
        tool('t3', 'a1', 'Edit', {}),
        tool('t4', 'a1', 'Edit', { file_path: '/work/ok.ts' }),
      ]),
    )
    expect(targets.get('u1')?.editedFiles).toEqual(['/work/ok.ts'])
    expect(targets.get('u1')?.hasEdits).toBe(true)
  })

  it('失敗した編集だけの発言には、編集ありの印を付けない', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '最初の発言です'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit', { file_path: '/work/failed.ts' }, 'error'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(false)
    expect(targets.get('u1')?.editedFiles).toEqual([])
    expect(targets.get('u1')?.hasPendingEdits).toBe(false)
  })

  it('結果がまだ出ていない編集は「分からない」として、編集ありのまま印を付ける', () => {
    tick = 0
    const targets = computeRewindTargets(
      sourceOf([
        human('u1', null, '最初の発言です'),
        assistant('a1', null),
        tool('t1', 'a1', 'Edit', { file_path: '/work/running.ts' }, 'pending'),
        human('u2', null, '次の発言です'),
      ]),
    )
    expect(targets.get('u1')?.hasEdits).toBe(true)
    expect(targets.get('u1')?.hasPendingEdits).toBe(true)
    expect(targets.get('u2')?.hasPendingEdits).toBe(false)
  })

  it('編集が無ければ空', () => {
    tick = 0
    const targets = computeRewindTargets(sourceOf([human('u1', null, '何もしない発言'), assistant('a1', null)]))
    expect(targets.get('u1')?.editedFiles).toEqual([])
  })
})

describe('依頼の印', () => {
  it('UUID の形で、呼ぶたびに違う（安全なオリジンでない画面でも作れる）', () => {
    const shape = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    expect(newOpId()).toMatch(shape)
    expect(newOpId()).not.toBe(newOpId())
    const original = globalThis.crypto
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: original.getRandomValues.bind(original) },
      configurable: true,
    })
    try {
      expect(newOpId()).toMatch(shape)
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true })
    }
  })
})

describe('選択肢の出し分けと断る理由', () => {
  it('編集の無い発言では、コードに触る2つを出さない', () => {
    expect(optionsFor(false).map((option) => option.action)).toEqual([
      'restore_conversation',
      'summarize_from',
      'summarize_up_to',
    ])
    expect(optionsFor(true)).toEqual(REWIND_OPTIONS)
    expect(REWIND_OPTIONS.map((option) => option.action)).toEqual([
      'restore_both',
      'restore_conversation',
      'restore_code',
      'summarize_from',
      'summarize_up_to',
    ])
  })

  it('コードを戻す選択肢の説明は、実物の確認画面と同じく、ファイルが丸ごと戻り後の変更も消えると言う', () => {
    for (const option of REWIND_OPTIONS.filter((one) => one.touchesCode)) {
      expect(option.description).toContain('丸ごと')
      expect(option.description).toContain('他のセッションの編集')
      expect(option.description).toContain('消えます')
      expect(option.description).toContain('Bash')
      expect(option.description).not.toContain('戻りません）')
      expect(option.description).not.toContain('他のセッションや自分の編集は戻りません')
    }
  })

  const idle: SessionStatus = { kind: 'waiting_input' }
  const base = { status: idle, hasPrompt: false, hasRelay: false, rewinding: false }

  it('止める理由は優先の順に1つだけ返る', () => {
    expect(rewindBlockOf(base)).toBeNull()
    expect(rewindBlockOf({ ...base, status: { kind: 'working' } })).toBe('running')
    expect(rewindBlockOf({ ...base, hasPrompt: true })).toBe('prompt')
    expect(rewindBlockOf({ ...base, hasRelay: true })).toBe('relay')
    expect(rewindBlockOf({ ...base, rewinding: true })).toBe('rewinding')
    expect(rewindBlockOf({ ...base, status: { kind: 'ended', ok: true } as SessionStatus })).toBe('ended')
    expect(rewindBlockOf({ ...base, hasPrompt: true, hasRelay: true })).toBe('prompt')
  })
})
