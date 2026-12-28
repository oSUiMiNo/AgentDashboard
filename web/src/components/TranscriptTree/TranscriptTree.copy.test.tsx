/**
 * 発言のコピーのボタン（`構造化ビューの発言をコピーできるようにする`）。
 *
 * 見るのは出る場所と、写す中身と、写せなかったときの逃げ道。**押せる位置・行の高さ・重なりは
 * jsdom には配置が無いので測れない**——それは画面の試験（`e2e/transcript.spec.ts`）が見る。
 */
import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyToClipboard } from '@/lib/clipboard'
import { BODY_FOLD_GRACE_LINES, BODY_FOLD_LINES } from '@/lib/markdown'
import type { TreeNode } from '@/lib/protocol'
import { appendNodes, clearAllTranscripts } from '@/stores/transcript'
import { useWsStore } from '@/stores/ws'
import { TranscriptTree } from './TranscriptTree'

vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn() }))

const CARD = '11111111-2222-3333-4444-555555555555'

function 行(node: TreeNode['node'], id: string, ts = 0): TreeNode {
  return { id, parent: null, node, ts, branch: 0 }
}

const 長い本文 = Array.from(
  { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 30 },
  (_, i) => `ながい本文の${i}行目`,
).join('\n')

beforeEach(() => {
  clearAllTranscripts()
  useWsStore.setState({ subscribeTranscript: () => () => {} } as never)
  vi.mocked(copyToClipboard).mockReset()
})

afterEach(() => {
  clearAllTranscripts()
})

async function 置く(...nodes: TreeNode[]) {
  appendNodes(CARD, nodes)
  render(<TranscriptTree cardId={CARD} />)
  await waitFor(() =>
    expect(document.querySelectorAll('[data-testid="transcript-row"]').length).toBe(nodes.length),
  )
}

/** 畳みを全部開く（作業の行は畳みの一行へ入るため。設計§2）。 */
async function 開く() {
  for (let guard = 0; guard < 10; guard += 1) {
    const fold = document.querySelector(
      '[data-testid="transcript-row"][data-kind="fold"][data-expanded="false"]:not([data-filed-count="0"])',
    )
    if (!fold) {
      return
    }
    const button = fold.querySelector('button')
    if (!button) {
      return
    }
    fireEvent.click(button)
  }
}

const ボタン = (kind: string) =>
  document.querySelector(
    `[data-testid="transcript-row"][data-kind="${kind}"] [data-testid="copy-message"]`,
  ) as HTMLButtonElement | null

describe('どの行に出るか', () => {
  it('利用者の発言とアシスタントの本文に出て、それ以外の行には出ない', async () => {
    await 置く(
      行({ kind: 'user_message', text: '指示です' }, 'u1', 1),
      行({ kind: 'assistant_text', text: '返事です' }, 'a1', 2),
      行({ kind: 'queued_message', text: '待ちです', taken: false }, 'q1', 3),
      行({ kind: 'thinking', text: '考え中' }, 't1', 4),
    )
    expect(ボタン('user_message')).not.toBeNull()
    expect(ボタン('assistant_text')).not.toBeNull()
    expect(ボタン('queued_message')).toBeNull()
    await 開く()
    expect(ボタン('thinking')).toBeNull()
  })

  it('本文が空なら出さない', async () => {
    await 置く(行({ kind: 'assistant_text', text: '' }, 'a1'))
    expect(ボタン('assistant_text')).toBeNull()
  })
})

describe('何を写すか', () => {
  it('利用者の発言の本文をそのまま写す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'user_message', text: '1行目\n2行目' }, 'u1'))
    fireEvent.click(ボタン('user_message')!)
    expect(copyToClipboard).toHaveBeenCalledWith('1行目\n2行目')
  })

  it('畳まれている本文でも、見えているぶんではなく全文を写す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    const 行の要素 = document.querySelector('[data-testid="transcript-row"][data-kind="assistant_text"]')!
    // 畳まれていること（末尾の行は画面に出ていない）
    expect(行の要素.textContent).not.toContain('ながい本文の104行目')
    expect(行の要素.querySelector('[data-testid="body-toggle"]')?.textContent).toBe('続きを読む')

    fireEvent.click(ボタン('assistant_text')!)

    expect(copyToClipboard).toHaveBeenCalledWith(長い本文)
  })

  it('押しても、畳みの開閉は動かない', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() => expect(ボタン('assistant_text')!.getAttribute('data-state')).toBe('done'))
    const 開閉 = document.querySelector('[data-testid="body-toggle"]')!
    expect(開閉.textContent, '開いていないこと').toBe('続きを読む')
  })
})

