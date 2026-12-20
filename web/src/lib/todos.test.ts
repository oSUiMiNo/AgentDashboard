import { describe, expect, it } from 'vitest'
import type { Node } from '@/lib/protocol'
import { currentLabel, summarizeTodos } from './todos'

type Call = Extract<Node, { kind: 'tool_call' }>

const call = (name: string, input: unknown, result: unknown = null): Call => ({
  kind: 'tool_call',
  name,
  input,
  result,
  status: 'ok',
  subagent: null,
})

describe('TodoWrite（全部を書き直す）', () => {
  it('最後の TodoWrite が、いまの一覧になる', () => {
    const summary = summarizeTodos([
      call('TodoWrite', {
        todos: [
          { content: '調べる', activeForm: '調べています', status: 'in_progress' },
          { content: '書く', activeForm: '書いています', status: 'pending' },
        ],
      }),
      call('TodoWrite', {
        todos: [
          { content: '調べる', activeForm: '調べています', status: 'completed' },
          { content: '書く', activeForm: '書いています', status: 'in_progress' },
          { content: '確かめる', activeForm: '確かめています', status: 'pending' },
        ],
      }),
    ])
    expect(summary.items.map((one) => one.status)).toEqual(['completed', 'in_progress', 'pending'])
    expect(summary.done).toBe(1)
    expect(currentLabel(summary)).toBe('書いています')
  })

  it('壊れた行は読み飛ばす', () => {
    const summary = summarizeTodos([
      call('TodoWrite', { todos: [{ content: 'a', status: 'wat' }, { content: 'b', status: 'pending' }, 3] }),
    ])
    expect(summary.items.map((one) => one.content)).toEqual(['b'])
  })
})

describe('TaskCreate / TaskUpdate（実機の採取と同じ形）', () => {
  const 作る = (subject: string, activeForm: string, result: unknown = null) =>
    call('TaskCreate', { subject, description: `ステップ：${subject}`, activeForm }, result)
  const 更新 = (taskId: string, status: string) => call('TaskUpdate', { taskId, status })

  it('作った順に番号が付き、更新が効く', () => {
    const summary = summarizeTodos([
      作る('調べる', '調べています'),
      作る('書く', '書いています'),
      作る('確かめる', '確かめています'),
      更新('1', 'in_progress'),
      更新('1', 'completed'),
      更新('2', 'in_progress'),
    ])
    expect(summary.items.map((one) => [one.content, one.status])).toEqual([
      ['調べる', 'completed'],
      ['書く', 'in_progress'],
      ['確かめる', 'pending'],
    ])
    expect(summary.done).toBe(1)
    expect(currentLabel(summary)).toBe('書いています')
  })

  it('作った結果に番号が書いてあれば、そちらを使う', () => {
    const summary = summarizeTodos([
      作る('あとから作る', 'しています', 'Task #7 created successfully: あとから作る'),
      更新('7', 'in_progress'),
    ])
    expect(summary.items).toHaveLength(1)
    expect(summary.items[0].status).toBe('in_progress')
  })

  it('結果が構造化された形でも番号を読める', () => {
    const summary = summarizeTodos([
      作る('一つ', 'しています', { task: { id: '4' } }),
      更新('4', 'completed'),
    ])
    expect(summary.items[0].status).toBe('completed')
  })

  it('deleted は一覧から外す', () => {
    const summary = summarizeTodos([作る('消す', 'している'), 作る('残す', 'している'), 更新('1', 'deleted')])
    expect(summary.items.map((one) => one.content)).toEqual(['残す'])
  })

  it('知らない番号の更新は無視する', () => {
    const summary = summarizeTodos([作る('一つ', 'している'), 更新('9', 'completed')])
    expect(summary.items[0].status).toBe('pending')
  })

  it('全部完了なら、そう書く。進行中が無ければ次の項目を出す', () => {
    const all = summarizeTodos([作る('一つ', 'している'), 更新('1', 'completed')])
    expect(currentLabel(all)).toBe('すべて完了しました')
    const idle = summarizeTodos([作る('次にやる', 'している')])
    expect(currentLabel(idle)).toBe('次：次にやる')
  })
})

describe('空', () => {
  it('呼び出しが無ければ空の一覧', () => {
    const summary = summarizeTodos([])
    expect(summary).toEqual({ items: [], done: 0, current: null })
  })
})
