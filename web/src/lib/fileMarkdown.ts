import type { Node as ProseNode, Schema } from '@milkdown/kit/prose/model'
import type { Root, RootContent } from 'mdast'
import remarkFrontmatter from 'remark-frontmatter'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified, type Data, type Processor } from 'unified'

/** 読んでいる文の外に定義がある参照の名前。`read` の間だけ入る */
let knownIdentifiers: readonly string[] = []

/*
  参照のリンクは、定義が同じ文の中に無いと普通の字に読まれる。定義の行を足して読むと
  閉じていない囲みの中身まで変わるので、読み取り器が持つ「定義済みの名前」へ直に渡す
*/
function remarkKnownDefinitions(this: Processor) {
  const data: Data = this.data()
  // 1回の読み取りで1度だけ渡す。`]` のたびに全部を見比べると、定義の多い文書で読み取りが何倍も遅くなる
  const seeded = new WeakSet<object>()
  const extension: NonNullable<Data['micromarkExtensions']>[number] = {
    text: {
      // `]` でリンクかどうかが決まる直前に割り込み、自分は何も読まずに次へ回す
      93: {
        name: 'knownDefinitions',
        tokenize(_effects, _ok, nok) {
          if (knownIdentifiers.length > 0 && !seeded.has(this.parser)) {
            seeded.add(this.parser)
            const defined = new Set(this.parser.defined)
            this.parser.defined.push(...knownIdentifiers.filter((identifier) => !defined.has(identifier)))
          }
          return nok
        },
      },
    },
  }
  data.micromarkExtensions = [...data.micromarkExtensions ?? [], extension]
}

const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ['yaml', 'toml']).use(remarkKnownDefinitions)
// 文書の途中を読む時の読み取り器。前付け情報は先頭にしか無いので、`---` で始まる途中の部分を前付けと読ませない
const bodyParser = unified().use(remarkParse).use(remarkGfm).use(remarkKnownDefinitions)

/** 読み取り器に渡した字数。1打の読み直しが文書の長さに比例していないことを、試験がここで見る */
export const markdownReadMeter = { characters: 0 }
const supportedNodes = new Set([
  'root', 'paragraph', 'heading', 'blockquote', 'list', 'listItem', 'thematicBreak',
  'code', 'text', 'emphasis', 'strong', 'delete', 'inlineCode', 'break', 'link',
  'image', 'linkReference', 'imageReference', 'table', 'tableRow', 'tableCell',
])

export type MarkdownSlice = {
  id: string
  raw: string
  gap: string
  type: string
  protected: boolean
  pinned: boolean
  spacer: boolean
}

type MarkdownNode = {
  type: string
  children?: MarkdownNode[]
  value?: string
  identifier?: string
  url?: string
  title?: string | null
  [key: string]: unknown
}

type Parse = (markdown: string) => ProseNode
export type MarkdownSerializer = (doc: ProseNode) => string

type Original = {
  slice: MarkdownSlice
  node: ProseNode
  index: number
}

export class MarkdownIntegrityError extends Error {
  constructor(message = 'この操作ではMarkdownの構造が変わるため反映できません。ソース編集で操作できます。') {
    super(message)
    this.name = 'MarkdownIntegrityError'
  }
}

function read(source: string, head: boolean, known: readonly string[] = []): Root {
  markdownReadMeter.characters += source.length
  knownIdentifiers = known
  try {
    return (head ? markdownParser : bodyParser).parse(source)
  } finally {
    knownIdentifiers = []
  }
}

export function parseFileMarkdown(source: string): Root {
  return read(source, true)
}

export function safeMarkdownUrl(value: string): boolean {
  const compact = Array.from(value)
    .filter((character) => character.charCodeAt(0) > 32 && character.charCodeAt(0) !== 127 && !/\s/u.test(character))
    .join('')
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)
  return scheme === null || /^(https?|mailto|tel)$/i.test(scheme[1] ?? '')
}

function protectedSyntax(node: MarkdownNode, refs: Map<string, MarkdownNode>): boolean {
  if (node.type === 'linkReference' || node.type === 'imageReference') {
    const reference = refs.get((node.identifier ?? '').toLowerCase())
    if (reference && !safeMarkdownUrl(reference.url ?? '')) return true
  }
  if (node.type === 'html') return !/^(?:\s*<br\s*\/?\s*>\s*)+$/i.test(node.value ?? '')
  if (!supportedNodes.has(node.type)) return true
  if (node.type === 'code' && node.meta) return true
  if ((node.type === 'image' || node.type === 'link') && !safeMarkdownUrl(node.url ?? '')) return true
  return node.children?.some((child) => protectedSyntax(child, refs)) ?? false
}

