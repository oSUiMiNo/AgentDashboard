import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  filterCandidates,
  harvestCandidates,
  matchCandidates,
  slashQueryAt,
  type FsPort,
  type SlashCandidate,
} from './slashCandidates'
import { BUILTIN_COMMANDS } from './builtinCommands'

/**
 * 偽のディスク。**口を引数で受け取る作りなので、モックを差し込まずに済む**。
 *
 * キーは絶対パス。フォルダは配列、ファイルは文字列で置く。
 */
function fakeFs(
  tree: Record<string, string[] | string>,
  options: { home?: string; truncated?: string[] } = {},
): FsPort {
  const home = options.home ?? '/home/tester'
  const truncated = new Set(options.truncated ?? [])
  return {
    listDir: async (path?: string) => {
      const target = path ?? home
      const entry = tree[target]
      if (!Array.isArray(entry)) throw new Error(`no such dir: ${target}`)
      return {
        path: target,
        entries: entry.map((name) => ({
          name: name.replace(/\/$/, ''),
          kind: name.endsWith('/') ? ('dir' as const) : ('file' as const),
          is_project: false,
        })),
        truncated: truncated.has(target),
      }
    },
    readFile: async (path: string) => {
      const entry = tree[path]
      if (typeof entry !== 'string') throw new Error(`no such file: ${path}`)
      return { path, text: entry, truncated: false, bytes: entry.length }
    },
  }
}

const names = (candidates: SlashCandidate[]) => candidates.map((c) => c.name)
/** 組み込みを除いた、ディスク由来のぶんだけ見る */
const fromDisk = (candidates: SlashCandidate[]) =>
  candidates.filter((c) => c.source !== 'builtin')

// ---------------------------------------------------------------------------
// テスト計画フェーズ2：集める・ディスクの3種（設計§2-1）
// ---------------------------------------------------------------------------

