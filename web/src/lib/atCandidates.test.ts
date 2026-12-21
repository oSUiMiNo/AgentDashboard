import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirEntry } from './hostfs'
import {
  INDEX_TTL_MS,
  MAX_INDEX_ENTRIES,
  MAX_INDEX_LISTINGS,
  candidatesFor,
  crawlProject,
  ensureProjectIndex,
  ignoreNamesFrom,
  matchTier,
  resetProjectIndexesForTests,
  type IndexFs,
  type IndexedEntry,
} from './atCandidates'

const dir = (name: string): DirEntry => ({ name, kind: 'dir', is_project: false })
const file = (name: string): DirEntry => ({ name, kind: 'file', is_project: false })
const root = { dirPart: '', namePart: '' }

describe('ignoreNamesFrom', () => {
  it('名前だけの行を拾う（先頭・末尾の / は落とす）', () => {
    expect([...ignoreNamesFrom('node_modules\n/dist\nlogs/\n')]).toEqual([
      'node_modules',
      'dist',
      'logs',
    ])
  })

  it('コメント・否定・ワイルドカード・パスは拾わない', () => {
    expect(ignoreNamesFrom('# x\n!keep\n*.log\na/b\n\n').size).toBe(0)
  })
})

describe('matchTier', () => {
  it('前方一致が最良、部分一致、飛び飛びの一致の順', () => {
    expect(matchTier('Composer.tsx', 'comp')).toBe(0)
    expect(matchTier('MyComposer.tsx', 'comp')).toBe(1)
    expect(matchTier('cmpsr.ts', 'cmp')).toBe(0)
    expect(matchTier('composer', 'cpr')).toBe(2)
  })

  it('1文字では飛び飛びの一致を使わない', () => {
    expect(matchTier('abc', 'z')).toBeNull()
    expect(matchTier('abc', 'c')).toBe(1)
  })

  it('空の問いはすべて当たる', () => {
    expect(matchTier('x', '')).toBe(0)
  })

  it('当たらなければ null', () => {
    expect(matchTier('abc', 'xyz')).toBeNull()
  })
})

describe('candidatesFor（降りる道）', () => {
  it('フォルダを先に、名前の順に並べる', () => {
    const list = [file('b.ts'), dir('src'), file('a.ts'), dir('lib')]
    expect(candidatesFor(root, list, [], new Set()).map((c) => c.path)).toEqual([
      'lib/',
      'src/',
      'a.ts',
      'b.ts',
    ])
  })

  it('.git は出さない', () => {
    const list = [dir('.git'), file('a.ts')]
    expect(candidatesFor(root, list, [], new Set()).map((c) => c.name)).toEqual(['a.ts'])
  })

  it('重いフォルダ・.gitignore の名前・隠しファイルは後ろへ回す（消さない）', () => {
    const list = [dir('node_modules'), dir('.cache'), dir('secret'), file('.env'), file('a.ts'), dir('src')]
    const names = candidatesFor(root, list, [], new Set(['secret'])).map((c) => c.name)
    expect(names.slice(0, 2)).toEqual(['src', 'a.ts'])
    expect(names.sort()).toEqual(['.cache', '.env', 'a.ts', 'node_modules', 'secret', 'src'].sort())
  })

  it('. で始まる語を打ったら、隠しファイルを後ろへ回さない', () => {
    const list = [file('.env'), file('a.ts')]
    const names = candidatesFor({ dirPart: '', namePart: '.e' }, list, [], new Set()).map((c) => c.name)
    expect(names).toEqual(['.env'])
  })

  it('入れた先のパスは dirPart をつなげた形', () => {
    const got = candidatesFor({ dirPart: 'web/src/', namePart: 'li' }, [dir('lib'), file('lint.ts'), file('x')], [], new Set())
    expect(got.map((c) => c.path)).toEqual(['web/src/lib/', 'web/src/lint.ts'])
    expect(got[0]).toMatchObject({ dir: 'web/src/', name: 'lib', isDir: true })
  })

  it('当たらなければ空', () => {
    expect(candidatesFor({ dirPart: '', namePart: 'zzz' }, [file('a.ts')], [], new Set())).toEqual([])
  })
})

describe('candidatesFor（探す道）', () => {
  const indexed: IndexedEntry[] = [
    { path: 'web/src/Composer.tsx', name: 'Composer.tsx', dir: 'web/src/', isDir: false },
    { path: 'web/src/components/Composer/', name: 'Composer', dir: 'web/src/components/', isDir: true },
    { path: 'docs/composer-notes.md', name: 'composer-notes.md', dir: 'docs/', isDir: false },
    { path: 'a.ts', name: 'a.ts', dir: '', isDir: false },
  ]

  it('/ を含まない語は、深いところの当たりも出す（浅い順）', () => {
    const got = candidatesFor({ dirPart: '', namePart: 'compo' }, [], indexed, new Set())
    expect(got.map((c) => c.path)).toEqual([
      'docs/composer-notes.md',
      'web/src/Composer.tsx',
      'web/src/components/Composer/',
    ])
  })

  it('降りる道（dirPart がある）では探す道を使わない', () => {
    expect(candidatesFor({ dirPart: 'web/', namePart: 'compo' }, [], indexed, new Set())).toEqual([])
  })

  it('語が空のときは探す道を使わない（直下だけ）', () => {
    expect(candidatesFor(root, [file('x')], indexed, new Set()).map((c) => c.path)).toEqual(['x'])
  })

  it('直下の当たりと同じものは二重に出さない', () => {
    const got = candidatesFor(
      { dirPart: '', namePart: 'a' },
      [file('a.ts')],
      [{ path: 'a.ts', name: 'a.ts', dir: '', isDir: false }],
      new Set(),
    )
    expect(got).toHaveLength(1)
  })
})

