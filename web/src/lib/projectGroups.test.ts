import { describe, expect, it } from 'vitest'
import {
  arrange,
  HARNESS_GROUP_NAME,
  layoutOf,
  moveToGroup,
  reorderGroups,
  reorderWithin,
  suggestByFolder,
} from '@/lib/projectGroups'
import type { ProjectGroupView, ProjectView } from '@/lib/protocol'

const group = (id: string, position: number): ProjectGroupView => ({ id, name: id, position })

describe('arrange', () => {
  const shape = (sections: ReturnType<typeof arrange<{ key: string; projectId?: string }>>) =>
    sections.map((section) => [
      section.kind === 'user' ? section.group.id : section.kind,
      section.items.map((item) => item.key),
    ])

  it('グループ → グループなし → ハーネス → 登録していないフォルダの順で、中は渡された順', () => {
    const items = [
      { key: 'h1', projectId: 'h1', kind: 'harness' as const },
      { key: 'a', projectId: 'a', groupId: 'g2' },
      { key: 'c' },
      { key: 'b', projectId: 'b' },
      { key: 'd', projectId: 'd', groupId: 'g2' },
      { key: 'e', projectId: 'e', groupId: '消えたグループ' },
      // 種類がハーネスなら、所属を名乗っていても固定のグループに入る
      { key: 'h2', projectId: 'h2', groupId: 'g1', kind: 'harness' as const },
    ]
    const sections = arrange(items, [group('g1', 0), group('g2', 1)])
    expect(shape(sections)).toEqual([
      ['g1', []],
      ['g2', ['a', 'd']],
      ['ungrouped', ['b', 'e']],
      ['harness', ['h1', 'h2']],
      ['unregistered', ['c']],
    ])
    expect(sections.find((section) => section.kind === 'harness')).toMatchObject({
      name: HARNESS_GROUP_NAME,
    })
  })

  it('ハーネスの枠も登録していないフォルダも無ければ、その区切りは出さない', () => {
    expect(shape(arrange([{ key: 'a', projectId: 'a' }], []))).toEqual([['ungrouped', ['a']]])
  })
})

describe('layoutOf', () => {
  it('設定フォルダを除き、全部の PJT を1回ずつ並べる', () => {
    const project = (id: string, group_id?: string, kind: 'project' | 'harness' = 'project') =>
      ({ id, host: 'local', path: `/${id}`, created_at: 0, position: 0, kind, group_id }) as ProjectView
    expect(
      layoutOf(
        [project('a', 'g'), project('h', undefined, 'harness'), project('b')],
        [group('g', 0), group('空', 1)],
      ),
    ).toEqual({
      groups: [
        { id: 'g', project_ids: ['a'] },
        { id: '空', project_ids: [] },
      ],
      ungrouped: ['b'],
    })
  })
})

