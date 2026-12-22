import './composer-prompt-editor.css'
import { Extension, Node, type Editor, type JSONContent } from '@tiptap/core'
import { closeHistory, isHistoryTransaction } from '@tiptap/pm/history'
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { FileText } from 'lucide-react'
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, type ClipboardEventHandler, type ReactNode, type RefObject } from 'react'
import { collectAssistantCitations, serializeAssistantCitation, withAssistantCitationComment } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'
import type { ConversationDriverSkill } from '@shared/conversation/driverCatalog'
import { parseLeadingSlashCommand } from '@shared/conversation/slashCommands'
import { AssistantCitationChip, type OpenAssistantCitation } from './AssistantCitationChip'
import { ChatProjectFileLinks, resolveChatProjectFile } from './chatProjectFileLinks'
import { formatProviderSkillDisplayName } from './inlineSkills'

const COMPOSER_UNDO_GROUP_DELAY = 1000
const CLIPBOARD_EDIT_META = 'composerClipboardEdit'
const SLASH_DECORATION_PLUGIN_KEY = new PluginKey<ComposerSlashStorage>('composerSlashCommand')
const INLINE_SKILL_RE = /(?<!\S)\$([a-zA-Z0-9][a-zA-Z0-9:_-]{0,127})(?=\s|$)/gu

export interface ComposerPromptSelection {
  readonly start: number
  readonly end: number
}

export interface ComposerPromptSnapshot {
  readonly value: string
  readonly selection: ComposerPromptSelection
}

export interface ComposerPromptEditorHandle {
  readonly element: HTMLElement
  focus: () => void
  readSnapshot: () => ComposerPromptSnapshot
  setSelectionRange: (start: number, end: number) => void
}

interface ComposerPromptEditorProps {
  readonly editorRef: RefObject<ComposerPromptEditorHandle | null>
  readonly anchorRef: RefObject<HTMLDivElement>
  readonly draftKey: string
  readonly value: string
  readonly skills: readonly ConversationDriverSkill[]
  readonly allowSideChat?: boolean
  readonly disabled: boolean
  readonly placeholder: string
  readonly placeholderSuffix?: ReactNode
  readonly describedBy?: string
  readonly invalid?: boolean
  readonly suggestionListId?: string
  readonly activeSuggestionId?: string
  readonly onOpenCitation?: OpenAssistantCitation
  readonly onChange: (snapshot: ComposerPromptSnapshot, textChanged: boolean) => void
  readonly onFocus: (snapshot: ComposerPromptSnapshot) => void
  readonly onBlur: () => void
  readonly onCommandKeyDown: (event: KeyboardEvent) => void
  readonly onPaste: ClipboardEventHandler<HTMLDivElement>
}

type ComposerChangeKind = 'insert' | 'delete' | 'other'

function changeKindOf(transaction: Transaction): ComposerChangeKind | null {
  if (!transaction.docChanged) return null
  const uiEvent = transaction.getMeta('uiEvent')
  if (uiEvent === 'paste' || uiEvent === 'drop' || uiEvent === 'cut' || transaction.getMeta(CLIPBOARD_EDIT_META)) return 'other'
  if (transaction.getMeta('composition') != null) return 'insert'
  let kind: ComposerChangeKind | null = null
  for (const step of transaction.steps) {
    if (!(step instanceof ReplaceStep)) return 'other'
    const inserts = step.slice.size > 0
    const deletes = step.to > step.from
    const stepKind = inserts && !deletes ? 'insert' : deletes && !inserts ? 'delete' : 'other'
    if (kind !== null && kind !== stepKind) return 'other'
    kind = stepKind
  }
  return kind
}

const ComposerUndoGroupingExtension = Extension.create({
  name: 'composerUndoGrouping',
  addProseMirrorPlugins() {
    let previous: ComposerChangeKind | null = null
    return [new Plugin({
      filterTransaction(transaction) {
        if (transaction.getMeta('addToHistory') === false) return true
        if (isHistoryTransaction(transaction)) previous = 'other'
        else {
          const kind = changeKindOf(transaction)
          if (kind !== null) {
            if (previous !== null && (kind !== previous || kind === 'other')) closeHistory(transaction)
            previous = kind
          }
        }
        return true
      },
    })]
  },
})