function definitions(tree: Root): Map<string, MarkdownNode> {
  return new Map(tree.children
    .filter((node) => node.type === 'definition')
    .map((node) => [node.identifier.toLowerCase(), node as MarkdownNode]))
}

function semantic(node: MarkdownNode, refs: Map<string, MarkdownNode>): unknown {
  let current = node
  if (node.type === 'linkReference' || node.type === 'imageReference') {
    const ref = refs.get((node.identifier ?? '').toLowerCase())
    if (ref) {
      current = {
        ...node,
        type: node.type === 'linkReference' ? 'link' : 'image',
        url: ref.url,
        title: ref.title ?? null,
      }
    }
  }
  const result: Record<string, unknown> = { type: current.type }
  for (const key of ['value', 'depth', 'ordered', 'start', 'checked', 'lang', 'meta', 'url', 'title', 'alt', 'align']) {
    let value = current[key]
    if (key === 'value' && typeof value === 'string') value = value.replace(/\r\n?/g, '\n')
    if (value !== undefined && value !== null) result[key] = value
  }
  if (current.type === 'linkReference' || current.type === 'imageReference' || current.type === 'definition') {
    result.identifier = current.identifier
  }
  if (current.children) result.children = current.children.map((child) => semantic(child, refs))
  return result
}

function sameMeaning(left: RootContent[], right: RootContent[], refs: Map<string, MarkdownNode>): boolean {
  return JSON.stringify(left.map((node) => semantic(node as MarkdownNode, refs))) ===
    JSON.stringify(right.map((node) => semantic(node as MarkdownNode, refs)))
}

function sameSourceNode(left: ProseNode, right: ProseNode): boolean {
  if (left.eq(right)) return true
  if (left.type !== right.type || left.childCount !== right.childCount || left.text !== right.text) return false
  const attrs = (node: ProseNode) => Object.fromEntries(Object.entries(node.attrs)
    .filter(([key]) => key !== 'sourceId' && !(node.type.name === 'heading' && key === 'id')))
  if (JSON.stringify(attrs(left)) !== JSON.stringify(attrs(right))) return false
  if (JSON.stringify(left.marks.map((mark) => mark.toJSON())) !== JSON.stringify(right.marks.map((mark) => mark.toJSON()))) return false
  for (let index = 0; index < left.childCount; index++) {
    if (!sameSourceNode(left.child(index), right.child(index))) return false
  }
  return true
}

/** ブロックごとの原文と、その間の空き。`gaps` は `chunks` より1つ少ない */
export type MarkdownPieces = {
  prefix: string
  chunks: string[]
  gaps: string[]
  suffix: string
}

export function joinMarkdownPieces({ prefix, chunks, gaps, suffix }: MarkdownPieces) {
  let output = prefix
  const starts: number[] = []
  const ends: number[] = []
  chunks.forEach((chunk, index) => {
    if (index > 0) output += gaps[index - 1]
    starts.push(output.length)
    output += chunk
    ends.push(output.length)
  })
  return { output: output + suffix, starts, ends }
}

/** 一番上の階層の定義の名前を、読み取り器が照らし合わせる形（大文字）で返す */
function ownDefinitions(tree: Root): string[] {
  return tree.children.flatMap((node) => (node.type === 'definition' ? [node.identifier.toUpperCase()] : []))
}

/** 書き出した全文を読んだ構造が、ブロックごとに読んだ構造を並べた物と同じか。全部を読むので遅い */
export function verifyMarkdownPieces(pieces: MarkdownPieces): boolean {
  const { chunks } = pieces
  const result = parseFileMarkdown(joinMarkdownPieces(pieces).output)
  const alone = chunks.map((chunk) => parseFileMarkdown(chunk))
  const known = alone.flatMap(ownDefinitions)
  const expected = chunks.flatMap((chunk, index) =>
    (known.length === 0 ? alone[index]! : read(chunk, true, known)).children)
  return sameMeaning(expected, result.children, definitions(result))
}

