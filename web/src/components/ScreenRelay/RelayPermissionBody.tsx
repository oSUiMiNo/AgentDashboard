import { useState } from 'react'
import { CodeSurface, DiffSurface } from '@/components/DecisionCard/CodeSurface'
import { NoticePlane } from '@/components/DecisionCard/NoticePlane'
import { languageOf } from '@/lib/highlight'
import { permissionReason } from '@/lib/permissionReason'
import type { RelayArg, RelayDecision } from '@/lib/relayPermission'

function useDeadline(seconds: number | null): number | null {
  const [held, setHeld] = useState<{ seconds: number; at: number } | null>(null)
  if (seconds !== null && held?.seconds !== seconds) {
    setHeld({ seconds, at: Date.now() + seconds * 1000 })
  }
  return seconds === null || held === null ? null : held.at
}

function Pairs({ pairs }: { pairs: [string, string][] }) {
  const url = pairs.find(([key]) => key === 'url')?.[1]
  const rest = pairs.filter(([key]) => key !== 'url')
  const host = url === undefined ? null : /^(\w+:\/\/)?([^/]+)(.*)$/u.exec(url)
  return (
    <div className="decision-plane">
      {host && (
        <p className="decision-url">
          {host[1]}
          <b>{host[2]}</b>
          {host[3]}
        </p>
      )}
      {rest.length > 0 && (
        <dl className="decision-kv">
          {rest.map(([key, value]) => (
            <div key={key} className="contents">
              <dt>{key === 'prompt' ? '聞くこと' : key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

function Args({ args }: { args: RelayArg[] }) {
  return (
    <div className="decision-plane">
      <dl data-testid="relay-args" className="decision-kv">
        {args.map(({ name, value, long }) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd>
              {long ? (
                <div data-testid="relay-arg-long" className="relay-arg-long">
                  {value}
                </div>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

export function RelayPermissionBody({ permission }: { permission: RelayDecision }) {
  const autoDenyAt = useDeadline(permission.autoDenySeconds)
  const known = permissionReason(permission.reason)
  const reason = known ?? (autoDenyAt !== null ? { title: '答えないと、自動で拒否されます' } : null)
  const { body } = permission
  return (
    <>
      {reason && <NoticePlane reason={reason} autoDenyAt={autoDenyAt} />}
      {permission.hiddenLines > 0 && (
        <p className="decision-note">長いため、{permission.hiddenLines}行はここに出ていません</p>
      )}
      {body?.kind === 'code' && <CodeSurface text={body.text} lang={body.lang} testId="relay-command" />}
      {body?.kind === 'diff' && (
        <DiffSurface lines={body.lines} lang={languageOf(permission.heading ?? '')} testId="relay-diff" />
      )}
      {body?.kind === 'pairs' && <Pairs pairs={body.pairs} />}
      {body?.kind === 'args' && <Args args={body.args} />}
      {body?.kind === 'text' && (
        <p data-testid="relay-text" className="decision-plane relay-arg-long">
          {body.text}
        </p>
      )}
      {permission.about && (
        <details data-testid="relay-about" className="shrink-0">
          <summary className="decision-note cursor-pointer">この道具の説明</summary>
          <p className="decision-note relay-arg-long">{permission.about}</p>
        </details>
      )}
    </>
  )
}