describe('写せたとき・写せなかったとき', () => {
  it('写せたら、合図を出して、しばらくして戻す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      vi.mocked(copyToClipboard).mockResolvedValue(true)
      await 置く(行({ kind: 'user_message', text: '指示' }, 'u1'))
      fireEvent.click(ボタン('user_message')!)
      await waitFor(() => expect(ボタン('user_message')!.getAttribute('data-state')).toBe('done'))
      expect(document.querySelector('[role="status"]')?.textContent).toBe('コピーしました')
      await vi.advanceTimersByTimeAsync(2000)
      await waitFor(() => expect(ボタン('user_message')!.getAttribute('data-state')).toBe('idle'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('写せなかったら、全文を選べる枠を出す（押しても何も起きない形にしない）', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull()

    fireEvent.click(ボタン('assistant_text')!)

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )
    const 枠 = document.querySelector('[data-testid="copy-message-fallback-text"]') as HTMLTextAreaElement
    expect(枠.value, '畳まれている本文も全文が入っていること').toBe(長い本文)
    expect(枠.readOnly).toBe(true)
  })
  it('枠が開いている間にボタンを押すと、写し直さず枠を閉じて、焦点をボタンへ戻す', async () => {
    vi.mocked(copyToClipboard).mockReset()
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )
    expect(copyToClipboard).toHaveBeenCalledTimes(1)

    fireEvent.click(ボタン('assistant_text')!)

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull(),
    )
    expect(copyToClipboard).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.activeElement).toBe(ボタン('assistant_text')))
  })

  it('枠を Esc で閉じたとき、焦点をボタンへ戻す', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false)
    await 置く(行({ kind: 'assistant_text', text: 長い本文 }, 'a1'))
    fireEvent.click(ボタン('assistant_text')!)
    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).not.toBeNull(),
    )

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    await waitFor(() =>
      expect(document.querySelector('[data-testid="copy-message-fallback"]')).toBeNull(),
    )
    await waitFor(() => expect(document.activeElement).toBe(ボタン('assistant_text')))
  })
})

/**
 * コードブロックのコピーのボタン（2026-12-03・利用者の指定「構造化ビューに表示するコードブロック
 * には、右上にコピーボタンを表示してほしい」）。
 *
 * 右上に浮いているか・横に送っても残るか・字に重なって読めなくならないかは、jsdom には配置が
 * 無いので測れない（画面の試験と実物で見る）。ここで見るのは、どこに出るかと何を写すか。
 */
describe('コードブロックのコピー', () => {
  const コード = (scope: ParentNode = document) =>
    Array.from(scope.querySelectorAll<HTMLButtonElement>('[data-testid="copy-code"]'))

  it('本文のコードブロックごとに1つ出て、そのコードだけを写す（行内のコードには出ない）', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(
      行(
        {
          kind: 'assistant_text',
          text: ['`行内` のコード', '', '```js', 'const a = 1', 'const b = 2', '```', '', '```', '二つ目', '```'].join(
            '\n',
          ),
        },
        'a1',
      ),
    )
    const ボタンたち = コード()
    expect(ボタンたち).toHaveLength(2)
    expect(ボタンたち[0].closest('pre')).not.toBeNull()
    expect(ボタンたち[0].getAttribute('aria-label')).toBe('このコードをコピー')

    fireEvent.click(ボタンたち[0])
    // 末尾の改行は落とす。言語名（js）もフェンスも写さない
    expect(copyToClipboard).toHaveBeenCalledWith('const a = 1\nconst b = 2')
    fireEvent.click(ボタンたち[1])
    expect(copyToClipboard).toHaveBeenLastCalledWith('二つ目')
  })

  it('利用者の発言・思考の中のコードブロックにも出る', async () => {
    await 置く(
      行({ kind: 'user_message', text: '```\nls -la\n```' }, 'u1', 1),
      行({ kind: 'thinking', text: '```\ngit status\n```' }, 't1', 2),
    )
    await 開く()
    const 行の要素 = (kind: string) =>
      document.querySelector(`[data-testid="transcript-row"][data-kind="${kind}"]`)!
    expect(コード(行の要素('user_message'))).toHaveLength(1)
    expect(コード(行の要素('thinking'))).toHaveLength(1)
  })

  it('押しても、発言のコピーは動かず、そのコードだけが写る', async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    await 置く(行({ kind: 'assistant_text', text: '説明\n\n```\necho hi\n```' }, 'a1'))
    fireEvent.click(コード()[0])
    expect(copyToClipboard).toHaveBeenCalledTimes(1)
    expect(copyToClipboard).toHaveBeenCalledWith('echo hi')
    await waitFor(() => expect(コード()[0].getAttribute('data-state')).toBe('done'))
    expect(ボタン('assistant_text')!.getAttribute('data-state')).toBe('idle')
  })

  it('畳んだ本文で途中で切れたコードブロックには出さず、開くと出て全部を写す', async () => {
    // 畳むと前半だけが出る。そこから写すと**黙って前半だけが写る**
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    const 中身 = Array.from(
      { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 30 },
      (_, i) => `line${i}`,
    ).join('\n')
    await 置く(行({ kind: 'assistant_text', text: `前置き\n\n\`\`\`\n${中身}\n\`\`\`` }, 'a1'))
    const 行の要素 = document.querySelector('[data-testid="transcript-row"][data-kind="assistant_text"]')!
    expect(行の要素.querySelector('pre'), 'コードブロックの前半は出ている').not.toBeNull()
    expect(コード()).toHaveLength(0)

    fireEvent.click(行の要素.querySelector('[data-testid="body-toggle"]')!)

    await waitFor(() => expect(コード()).toHaveLength(1))
    fireEvent.click(コード()[0])
    expect(copyToClipboard).toHaveBeenCalledWith(中身)
  })

  it('畳んだ本文でも、切れていないコードブロックには出る', async () => {
    const 後ろ = Array.from(
      { length: BODY_FOLD_LINES + BODY_FOLD_GRACE_LINES + 30 },
      (_, i) => `ながい本文の${i}行目`,
    ).join('\n')
    await 置く(行({ kind: 'assistant_text', text: `\`\`\`\nfirst\n\`\`\`\n\n${後ろ}` }, 'a1'))
    const 行の要素 = document.querySelector('[data-testid="transcript-row"][data-kind="assistant_text"]')!
    expect(行の要素.querySelector('[data-testid="body-toggle"]')?.textContent).toBe('続きを読む')
    expect(コード()).toHaveLength(1)
  })
})

