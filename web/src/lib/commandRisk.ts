export interface CommandRisk {
  title: string
  detail: string
}

interface Simple {
  words: string[]
  line: number
  inputs: string[]
  torn: boolean
}

const DELETES = 'ファイルを消す命令が入っています'
const LOST = '元に戻せない命令が入っています'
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
const SSH_VALUE_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w', '-B', '-P'])
const COMPOSE_VALUE_FLAGS = ['-f', '-p', '--file', '--project-name', '--profile', '--env-file', '--project-directory']
const EXEC_VALUE_FLAGS = ['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys', '--index']
const PRUNABLE = new Set(['system', 'image', 'container', 'volume', 'network', 'builder'])
const DROPS = /\b(?:drop\s+(?:table|database|schema)\b|truncate\s+(?:table\s+)?["`[\w])/i
const NAME = /^[\p{L}\p{N}_.+@-][\p{L}\p{N}_.+@ -]*$/u
const KEYWORDS = new Set(['for', 'case', 'select', 'function'])

function lex(source: string): { commands: Simple[]; quoted: Simple[] } {
  const commands: Simple[] = []
  const quoted: Simple[] = []
  let line = 0

  const read = (from: number, closer: ')' | '`' | null, into: Simple[]): number => {
    let words: string[] = []
    let word: string | null = null
    let startLine = line
    let inputs: string[] = []
    let heredocs: { delimiter: string; strip: boolean; owner: string[] }[] = []
    let pendingInput = false
    let depth = 0
    let torn = false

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
      if (words.length > 0) into.push({ words, line: startLine, inputs, torn })
      words = []
      inputs = []
      torn = false
    }
    const add = (text: string) => {
      word = (word ?? '') + text
    }

    let at = from
    while (at < source.length) {
      const char = source[at]
      if (depth === 0 && char === closer) break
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
        if (end < 0) torn = true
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
            if (source[at + 1] === '\n') line += 1
            else inner += source[at + 1]
            at += 2
            continue
          }
          const substitution = source[at] === '`' ? '`' : source[at] === '$' && source[at + 1] === '(' ? ')' : null
          if (substitution !== null) {
            const open = substitution === '`' ? 1 : 2
            const end = read(at + open, substitution, quoted)
            inner += source.slice(at, end + 1)
            at = end + 1
            continue
          }
          if (source[at] === '\n') line += 1
          inner += source[at]
          at += 1
        }
        if (at >= source.length) torn = true
        add(inner)
        at += 1
        continue
      }
      if (char === '#' && word === null) {
        const end = source.indexOf('\n', at)
        at = end < 0 ? source.length : end
        continue
      }
      if (char === '<' && source[at + 1] === '<') {
        if (source[at + 2] === '<') {
          endWord()
          pendingInput = true
          at += 3
          continue
        }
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
        const target = /^[^\s;&|<>()`]*/.exec(source.slice(at))?.[0] ?? ''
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
            const bare = doc.strip ? text.replace(/^\t+/, '') : text
            if (closer === ')' && bare.startsWith(`${doc.delimiter})`)) {
              at += text.length - bare.length + doc.delimiter.length
              break
            }
            at = stop + 1
            line += 1
            if (bare === doc.delimiter) break
            body.push(text)
          }
          doc.owner.push(body.join('\n'))
        }
        continue
      }
      if (char === ';' || char === '&' || char === '|' || char === '(' || char === ')' || char === '`') {
        if (char === '(') depth += 1
        if (char === ')') depth -= 1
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
    return at
  }

  read(0, null, commands)
  return { commands, quoted }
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

function operands(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-'))
}

function restores(rest: readonly string[]): boolean {
  const staged = rest.includes('--staged') || shortFlag(rest, /S/)
  const worktree = rest.includes('--worktree') || shortFlag(rest, /W/)
  if (staged && !worktree) return false
  return subcommand(rest, ['-s', '--source']) !== null || rest.includes('--')
}

type Loss = 'deletes' | 'lost' | null

function lossOfGit(args: readonly string[]): Loss {
  const sub = subcommand(args, ['-C', '-c', '--git-dir', '--work-tree'])
  if (!sub) return null
  const { name, rest } = sub
  if (name === 'clean') return !shortFlag(rest, /n/) && !rest.includes('--dry-run') ? 'deletes' : null
  const lost =
    (name === 'reset' && rest.includes('--hard')) ||
    (name === 'push' &&
      (shortFlag(rest, /[fd]/) ||
        rest.some((arg) => arg.startsWith('--force') || arg === '--delete' || /^\+|^:./.test(arg)))) ||
    (name === 'checkout' &&
      (rest.includes('--') || rest.includes('.') || rest.includes('--force') || shortFlag(rest, /f/))) ||
    (name === 'restore' && restores(rest)) ||
    (name === 'branch' &&
      (shortFlag(rest, /D/) ||
        ((rest.includes('--delete') || shortFlag(rest, /d/)) && (rest.includes('--force') || shortFlag(rest, /f/))))) ||
    (name === 'stash' && (rest[0] === 'drop' || rest[0] === 'clear'))
  return lost ? 'lost' : null
}

function dockerCommand(args: readonly string[]): { name: string; rest: string[] } | null {
  const sub = subcommand(args, ['-H', '--context'])
  if (sub?.name === 'compose') return subcommand(sub.rest, COMPOSE_VALUE_FLAGS)
  return sub?.name === 'container' ? subcommand(sub.rest, []) : sub
}

function lossOfDocker(args: readonly string[]): Loss {
  const sub = subcommand(args, ['-H', '--context'])
  if (!sub) return null
  const verb = subcommand(sub.rest, [])?.name
  if (PRUNABLE.has(sub.name) && verb === 'prune') return 'lost'
  if (sub.name === 'volume') return verb === 'rm' || verb === 'remove' ? 'lost' : null
  const rest = dockerCommand(args)
  return rest !== null &&
    (rest.name === 'rm' || rest.name === 'down') &&
    (shortFlag(rest.rest, /v/) || rest.rest.includes('--volumes'))
    ? 'lost'
    : null
}

function execInner(args: readonly string[]): string[] | null {
  const sub = dockerCommand(args)
  if (sub?.name !== 'exec') return null
  return subcommand(sub.rest, EXEC_VALUE_FLAGS)?.rest ?? null
}

function lossOf(head: string, args: string[], words: readonly string[]): Loss {
  if (args.includes('--help') || args.includes('--version')) return null
  if (head === 'rm' || head === 'rmdir') {
    if (words.some((word, index) => word === 'command' && /^-[vV]$/.test(words[index + 1] ?? ''))) return null
    return operands(args).length > 0 || words.some((word) => baseName(word) === 'xargs') ? 'deletes' : null
  }
  if (head === 'find') {
    const exec = args.findIndex((arg) => arg === '-exec' || arg === '-execdir')
    const runs = exec >= 0 && ['rm', 'rmdir'].includes(baseName(args[exec + 1] ?? ''))
    return args.includes('-delete') || runs ? 'deletes' : null
  }
  if (head === 'shred') return shortFlag(args, /u/) || args.some((arg) => arg.startsWith('--remove')) ? 'deletes' : 'lost'
  if (head === 'aws') {
    const service = subcommand(args, ['--profile', '--region', '--endpoint-url', '--output', '--ca-bundle', '--query', '--color'])
    if (service?.name !== 's3' || args.includes('--dryrun')) return null
    const verb = subcommand(service.rest, [])?.name
    return verb === 'rm' || verb === 'rb' ? 'deletes' : null
  }
  if (head === 'git') return lossOfGit(args)
  if (head === 'gh') return args[0] === 'repo' && args[1] === 'delete' ? 'lost' : null
  if (head === 'dd') return args.some((arg) => arg.startsWith('of=')) ? 'lost' : null
  if (head === 'mkfs' || head.startsWith('mkfs.') || head === 'truncate') return 'lost'
  if (head === 'terraform' || head === 'tofu') {
    const sub = subcommand(args, [])
    return sub?.name === 'destroy' || (sub?.name === 'apply' && sub.rest.includes('-destroy')) ? 'lost' : null
  }
  if (head === 'kubectl') {
    return subcommand(args, ['-n', '--namespace', '--context', '--kubeconfig'])?.name === 'delete' ? 'lost' : null
  }
  if (head === 'docker' || head === 'podman') return lossOfDocker(args)
  if (head === 'rsync') {
    const dry = shortFlag(args, /n/) || args.includes('--dry-run')
    return !dry && args.some((arg) => arg === '--del' || arg === '--delete' || arg.startsWith('--delete-')) ? 'deletes' : null
  }
  return /^(?:drop|truncate)$/i.test(head) && /^table$/i.test(args[0] ?? '') ? 'lost' : null
}

function remoteScripts(args: readonly string[], inputs: readonly string[]): string[] {
  let at = 0
  while (at < args.length && args[at].startsWith('-')) at += SSH_VALUE_FLAGS.has(args[at]) ? 2 : 1
  const remote = args.slice(at + 1)
  const reads = remote.length === 0 || SHELLS.has(baseName(remote[0]))
  return [remote.join(' '), ...(reads ? inputs : [])]
}

function lossOfCommand(words: readonly string[], inputs: readonly string[], depth: number): Loss {
  const parsed = commandHead(words)
  if (!parsed) return null
  const { head, args } = parsed
  const loss = lossOf(head, args, words)
  if (loss) return loss
  if (DATABASES.has(head) && [...args, ...inputs].some((text) => DROPS.test(text))) return 'lost'
  const inner = head === 'docker' || head === 'podman' ? execInner(args) : null
  if (inner) return lossOfCommand(inner, inputs, depth)
  if (depth <= 0) return null
  let scripts: readonly string[] = []
  if (SHELLS.has(head)) {
    const flag = args.findIndex((arg) => /^-[a-z]*c$/.test(arg))
    scripts = flag >= 0 ? [args[flag + 1] ?? ''] : inputs
  } else if (head === 'ssh') {
    scripts = remoteScripts(args, inputs)
  }
  for (const script of scripts) {
    const found = riskOf(script, depth - 1)
    if (found) return found.loss
  }
  return null
}

function riskOf(source: string, depth: number): { line: number; loss: Exclude<Loss, null> } | null {
  const { commands, quoted } = lex(source)
  for (const command of [...commands, ...quoted].sort((a, b) => a.line - b.line)) {
    const loss = lossOfCommand(command.words, command.inputs, depth)
    if (loss) return { line: command.line, loss }
  }
  return null
}

export function commandName(command: string): string | null {
  const first = lex(command.replace(/\r\n?/g, '\n')).commands[0]
  if (!first) return null
  const head = commandHead(first.words)?.head
  if (!head || KEYWORDS.has(head)) return null
  if (first.torn && head === baseName(first.words[first.words.length - 1])) return null
  return NAME.test(head) ? head : null
}

export function commandRisk(command: string): CommandRisk | null {
  const source = command.replace(/\r\n?/g, '\n')
  const risk = riskOf(source, 2)
  if (risk === null) return null
  return {
    title: risk.loss === 'deletes' ? DELETES : LOST,
    detail: (source.split('\n')[risk.line] ?? '').trim(),
  }
}