describe('ディスクの3種を集める', () => {
  it('利用者のコマンドが、拡張子を落とした名前で出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['deploy.md', 'README.txt'],
      '/home/tester/.claude/commands/deploy.md': '---\ndescription: 配る\n---\n本文',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['deploy'])
    // **`.md` でないものは拾わない**
    expect(names(fromDisk(candidates))).not.toContain('README')
  })

  it('PJT のコマンドも同じように出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/work/proj/.claude/commands': ['build.md'],
      '/work/proj/.claude/commands/build.md': '---\ndescription: 建てる\n---\n',
    })
    const { candidates } = await harvestCandidates(fs, '/work/proj')
    expect(names(fromDisk(candidates))).toEqual(['build'])
  })

  it('スキルはフォルダ名で出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/skills': ['pjt_read/'],
      '/home/tester/.claude/skills/pjt_read/SKILL.md': '---\ndescription: 読む\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['pjt_read'])
  })

  it('PJT のスキルも同じように出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/work/proj/.claude/skills': ['local_only/'],
      '/work/proj/.claude/skills/local_only/SKILL.md': '---\ndescription: PJT用\n---\n',
    })
    const { candidates } = await harvestCandidates(fs, '/work/proj')
    expect(names(fromDisk(candidates))).toEqual(['local_only'])
  })

  it('同じ名前が PJT と利用者スコープの両方にあれば、PJT のほうが残る', async () => {
    // **探索順がそのまま優先順**（設計§2-1）。別の順にすると画面が嘘をつく
    const fs = fakeFs({
      '/home/tester': [],
      '/work/proj/.claude/commands': ['same.md'],
      '/work/proj/.claude/commands/same.md': '---\ndescription: PJT側\n---\n',
      '/home/tester/.claude/commands': ['same.md'],
      '/home/tester/.claude/commands/same.md': '---\ndescription: 利用者側\n---\n',
    })
    const { candidates } = await harvestCandidates(fs, '/work/proj')
    const same = candidates.filter((c) => c.name === 'same')
    expect(same).toHaveLength(1)
    expect(same[0]?.source).toBe('project-command')
    expect(same[0]?.description).toBe('PJT側')
  })

  it('同じ名前がコマンドとスキルの両方にあれば、コマンドのほうが残る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['dup.md'],
      '/home/tester/.claude/commands/dup.md': '---\ndescription: コマンド側\n---\n',
      '/home/tester/.claude/skills': ['dup/'],
      '/home/tester/.claude/skills/dup/SKILL.md': '---\ndescription: スキル側\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    const dup = candidates.filter((c) => c.name === 'dup')
    expect(dup).toHaveLength(1)
    expect(dup[0]?.source).toBe('user-command')
  })

  it('ホームは画面が組み立てず、listDir の返り値から取る', async () => {
    // **ホームを知っているのは PC 側だけ**（設計§2-1）
    const fs = fakeFs(
      {
        '/srv/other-home': [],
        '/srv/other-home/.claude/commands': ['far.md'],
        '/srv/other-home/.claude/commands/far.md': '---\ndescription: 別のホーム\n---\n',
      },
      { home: '/srv/other-home' },
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['far'])
  })

  it('入れ子のコマンドが /sub:名前 として出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['sub/'],
      '/home/tester/.claude/commands/sub': ['x.md'],
      '/home/tester/.claude/commands/sub/x.md': '---\ndescription: 入れ子\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['sub:x'])
  })

  it('1つ読めなくても、その1件だけ落ちて残りは出る', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['ok.md', 'broken.md'],
      '/home/tester/.claude/commands/ok.md': '---\ndescription: 読める\n---\n',
      // broken.md は tree に置かない＝読めない
    })
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['ok'])
    expect(unreadable).toBe(1)
  })

  it('コマンドのフォルダが無くても、異常にしない', async () => {
    // **1つも置いていない機械が普通にある**
    const fs = fakeFs({ '/home/tester': [] })
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(fromDisk(candidates)).toEqual([])
    expect(unreadable).toBe(0)
  })

  it('打ち切られたことを隠さない', async () => {
    const fs = fakeFs(
      {
        '/home/tester': [],
        '/home/tester/.claude/commands': ['a.md'],
        '/home/tester/.claude/commands/a.md': '---\ndescription: あ\n---\n',
      },
      { truncated: ['/home/tester/.claude/commands'] },
    )
    const { truncated } = await harvestCandidates(fs)
    expect(truncated).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// テスト計画フェーズ3：集める・プラグインと組み込み（設計§2-2・§2-3）
// ---------------------------------------------------------------------------

/** 実物と同じ形の索引を作る（`plugins` の値は**エントリの配列**）。 */
function pluginTree(
  extra: Record<string, string[] | string>,
  enabled: Record<string, boolean>,
  installed: Record<string, string>,
): Record<string, string[] | string> {
  return {
    '/home/tester': [],
    '/home/tester/.claude/settings.json': JSON.stringify({ enabledPlugins: enabled }),
    '/home/tester/.claude/plugins/installed_plugins.json': JSON.stringify({
      version: 2,
      plugins: Object.fromEntries(
        Object.entries(installed).map(([key, path]) => [key, [{ scope: 'user', installPath: path }]]),
      ),
    }),
    ...extra,
  }
}

describe('プラグインを索引から辿る', () => {
  it('enabledPlugins が true のものだけ拾う', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/on/0.1.15/.claude-plugin/plugin.json': JSON.stringify({ name: 'on' }),
          '/cache/on/0.1.15/skills': ['use/'],
          '/cache/on/0.1.15/skills/use/SKILL.md': '---\ndescription: 有効\n---\n',
          '/cache/off/abc/.claude-plugin/plugin.json': JSON.stringify({ name: 'off' }),
          '/cache/off/abc/skills': ['nope/'],
          '/cache/off/abc/skills/nope/SKILL.md': '---\ndescription: 無効\n---\n',
        },
        { 'on@m': true, 'off@m': false },
        { 'on@m': '/cache/on/0.1.15', 'off@m': '/cache/off/abc' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['on:use'])
  })

  it('installPath を索引から引く（末尾の版を組み立てない）', async () => {
    // **git の sha と 0.1.15 形式が混在しても引ける**（設計§2-2）
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/a/85cce0381e78/.claude-plugin/plugin.json': JSON.stringify({ name: 'a' }),
          '/cache/a/85cce0381e78/skills': ['one/'],
          '/cache/a/85cce0381e78/skills/one/SKILL.md': '---\ndescription: sha 形式\n---\n',
          '/cache/b/0.1.15/.claude-plugin/plugin.json': JSON.stringify({ name: 'b' }),
          '/cache/b/0.1.15/skills': ['two/'],
          '/cache/b/0.1.15/skills/two/SKILL.md': '---\ndescription: 版番号形式\n---\n',
        },
        { 'a@m': true, 'b@m': true },
        { 'a@m': '/cache/a/85cce0381e78', 'b@m': '/cache/b/0.1.15' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['a:one', 'b:two'])
  })

  it('plugin.json の name が名前の前半になる', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          // **フォルダ名は版。名乗りと違う**
          '/cache/x/9f9f/.claude-plugin/plugin.json': JSON.stringify({ name: 'nicename' }),
          '/cache/x/9f9f/skills': ['go/'],
          '/cache/x/9f9f/skills/go/SKILL.md': '---\ndescription: 名乗り\n---\n',
        },
        { 'x@m': true },
        { 'x@m': '/cache/x/9f9f' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['nicename:go'])
  })

  it('skills を差し替えていても数えられる（追加なので既定も見る）', async () => {
    // **`skills` は「追加」**（設計§2-2）。既定の skills/ は常に見られる
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/p/1/.claude-plugin/plugin.json': JSON.stringify({
            name: 'p',
            skills: './extra/',
          }),
          '/cache/p/1/skills': ['base/'],
          '/cache/p/1/skills/base/SKILL.md': '---\ndescription: 既定\n---\n',
          '/cache/p/1/extra': ['more/'],
          '/cache/p/1/extra/more/SKILL.md': '---\ndescription: 追加\n---\n',
        },
        { 'p@m': true },
        { 'p@m': '/cache/p/1' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates)).sort()).toEqual(['p:base', 'p:more'])
  })

  it('commands は置換なので、書いてあれば既定の commands/ を見ない', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/p/1/.claude-plugin/plugin.json': JSON.stringify({
            name: 'p',
            commands: './mycmds/',
          }),
          '/cache/p/1/commands': ['ignored.md'],
          '/cache/p/1/commands/ignored.md': '---\ndescription: 見ないはず\n---\n',
          '/cache/p/1/mycmds': ['used.md'],
          '/cache/p/1/mycmds/used.md': '---\ndescription: こちらを見る\n---\n',
        },
        { 'p@m': true },
        { 'p@m': '/cache/p/1' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['p:used'])
  })

  it('commands を持たず skills だけのプラグインを、異常として落とさない', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/p/1/.claude-plugin/plugin.json': JSON.stringify({ name: 'p' }),
          '/cache/p/1/skills': ['only/'],
          '/cache/p/1/skills/only/SKILL.md': '---\ndescription: スキルだけ\n---\n',
          // commands/ は置かない
        },
        { 'p@m': true },
        { 'p@m': '/cache/p/1' },
      ),
    )
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['p:only'])
    expect(unreadable).toBe(0)
  })

  it('MCP だけを配るプラグイン（SKILL.md が無い）を、読めなかったと数えない', async () => {
    // **正常な機械で「N 件読めませんでした」と出てはいけない**
    const fs = fakeFs(
      pluginTree(
        { '/cache/mcponly/1/.claude-plugin/plugin.json': JSON.stringify({ name: 'mcponly' }) },
        { 'mcponly@m': true },
        { 'mcponly@m': '/cache/mcponly/1' },
      ),
    )
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(fromDisk(candidates)).toEqual([])
    expect(unreadable).toBe(0)
  })

  it('ルート直下の SKILL.md だけは、フロントマターの name が正', async () => {
    // **唯一の例外**（設計§3）。フォルダ名が版になるため
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/single/0.9.9/.claude-plugin/plugin.json': JSON.stringify({ name: 'single' }),
          '/cache/single/0.9.9/SKILL.md': '---\nname: written-name\ndescription: 単一\n---\n',
        },
        { 'single@m': true },
        { 'single@m': '/cache/single/0.9.9' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['written-name'])
  })

  it('marketplaces を辿らない（.bak で二重に出ない）', async () => {
    // **取得元であって実体ではない**（設計§2-2）。索引から installPath を引くので、
    // そもそも歩く経路に入らない
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/p/1/.claude-plugin/plugin.json': JSON.stringify({ name: 'p' }),
          '/cache/p/1/skills': ['one/'],
          '/cache/p/1/skills/one/SKILL.md': '---\ndescription: 実体\n---\n',
          // 取得元の複製。**辿ると二重に出る**
          '/home/tester/.claude/plugins/marketplaces': ['m/', 'm.bak/'],
          '/home/tester/.claude/plugins/marketplaces/m': ['p/'],
          '/home/tester/.claude/plugins/marketplaces/m.bak': ['p/'],
        },
        { 'p@m': true },
        { 'p@m': '/cache/p/1' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['p:one'])
  })

  it('temp_git_* を辿らない（取得の残骸）', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/p/1/.claude-plugin/plugin.json': JSON.stringify({ name: 'p' }),
          '/cache/p/1/skills': ['one/'],
          '/cache/p/1/skills/one/SKILL.md': '---\ndescription: 実体\n---\n',
          '/home/tester/.claude/plugins/cache': ['temp_git_abc/', 'p/'],
          '/home/tester/.claude/plugins/cache/temp_git_abc': ['skills/'],
        },
        { 'p@m': true },
        { 'p@m': '/cache/p/1' },
      ),
    )
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['p:one'])
  })

  it('索引が読めないプラグインは、その1件だけ落として続ける', async () => {
    const fs = fakeFs(
      pluginTree(
        {
          '/cache/good/1/.claude-plugin/plugin.json': JSON.stringify({ name: 'good' }),
          '/cache/good/1/skills': ['ok/'],
          '/cache/good/1/skills/ok/SKILL.md': '---\ndescription: 読める\n---\n',
          // bad の plugin.json は置かない
        },
        { 'good@m': true, 'bad@m': true },
        { 'good@m': '/cache/good/1', 'bad@m': '/cache/bad/1' },
      ),
    )
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['good:ok'])
    expect(unreadable).toBe(1)
  })

  it('プラグインを1つも入れていなくても、異常にしない', async () => {
    const fs = fakeFs({ '/home/tester': [] })
    const { unreadable } = await harvestCandidates(fs)
    expect(unreadable).toBe(0)
  })
})

