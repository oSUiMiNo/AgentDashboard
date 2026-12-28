import { keepAtEnd, KEEP_AT_END_FRAMES, KEEP_AT_END_LIMIT } from './keepAtEnd'

type 偽の箱 = { scrollTop: number; scrollHeight: number; clientHeight: number }

let 待ち: FrameRequestCallback[] = []

beforeEach(() => {
  待ち = []
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => 待ち.push(fn))
  vi.stubGlobal('cancelAnimationFrame', () => {
    待ち = []
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function 一コマ() {
  const 今 = 待ち
  待ち = []
  for (const fn of 今) fn(0)
}

function 箱(scrollHeight: number, scrollTop: number): 偽の箱 {
  return { scrollHeight, clientHeight: 453, scrollTop }
}

function 末尾へ(box: 偽の箱) {
  return vi.fn(() => {
    box.scrollTop = box.scrollHeight - box.clientHeight
  })
}

describe('開いた直後に、末尾に居続ける', () => {
  it('着いたあとに行の高さが実測されて背が伸びたら、伸びたぶんも送る', () => {
    const box = 箱(834, 381)
    const toEnd = 末尾へ(box)
    keepAtEnd(box, toEnd)
    一コマ()
    expect(toEnd).not.toHaveBeenCalled()
    box.scrollHeight = 898
    一コマ()
    expect(box.scrollTop, '64px 残ったままにしない').toBe(445)
  })

  it('着いたとみなした時点で少し残っていても、いちばん下まで送る', () => {
    const box = 箱(898, 381)
    keepAtEnd(box, 末尾へ(box))
    一コマ()
    expect(box.scrollTop).toBe(445)
  })

  it('その間に上へ送られたら、引き戻さない', () => {
    for (const 手 of ['wheel', 'touchmove', 'pointerdown']) {
      const box = 箱(898, 445)
      const toEnd = 末尾へ(box)
      const 止める = keepAtEnd(box, toEnd)
      一コマ()
      document.dispatchEvent(new Event(手))
      box.scrollTop = 200
      box.scrollHeight = 950
      一コマ()
      一コマ()
      expect(box.scrollTop, 手).toBe(200)
      expect(toEnd, 手).not.toHaveBeenCalled()
      止める()
    }
  })

  it('手の跡が無くても、背が変わらずに位置だけ上がったら引き戻さない', () => {
    const box = 箱(898, 445)
    const toEnd = 末尾へ(box)
    keepAtEnd(box, toEnd)
    一コマ()
    box.scrollTop = 200
    一コマ()
    expect(待ち).toHaveLength(0)
    expect(toEnd).not.toHaveBeenCalled()
  })

  it('行の高さの実測で位置が詰められ、同じコマで続きの履歴が届いても、末尾まで送る', () => {
    const box = 箱(54750, 54177)
    keepAtEnd(box, 末尾へ(box))
    一コマ()
    // 実際に止まった時の値。66px 詰められた直後に 500 行ぶん伸びた
    box.scrollTop = 54111
    box.scrollHeight = 78870
    一コマ()
    expect(box.scrollTop).toBe(78870 - 453)
    box.scrollHeight = 106182
    一コマ()
    expect(box.scrollTop).toBe(106182 - 453)
  })

  it('入力欄で打っているだけなら、手の跡に数えない', () => {
    const box = 箱(898, 445)
    keepAtEnd(box, 末尾へ(box))
    一コマ()
    document.dispatchEvent(new Event('keydown'))
    box.scrollTop = 400
    box.scrollHeight = 950
    一コマ()
    expect(box.scrollTop).toBe(950 - 453)
  })

  it('伸びている間は見届けを延ばすが、上限で必ず手を引く', () => {
    const box = 箱(898, 445)
    keepAtEnd(box, 末尾へ(box))
    for (let i = 0; i < KEEP_AT_END_FRAMES + 5; i++) {
      box.scrollHeight += 10
      一コマ()
    }
    expect(待ち, '伸びている間は続ける').toHaveLength(1)
    for (let i = 0; i < KEEP_AT_END_LIMIT; i++) {
      box.scrollHeight += 10
      一コマ()
    }
    expect(待ち).toHaveLength(0)
  })

  it('縮んで位置が詰められただけなら、見届けを続ける', () => {
    const box = 箱(898, 445)
    keepAtEnd(box, 末尾へ(box))
    一コマ()
    box.scrollHeight = 800
    box.scrollTop = 347
    一コマ()
    box.scrollHeight = 860
    一コマ()
    expect(box.scrollTop).toBe(407)
  })

  it('決めたコマ数で手を引き、止めたらそこで終わる', () => {
    const box = 箱(898, 445)
    const toEnd = 末尾へ(box)
    keepAtEnd(box, toEnd)
    for (let i = 0; i < KEEP_AT_END_FRAMES; i++) 一コマ()
    expect(待ち).toHaveLength(0)
    const 止める = keepAtEnd(box, toEnd)
    止める()
    box.scrollHeight = 950
    一コマ()
    expect(toEnd).not.toHaveBeenCalled()
  })
})
