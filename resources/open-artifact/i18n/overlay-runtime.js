/**
 * Crux Open Artifact 轻量级中文 UI 覆盖层（方案 B）
 *
 * 设计原则：
 * 1. 非侵入：不修改上游编辑器压缩 JS，仅对编辑器 Chrome 控件的文本与提示属性做精确映射；
 * 2. 零误翻：严格排除画布正文、可编辑内容区、代码块、输入框与预览 iframe，绝不改写用户内容；
 * 3. 可演进：若未来团队切换至 Fork 自研构建（方案 C）并声明 nativeLocales，构建期自动跳过注入。
 */
(function installCruxOpenArtifactI18n() {
  const payload = globalThis.__CRUX_OA_I18N_PAYLOAD__
  if (!payload || typeof payload !== 'object') return

  const locale = typeof payload.locale === 'string' ? payload.locale : 'zh-CN'
  const editorType = typeof payload.editorType === 'string' ? payload.editorType : 'unknown'
  const exactMap = payload.exact && typeof payload.exact === 'object' ? payload.exact : Object.create(null)
  const rawPatterns = Array.isArray(payload.patterns) ? payload.patterns : []

  const compiledPatterns = []
  for (let i = 0; i < rawPatterns.length; i += 1) {
    const item = rawPatterns[i]
    if (!item || typeof item.source !== 'string' || typeof item.replace !== 'string') continue
    try {
      compiledPatterns.push({
        regex: new RegExp(item.source, typeof item.flags === 'string' ? item.flags : ''),
        replace: item.replace
      })
    } catch {
      // 忽略无效正则，避免阻断编辑器加载
    }
  }

  const STORAGE_KEY = 'crux.openArtifact.i18n.enabled'
  const shouldActivateByDefault = () => {
    try {
      const override = globalThis.localStorage?.getItem(STORAGE_KEY)
      if (override === '0' || override === 'false') return false
      if (override === '1' || override === 'true') return true
    } catch {
      // 沙箱 iframe 可能限制 localStorage，回退到默认开启
    }
    const navLang = typeof navigator !== 'undefined' ? (navigator.language || '') : ''
    const docLang = typeof document !== 'undefined' ? (document.documentElement?.lang || '') : ''
    return /^zh\b/i.test(locale) && (!navLang || /^zh\b/i.test(navLang) || /^zh\b/i.test(docLang))
  }

  let enabled = shouldActivateByDefault()

  // 严格排除用户内容与代码编辑容器，防止误翻用户自行书写的英文内容
  const EXCLUDED_CONTAINER_SELECTOR = [
    'script',
    'style',
    'noscript',
    'svg',
    'math',
    'code',
    'pre',
    'kbd',
    'textarea',
    'input',
    'select',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '.ProseMirror',
    '.tiptap',
    '.cm-editor',
    '.monaco-editor',
    '[data-crux-i18n-ignore]',
    '[data-slide-canvas]',
    '.slide-canvas',
    '[data-user-content]'
  ].join(',')

  const TRANSLATABLE_ATTRS = ['title', 'aria-label', 'placeholder', 'data-tooltip', 'data-placeholder']
  const SHORTCUT_PAREN_RE = /^(.+?)\s*\(([A-Za-z0-9⌘⌥⇧⌃+/\-·,\s]{1,24})\)$/
  const SHORTCUT_DOT_RE = /^(.+?)\s*[·•]\s*([A-Za-z0-9⌘⌥⇧⌃+/\-\s]{1,20})$/
  const HAS_ASCII_LETTER_RE = /[A-Za-z]/

  const textRecords = new WeakMap()
  const attrRecords = new WeakMap()
  const mergedElRecords = new WeakMap()

  function normalizeText(value) {
    return value.trim().replace(/\s+/g, ' ')
  }

  function lookupCore(core) {
    if (!core || core.length < 2 || core.length > 180) return null
    if (!HAS_ASCII_LETTER_RE.test(core)) return null

    if (Object.prototype.hasOwnProperty.call(exactMap, core)) {
      return exactMap[core]
    }

    // 处理带括号快捷键提示的按钮或 Tooltip，例如 "Select (V)" / "Undo (Ctrl+Z)"
    const parenMatch = SHORTCUT_PAREN_RE.exec(core)
    if (parenMatch) {
      const base = parenMatch[1].trim()
      const shortcut = parenMatch[2].trim()
      if (Object.prototype.hasOwnProperty.call(exactMap, base)) {
        return `${exactMap[base]} (${shortcut})`
      }
    }

    // 处理以中点分隔快捷键的提示，例如 "Artboard · B"
    const dotMatch = SHORTCUT_DOT_RE.exec(core)
    if (dotMatch) {
      const base = dotMatch[1].trim()
      const shortcut = dotMatch[2].trim()
      if (Object.prototype.hasOwnProperty.call(exactMap, base)) {
        return `${exactMap[base]} · ${shortcut}`
      }
    }

    for (let i = 0; i < compiledPatterns.length; i += 1) {
      const entry = compiledPatterns[i]
      if (entry.regex.test(core)) {
        const replaced = core.replace(entry.regex, entry.replace)
        if (replaced !== core) return replaced
      }
    }
    return null
  }

  function translateString(raw) {
    if (typeof raw !== 'string' || !raw) return null
    const core = normalizeText(raw)
    const translated = lookupCore(core)
    if (!translated || translated === core) return null
    const leading = raw.match(/^\s*/)?.[0] ?? ''
    const trailing = raw.match(/\s*$/)?.[0] ?? ''
    return `${leading}${translated}${trailing}`
  }

  function isExcludedElement(el) {
    if (!el || el.nodeType !== 1) return true
    if (el.isContentEditable) return true
    try {
      return Boolean(el.closest(EXCLUDED_CONTAINER_SELECTOR))
    } catch {
      return false
    }
  }

  function isExcludedForAttributes(el) {
    if (!el || el.nodeType !== 1) return true
    // input / textarea 自身的 placeholder 与 aria-label 仍需汉化，但排除位于正文编辑器内部的元素
    const tag = el.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const parent = el.parentElement
      if (parent && parent.isContentEditable) return true
      return Boolean(el.closest('[data-crux-i18n-ignore], .ProseMirror, .tiptap, .cm-editor, .monaco-editor'))
    }
    if (el.isContentEditable) return true
    return Boolean(el.closest('[data-crux-i18n-ignore], .ProseMirror, .tiptap, .cm-editor, .monaco-editor, [data-slide-canvas]'))
  }

  function processTextNode(node) {
    if (!enabled || !node || node.nodeType !== 3) return
    const parent = node.parentElement
    if (!parent || isExcludedElement(parent)) return
    const current = node.nodeValue
    if (!current) return
    const prev = textRecords.get(node)
    if (prev && prev.translated === current) return
    const next = translateString(current)
    if (!next || next === current) return
    textRecords.set(node, { source: current, translated: next })
    node.nodeValue = next
  }

  function processElementAttributes(el) {
    if (!enabled || !el || el.nodeType !== 1) return
    const excluded = isExcludedForAttributes(el)
    let map = attrRecords.get(el)
    for (let i = 0; i < TRANSLATABLE_ATTRS.length; i += 1) {
      const attr = TRANSLATABLE_ATTRS[i]
      // 在正文容器内部仅允许翻译只读空态提示属性 data-placeholder，绝不触碰正文内容
      if (excluded && attr !== 'data-placeholder') continue
      if (!el.hasAttribute(attr)) continue
      const current = el.getAttribute(attr)
      if (!current) continue
      const prev = map ? map[attr] : undefined
      if (prev && prev.translated === current) continue
      const next = translateString(current)
      if (!next || next === current) continue
      if (!map) {
        map = Object.create(null)
        attrRecords.set(el, map)
      }
      map[attr] = { source: current, translated: next }
      el.setAttribute(attr, next)
    }
  }

  /**
   * 处理 React 动态插值拆出的多个相邻纯文本子节点（如 `<button>Ask {agentName}</button>`）。
   * 按节点分别记录源片段与已写译文：当 React 局部更新某一子节点（如 Agent -> Crux）时，
   * 自动还原未变动子节点的源片段重新拼接再翻译，绝不增删 DOM 节点，保持 React Fiber 引用完好。
   */
  function processMergedTextElement(el) {
    if (!enabled || !el || el.nodeType !== 1 || isExcludedElement(el)) return
    const children = el.childNodes
    if (!children || children.length < 2 || children.length > 8) return

    const prevRecord = mergedElRecords.get(el)
    const rawParts = []
    let changedSinceLast = !prevRecord || prevRecord.writtenParts.length !== children.length

    for (let i = 0; i < children.length; i += 1) {
      if (children[i].nodeType !== 3) return
      const curVal = children[i].nodeValue || ''
      if (prevRecord && i < prevRecord.writtenParts.length && curVal === prevRecord.writtenParts[i]) {
        rawParts.push(prevRecord.sourceParts[i])
      } else {
        changedSinceLast = true
        rawParts.push(curVal)
      }
    }
    if (!changedSinceLast) return

    const combined = rawParts.join('')
    const next = translateString(combined)
    if (!next || next === combined) return

    const writtenParts = [next]
    children[0].nodeValue = next
    textRecords.set(children[0], { source: rawParts[0], translated: next })
    for (let i = 1; i < children.length; i += 1) {
      writtenParts.push('')
      children[i].nodeValue = ''
      textRecords.set(children[i], { source: rawParts[i], translated: '' })
    }
    mergedElRecords.set(el, { sourceParts: rawParts, writtenParts })
  }

  function scanSubtree(root) {
    if (!enabled || !root) return
    if (root.nodeType === 3) {
      if (root.parentElement) processMergedTextElement(root.parentElement)
      processTextNode(root)
      return
    }
    if (root.nodeType !== 1 && root.nodeType !== 11) return
    if (root.nodeType === 1) {
      processElementAttributes(root)
      if (!isExcludedElement(root)) processMergedTextElement(root)
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      if (current.nodeType === 1) {
        processElementAttributes(current)
        processMergedTextElement(current)
      } else if (current.nodeType === 3) {
        processTextNode(current)
      }
      current = walker.nextNode()
    }
  }

  const pendingNodes = new Set()
  let rafHandle = 0

  function flushPending() {
    rafHandle = 0
    if (!enabled) {
      pendingNodes.clear()
      return
    }
    const batch = Array.from(pendingNodes)
    pendingNodes.clear()
    for (let i = 0; i < batch.length; i += 1) {
      const node = batch[i]
      if (!node || !node.isConnected) continue
      scanSubtree(node)
    }
  }

  function scheduleNode(node) {
    if (!enabled || !node) return
    pendingNodes.add(node)
    if (!rafHandle) {
      rafHandle = requestAnimationFrame(flushPending)
    }
  }

  function startObserver() {
    if (!document.body && !document.documentElement) return
    const target = document.body || document.documentElement
    if (enabled && document.documentElement) {
      document.documentElement.lang = locale
    }
    scanSubtree(target)
    const observer = new MutationObserver((mutations) => {
      if (!enabled) return
      for (let i = 0; i < mutations.length; i += 1) {
        const m = mutations[i]
        if (m.type === 'characterData') {
          scheduleNode(m.target)
        } else if (m.type === 'attributes') {
          scheduleNode(m.target)
        } else if (m.type === 'childList') {
          for (let j = 0; j < m.addedNodes.length; j += 1) {
            scheduleNode(m.addedNodes[j])
          }
        }
      }
    })
    observer.observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: TRANSLATABLE_ATTRS
    })
  }

  globalThis.__CRUX_OPEN_ARTIFACT_I18N__ = Object.freeze({
    mode: 'overlay',
    locale,
    editorType,
    fingerprint: typeof payload.fingerprint === 'string' ? payload.fingerprint : '',
    get enabled() {
      return enabled
    },
    setEnabled(next) {
      enabled = Boolean(next)
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, enabled ? '1' : '0')
      } catch {
        // 忽略存储限制
      }
      if (enabled && document.body) {
        scanSubtree(document.body)
      }
    },
    translate: translateString
  })

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true })
  } else {
    startObserver()
  }
})()