describe('組み込みの表', () => {
  it('表の中身が候補に混ざる', async () => {
    const fs = fakeFs({ '/home/tester': [] })
    const { candidates } = await harvestCandidates(fs)
    for (const builtin of BUILTIN_COMMANDS) {
      expect(names(candidates)).toContain(builtin.name)
    }
  })

  it('組み込みには読んだファイルが無い', async () => {
    const fs = fakeFs({ '/home/tester': [] })
    const { candidates } = await harvestCandidates(fs)
    const builtin = candidates.filter((c) => c.source === 'builtin')
    expect(builtin.length).toBe(BUILTIN_COMMANDS.length)
    expect(builtin.every((c) => c.path === undefined)).toBe(true)
  })

  it('全部に説明が付いている（名前だけでは選べない）', () => {
    expect(BUILTIN_COMMANDS.every((c) => c.description !== '')).toBe(true)
  })

  it('表の中で名前が重複していない', () => {
    const seen = new Set(BUILTIN_COMMANDS.map((c) => c.name))
    expect(seen.size).toBe(BUILTIN_COMMANDS.length)
  })

  it('ディスクに同じ名前があれば、ディスクのほうが残る', async () => {
    // **探索順で組み込みは最後**。利用者が同名を置いたらそちらが勝つ
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['model.md'],
      '/home/tester/.claude/commands/model.md': '---\ndescription: 自作\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    const model = candidates.filter((c) => c.name === 'model')
    expect(model).toHaveLength(1)
    expect(model[0]?.source).toBe('user-command')
  })

  it('ホームが引けなくても、組み込みだけは出す', async () => {
    // **全滅させるより、出せるものを出す**
    const fs = fakeFs({})
    const { candidates, unreadable } = await harvestCandidates(fs)
    expect(candidates.length).toBe(BUILTIN_COMMANDS.length)
    expect(unreadable).toBe(1)
  })

  it('表に載せた名前は、打てば必ず当たる', async () => {
    // **載っているのに出てこない、が今回の壊れ方だった**（`/login` を打っても
    // 候補が1件も出なかった）。絞り込みは名前の前方一致1行なので、**表に無い
    // 名前は当たりようがない**——逆に、載せたのに当たらなくなったら綴りが
    // ずれている。表を増やしたぶんだけ、この検査も自動で広がる。
    const fs = fakeFs({ '/home/tester': [] })
    const { candidates } = await harvestCandidates(fs)
    for (const builtin of BUILTIN_COMMANDS) {
      expect(names(filterCandidates(candidates, `/${builtin.name}`))).toContain(builtin.name)
    }
  })

  it('よく打つものが抜けていない', async () => {
    // **少なすぎることは、出ないことと同じ**。ここに挙げた名前は Claude Code
    // v2.1.358 の実物と公式のコマンド一覧の両方で実在を確かめてある。
    //
    // **この検査は「減らすな」ではなく「確かめてから減らせ」である。** CLI から
    // 消えたなら表からも落とすのが正しい（`/vim` や `/agents` はそうやって
    // 落とした）。落とすときは、ここも一緒に直すこと。
    const fs = fakeFs({ '/home/tester': [] })
    const { candidates } = await harvestCandidates(fs)
    for (const name of ['login', 'logout', 'config', 'mcp', 'doctor', 'hooks', 'plan', 'skills', 'tasks', 'btw', 'export', 'rename']) {
      expect(names(candidates)).toContain(name)
    }
  })
})

