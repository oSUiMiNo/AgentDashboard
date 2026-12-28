import { describe, expect, it } from 'vitest'
import { freeInlineMark, takeInlineMark } from './inlineMarkPool'
import { isInlineMark } from './inlineImages'

describe('印の置き場', () => {
  it('使用中の物と下書きの字を飛ばして配り、尽きたら null、返した物はまた配る', () => {
    const avoid = String.fromCodePoint(0xe900)
    const taken = Array.from({ length: 255 }, () => takeInlineMark(avoid)!)

    expect(new Set(taken).size).toBe(255)
    expect(taken.every(isInlineMark)).toBe(true)
    expect(taken).not.toContain(avoid)
    expect(takeInlineMark(avoid)).toBeNull()

    freeInlineMark(taken[7]!)
    expect(takeInlineMark(avoid)).toBe(taken[7])
    taken.forEach(freeInlineMark)
  })
})
