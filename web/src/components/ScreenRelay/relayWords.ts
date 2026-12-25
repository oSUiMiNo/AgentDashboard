import type { DecisionIcon } from '@/components/DecisionCard/DecisionCard'
import { splitName } from '@/components/DecisionCard/splitName'
import type { RelayDecision } from '@/lib/relayPermission'
import type { ParsedRelay } from '@/lib/relayScreen'

export const RELAY_TITLE = 'ターミナルが選択を待っています'
const KIND = 'ターミナルの選択'

export type Special = 'trust' | 'bypass' | 'teach' | null

export interface WindowHead {
  icon: DecisionIcon
  kind: string
  kindDetail?: string
  title: string
  path?: string
  warn: boolean
  special: Special
  known: boolean
  intro: string[] | null
  url?: string
}

const TITLES: [RegExp, string][] = [
  [/^Select model$/u, 'モデルを選ぶ'],
  [/^Effort$/u, '考える深さを選ぶ'],
  [/^Theme$/u, '見た目のテーマを選ぶ'],
  [/^Resume session\b/u, '再開する会話を選ぶ'],
  [/^Permissions$/u, '許可のきまり'],
  [/^MCP servers$/u, 'MCP サーバー'],
  [/^Memory$/u, '覚えておく指示'],
  [/^(Settings|Config)$/u, '設定'],
  [/^Background\b/u, '裏で動いている作業'],
  [/^Rewind$/u, '巻き戻す地点を選ぶ'],
  [/^Hooks$/u, 'フックの一覧'],
  [/^Skills$/u, 'スキルの一覧'],
  [/^Plugins$/u, 'プラグイン'],
  [/^Claude in Chrome$/u, 'Chrome とのつなぎ'],
  [/^Add directory to workspace$/u, '作業フォルダを足す'],
  [/^Export conversation$/u, '会話を書き出す'],
  [/^Fast mode$/u, '速く答えるモード'],
  [/^Sandbox$/u, '命令を囲いの中で動かす'],
  [/^Dynamic workflows$/u, 'ワークフロー'],
  [/^Help$/u, '使い方'],
  [/^Get the Claude app on your phone$/u, 'スマホに Claude を入れる'],
]

const OPTIONS: Record<string, string> = {
  Yes: 'はい',
  No: 'いいえ',
  'No, exit': 'やめて終わる',
  'Yes, I accept': '承知して進む',
  'Yes, I trust this folder': '信用して進む',
  'Not now': '今はしない',
  "Don't show again": '今後は聞かない',
  '(current)': 'いまの状態',
  'Type something.': '自分で書く',
  'Chat about this': 'この件について話す',
  'Restore code and conversation': '会話とファイルを戻す',
  'Restore conversation': '会話だけを戻す',
  'Restore code': 'ファイルだけを戻す',
  'Summarize from here': 'ここから先を要約する',
  'Never mind': 'やめる',
  'Auto (match terminal)': 'Auto（端末に合わせる）',
}

