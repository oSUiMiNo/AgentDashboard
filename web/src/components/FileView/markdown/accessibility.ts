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
  const update = () => {
    for (const wrapper of root.querySelectorAll<HTMLElement>('.milkdown-list-item-block .label-wrapper')) {
      const checked = wrapper.querySelector('.label.checked') !== null
      const unchecked = wrapper.querySelector('.label.unchecked') !== null
      if (!checked && !unchecked) continue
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
    for (const 項目 of root.querySelectorAll<HTMLElement>('li.list-item[data-checked]')) {
      const 印がある = [...項目.children].some((子) => 子.matches('.label-wrapper[aria-checked]'))
      if (!印がある) {
        項目.removeAttribute('data-checked')
      }
    }
    for (const button of root.querySelectorAll<HTMLElement>('.milkdown-block-handle .operation-item:first-child')) {
      書く(button, 'role', 'button')
      書く(button, 'aria-label', '下にブロックを追加')
      書く(button, 'tabindex', readOnly() ? '-1' : '0')
      書く(button, 'data-md-keyboard', 'pointerup')
    }
    for (const button of root.querySelectorAll<HTMLElement>('.milkdown-code-block .copy-button')) {
      書く(button, 'aria-label', 'コードをコピー')
      書く(button, 'title', 'コードをコピー')
    }
    for (const button of root.querySelectorAll<HTMLElement>('.milkdown-code-block .language-button')) {
      const language = button.textContent?.trim() || 'text'
      書く(button, 'aria-label', `言語：${language}。押すと変える`)
      書く(button, 'title', '言語を変える')
    }
    for (const button of root.querySelectorAll<HTMLElement>('.milkdown-block-handle .operation-item:nth-child(2)')) {
      書く(button, 'title', 'ドラッグして移動（キーボードでは Ctrl+Alt+↑↓）')
    }
    /*
      **表のセルの中の選択された節**（`table.css` の `:has()` の代わり）。
      節が選ばれている間だけ、そのセルに印を付ける。表が無い画面では何もしない。
    */
    if (root.querySelector('.milkdown-table-block') !== null) {
      for (const cell of root.querySelectorAll<HTMLElement>('.milkdown-table-block th, .milkdown-table-block td')) {
        if (cell.querySelector('.ProseMirror-selectednode') !== null) {
          書く(cell, 'data-has-selected', '')
        } else if (cell.hasAttribute('data-has-selected')) {
          cell.removeAttribute('data-has-selected')
        }
      }
    }
    /*
      **リンクの吹き出しが開いているか**（`toolbar.css` の `:has()` の代わり）。
      開いている間は道具箱を隠す——`:has()` を外したので、ここで印を写す。
    */
    const 器 = root.querySelector<HTMLElement>('.milkdown')
    if (器 !== null) {
      const 開いている =
        root.querySelector('.milkdown-link-preview[data-show="true"], .milkdown-link-edit[data-show="true"]') !== null
      if (開いている) {
        書く(器, 'data-link-open', 'true')
      } else if (器.hasAttribute('data-link-open')) {
        器.removeAttribute('data-link-open')
      }
    }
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
  const observer = new MutationObserver(update)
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
  update()
  return () => {
    observer.disconnect()
    root.removeEventListener('keydown', activate, true)
    cancelAnimationFrame(frame)
  }
}