describe('ツールの中身', () => {
  const 開いた = (testId: string) => document.querySelector<HTMLElement>(`[data-kind="tool_call"] [data-testid="${testId}"]`)

  async function 道具を開く(node: Partial<Extract<TreeNode['node'], { kind: 'tool_call' }>>) {
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    appendNodes(CARD, [
      行({ kind: 'user_message', text: '頼み' }, 'u1', 1),
      行({ kind: 'tool_call', name: 'Bash', input: {}, result: null, status: 'ok', subagent: null, ...node }, 't1', 2),
      行({ kind: 'assistant_text', text: '返事' }, 'a1', 3),
    ])
    render(<TranscriptTree cardId={CARD} />)
    await waitFor(() => expect(document.querySelectorAll('[data-testid="transcript-row"]').length).toBeGreaterThan(1))
    await 開く()
    for (const kind of ['activity', 'tool_call']) {
      await waitFor(() => expect(document.querySelector(`[data-kind="${kind}"] button`)).not.toBeNull())
      fireEvent.click(document.querySelector(`[data-kind="${kind}"] button`)!)
    }
    await waitFor(() => expect(開いた('copy-tool-input')).not.toBeNull())
  }

  it('コマンドは出力だけを読む字で出し、コマンドと出力をそれぞれ写せる', async () => {
    await 道具を開く({
      input: { command: 'npm test', description: '試験' },
      result: { stdout: '一行目\n二行目', stderr: '', interrupted: false, isImage: false },
    })
    expect(開いた('tool-output')!.textContent).toBe('一行目\n二行目')
    fireEvent.click(開いた('copy-tool-input')!)
    expect(copyToClipboard).toHaveBeenLastCalledWith('npm test')
    fireEvent.click(開いた('copy-tool-result')!)
    expect(copyToClipboard).toHaveBeenLastCalledWith('一行目\n二行目')
  })

  it('出力が無ければ「出力なし」と書き、写すボタンは出さない。読む字にできない結果は項目のまま出す', async () => {
    await 道具を開く({ input: { command: 'true' }, result: { stdout: '', stderr: '', interrupted: true } })
    expect(document.body).toHaveTextContent('出力なし')
    expect(document.body).toHaveTextContent('途中で止まりました')
    expect(開いた('copy-tool-result')).toBeNull()
  })
})

describe('「!」で流したコマンド', () => {
  it('打った形で右の吹き出しに出し、出力は「コマンドの結果」と名乗って左に出す', async () => {
    await 置く(
      行({ kind: 'user_message', text: '<bash-input>ls *.ts</bash-input>' }, 'u1', 1),
      行({ kind: 'user_message', text: '<bash-stdout>a.ts\nb.ts</bash-stdout><bash-stderr></bash-stderr>' }, 'u2', 2),
    )
    expect(document.querySelector('[data-testid="shell-command"]')!.textContent).toBe('!ls *.ts')
    expect(document.querySelector('[data-testid="origin-label"]')!.textContent).toBe('コマンドの結果')
    expect(document.querySelector('pre code')!.textContent).toBe('a.ts\nb.ts\n')
    expect(document.body.textContent).not.toContain('bash-')
    vi.mocked(copyToClipboard).mockResolvedValue(true)
    fireEvent.click(ボタン('user_message')!)
    expect(copyToClipboard).toHaveBeenCalledWith('!ls *.ts')
  })
})
