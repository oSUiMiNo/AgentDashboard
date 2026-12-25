export interface CommandRisk {
  title: string
  detail: string
}

interface Simple {
  words: string[]
  line: number
  inputs: string[]
}

const TITLE = 'ファイルを消す命令が入っています'
const PREFIXES = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'exec', 'builtin', 'stdbuf', 'setsid', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!'])
const VALUE_FLAGS: Record<string, readonly string[]> = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'],
  env: ['-u', '-C', '-S'],
  nice: ['-n'],
  timeout: ['-s', '-k'],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-a', '-s'],
}
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash'])
const DATABASES = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'duckdb', 'bq', 'clickhouse-client', 'sqlcmd'])
const DROPS = /\b(?:drop|truncate)\s+table\b/i

function lex(source: string): Simple[] {
  const commands: Simple[] = []
  let words: string[] = []
  let word: string | null = null
  let line = 0
  let startLine = 0
  let inputs: string[] = []
  let heredocs: { delimiter: string; strip: boolean; owner: string[] }[] = []
  let pendingInput = false

  const endWord = () => {
    if (word === null) return
    if (pendingInput) {
      inputs.push(word)
      pendingInput = false
    } else {
      if (words.length === 0) startLine = line
      words.push(word)
    }
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) commands.push({ words, line: startLine, inputs })
    words = []
    inputs = []
  }
  const add = (text: string) => {
    word = (word ?? '') + text
  }

  let at = 0
  while (at < source.length) {
    const char = source[at]
    if (char === '\\') {
      const next = source[at + 1]
      if (next === '\n') line += 1
      else if (next !== undefined) add(next)
      at += 2
      continue
    }
    if (char === "'") {
      const end = source.indexOf("'", at + 1)
      const stop = end < 0 ? source.length : end
      const inner = source.slice(at + 1, stop)
      line += inner.split('\n').length - 1
      add(inner)
      at = stop + 1
      continue
    }
    if (char === '"') {
      let inner = ''
      at += 1
      while (at < source.length && source[at] !== '"') {
        if (source[at] === '\\' && at + 1 < source.length) {
          inner += source[at + 1]
          at += 2
          continue
        }
        if (source[at] === '\n') line += 1
        inner += source[at]
        at += 1
      }
      add(inner)
      at += 1
      continue
    }
    if (char === '#' && word === null) {
      const end = source.indexOf('\n', at)
      at = end < 0 ? source.length : end
      continue
    }
    if (char === '<' && source[at + 1] === '<' && source[at + 2] !== '<') {
      endWord()
      const match = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(source.slice(at))
      if (match) {
        const bodies: string[] = []
        heredocs.push({ delimiter: match[2] ?? match[3] ?? match[4], strip: match[1] === '-', owner: bodies })
        inputs = bodies
        at += match[0].length
        continue
      }
    }
    if (char === '<' || char === '>') {
      if (word !== null && /^\d$/.test(word)) word = null
      endWord()
      while (source[at + 1] === '<' || source[at + 1] === '>' || source[at + 1] === '&') at += 1
      at += 1
      while (source[at] === ' ' || source[at] === '\t') at += 1
      const target = /^[^\s;&|<>()]*/.exec(source.slice(at))?.[0] ?? ''
      if (char === '<') pendingInput = false
      at += target.length
      continue
    }
    if (char === '\n') {
      endCommand()
      line += 1
      at += 1
      while (heredocs.length > 0) {
        const doc = heredocs.shift()!
        const body: string[] = []
        while (at < source.length) {
          const end = source.indexOf('\n', at)
          const stop = end < 0 ? source.length : end
          const text = source.slice(at, stop)
          at = stop + 1
          line += 1
          if ((doc.strip ? text.replace(/^\t+/, '') : text) === doc.delimiter) break
          body.push(text)
        }
        doc.owner.push(body.join('\n'))
      }
      continue
    }
    if (char === ';' || char === '&' || char === '|' || char === '(' || char === ')' || char === '`') {
      endCommand()
      at += 1
      continue
    }
    if (char === ' ' || char === '\t') {
      endWord()
      at += 1
      continue
    }
    add(char)
    at += 1
  }
  endCommand()
  return commands
}

function baseName(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1)
}

