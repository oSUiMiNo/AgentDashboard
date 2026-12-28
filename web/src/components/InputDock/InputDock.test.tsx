import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { InputDock } from './InputDock'
import type { PendingPrompt, ScreenRelay, SessionMeta, SessionStatus } from '@/lib/protocol'
import { REWIND_BLOCK_REASON } from '@/lib/rewind'
import { applySessionSnapshot, clearSessions, getCardNotices } from '@/stores/sessions'
import {
  hasWatcher,
  HIDE_SETTLE_MS,
  registerKeyboard,
  setSelecting,
} from '@/lib/terminalBridge'
import { useWsStore } from '@/stores/ws'

/**
 * 十字ボタンと入力欄の出し入れ（テスト計画フェーズ4「結線」）。
 *
 * # ここが「印とテキストを合わせる」唯一の場所
 *
 * 権限確認はアプリ自身が申告している（`status.kind`）ので、テキストで当てにいかない。
 * 橋が運ぶのは**画面テキストから導いた結論だけ**で、2つはここで初めて合流する。
 * だから「印だけで出る」と「テキストだけで出る」の**両方**を見る必要がある。
 *
 * # `matches` は getter にする
 *
 * プロパティで持たせると `matchMedia()` を呼んだ瞬間の値で固まり、あとから切り替えても
 * 反映されない（調査レポート §11-5）。**この形は `lib/pointer.test.ts` から写した**
 * ——削らずそのまま写している（元が変わったときに気づけるように）。
 */

const COARSE = '(pointer: coarse) and (hover: none)'
const LANDSCAPE = '(orientation: landscape)'
const CARD = '11111111-2222-3333-4444-555555555555'

function stubMedia(initial: Record<string, boolean>) {
  const state: Record<string, boolean> = { ...initial }
  const listeners = new Map<string, Set<() => void>>()

  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return state[query] ?? false
    },
    media: query,
    addEventListener: (_type: string, handler: () => void) => {
      const set = listeners.get(query) ?? new Set()
      set.add(handler)
      listeners.set(query, set)
    },
    removeEventListener: (_type: string, handler: () => void) => {
      listeners.get(query)?.delete(handler)
    },
  }))

  return {
    set(query: string, value: boolean) {
      state[query] = value
      act(() => {
        for (const handler of listeners.get(query) ?? []) {
          handler()
        }
      })
    },
  }
}

type SendInput = (cardId: string, text: string) => boolean

/** 送れたことにする。**送れたかどうかで書きかけを消すかが変わる**ので、既定は成功 */
let sent: Mock<SendInput>

function dock(
  status: SessionStatus = { kind: 'waiting_input' },
  compact = false,
  terminalShown = true,
) {
  return render(
    <InputDock
      cardId={CARD}
      host="local"
      status={status}
      compact={compact}
      terminalShown={terminalShown}
    />,
  )
}

const dpad = () => screen.queryByTestId('dpad')
const composer = () => screen.getByTestId('composer-input')

beforeEach(() => {
  localStorage.clear()
  sent = vi.fn<SendInput>(() => true)
  useWsStore.setState({ sendInput: sent })
  stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
})