function fakeFs(tree: Record<string, DirEntry[]>, gitignore?: string): IndexFs & { listed: string[] } {
  const listed: string[] = []
  return {
    listed,
    async listDir(path) {
      listed.push(path)
      const entries = tree[path]
      if (entries === undefined) {
        throw new Error('no such dir')
      }
      return { entries, truncated: false }
    },
    async readText() {
      if (gitignore === undefined) {
        throw new Error('no .gitignore')
      }
      return gitignore
    },
  }
}

describe('crawlProject', () => {
  it('浅い順に数え上げ、重いフォルダ・隠し・.gitignore の名前には入らない', async () => {
    const fs = fakeFs(
      {
        '/p': [dir('src'), dir('node_modules'), dir('.git'), dir('build2'), file('README.md'), file('.env')],
        '/p/src': [file('main.ts'), dir('deep')],
        '/p/src/deep': [file('x.ts')],
        '/p/node_modules': [file('never.js')],
        '/p/build2': [file('never.js')],
      },
      'build2\n',
    )
    const index = await crawlProject(fs, '/p', () => {})
    expect(index.entries.map((e) => e.path).sort()).toEqual(
      ['README.md', 'src/', 'src/deep/', 'src/deep/x.ts', 'src/main.ts'].sort(),
    )
    expect(index.done).toBe(true)
    expect(fs.listed).not.toContain('/p/node_modules')
    expect(index.ignore.has('build2')).toBe(true)
  })

  it('一覧の回数に上限がある。超えたら partial', async () => {
    const wide: DirEntry[] = Array.from({ length: MAX_INDEX_LISTINGS + 10 }, (_, i) => dir(`d${i}`))
    const tree: Record<string, DirEntry[]> = { '/p': wide }
    for (const one of wide) {
      tree[`/p/${one.name}`] = []
    }
    const fs = fakeFs(tree)
    const index = await crawlProject(fs, '/p', () => {})
    expect(fs.listed.length).toBeLessThanOrEqual(MAX_INDEX_LISTINGS)
    expect(index.partial).toBe(true)
  })

  it('1回の取り込みで上限を超えても、候補は6000件で止まり partial になる（レビュー2回目 C10）', async () => {
    const tree: Record<string, DirEntry[]> = {}
    const top: DirEntry[] = []
    for (let d = 0; d < 8; d += 1) {
      top.push(dir(`d${d}`))
      tree[`/p/d${d}`] = Array.from({ length: 1000 }, (_, i) => file(`f${i}.ts`))
    }
    tree['/p'] = top
    const index = await crawlProject(fakeFs(tree), '/p', () => {})
    expect(index.entries.length).toBeLessThanOrEqual(MAX_INDEX_ENTRIES)
    expect(index.partial).toBe(true)
  })

  it('深さの上限を超えたら partial', async () => {
    const tree: Record<string, DirEntry[]> = {
      '/p': [dir('a')],
      '/p/a': [dir('b')],
      '/p/a/b': [dir('c')],
      '/p/a/b/c': [dir('d')],
      '/p/a/b/c/d': [file('z.ts')],
    }
    const index = await crawlProject(fakeFs(tree), '/p', () => {})
    expect(index.entries.map((e) => e.path)).not.toContain('a/b/c/d/z.ts')
    expect(index.partial).toBe(true)
  })

  it('読めないフォルダがあっても落ちず、partial にする', async () => {
    const fs = fakeFs({ '/p': [dir('gone'), file('a.ts')] })
    const index = await crawlProject(fs, '/p', () => {})
    expect(index.entries.map((e) => e.path)).toContain('a.ts')
    expect(index.partial).toBe(true)
  })
})

describe('ensureProjectIndex（共有と寿命）', () => {
  beforeEach(() => resetProjectIndexesForTests())

  it('同じ鍵で2回呼んでも、数え上げは1回', async () => {
    const fs = fakeFs({ '/p': [file('a.ts')] })
    const listener = vi.fn()
    ensureProjectIndex('k', '/p', fs, listener)
    ensureProjectIndex('k', '/p', fs, listener)
    await vi.waitFor(() => expect(listener.mock.calls.at(-1)?.[0].done).toBe(true))
    expect(fs.listed.filter((p) => p === '/p')).toHaveLength(1)
  })

  it('外した後は通知が来ない', async () => {
    const fs = fakeFs({ '/p': [file('a.ts')] })
    const listener = vi.fn()
    const release = ensureProjectIndex('k', '/p', fs, listener)
    release()
    const calls = listener.mock.calls.length
    await new Promise((r) => setTimeout(r, 20))
    expect(listener.mock.calls.length).toBe(calls)
  })

  it('終わって時間が過ぎていたら、数え直す', async () => {
    const fs = fakeFs({ '/p': [file('a.ts')] })
    let now = 1_000
    const first = vi.fn()
    ensureProjectIndex('k', '/p', fs, first, () => now)
    await vi.waitFor(() => expect(first.mock.calls.at(-1)?.[0].done).toBe(true))
    now += INDEX_TTL_MS + 1
    const second = vi.fn()
    ensureProjectIndex('k', '/p', fs, second, () => now)
    await vi.waitFor(() => expect(second.mock.calls.at(-1)?.[0].done).toBe(true))
    expect(fs.listed.filter((p) => p === '/p')).toHaveLength(2)
  })
})