export function commandHead(words: readonly string[]): { head: string; args: string[] } | null {
  let at = 0
  let prefix: string | null = null
  while (at < words.length) {
    const word = words[at]
    const name = baseName(word)
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word === '{' || word === '}') {
      at += 1
      continue
    }
    if (PREFIXES.has(name) || name === 'timeout' || name === 'xargs') {
      prefix = name
      at += 1
      while (at < words.length && words[at].startsWith('-')) {
        const takesValue = VALUE_FLAGS[name]?.includes(words[at])
        at += takesValue ? 2 : 1
      }
      if (prefix === 'timeout') at += 1
      continue
    }
    return { head: name, args: words.slice(at + 1) }
  }
  return null
}

function subcommand(args: readonly string[], valued: readonly string[]): { name: string; rest: string[] } | null {
  let at = 0
  while (at < args.length && args[at].startsWith('-')) {
    at += valued.includes(args[at]) ? 2 : 1
  }
  return at < args.length ? { name: args[at], rest: args.slice(at + 1) } : null
}

function shortFlag(args: readonly string[], letters: RegExp): boolean {
  return args.some((arg) => /^-[^-]/.test(arg) && letters.test(arg.slice(1)))
}

function destructive(head: string, args: string[]): boolean {
  if (head === 'rm') return shortFlag(args, /[rRf]/) || args.includes('--recursive') || args.includes('--force')
  if (head === 'find') {
    const exec = args.findIndex((arg) => arg === '-exec' || arg === '-execdir')
    return args.includes('-delete') || (exec >= 0 && baseName(args[exec + 1] ?? '') === 'rm')
  }
  if (head === 'git') {
    const sub = subcommand(args, ['-C', '-c', '--git-dir', '--work-tree'])
    if (!sub) return false
    if (sub.name === 'reset') return sub.rest.includes('--hard')
    if (sub.name === 'clean') return !shortFlag(sub.rest, /n/) && !sub.rest.includes('--dry-run')
    if (sub.name === 'push') return shortFlag(sub.rest, /f/) || sub.rest.some((arg) => arg.startsWith('--force'))
    if (sub.name === 'checkout') return sub.rest.includes('--')
    return false
  }
  if (head === 'dd') return args.some((arg) => arg.startsWith('of='))
  if (head === 'mkfs' || head.startsWith('mkfs.')) return true
  if (head === 'truncate' || head === 'shred') return true
  if (head === 'terraform' || head === 'tofu') {
    const sub = subcommand(args, [])
    return sub?.name === 'destroy' || (sub?.name === 'apply' && sub.rest.includes('-destroy'))
  }
  if (head === 'kubectl') return subcommand(args, ['-n', '--namespace', '--context', '--kubeconfig'])?.name === 'delete'
  if (head === 'docker' || head === 'podman') {
    const sub = subcommand(args, ['-H', '--context'])
    if (!sub) return false
    if (args.includes('prune')) return true
    const rest = sub.name === 'container' || sub.name === 'compose' ? subcommand(sub.rest, ['-f', '-p']) : sub
    return rest !== null && (rest.name === 'rm' || rest.name === 'down') && shortFlag(rest.rest, /v/)
  }
  return /^(?:drop|truncate)$/i.test(head) && /^table$/i.test(args[0] ?? '')
}

function riskyLine(source: string, depth: number): number | null {
  for (const command of lex(source)) {
    const parsed = commandHead(command.words)
    if (!parsed) continue
    const { head, args } = parsed
    if (destructive(head, args)) return command.line
    if (DATABASES.has(head) && [...args, ...command.inputs].some((text) => DROPS.test(text))) return command.line
    if (depth > 0 && SHELLS.has(head)) {
      const flag = args.findIndex((arg) => /^-[a-z]*c$/.test(arg))
      const scripts = flag >= 0 ? [args[flag + 1] ?? ''] : command.inputs
      if (scripts.some((script) => riskyLine(script, depth - 1) !== null)) return command.line
    }
  }
  return null
}

export function commandRisk(command: string): CommandRisk | null {
  const source = command.replace(/\r\n?/g, '\n')
  const line = riskyLine(source, 2)
  if (line === null) return null
  return { title: TITLE, detail: (source.split('\n')[line] ?? '').trim() }
}
