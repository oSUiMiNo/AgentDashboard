import { describe, expect, it } from 'vitest'
import type { Node, TreeNode } from '@/lib/protocol'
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
