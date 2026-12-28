import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectGroupView, ProjectView } from '@/lib/protocol'
import {
  applyProjectGroups,
  clearProjectGroups,
  createPjtGroup,
  getPjtGroups,
  removePjtGroup,
  renamePjtGroup,
  savePjtLayout,
} from '@/stores/projectGroups'
import { clearProjects, getProjects, loadProjects, upsertProjects } from '@/stores/projects'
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

  it('グループが読めなくても枠は出す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/projects'
          ? { ok: true, json: async () => [frame('a', 0)] }
          : { ok: false, json: async () => ({}) },
      ),
    )
    await loadProjects()
    expect(getProjects()).toHaveLength(1)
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
    expect(await savePjtLayout({ groups: [{ id: 'g', project_ids: [] }], ungrouped: ['a'] })).toBeNull()
    expect(await removePjtGroup('g')).toBeNull()
    expect(getPjtGroups()).toEqual([group('g', 0)])
    expect(calls).toEqual([
      ['POST', '/api/project-groups', { name: '仕事', project_ids: ['a'] }],
      ['PUT', '/api/project-groups/g', { name: '本業' }],
      ['PUT', '/api/projects/layout', { groups: [{ id: 'g', project_ids: [] }], ungrouped: ['a'] }],
      ['DELETE', '/api/project-groups/g', undefined],
    ])
  })
})
