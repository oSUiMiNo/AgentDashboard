import { describe, expect, it } from 'vitest'
import { applyAtPick, atQueryAt, resolveHostDir, splitAtQuery } from './atMention'

describe('atQueryAt（語の切り出し）', () => {
  it('先頭の @ に続く語を拾う', () => {
    expect(atQueryAt('@src', 4)).toEqual({ start: 0, end: 4, query: 'src', quoted: false })
  })

  it('@ だけでも拾う（空の問い）', () => {
    expect(atQueryAt('@', 1)).toEqual({ start: 0, end: 1, query: '', quoted: false })
  })

  it('文の途中でも、直前が空白なら拾う', () => {
    expect(atQueryAt('これを見て @web/s', 14)?.query).toBe('web/s')
  })

  it('改行の直後でも拾う', () => {
    expect(atQueryAt('一行目\n@lib', 8)?.start).toBe(4)
  })

  it('日本語の直後の @ は、空白が無ければ拾わない', () => {
    expect(atQueryAt('これを@src', 7)).toBeNull()
  })

  it('メールアドレスや語の途中の @ は拾わない', () => {
    expect(atQueryAt('foo@bar.com', 11)).toBeNull()
    expect(atQueryAt('a@b', 3)).toBeNull()
  })

  it('キャレットが @ の左にあるときは拾わない', () => {
    expect(atQueryAt('@src', 0)).toBeNull()
  })

  it('問いはキャレットまで。置き換えは語の終わりまで', () => {
    expect(atQueryAt('@src/lib あと', 4)).toEqual({
      start: 0,
      end: 8,
      query: 'src',
      quoted: false,
    })
  })

  it('空白の後ろに出たら、もう語の外', () => {
    expect(atQueryAt('@src ', 5)).toBeNull()
  })

  it('@" で始まる語は、空白を含んでも続けて拾う', () => {
    expect(atQueryAt('@"my dir/fi', 11)).toEqual({
      start: 0,
      end: 11,
      query: 'my dir/fi',
      quoted: true,
    })
  })

  it('閉じた引用符があれば、そこまでを置き換える', () => {
    expect(atQueryAt('@"my dir/fi" 続き', 8)).toMatchObject({ end: 12, query: 'my dir' })
  })

  it('引用符を閉じたあとのキャレットは語の外', () => {
    expect(atQueryAt('@"my dir/a.ts" ', 15)).toBeNull()
  })

  it('範囲外のキャレットは端へ丸める', () => {
    expect(atQueryAt('@a', 99)?.query).toBe('a')
  })
})

describe('splitAtQuery', () => {
  it('区切りが無ければ名前だけ', () => {
    expect(splitAtQuery('src')).toEqual({ dirPart: '', namePart: 'src' })
  })

  it('最後の / で割る', () => {
    expect(splitAtQuery('web/src/li')).toEqual({ dirPart: 'web/src/', namePart: 'li' })
  })

  it('末尾が / なら、名前は空（フォルダの中身を出す）', () => {
    expect(splitAtQuery('web/')).toEqual({ dirPart: 'web/', namePart: '' })
  })

  it('先頭の ./ は落とす', () => {
    expect(splitAtQuery('./web/a')).toEqual({ dirPart: 'web/', namePart: 'a' })
  })
})

describe('applyAtPick（差し替え）', () => {
  it('ファイルは @パス と空白を入れ、キャレットを空白の後ろへ', () => {
    const query = atQueryAt('見て @re', 6)!
    expect(applyAtPick('見て @re', query, { path: 'README.md', isDir: false })).toEqual({
      text: '見て @README.md ',
      caret: 14,
    })
  })

  it('フォルダは末尾 / で止める（空白を足さない）', () => {
    const query = atQueryAt('@we', 3)!
    expect(applyAtPick('@we', query, { path: 'web/', isDir: true })).toEqual({
      text: '@web/',
      caret: 5,
    })
  })

  it('後ろの文は残る。語の右側も置き換える', () => {
    const text = '@we 続きの文'
    const query = atQueryAt(text, 3)!
    expect(applyAtPick(text, query, { path: 'web/', isDir: true }).text).toBe('@web/ 続きの文')
  })

  it('すぐ後ろに空白があるファイルでは、空白を二重にしない', () => {
    const text = '@re 続き'
    const query = atQueryAt(text, 3)!
    expect(applyAtPick(text, query, { path: 'README.md', isDir: false }).text).toBe('@README.md 続き')
  })

  it('空白を含むパスは引用符で囲む', () => {
    const query = atQueryAt('@my', 3)!
    expect(applyAtPick('@my', query, { path: 'my docs/a b.md', isDir: false }).text).toBe(
      '@"my docs/a b.md" ',
    )
  })

  it('空白を含むフォルダは、閉じる引用符も入れ、キャレットをその直前に置く', () => {
    const query = atQueryAt('@my', 3)!
    const applied = applyAtPick('@my', query, { path: 'my docs/', isDir: true })
    expect(applied.text).toBe('@"my docs/"')
    expect(applied.caret).toBe(10)
    expect(atQueryAt(applied.text, applied.caret)?.query).toBe('my docs/')
  })

  it('空白入りフォルダを選んだあとのファイル選択は、引用符の対だけを置き換え、後ろの文の引用符を巻き込まない', () => {
    const before = '見て @myd この後の注意："消さない" を守る'
    const dirQuery = atQueryAt(before, 7)!
    const dir = applyAtPick(before, dirQuery, { path: 'my docs/', isDir: true })
    expect(dir.text).toBe('見て @"my docs/" この後の注意："消さない" を守る')
    const typed = `${dir.text.slice(0, dir.caret)}myf${dir.text.slice(dir.caret)}`
    const caret = dir.caret + 3
    const fileQuery = atQueryAt(typed, caret)!
    expect(fileQuery.query).toBe('my docs/myf')
    const file = applyAtPick(typed, fileQuery, { path: 'my docs/myfind.ts', isDir: false })
    expect(file.text).toBe('見て @"my docs/myfind.ts" この後の注意："消さない" を守る')
  })
})

describe('resolveHostDir', () => {
  it('作業フォルダに相対パスを足す', () => {
    expect(resolveHostDir('/home/a/proj', 'web/src/')).toBe('/home/a/proj/web/src')
  })

  it('空の相対は作業フォルダそのもの', () => {
    expect(resolveHostDir('/home/a/proj', '')).toBe('/home/a/proj')
  })

  it('.. は1つ上へ。根より上へは出ない', () => {
    expect(resolveHostDir('/home/a/proj', '../')).toBe('/home/a')
    expect(resolveHostDir('/a', '../../')).toBe('/')
  })

  it('/ で始まれば絶対パス', () => {
    expect(resolveHostDir('/home/a/proj', '/etc/')).toBe('/etc')
  })

  it('~ は画面が知らないので null', () => {
    expect(resolveHostDir('/home/a/proj', '~/x/')).toBeNull()
  })

  it('Windows の PC は区切りを揃える', () => {
    expect(resolveHostDir('C:\\work\\proj', 'src/lib/')).toBe('C:\\work\\proj\\src\\lib')
    expect(resolveHostDir('C:\\work\\proj', '../')).toBe('C:\\work')
  })
})