const ComposerSkillExtension = Node.create({
  name: 'composer-skill',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { source: { default: '' }, label: { default: '' } }
  },
  renderHTML({ node }) {
    return ['span', {
      'data-slot': 'context-chip',
      'data-kind': 'skill',
      contenteditable: 'false',
      title: node.attrs.source,
    }, ['span', { 'data-slot': 'context-chip-label' }, node.attrs.label]]
  },
  renderText({ node }) {
    return node.attrs.source
  },
})

const CitationSourceContext = createContext<OpenAssistantCitation | undefined>(undefined)

function selectionAfterCitationRemoved(doc: ProseMirrorNode, preferredPos: number): Selection {
  const clamped = Math.max(0, Math.min(preferredPos, doc.content.size))
  const direct = Selection.near(doc.resolve(clamped), 1)
  if (direct instanceof TextSelection) return direct
  let targetPos: number | null = null
  doc.forEach((node, offset) => {
    if (targetPos !== null || !node.isTextblock) return
    if (offset >= clamped) targetPos = offset + 1
  })
  if (targetPos !== null) return TextSelection.create(doc, targetPos)
  return Selection.near(doc.resolve(clamped), -1)
}

function removeCitationNode(editor: Editor, pos: number, nodeSize: number): void {
  const { state, view } = editor
  const { doc, schema } = state
  if (pos < 0 || pos + nodeSize > doc.content.size) return
  const tr = state.tr
  if (doc.childCount === 1) {
    tr.replaceWith(0, doc.content.size, schema.nodes.paragraph.create())
    tr.setSelection(TextSelection.create(tr.doc, 1))
  } else {
    tr.delete(pos, pos + nodeSize)
    tr.setSelection(selectionAfterCitationRemoved(tr.doc, pos))
  }
  view.dispatch(tr.scrollIntoView())
  view.dom.focus({ preventScroll: true })
}

function ComposerCitationNodeView({ node, updateAttributes, editor, getPos, selected }: NodeViewProps) {
  const onOpenSource = useContext(CitationSourceContext)
  const citation = node.attrs.citation as AssistantCitation
  return (
    <NodeViewWrapper as="div" className="conversation-citation-node" contentEditable={false}
      data-slot="context-chip" data-kind="citation" data-selected={selected ? 'true' : undefined}>
      <AssistantCitationChip
        citation={citation}
        onOpenSource={onOpenSource}
        onRemove={() => {
          const pos = getPos()
          if (typeof pos === 'number') removeCitationNode(editor, pos, node.nodeSize)
        }}
        onSave={comment => {
          const updated = withAssistantCitationComment(citation, comment)
          updateAttributes({ citation: updated, source: serializeAssistantCitation(updated) })
        }}
      />
    </NodeViewWrapper>
  )
}

const ComposerCitationExtension = Node.create({
  name: 'composer-citation',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return { source: { default: '' }, citation: { default: null } }
  },
  renderHTML({ node }) {
    return ['div', { contenteditable: 'false', 'data-kind': 'citation' }, node.attrs.source]
  },
  renderText({ node }) {
    return node.attrs.source
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerCitationNodeView, {
      stopEvent: ({ event }) => event.target instanceof Element && event.target.closest('button') !== null,
    })
  },
})

function ComposerFileNodeView({ node }: NodeViewProps) {
  const links = useContext(ChatProjectFileLinks)
  const file = links?.root ? resolveChatProjectFile(node.attrs.href, links.root) : null
  const label = <><FileText size={14} aria-hidden="true" /><span data-slot="context-chip-label">{node.attrs.label}</span></>
  return <NodeViewWrapper as="span" contentEditable={false} data-slot="context-chip" data-kind="file">
    {links?.open && file ? <button className="conversation-composer-file-chip" type="button" title={file.path}
      onMouseDown={event => event.preventDefault()} onClick={() => links.open?.(file)}>{label}</button>
      : <span className="conversation-composer-file-chip">{label}</span>}
  </NodeViewWrapper>
}

