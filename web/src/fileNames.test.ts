import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOTS = ['src', 'e2e']
const CODE = /\.(?:tsx?|jsx?|mjs|cjs)$/

export function clashes(names: string[]): string[][] {
  const seen = new Map<string, Set<string>>()
  const add = (key: string, name: string) => seen.set(key, (seen.get(key) ?? new Set()).add(name))
  for (const name of names) {
    add(name.toLowerCase(), name)
    if (CODE.test(name)) {
      add(name.replace(CODE, '').toLowerCase(), name)
    }
  }
  return [...seen.values()].filter((same) => same.size > 1).map((same) => [...same].sort())
}

function walk(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true })
  const here = clashes(entries.map((entry) => entry.name)).map((same) => `${dir}: ${same.join(' と ')}`)
  return [...here, ...entries.filter((entry) => entry.isDirectory()).flatMap((entry) => walk(join(dir, entry.name)))]
}

describe('ファイルの名前（Mac と Windows は大文字と小文字を区別しない）', () => {
  it('大文字と小文字だけが違う名前や、拡張子を省くと重なる名前を見つける', () => {
    expect(clashes(['RelayAmend.tsx', 'relayAmend.ts'])).toEqual([['RelayAmend.tsx', 'relayAmend.ts']])
    expect(clashes(['Icon.svg', 'icon.svg'])).toEqual([['Icon.svg', 'icon.svg']])
    expect(clashes(['Foo.tsx', 'Foo.test.tsx', 'foo.css', 'useFoo.ts'])).toEqual([])
  })

  it('同じフォルダに、Mac と Windows で同じ物になる名前を並べない', () => {
    expect(ROOTS.flatMap((root) => walk(resolve(process.cwd(), root)))).toEqual([])
  })
})
