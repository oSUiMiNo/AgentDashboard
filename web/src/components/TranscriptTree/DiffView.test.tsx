import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { toDiffSource } from '@/lib/diff'
import { DiffView } from './DiffView'

describe('DiffView', () => {
  it('離れた2つのかたまりは、色付けが終わっても、どちらも自分の中身のまま出る', async () => {
    const source = toDiffSource({
      filePath: '/a.ts',
      originalFile: 'x',
      structuredPatch: [
        { oldStart: 5, oldLines: 1, newStart: 5, newLines: 1, lines: ['-const first = 1', '+const first = 2'] },
        { oldStart: 80, oldLines: 1, newStart: 80, newLines: 1, lines: ['-updateA()', '+updateB()'] },
      ],
    })
    expect(source).not.toBeNull()
    if (source === null) {
      return
    }
    render(<DiffView diff={source} />)
    const view = screen.getByTestId('diff-view')
    expect(view.textContent).toContain('updateB()')
    await waitFor(() => expect(view.getAttribute('data-highlighted')).toBe('true'))
    expect(view.textContent).toContain('const first = 2')
    expect(view.textContent).toContain('updateA()')
    expect(view.textContent).toContain('updateB()')
  })
})