afterEach(() => {
  // **消すのは待つ**作りなので、片付けでは時計を進めて確実に落とす
  // （残したまま次のテストへ渡すと、前の値を見て通ってしまう）
  vi.useFakeTimers()
  setSelecting(CARD, false)
  vi.advanceTimersByTime(HIDE_SETTLE_MS)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('十字ボタンを出す条件', () => {
  it('粗いポインタで、選択待ちのときだけ出る', () => {
    dock()
    expect(dpad()).not.toBeInTheDocument()

    act(() => setSelecting(CARD, true))

    expect(dpad()).toBeInTheDocument()
  })

  it('PC では一度も出ない', () => {
    stubMedia({ [COARSE]: false, [LANDSCAPE]: false })
    dock()

    act(() => setSelecting(CARD, true))

    expect(dpad()).not.toBeInTheDocument()
  })

  /*
    **これが「PC の負荷はゼロ」の唯一の証拠になる。** 端末はフレームごとに
    `hasWatcher` を見てから画面を組み立てるので、見ている人が0なら解析も走らない。
  */
  it('PC では端末が画面を組み立てない', () => {
    stubMedia({ [COARSE]: false, [LANDSCAPE]: false })
    dock()

    expect(hasWatcher(CARD)).toBe(false)
  })

  it('粗いポインタのときだけ、端末に見張りが付く', () => {
    dock()

    expect(hasWatcher(CARD)).toBe(true)
  })

  // 宛先が1つに定まらないので、横並びでは方向キーを撃たせない
  it('横並びでは出ない', () => {
    dock({ kind: 'waiting_input' }, true)

    act(() => setSelecting(CARD, true))

    expect(dpad()).not.toBeInTheDocument()
    expect(hasWatcher(CARD)).toBe(false)
  })

  // 宛先が一意で、取り消しは安全側の操作なので、こちらは出す
  it('構造化ビューを見ているあいだは出ない', () => {
    // **方向キーは、見えている端末を操作する道具。** 構造化ビューの上に出しても
    // 意味が無いどころか、押すと**見えていない端末へキーが飛ぶ**
    dock({ kind: 'waiting_input' }, false, false)

    act(() => setSelecting(CARD, true))

    expect(dpad()).not.toBeInTheDocument()
  })

  it('構造化ビューを見ているあいだは、端末が画面を組み立てない', () => {
    // 出せない場面で読む理由が無い。**購読そのものを起こさない**
    dock({ kind: 'waiting_input' }, false, false)

    expect(hasWatcher(CARD)).toBe(false)
  })

  it('終了したセッションでは、権限確認の印が残っていても出ない', () => {
    // 層のほうは `!ended` を見ていたのに、`show` が見ていなかった。**十字が無いのに
    // 「表示しました」と読み上げていた**
    dock({ kind: 'ended', ok: true })

    act(() => setSelecting(CARD, true))

    expect(dpad()).not.toBeInTheDocument()
    expect(screen.getByTestId('dpad-live')).toHaveTextContent('')
  })

  it('終了したセッションでは、入力欄は終了どおり無効のまま', () => {
    // 畳む機能そのものを落としたので（コードレビュー対応4）、ここで見るのは
    // **十字の出し入れが入力欄の状態をいじっていないこと**。無効なのは終了だから
    // であって、十字とは関係ない
    dock({ kind: 'ended', ok: true })

    act(() => setSelecting(CARD, true))

    expect(composer()).toBeDisabled()
  })

  it('Esc は入力欄の箱の外で、すぐ左に並ぶ（利用者の指定 2026-12-28）', () => {
    dock({ kind: 'waiting_input' })

    const esc = screen.getByTestId('esc-hold')
    expect(screen.getByTestId('composer-box')).not.toContainElement(esc)
    expect(esc.nextElementSibling).toContainElement(screen.getByTestId('composer-box'))
    expect(esc).toContainElement(screen.getByTestId('esc-key'))
  })

  it('Esc を短く2回続けて押すと、戻す発言の一覧を開く。作業中は送らずに理由を出す', () => {
    const 二回押す = () => {
      for (let n = 0; n < 2; n += 1) {
        fireEvent.pointerDown(screen.getByTestId('esc-hold'), { pointerType: 'touch' })
        fireEvent.pointerUp(screen.getByTestId('esc-hold'), { pointerType: 'touch' })
      }
    }
    const { unmount } = dock({ kind: 'waiting_input' }, false, false)
    fireEvent.change(composer(), { target: { value: '書きかけ' } })
    二回押す()
    expect(sent).toHaveBeenCalledExactlyOnceWith(CARD, '/rewind', [])
    expect(composer()).toHaveValue('書きかけ')
    unmount()

    dock({ kind: 'working' }, false, false)
    act(二回押す)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(getCardNotices(CARD).map((notice) => notice.message)).toContain(REWIND_BLOCK_REASON.running)
  })

  it('構造化ビューを見ていても Esc は出る', () => {
    // 設計§6 の「タブによらず出す」は **Esc の話**。止めるのは、見ていなくてもしたい
    dock({ kind: 'waiting_input' }, false, false)

    expect(screen.getByTestId('esc-key')).toBeInTheDocument()
  })

  it('横並びでも Esc は出る', () => {
    dock({ kind: 'waiting_input' }, true)

    expect(screen.getByTestId('esc-key')).toBeInTheDocument()
  })

  // 印はアプリ自身の申告なので、画面テキストを一度も見ずに出せる
  it('権限確認の印だけで出る', () => {
    dock({ kind: 'waiting_permission' })

    expect(dpad()).toBeInTheDocument()
  })

  it('印とテキストの両方が偽になったときだけ消える', async () => {
    const { rerender } = dock({ kind: 'waiting_permission' })
    act(() => setSelecting(CARD, true))
    expect(dpad()).toBeInTheDocument()

    // テキストだけ偽へ。印が立っているので出たまま
    act(() => setSelecting(CARD, false))
    expect(dpad()).toBeInTheDocument()

    // 印も下りた
    rerender(
      <InputDock cardId={CARD} status={{ kind: 'working' }} host="local" compact={false} />,
    )

    await waitFor(() => expect(dpad()).not.toBeInTheDocument(), { timeout: 5000 })
  })
})

describe('Esc ボタン', () => {
  // 構造化ビューを見ているあいだは端末にフォーカスが無く、物理の Esc も届かない
  it('入力方式によらず常に出る', () => {
    stubMedia({ [COARSE]: false, [LANDSCAPE]: false })
    dock()

    expect(screen.getByTestId('esc-key')).toBeInTheDocument()
  })

  it('終了したセッションでだけ無効になる', () => {
    const { rerender } = dock({ kind: 'waiting_input' })
    expect(screen.getByTestId('esc-key')).toBeEnabled()

    rerender(
      <InputDock
        cardId={CARD}
        host="local"
        status={{ kind: 'ended', ok: true }}
        compact={false}
      />,
    )

    expect(screen.getByTestId('esc-key')).toBeDisabled()
  })

  it('押しても端末からフォーカスを奪わない', () => {
    dock()

    expect(fireEvent.mouseDown(screen.getByTestId('esc-key'))).toBe(false)
  })
})

describe('十字が出ている間の入力欄', () => {
  /*
    **畳む機能は落とした**（コードレビュー対応4）。要件は「十字が出ている間、入力欄と
    送信ボタンは基本的に出さない」だったが、**畳む先の高さがもう無い**——`ef94575` が
    「入力欄は常に1行」にして、端末の縦幅を稼ぐ形になったため。属性だけが切り替わる
    `collapsed` を残すと、**何もしていないのに対処済みに見える**ので落とした。

    **消さない**という約束のほうは生きている。消すと、日本語の変換中の文字は入力欄の
    値としてまだ確定していないので復元経路が無くなる。作り直さないだけで、判定が
    外れて余計に出ても失うものが無い——だから「迷ったら出す」側へ倒せる。
  */
  it('十字が出ても作り直されず、書きかけが残る', () => {
    dock()
    const before = composer()
    fireEvent.change(before, { target: { value: '書きかけ' } })

    act(() => setSelecting(CARD, true))

    expect(composer()).toBe(before)
    expect(composer()).toHaveValue('書きかけ')
  })

  // 十字が出ている間も送れること。スマホに `Ctrl+Enter` は無いので、ボタンが要る
  it('十字が出ていても送信ボタンが押せる', () => {
    dock()
    fireEvent.change(composer(), { target: { value: '送る' } })
    act(() => setSelecting(CARD, true))

    fireEvent.click(screen.getByRole('button', { name: '送信' }))

    // 第3引数は添付のパス。付けていないので空（画像添付 設計§6）
    expect(sent).toHaveBeenCalledWith(CARD, '送る', [], undefined, expect.any(String))
  })
})

describe('十字ボタンの置き方', () => {
  // 下端に重ねると、選ぼうとしている対象そのものを覆う（選択肢は必ず末尾5行に出る）
  it('縦では端末の下に積む', () => {
    dock()
    act(() => setSelecting(CARD, true))

    const layer = screen.getByTestId('dpad-layer')
    expect(layer).toHaveAttribute('data-place', 'stacked')
    expect(layer.className).not.toContain('absolute')
  })

  it('横では脇へ重ねる。下端には重ねない', () => {
    const media = stubMedia({ [COARSE]: true, [LANDSCAPE]: true })
    dock()
    act(() => setSelecting(CARD, true))

    // 置き方を持つのは**場所を空けている入れ物**のほう（出入りでレイアウトを
    // 動かさないため、置き方は常在の側が持つ）
    const slot = screen.getByTestId('dpad-slot')
    expect(screen.getByTestId('dpad-layer')).toHaveAttribute('data-place', 'overlay')
    const layer = slot
    expect(layer.className).toContain('absolute')
    // 縦の中ほどへ寄せる。**下端に吸い付ける指定が無いこと**まで見る
    expect(layer.className).toContain('top-1/2')
    expect(layer.className).not.toMatch(/\bbottom-/)

    media.set(LANDSCAPE, false)
    expect(screen.getByTestId('dpad-layer')).toHaveAttribute(
      'data-place',
      'stacked',
    )
  })

  it('重ねる層は素通しで、押せるのはボタンだけ', () => {
    stubMedia({ [COARSE]: true, [LANDSCAPE]: true })
    dock()
    act(() => setSelecting(CARD, true))

    expect(screen.getByTestId('dpad-slot').className).toContain('pointer-events-none')
    expect(screen.getByTestId('dpad-上').style.pointerEvents).toBe('auto')
  })
})

describe('出入りを支援技術へ伝える', () => {
  // 支援技術は**動的な変化しか読まない**ので、領域ごと後から現れても読まれない
  it('領域は空のまま先に置いてある', () => {
    dock()

    const live = screen.getByTestId('dpad-live')
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toHaveTextContent('')
  })

  it('出たら伝わる', () => {
    dock()

    act(() => setSelecting(CARD, true))

    expect(screen.getByTestId('dpad-live')).toHaveTextContent('方向キー')
  })
})

/**
 * **輪を構造で断ったことの検査**（実機で3度踏んだ）。
 *
 * 十字の出入りで帯の高さが変わると、端末が縮み／伸びし、リサイズが PTY まで飛んで
 * TUI が描き直し、その画面がまた判定へ戻る。**待たせても止まらず**、測る契機を足すと
 * **また回り出した**。damping では消えないので、**出入りと大きさの結び目を切った**。
 */
describe('出入りでレイアウトを動かさない', () => {
  it('縦でも端末へ重ねる（流れに入れない）', () => {
    // **流れに入れると、出入りで帯の高さが動く**——それがリサイズを呼び、
    // リサイズが判定へ戻って輪になる。重ねればレイアウトは1ピクセルも動かない
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    dock()
    const slot = screen.getByTestId('dpad-slot')
    expect(slot.className, '重ねること').toContain('absolute')
    expect(slot.className, '層は素通しであること').toContain('pointer-events-none')
    // 下端そのものには重ねない（選択肢と案内文は末尾5行に出る）
    expect(slot.className).not.toMatch(/\bbottom-0\b/)
  })

  it('PC では場所ごと空けない', () => {
    // 粗いポインタでないなら十字は出ないので、端末を削る理由が無い
    stubMedia({ [COARSE]: false, [LANDSCAPE]: false })
    dock()
    expect(screen.queryByTestId('dpad-slot')).toBeNull()
  })
})

/**
 * キーボードボタン（設計§12）。
 *
 * **端末をタップしてもキーボードは出ない**作りにしたので、打ちたいときに押す場所が要る。
 * これが端末へ文字を打つ**唯一の入口**である。
 */
describe('キーボードボタン', () => {
  it('粗いポインタなら出る', () => {
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    dock()

    expect(screen.getByTestId('keyboard-key')).toBeInTheDocument()
  })

  it('PC には出ない', () => {
    // **物理キーボードがあるので、押す理由が無い。** 肯定側と対で置く
    stubMedia({ [COARSE]: false, [LANDSCAPE]: false })
    dock()

    expect(screen.queryByTestId('keyboard-key')).not.toBeInTheDocument()
  })

  it('横並びでは出ない', () => {
    // 宛先が1つに定まらない。十字と同じ理由
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    render(
      <InputDock cardId={CARD} host="local" status={{ kind: 'waiting_input' }} compact />,
    )

    expect(screen.queryByTestId('keyboard-key')).not.toBeInTheDocument()
  })

  it('構造化ビューを見ているあいだは出ない', () => {
    // 見えていない端末へキーボードを出しても意味が無い
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    render(
      <InputDock
        cardId={CARD}
        host="local"
        status={{ kind: 'waiting_input' }}
        compact={false}
        terminalShown={false}
      />,
    )

    expect(screen.queryByTestId('keyboard-key')).not.toBeInTheDocument()
  })

  it('終了したセッションでは出ない', () => {
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    dock({ kind: 'ended', ok: true })

    expect(screen.queryByTestId('keyboard-key')).not.toBeInTheDocument()
  })

  it('選択待ちでなくても出る', () => {
    // **十字とは出す条件が違う。** あちらは選択待ちのときだけだが、こちらは
    // 「打ちたいとき」——いつでも押せなければ、打つ手段が場面に縛られる
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    dock({ kind: 'waiting_input' })

    expect(screen.queryByTestId('dpad')).not.toBeInTheDocument()
    expect(screen.getByTestId('keyboard-key')).toBeInTheDocument()
  })

  it('押すと端末へ「開け」が届く', () => {
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    let 回数 = 0
    const release = registerKeyboard(CARD, () => {
      回数 += 1
    })
    dock()

    fireEvent.click(screen.getByTestId('keyboard-key'))

    expect(回数).toBe(1)
    release()
  })

  it('押したときに既定を止めない', () => {
    // **Esc とは逆。** こちらは焦点を動かすことが仕事なので、`mousedown` の既定を
    // 止めると `focus()` の相手が変わってしまう
    stubMedia({ [COARSE]: true, [LANDSCAPE]: false })
    dock()

    expect(fireEvent.mouseDown(screen.getByTestId('keyboard-key'))).toBe(true)
  })
})

function metaWith(patch: Partial<SessionMeta>): SessionMeta {
  return {
    card_id: CARD,
    project: { host: 'local', cwd: '/work/p', name: 'p' },
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'waiting_permission' },
    subagent_active: 0,
    last_activity_at: 1_700_000_000_000,
    last_assistant_message: null,
    created_at: 1_700_000_000_000,
    hooks_seen: true,
    agent_id: null,
    agent_connected: true,
    account: null,
    toml_account: null,
    session_title: null,
    position: 0,
    nickname: null,
    branched_from: null,
    context_usage: null,
    rate_limits: null,
    cost: null,
    ...patch,
  } as unknown as SessionMeta
}

const PERMISSION: PendingPrompt = {
  request_id: 'req-1',
  kind: 'permission',
  tool_name: 'Bash',
  tool_input: { command: 'npm test' },
  suggestions: [],
  requested_at: 1,
}

const RELAY: ScreenRelay = { text: '  ❯ 1. Yes\n    2. No', requested_at: 1 }

describe('応答の台が出ているあいだは、十字ボタンを出さない', () => {
  afterEach(() => {
    clearSessions()
  })

  it('許可待ちの台が出ているあいだは、権限確認の印があっても十字を出さない', async () => {
    applySessionSnapshot([metaWith({ pending_prompt: PERMISSION })])
    dock({ kind: 'waiting_permission' })

    await screen.findByTestId('prompt-dock')
    expect(dpad()).not.toBeInTheDocument()
    expect(screen.getByTestId('dpad-live')).toHaveTextContent('')
  })

  it('台が消えると、権限確認の印で十字が戻る', async () => {
    applySessionSnapshot([metaWith({ pending_prompt: PERMISSION })])
    dock({ kind: 'waiting_permission' })
    await screen.findByTestId('prompt-dock')

    act(() => applySessionSnapshot([metaWith({ pending_prompt: null })]))

    expect(dpad()).toBeInTheDocument()
  })

  it('画面の中継の台が出ているあいだも、十字を出さない', async () => {
    applySessionSnapshot([metaWith({ screen_relay: RELAY })])
    dock({ kind: 'waiting_permission' })

    await screen.findByTestId('screen-relay')
    expect(dpad()).not.toBeInTheDocument()
  })
})
