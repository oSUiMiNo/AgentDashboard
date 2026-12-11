/**
 * 「フォルダを探す」の当て方（要望71）。
 *
 * ここが当てそこなうと、シートの検索が**何も見つけない**か、**見当外れを上に出す**。
 * どちらも利用者には「検索が壊れている」と同じに見える。
 */

import { describe, expect, it } from 'vitest'
import {
  ancestorsOf,
  baseName,
  fuzzyScore,
  looksLikePath,
  parentOf,
  searchFolders,
  stripPathQuotes,
  type FolderCandidate,
} from '@/lib/folderSearch'

describe('baseName / parentOf / ancestorsOf', () => {
  it('末尾のフォルダ名を取る（末尾の区切りは落とす）', () => {
    expect(baseName('/home/me/dev/app/')).toBe('app')
    expect(baseName('/home/me/dev')).toBe('dev')
    expect(baseName('/')).toBe('/')
  })

  it('親を取る（ドライブの根も扱う）', () => {
    expect(parentOf('/a/b')).toBe('/a')
    expect(parentOf('/a')).toBe('/')
    expect(parentOf('C:\\a')).toBe('C:\\')
    expect(parentOf('C:\\a\\b')).toBe('C:\\a')
    expect(parentOf('a')).toBe('')
  })

  it('親をたどる（根は含めない）', () => {
    expect(ancestorsOf('/home/me/dev/app')).toEqual([
      '/home/me/dev',
      '/home/me',
      '/home',
    ])
  })
})

describe('fuzzyScore', () => {
  it('順番どおりに含めば当たる（続きを優先して拾う）', () => {
    // `tts` は Test_TTS-STT の `tts` の所で当たる。先頭の t から跨ぐより高い点
    expect(fuzzyScore('tts', 'Test_TTS-STT')).not.toBeNull()
  })

  it('大文字小文字を区別しない', () => {
    expect(fuzzyScore('TTS', 'test_tts-stt')).toBe(fuzzyScore('tts', 'test_tts-stt'))
  })

  it('順番どおりでなければ当たらない', () => {
    expect(fuzzyScore('ttz', 'Test_TTS-STT')).toBeNull()
  })

  it('空の問いは 0 点', () => {
    expect(fuzzyScore('', 'anything')).toBe(0)
  })

  it('語の頭で当たる方を高くする', () => {
    expect(fuzzyScore('work', 'Dev/Work')!).toBeGreaterThan(
      fuzzyScore('work', 'Dev/network')!,
    )
  })
})

describe('searchFolders', () => {
  const candidates: FolderCandidate[] = [
    { path: '/home/me/dev/Work/Mitanikogyo/sales-support-chatbot', added: false },
    { path: '/home/me/dev/Work/Mitanikogyo/route-optimization', added: false },
    { path: '/home/me/dev/Test_TTS-STT', added: true },
    { path: '/home/me/dev/Work', added: false },
  ]

  it('名前の一部で探せる（曖昧でも当たる）', () => {
    const found = searchFolders('tts', candidates)
    expect(found[0].path).toBe('/home/me/dev/Test_TTS-STT')
    expect(found[0].added).toBe(true)
  })

  it('途中の階層の名前でも当たり、名前で当たる方を上に置く', () => {
    const found = searchFolders('work', candidates)
    // 名前が Work そのものの道が先。深い道も、途中の Work で当たって出る
    expect(found[0].path).toBe('/home/me/dev/Work')
    expect(found.map((match) => match.path)).toContain(
      '/home/me/dev/Work/Mitanikogyo/route-optimization',
    )
  })

  it('道の区切りをまたぐ問いでも当たる', () => {
    const found = searchFolders('dev/route', candidates)
    expect(found[0].path).toBe('/home/me/dev/Work/Mitanikogyo/route-optimization')
  })

  it('当たらなければ空', () => {
    expect(searchFolders('zzz', candidates)).toEqual([])
  })

  it('件数を絞り、同じ道は1度だけ', () => {
    const found = searchFolders(
      'dev',
      [...candidates, { path: '/home/me/dev/Test_TTS-STT', added: false }],
      2,
    )
    expect(found).toHaveLength(2)
    expect(new Set(found.map((match) => match.path)).size).toBe(2)
  })
})

describe('looksLikePath', () => {
  it('場所を指す形だけを場所として扱う', () => {
    expect(looksLikePath('/home/me')).toBe(true)
    expect(looksLikePath('~/dev')).toBe(true)
    expect(looksLikePath('C:\\dev')).toBe(true)
    expect(looksLikePath('C:')).toBe(true)
    expect(looksLikePath('\\\\wsl.localhost\\home')).toBe(true)
    expect(looksLikePath('./dev')).toBe(true)
    // PC 側が前から受け付けていた形（レビューで指摘）
    expect(looksLikePath('\\home\\me\\work')).toBe(true)
    expect(looksLikePath('"C:\\Demo Folder"')).toBe(true)
    // 名前だけの問いは探す対象
    expect(looksLikePath('tts')).toBe(false)
    expect(looksLikePath('Dev/Work')).toBe(false)
  })

  it('引用符は外して、場所として開く', () => {
    expect(stripPathQuotes('"C:\\Demo Folder"')).toBe('C:\\Demo Folder')
    expect(stripPathQuotes("'/home/me'")).toBe('/home/me')
    // 片側だけの引用符は外さない
    expect(stripPathQuotes('"C:\\Demo')).toBe('"C:\\Demo')
  })
})