// ---------------------------------------------------------------------------
// テスト計画フェーズ4：絞る・落とす（設計§3・§4）
// ---------------------------------------------------------------------------

describe('打てない名前を候補に出さない', () => {
  it('ファイル名と name が違えば、ファイル名のほうが出る', async () => {
    // **コマンドファイルの `name` は読まれずに捨てられる**（設計§3）。
    // 拾うと「候補に出るのに送れない」になり、無いより悪い
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['real-name.md'],
      '/home/tester/.claude/commands/real-name.md':
        '---\nname: written-name\ndescription: 名前は無視される\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['real-name'])
    expect(names(fromDisk(candidates))).not.toContain('written-name')
  })

  it('スキルもフォルダ名が正で、name は拾わない', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/skills': ['folder-name/'],
      '/home/tester/.claude/skills/folder-name/SKILL.md':
        '---\nname: written-name\ndescription: 同じ理屈\n---\n',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['folder-name'])
  })

  it('user-invocable: false は出ない', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['shown.md', 'hidden.md'],
      '/home/tester/.claude/commands/shown.md': '---\ndescription: 出る\n---\n',
      '/home/tester/.claude/commands/hidden.md':
        '---\nuser-invocable: false\ndescription: 出ない\n---\n',
    })
    const { candidates, hidden } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['shown'])
    expect(hidden).toBe(1)
  })

  it('disable-model-invocation: true は出る（落としてはいけない側）', async () => {
    // **あれは Claude の自動呼び出しを止めるもので、人が `/` で打つのを妨げない**。
    // 落とす側に入れると、打てるものが黙って消える
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['manual.md'],
      '/home/tester/.claude/commands/manual.md':
        '---\ndisable-model-invocation: true\ndescription: 人が打つ\n---\n',
    })
    const { candidates, hidden } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['manual'])
    expect(hidden).toBe(0)
  })

  it('description が無くても出る（説明が無いだけで打てる）', async () => {
    const fs = fakeFs({
      '/home/tester': [],
      '/home/tester/.claude/commands': ['bare.md'],
      '/home/tester/.claude/commands/bare.md': '本文だけ。フロントマターが無い',
    })
    const { candidates } = await harvestCandidates(fs)
    expect(names(fromDisk(candidates))).toEqual(['bare'])
    expect(fromDisk(candidates)[0]?.description).toBe('')
  })
})