/** 離れた所どうしで効く記法。隣どうしだけを見ても分からないので、全体を読む側へ回す */
function reachesFar(nodes: MarkdownNode[], top: boolean): boolean {
  return nodes.some((node) => node.type === 'footnoteDefinition' || node.type === 'footnoteReference' ||
    (!top && node.type === 'definition') || reachesFar(node.children ?? [], false))
}

/** 直近の3回で使った物だけを覚える。元に戻す・やり直すで行き来する分は残り、古い物は溜まらない */
class Recent<V> {
  private past: Map<string, V>[] = []
  private current = new Map<string, V>()

  get(key: string): V | undefined {
    let value = this.current.get(key)
    if (value !== undefined) return value
    for (const map of this.past) {
      value = map.get(key)
      if (value !== undefined) {
        this.current.set(key, value)
        return value
      }
    }
    return undefined
  }

  set(key: string, value: V): V {
    this.current.set(key, value)
    return value
  }

  turn(keep: boolean): void {
    if (keep) this.past = [this.current, ...this.past].slice(0, 2)
    this.current = new Map()
  }
}

// 窓の後ろに足す段落。読み取り器は、後ろに何も無い時と在る時で、箇条書きの直後の HTML の入る先を変える
const FOLLOWER = 'z'
const followerMeaning = meaningsOf(bodyParser.parse(FOLLOWER).children)[0]!

function meaningsOf(nodes: RootContent[]): string[] {
  // 通す・断るの比べでは参照を解かない。両側とも同じ参照のままなら、同じかどうかは変わらない
  return nodes.map((node) => JSON.stringify(semantic(node as MarkdownNode, new Map())))
}

type ChunkRead = {
  meanings: string[]
  definitions: string[]
  metadata: boolean
  whole: boolean
}

/**
 * `verifyMarkdownPieces` と同じ答えを、変わったブロックとその隣だけを読んで出す。
 * 一番上の階層のブロックは次のブロックが始まると閉じるので、隣どうしをつないで読んだ結果が
 * 1つずつ読んだ結果を並べた物と同じなら、全体でも同じになる。
 */
export class AdjacentMarkdownCheck {
  private readonly reads = new Recent<ChunkRead>()
  private readonly structures = new Recent<string[]>()
  private readonly passed = new Recent<true>()
  // 参照の名前の並びの代わりに鍵へ入れる短い札。定義が多いと、並びをそのまま入れるだけで重い
  private readonly tokens = new Recent<string>()
  private tokenSequence = 0

  /** `whole` は、隣どうしでは決められず全体を読む必要がある形 */
  compare(pieces: MarkdownPieces): 'same' | 'different' | 'whole' {
    let done = false
    try {
      const answer = this.walk(pieces)
      done = answer === 'same'
      return answer
    } finally {
      this.turn(done)
    }
  }

  /** 世代を1つ進める。`keep` が偽なら、いまの回で覚えた物を残さない */
  turn(keep: boolean): void {
    this.reads.turn(keep)
    this.structures.turn(keep)
    this.passed.turn(keep)
    this.tokens.turn(keep)
  }

  /** 通すのは隣どうしの答えで足りる。断る前は全体を読んで確かめる（通る編集を断らない） */
  check(pieces: MarkdownPieces): boolean {
    return this.compare(pieces) === 'same' || verifyMarkdownPieces(pieces)
  }

  private readChunk(chunk: string, head: boolean): ChunkRead {
    const key = `${head ? 1 : 0}${chunk}`
    const known = this.reads.get(key)
    if (known) return known
    const tree = read(chunk, head)
    const metadata = tree.children[0]?.type === 'yaml' || (tree.children[0]?.type as string) === 'toml'
    let whole = tree.children.length === 0 || reachesFar(tree.children as MarkdownNode[], true)
    // 全体を読む側は途中のブロックも前付けありで読むので、2つの読み方が割れる形はそちらに合わせる
    if (!whole && !head && /^\s*(?:---|\+\+\+)/.test(chunk)) {
      whole = !sameMeaning(tree.children, read(chunk, true).children, new Map())
    }
    return this.reads.set(key, { meanings: meaningsOf(tree.children), definitions: ownDefinitions(tree), metadata, whole })
  }

  /** 空き時間に少しずつ読んで覚える。`until`（`performance.now()` の時刻）までに済めば true。1回で必ず1つは進む */
  warm(pieces: MarkdownPieces, until: number): boolean {
    return this.walk(pieces, until) !== 'pending'
  }