const ComposerFileExtension = Node.create({
  name: 'composer-file',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { source: { default: '' }, href: { default: '' }, label: { default: '' } }
  },
  renderHTML({ node }) { return ['span', { contenteditable: 'false' }, node.attrs.source] },
  renderText({ node }) { return node.attrs.source },
  addNodeView() { return ReactNodeViewRenderer(ComposerFileNodeView) },
})

interface ComposerSlashStorage {
  allowSideChat: boolean
  skillNames: Set<string>
}

function buildComposerCommandDecorations(
  doc: ProseMirrorNode,
  storage: ComposerSlashStorage,
): DecorationSet {
  const decorations: Decoration[] = []
  let foundFirstContentLine = false

  doc.forEach((block, blockOffset) => {
    if (block.type.name !== 'paragraph') {
      foundFirstContentLine = true
      return
    }
    const paragraph = block
    if (!foundFirstContentLine) {
      let hasNonTextChild = false
      let leadingText = ''
      for (let index = 0; index < paragraph.childCount; index++) {
        const child = paragraph.child(index)
        if (!child.isText) {
          hasNonTextChild = true
          break
        }
        leadingText += child.text ?? ''
      }
      if (hasNonTextChild || leadingText.trim().length > 0) {
        foundFirstContentLine = true
        if (leadingText) {
          const command = parseLeadingSlashCommand(leadingText, {
            allowSideChat: storage.allowSideChat,
          })
          if (command) {
            const lineStart = blockOffset + 1
            decorations.push(Decoration.inline(lineStart + command.start, lineStart + command.end, {
              class: 'composer-slash-command',
              'data-command-kind': command.kind,
              'data-command-icon': command.icon,
              title: command.description,
            }))
          }
        }
      }
    }

    if (storage.skillNames.size === 0) return
    paragraph.forEach((child, childOffset) => {
      if (!child.isText || !child.text) return
      const textStart = blockOffset + 1 + childOffset
      for (const match of child.text.matchAll(INLINE_SKILL_RE)) {
        if (!storage.skillNames.has(match[1])) continue
        const from = textStart + match.index
        decorations.push(Decoration.inline(from, from + match[0].length, {
          class: 'composer-inline-skill',
          'data-slot': 'context-chip',
          'data-kind': 'skill',
        }))
      }
    })
  })

  return decorations.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

const ComposerSlashCommandExtension = Extension.create({
  name: 'composerSlashCommand',
  addProseMirrorPlugins() {
    return [new Plugin<ComposerSlashStorage>({
      key: SLASH_DECORATION_PLUGIN_KEY,
      state: {
        init: () => ({ allowSideChat: false, skillNames: new Set<string>() }),
        apply(transaction, previous) {
          const next = transaction.getMeta(SLASH_DECORATION_PLUGIN_KEY) as ComposerSlashStorage | undefined
          return next ?? previous
        },
      },
      props: {
        decorations(state) {
          const config = SLASH_DECORATION_PLUGIN_KEY.getState(state)
          return config ? buildComposerCommandDecorations(state.doc, config) : DecorationSet.empty
        },
      },
    })]
  },
})

const PLAIN_TEXT_EXTENSIONS = [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    listItem: false,
    link: false,
    orderedList: false,
    underline: false,
    dropcursor: false,
    gapcursor: false,
    trailingNode: false,
    code: false,
    listKeymap: false,
    undoRedo: { newGroupDelay: COMPOSER_UNDO_GROUP_DELAY },
    italic: false,
    bold: false,
    strike: false,
  }),
  ComposerUndoGroupingExtension,
  ComposerSlashCommandExtension,
  ComposerSkillExtension,
  ComposerCitationExtension,
  ComposerFileExtension,
]

