import { afterEach, describe, expect, it } from 'vitest'
import { edgeOf, edgeYOf, installEdgeFades, measureEdge, measureEdgeY } from './edgeFade'

function 寸法(element: HTMLElement, 中身: number, 見える: number, いま = 0) {
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: 中身 })
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: 見える })
  element.scrollLeft = いま
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('端のぼかし', () => {
  it('続きがある側だけを言い、あふれていなければ何も言わない', () => {
    expect(edgeOf({ scrollLeft: 0, clientWidth: 200, scrollWidth: 600 })).toBe('end')
    expect(edgeOf({ scrollLeft: 100, clientWidth: 200, scrollWidth: 600 })).toBe('both')
    expect(edgeOf({ scrollLeft: 400, clientWidth: 200, scrollWidth: 600 })).toBe('start')
    expect(edgeOf({ scrollLeft: 0, clientWidth: 200, scrollWidth: 200 })).toBeNull()
  })

  it('行番号のあるコードでは、行番号の幅だけぼかし始めをずらす', () => {
    document.body.innerHTML = '<div class="markdown-block-editor"><div class="cm-scroller"><div class="cm-gutters"></div><div class="cm-content"></div></div></div>'
    const scroller = document.querySelector<HTMLElement>('.cm-scroller')!
    Object.defineProperty(scroller.querySelector('.cm-gutters')!, 'offsetWidth', { configurable: true, value: 30 })
    寸法(scroller, 800, 300, 120)
    measureEdge(scroller)
    expect(scroller).toHaveAttribute('data-edge', 'both')
    expect(scroller.style.getPropertyValue('--edge-start')).toBe('30px')
    寸法(scroller, 300, 300, 0)
    measureEdge(scroller)
    expect(scroller).not.toHaveAttribute('data-edge')
  })

  it('あとから足されたコードや表にも印を付け、送ると付け直す', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    const 止める = installEdgeFades(root)
    root.innerHTML = '<div class="prose-dashboard"><pre><code>長い行</code></pre></div>'
    const code = root.querySelector<HTMLElement>('pre > code')!
    寸法(code, 900, 300, 0)
    await new Promise((done) => requestAnimationFrame(() => done(null)))
    expect(code).toHaveAttribute('data-edge', 'end')
    寸法(code, 900, 300, 600)
    code.dispatchEvent(new Event('scroll'))
    await new Promise((done) => requestAnimationFrame(() => done(null)))
    expect(code).toHaveAttribute('data-edge', 'start')
    止める()
  })
})

