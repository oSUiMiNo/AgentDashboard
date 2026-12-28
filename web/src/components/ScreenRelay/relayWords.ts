import type { DecisionIcon } from '@/components/DecisionCard/DecisionCard'
import { splitName } from '@/components/DecisionCard/splitName'
import type { RelayDecision } from '@/lib/relayPermission'
import type { ParsedRelay } from '@/lib/relayScreen'

export const RELAY_TITLE = 'ターミナルが選択を待っています'
const KIND = 'ターミナルの選択'
export const ASIDE_TITLE = '横道の質問'
export const ASIDE_KIND = '会話には残りません'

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
  [/^Background( tasks)?$/u, '裏で動いている作業'],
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
  [/^Auto-compact window$/u, '自動の要約を始める大きさ'],
  [/^Add allow permission rule$/u, '許可のきまりを足す'],
  [/^Add ask permission rule$/u, '毎回聞くきまりを足す'],
  [/^Add deny permission rule$/u, '断るきまりを足す'],
  [/^Welcome to Claude Code for VS Code$/u, 'VS Code 用の Claude Code へようこそ'],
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
  'Summarize up to here': 'ここまでを要約する',
  'Dark mode': '暗い画面',
  'Light mode': '明るい画面',
  'Dark mode (colorblind-friendly)': '暗い画面・色を見分けやすい配色',
  'Light mode (colorblind-friendly)': '明るい画面・色を見分けやすい配色',
  'Dark mode (ANSI colors only)': '暗い画面・端末の色だけ',
  'Light mode (ANSI colors only)': '明るい画面・端末の色だけ',
  'New custom theme…': '自分のテーマを作る…',
  auto: '自動',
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
  'Permission rules are a tool name, optionally followed by a specifier in parentheses.':
    'きまりは道具の名前で書きます。かっこで対象を絞れます',
  Rule: 'きまり',
  '\u25CF Claude has context of \u29C9 open files and \u29C9 selected lines': 'Claude は、開いているファイルと選んだ行を読めます',
  "\u25CF Review Claude Code's changes +11 -22 in the comfort of your IDE": 'エディタの中で、変更を確かめられます',
  '\u25CF Ctrl+Esc to open Claude Code': 'Ctrl+Esc で Claude Code を開きます',
  '\u25CF Ctrl+Alt+K to reference files or lines in your input': 'Ctrl+Alt+K で、入力欄からファイルや行を指せます',
  '\u26A0 No code restore': '\u26A0 コードは戻せません',
  'Agent MCPs': 'エージェントの MCP',
  Shells: 'コマンド',
  'Background agents': 'サブエージェント',
  Monitors: '見張り',
  Completed: '終わった作業',
  shell: 'コマンド',
  Output: '出力',
  'No output yet': 'まだ出力がありません',
}

const PATTERNS: [RegExp, string][] = [
  [
    /^\u26A0 When on, anyone nearby could use a voice call to control this computer.*$/u,
    '\u26A0 オンにすると、画面をロックしていても、近くの人が音声通話でこの PC のファイルやブラウザを操作できます',
  ],
  [
    /^Auto-compact is off, so the window has no effect\. Applies to (.+?)\. Larger sizes use more tokens, especially when resuming long sessions\.$/u,
    '自動の要約が切ってあるので、大きさを変えても効きません。$1 に効きます。大きいほど、長い会話を再開する時にトークンを多く使います',
  ],
  [
    /^Applies to (.+?)\. Larger sizes use more tokens, especially when resuming long sessions\.$/u,
    '$1 に効きます。大きいほど、長い会話を再開する時にトークンを多く使います',
  ],
  [/^installed extension v([\d.]+)$/u, '拡張機能 v$1 を入れました'],
  [/^(\d+(?:\.\d+)?[kKmM]) tokens$/u, '$1トークン'],
  [/For complex work and everyday tasks/u, '難しい作業とふだん使いに'],
  [/For your toughest challenges/u, '最も難しい作業に'],
  [/Most efficient for simpler tasks/u, '簡単な作業を手早く'],
  [/Fastest for quick answers/u, '短い答えがいちばん速い'],
  [/Our most capable and intuitive model\./u, '最も賢く扱いやすいモデル'],
  [/Fast, go-to model for coding and everyday work\./u, '速く、コードとふだん使いの定番'],
  [/Efficient model that excels at visual understanding and computer use\./u, '画像の理解と画面の操作が得意'],
  [/Fast and affordable model for easier tasks\./u, '簡単な作業に向く、速くて安いモデル'],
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
  [/^(\d+) (?:background tasks?|shells?|(?:background )?agents?|monitors?)$/u, '動いている作業 $1件'],
]

const STATE_PATTERNS: [RegExp, string][] = [
  [/^running\b/u, '動いています'],
  [/^(?:completed|done)\b/u, '終わりました'],
  [/^failed\b/u, '失敗しました'],
  [/^(?:killed|stopped)\b/u, '止めました'],
  [/^(\d+)s$/u, '$1秒'],
  [/^(\d+)m (\d+)s$/u, '$1分$2秒'],
  [/^(\d+)h (\d+)m(?: \d+s)?$/u, '$1時間$2分'],
]

