import { describe, expect, it } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
import { bodyTextOf } from './messageOrigin'
import { readableNodes } from './readableNodes'

const at = (node: Node): TreeNode => ({ id: 'n1', parent: null, node, ts: 1, branch: 0 })
const 報告 = (input: unknown, status: 'ok' | 'pending' | 'error' = 'ok'): Node => ({
  kind: 'tool_call',
  name: 'SubagentHandback',
  input,
  result: null,
  status,
  subagent: null,
})

describe('readableNodes', () => {
  it('人・待ち・他のセッションの発言から貼り付けの目印の行を落とし、答えの文は触らない', () => {
    const 貼った = '<pasted_content id="e5e9">\n中身\n</pasted_content id="e5e9">'
    const 出る字 = (node: Node) => {
      const shown = readableNodes([at(node)])[0]?.node
      return shown && 'text' in shown ? shown.text : null
    }
    expect(出る字({ kind: 'user_message', text: 貼った, origin: { kind: 'human' } })).toBe('中身')
    expect(出る字({ kind: 'user_message', text: 貼った, origin: { kind: 'subagent_prompt' } })).toBe('中身')
    expect(出る字({ kind: 'user_message', text: 貼った, origin: { kind: 'peer', name: '別' } })).toBe('中身')
    expect(出る字({ kind: 'queued_message', text: 貼った, taken: false })).toBe('中身')
    expect(出る字({ kind: 'assistant_text', text: 貼った })).toBe(貼った)
  })

  it('画像を縮めたことを伝える機械の行は出さない', () => {
    const 控え = '[Image: original 3840x2160, displayed at 2000x1125. Multiply coordinates by 1.92 to map to original image.]'
    expect(readableNodes([at({ kind: 'user_message', text: 控え, origin: { kind: 'injected' } })])).toEqual([])
    expect(readableNodes([at({ kind: 'user_message', text: 控え, origin: { kind: 'human' } })])).toHaveLength(1)
  })

  it('通信の控えなどの裏方の記録は捨て、知らない種別は残す', () => {
    const 控え = at({ kind: 'unknown', record_type: 'api-request-blob', raw: {} })
    const 新種 = at({ kind: 'unknown', record_type: '新しい種別', raw: {} })
    expect(readableNodes([控え, 新種])).toEqual([新種])
  })

  it('コマンドの前に入る決まり文句だけの行は捨て、文が続く行・コマンドの結果・人が貼った同じ文は残す', () => {
    const 断り = '<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>'
    const 機械 = (text: string) => at({ kind: 'user_message', text, origin: { kind: 'injected' } })
    const 残る = [
      機械(`${断り}\n続きの文`),
      機械('<local-command-stdout>Cancelled</local-command-stdout>'),
      at({ kind: 'user_message', text: 断り, origin: { kind: 'human' } }),
    ]
    expect(readableNodes([機械(断り), ...残る])).toEqual(残る)
  })

  it('選択画面を閉じただけの、中身の無いコマンドの結果は捨て、文のある結果と、利用者が打った命令の空の結果は残す', () => {
    const 機械 = (text: string) => at({ kind: 'user_message', text, origin: { kind: 'injected' } })
    const 残る = [
      機械('<local-command-stdout>(no content) と出た</local-command-stdout>'),
    ]
    expect(
      readableNodes([
        機械('<local-command-stdout>(no content)</local-command-stdout>'),
        機械('<local-command-stdout></local-command-stdout>'),
        ...残る,
      ]),
    ).toEqual(残る)
  })

  it('サブエージェントへの指示が普通の表の名前と同じ語でも、そのまま本文にする', () => {
    for (const text of ['constructor', 'toString', '__proto__']) {
      const 指示 = at({ kind: 'user_message', text, origin: { kind: 'subagent_prompt' } })
      expect(readableNodes([指示])[0].node).toEqual(指示.node)
    }
  })

  it('「!」の出力に包みの字が混ざっていても、読み解かずに原文のまま残す', () => {
    const 出力 = 'AAA</local-command-stdout>BBB\n\n\n\n<task-notification>x</task-notification>\n\u001b[31m赤\u001b[0m'
    const 結果 = readableNodes([at({ kind: 'user_message', text: `<bash-stdout>${出力}</bash-stdout><bash-stderr></bash-stderr>` })])[0].node
    const 原文 = 'AAA</local-command-stdout>BBB\n\n\n\n<task-notification>x</task-notification>\n赤'
    expect(結果).toMatchObject({ printed: 原文, origin: { kind: 'injected' } })
    expect(bodyTextOf(結果)).toBe(`\`\`\`\n${原文}\n\`\`\``)
  })

  it('「!」で流したコマンドは打った形に、その出力は包みを外してコマンドの結果にする', () => {
    const 出力 = (text: string) => (readableNodes([at({ kind: 'user_message', text })])[0].node as { text: string }).text
    expect(readableNodes([at({ kind: 'user_message', text: '<bash-input>ls *.ts</bash-input>' })])[0].node).toEqual({
      kind: 'user_message',
      text: '!ls *.ts',
      command: { typed: '!ls *.ts', expansion: null },
    })
    const 結果 = readableNodes([
      at({ kind: 'user_message', text: '<bash-stdout>  a.ts\nb.ts\n</bash-stdout><bash-stderr>警告</bash-stderr>' }),
    ])[0].node
    expect(結果).toMatchObject({ origin: { kind: 'injected' } })
    expect(bodyTextOf(結果)).toBe('```\n  a.ts\nb.ts\n警告\n```')
    expect(結果).toMatchObject({ printed: '  a.ts\nb.ts\n警告' })
    const 端の空き = readableNodes([
      at({ kind: 'user_message', text: '<bash-stdout>\n  x  \n\n</bash-stdout><bash-stderr></bash-stderr>' }),
    ])[0].node
    expect(端の空き).toMatchObject({ printed: '\n  x  \n\n', text: '```\n  x\n```' })
    expect(出力(`<bash-stdout>${'`a'.repeat(130_000)}</bash-stdout><bash-stderr></bash-stderr>`)).toMatch(/^```\n`a/u)
    expect(出力('<bash-stdout>```\nx\n```</bash-stdout><bash-stderr></bash-stderr>')).toContain('````\n```\nx\n```\n````')
    expect(出力('<bash-stdout>(no content)</bash-stdout><bash-stderr></bash-stderr>')).toContain('出力なし')
  })

  it('人が「!」の記録の字を貼って送った文は、そのまま残す', () => {
    const 貼った = [
      at({ kind: 'user_message', text: '<bash-input>ls</bash-input>', origin: { kind: 'human' } }),
      at({ kind: 'user_message', text: 'これ何？ <bash-stdout>x</bash-stdout>' }),
    ]
    expect(readableNodes(貼った)).toEqual(貼った)
  })

  it('止めた印は、端末の英語の定型文でなく、自分が何を止めたかの文にする。同じ字を人が打った文はそのまま', () => {
    const 止めた = (text: string) =>
      readableNodes([at({ kind: 'user_message', text, origin: { kind: 'interrupted' } })])[0].node
    expect(止めた('[Request interrupted by user]')).toMatchObject({ text: 'あなたが返事を止めました' })
    expect(止めた('[Request interrupted by user for tool use]')).toMatchObject({ text: 'あなたがツールの実行を止めました' })
    const 打った = [at({ kind: 'user_message', text: '[Request interrupted by user]', origin: { kind: 'human' } })]
    expect(readableNodes(打った)).toEqual(打った)
  })

  it('サブエージェントの中の止めた印は、指示ではなく中断として出す。本物の指示はそのまま', () => {
    const 中の = (text: string) => at({ kind: 'user_message', text, origin: { kind: 'subagent_prompt' } })
    expect(readableNodes([中の('[Request interrupted by user]')])[0].node).toEqual({
      kind: 'user_message',
      text: '作業が途中で止められました',
      origin: { kind: 'interrupted' },
    })
    expect(readableNodes([中の('[Request interrupted by user for tool use]')])[0].node).toMatchObject({
      text: 'ツールの実行が途中で止められました',
    })
    expect(readableNodes([中の('調べて')])).toEqual([中の('調べて')])
  })

  it('サブエージェントの報告は、ふつうの返答として読ませる', () => {
    expect(readableNodes([at(報告({ message: '終わりました' }))])).toEqual([
      at({ kind: 'assistant_text', text: '終わりました' }),
    ])
  })

  it('渡せなかった報告と、中身の読めない報告は、道具の呼び出しのまま残す', () => {
    const 残る = [at(報告({ message: '届かない' }, 'error')), at(報告({})), at(報告(null))]
    expect(readableNodes(残る)).toEqual(残る)
  })
})
