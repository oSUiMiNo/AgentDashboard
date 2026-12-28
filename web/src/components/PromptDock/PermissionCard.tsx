import { useState } from 'react'
import { CodeSurface, DiffSurface } from '@/components/DecisionCard/CodeSurface'
import { DecisionCard } from '@/components/DecisionCard/DecisionCard'
import { DecisionPair } from '@/components/DecisionCard/DecisionPair'
import { subsBelow, walkPair } from '@/components/DecisionCard/pairWalk'
import { NoticePlane } from '@/components/DecisionCard/NoticePlane'
import { commandRisk } from '@/lib/commandRisk'
import { languageOf } from '@/lib/highlight'
import { requestOpenFile } from '@/lib/openFile'
import { permissionReason } from '@/lib/permissionReason'
import type { PendingPrompt, PromptAnswer } from '@/lib/protocol'
import {
  Refused,
  Waiting,
  cardLabel,
  cursorOf,
  sectionProps,
  useCardKeys,
  type CardProps,
  type Choice,
} from './card'
import { ArgList, ExtraArgs, MessageBox } from './parts'
import {
  argsWithoutHead,
  cardHead,
  diffLinesOf,
  permissionBody,
  suggestionView,
  suggestionsOf,
  type CardHead,
  type PermissionBody,
} from './promptModel'

function Url({ url }: { url: string }) {
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    host = ''
  }
  const at = host ? url.indexOf(host) : -1
  return (
    <p data-testid="prompt-url" className="decision-plane decision-url">
      {at < 0 ? (
        url
      ) : (
        <>
          {url.slice(0, at)}
          <b>{host}</b>
          {url.slice(at + host.length)}
        </>
      )}
    </p>
  )
}

function BodyView({ body, titled }: { body: PermissionBody; titled: boolean }) {
  switch (body.kind) {
    case 'command':
      return (
        <>
          <CodeSurface text={body.command} lang="shell" testId="prompt-command" />
          <ExtraArgs entries={body.extras} />
        </>
      )
    case 'diff':
      return (
        <div data-testid="prompt-diff" className="flex flex-col gap-3">
          {body.edits.map((edit, index) => (
            <div key={index} data-testid="prompt-diff-edit" className="flex flex-col gap-1">
              {body.edits.length > 1 && (
                <p data-testid="prompt-diff-edit-heading" className="decision-note">
                  {index + 1} つ目の編集・全 {body.edits.length} 件
                </p>
              )}
              <DiffSurface lines={diffLinesOf(edit)} lang={languageOf(edit.source.filePath)} />
              {edit.replaceAll && (
                <p data-testid="prompt-diff-replace-all" className="decision-note">
                  同じ文字列をすべて置き換え
                </p>
              )}
            </div>
          ))}
          <ExtraArgs entries={body.extras} />
        </div>
      )
    case 'write':
      return (
        <div data-testid="prompt-write" className="flex flex-col gap-1">
          <p className="decision-note">書き込む全文。同じ名前のファイルがあれば中身は置き換わります</p>
          <CodeSurface text={body.content} lang={languageOf(body.filePath)} testId="prompt-write-content" />
          <ExtraArgs entries={body.extras} />
        </div>
      )
    case 'url':
      return (
        <>
          <Url url={body.url} />
          {body.prompt && <p className="decision-note whitespace-pre-wrap">{body.prompt}</p>}
          <ExtraArgs entries={body.extras} />
        </>
      )
    case 'args':
      return body.entries.length === 0 && titled ? null : <ArgList entries={body.entries} testId="prompt-args" />
    case 'json':
      return <CodeSurface text={body.text} lang="json" testId="prompt-json" />
  }
}

function bodyWithoutHead(prompt: PendingPrompt, head: CardHead): PermissionBody {
  const body = permissionBody(prompt.tool_name, prompt.tool_input)
  return body.kind === 'args' ? { kind: 'args', entries: argsWithoutHead(prompt, head, body.entries) } : body
}

interface Warning {
  reason: { title: string; detail?: string; code?: boolean }
  autoDenyAt: number | null
}

function warningOf(prompt: PendingPrompt, body: PermissionBody): Warning | null {
  const autoDenyAt = prompt.notice?.auto_deny_at ?? null
  const noticed = prompt.notice?.reason ? permissionReason(prompt.notice.reason) : null
  if (noticed) return { reason: noticed, autoDenyAt }
  const risk = body.kind === 'command' ? commandRisk(body.command) : null
  if (risk) return { reason: { ...risk, code: true }, autoDenyAt }
  if (autoDenyAt !== null) return { reason: { title: '端末に確認の窓が出ています' }, autoDenyAt }
  return null
}