export function wordsOf(text: string): string {
  if (Object.hasOwn(TEXTS, text)) return TEXTS[text]
  return PATTERNS.reduce((said, [pattern, to]) => said.replace(pattern, to), text)
}

export function stateWordsOf(value: string): string {
  return STATE_PATTERNS.reduce((said, [pattern, to]) => said.replace(pattern, to), value)
}

const PAIR_NAMES: Record<string, string> = {
  Status: 'いまの状態',
  Runtime: '動いている時間',
  Command: 'コマンド',
  Extension: '拡張機能',
  'By default': 'いつも使うか',
}

const PAIR_VALUES: Record<string, string> = { on: 'はい', off: 'いいえ' }

export function pairNameOf(name: string): string {
  return Object.hasOwn(PAIR_NAMES, name) ? PAIR_NAMES[name] : name
}

export function pairValueOf(name: string, value: string): string {
  if (name === 'By default') return Object.hasOwn(PAIR_VALUES, value) ? PAIR_VALUES[value] : value
  if (name === 'Status' || name === 'Runtime') return wordsOf(stateWordsOf(value))
  return name === 'Extension' ? wordsOf(value) : value
}

const SETTING_NAMES: Record<string, string> = {
  'Auto-compact': '会話の自動の要約',
  'Auto-compact window': '自動の要約を始める大きさ',
  'Idle compaction': '手が空いた時の要約',
  'Voice requests while locked': 'ロック中の音声の頼み',
  'Continue automatically at usage limit': '使える量の上限でも自動で続ける',
  'Switch models when a message is flagged': '指示が引っかかった時のモデル切り替え',
  'Show tips': '使い方の助言を出す',
  'Reduce motion': '動きを減らす',
  'Show Clawd carrying files': 'ファイルを運ぶ Clawd を出す',
  'Thinking mode': '考えてから答える',
  'Prompt suggestions': '次の指示の候補を出す',
  'Session recap': '会話の振り返りを出す',
  'Rewind code (checkpoints)': '巻き戻しでファイルも戻す',
  'Dynamic workflows': 'ワークフロー',
  'Ultracode keyword trigger': 'ultracode の合言葉で起こす',
  'Dynamic workflow size': 'ワークフローの大きさ',
  Artifacts: 'アーティファクト',
  'Verbose output': '詳しい出力',
  'Terminal progress bar': '端末の進み具合の棒',
  'Show turn duration': '応答にかかった時間を出す',
  'Precompute compaction': '要約を先に用意する',
  'Time format': '時刻の書き方',
  'Default permission mode': '最初の許可の決まり',
  'Worktree base ref': '作業ツリーの元',
  'Use auto mode during plan': '計画中も自動モード',
  'Respect .gitignore in file picker': 'ファイル選びで .gitignore に従う',
  'Skip the /copy picker': '/copy の選ぶ画面を飛ばす',
  'Copy on select': '選んだら写す',
  'Auto-scroll': '自動で下へ送る',
  'Open agents view by default': '作業役の一覧を先に開く',
  '\u2190 opens agents': '\u2190 で作業役の一覧を開く',
  'Auto-update channel': '自動の更新の版',
  Theme: '見た目のテーマ',
  'Local notifications': 'この PC の通知',
  'Output style': '答えの書き方',
  Language: '言葉',
  'Editor mode': '入力欄の操作',
  'Question auto-continue timeout': '質問を待たずに進むまでの時間',
  'Show last response in external editor': '直前の応答を外のエディタに出す',
  'Show PR status footer': 'PR の状況を下に出す',
}

const SETTING_VALUES: Record<string, string> = {
  on: 'オン',
  off: 'オフ',
  true: 'オン',
  false: 'オフ',
  auto: '自動',
  Auto: '自動',
  default: '既定',
  Default: '既定',
  never: 'しない',
  medium: '中',
  small: '小',
  large: '大',
  fresh: '新しく取った所から',
  head: '今の場所から',
  normal: '通常',
  disabled: '無効',
  enabled: '有効',
  'Ask each time': '毎回聞く',
  'Switch automatically': '自動で切り替える',
  'Dark mode': '暗い画面',
  'Light mode': '明るい画面',
}

const SETTING_NOTES: [RegExp, string][] = [
  [/^default$/u, '既定'],
  [/^set by env: (.+)$/u, '環境変数 $1 で指定'],
  [/^(\d+(?:\.\d+)?[kKmM]) tokens$/u, '$1トークン'],
  [/^English$/u, '英語'],
]

export function isSettings(screen: ParsedRelay): boolean {
  return /^(Settings|Config)$/u.test(screen.title ?? '')
}

export function settingNameOf(name: string): string {
  return Object.hasOwn(SETTING_NAMES, name) ? SETTING_NAMES[name] : wordsOf(name)
}

