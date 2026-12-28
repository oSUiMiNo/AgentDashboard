import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { usePjtMove } from '@/lib/usePjtMove'
import { ECHO_TIMEOUT_MS } from '@/lib/useReorder'
import type { ProjectView } from '@/lib/protocol'
import { clearProjectGroups } from '@/stores/projectGroups'
import { clearProjects, upsertProjects, useProjects } from '@/stores/projects'

const frame = (id: string, group_id?: string): ProjectView => ({
  id,
  host: 'local',
  path: `/${id}`,
  created_at: 1,
  position: 0,
  kind: 'project',
  group_id,
})

/** 返事を返す口（送った順） */
let answers: ((reason: string | null) => void)[] = []
let results: (string | null)[] = []

beforeEach(() => {
  vi.useFakeTimers()
  answers = []
  results = []
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise((resolve) => {
          answers.push((reason) => resolve({ ok: reason === null, text: async () => reason }))
        }),
    ),
  )
  upsertProjects([frame('a'), frame('b')])
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearProjects()
  clearProjectGroups()
})

/** 画面と同じく、並べる物は枠の記録から作る */
const useMovable = () => {
  const projects = useProjects()
  return usePjtMove(
    projects.map((project) => ({ projectId: project.id, groupId: project.group_id })),
    (reason) => results.push(reason),
  )
}

const setup = () => {
  const hook = renderHook(useMovable)
  const placed = () =>
    Object.fromEntries(
      hook.result.current.shown.map((item) => [item.projectId, item.groupId ?? null]),
    )
  const move = (id: string, to: string | null) => act(() => hook.result.current.move([id], to))
  return { placed, move }
}

const run = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const answer = async (at: number, reason: string | null = null) => {
  await run()
  answers[at](reason)
  await run()
}
const arrive = (...frames: ProjectView[]) => act(() => upsertProjects(frames))

describe('続けての移動', () => {
  it('2つ目を移しても、1つ目は知らせが届くまで移した先に出たまま', async () => {
    const { placed, move } = setup()
    move('a', 'g1')
    move('b', 'g2')
    expect(placed()).toEqual({ a: 'g1', b: 'g2' })

    await answer(0)
    arrive(frame('a', 'g1'))
    expect(placed()).toEqual({ a: 'g1', b: 'g2' })

    await answer(1)
    arrive(frame('b', 'g2'))
    expect(placed()).toEqual({ a: 'g1', b: 'g2' })
  })

  it('同じ枠は後の行き先が勝ち、元へ戻す移動でも前の知らせで跳ばない', async () => {
    const { placed, move } = setup()
    move('a', 'g1')
    move('a', null)
    expect(placed().a).toBeNull()

    await answer(0)
    arrive(frame('a', 'g1'))
    expect(placed().a).toBeNull()

    await answer(1)
    arrive(frame('a'))
    expect(placed().a).toBeNull()
  })

  it('断られた操作の分だけを手放し、理由を渡す', async () => {
    const { placed, move } = setup()
    move('a', 'g1')
    move('b', 'g2')
    await answer(0, '断り')
    expect(placed()).toEqual({ a: null, b: 'g2' })
    expect(results).toEqual(['断り'])
  })

  it('返事の後で知らせが来なければ、時間が切れた分から手放す', async () => {
    const { placed, move } = setup()
    move('a', 'g1')
    move('b', 'g2')
    // 返事を待っている間は、いくら経っても手放さない
    await run(ECHO_TIMEOUT_MS)
    expect(placed()).toEqual({ a: 'g1', b: 'g2' })

    await answer(0)
    await run(ECHO_TIMEOUT_MS)
    expect(placed()).toEqual({ a: null, b: 'g2' })
    await answer(1)
    await run(ECHO_TIMEOUT_MS)
    expect(placed()).toEqual({ a: null, b: null })
  })
})