  private walk(pieces: MarkdownPieces): 'same' | 'different' | 'whole'
  private walk(pieces: MarkdownPieces, until: number): 'same' | 'different' | 'whole' | 'pending'
  private walk(pieces: MarkdownPieces, until = Infinity): 'same' | 'different' | 'whole' | 'pending' {
    const { chunks } = pieces
    if (chunks.length === 0) return 'whole'
    // 前の回までに覚えた所を通り直すだけで持ち時間を使い切ることがある。新しく1つ読むまでは手を止めない
    const before = markdownReadMeter.characters
    const late = () => until !== Infinity && markdownReadMeter.characters !== before && performance.now() > until
    const reads: ChunkRead[] = []
    for (const [index, chunk] of chunks.entries()) {
      if (late()) return 'pending'
      reads.push(this.readChunk(chunk, index === 0))
    }
    if (reads.some((one) => one.whole)) return 'whole'
    const known = [...new Set(reads.flatMap((one) => one.definitions))].sort()
    const joined = known.join('\0')
    const names = this.tokens.get(joined) ?? this.tokens.set(joined, String(++this.tokenSequence))
    const { output, starts, ends } = joinMarkdownPieces(pieces)
    // 前付け情報でない `---` で始まる文書は、全体で読むと後ろの箇条書きや引用まで段落になる
    if (!reads[0]!.metadata && /^\uFEFF?(?:---|\+\+\+)/.test(output)) return 'whole'
    const expected: string[][] = []
    for (const [index, chunk] of chunks.entries()) {
      // 参照の名前が効くのは `]` を持つ塊だけ。ほかは1回目に読んだ構造がそのまま使える
      if (known.length === 0 || !chunk.includes(']')) {
        expected.push(reads[index]!.meanings)
        continue
      }
      if (late()) return 'pending'
      const head = index === 0
      const key = `${head ? 1 : 0}${names}\0\0${chunk}`
      expected.push(this.structures.get(key) ?? this.structures.set(key, meaningsOf(read(chunk, head, known).children)))
    }
    const last = chunks.length - 1
    for (let index = 0; index === 0 || index < last; index++) {
      const next = Math.min(index + 1, last)
      let from = 0
      if (index > 0) {
        const gap = output.slice(ends[index - 1], starts[index])
        from = ends[index - 1]! + Math.max(gap.lastIndexOf('\n'), gap.lastIndexOf('\r')) + 1
      }
      const followed = next !== last
      const window = followed ? `${output.slice(from, ends[next])}\n\n${FOLLOWER}` : output.slice(from)
      // 同じ字の並びでも、ブロックの区切りが違えば比べる相手が違う
      const key = `${from === 0 ? 1 : 0}:${chunks[index]!.length}:${chunks[next]!.length}:${names}\0\0${window}`
      if (this.passed.get(key)) continue
      if (late()) return 'pending'
      const children = read(window, from === 0, known).children
      if (reachesFar(children as MarkdownNode[], true)) return 'whole'
      const actual = meaningsOf(children)
      const wanted = [...expected[index]!, ...(next === index ? [] : expected[next]!), ...(followed ? [followerMeaning] : [])]
      if (actual.length !== wanted.length || actual.some((value, at) => value !== wanted[at])) return 'different'
      this.passed.set(key, true)
    }
    return 'same'
  }
}

let bookSequence = 0

export class MarkdownSource {
  readonly source: string
  readonly slices: MarkdownSlice[]
  readonly newline: string
  readonly prefix: string
  readonly suffix: string
  private readonly references: string
  private readonly refs: Map<string, MarkdownNode>
  private readonly tag = `md${++bookSequence}`
  private sequence = 0
  private originals = new Map<string, Original>()
  private initialNodes: ProseNode[] = []
  private initialDoc: ProseNode | null = null
  private chunks = new WeakMap<ProseNode, string>()
  private compared = new WeakMap<ProseNode, { against: ProseNode, same: boolean }>()
  private adjacent = new AdjacentMarkdownCheck()
  private latest: { doc: ProseNode, output: string } | { doc: ProseNode, failure: unknown } | null = null

