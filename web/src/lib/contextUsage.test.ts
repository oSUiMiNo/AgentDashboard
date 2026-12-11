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
  it('割合が最大に対する値なら、最大をそのまま出す', () => {
    // 自動圧縮が切ってある場合や、窓が最大と同じ場合
    expect(
      windowForGauge(
        { used_percentage: 24, total_input_tokens: 241_500, context_window_size: 1_000_000 },
        null,
      ),
    ).toBe(1_000_000)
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
