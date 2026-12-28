import type { Element, Root, RootContent } from 'hast'

export const STARTS_WITH_BRACKET = /^\s*[「『（【［〈《〔｛〘〖]/u
export const LEAD = /^(\s*)([「『（【［〈《〔｛〘〖])/u
export const LEAD_BRACKET_MARK = 'data-lead-bracket'
const NEEDED = 'data-lead-marks'
const SKIP =
  'svg, textarea, [contenteditable="true"], .composer-inline-mirror, pre, code, kbd, samp, .font-mono, .xterm, .cm-editor, .md-source-text, .decision-path, .decision-code, .decision-kbd, .decision-kv dt, .decision-url, .record-fields, .diff, .diff-preview-lines, .prompt-shortcut, .relay-mono, .relay-files'

export function needsLeadBracketMarks(): boolean {
  return document.documentElement.hasAttribute(NEEDED)
}

function bracketStaysWide(root: HTMLElement): boolean {
  const line = document.createElement('div')
  line.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font-size:100px'
  const bracket = document.createElement('span')
  bracket.textContent = '「'
  line.append(bracket, '国')
  root.append(line)
  const { width } = bracket.getBoundingClientRect()
  line.remove()
  return width > 75
}

function lineOwner(text: Text): HTMLElement | null {
  let node: Node = text
  for (;;) {
    for (let before = node.previousSibling; before !== null; before = before.previousSibling) {
      if (before.nodeType === Node.ELEMENT_NODE || before.textContent?.trim()) {
        return null
      }
    }
    const parent = node.parentElement
    if (parent === null) {
      return null
    }
    const { display } = getComputedStyle(parent)
    if (display !== 'inline' && display !== 'contents') {
      return parent
    }
    node = parent
  }
}

function markText(text: Text): void {
  const parent = text.parentElement
  if (parent === null) {
    return
  }
  const starts = STARTS_WITH_BRACKET.test(text.data)
  if ((!starts && parent.closest(`[${LEAD_BRACKET_MARK}]`) === null) || parent.closest(SKIP) !== null) {
    return
  }
  lineOwner(text)?.toggleAttribute(LEAD_BRACKET_MARK, starts)
}

function markWithin(node: Node): void {
  if (node.nodeType === Node.TEXT_NODE) {
    markText(node as Text)
    return
  }
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    markText(walker.currentNode as Text)
  }
}

export function watchLeadBrackets(root: HTMLElement): () => void {
  markWithin(root)
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') {
        markWithin(record.target)
      } else {
        record.addedNodes.forEach(markWithin)
      }
    }
  })
  observer.observe(root, { childList: true, characterData: true, subtree: true })
  return () => observer.disconnect()
}

export function installLeadBrackets(root: HTMLElement): void {
  if (bracketStaysWide(root)) {
    document.documentElement.setAttribute(NEEDED, '')
    watchLeadBrackets(root)
  }
}

export function rehypeLeadBrackets() {
  return (tree: Root): void => {
    if (needsLeadBracketMarks()) {
      wrapAfterBreaks(tree)
    }
  }
}

const INLINE_TAGS = new Set(['a', 'b', 'del', 'em', 'i', 'mark', 's', 'span', 'strong', 'sub', 'sup', 'u'])

function wrapAfterBreaks(node: Root | Element, broke = false): boolean {
  const next: RootContent[] = []
  for (const child of node.children as RootContent[]) {
    if (child.type === 'text') {
      const lead = broke ? LEAD.exec(child.value) : null
      if (lead) {
        next.push(
          {
            type: 'element',
            tagName: 'span',
            properties: { className: ['lead-bracket'] },
            children: [{ type: 'text', value: lead[2] }],
          },
          { ...child, value: child.value.slice(lead[0].length) },
        )
        broke = false
        continue
      }
      broke = broke && child.value.trim() === ''
    } else if (child.type === 'element') {
      if (child.tagName === 'br') {
        broke = true
      } else if (INLINE_TAGS.has(child.tagName)) {
        broke = wrapAfterBreaks(child, broke)
      } else {
        if (child.tagName !== 'pre' && child.tagName !== 'code') {
          wrapAfterBreaks(child)
        }
        broke = false
      }
    }
    next.push(child)
  }
  ;(node as { children: RootContent[] }).children = next
  return broke
}