function buildDocJson(value: string, skills: readonly ConversationDriverSkill[]): JSONContent {
  const labels = new Map(skills.map(skill => [skill.name, formatProviderSkillDisplayName(skill)]))
  const blocks: JSONContent[] = []
  const buildInlineContent = (text: string): JSONContent[] => {
    const content: JSONContent[] = []
    const pushText = (chunk: string) => { if (chunk) content.push({ type: 'text', text: chunk }) }
    const pushTextAndFiles = (chunk: string): void => {
      let offset = 0
      for (const match of chunk.matchAll(/\[((?:\\.|[^\]\\]){1,512})\]\((\.\/[^)\s]+)\)/gu)) {
        try {
          const label = match[1].replace(/\\(.)/gu, '$1')
          const href = match[2]
          if (decodeURIComponent(href).split('/').at(-1) !== label) continue
          pushText(chunk.slice(offset, match.index))
          content.push({ type: 'composer-file', attrs: { source: match[0], href, label } })
          offset = match.index + match[0].length
        } catch { continue }
      }
      pushText(chunk.slice(offset))
    }
    let offset = 0
    for (const match of text.matchAll(/(?<!\S)\$([a-zA-Z0-9][a-zA-Z0-9:_-]{0,127})(?=\s|$)/gu)) {
      const label = labels.get(match[1])
      if (!label) continue
      pushTextAndFiles(text.slice(offset, match.index))
      content.push({ type: 'composer-skill', attrs: { source: match[0], label } })
      offset = match.index + match[0].length
    }
    pushTextAndFiles(text.slice(offset))
    return content
  }

  for (const line of value.split('\n')) {
    const citations = collectAssistantCitations(line)
    if (citations.length === 0) {
      blocks.push({ type: 'paragraph', content: buildInlineContent(line) })
      continue
    }
    let offset = 0
    for (const match of citations) {
      const before = line.slice(offset, match.start)
      if (before.trim()) blocks.push({ type: 'paragraph', content: buildInlineContent(before) })
      blocks.push({ type: 'composer-citation', attrs: { source: match.source, citation: match.citation } })
      offset = match.end
    }
    const after = line.slice(offset)
    if (after.trim()) blocks.push({ type: 'paragraph', content: buildInlineContent(after) })
  }

  return { type: 'doc', content: blocks.length > 0 ? blocks : [{ type: 'paragraph', content: [] }] }
}

interface ComposerDocRun {
  readonly pmStart: number
  readonly pmEnd: number
  readonly source: string
}

function serializeEditorDoc(doc: ProseMirrorNode) {
  const runs: ComposerDocRun[] = []
  let prevBlock: ProseMirrorNode | null = null
  doc.forEach((block, blockOffset, index) => {
    if (index !== 0 && prevBlock) {
      const pmStart = prevBlock.isTextblock ? blockOffset - 1 : blockOffset
      const pmEnd = block.isTextblock ? blockOffset + 1 : blockOffset
      runs.push({ pmStart, pmEnd, source: '\n' })
    }
    if (block.type.name === 'composer-citation') {
      const source = block.attrs.source
      if (typeof source === 'string' && source) {
        runs.push({ pmStart: blockOffset, pmEnd: blockOffset + block.nodeSize, source })
      }
    } else {
      block.forEach((node, childOffset) => {
        const pmStart = blockOffset + 1 + childOffset
        const source = node.isText ? node.text ?? '' : node.type.name === 'hardBreak' ? '\n' : node.attrs.source
        if (typeof source === 'string' && source) runs.push({ pmStart, pmEnd: pmStart + node.nodeSize, source })
      })
    }
    prevBlock = block
  })
  return { value: runs.map(run => run.source).join(''), runs }
}

function createSafeSelection(doc: ProseMirrorNode, from: number, to: number): Selection {
  const maxPos = doc.content.size
  const clampedFrom = Math.max(0, Math.min(from, maxPos))
  const clampedTo = Math.max(0, Math.min(to, maxPos))
  if (clampedFrom === clampedTo) {
    return Selection.near(doc.resolve(clampedFrom), 1)
  }
  try {
    return TextSelection.create(doc, clampedFrom, clampedTo)
  } catch {
    return Selection.near(doc.resolve(clampedFrom), 1)
  }
}