const TEXTS: Record<string, string> = {
  'Choose the text style that looks best with your terminal': '端末で読みやすい配色を選びます',
  'Your pick is the default for new sessions. For other models, use --model.':
    '選んだモデルは、新しい会話の既定になります。ほかのモデルは --model で指定します',
  'The default effort for this model': 'このモデルの既定の深さです',
  "Claude Code won't ask to use these tools. Rules off in auto mode are hidden.":
    'ここにある道具は、確かめずに使います。自動モードで効かないきまりは出していません',
  "Claude Code won't ask before using allowed tools.": 'ここにある道具は、確かめずに使います',
  'Claude Code will always ask for confirmation before using these tools.': 'ここにある道具は、使う前に毎回聞きます',
  'Claude Code will always reject requests to use denied tools.': 'ここにある道具は、いつも断ります',
  'This menu is read-only. To add or change a hook, edit settings.json or ask Claude. Learn more':
    '見るだけの画面です。足す・変えるときは、settings.json を直すか Claude に頼みます',
  'for every project on this computer that has no setting of its own': 'この PC の、自分の設定を持たない PJT の全部に効きます',
  'before tool execution': '道具を使う前',
  'after tool execution': '道具を使った後',
  'when notifications are sent': '通知を出すとき',
  'when the user submits a prompt': '指示を送ったとき',
  'when a new session is started': '会話が始まったとき',
  'Select any you wish to enable.': '使う物を選んでください',
  'MCP servers may execute code or access system resources. All tool calls require approval. Learn more in the MCP documentation.':
    'MCP サーバーは、コードを実行したり、この PC の中身に触れたりします。道具を使うたびに許可を聞きます',
  'Restore the code and/or conversation to the point before…': '選んだ発言より前の状態に戻します',
  'Claude Code will be able to read files in this directory and make edits when auto-accept edits is on.':
    'Claude が、足したフォルダのファイルを読めるようになります。編集を自動で受け入れる設定なら、書き換えもします',
  'Directory path': 'フォルダの場所',
  'Let Claude use your Chrome browser: open sites, fill forms, take screenshots, and read console logs and network requests.':
    'Claude が Chrome を使えるようになります。ページを開く、欄に書く、画面を撮る、開発者ツールの記録を読む、ができます',
  'For one session, start with claude --chrome or claude --no-chrome. Claude Code asks before Claude acts on a site, unless your permission mode or a rule in /permissions answers for you.':
    '1回だけ変えるなら、claude --chrome か claude --no-chrome で始めます。ページを操作する前には、許可のきまりで決まっている物を除いて、毎回聞きます',
  'not enabled in this session': 'この会話では使っていません',
  'enabled in this session': 'この会話で使っています',
  'not detected': '見つかりません',
  'Install Chrome extension': 'Chrome の拡張機能を入れる',
  'Manage permissions': '許可を変える',
  'Reconnect extension': 'つなぎ直す',
  'Turn on by default': 'いつも使う',
  'Turn off by default': 'いつもは使わない',
  'needs extension': '拡張機能が要る',
  'Scan the QR code, or visit claude.ai/mobile': 'スマホのカメラで読むか、claude.ai/mobile を開きます',
  'Sandbox commands, with auto-allow': '囲いの中で、聞かずに動かす',
  'Sandbox commands, with regular permissions': '囲いの中で、いつもどおり聞く',
  'No sandbox': '囲いを使わない',
  'Auto-allow mode: Commands will try to run in the sandbox automatically, and attempts to run outside of the sandbox fallback to regular permissions. Explicit ask/deny rules are always respected.':
    '「聞かずに動かす」でも、囲いの外で動かす命令は、いつもどおり聞きます。自分で決めた「聞く」「断る」のきまりは、いつも効きます',
  'No dynamic workflows yet': 'まだありません',
  'Ask Claude to run a workflow and it shows here': 'Claude にワークフローを頼むと、ここに出ます',
  '\u2139 Fast mode requires usage credits · /usage-credits to turn them on':
    '使うには、追加で払う枠（usage credits）が要ります。/usage-credits で入れます',
  'Copy to clipboard': 'クリップボードへ写す',
  'Save to file': 'ファイルに保存する',
  'Copy the conversation to your system clipboard': 'Claude が動いている PC のクリップボードへ入れます',
  'Save the conversation to a file in the current directory': '今の作業フォルダへ置きます',
  'No tasks currently running': '動いている作業はありません',
  'Add a new rule…': 'きまりを足す…',
  'Open auto-memory folder': '自動メモリのフォルダを開く',
  'type to search': '打って探す',
  'Search settings…': '打って設定を探す',
  'Search skills…': '打ってスキルを探す',
  'Search plugins…': '打ってプラグインを探す',
  'Plugin skills are managed via /plugin': 'プラグインのスキルは /plugin で変えます',
  'needs sign-in': 'サインインが要る',
  'agent-only': 'エージェント専用',
  'No code changes': 'コードの変更なし',
  'Code changes unknown': 'コードの変更は不明',
  'Plugin MCPs (/plugin to manage)': 'プラグインの MCP、/plugin で管理',
  '\u26A0 No code restore': '\u26A0 コードは戻せません',
  'Agent MCPs': 'エージェントの MCP',
}

