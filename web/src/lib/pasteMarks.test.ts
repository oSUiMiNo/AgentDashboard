import { describe, expect, it } from 'vitest'
import { withoutPasteMarks } from './pasteMarks'

const 開く = '<pasted_content id="e5e9">'
const 閉じる = '</pasted_content id="e5e9">'

describe('withoutPasteMarks', () => {
  it('貼り付けの前後に付く目印の行だけを落とし、文と空行は残す', () => {
    expect(withoutPasteMarks(`[Image #1]\n\n${開く}\n1行目\n\n2行目\n${閉じる}`)).toBe('[Image #1]\n\n1行目\n\n2行目')
  })

  it('2つ貼っても、前後に自分の文があっても落とす', () => {
    expect(withoutPasteMarks(`これ見て\n${開く}\nA\n${閉じる}\nあとこれ\n${開く}\nB\n${閉じる}\nよろしく`)).toBe(
      'これ見て\nA\nあとこれ\nB\nよろしく',
    )
  })

  it('長くて途中で切れ、閉じる側が無くても落とす', () => {
    expect(withoutPasteMarks(`${開く}\n長い文…`)).toBe('長い文…')
  })

  it('人が文の中で目印の名前を引用しただけなら触らない', () => {
    const 文 = 'この `<pasted_content id="e5e9">` という行は何？'
    expect(withoutPasteMarks(文)).toBe(文)
  })

  it('文の後ろに続けて書かれた目印は、行が目印だけではないので触らない', () => {
    const 文 = '出てくる行は <pasted_content id="e5e9">\nこれは何？'
    expect(withoutPasteMarks(文)).toBe(文)
  })

  it('目印が無い文は、末尾の空白も含めてそのまま', () => {
    expect(withoutPasteMarks('ただの文 \n')).toBe('ただの文 \n')
  })
})