  constructor(source: string) {
    this.source = source
    this.newline = source.includes('\r\n') ? '\r\n' : '\n'
    const tree = parseFileMarkdown(source)
    this.refs = definitions(tree)
    this.references = tree.children.filter((node) => node.type === 'definition')
      .map((node) => source.slice(node.position?.start.offset, node.position?.end.offset)).join('\n\n')
    this.prefix = source.slice(0, tree.children[0]?.position?.start.offset ?? source.length)
    this.suffix = tree.children.length === 0 ? '' : source.slice(tree.children.at(-1)?.position?.end.offset)
    this.slices = tree.children.map((node, index) => {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (start === undefined || end === undefined) throw new MarkdownIntegrityError('原文の位置を確認できませんでした。')
      const raw = source.slice(start, end)
      return {
        id: this.nextId(),
        raw,
        gap: index === tree.children.length - 1 ? '' : source.slice(end, tree.children[index + 1]?.position?.start.offset),
        type: node.type,
        protected: protectedSyntax(node as MarkdownNode, this.refs) || node.type === 'html',
        pinned: index === 0 && ['yaml', 'toml'].includes(node.type),
        spacer: node.type === 'html' && /^(?:\s*<br\s*\/?\s*>\s*)+$/i.test(raw),
      }
    })
  }

  nextId(): string {
    return `${this.tag}-${++this.sequence}`
  }

  /**
   * `before` は、いま出している文書。原文が同じブロックはその節をそのまま使い、画面の部品も
   * 作り直させない（原文の面で1か所だけ直して戻った時に、全部を描き直すと数秒かかる）。
   */
  createDoc(
    parse: Parse,
    serialize: MarkdownSerializer,
    schema: Schema,
    before?: { book: MarkdownSource, doc: ProseNode },
  ): ProseNode {
    const kept = before?.book.keptNodes(before.doc, this.references) ?? new Map<string, ProseNode[]>()
    this.originals = new Map()
    this.chunks = new WeakMap()
    this.compared = new WeakMap()
    this.adjacent = before?.book.adjacent ?? new AdjacentMarkdownCheck()
    this.adjacent.turn(true)
    this.latest = null
    const nodes = this.slices.map((slice, index) => {
      const same = kept.get(slice.raw)
      const at = same?.findIndex((one) => one.type.name === 'markdown_source'
        ? one.attrs.kind === slice.type && one.attrs.pinned === slice.pinned && one.attrs.spacer === slice.spacer
        : !slice.protected) ?? -1
      if (at >= 0) {
        const node = same!.splice(at, 1)[0]!
        slice.id = node.attrs.sourceId as string
        this.originals.set(slice.id, { slice, node, index })
        return node
      }
      let node: ProseNode | null = null
      if (!slice.protected) {
        try {
          const parsed = parse(`${slice.raw}${this.references ? `\n\n${this.references}` : ''}`)
          if (parsed.childCount === 1) {
            const candidate = parsed.firstChild!
            const output = serialize(schema.topNodeType.create(null, candidate))
            if (output.replace(/\r?\n$/, '') === slice.raw ||
              sameMeaning(parseFileMarkdown(slice.raw).children, parseFileMarkdown(output).children, this.refs)) node = candidate
          }
        } catch {
          node = null
        }
      }
      if (node === null) {
        node = schema.nodes.markdown_source!.create({
          raw: slice.raw, kind: slice.type, pinned: slice.pinned, spacer: slice.spacer,
          sourceId: slice.id,
        })
      } else {
        node = node.type.create({ ...node.attrs, sourceId: slice.id }, node.content, node.marks)
      }
      this.originals.set(slice.id, { slice, node, index })
      return node
    })
    this.initialNodes = nodes
    this.initialDoc = schema.topNodeType.create(null, nodes.length ? nodes : schema.nodes.paragraph!.create())
    return this.initialDoc
  }

  /**
   * 原文ごとに、使い回せる節。**読み込んだ時から触っていない節だけ**を渡す。直した節は、
   * 書き出した字が同じでも読み直すと種類が変わりうる（段落に残った `# ` は、読むと見出しになる）。
   * 参照の定義が変わった時も、同じ原文の読み方が変わるので使わない
   */
  private keptNodes(doc: ProseNode, references: string): Map<string, ProseNode[]> {
    const kept = new Map<string, ProseNode[]>()
    if (this.initialDoc === null || references !== this.references) return kept
    const ids = new Set<string>()
    for (const node of this.documentNodes(doc)) {
      const id = node.attrs.sourceId as string | null
      const original = id ? this.originals.get(id) : undefined
      if (!original || ids.has(id!) || !sameSourceNode(node, original.node)) continue
      ids.add(id!)
      const { raw } = original.slice
      const list = kept.get(raw)
      if (list) list.push(node)
      else kept.set(raw, [node])
    }
    return kept
  }