describe('上下の端のぼかし', () => {
  /*
    **2026-12-02 の利用者の指定**（「スクロールされうる全てのビューの上端と下端…を
    フェードアウトさせることで、スクロールできるのだという事を視覚的に分かりやすく」）。
    横の `data-edge` と同じ理屈で、**送れる余地がある端にだけ**印を付ける。
  */
  it('送れる余地がある端だけを言い、あふれていなければ何も言わない', () => {
    expect(edgeYOf({ scrollTop: 0, clientHeight: 200, scrollHeight: 600 })).toBe('end')
    expect(edgeYOf({ scrollTop: 100, clientHeight: 200, scrollHeight: 600 })).toBe('both')
    expect(edgeYOf({ scrollTop: 400, clientHeight: 200, scrollHeight: 600 })).toBe('start')
    expect(edgeYOf({ scrollTop: 0, clientHeight: 200, scrollHeight: 200 })).toBeNull()
  })

  it('溢れていない箱には印を付けず、溢れたら付け直す', () => {
    document.body.innerHTML = '<div data-edge-fade-y></div>'
    const box = document.querySelector<HTMLElement>('[data-edge-fade-y]')!
    const 縦 = (中身: number, 見える: number, いま = 0) => {
      Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 中身 })
      Object.defineProperty(box, 'clientHeight', { configurable: true, value: 見える })
      box.scrollTop = いま
    }
    縦(200, 200)
    measureEdgeY(box)
    expect(box).not.toHaveAttribute('data-edge-y')
    縦(600, 200, 0)
    measureEdgeY(box)
    expect(box).toHaveAttribute('data-edge-y', 'end')
    縦(600, 200, 400)
    measureEdgeY(box)
    expect(box).toHaveAttribute('data-edge-y', 'start')
  })

  it('透明な打つ層（ファイルのエディタ）は、親の見えている層へ印を付ける', () => {
    /*
      **`.file-editor` は文字が透明な `<textarea>`** で、見えているのは下の色付きの層。
      印を打つ層へ付けても、ぼけるのは透明な字なので何も見えない——横の `data-edge` と
      同じく、親（`.file-editor-stack`）へ付ける（2026-12-02 のレビュー対応）。
    */
    document.body.innerHTML =
      '<div class="file-editor-stack"><textarea class="file-editor"></textarea></div>'
    const stack = document.querySelector<HTMLElement>('.file-editor-stack')!
    const editor = document.querySelector<HTMLElement>('.file-editor')!
    Object.defineProperty(editor, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(editor, 'clientHeight', { configurable: true, value: 300 })
    editor.scrollTop = 0
    measureEdgeY(editor)
    expect(editor).not.toHaveAttribute('data-edge-y')
    expect(stack).toHaveAttribute('data-edge-y', 'end')
  })

  it('見張りが、あとから足された縦の箱にも印を付ける', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    const 止める = installEdgeFades(root)
    root.innerHTML = '<div data-testid="late" data-edge-fade-y></div>'
    const box = root.querySelector<HTMLElement>('[data-testid="late"]')!
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 300 })
    box.scrollTop = 0
    await new Promise((done) => requestAnimationFrame(() => done(null)))
    expect(box).toHaveAttribute('data-edge-y', 'end')
    止める()
  })

  it('中の行が滑り込む間だけ溢れた箱は、動きが終わったら印を外す', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    const 止める = installEdgeFades(root)
    root.innerHTML = '<div data-edge-fade-y><p>行</p></div>'
    const box = root.querySelector<HTMLElement>('[data-edge-fade-y]')!
    const 次の描画 = () => new Promise((done) => requestAnimationFrame(() => done(null)))
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 74 })
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 79 })
    await 次の描画()
    expect(box).toHaveAttribute('data-edge-y', 'end')
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 74 })
    box.querySelector('p')!.dispatchEvent(new Event('animationend', { bubbles: true }))
    await 次の描画()
    expect(box).not.toHaveAttribute('data-edge-y')
    止める()
  })
})

describe('配置の計算を何度も起こさない', () => {
  const 次の描画 = () => new Promise((done) => requestAnimationFrame(() => done(null)))
  const 箱 = (log: string[], name: string) => {
    const element = document.createElement('div')
    element.dataset.edgeFade = ''
    for (const [key, value] of [['scrollLeft', 0], ['clientWidth', 100], ['scrollWidth', 300]] as const) {
      Object.defineProperty(element, key, {
        configurable: true,
        get: () => {
          log.push(`読む ${name}`)
          return value
        },
      })
    }
    const 書く = element.setAttribute.bind(element)
    element.setAttribute = (attribute, text) => {
      if (attribute === 'data-edge') log.push(`書く ${name}`)
      書く(attribute, text)
    }
    return element
  }

  afterEach(() => {
    document.body.replaceChildren()
  })

  it('全部の箱を読み終えてから書く', async () => {
    const log: string[] = []
    const root = document.createElement('div')
    root.append(箱(log, 'a'), 箱(log, 'b'))
    document.body.append(root)
    const 止める = installEdgeFades(root)
    await 次の描画()
    止める()
    const 最初の書き = log.findIndex((one) => one.startsWith('書く'))
    expect(最初の書き).toBeGreaterThan(0)
    expect(log.slice(最初の書き)).toEqual(['書く a', '書く b'])
  })

  it('裏の PJT タブの中の箱は測らない', async () => {
    const log: string[] = []
    const root = document.createElement('div')
    const 裏 = document.createElement('div')
    裏.dataset.pjtTab = 'x'
    裏.style.display = 'none'
    裏.append(箱(log, 'a'))
    root.append(裏)
    document.body.append(root)
    const 止める = installEdgeFades(root)
    await 次の描画()
    止める()
    expect(log).toEqual([])
  })
})