export function settingValueOf(value: string): Label {
  const [, base, note, tail] = /^(.*?)(?:\s*\((.*)\))?(\s*\u203A)?$/u.exec(value)!
  const said = Object.hasOwn(SETTING_VALUES, base) ? SETTING_VALUES[base] : wordsOf(base)
  const name = `${said}${tail ?? ''}`
  if (note === undefined) return { name }
  const noted = SETTING_NOTES.reduce((text, [pattern, to]) => text.replace(pattern, to), note)
  return noted === '既定' ? { name, badge: noted } : { name, note: noted }
}

const TAB_NAMES: Record<string, string> = {
  Status: '状態',
  Config: '設定',
  Usage: '使った量',
  Stats: '統計',
  'Recently blocked': '最近断った',
  Allow: '許可',
  Ask: '毎回聞く',
  Deny: '断る',
  'Auto mode': '自動モード',
  Workspace: '作業フォルダ',
  Discover: '探す',
  Installed: '入れた物',
  'Built-in': '最初から',
  Marketplaces: '配布元',
  Errors: 'エラー',
  Mode: 'モード',
  Overrides: '例外',
  Dependencies: '依存',
  General: '全般',
  Commands: 'コマンド',
}

export function tabNameOf(name: string): string {
  return Object.hasOwn(TAB_NAMES, name) ? TAB_NAMES[name] : name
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

export function labelOf(text: string, said: (part: string) => string = wordsOf): Label {
  const tail = /\s*›$/u.exec(text)?.[0] ?? ''
  const split = splitName(text.slice(0, text.length - tail.length))
  const standard = split.note !== undefined && /^(?:default|既定)$/iu.test(split.note)
  const badge = split.recommended ? 'おすすめ' : standard ? '既定' : undefined
  return {
    name: said(split.name) + tail,
    ...(split.note === undefined || standard ? {} : { note: said(split.note) }),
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

export function isTaskDetail(screen: ParsedRelay): boolean {
  return (
    screen.title !== 'Background' &&
    screen.actions.some((action) => action.key === 'left') &&
    screen.lines.some((line) => /^\s*Status:\s+(?:running|completed|done|failed|killed|stopped)\b/u.test(line))
  )
}

export function isQuestion(screen: ParsedRelay): boolean {
  return screen.options.some((option) => /^(Type something\.|Chat about this)$/u.test(option.name))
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
      title: '自動承認で起動します',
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
  if (screen.aside) return { ...base, icon: 'question', kind: ASIDE_KIND, title: ASIDE_TITLE }
  const title = screen.title?.replace(/^\p{S}\s+/u, '') ?? null
  if (title === 'Rewind' && says(screen, /Restore to the point (before|after) you sent/u)) {
    return { ...base, title: says(screen, /Summarizing\u2026/u) ? '要約しています' : 'どこまで戻しますか？' }
  }
  if (isTaskDetail(screen)) return { ...base, known: false, title: title ?? RELAY_TITLE }
  const servers = /^(\d+) new MCP servers? found/u.exec(title ?? '')
  if (servers) return { ...base, icon: 'plug', title: `新しい MCP サーバーが${servers[1]}個あります` }
  if (isQuestion(screen)) {
    return { ...base, icon: 'question', kind: 'Claude からの質問', title: title ?? RELAY_TITLE }
  }
  if (title === null || !/^[\p{L}\p{N}"'「『（(]/u.test(title)) return { ...base, known: false, title: RELAY_TITLE }
  const known = TITLES.find(([pattern]) => pattern.test(title))
  if (!known) return { ...base, known: false, title }
  const count = /\((\d+) of (\d+)\)$/u.exec(title)
  return { ...base, title: known[1], kindDetail: count ? `${count[1]} / ${count[2]}` : undefined }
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
  const head = (icon: DecisionIcon, kind: string, title: string, path?: string, from?: string): PermissionHead => ({
    icon,
    kind,
    title,
    kindDetail: [from, by].filter((part) => part !== undefined).join('・') || undefined,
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
  if (permission.kind === 'mcp') return head('plug', '外部の道具', heading ?? '外部の道具を使ってよいですか', undefined, permission.server ?? undefined)
  if (permission.kind === 'search') return head('search', 'ウェブ検索', heading ?? 'ウェブを検索してよいですか')
  if (permission.kind === 'read') {
    return head('file', 'ファイルの読み取り', heading?.split('/').at(-1) || 'ファイルを読んでよいですか', heading?.includes('/') ? heading : undefined)
  }
  if (permission.kind === 'skill') return head('list', 'スキルの実行', heading ?? 'スキルを使ってよいですか')
  if (tool === null) return head('command', '許可の確認', 'この操作を許可しますか？')
  if (/^Web ?Search/u.test(tool)) return head('search', 'ウェブ検索', heading ?? 'ウェブを検索してよいですか')
  if (/MCP/u.test(tool)) return head('plug', '外部の道具', heading ?? '外部の道具を使ってよいですか')
  return head('tool', '道具の実行', heading ?? '道具を使ってよいですか')
}