const PATTERNS: [RegExp, string][] = [
  [/\s*\(ctrl\+[a-z] to [^)]*\)/giu, ''],
  [/^Syntax theme:\s*/u, '配色：'],
  [/\b(\d+) seconds? ago\b/u, '$1秒前'],
  [/\b(\d+) minutes? ago\b/u, '$1分前'],
  [/\b(\d+) hours? ago\b/u, '$1時間前'],
  [/\b(\d+) days? ago\b/u, '$1日前'],
  [/\b(\d+) weeks? ago\b/u, '$1週間前'],
  [/\b(\d+) months? ago\b/u, '$1か月前'],
  [/^Learn more:\s*/u, 'くわしく：'],
  [
    /^High-speed mode for (.+?)\. Draws from usage credits at a higher rate\. Separate rate limits apply\.$/u,
    '$1 が速く答えます。追加で払う枠を、ふだんより多く使います',
  ],
  [/^(\d+) files? changed\b/u, '$1ファイル'],
  [/\+(\d+) -(\d+)\b/u, '+$1 −$2'],
  [/^User MCPs(?: \((.+)\))?$/u, '自分の MCP　$1'],
  [/^Saved in (\S+)$/u, '$1 に保存'],
  [/^Checked in at (\S+)$/u, '$1 に保存'],
  [/^(\d+) hooks? on (\d+) events?$/u, 'フック $1個、きっかけ $2種類'],
  [/^(\d+) servers$/u, '$1個'],
  [/^(\d+) skills$/u, 'スキル $1個'],
  [/~([\d.]+[kKM]?) tokens\b/u, '約$1トークン'],
  [/^claude\.ai sync\b/u, 'claude.ai と同期'],
  [/^locked by plugin\b/u, 'プラグインが管理'],
  [/([\d.]+[KM]?) installs$/u, '入れた人 $1'],
  [/^(\d+) tools$/u, '道具 $1個'],
  [/^Earlier in this session \((\d+)\)$/u, 'この会話の前の作業 $1件'],
]

export function wordsOf(text: string): string {
  if (Object.hasOwn(TEXTS, text)) return TEXTS[text]
  return PATTERNS.reduce((said, [pattern, to]) => said.replace(pattern, to), text)
}

const PAIR_NAMES: Record<string, string> = {
  Status: 'いまの状態',
  Extension: '拡張機能',
  'By default': 'いつも使うか',
}

const PAIR_VALUES: Record<string, string> = { on: 'はい', off: 'いいえ' }

export function pairNameOf(name: string): string {
  return Object.hasOwn(PAIR_NAMES, name) ? PAIR_NAMES[name] : name
}

export function pairValueOf(name: string, value: string): string {
  return name === 'By default' && Object.hasOwn(PAIR_VALUES, value) ? PAIR_VALUES[value] : wordsOf(value)
}

export function optionWordsOf(name: string, special: Special): string {
  if (special === 'teach' && name === 'Yes') return '教える'
  return Object.hasOwn(OPTIONS, name) ? OPTIONS[name] : wordsOf(name)
}

export interface Label {
  name: string
  note?: string
  badge?: string
}

export function labelOf(text: string): Label {
  const tail = /\s*›$/u.exec(text)?.[0] ?? ''
  const split = splitName(text.slice(0, text.length - tail.length))
  const standard = split.note !== undefined && /^(?:default|既定)$/iu.test(split.note)
  const badge = split.recommended ? 'おすすめ' : standard ? '既定' : undefined
  return {
    name: wordsOf(split.name) + tail,
    ...(split.note === undefined || standard ? {} : { note: wordsOf(split.note) }),
    ...(badge === undefined ? {} : { badge }),
  }
}

export function adjustWordsOf(label: string): Label {
  const effort = /(\w+) effort( \(default\))?/iu.exec(label)
  if (!effort) return { name: label }
  return { name: `考える深さ：${effort[1]}`, ...(effort[2] ? { badge: '既定' } : {}) }
}

export function movementWordsOf(movement: string[], listed: boolean, tabbed: boolean): string[] {
  return movement.filter(
    (line) => !(listed && /^[↑↓]+\s*で移動$/u.test(line)) && !(tabbed && line.includes('タブを切り替え')),
  )
}

const SOURCES: Record<string, string> = {
  User: 'ユーザー',
  Project: 'プロジェクト',
  Local: 'この PC だけ',
  Startup: '起動時の設定',
  Session: 'この会話',
  Plugin: 'プラグイン',
}

export function sourceWordsOf(source: string): string {
  return Object.hasOwn(SOURCES, source) ? SOURCES[source] : source
}

const ACTIONS: Record<string, string> = { 書き足す: '一言そえて答える' }

export function actionWordsOf(label: string): { name: string; state?: string } {
  if (Object.hasOwn(ACTIONS, label)) return { name: ACTIONS[label] }
  const switched = /^(.+?) を切り替える（いま (on|off)）$/u.exec(label)
  return switched ? { name: switched[1], state: `いま${switched[2] === 'on' ? 'オン' : 'オフ'}` } : { name: label }
}

function says(screen: ParsedRelay, pattern: RegExp): boolean {
  return screen.lines.some((line) => pattern.test(line))
}

function specialOf(screen: ParsedRelay): Special {
  const yes = screen.options.some((option) => /^Yes\b/u.test(option.name))
  const no = screen.options.some((option) => /^(No|Not now)\b/u.test(option.name))
  if (!yes || !no) return null
  if (says(screen, /Teach auto mode about your environment/u)) return 'teach'
  if (says(screen, /Bypass Permissions mode/u)) return 'bypass'
  if (says(screen, /Trust this folder|Do you trust the files|Quick safety check|Files here can run code/u)) return 'trust'
  return null
}