describe('suggestByFolder', () => {
  const at = (path: string, host = 'local') => ({ host, path })
  const shape = (list: ReturnType<typeof suggestByFolder<ReturnType<typeof at>>>) =>
    list.map((each) => [each.name, each.projects.map((project) => project.path)])
  /** 半分の判定に引っかからないように足す、まとまらない PJT */
  const others = ['/srv/one', '/opt/two', '/mnt/three', '/var/four'].map((path) => at(path))

  it('2つ以上を含む一番近い親でまとめ、半分より多いフォルダは選ばない', () => {
    const projects = [
      at('/home/example/dev/work/api'),
      at('/home/example/dev/work/web'),
      at('/home/example/dev/play/game'),
      at('/home/example/dev/play/toy'),
      // 親が dev しかない（dev は全体の半分より多い）
      at('/home/example/dev/alone'),
      at('/srv/lonely'),
      at('/opt/lonely'),
      at('/mnt/lonely'),
    ]
    expect(shape(suggestByFolder(projects))).toEqual([
      ['work', ['/home/example/dev/work/api', '/home/example/dev/work/web']],
      ['play', ['/home/example/dev/play/game', '/home/example/dev/play/toy']],
    ])
  })

  it('ちょうど半分は選ぶ', () => {
    const projects = [at('/a/x/1'), at('/a/x/2'), at('/b/3'), at('/c/4')]
    expect(shape(suggestByFolder(projects))).toEqual([['x', ['/a/x/1', '/a/x/2']]])
  })

  it('自分自身も親として数える', () => {
    const projects = [at('/w/app'), at('/w/app/sub'), ...others]
    expect(shape(suggestByFolder(projects))).toEqual([['app', ['/w/app', '/w/app/sub']]])
  })

  it('1つしか残らないまとまりと、根は作らない', () => {
    // /w/x/sub の2つが先に抜けて、/w/x を選ぶのは lone だけになる
    const projects = [at('/w/x/sub/a'), at('/w/x/sub/b'), at('/w/x/lone'), ...others]
    expect(shape(suggestByFolder(projects))).toEqual([
      ['sub', ['/w/x/sub/a', '/w/x/sub/b']],
    ])
  })

  it('PC が違う物は別に数え、同じ名前は親の名前か番号で分ける', () => {
    const projects = [
      at('/home/a/tools/x'),
      at('/home/a/tools/y'),
      at('/home/b/tools/x'),
      at('/home/b/tools/y'),
      at('/home/a/tools/z', 'pc2'),
      at('/home/a/tools/w', 'pc2'),
      ...others,
    ]
    expect(suggestByFolder(projects).map((each) => each.name)).toEqual([
      'tools（a）',
      'tools（b）',
      'tools（a） 2',
    ])
  })

  it('既にあるグループの名前は使わず、長い名前は60字に収める', () => {
    const long = 'n'.repeat(70)
    const projects = [at('/w/app/1'), at('/w/app/2'), at(`/w/${long}/1`), at(`/w/${long}/2`), ...others]
    expect(suggestByFolder(projects, ['app']).map((each) => each.name)).toEqual([
      'app 2',
      'n'.repeat(60),
    ])
  })

  it('設定フォルダは分けず、母数にも数えない。固定のグループの名前は使わない', () => {
    const projects = [
      at('/w/ハーネス/1'),
      at('/w/ハーネス/2'),
      at('/srv/one'),
      at('/opt/two'),
    ]
    const harness = { ...at('/w/ハーネス/3'), kind: 'harness' as const }
    expect(suggestByFolder([...projects, harness]).map((each) => [each.name, each.projects])).toEqual(
      [['ハーネス 2', projects.slice(0, 2)]],
    )
  })

  it('Windows のパスでも分け、ドライブそのものは選ばない', () => {
    const projects = [
      at('C:\\Users\\example\\dev\\api'),
      at('C:\\Users\\example\\dev\\web'),
      at('D:\\one'),
      at('D:\\two'),
      ...others,
    ]
    expect(suggestByFolder(projects).map((each) => [each.name, each.projects.length])).toEqual([
      ['dev', 2],
    ])
  })
})

describe('配置の組み替え', () => {
  const layout = {
    groups: [
      { id: 'g1', project_ids: ['a', 'b', 'c'] },
      { id: 'g2', project_ids: ['d'] },
    ],
    ungrouped: ['e', 'f'],
  }

  it('移した先の末尾へ入れる（グループなしも）', () => {
    expect(moveToGroup(layout, ['a', 'e'], 'g2')).toEqual({
      groups: [
        { id: 'g1', project_ids: ['b', 'c'] },
        { id: 'g2', project_ids: ['d', 'a', 'e'] },
      ],
      ungrouped: ['f'],
    })
    expect(moveToGroup(layout, ['d'], null).ungrouped).toEqual(['e', 'f', 'd'])
  })

  it('区切りの中の並び替えは、隠れている枠の位置を動かさない', () => {
    expect(reorderWithin(layout, 'g1', ['c', 'a']).groups[0].project_ids).toEqual(['c', 'b', 'a'])
    expect(reorderWithin(layout, null, ['f', 'e']).ungrouped).toEqual(['f', 'e'])
  })

  it('グループの順を入れ替える', () => {
    expect(reorderGroups(layout, ['g2', 'g1']).groups.map((group) => group.id)).toEqual(['g2', 'g1'])
  })
})
