import type { ClientMessage, ServerMessage, SessionMeta } from '@/lib/protocol'
import { clearSessions, getCardNotices, getSession } from './sessions'
import { useWsStore } from './ws'
import { resetPromptOutbox, returnToCard, submitAnswer, usePromptOutbox } from './promptOutbox'
import { useSettingsStore } from './settings'

const CARD = 'aaaaaaaa-0000-0000-0000-000000000001'
const CARD2 = 'aaaaaaaa-0000-0000-0000-000000000002'
const REQUEST = 'req-1'
const REQUEST2 = 'req-2'

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  static instances: FakeSocket[] = []

  readyState = FakeSocket.CONNECTING
  binaryType = 'blob'
  sent: string[] = []

  onopen: (() => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null

  constructor() {
    FakeSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.drop({ code: 1000, reason: '', wasClean: true })
  }

  accept() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  drop(how: { code: number; reason: string; wasClean: boolean } = { code: 1006, reason: '', wasClean: false }) {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.(how as CloseEvent)
  }

  answers(): Array<{ op: string; request_id: string }> {
    return (this.sent.map((raw) => JSON.parse(raw) as ClientMessage).filter((m) => m.t === 'answer_prompt') as unknown) as Array<{
      op: string
      request_id: string
    }>
  }

  deliver(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent)
  }
}

let snapshot: SessionMeta[] = []
let fetched: string[] = []

const pending = (requestId = REQUEST) =>
  ({
    request_id: requestId,
    kind: 'permission',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
    suggestions: [],
    requested_at: 1,
  }) as never

function meta(cardId: string, prompt: unknown = null): SessionMeta {
  return {
    card_id: cardId,
    project: '/tmp/x',
    claude_session_id: null,
    resumed_from: null,
    permission_mode: null,
    model: null,
    model_label: null,
    model_requested: null,
    status: { kind: 'waiting_input' },
    subagent_active: 0,
    last_activity_at: 0,
    last_assistant_message: null,
    created_at: 0,
    hooks_seen: false,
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
    pending_prompt: prompt,
  } as unknown as SessionMeta
}

function latest(): FakeSocket {
  return FakeSocket.instances.at(-1)!
}

const entry = (requestId = REQUEST) => usePromptOutbox.getState().entries[requestId]

async function raise(cards: Array<[string, string]> = [[CARD, REQUEST]]) {
  await useWsStore.getState().connect()
  latest().accept()
  snapshot = cards.map(([card, request]) => meta(card, pending(request)))
  for (const [card, request] of cards) latest().deliver({ t: 'session_upsert', session: meta(card, pending(request)) } as never)
}

const answer = (cardId = CARD, requestId = REQUEST, draft?: unknown) =>
  submitAnswer({ cardId, requestId, answer: { kind: 'allow', suggestion: null }, label: '許可', title: '題', draft })

function heard(n = 0) {
  latest().deliver({ t: 'status', card_id: CARD, status: { kind: 'working' }, subagent_active: 0, last_activity_at: n } as never)
}

async function listen(ms: number, step = 1_000) {
  for (let passed = 0; passed < ms; passed += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - passed))
    heard(passed)
  }
}

beforeEach(() => {
  clearSessions()
  FakeSocket.instances = []
  snapshot = []
  fetched = []
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url))
    const body = String(url).includes('/api/sessions')
      ? snapshot
      : String(url).includes('/api/settings')
        ? useSettingsStore.getState().settings
        : []
    return { ok: true, json: async () => body } as unknown as Response
  })
})

afterEach(() => {
  resetPromptOutbox()
  useWsStore.getState().disconnect()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearSessions()
})