function pmToSource(runs: readonly ComposerDocRun[], position: number): number {
  let offset = 0
  for (const { pmStart, pmEnd, source } of runs) {
    if (position <= pmStart) return offset
    if (position < pmEnd) return offset + Math.min(position - pmStart, source.length)
    offset += source.length
  }
  return offset
}

function sourceToPm(runs: readonly ComposerDocRun[], position: number): number {
  let offset = 0
  for (const { pmStart, pmEnd, source } of runs) {
    if (position <= offset) return pmStart
    if (position < offset + source.length) return Math.min(pmStart + position - offset, pmEnd)
    offset += source.length
  }
  return runs.at(-1)?.pmEnd ?? 1
}

function readSnapshot(editor: Editor): ComposerPromptSnapshot {
  const { value, runs } = serializeEditorDoc(editor.state.doc)
  const { from, to } = editor.state.selection
  return { value, selection: { start: pmToSource(runs, from), end: pmToSource(runs, to) } }
}

export function ComposerPromptEditorTiptap(props: ComposerPromptEditorProps) {
  const latest = useRef(props)
  latest.current = props
  const applying = useRef(false)
  const owner = useRef(props.draftKey)
  const pendingSelection = useRef<{ owner: string; value: string; start: number; end: number }>()
  const editorAttributes: Record<string, string> = {
    class: 'composer-tiptap my-scrollbar',
    'data-testid': 'composer-editor',
    'aria-label': '消息',
    'aria-multiline': 'true',
    'aria-readonly': String(props.disabled),
    role: 'textbox',
  }
  if (props.describedBy) editorAttributes['aria-describedby'] = props.describedBy
  if (props.invalid) editorAttributes['aria-invalid'] = 'true'
  if (props.suggestionListId) Object.assign(editorAttributes, {
    'aria-autocomplete': 'list', 'aria-controls': props.suggestionListId,
    ...(props.activeSuggestionId ? { 'aria-activedescendant': props.activeSuggestionId } : {}),
  })

  const editor = useEditor({
    extensions: PLAIN_TEXT_EXTENSIONS,
    content: buildDocJson(props.value, props.skills),
    editable: !props.disabled,
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: editorAttributes,
      handleKeyDown(view, event) {
        if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229 || view.composing)) {
          event.stopPropagation()
          return true
        }
        latest.current.onCommandKeyDown(event)
        if (event.defaultPrevented || view.composing || event.altKey || event.ctrlKey || event.metaKey) {
          return event.defaultPrevented
        }
        const { selection, doc, schema } = view.state
        if (selection instanceof NodeSelection && selection.node.type.name === 'composer-citation') {
          if (event.key === 'Backspace' || event.key === 'Delete') {
            event.preventDefault()
            const tr = view.state.tr
            if (doc.childCount === 1) {
              tr.replaceWith(0, doc.content.size, schema.nodes.paragraph.create())
              tr.setSelection(TextSelection.create(tr.doc, 1))
            } else {
              tr.delete(selection.from, selection.to)
              tr.setSelection(selectionAfterCitationRemoved(tr.doc, selection.from))
            }
            view.dispatch(tr.scrollIntoView())
            return true
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowRight' || (event.key === 'Enter' && event.shiftKey)) {
            event.preventDefault()
            const after = doc.resolve(selection.to).nodeAfter
            if (after) {
              const nextSel = after.type.name === 'composer-citation'
                ? NodeSelection.create(doc, selection.to)
                : Selection.near(doc.resolve(selection.to), 1)
              view.dispatch(view.state.tr.setSelection(nextSel).scrollIntoView())
            } else {
              const tr = view.state.tr.insert(selection.to, schema.nodes.paragraph.create())
              tr.setSelection(TextSelection.create(tr.doc, selection.to + 1))
              view.dispatch(tr.scrollIntoView())
            }
            return true
          }
          if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            event.preventDefault()
            if (selection.from > 0) {
              const before = doc.resolve(selection.from).nodeBefore
              if (before) {
                const prevSel = before.type.name === 'composer-citation'
                  ? NodeSelection.create(doc, selection.from - before.nodeSize)
                  : Selection.near(doc.resolve(selection.from), -1)
                view.dispatch(view.state.tr.setSelection(prevSel).scrollIntoView())
              }
            }
            return true
          }
          return false
        }
        if (event.shiftKey) return false
        if (selection instanceof TextSelection && selection.empty) {
          if ((event.key === 'Backspace' || event.key === 'ArrowLeft') && selection.$from.parentOffset === 0) {
            const blockIndex = selection.$from.index(0)
            if (blockIndex > 0) {
              const prevBlock = doc.child(blockIndex - 1)
              if (prevBlock.type.name === 'composer-citation') {
                event.preventDefault()
                const prevPos = selection.$from.before(1) - prevBlock.nodeSize
                view.dispatch(view.state.tr.setSelection(NodeSelection.create(doc, prevPos)).scrollIntoView())
                return true
              }
            }
          }
          if (event.key === 'ArrowRight' && selection.$from.parentOffset === selection.$from.parent.content.size) {
            const blockIndex = selection.$from.index(0)
            if (blockIndex + 1 < doc.childCount) {
              const nextBlock = doc.child(blockIndex + 1)
              if (nextBlock.type.name === 'composer-citation') {
                event.preventDefault()
                const nextPos = selection.$from.after(1)
                view.dispatch(view.state.tr.setSelection(NodeSelection.create(doc, nextPos)).scrollIntoView())
                return true
              }
            }
          }
        }
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return false
        const direction = event.key === 'ArrowLeft' ? -1 : 1
        const adjacent = direction === -1 ? selection.$from.nodeBefore : selection.$from.nodeAfter
        if (!selection.empty || !adjacent?.type.name.startsWith('composer-')) return false
        event.preventDefault()
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, selection.from + direction)))
        return true
      },
      handlePaste(view, event) {
        const content = event.clipboardData?.getData('text/plain')
        if (content === undefined) return false
        event.preventDefault()
        if (content) {
          const { schema } = view.state
          const nodes = (buildDocJson(content.replace(/\r\n?/gu, '\n'), latest.current.skills).content ?? [])
            .map(node => schema.nodeFromJSON(node))
          if (nodes.length > 0) {
            const openStart = nodes[0].isTextblock ? 1 : 0
            const openEnd = nodes[nodes.length - 1].isTextblock ? 1 : 0
            const slice = new Slice(Fragment.fromArray(nodes), openStart, openEnd)
            view.dispatch(view.state.tr.replaceSelection(slice).setMeta(CLIPBOARD_EDIT_META, 'paste').scrollIntoView())
          }
        }
        return true
      },
      clipboardTextSerializer(_slice, view) {
        if (view.state.selection instanceof NodeSelection && view.state.selection.node.type.name === 'composer-citation') {
          return String(view.state.selection.node.attrs.source ?? '')
        }
        const { value, runs } = serializeEditorDoc(view.state.doc)
        return value.slice(pmToSource(runs, view.state.selection.from), pmToSource(runs, view.state.selection.to))
      },
    },
    onCreate: ({ editor: created }) => {
      if (created.isDestroyed) return
      applying.current = true
      try {
        created.view.dispatch(
          created.state.tr
            .setMeta(SLASH_DECORATION_PLUGIN_KEY, {
              allowSideChat: Boolean(latest.current.allowSideChat),
              skillNames: new Set(latest.current.skills.map(skill => skill.name)),
            } satisfies ComposerSlashStorage)
            .setMeta('addToHistory', false),
        )
      } finally {
        applying.current = false
      }
    },
    onUpdate: ({ editor: updated }) => {
      if (!applying.current) latest.current.onChange(readSnapshot(updated), true)
    },
    onSelectionUpdate: ({ editor: updated, transaction }) => {
      if (!applying.current && !transaction.docChanged) latest.current.onChange(readSnapshot(updated), false)
    },
    onFocus: ({ editor: focused }) => latest.current.onFocus(readSnapshot(focused)),
    onBlur: () => latest.current.onBlur(),
  }, [props.draftKey])

  useLayoutEffect(() => {
    if (!editor || !editor.isInitialized) return
    editor.view.setProps({ attributes: editorAttributes })
  })

  useLayoutEffect(() => {
    if (editor && editor.isEditable === props.disabled) editor.setEditable(!props.disabled, false)
  }, [editor, props.disabled])

  useLayoutEffect(() => {
    if (!editor || !editor.isInitialized || editor.isDestroyed) return
    applying.current = true
    try {
      editor.view.dispatch(
        editor.state.tr
          .setMeta(SLASH_DECORATION_PLUGIN_KEY, {
            allowSideChat: Boolean(props.allowSideChat),
            skillNames: new Set(props.skills.map(skill => skill.name)),
          } satisfies ComposerSlashStorage)
          .setMeta('addToHistory', false),
      )
    } finally {
      applying.current = false
    }
  }, [editor, props.allowSideChat, props.skills])

  useLayoutEffect(() => {
    if (!editor) return
    let current = true
    queueMicrotask(() => {
      if (!current || editor.isDestroyed) return
      const ownerChanged = owner.current !== props.draftKey
      owner.current = props.draftKey
      const pending = pendingSelection.current
      pendingSelection.current = undefined
      const preferred = pending?.owner === props.draftKey && pending.value === props.value ? pending : undefined
      const snapshot = readSnapshot(editor)
      if (!ownerChanged && snapshot.value === props.value && !preferred) return
      applying.current = true
      try {
        const transaction = editor.state.tr
        if (snapshot.value !== props.value) {
          const next = editor.state.schema.nodeFromJSON(buildDocJson(props.value, props.skills))
          transaction.replaceWith(0, editor.state.doc.content.size, next.content)
        }
        const runs = serializeEditorDoc(transaction.doc).runs
        const target = ownerChanged ? props.value.length : Math.min(snapshot.selection.start, props.value.length)
        transaction.setSelection(createSafeSelection(
          transaction.doc, sourceToPm(runs, preferred?.start ?? target), sourceToPm(runs, preferred?.end ?? target),
        ))
        const history = transaction.docChanged && !ownerChanged && Boolean(props.value)
        editor.view.dispatch(closeHistory(transaction.setMeta('addToHistory', history)))
      } finally {
        applying.current = false
      }
    })
    return () => { current = false }
  }, [editor, props.draftKey, props.skills, props.value])

  useImperativeHandle(props.editorRef, () => editor ? {
    get element() { return editor.view.dom },
    focus: () => editor.view.dom.focus({ preventScroll: true }),
    readSnapshot: () => readSnapshot(editor),
    setSelectionRange(start, end) {
      const { state, view } = editor
      const { value, runs } = serializeEditorDoc(state.doc)
      if (latest.current.value !== value) {
        pendingSelection.current = { owner: latest.current.draftKey, value: latest.current.value, start, end }
        return
      }
      const selection = createSafeSelection(state.doc, sourceToPm(runs, start), sourceToPm(runs, end))
      if (!selection.eq(state.selection)) view.dispatch(state.tr.setSelection(selection))
    },
  } : null, [editor])

  return (
    <CitationSourceContext.Provider value={props.onOpenCitation}>
      <div
        ref={props.anchorRef}
        className="conversation-composer-prompt"
        onMouseDown={event => {
          if (!editor || editor.isDestroyed || props.disabled) return
          if (event.target !== event.currentTarget && event.target !== editor.view.dom) return
          const { doc, schema } = editor.state
          if (doc.lastChild?.type.name !== 'composer-citation') return
          event.preventDefault()
          const endPos = doc.content.size
          const tr = editor.state.tr.insert(endPos, schema.nodes.paragraph.create())
          tr.setSelection(TextSelection.create(tr.doc, endPos + 1))
          editor.view.dispatch(tr.scrollIntoView())
          editor.view.dom.focus({ preventScroll: true })
        }}
      >
        <EditorContent editor={editor} className="conversation-composer-editor" onPasteCapture={props.onPaste} />
        {!props.value && (
          <div className="conversation-composer-placeholder" aria-hidden="true">
            <span>{props.placeholder}</span>
            {props.placeholderSuffix}
          </div>
        )}
      </div>
    </CitationSourceContext.Provider>
  )
}
