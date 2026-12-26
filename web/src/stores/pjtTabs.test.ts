import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { markComposerBusy } from '@/lib/composerBusy'
import { useAuthStore, type AuthView } from '@/stores/auth'

import {
  keyOf,
  openPjtPage,
  PJT_TABS_KEY,
  readPjtTabs,
  registerPjtNavigator,
  seenPaths,
  setShownPjtTab,
  usePjtTabs,
  type PjtTab,
} from './pjtTabs'

const tab = (name: string, path = `/p/local/${name}`): PjtTab => ({
  host: 'local',
  project: name,
  path,
})
const names = () => usePjtTabs.getState().tabs.map((one) => one.project)
const stored = () => JSON.parse(localStorage.getItem(PJT_TABS_KEY) ?? 'null')
const otherWindow = (value: object) => {
  localStorage.setItem(PJT_TABS_KEY, JSON.stringify(value))
  globalThis.dispatchEvent(new StorageEvent('storage', { key: PJT_TABS_KEY }))
}

beforeEach(() => {
  localStorage.clear()
  seenPaths.clear()
  usePjtTabs.setState({ ...readPjtTabs(), drawer: false })
})

afterEach(() => vi.unstubAllGlobals())

describe('PJT タブの覚え', () => {
  it('何も無ければ、幅 200・出している・並びは未作成', () => {
    expect(readPjtTabs()).toEqual({ tabs: [], width: 200, hidden: false, seeded: false })
  })

  it('壊れた覚えは捨て、幅は範囲へ寄せる', () => {
    localStorage.setItem(PJT_TABS_KEY, '{')
    expect(readPjtTabs().tabs).toEqual([])
    localStorage.setItem(
      PJT_TABS_KEY,
      JSON.stringify({ width: 999, tabs: [null, tab('a', 'https://x'), tab('b'), tab('b')] }),
    )
    expect(readPjtTabs()).toMatchObject({ width: 320, tabs: [tab('b')] })
  })

  it('隠したことは覚え、被せて出していることは覚えない', () => {
    usePjtTabs.getState().setHidden(true)
    usePjtTabs.getState().setDrawer(true)
    expect(stored()).toMatchObject({ hidden: true })
    expect(stored()).not.toHaveProperty('drawer')
    expect(readPjtTabs().hidden).toBe(true)
  })

  it('最初の並びは1回だけ作り、先に開いた PJT も残す', () => {
    usePjtTabs.getState().visit(tab('direct', '/s/card'))
    usePjtTabs.getState().visit(tab('b', '/s/b'))
    usePjtTabs.getState().seed([tab('a'), tab('b')])
    expect(names()).toEqual(['a', 'b', 'direct'])
    expect(usePjtTabs.getState().tabs[1].path).toBe('/s/b')

    usePjtTabs.getState().close(keyOf(tab('a')))
    usePjtTabs.getState().seed([tab('a'), tab('c')])
    expect(names()).toEqual(['b', 'direct'])
  })

  it('ほかの画面の並び・幅・隠したかを取り込む。引いている途中の幅は守る', () => {
    otherWindow({ tabs: [tab('x')], width: 260, hidden: true, seeded: true })
    expect(usePjtTabs.getState()).toMatchObject({ tabs: [tab('x')], width: 260, hidden: true })

    usePjtTabs.getState().previewWidth(150)
    otherWindow({ tabs: [tab('y')], width: 300, hidden: false, seeded: true })
    expect(usePjtTabs.getState()).toMatchObject({ tabs: [tab('y')], width: 150, hidden: false })
    usePjtTabs.getState().visit(tab('z'))
    expect(usePjtTabs.getState().width).toBe(150)

    usePjtTabs.getState().setWidth(usePjtTabs.getState().width)
    expect(stored().width).toBe(150)
    otherWindow({ tabs: [], width: 320, hidden: false, seeded: true })
    expect(usePjtTabs.getState().width).toBe(320)
  })
})

describe('この窓のタブを、よその都合で失わない', () => {
  const { visit, close, reorder } = usePjtTabs.getState()

  it('ほかの画面が閉じても、見ている物と添付を抱えた物は元の場所に残る。ここで閉じれば消える', () => {
    for (const name of ['a', 'b', 'c', 'd']) visit(tab(name))
    setShownPjtTab(keyOf(tab('d')))
    const done = markComposerBusy(`${keyOf(tab('b'))}\n/p/local/b`)
    otherWindow({ seeded: true, tabs: [tab('a')] })
    expect(names()).toEqual(['a', 'b', 'd'])
    // 次に書くときも、覚えのほうで上書きしない
    visit(tab('e'))
    expect(names()).toEqual(['a', 'b', 'd', 'e'])
    close(keyOf(tab('b')))
    close(keyOf(tab('d')))
    expect(names()).toEqual(['a', 'e'])
    done()
    setShownPjtTab(null)
  })

  it('保存できなくても、次の操作でタブが消えない。保存できるようになったら書き切る', () => {
    visit(tab('a'))
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    visit(tab('b'))
    visit(tab('c'))
    reorder(['c', 'b', 'a'].map((name) => keyOf(tab(name))))
    expect(names()).toEqual(['c', 'b', 'a'])
    full.mockRestore()
    visit(tab('d'))
    expect(names()).toEqual(['c', 'b', 'a', 'd'])
    expect(stored().tabs.map((one: PjtTab) => one.project)).toEqual(names())
  })
})

describe('開く', () => {
  it('ルーターがあればアプリの中で移り、無ければ location を移す', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    const go = vi.fn()
    const leave = registerPjtNavigator(go)
    openPjtPage('/p/local/a')
    expect(go).toHaveBeenCalledWith('/p/local/a')
    expect(assign).not.toHaveBeenCalled()

    leave()
    openPjtPage('/p/local/b')
    expect(assign).toHaveBeenCalledWith('/p/local/b')
    expect(go).toHaveBeenCalledTimes(1)
  })
})

describe('アカウントごとの並び', () => {
  const 入る = (account: string | null, mode: AuthView['mode'] = 'account') =>
    useAuthStore.setState({ auth: { ...useAuthStore.getState().auth, mode, account } })
  const 覚え = (account: string) =>
    (JSON.parse(localStorage.getItem(`${PJT_TABS_KEY}.${account}`) ?? 'null') as {
      tabs: PjtTab[]
    } | null)?.tabs.map((one) => one.project)

  beforeEach(() => vi.stubGlobal('location', { ...window.location, reload: vi.fn() }))
  afterEach(() => 入る(null, 'open'))

  it('前の人の並びは出ず、別の人が並びを作っても前の人の覚えは残る', () => {
    入る('x')
    usePjtTabs.getState().visit(tab('x-only'))
    入る('y')
    expect(names()).toEqual([])
    usePjtTabs.getState().visit(tab('y-only'))
    expect([覚え('x'), 覚え('y')]).toEqual([['x-only'], ['y-only']])
    expect(seenPaths.has(keyOf(tab('x-only')))).toBe(false)
  })
})
