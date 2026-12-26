import { NoticePlane } from '@/components/DecisionCard/NoticePlane'
import type { RewindConfirm } from './rewindConfirm'

export function RelayRewindBody({ rewind }: { rewind: RewindConfirm }) {
  return (
    <div data-testid="relay-rewind" className="relay-rewind">
      {rewind.quote !== '' && (
        <div data-testid="relay-quote" data-user-text="" className="decision-plane relay-arg-long">
          {rewind.quote}
        </div>
      )}
      {rewind.when !== null && (
        <p data-testid="relay-when" className="decision-note">
          {rewind.when}
        </p>
      )}
      {rewind.outcomes.map((outcome, index) => (
        <div key={index} className="relay-outcome">
          <p>
            {outcome.text}
            {outcome.stat && <span className="relay-badge">{outcome.stat}</span>}
          </p>
          {outcome.files && (
            <ul data-testid="relay-files" className="relay-files">
              {outcome.files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  )
}

export function RelayRewindWarning({ rewind }: { rewind: RewindConfirm }) {
  return rewind.warning === null ? null : <NoticePlane reason={rewind.warning} autoDenyAt={null} />
}
