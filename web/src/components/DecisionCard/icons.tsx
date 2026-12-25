import type { ReactNode, SVGProps } from 'react'

export type DecisionIcon = 'command' | 'file' | 'web' | 'search' | 'plug' | 'tool' | 'question' | 'plan' | 'list'

export type MarkIcon = 'ok' | 'no' | 'loop' | 'pen' | 'check'

const PATHS: Record<DecisionIcon | MarkIcon, ReactNode> = {
  command: <><path d="m5 7 5 5-5 5" /><path d="M12.5 17H19" /></>,
  file: <><path d="M13.5 3.5H6.5v17h11V7.5z" /><path d="M9.5 14.5l1.8 1.8 3.4-3.8" /></>,
  web: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></>,
  plug: <path d="M9 4v5M15 4v5M6.5 9h11v3a5.5 5.5 0 0 1-11 0zM12 17.5V21" />,
  tool: <path d="M14.5 5.5a4 4 0 0 0-5 5L4 16l4 4 5.5-5.5a4 4 0 0 0 5-5l-2.8 2.8-3.2-.8-.8-3.2z" />,
  question: <><path d="M9 9.3a3.1 3.1 0 1 1 4.6 2.7c-1 .6-1.6 1.1-1.6 2.3" /><path d="M12 17.6v.1" /></>,
  plan: <><path d="M9 6h10M9 12h10M9 18h10" /><path d="M4.5 6h.1M4.5 12h.1M4.5 18h.1" /></>,
  list: <><path d="M5 7l3 3-3 3" /><path d="M12 7h7M12 12h7M12 17h7" /></>,
  ok: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  no: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  loop: <><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5" /><path d="M20 4v4.5h-4.5" /><path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.5" /><path d="M4 20v-4.5h4.5" /></>,
  pen: <path d="M4 20l1-4L16 5l3 3L8 19z" />,
}

export function Glyph({ name, width = 2.3, ...rest }: { name: DecisionIcon | MarkIcon; width?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...rest}
    >
      {PATHS[name]}
    </svg>
  )
}

export function Spinner() {
  return (
    <svg className="decision-spin" viewBox="0 0 24 24" fill="none" strokeWidth={3} strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="9" className="decision-spin-track" />
      <path d="M12 3a9 9 0 0 1 9 9" className="decision-spin-head" />
    </svg>
  )
}
