export function enhanceEditorControls(root: HTMLElement, readOnly: () => boolean) {
  /*
    **同じ値を書き直さない。** `setAttribute` は値が同じでも「変わった」として
    様式の作り直しを起こす。スクロールのたびに CodeMirror が `class` を付け替え、
    この見張りが走るので、**書かないこと自体が速さになる**。
  */
  const 書く = (element: HTMLElement, 名: string, 値: string) => {
    if (element.getAttribute(名) !== 値) {
      element.setAttribute(名, 値)
    }
  }
  const チェック項目 = (wrapper: HTMLElement) => {
    const checked = wrapper.querySelector('.label.checked') !== null
    const unchecked = wrapper.querySelector('.label.unchecked') !== null
    if (!checked && !unchecked) return
    書く(wrapper, 'role', 'checkbox')
    書く(wrapper, 'aria-checked', String(checked))
    書く(wrapper, 'aria-disabled', String(readOnly()))
    書く(wrapper, 'tabindex', readOnly() ? '-1' : '0')
    書く(wrapper, 'data-md-keyboard', 'pointerdown')
    const text = wrapper.closest('.milkdown-list-item-block')?.querySelector('.content-dom')?.textContent?.trim()
    書く(wrapper, 'aria-label', text?.slice(0, 120) || 'チェック項目')
    /*
      **`:has()` の代わり**（`editor.css`）。済んだ項目の字を薄くする規則が
      `li:has(> .label-wrapper[aria-checked='true'])` を読んでいた。`:has()` は
      画面全体の様式の作り直しを招くので、**ここで `li` へ写す**。
    */
    const 項目 = wrapper.closest<HTMLElement>('li')
    if (項目 !== null) {
      書く(項目, 'data-checked', String(checked))
    }
  }
  /*
    **チェック項目でなくなった行の印を消す**（レビューで指摘・2026-12-03）。
    普通の箇条書きへ変えると `.label-wrapper` が消え、上の道では拾えなくなる。
    そのままだと字が薄いまま残る。
  */
  const 古い印 = (項目: HTMLElement) => {
    const 印がある = [...項目.children].some((子) => 子.matches('.label-wrapper[aria-checked]'))
    if (!印がある) {
      項目.removeAttribute('data-checked')
    }
  }
  /*
    部品の種類ごとの直し方。**上から順に掛ける**（チェック項目の印を付けてから、古い印を消す）。
    1つ目は器の中を拾う短い書き方、2つ目は部品かどうかを決める書き方。器そのものから
    先祖つきの書き方で拾うと、試験の DOM（jsdom）は器を先祖に数えず、何も拾わない
  */
  const 直し方: [string, string, (element: HTMLElement) => void][] = [
    ['.label-wrapper', '.milkdown-list-item-block .label-wrapper', チェック項目],
    ['li.list-item', 'li.list-item[data-checked]', 古い印],
    ['.operation-item', '.milkdown-block-handle .operation-item:first-child', (button) => {
      書く(button, 'role', 'button')
      書く(button, 'aria-label', '下にブロックを追加')
      書く(button, 'tabindex', readOnly() ? '-1' : '0')
      書く(button, 'data-md-keyboard', 'pointerup')
    }],
    ['.copy-button', '.milkdown-code-block .copy-button', (button) => {
      書く(button, 'aria-label', 'コードをコピー')
      書く(button, 'title', 'コードをコピー')
    }],
    ['.language-button', '.milkdown-code-block .language-button', (button) => {
      const language = button.textContent?.trim() || 'text'
      書く(button, 'aria-label', `言語：${language}。押すと変える`)
      書く(button, 'title', '言語を変える')
    }],
    ['.operation-item', '.milkdown-block-handle .operation-item:nth-child(2)', (button) => {
      書く(button, 'title', 'ドラッグして移動（キーボードでは Ctrl+Alt+↑↓）')
    }],
    /*
      **表のセルの中の選択された節**（`table.css` の `:has()` の代わり）。
      節が選ばれている間だけ、そのセルに印を付ける。表が無い画面では何もしない。
    */
    ['th, td', '.milkdown-table-block th, .milkdown-table-block td', (cell) => {
      if (cell.querySelector('.ProseMirror-selectednode') !== null) {
        書く(cell, 'data-has-selected', '')
      } else if (cell.hasAttribute('data-has-selected')) {
        cell.removeAttribute('data-has-selected')
      }
    }],
  ]
  /*
    **リンクの吹き出しが開いているか**（`toolbar.css` の `:has()` の代わり）。
    開いている間は道具箱を隠す——`:has()` を外したので、ここで印を写す。
  */
  const 吹き出し = '.milkdown-link-preview, .milkdown-link-edit'
  const リンクの印 = () => {
    const 器 = root.querySelector<HTMLElement>('.milkdown')
    if (器 === null) return
    const 開いている =
      root.querySelector('.milkdown-link-preview[data-show="true"], .milkdown-link-edit[data-show="true"]') !== null
    if (開いている) {
      書く(器, 'data-link-open', 'true')
    } else if (器.hasAttribute('data-link-open')) {
      器.removeAttribute('data-link-open')
    }
  }
  let 前の読み取り専用 = readOnly()
  const すべて直す = () => {
    前の読み取り専用 = readOnly()
    for (const [, 部品, 直す] of 直し方) {
      for (const element of root.querySelectorAll<HTMLElement>(部品)) 直す(element)
    }
    リンクの印()
  }
  /*
    **変わった所に関わる部品だけを直す。** 打鍵のたびに全部を見直すと、長い文書では
    それだけで打鍵が遅れる。関わるのは、変わった節とその先祖（箇条書きの名前は
    中の字から作るので、入れ子の外側の項目まで）と、足された節の中の部品。
  */
  const 変わった所だけ直す = (records: MutationRecord[]) => {
    if (readOnly() !== 前の読み取り専用) {
      すべて直す()
      return
    }
    const 周り = new Set<Element>()
    const 足された = new Set<Element>()
    let リンクも = false
    const 吹き出しに関わる = (element: Element) =>
      element.matches(`${吹き出し}, .milkdown`) || element.querySelector(吹き出し) !== null
    for (const record of records) {
      // 消えた吹き出しは、消えた先の節がもう外れていても拾う
      for (const node of record.removedNodes) {
        if (node instanceof Element && 吹き出しに関わる(node)) リンクも = true
      }
      let element = record.target instanceof Element ? record.target : record.target.parentElement
      if (element === null || !root.contains(element)) continue
      for (; element !== null && element !== root && !周り.has(element); element = element.parentElement) {
        周り.add(element)
        if (element.matches(吹き出し)) リンクも = true
      }
      for (const node of record.addedNodes) {
        if (node instanceof Element && root.contains(node)) 足された.add(node)
      }
    }
    for (const node of 足された) {
      if (吹き出しに関わる(node)) リンクも = true
    }
    // 先祖そのものが部品でなく、中に部品を抱える器
    const 中を見る = new Set<Element>()
    const チェック欄 = new Set<Element>()
    for (const element of 周り) {
      if (element.matches('.milkdown-block-handle, .milkdown-code-block')) 中を見る.add(element)
      if (element.matches('.milkdown-list-item-block')) {
        for (const wrapper of element.querySelectorAll('.label-wrapper')) {
          if (wrapper.closest('.milkdown-list-item-block') === element) チェック欄.add(wrapper)
        }
      }
    }
    for (const [短い, 部品, 直す] of 直し方) {
      const 候補 = new Set<Element>([...周り, ...チェック欄, ...足された])
      for (const 器 of [...足された, ...中を見る]) {
        for (const element of 器.querySelectorAll(短い)) 候補.add(element)
      }
      for (const element of 候補) {
        if (element.matches(部品)) 直す(element as HTMLElement)
      }
    }
    if (リンクも) リンクの印()
  }
  let frame = 0
  const activate = (event: KeyboardEvent) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-md-keyboard]') : null
    if (!element || readOnly() || event.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    if (element.dataset.mdKeyboard === 'pointerup') {
      element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }))
    } else {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { if (element.isConnected) element.focus() })
    }
  }
  const observer = new MutationObserver(変わった所だけ直す)
  /*
    **`data-show` も見る。** リンクの吹き出しが開いた／閉じたは、この属性でしか
    分からない（`:has()` を外したので、開いている間の印をここで写す）。
  */
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'contenteditable', 'data-show'],
  })
  root.addEventListener('keydown', activate, true)
  すべて直す()
  return () => {
    observer.disconnect()
    root.removeEventListener('keydown', activate, true)
    cancelAnimationFrame(frame)
  }
}