describe('打った文字で絞る', () => {
  const sample: SlashCandidate[] = [
    { name: 'pjt_read', description: '読む', source: 'user-command' },
    { name: 'pjt_write', description: '書く', source: 'user-command' },
    { name: 'clear', description: '消す', source: 'builtin' },
  ]

  it('/pj で pjt_ の2つが残る', () => {
    expect(names(filterCandidates(sample, '/pj'))).toEqual(['pjt_read', 'pjt_write'])
  })

  it('スラッシュだけなら全部出る', () => {
    expect(filterCandidates(sample, '/')).toHaveLength(3)
  })

  it('スラッシュで始まらなければ、1つも出さない', () => {
    // **普通の指示を打っている最中に一覧が出ると邪魔になる**
    expect(filterCandidates(sample, 'ただの指示')).toEqual([])
    expect(filterCandidates(sample, '')).toEqual([])
  })

  it('大文字小文字を区別しない', () => {
    expect(names(filterCandidates(sample, '/PJT'))).toEqual(['pjt_read', 'pjt_write'])
  })

  it('引数まで打っても、名前は確定したまま残る', () => {
    expect(names(filterCandidates(sample, '/clear いますぐ'))).toEqual(['clear'])
  })

  it('当たらなければ空になる', () => {
    expect(filterCandidates(sample, '/zzz')).toEqual([])
  })

  it('絞り込みで並びが入れ替わらない', () => {
    // **押そうとした的が逃げない**（設計§5）。1文字打つたびに順が変わってはいけない。
    //
    // **題材は「並べ替えたら順が変わる」ものでなければならない。** 長さの揃った
    // 名前で確かめると、当たり具合で並べ替える実装を入れても通ってしまい、
    // **何も見張っていないテストになる**（実際に壊し方を当てて素通りした）。
    // ここは**探索順で先に来るほうが長い**ようにしてある
    const jagged: SlashCandidate[] = [
      { name: 'pjt_read_long', description: '長い。探索順では先', source: 'project-command' },
      { name: 'pj', description: '短い。探索順では後', source: 'user-command' },
    ]
    expect(names(filterCandidates(jagged, '/p'))).toEqual(['pjt_read_long', 'pj'])
  })

  it('絞り込みは、渡された順をそのまま保つ', () => {
    // 上と同じ主張を、部分列であることで見る
    const before = names(filterCandidates(sample, '/'))
    const after = names(filterCandidates(sample, '/p'))
    expect(after).toEqual(before.filter((n) => n.startsWith('p')))
  })
})