export function PermissionCard({ prompt, restore, refusal, gate, onAnswer }: CardProps) {
  const [moved, setMoved] = useState<Choice | null>(null)
  const [reason, setReason] = useState(typeof restore === 'string' ? restore : '')
  const [reasonOpen, setReasonOpen] = useState(typeof restore === 'string')
  const head = cardHead(prompt)
  const body = bodyWithoutHead(prompt, head)
  const warning = warningOf(prompt, permissionBody(prompt.tool_name, prompt.tool_input))
  const choice = moved ?? { side: warning ? 'no' : 'yes', sub: -1 }
  const suggestions = suggestionsOf(prompt)

  const find = (testId: string, at = 0) => panel.current?.querySelectorAll(`[data-testid="${testId}"]`)[at] ?? null
  const answer = (value: PromptAnswer, from: Element | null, draft?: string) => onAnswer(value, head.title, draft, from)
  const deny = (from?: Element) => answer({ kind: 'deny', message: null, interrupt: false }, from ?? find('prompt-deny'))
  const openReason = (by: 'key' | 'pointer') => {
    if (!gate.locked(by)) setReasonOpen(true)
  }
  const denyWithReason = () => {
    const text = reason.trim()
    if (text !== '') answer({ kind: 'deny', message: text, interrupt: false }, find('prompt-deny-reason-send'), text)
  }
  const closeReason = () => {
    setReasonOpen(false)
    panel.current?.focus({ preventScroll: true })
  }
  const allow = (suggestion: number | null, from?: Element) =>
    answer(
      { kind: 'allow', suggestion },
      from ?? (suggestion === null ? find('prompt-allow') : find('prompt-allow-suggestion', suggestion)),
    )

  const activate = ({ side, sub }: Choice) => {
    if (side === 'yes') allow(sub < 0 ? null : sub)
    else if (sub < 0) deny()
    else openReason('key')
  }

  const panel = useCardKeys(prompt, gate, (key) => {
    if (reasonOpen) {
      if (key !== 'esc') return false
      closeReason()
      return true
    }
    if (key === 'enter') {
      activate(choice)
      return true
    }
    if (key === 'esc') {
      deny()
      return true
    }
    const next = walkPair(choice, key, { yes: suggestions.length, no: 1 }, () => subsBelow(panel.current))
    if (!next) return false
    setMoved(next)
    return true
  })

  return (
    <DecisionCard
      testId="prompt-dock"
      label={cardLabel(prompt)}
      icon={head.icon}
      kind={head.kind}
      kindDetail={head.detail.join('・') || undefined}
      title={head.title}
      path={head.path ?? undefined}
      onOpenPath={head.path === null ? undefined : () => requestOpenFile(head.path!)}
      tone={warning ? 'warn' : 'plain'}
      arming={gate.arming}
      held={gate.held}
      aside={(prompt.waiting ?? 0) > 0 ? <Waiting prompt={prompt} /> : undefined}
      sectionProps={sectionProps(prompt, panel)}
      footer={
        reasonOpen ? (
          <>
            <MessageBox
              testId="prompt-deny-reason"
              label="拒否の理由"
              placeholder="Claude へ伝える理由。Ctrl+Enter で送る"
              value={reason}
              onChange={setReason}
              onSubmit={denyWithReason}
              onBack={closeReason}
            />
            <div className="decision-buttons">
              <button
                type="button"
                data-testid="prompt-deny-reason-send"
                data-tone="deny"
                disabled={reason.trim() === ''}
                onClick={denyWithReason}
                className="decision-send"
              >
                拒否する
              </button>
              <button type="button" data-testid="prompt-deny-reason-back" onClick={closeReason} className="decision-back">
                戻る
              </button>
            </div>
          </>
        ) : (
          <DecisionPair
            groupLabel="権限の確認"
            cursor={cursorOf(choice)}
            onFocusSide={(cursor) => setMoved(typeof cursor === 'string' ? { side: cursor, sub: -1 } : cursor)}
            hideEsc={prompt.subagent === true}
            yes={{
              label: '許可',
              testId: 'prompt-allow',
              onDecide: (from) => allow(null, from),
              subs: suggestions.map((suggestion, index) => {
                const view = suggestionView(suggestion)
                return {
                  icon: 'loop',
                  label: view.label,
                  code: view.code ?? undefined,
                  tail: view.tail ?? undefined,
                  testId: 'prompt-allow-suggestion',
                  onDecide: (from?: Element) => allow(index, from),
                }
              }),
            }}
            no={{
              label: '拒否',
              tone: 'deny',
              testId: 'prompt-deny',
              onDecide: deny,
              subs: [{ icon: 'pen', label: '理由をつけて拒否', testId: 'prompt-deny-reason-toggle', onDecide: () => openReason('pointer') }],
            }}
          />
        )
      }
    >
      <Refused refusal={refusal} />
      {warning && <NoticePlane reason={warning.reason} autoDenyAt={warning.autoDenyAt} />}
      <BodyView body={body} titled={head.shown !== null} />
    </DecisionCard>
  )
}
