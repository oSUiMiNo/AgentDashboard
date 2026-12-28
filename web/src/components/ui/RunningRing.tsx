export function RunningRing({ className = '' }: { className?: string }) {
  return <span aria-hidden data-testid="running-ring" className={`running-ring ${className}`} />
}