describe('候補を出す `/` を、位置から見つける', () => {
  /** `|` を打った位置と読んで呼ぶ。テストの側で数を数えないため */
  const 見る = (印付き: string) => {
    const caret = 印付き.indexOf('|')
    expect(caret).toBeGreaterThanOrEqual(0)
    return slashQueryAt(印付き.replace('|', ''), caret)
  }

  describe('語の頭の `/` なら出す', () => {
    it('入力の先頭', () => {
      expect(見る('/re|')).toEqual({ start: 0, end: 3, token: '/re' })
    })

    it('空白のあと', () => {
      expect(見る('手順のあと /re|')).toEqual({
        start: 6,
        end: 9,
        token: '/re',
      })
    })

    it('改行のあと', () => {
      expect(見る('前の行\n/re|')).toEqual({ start: 4, end: 7, token: '/re' })
    })

    it('`/` だけでも出す（全部の候補を見るため）', () => {
      expect(見る('あとで /|')).toEqual({ start: 4, end: 5, token: '/' })
    })

    it('語の途中に居ても、語の終わりまでを取る', () => {
      // `/re|wind` で確定したときに `wind` が残ってはいけない
      expect(見る('/re|wind')).toEqual({ start: 0, end: 7, token: '/rewind' })
    })

    it('`/` の直後（打ち始めた瞬間）でも出す', () => {
      expect(見る('前 /|rewind')).toEqual({ start: 2, end: 9, token: '/rewind' })
    })
  })

  describe('語の途中の `/` では出さない', () => {
    it('URL', () => {
      expect(見る('https://example.com/r|')).toBeNull()
    })

    it('and/or のような区切り', () => {
      expect(見る('a/b|')).toBeNull()
    })

    it('括弧のすぐあと（空白でない直前は語の頭でない）', () => {
      expect(見る('(/re|')).toBeNull()
    })
  })

  describe('語の外なら出さない', () => {
    it('普通の指示', () => {
      expect(見る('ファイルを直して|')).toBeNull()
    })

    it('空っぽ', () => {
      expect(見る('|')).toBeNull()
    })

    it('引数を打っている間（名前はもう決まっている）', () => {
      expect(見る('/rewind いますぐ|')).toBeNull()
    })

    it('`/` の語より前に居るとき', () => {
      expect(見る('|前 /rewind')).toBeNull()
    })
  })

  it('位置が範囲の外でも落ちない', () => {
    expect(slashQueryAt('/re', 99)).toEqual({ start: 0, end: 3, token: '/re' })
    expect(slashQueryAt('/re', -5)).toEqual({ start: 0, end: 3, token: '/re' })
  })

  it('取れた語は、そのまま `filterCandidates` へ渡せる', () => {
    const 手持ち: SlashCandidate[] = [
      { name: 'rewind', description: '', source: 'builtin' },
      { name: 'clear', description: '', source: 'builtin' },
    ]
    const 場所 = 見る('手順のあと /re|')
    expect(場所).not.toBeNull()
    expect(
      filterCandidates(手持ち, 場所?.token ?? '').map((one) => one.name),
    ).toEqual(['rewind'])
  })
})

/* ──────────────────────────────────────────────────────────────────
 * 打ち間違いを許して当てる（設計§20・テスト計画フェーズ17）
 * ────────────────────────────────────────────────────────────────── */

/**
 * 層を見るための題材。**実データの形をなぞってある**——
 * 語順違い（`pjt_read`）・完全一致と前方一致の衝突（`issue_exe` と `issue_exe-phase`）・
 * 同じ頭を持つ紛らわしい相手（`context` / `config` / `codex`）が要る。
 *
 * **並びは探索順そのもの。** ここを並べ替えると、④の同点崩しが見えなくなる。
 */
const 題材: SlashCandidate[] = [
  { name: 'issue_exe-phase', description: '', source: 'user-command' },
  { name: 'issue_exe', description: '', source: 'user-command' },
  { name: 'pjt_read', description: '', source: 'user-command' },
  { name: 'rewind', description: '', source: 'builtin' },
  { name: 'model', description: '', source: 'builtin' },
  { name: 'clear', description: '', source: 'builtin' },
  { name: 'context', description: '', source: 'builtin' },
  { name: 'config', description: '', source: 'builtin' },
  { name: 'codex', description: '', source: 'user-command' },
]

/** 打った文字に対する候補の名前。 */
const 当てる = (text: string) =>
  matchCandidates(題材, text).candidates.map((one) => one.name)

/** 当たった層。 */
const 層 = (text: string) => matchCandidates(題材, text).tier

