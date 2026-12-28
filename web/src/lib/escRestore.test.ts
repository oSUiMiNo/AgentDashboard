import { describe, expect, it } from 'vitest'
import {
  appendQueuedToDraft,
  ESC_RECENT_MS,
  shouldRestoreOnEsc,
  turnRunning,
} from './escRestore'

const 基準: Parameters<typeof shouldRestoreOnEsc>[0] = {
  held: true,
  read: false,
  queued: false,
  composerEmpty: true,
  statusKind: 'waiting_input',
  sinceSentMs: 300,
}

describe('shouldRestoreOnEsc の条件表', () => {
  const 表: Array<[string, Partial<typeof 基準>, boolean]> = [
    ['控えが生きていて、入力欄が空で、まだ読まれていない', {}, true],
    ['控えが無い', { held: false }, false],
    ['まだ読まれていないが、作業の後ろで待っている', { queued: true, statusKind: 'working' }, false],
    ['待っていた指示が読まれて、作業中', { read: true, queued: true, statusKind: 'working' }, true],
    ['入力欄に字がある', { composerEmpty: false }, false],
    ['読まれた・作業中', { read: true, statusKind: 'working' }, true],
    ['読まれた・許可待ち（作業の途中）', { read: true, statusKind: 'waiting_permission' }, true],
    ['読まれた・サブエージェント待ち', { read: true, statusKind: 'waiting_subagents' }, true],
    ['読まれた・静か・送った直後', { read: true, sinceSentMs: ESC_RECENT_MS }, true],
    ['読まれた・静か・送って時間が経った', { read: true, sinceSentMs: ESC_RECENT_MS + 1 }, false],
    ['読まれた・入力待ちで時間が経った', { read: true, statusKind: 'waiting_input', sinceSentMs: 60_000 }, false],
    ['読まれていない・静かな状態でも戻す', { statusKind: 'waiting_input', sinceSentMs: 9_000 }, true],
  ]
  it.each(表)('%s', (_name, patch, expected) => {
    expect(shouldRestoreOnEsc({ ...基準, ...patch })).toBe(expected)
  })
})

describe('turnRunning', () => {
  it('走っている種別だけが真', () => {
    for (const kind of ['starting', 'working', 'waiting_permission', 'waiting_subagents', 'stalled'] as const) {
      expect(turnRunning(kind)).toBe(true)
    }
    for (const kind of ['waiting_input', 'ended', 'unknown'] as const) {
      expect(turnRunning(kind)).toBe(false)
    }
  })
})

describe('appendQueuedToDraft', () => {
  it('空の入力欄へは、待っていた順に改行でつなぐ', () => {
    expect(appendQueuedToDraft('', ['一つ目', '二つ目'])).toBe('一つ目\n二つ目')
  })
  it('字がある入力欄には、後ろへ足す', () => {
    expect(appendQueuedToDraft('書きかけ', ['待っていた'])).toBe('書きかけ\n待っていた')
  })
  it('待っているものが無ければそのまま', () => {
    expect(appendQueuedToDraft('書きかけ', [])).toBe('書きかけ')
  })
})
