import { describe, expect, it } from 'vitest'

import { formatTokens, parseTokens, windowForGauge } from '@/lib/contextUsage'

describe('トークン数の畳み方', () => {
  it('`/context` の見出しと同じ形になる', () => {
    // 実測した見出しは `241.5k / 1m tokens (24%)`。**この2つが揃うことが目的**で、
    // 利用者はここを突き合わせて「合っているか」を判断する
    expect(formatTokens(241_479)).toBe('241.5k')
    expect(formatTokens(1_000_000)).toBe('1m')
  })

  it('ちょうどの桁で `.0` が出ない', () => {
    // 分母はちょうど `1000000` で届く。落とさないと `1.0m` になって実物と食い違う
    expect(formatTokens(1_000)).toBe('1k')
    expect(formatTokens(2_000_000)).toBe('2m')
  })

  it('千に満たない数はそのまま出す', () => {
    // 起こした直後は `0` で届く。**`0` を `0.0k` と出すと、桁の意味が変わって見える**
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
  })

  it('境目で単位が変わる', () => {
    expect(formatTokens(999_999)).toBe('1000k')
    expect(formatTokens(1_000_001)).toBe('1m')
  })
})

describe('`/context` の表示を数へ戻す', () => {
  it('`k` と `m` を読む', () => {
    expect(parseTokens('447.7k')).toBe(447_700)
    expect(parseTokens('1m')).toBe(1_000_000)
    expect(parseTokens(' 241.5k ')).toBe(241_500)
  })

  it('読めない字は `null`', () => {
    expect(parseTokens('')).toBeNull()
    expect(parseTokens('たくさん')).toBeNull()
  })
})

describe('ゲージの右に出す窓', () => {
  it('最大と割合が釣り合って見えても、最大へ戻さず逆算する', () => {
    // 24%・241.5k は最大 1M でも丸めれば一致するが、**最大を採ると
    // 小さい使用量で「1M」の嘘が戻る**（レビューで指摘）。逆算の値は 1.006M で、
    // 表示は `tokenText` で丸めて「1M」になる
    expect(
      windowForGauge(
        { used_percentage: 24, total_input_tokens: 241_500, context_window_size: 1_000_000 },
        null,
      ),
    ).toBe(1_006_250)
  })

  it('使用量が少なくても、最大へ戻さない', () => {
    // 5,500 トークン・1% は 1M でも 550k でも 1% に丸まる。最大を採ると
    // **分母が 1M だという嘘**になる。割合が分かる限りは逆算する
    expect(
      windowForGauge(
        { used_percentage: 1, total_input_tokens: 5_500, context_window_size: 1_000_000 },
        null,
      ),
    ).toBe(550_000)
  })

  it('割合が自動圧縮の窓に対する値なら、その窓を逆算する', () => {
    // 実測の組（74%・330.1k・最大1M）。`/context` の窓は 447.7k で、
    // 丸めのぶんだけ逆算値がずれる
    expect(
      windowForGauge(
        { used_percentage: 74, total_input_tokens: 330_100, context_window_size: 1_000_000 },
        null,
      ),
    ).toBe(446_081)
  })

  it('`/context` の報告があれば、その値を優先する', () => {
    expect(
      windowForGauge(
        { used_percentage: 74, total_input_tokens: 330_100, context_window_size: 1_000_000 },
        447_700,
      ),
    ).toBe(447_700)
  })

  it('報告が割合と釣り合わなければ使わない（古い報告）', () => {
    // 78%・347,735 に対して 400k は 87% になる。前の会話の報告を持ち込まない
    expect(
      windowForGauge(
        { used_percentage: 78, total_input_tokens: 347_735, context_window_size: 1_000_000 },
        400_000,
      ),
    ).toBe(445_814)
  })

  it('まだ 0% で報告も無ければ、窓は分からない', () => {
    expect(
      windowForGauge(
        { used_percentage: 0, total_input_tokens: 0, context_window_size: 1_000_000 },
        null,
      ),
    ).toBeNull()
  })
})
