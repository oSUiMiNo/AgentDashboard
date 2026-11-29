import { describe, expect, it } from 'vitest'

import { findHarnessCandidates, ハーネスの候補 } from './harness'
import { HostFsError, type DirListing } from './hostfs'

function listing(path: string): DirListing {
  return { path, entries: [], truncated: false }
}

function fakeList(existing: readonly string[], home = '/home/me') {
  const asked: (string | undefined)[] = []
  const list = async (_host: string, path?: string): Promise<DirListing> => {
    asked.push(path)
    if (path === undefined) {
      return listing(home)
    }
    if (existing.includes(path)) {
      return listing(path)
    }
    throw new HostFsError(404, '見つかりません')
  }
  return { list, asked }
}

describe('設定フォルダの候補', () => {
  it('表は3社を指す', () => {
    expect(ハーネスの候補.map((spec) => spec.rel)).toEqual([
      '.claude',
      '.codex',
      '.config/opencode',
    ])
  })

  it('家の下で引けたものだけを、表の順に返す', async () => {
    const { list } = fakeList(['/home/me/.config/opencode', '/home/me/.claude'])

    const found = await findHarnessCandidates('local', list)

    expect(found.map((entry) => entry.id)).toEqual(['claude', 'opencode'])
    expect(found.map((entry) => entry.path)).toEqual([
      '/home/me/.claude',
      '/home/me/.config/opencode',
    ])
    expect(found[0].label).toBe('Claude Code')
    expect(found.map((entry) => entry.shown)).toEqual(['~/.claude', '~/.config/opencode'])
  })

  it('家のパスの末尾の区切りは重ねない', async () => {
    const { list, asked } = fakeList(['/home/me/.codex'], '/home/me/')

    const found = await findHarnessCandidates('local', list)

    expect(found.map((entry) => entry.id)).toEqual(['codex'])
    expect(asked).toContain('/home/me/.codex')
    expect(asked).not.toContain('/home/me//.codex')
  })

  it('全部引けなければ空', async () => {
    const { list } = fakeList([])
    expect(await findHarnessCandidates('local', list)).toEqual([])
  })

  it('家が引けない（寝ている PC）ときも落ちずに空を返す', async () => {
    const list = async (): Promise<DirListing> => {
      throw new HostFsError(503, 'PC が繋がっていません')
    }
    expect(await findHarnessCandidates('pc-1', list)).toEqual([])
  })
})
