import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectGroupView, ProjectView } from '@/lib/protocol'
import {
  applyProjectGroups,
  clearProjectGroups,
  createPjtGroup,
  getPjtGroups,
  movePjts,
  orderPjtGroups,
  orderPjts,
  removePjtGroup,
  renamePjtGroup,
} from '@/stores/projectGroups'
import { clearProjects, getProjects, loadProjects, saveProjectOrder, upsertProjects } from '@/stores/projects'
import { saveCardOrder } from '@/stores/sessions'
import { clearSessions, getProjectGroups } from '@/stores/sessions'

const group = (id: string, position: number): ProjectGroupView => ({ id, name: id, position })
const frame = (id: string, position: number, group_id?: string): ProjectView => ({
  id,
  host: 'local',
  path: `/${id}`,
  created_at: 1,
  position,
  kind: 'project',
  group_id,
})

beforeEach(() => {
  clearProjects()
  clearProjectGroups()
  clearSessions()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('グループのストア', () => {
  it('並び順で持つ', () => {
    applyProjectGroups([group('b', 1), group('a', 0)])
    expect(getPjtGroups().map((each) => each.id)).toEqual(['a', 'b'])
  })

  it('まとめて取り込んだ枠は、一覧の箱にも所属と順が乗り、載っていない枠は残る', () => {
    upsertProjects([frame('a', 0), frame('b', 1), frame('c', 2)])
    upsertProjects([frame('b', 0, 'g'), frame('a', 1)])
    expect(getProjects().map((each) => each.id)).toEqual(['b', 'a', 'c'])
    expect(getProjectGroups().map((box) => [box.projectId, box.groupId])).toEqual([
      ['b', 'g'],
      ['a', undefined],
      ['c', undefined],
    ])
  })

  it('枠とグループは、両方そろってから取り込む', async () => {
    const seen: [number, number][] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = url === '/api/project-groups' ? [group('g', 0)] : [frame('a', 0, 'g')]
        return {
          ok: true,
          json: async () => {
            seen.push([getProjects().length, getPjtGroups().length])
            return body
          },
        }
      }),
    )
    await loadProjects()
    expect(seen).toEqual([
      [0, 0],
      [0, 0],
    ])
    expect(getProjects()).toHaveLength(1)
    expect(getPjtGroups()).toHaveLength(1)
  })

  it('グループが読めなくても、読み直した末に枠は出す', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/projects'
          ? { ok: true, json: async () => [frame('a', 0)] }
          : { ok: false, json: async () => ({}) },
      ),
    )
    const load = loadProjects()
    await vi.runAllTimersAsync()
    await load
    expect(getProjects()).toHaveLength(1)
    vi.useRealTimers()
  })

  it('口を叩くだけでストアは書き換えず、断られた文を返す', async () => {
    const calls: [string, string, unknown][] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push([
          String(init.method),
          url,
          init.body === undefined ? undefined : JSON.parse(String(init.body)),
        ])
        return url === '/api/project-groups'
          ? { ok: false, text: async () => '「仕事」という名前のグループはもうあります' }
          : { ok: true, text: async () => '' }
      }),
    )
    applyProjectGroups([group('g', 0)])
    expect(await createPjtGroup('仕事', ['a'])).toBe('「仕事」という名前のグループはもうあります')
    expect(await renamePjtGroup('g', '本業')).toBeNull()
    expect(await movePjts(['a'], null)).toBeNull()
    expect(await orderPjts('g', ['b', 'a'])).toBeNull()
    expect(await orderPjtGroups(['g'])).toBeNull()
    expect(await removePjtGroup('g')).toBeNull()
    expect(getPjtGroups()).toEqual([group('g', 0)])
    expect(calls).toEqual([
      ['POST', '/api/project-groups', { name: '仕事', project_ids: ['a'] }],
      ['PUT', '/api/project-groups/g', { name: '本業' }],
      ['PUT', '/api/projects/layout', { op: 'move', project_ids: ['a'], group_id: null }],
      ['PUT', '/api/projects/layout', { op: 'order', group_id: 'g', project_ids: ['b', 'a'] }],
      ['PUT', '/api/projects/layout', { op: 'groups', group_ids: ['g'] }],
      ['DELETE', '/api/project-groups/g', undefined],
    ])
  })

  it('並びの操作は前の返事を待ってから次を送り、断られても次は送る', async () => {
    const sent: string[] = []
    const answers: ((response: unknown) => void)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((resolve) => {
            sent.push(JSON.parse(String(init.body)).op)
            answers.push(resolve)
          }),
      ),
    )
    const results = [movePjts(['a'], 'g'), orderPjts('g', ['a']), orderPjtGroups(['g'])]
    await vi.waitFor(() => expect(sent).toEqual(['move']))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toEqual(['move'])

    answers[0]({ ok: false, text: async () => '断り' })
    await vi.waitFor(() => expect(sent).toEqual(['move', 'order']))
    answers[1]({ ok: true })
    await vi.waitFor(() => expect(sent).toEqual(['move', 'order', 'groups']))
    answers[2]({ ok: true })
    expect(await Promise.all(results)).toEqual(['断り', null, null])
  })

  it('枠の順の保存も、前の並びの返事を待ってから送り、後の並びの操作はそれを待つ', async () => {
    const sent: string[] = []
    const answers: ((response: unknown) => void)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (url: string) =>
          new Promise((resolve) => {
            sent.push(url)
            answers.push(resolve)
          }),
      ),
    )
    const results = [movePjts(['a'], 'g'), saveProjectOrder(['h2', 'h1']), orderPjtGroups(['g'])]
    await vi.waitFor(() => expect(sent).toEqual(['/api/projects/layout']))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toHaveLength(1)

    answers[0]({ ok: true })
    await vi.waitFor(() => expect(sent).toEqual(['/api/projects/layout', '/api/projects/order']))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toHaveLength(2)
    answers[1]({ ok: false, text: async () => '断り' })
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    answers[2]({ ok: true })
    expect(await Promise.all(results)).toEqual([null, '断り', null])
  })

  it('カードの順を続けて送っても、前の返事を待ってから次を送る', async () => {
    const sent: string[] = []
    const answers: ((response: unknown) => void)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((resolve) => {
            sent.push(String(init.body))
            answers.push(resolve)
          }),
      ),
    )
    const results = [
      saveCardOrder('', '/dev/work/a', ['b', 'a', 'c']),
      saveCardOrder('', '/dev/work/a', ['b', 'c', 'a']),
    ]
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sent).toHaveLength(1)

    answers[0]({ ok: true })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(JSON.parse(sent[1])).toEqual({ host: '', path: '/dev/work/a', card_ids: ['b', 'c', 'a'] })
    answers[1]({ ok: true })
    expect(await Promise.all(results)).toEqual([null, null])
  })

  it('返事が来ないまま時間が切れたら、断りにして次を送る', async () => {
    const giveUp: AbortController[] = []
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      giveUp.push(new AbortController())
      return giveUp.at(-1)!.signal
    })
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('timeout')))
          if (giveUp.length > 1) resolve({ ok: true })
        }),
    )
    vi.stubGlobal('fetch', fetch)
    const stuck = movePjts(['a'], 'g')
    const after = orderPjtGroups(['g'])
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    giveUp[0].abort()
    expect(await stuck).toBe('並べ替えを保存できませんでした')
    expect(await after).toBeNull()
    expect(timeout.mock.calls).toEqual([[10_000], [10_000]])
    timeout.mockRestore()
  })
})