export function windowHead(screen: ParsedRelay): WindowHead {
  const base = { icon: 'list' as const, kind: KIND, warn: false, special: null, known: true, intro: null }
  const special = specialOf(screen)
  if (special === 'trust') {
    return {
      ...base,
      special,
      warn: true,
      title: 'このフォルダを信用しますか？',
      path: screen.lines.map((line) => line.trim()).find((line) => /^(\/|~\/)\S*$/u.test(line)),
      intro: [
        '自分で作った物か、信用できる出どころのフォルダか確かめてください。',
        '信用すると、Claude Code はここのファイルを読み、書き換え、実行できます。',
      ],
    }
  }
  if (special === 'bypass') {
    return {
      ...base,
      special,
      warn: true,
      title: '許可の確認をしないモードで起動します',
      intro: [
        '危ない命令も、確かめずに実行します。ネットを絞った使い捨ての環境だけで使ってください。',
        '起きたことの責任は、承知して進んだ人が負います。',
      ],
      url: screen.lines.map((line) => line.trim()).find((line) => /^https?:\/\/\S+$/u.test(line)),
    }
  }
  if (special === 'teach') {
    return {
      ...base,
      special,
      title: '自動モードに、この環境を教えますか？',
      intro: ['環境を知ると、自動モードがうまく働きます。1分ほどかかります。'],
    }
  }
  const title = screen.title?.replace(/^\p{S}\s+/u, '') ?? null
  const servers = /^(\d+) new MCP servers? found/u.exec(title ?? '')
  if (servers) return { ...base, icon: 'plug', title: `新しい MCP サーバーが${servers[1]}個あります` }
  if (screen.options.some((option) => /^(Type something\.|Chat about this)$/u.test(option.name))) {
    return { ...base, icon: 'question', kind: 'Claude からの質問', title: title ?? RELAY_TITLE }
  }
  if (title === null || !/^[\p{L}\p{N}"'「『（(]/u.test(title)) return { ...base, known: false, title: RELAY_TITLE }
  const known = TITLES.find(([pattern]) => pattern.test(title))
  if (!known) return { ...base, known: false, title }
  const count = /\((\d+) of (\d+)\)$/u.exec(title)
  return { ...base, title: known[1], kindDetail: count ? `${count[1]} / ${count[2]}` : title }
}

export interface PermissionHead {
  icon: DecisionIcon
  kind: string
  kindDetail?: string
  title: string
  path?: string
}

export function permissionHead(permission: RelayDecision): PermissionHead {
  const { tool, heading, body, agentType } = permission
  const by = agentType === null ? undefined : agentType === 'general-purpose' ? 'サブエージェント' : `サブエージェント ${agentType}`
  const head = (icon: DecisionIcon, kind: string, title: string, path?: string): PermissionHead => ({
    icon,
    kind,
    title,
    ...(by === undefined ? {} : { kindDetail: by }),
    ...(path === undefined ? {} : { path }),
  })
  if (permission.kind === 'command') {
    const first = body?.kind === 'code' ? body.text.split('\n')[0].split(/\s+/u)[0] : ''
    return head('command', 'コマンドの実行', heading ?? (first ? `「${first}」を実行する` : 'コマンドを実行してよいですか'))
  }
  if (permission.kind === 'edit' || permission.kind === 'write') {
    const kind = permission.kind === 'edit' ? 'ファイルの書き換え' : 'ファイルの書き込み'
    const name = heading?.split('/').at(-1)
    return head('file', kind, name || 'ファイルを書き換えてよいですか', heading?.includes('/') ? heading : undefined)
  }
  if (permission.kind === 'fetch') return head('web', 'ウェブページの読み取り', heading ?? 'ウェブページを読んでよいですか')
  if (tool === null) return head('command', '許可の確認', 'コマンドを実行してよいですか')
  if (/^Read\b/u.test(tool)) return head('file', 'ファイルの読み取り', heading ?? 'ファイルを読んでよいですか')
  if (/^Web ?Search/u.test(tool)) return head('search', 'ウェブ検索', heading ?? 'ウェブを検索してよいですか')
  if (/MCP/u.test(tool)) return head('plug', '拡張の道具', heading ?? '拡張の道具を使ってよいですか')
  return head('tool', '道具の実行', heading ?? '道具を使ってよいですか')
}