describe('層が組めている（設計§20-2）', () => {
  it('T0：完全一致がいちばん上に来る', () => {
    // **これは今日ある不具合を1つ直す**（§20-7）。`issue_exe` と完全に打っても、
    // 探索順では `issue_exe-phase` が先に来るので、**Enter を押すと違うコマンドが
    // 入る**。あいまい一致とは独立した壊れ方なので、**あいまいの層を後で外しても
    // この検査は残らなければならない**
    expect(当てる('/issue_exe')[0]).toBe('issue_exe')
    expect(層('/issue_exe')).toBe('exact')
  })

  it('T1：前方一致は今日の規則そのまま（大小無視・探索順）', () => {
    expect(当てる('/issue')).toEqual(['issue_exe-phase', 'issue_exe'])
    expect(当てる('/ISSUE')).toEqual(['issue_exe-phase', 'issue_exe'])
    expect(層('/issue')).toBe('prefix')
  })

  it('門：前方一致が1件でもあれば、あいまいの候補は1件も混ざらない', () => {
    // **これが背骨である**（§20-1）。門があるから、一覧は「並び替わる」のではなく
    // **0件から数件へ増える**だけになり、§14 の「押そうとした的が逃げる」を
    // 踏まずに済む
    expect(当てる('/con')).toEqual(['context', 'config'])
    expect(層('/con')).toBe('prefix')
    // `codex` は `coten` に近いが、**前方一致が在るので出てこない**
    expect(当てる('/con')).not.toContain('codex')
  })

  it('T2：語順が逆でも当たる', () => {
    expect(当てる('/read_pjt')).toEqual(['pjt_read'])
    expect(層('/read_pjt')).toBe('words')
  })

  it('T2：区切りが `-` と `_` で違っても当たる', () => {
    // 語順が逆 ＋ `l`↔`r` の取り違え ＋ 区切り違い、の3つが同時に起きている
    expect(当てる('/lead-pjt')).toEqual(['pjt_read'])
  })

  it('T3：語に割っても当たらないものを、字の並びで拾う', () => {
    // 区切りごと打ち損ねた形。**語に割ると `pjtread` は1語なので T2 では当たらない**
    expect(当てる('/pjtread')).toEqual(['pjt_read'])
    expect(層('/pjtread')).toBe('distance')
  })

  it('`matchCandidates` が当たった層を返す', () => {
    expect(層('/issue_exe')).toBe('exact')
    expect(層('/pjt')).toBe('prefix')
    expect(層('/read_pjt')).toBe('words')
    expect(層('/pjtread')).toBe('distance')
    expect(層('/zzzz')).toBe('none')
  })

  it('`/` で始まらなければ、層は `none` で候補も空', () => {
    expect(matchCandidates(題材, 'ただの指示')).toEqual({
      candidates: [],
      tier: 'none',
    })
  })

  it('`filterCandidates` は `matchCandidates` の候補と必ず一致する', () => {
    // **包みが別実装になっていないことを機械で見る**（設計§20-4）。
    // 片方だけ直して食い違うのは、このイシューが既に一度踏んだ形である
    for (const text of [
      '/',
      '/issue_exe',
      '/con',
      '/read_pjt',
      '/pjtread',
      '/zzzz',
      'ただの指示',
      '/clear いますぐ',
    ]) {
      expect(filterCandidates(題材, text), text).toEqual(
        matchCandidates(題材, text).candidates,
      )
    }
  })
})

describe('順位（出るだけでは足りない・設計§20-3）', () => {
  /** 期待するものが何番目に出たか（1始まり。出なければ 0）。 */
  const 順位 = (text: string, 期待: string) => 当てる(text).indexOf(期待) + 1

  it('利用者が挙げた3例が、どれも1位で出る', () => {
    expect(順位('/coten', 'context'), '/coten').toBe(1)
    expect(順位('/read_pjt', 'pjt_read'), '/read_pjt').toBe(1)
    expect(順位('/lead-pjt', 'pjt_read'), '/lead-pjt').toBe(1)
  })

  it('おまけの誤字6件も1位で出る', () => {
    expect(順位('/rewnd', 'rewind'), '/rewnd').toBe(1)
    expect(順位('/moddel', 'model'), '/moddel').toBe(1)
    expect(順位('/cler', 'clear'), '/cler').toBe(1)
    expect(順位('/contxt', 'context'), '/contxt').toBe(1)
    expect(順位('/pjtread', 'pjt_read'), '/pjtread').toBe(1)
    expect(順位('/reed_pjt', 'pjt_read'), '/reed_pjt').toBe(1)
  })

  it('`coten` で `codex` に負けない（重みと末尾無料が両方効いている）', () => {
    // **置換だけ 1.2 にしないと `codex` が `context` と同点になる**（§20-2）。
    // **末尾を無料にしないと `coten` が `context` 全体と比べられて遠くなる**。
    // 片方でも外すとここが落ちる。
    //
    // 負けないどころか**一覧にも出てこない**——同点なら「いちばん良かった組」に
    // 残るので、**消えていること自体が、ずれが厳密に大きいことの証拠**である
    const 並び = 当てる('/coten')
    expect(並び[0]).toBe('context')
    expect(並び, '同点なら残ってしまう').not.toContain('codex')
  })

  it('同点は、噛み合わなさ → 名前の短さ → 探索順 の順で壊す', () => {
    // **題材は「壊し方を変えたら順が変わる」ものでなければならない。** `context` と
    // `config` は `coten` に対して**ずれがどちらも同じ**で、しかも
    // **名前は `config` のほうが短い**。噛み合わなさを見ないと `config` が勝つ
    const 並び = 当てる('/coten')
    expect(並び).toContain('config')
    expect(並び.indexOf('context')).toBeLessThan(並び.indexOf('config'))
  })

  it('見当外れは並べない——いちばん良かった組だけを出す', () => {
    // `rewind`（ぴったり近い）が在るのに、`pjt_read` の `read` まで並べない。
    // **出るほうが出ないより悪い**ものを、門と同じ考えで層の中から落とす
    expect(当てる('/rewnd')).toEqual(['rewind'])
  })
})

