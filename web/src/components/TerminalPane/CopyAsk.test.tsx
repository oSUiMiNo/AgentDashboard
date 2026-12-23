import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CopyAsk } from './CopyAsk'

describe('端末で選んだ字を、押して写す知らせ', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function 出す(writeText = vi.fn().mockResolvedValue(undefined)) {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const onClose = vi.fn()
    render(<CopyAsk text="選んだ字" onClose={onClose} />)
    return { onClose, writeText, 箱: screen.getByTestId('terminal-copy-fallback') }
  }
  const 進める = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

  it('放っておけば8秒で消える。マウスを載せている間は消えない', async () => {
    const { onClose, 箱 } = 出す()
    await 進める(7_900)
    fireEvent.pointerEnter(箱)
    await 進める(20_000)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.pointerLeave(箱)
    await 進める(8_000)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['ほかの所を押した', () => fireEvent.pointerDown(document.body)],
    ['キーを打った', () => fireEvent.keyDown(document.body, { key: 'a' })],
  ])('%sときは、すぐ消える', (_名前, 触る) => {
    const { onClose, 箱 } = 出す()
    fireEvent.pointerDown(箱)
    expect(onClose).not.toHaveBeenCalled()
    触る()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('コピーを押したら写して、短く「コピーしました」と答えてから消える', async () => {
    const { onClose, writeText, 箱 } = 出す()
    fireEvent.click(screen.getByTestId('terminal-copy-fallback-copy'))
    await 進める(0)
    expect(writeText).toHaveBeenCalledWith('選んだ字')
    expect(箱).toHaveTextContent('コピーしました')
    await 進める(1_500)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('押しても写せなかったときは、字を選んで取れるように、閉じるまで残す', async () => {
    const { onClose, 箱 } = 出す(vi.fn().mockRejectedValue(new Error('拒否')))
    fireEvent.click(screen.getByTestId('terminal-copy-fallback-copy'))
    await 進める(0)
    expect(箱).toHaveTextContent('下の字を選んで取ってください')
    fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true })
    await 進める(60_000)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('terminal-copy-fallback-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
