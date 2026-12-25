export interface PermissionReason {
  title: string
  detail?: string
}

const UNSURE: PermissionReason = {
  title: 'ファイルを消す命令が混ざっていないか、確かめきれません',
  detail: '読んで分からなければ、拒否してください',
}

const TARGETED = /dangerous\s+rm(?:dir)?\s+operation\s+on\s+(.+)/iu
const UNSURE_WORDS = [
  /can(?:'|’)?t\s+rule\s+out\s+a\s+dangerous\s+removal/iu,
  /checked\s+for\s+dangerous\s+rm(?:dir)?\s+operations/iu,
  /dangerous\s+rm(?:dir)?\s+operation\s+not\s+ruled\s+out/iu,
]
const UNKNOWN_TITLE = 'Claude Code からの注意'
const LATE = /^contains\s+(?:simple_)?(?:command\s+substitution|expansion|variable\s+expansion|process\s+substitution)\.?$/iu
const CLOSING = /\s*(?:\.\s+(?:This|It|Claude)\b.*|\.)$/u

function targetOf(rest: string): string {
  const named = /^[^:]*:\s*(.+)$/u.exec(rest)
  return (named ? named[1] : rest).replace(CLOSING, '').replace(/^(['"`])(.*)\1$/u, '$2')
}

export function permissionReason(lines: string[]): PermissionReason | null {
  const rows = lines.map((line) => line.trim()).filter((line) => line !== '')
  if (rows.length === 0) return null
  const whole = rows.join(' ')
  const targeted = TARGETED.exec(whole)
  if (targeted) return { title: '消すと戻せない場所を消そうとしています', detail: targetOf(targeted[1]) }
  if (UNSURE_WORDS.some((words) => words.test(whole))) return { ...UNSURE }
  if (LATE.test(whole)) return { title: '流すまで中身が決まらない部分があります', detail: '命令の中の $ や ( ) の所を確かめてください' }
  return { title: UNKNOWN_TITLE, detail: whole }
}
