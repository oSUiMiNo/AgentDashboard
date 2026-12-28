import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupView } from '@/components/GroupView/GroupView'
import { MAX_BUILT } from '@/lib/nearPanes'
import type { SessionMeta } from '@/lib/protocol'
import { applySessionSnapshot, clearSessions } from '@/stores/sessions'
import { clearProjects } from '@/stores/projects'
import { useSettingsStore } from '@/stores/settings'
import { settingsFixture } from '@/test/fixtures'

/**
 * 見えている区画だけ中身を作る（`DESIGN.md` §63）。**時間ではなく、作った区画の数で守る。**
 *
 * jsdom には寸法が無いので、レール（幅1400px）と区画（幅672px・間隔16px）の位置を偽で与える。
 */

const PROJECT = '/home/example/dev/app'
const NOW = 1_700_000_000_000
const PANES = 40
const STEP = 688

function meta(position: number): SessionMeta {
  return {
    card_id: `00000000-0000-0000-0000-${String(position).padStart(12, '0')}`,
    project: PROJECT,
    claude_session_id: null,
    resumed_from: null,
    permission_mode: 'default',
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'working' },
    subagent_active: 0,
    last_activity_at: NOW,
    last_assistant_message: null,
    created_at: NOW + position,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
  }
}

let scrolled = 0
let railWidth = 1400
/** 大きさの変化を知らせる手。見ている要素ごと */
const resized = new Map<Element, Set<() => void>>()

class Resizes {
  private readonly callback: ResizeObserverCallback
  private readonly mine: Array<[Element, () => void]> = []
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
  }
  observe(target: Element) {
    const fire = () =>
      this.callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this)
    this.mine.push([target, fire])
    resized.set(target, (resized.get(target) ?? new Set()).add(fire))
    fire()
  }
  unobserve() {}
  disconnect() {
    for (const [target, fire] of this.mine) resized.get(target)?.delete(fire)
  }
}
const original = HTMLElement.prototype.getBoundingClientRect

function box(left: number, width: number): DOMRect {
  return { left, right: left + width, width, top: 0, bottom: 600, height: 600, x: left, y: 0 } as DOMRect
}

const sections = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-view"]')]
/** 中身を作った区画の番号 */
const built = () =>
  sections().flatMap((section, at) => (section.querySelector('[data-testid="session-stub"]') ? [] : [at]))

function scrollTo(pane: number) {
  scrolled = pane * STEP
  act(() => {
    fireEvent.scroll(screen.getByTestId('group-rail'))
  })
}

async function show() {
  const view = render(
    <MemoryRouter>
      <GroupView host="local" project={PROJECT} />
    </MemoryRouter>,
  )
  // 隣の2つは、手が空いてから作る
  // 40区画の DOM は大きいので、書き換えのたびに調べる `waitFor` は使わない
  await vi.waitFor(() => expect(built()).toEqual([0, 1, 2, 3, 4]), { timeout: 10_000 })
  return view
}

beforeEach(() => {
  scrolled = 0
  railWidth = 1400
  resized.clear()
  vi.stubGlobal('ResizeObserver', Resizes)
  clearSessions()
  clearProjects()
  globalThis.localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ path: PROJECT, entries: [], truncated: false }))),
  )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'group-rail') return box(0, railWidth)
    if (this.dataset.testid === 'session-view') {
      const at = [...this.parentElement!.children].filter((one) => (one as HTMLElement).dataset.testid === 'session-view').indexOf(this)
      return box(at * STEP - scrolled, 672)
    }
    return original.call(this)
  })
  useSettingsStore.setState({ settings: settingsFixture(), loading: false, lastError: null })
  applySessionSnapshot(Array.from({ length: PANES }, (_, at) => meta(at)))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearSessions()
})

describe('見えている区画だけ中身を作る', { timeout: 60_000 }, () => {
  it('40本並べても、中身を作るのは見えている区画と隣だけ', async () => {
    await show()
    expect(sections()).toHaveLength(PANES)
    expect(screen.getAllByTestId('composer-input')).toHaveLength(5)
    expect(screen.getAllByTestId('transcript-tree')).toHaveLength(5)
  })

  it('レールの幅が 0 の間は作らず、幅が出たら見えている分だけ作る', async () => {
    railWidth = 0
    render(
      <MemoryRouter>
        <GroupView host="local" project={PROJECT} />
      </MemoryRouter>,
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    expect(sections()).toHaveLength(PANES)
    expect(built()).toEqual([])

    railWidth = 1400
    await act(async () => {
      for (const fire of resized.get(screen.getByTestId('group-rail')) ?? []) fire()
    })
    await vi.waitFor(() => expect(built()).toEqual([0, 1, 2, 3, 4]), { timeout: 10_000 })
  })

  it('送って見えた区画はすぐ作り、長く見ていない区画から軽い形へ戻す', async () => {
    await show()
    for (const at of [10, 20, 30]) {
      scrollTo(at)
      // 待たずに、送ったその場で作られている
      expect(built()).toEqual(expect.arrayContaining([at, at + 1, at + 2]))
      expect(built().length).toBeLessThanOrEqual(MAX_BUILT)
    }
    expect(built()).not.toContain(0)
  })

  it('利用者が触った区画と、添付を抱えた区画は、戻さない', async () => {
    await show()
    fireEvent.pointerDown(sections()[0].querySelector('[data-testid="session-ops"]')!)
    fireEvent.input(sections()[1].querySelector('[data-testid="composer-input"]')!, {
      target: { value: '書きかけ' },
    })
    const 添付 = document.createElement('div')
    添付.dataset.testid = 'composer-attachment'
    sections()[2].append(添付)
    for (const at of [10, 20, 30]) scrollTo(at)
    expect(built()).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(built()).not.toContain(3)
    expect(sections()[1].querySelector('[data-testid="composer-input"]')).toHaveValue('書きかけ')
  })

  it('上限まで埋まったら、隣どうしを入れ替え続けない', async () => {
    await show()
    act(() => sections()[0].querySelector<HTMLElement>('[data-testid="composer-input"]')!.focus())
    // 見えている3つと焦点の1つと隣5つで、上限の8つを超える位置
    scrollTo(20)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
    })
    const 落ち着いた = built()
    expect(落ち着いた.length).toBeLessThanOrEqual(MAX_BUILT)
    let 作り直し = 0
    const 見張り = new MutationObserver(() => (作り直し += 1))
    for (const section of sections()) 見張り.observe(section, { childList: true })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
    })
    見張り.disconnect()
    expect(作り直し).toBe(0)
    expect(built()).toEqual(落ち着いた)
  })

  it('後から作る区画は、焦点を奪わない', async () => {
    await show()
    const 欄 = sections()[0].querySelector<HTMLElement>('[data-testid="composer-input"]')!
    act(() => 欄.focus())
    for (const at of [10, 20]) scrollTo(at)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    // DOM どうしを比べると、落ちた時の差分の組み立てが終わらない
    expect(document.activeElement === 欄).toBe(true)
  })
})
