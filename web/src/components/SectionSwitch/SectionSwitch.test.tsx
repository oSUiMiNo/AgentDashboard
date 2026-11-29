import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SectionSwitch } from '@/components/SectionSwitch/SectionSwitch'
import type { ProjectKind, ProjectView } from '@/lib/protocol'
import { applyProjectSnapshot, clearProjects } from '@/stores/projects'
import { clearSessions } from '@/stores/sessions'

function frame(id: string, path: string, kind: ProjectKind): ProjectView {
  return { id, host: 'local', path, created_at: 1, position: 0, kind }
}

function show(at: string) {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <SectionSwitch />
      <Routes>
        <Route path="/" element={<p>PJT の一覧に居ます</p>} />
        <Route path="/harness" element={<p>ハーネスの一覧に居ます</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  clearProjects()
  clearSessions()
})

afterEach(() => {
  clearProjects()
  clearSessions()
})

describe('一覧の切り替え', () => {
  it('PJT とハーネスの2つのリンクが、それぞれの件数と並ぶ', () => {
    applyProjectSnapshot([
      frame('a', '/dev/a', 'project'),
      frame('b', '/dev/b', 'project'),
      frame('h', '/home/me/.claude', 'harness'),
    ])

    show('/')

    expect(screen.getByTestId('section-link-project')).toHaveTextContent('PJT2')
    expect(screen.getByTestId('section-link-harness')).toHaveTextContent('ハーネス1')
    expect(screen.getByTestId('section-link-project')).toHaveAttribute('href', '/')
    expect(screen.getByTestId('section-link-harness')).toHaveAttribute('href', '/harness')
  })

  it('いまの一覧の側にだけ aria-current が付く', () => {
    show('/harness')

    expect(screen.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('section-link-project')).not.toHaveAttribute('aria-current')
  })

  it('PJT の一覧では、PJT の側にだけ aria-current が付く', () => {
    show('/')

    expect(screen.getByTestId('section-link-project')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('section-link-harness')).not.toHaveAttribute('aria-current')
  })

  it('押すと一覧の道へ移り、印も移る', async () => {
    show('/')

    await userEvent.click(screen.getByTestId('section-link-harness'))

    expect(screen.getByText('ハーネスの一覧に居ます')).toBeInTheDocument()
    expect(screen.getByTestId('section-link-harness')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('section-link-project')).not.toHaveAttribute('aria-current')
  })

  it('枠が増えると件数が追いつく', () => {
    show('/')
    expect(screen.getByTestId('section-link-harness')).toHaveTextContent('ハーネス0')

    act(() => applyProjectSnapshot([frame('h', '/home/me/.codex', 'harness')]))

    expect(screen.getByTestId('section-link-harness')).toHaveTextContent('ハーネス1')
  })

  it('線・枠・バッジを足していない', () => {
    show('/harness')

    for (const id of ['section-link-project', 'section-link-harness']) {
      const tokens = screen.getByTestId(id).className.split(/\s+/)
      const drawn = tokens.filter(
        (token) =>
          !token.startsWith('focus-visible:') &&
          token !== 'outline-none' &&
          /^(border|ring|outline|shadow|divide)/.test(token),
      )
      expect(drawn).toEqual([])
    }
  })
})