describe('送り箱の時計', () => {
  it('線はほかの便で生きていて結果だけが来なければ、8秒で同じ印で送り直し、線は張り直さない', async () => {
    await raise()
    answer()
    await listen(7_000)
    expect(latest().answers()).toHaveLength(1)
    expect(entry().slow).toBe(false)
    await listen(2_000)
    expect(latest().answers()).toHaveLength(2)
    expect(latest().answers()[1].op).toBe(latest().answers()[0].op)
    expect(entry().slow).toBe(true)
    expect(entry().state).toBe('sent')
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('送り直しの間隔は 8秒 → 16秒 → 30秒で頭打ちになる', async () => {
    await raise()
    answer()
    const at: number[] = []
    let count = 1
    for (let second = 1; second <= 90; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000)
      if (latest().answers().length > count) {
        count = latest().answers().length
        at.push(second)
      }
      heard(second)
    }
    expect(at).toEqual([8, 24, 54, 84])
  })

  it('答えが2件あって線が黙っても、張り直しは1回だけ', async () => {
    await raise([
      [CARD, REQUEST],
      [CARD2, REQUEST2],
    ])
    answer(CARD, REQUEST)
    answer(CARD2, REQUEST2)
    await vi.advanceTimersByTimeAsync(4_100)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(entry(REQUEST).slow).toBe(true)
    expect(entry(REQUEST2).slow).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('送った後に線が自然に切れても、つなぎかけの線は捨てない', async () => {
    await raise()
    answer()
    await vi.advanceTimersByTimeAsync(2_500)
    latest().drop()
    await vi.advanceTimersByTimeAsync(1_000)
    const connecting = latest()
    const count = FakeSocket.instances.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeSocket.instances).toHaveLength(count)
    expect(connecting.readyState).toBe(FakeSocket.CONNECTING)
    expect(entry().slow).toBe(true)
  })

  it('結果が来たら送り直しは止まる', async () => {
    await raise()
    answer()
    latest().deliver({ t: 'prompt_result', card_id: CARD, op: latest().answers()[0].op, ok: true } as never)
    await listen(7_000)
    expect(entry().state).toBe('done')
    await listen(60_000)
    expect(latest().answers()).toHaveLength(1)
  })

  it('確認が消えたら送り直しは止まる', async () => {
    await raise()
    answer()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null } as never)
    await listen(60_000)
    expect(latest().answers()).toHaveLength(1)
    expect(entry()).toBeUndefined()
  })

  it('通った後に届く断りは、カードを戻さない', async () => {
    await raise()
    answer()
    const op = latest().answers()[0].op
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: true } as never)
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: false, message: '遅れた断り' } as never)
    expect(entry().state).toBe('done')
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
  })
})

describe('断りと確かめ直し', () => {
  it('断られた確認がまだ画面に出ていれば、全体像を取り直して、サーバに無いカードを消す', async () => {
    await raise()
    answer()
    snapshot = [meta(CARD, null)]
    const before = fetched.filter((url) => url.includes('/api/sessions')).length
    latest().deliver({ t: 'prompt_result', card_id: CARD, op: latest().answers()[0].op, ok: false, message: 'もうありません' } as never)
    expect(usePromptOutbox.getState().refusals[REQUEST].message).toBe('もうありません')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetched.filter((url) => url.includes('/api/sessions')).length).toBe(before + 1)
    expect(getSession(CARD)?.pending_prompt).toBeNull()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
  })
})

describe('先の答えがもう通っていた時', () => {
  const PASSED = '先に送った「許可」がもう通っています'
  const told = () => getCardNotices(CARD).map((notice) => notice.message)

  async function answerAgain() {
    await raise()
    answer()
    await listen(20_000)
    returnToCard(REQUEST)
    submitAnswer({ cardId: CARD, requestId: REQUEST, answer: { kind: 'deny', message: null, interrupt: false }, label: '拒否', title: '題' })
    return latest().answers().at(-1)!.op
  }

  it('確認が消えた後に理由が届いても、理由の文を出して片付ける', async () => {
    const op = await answerAgain()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null } as never)
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: false, message: PASSED } as never)
    expect(told()).toEqual([PASSED])
    expect(entry()).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
  })

  it('理由が先に届き、取り直して確認が無ければ、理由の文を残してカードは出し直さない', async () => {
    const op = await answerAgain()
    snapshot = [meta(CARD, null)]
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: false, message: PASSED } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(getSession(CARD)?.pending_prompt).toBeNull()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
    expect(told()).toEqual([PASSED])
  })
})