  /** 開いた文書の確かめを、空き時間に先に済ませる。済めば true。しないと最初の1打だけ全部を読む */
  warm(until: number): boolean {
    if (this.initialDoc === null || this.slices.length === 0) return true
    return this.adjacent.warm({
      prefix: this.prefix,
      chunks: this.slices.map((slice) => slice.raw),
      gaps: this.slices.slice(0, -1).map((slice) => slice.gap),
      suffix: this.suffix,
    }, until)
  }

  isPinned(id: string): boolean {
    return this.originals.get(id)?.slice.pinned ?? false
  }

  private documentNodes(doc: ProseNode): ProseNode[] {
    const nodes: ProseNode[] = []
    doc.forEach((node) => nodes.push(node))
    const last = nodes.at(-1)
    if (last?.type.name === 'paragraph' && last.content.size === 0 && !this.originals.has(last.attrs.sourceId as string)) {
      nodes.pop()
    }
    return nodes
  }

  serialize(doc: ProseNode, serializer: MarkdownSerializer): string {
    // 1打ごとに、通すかの判定と親への知らせで2回呼ばれる
    const latest = this.latest
    if (latest?.doc === doc) {
      if ('failure' in latest) throw latest.failure
      return latest.output
    }
    try {
      const output = this.write(doc, serializer, (pieces) => this.adjacent.check(pieces))
      this.latest = { doc, output }
      return output
    } catch (failure) {
      this.latest = { doc, failure }
      throw failure
    }
  }

  /** `serialize` と同じ答えを、全体を読み直して確かめて出す。保存や原文への切り替えの前の守り */
  verify(doc: ProseNode, serializer: MarkdownSerializer): string {
    return this.write(doc, serializer, verifyMarkdownPieces)
  }

  private unchangedAt(node: ProseNode, index: number): boolean {
    const against = this.initialNodes[index]!
    if (node === against) return true
    const known = this.compared.get(node)
    if (known?.against === against) return known.same
    const same = sameSourceNode(node, against)
    this.compared.set(node, { against, same })
    return same
  }

  private chunk(node: ProseNode, doc: ProseNode, serializer: MarkdownSerializer): string {
    const known = this.chunks.get(node)
    if (known !== undefined) return known
    const original = this.originals.get(node.attrs.sourceId as string)
    let chunk: string
    if (original && sameSourceNode(node, original.node)) chunk = original.slice.raw
    else if (node.type.name === 'markdown_source') chunk = node.attrs.raw as string
    else {
      const output = node.type.name === 'paragraph' && node.content.size === 0
        ? '<br />'
        : serializer(doc.type.create(null, node)).replace(/\r?\n$/, '')
      chunk = output.replace(/\r\n?/g, '\n').replace(/\n/g, this.newline)
    }
    this.chunks.set(node, chunk)
    return chunk
  }

  private write(doc: ProseNode, serializer: MarkdownSerializer, check: (pieces: MarkdownPieces) => boolean): string {
    if (this.initialDoc === null) throw new MarkdownIntegrityError('エディタを準備しています。')
    const nodes = this.documentNodes(doc)
    if (nodes.length === this.initialNodes.length && nodes.every((node, index) => this.unchangedAt(node, index))) {
      return this.source
    }
    if (nodes.length === 0) return ''
    const chunks = nodes.map((node, index) => {
      if (index !== 0 && this.originals.get(node.attrs.sourceId as string)?.slice.pinned) {
        throw new MarkdownIntegrityError('前付け情報は文書の先頭に置いてください。')
      }
      return this.chunk(node, doc, serializer)
    })
    let prefix = this.prefix
    if (this.initialNodes.length === 0 && /[\t ]$/.test(prefix)) prefix += this.newline
    const gaps: string[] = []
    for (let index = 1; index < nodes.length; index++) {
      const previous = this.originals.get(nodes[index - 1]!.attrs.sourceId as string)
      const current = this.originals.get(nodes[index]!.attrs.sourceId as string)
      gaps.push(previous && current && current.index === previous.index + 1
        ? previous.slice.gap
        : `${this.newline}${this.newline}`)
    }
    const pieces = { prefix, chunks, gaps, suffix: this.suffix }
    if (!check(pieces)) throw new MarkdownIntegrityError()
    return joinMarkdownPieces(pieces).output
  }
}