describe('しきい値（設計§20-3）', () => {
  it('2文字以下では、あいまいが起動しない', () => {
    expect(当てる('/zz')).toEqual([])
    expect(層('/zz')).toBe('none')
    // 前方一致が在る2文字は、**今日どおり厳密のまま**
    expect(層('/co')).toBe('prefix')
  })

  it('遠すぎるものは0件のまま', () => {
    // **見当外れを出すくらいなら0件のほうがマシ。** 緩めて当てにいかない
    expect(当てる('/zzzz')).toEqual([])
    expect(当てる('/読み合わせ')).toEqual([])
  })

  it('複合語の短い語は、短いなりに厳しいまま', () => {
    // `pjt` は3文字なのでしきい値 1.2。**`xyz` は3文字とも違うので当たらない**——
    // 入力全体の長さ（8文字ぶん）で緩めていたら、ここが当たってしまう
    expect(当てる('/read_xyz')).toEqual([])
    // 語ごとに見ているので、**片方が合っていても、もう片方が遠ければ落ちる**
    expect(当てる('/read_pjt')).toEqual(['pjt_read'])
  })
})

describe('増やしていない（設計§20-2・§20-9）', () => {
  const ここ = dirname(fileURLToPath(import.meta.url))

  it('あいまい一致のために、新しい依存を1つも入れていない', () => {
    // **唯一の対抗馬でも「どこで切るか・いつ何も出さないか」は決めてくれない**ので、
    // 残る仕事がほとんど減らない。入れないと決めた（§20-2）
    const pkg = JSON.parse(
      readFileSync(resolve(ここ, '../../package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> }
    const 名前 = Object.keys(pkg.dependencies ?? {}).join(' ')
    expect(名前).not.toMatch(/fuse|fuzzysort|ufuzzy|match-sorter|leven|jaro|fuzzball/i)
  })

  it('`window` も `document` も読まない（このファイルの作法）', () => {
    // **測る側と混ざると、jsdom が矩形を固定で返すせいで何も確かめないまま緑になる。**
    // あいまい一致は文字列だけを見る計算なので、この作法と何も衝突しない
    const src = readFileSync(resolve(ここ, 'slashCandidates.ts'), 'utf8')
    const コード = src
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join('\n')
    expect(コード).not.toMatch(/\bwindow\b/)
    expect(コード).not.toMatch(/\bdocument\b/)
  })
})

describe('遅い回線でも待たせない', () => {
  const tree = {
    '/home/tester': [],
    '/home/tester/.claude/skills': Array.from({ length: 40 }, (_, at) => `s${String(at).padStart(2, '0')}/`),
    ...Object.fromEntries(
      Array.from({ length: 40 }, (_, at) => [
        `/home/tester/.claude/skills/s${String(at).padStart(2, '0')}/SKILL.md`,
        `説明${at}`,
      ]),
    ),
  }

  it('形の崩れた返事が届いても、投げずに組み込みの命令だけを出す', async () => {
    const broken = {
      listDir: async () => [] as unknown as Awaited<ReturnType<FsPort['listDir']>>,
      readFile: async () => Promise.reject(new Error('無い')),
    }
    const got = await harvestCandidates(broken, '/work/proj')
    expect(fromDisk(got.candidates)).toEqual([])
    expect(names(got.candidates)).toContain('rewind')
    expect(got.unreadable).toBe(1)

    const halfBroken = { ...broken, listDir: async (path?: string) => ({ path: path ?? '/home/tester' }) as never }
    expect(fromDisk((await harvestCandidates(halfBroken, '/work/proj')).candidates)).toEqual([])
  })

  it('同時に4本まで読み、返る順がばらばらでも並びは変わらない', async () => {
    const base = fakeFs(tree)
    let now = 0
    let most = 0
    let turn = 0
    const slow = async <T,>(work: () => Promise<T>) => {
      now += 1
      most = Math.max(most, now)
      await new Promise((go) => setTimeout(go, (turn = (turn + 7) % 11)))
      now -= 1
      return work()
    }
    const { candidates } = await harvestCandidates({
      listDir: (path) => slow(() => base.listDir(path)),
      readFile: (path) => slow(() => base.readFile(path)),
    })
    expect(most).toBe(4)
    expect(names(fromDisk(candidates))).toEqual(
      Array.from({ length: 40 }, (_, at) => `s${String(at).padStart(2, '0')}`),
    )
  })
})