describe('通ったのに確認が消えない', () => {
  const WAITING = 'まだ答えを待っています。もう一度選んでください'
  const asked = () => fetched.filter((url) => url.includes('/api/sessions')).length

  async function accepted(after: unknown) {
    await raise()
    answer(CARD, REQUEST, { picked: 'みかん' })
    snapshot = [meta(CARD, after)]
    latest().deliver({ t: 'prompt_result', card_id: CARD, op: latest().answers()[0].op, ok: true } as never)
    return asked()
  }

  it('8秒たっても同じ確認が残れば、1回取り直し、それでも残れば書きかけごとカードへ戻す', async () => {
    const before = await accepted(pending())
    await vi.advanceTimersByTimeAsync(7_900)
    expect(asked()).toBe(before)
    await vi.advanceTimersByTimeAsync(200)
    expect(asked()).toBe(before + 1)
    expect(entry()).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toEqual({ cardId: CARD, message: WAITING, draft: { picked: 'みかん' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked()).toBe(before + 1)
  })

  it('取り直して確認が消えていれば、何も出さない', async () => {
    await accepted(null)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(entry()).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
  })
})

describe('行き止まりを作らない', () => {
  it('最初に送ってから20秒で returnable になる（送り直しでは数え直さない）', async () => {
    await raise()
    answer()
    await listen(19_000)
    expect(latest().answers().length).toBeGreaterThan(1)
    expect(entry().returnable).toBe(false)
    await listen(1_000)
    expect(entry().returnable).toBe(true)
  })

  it('まだ送れていない間は数えない', async () => {
    await raise()
    latest().drop()
    answer()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(entry().state).toBe('queued')
    expect(entry().returnable).toBe(false)
    latest().accept()
    await vi.advanceTimersByTimeAsync(0)
    expect(entry().state).toBe('sent')
    await listen(19_000)
    expect(entry().returnable).toBe(false)
    await listen(1_000)
    expect(entry().returnable).toBe(true)
  })

  it('returnToCard は書きかけを保ってカードへ戻し、遅れて届いた結果でも壊れず、新しい印で答え直せる', async () => {
    await raise()
    answer(CARD, REQUEST, { picked: 'みかん' })
    const op = latest().answers()[0].op
    await listen(20_000)
    returnToCard(REQUEST)
    expect(entry()).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toEqual({
      cardId: CARD,
      message: 'まだ返事がありません。もう一度答えられます',
      draft: { picked: 'みかん' },
    })
    const sentSoFar = latest().answers().length
    await listen(60_000)
    expect(latest().answers()).toHaveLength(sentSoFar)
    latest().deliver({ t: 'prompt_result', card_id: CARD, op, ok: true } as never)
    expect(entry()).toBeUndefined()
    expect(answer()).toBe(true)
    expect(latest().answers().at(-1)!.op).not.toBe(op)
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null } as never)
    expect(entry()).toBeUndefined()
    expect(usePromptOutbox.getState().refusals[REQUEST]).toBeUndefined()
  })
})

describe('片付け', () => {
  let frames: FrameRequestCallback[] = []
  const paint = () => {
    for (const frame of frames.splice(0)) frame(0)
  }

  function holdFrames() {
    frames = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
  }

  it('片付けの直前に同じ確認がまた出てきたら消さず、送り直しも続ける', async () => {
    await raise()
    answer()
    holdFrames()
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: null } as never)
    latest().deliver({ t: 'prompt', card_id: CARD, prompt: pending() } as never)
    paint()
    expect(entry()).toBeDefined()
    for (let second = 0; second < 9; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000)
      paint()
      heard(second)
    }
    expect(latest().answers()).toHaveLength(2)
  })

  it('カードそのものが消えたら、描画を待たずに送り箱からも消える', async () => {
    await raise()
    answer()
    holdFrames()
    latest().deliver({ t: 'session_removed', card_id: CARD } as never)
    expect(entry()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(latest().answers()).toHaveLength(1)
  })
})
