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

  const observedShadowRoots = new WeakSet()

  function observeShadowRoot(shadowRoot) {
    if (!enabled || !shadowRoot || observedShadowRoots.has(shadowRoot)) return
    observedShadowRoots.add(shadowRoot)
    scanSubtree(shadowRoot)
    try {
      const srObserver = new MutationObserver((mutations) => {
        if (!enabled) return
        for (let i = 0; i < mutations.length; i += 1) {
          const m = mutations[i]
          if (m.type === 'characterData' || m.type === 'attributes') {
            scheduleNode(m.target)
          } else if (m.type === 'childList') {
            for (let j = 0; j < m.addedNodes.length; j += 1) {
              scheduleNode(m.addedNodes[j])
            }
          }
        }
      })
      srObserver.observe(shadowRoot, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: TRANSLATABLE_ATTRS
      })
    } catch {
      // 忽略无法观测的 ShadowRoot
    }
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
      if (root.shadowRoot && !isExcludedElement(root)) observeShadowRoot(root.shadowRoot)
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      if (current.nodeType === 1) {
        processElementAttributes(current)
        processMergedTextElement(current)
        if (current.shadowRoot && !isExcludedElement(current)) observeShadowRoot(current.shadowRoot)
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

  /**
   * Crux 宿主桥接层（仅在嵌入 Crux iframe 时激活）：
   * 1. 设计产物首次打开自动切入可编辑画布模式，演示模式左上角按钮显式标为「返回编辑」，且单画板点击预览直达演示；
   * 2. 将编辑器内建的「Ask Crux」底部输入框收敛到 Crux 单一主输入框；
   * 3. 复用 Open Artifact 原生批注引擎（无外挂冲突层），把原生批注按钮直接融入画布编辑栏并同步待处理批注到 Crux 主输入框；
   * 4. 实时上报编辑器左右抽屉面板宽度，让 Crux 全屏悬浮输入框精准居中在画布展示区中央。
   */
  function installCruxHostBridge() {
    let isEmbedded = false
    try {
      isEmbedded = Boolean(globalThis.top && globalThis.top !== globalThis.window)
    } catch {
      isEmbedded = true
    }
    if (!isEmbedded || typeof document === 'undefined') return

    const STYLE_ID = 'crux-oa-host-bridge-style'
    const ensureBridgeStyle = () => {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      const designRules = editorType === 'design'
        ? [
            'header button[aria-label="Back to canvas"], header button[aria-label="返回编辑"], header button[aria-label="返回画布"] {',
            '  width: auto !important;',
            '  padding-inline: 8px 10px !important;',
            '  gap: 4px;',
            '}',
            'header button[aria-label="Back to canvas"]::after, header button[aria-label="返回编辑"]::after, header button[aria-label="返回画布"]::after {',
            '  content: "返回编辑";',
            '  font-size: 13px;',
            '  font-weight: 500;',
            '  line-height: 1;',
            '  white-space: nowrap;',
            '}',
            'header:has(button[aria-label="Back to canvas"], button[aria-label="返回编辑"], button[aria-label="返回画布"]) > h1 {',
            '  visibility: hidden !important;',
            '}',
            '.crux-native-comment-btn {',
            '  position: relative;',
            '  display: inline-flex;',
            '  align-items: center;',
            '  justify-content: center;',
            '  width: 36px;',
            '  height: 36px;',
            '  padding: 0;',
            '  border: 0;',
            '  border-radius: 8px;',
            '  background: transparent;',
            '  color: inherit;',
            '  cursor: pointer;',
            '  flex-shrink: 0;',
            '  transition: background-color 120ms ease-out, color 120ms ease-out;',
            '}',
            '.dc-compact-tools .crux-native-comment-btn {',
            '  width: 30px;',
            '  height: 30px;',
            '  border-radius: 7px;',
            '}',
            '.crux-native-comment-btn:hover {',
            '  background: rgba(127, 127, 127, 0.14);',
            '}',
            '.crux-native-comment-btn[aria-pressed="true"] {',
            '  background: rgba(37, 99, 235, 0.14);',
            '  color: #2563eb;',
            '}',
            ':root[data-theme="dark"] .crux-native-comment-btn[aria-pressed="true"], .dark .crux-native-comment-btn[aria-pressed="true"] {',
            '  background: rgba(96, 165, 250, 0.2);',
            '  color: #60a5fa;',
            '}',
            '.crux-native-comment-btn:focus-visible {',
            '  outline: 2px solid #2563eb;',
            '  outline-offset: 1px;',
            '}',
            '.crux-native-comment-badge {',
            '  position: absolute;',
            '  top: 4px;',
            '  right: 4px;',
            '  min-width: 14px;',
            '  height: 14px;',
            '  padding: 0 3px;',
            '  border-radius: 999px;',
            '  background: #2563eb;',
            '  color: #ffffff;',
            '  font-size: 9px;',
            '  font-weight: 600;',
            '  line-height: 14px;',
            '  text-align: center;',
            '  box-sizing: border-box;',
            '  pointer-events: none;',
            '}',
            '.crux-native-comment-badge[hidden] { display: none; }'
          ].join('\n')
        : ''
      style.textContent = [
        designRules,
        'div:has(> textarea[placeholder*="Describe the change"]),',
        'div:has(> textarea[placeholder*="No agent is connected"]),',
        'div:has(> textarea[placeholder*="当前未连接智能体"]) {',
        '  display: none !important;',
        '}'
      ].filter(Boolean).join('\n')
      ;(document.head || document.documentElement)?.appendChild(style)
    }

    const postToHost = (message) => {
      try {
        globalThis.top?.postMessage({ cruxArtifactBridge: true, editorType, ...message }, '*')
      } catch {
        // Ignore cross-origin messaging errors during teardown
      }
    }

    let userInteracted = false
    let exitedInitialFocus = false
    const bootTime = Date.now()
    const markUserInteraction = (event) => {
      if (event && event.isTrusted) userInteracted = true
    }
    globalThis.addEventListener('pointerdown', markUserInteraction, true)
    globalThis.addEventListener('keydown', markUserInteraction, true)

    const handledComposers = new WeakSet()
    const normalizeTargetLabel = (raw) => {
      const cleaned = String(raw || '').replace(/\s+/g, ' ').trim()
      const stripped = cleaned.replace(/^About\s+/i, '').trim()
      if (!stripped || /^what is on screen$/i.test(stripped)) return '当前画布'
      return stripped.slice(0, 160)
    }

    let lastLeftInset = -1
    let lastRightInset = -1
    const reportViewportInsets = () => {
      const vw = globalThis.innerWidth || 0
      const vh = globalThis.innerHeight || 0
      if (vw <= 0 || vh <= 0) return
      let left = 0
      let right = 0
      const asides = document.querySelectorAll('aside')
      for (let i = 0; i < asides.length; i += 1) {
        const el = asides[i]
        const rect = el.getBoundingClientRect()
        if (rect.width < 120 || rect.width > vw * 0.55 || rect.height < vh * 0.5) continue
        if (rect.right >= vw - 2) right = Math.max(right, Math.round(rect.width))
        else if (rect.left <= 2) left = Math.max(left, Math.round(rect.width))
      }
      if (left !== lastLeftInset || right !== lastRightInset) {
        lastLeftInset = left
        lastRightInset = right
        postToHost({ kind: 'viewport_insets', left, right })
      }
    }

    // ---- Auto-center / Fit artboards on major viewport change ----
    let lastFitWidth = globalThis.innerWidth || 0
    let lastFitHeight = globalThis.innerHeight || 0
    let fitTimer = 0
    const isEditingTextNow = () => {
      const active = document.activeElement
      if (!active || active === document.body || active === document.documentElement) return false
      const tag = active.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(active.isContentEditable)
    }
    const triggerFitCanvas = (delayMs = 140) => {
      if (editorType !== 'design') return
      if (fitTimer) clearTimeout(fitTimer)
      fitTimer = setTimeout(() => {
        fitTimer = 0
        if (isEditingTextNow()) return
        if (document.querySelector('header button[aria-label="Back to canvas"], header button[aria-label="返回编辑"], header button[aria-label="返回画布"]')) {
          return
        }
        try {
          globalThis.dispatchEvent(new KeyboardEvent('keydown', {
            key: '!',
            code: 'Digit1',
            shiftKey: true,
            bubbles: true,
            cancelable: true
          }))
        } catch {
          // Ignore synthetic keyboard event errors
        }
      }, delayMs)
    }

    // ---- Single-Artboard Direct Play (skip redundant dropdown when only 1 artboard exists) ----
    let pendingSinglePlayDeadline = 0
    const FOCUS_BTN_SELECTOR = [
      'button[aria-label="Focus"]',
      'button[aria-label="Play full screen"]',
      'button[aria-label="Play"]',
      'button[aria-label="专注预览"]',
      'button[aria-label="全屏演示"]',
      'button[aria-label="播放"]'
    ].join(', ')

    const tryAutoSelectSinglePlayMenu = () => {
      if (!pendingSinglePlayDeadline) return
      if (Date.now() > pendingSinglePlayDeadline) {
        pendingSinglePlayDeadline = 0
        return
      }
      const menus = document.querySelectorAll('[role="menu"]')
      for (let i = menus.length - 1; i >= 0; i -= 1) {
        const items = menus[i].querySelectorAll('[role="menuitem"]')
        if (items.length === 1 && items[0] instanceof HTMLElement) {
          pendingSinglePlayDeadline = 0
          items[0].click()
          return
        }
      }
    }

    if (editorType === 'design') {
      document.addEventListener('click', (event) => {
        const target = event.target
        if (!(target instanceof Element)) return
        const playBtn = target.closest('button[aria-label="Play an artboard"], button[aria-label="预览演示"]')
        if (!playBtn) return
        const boardTitles = document.querySelectorAll('[data-board-title]')
        if (boardTitles.length !== 1) return
        const focusBtn = boardTitles[0].querySelector(FOCUS_BTN_SELECTOR)
        if (focusBtn instanceof HTMLElement) {
          event.preventDefault()
          event.stopPropagation()
          event.stopImmediatePropagation()
          focusBtn.click()
          return
        }
        pendingSinglePlayDeadline = Date.now() + 450
      }, true)
    }

    // ---- Native Open Artifact Comments Bridge + Canvas Toolbar Integration ----
    // Note: strictly passive observation of Shell cap_ev / cap_r — never send synthetic `cap_want`,
    // because Shell's `n5()` resets all capability grants if `base` differs from the editor's own base.
    let shellOrigin = ''
    try {
      const shellParam = new URLSearchParams(globalThis.location.search).get('open_artifact_shell')
      if (shellParam) shellOrigin = new URL(shellParam).origin
    } catch {
      shellOrigin = ''
    }
    let capGen = 0
    let capSeq = 0
    const pendingCapCalls = new Map()
    let nativeCommentModeOn = false
    let nativeThreads = []
    let lastNativeCommentsDigest = ''
    let toolbarCommentBtn = null

    const getShellOrigin = () => {
      if (shellOrigin) return shellOrigin
      return '*'
    }

    const isCommentThreadArray = (value) => {
      if (!Array.isArray(value) || value.length === 0) return false
      const first = value[0]
      return Boolean(
        first &&
        typeof first === 'object' &&
        typeof first.id === 'string' &&
        typeof first.status === 'string' &&
        Array.isArray(first.messages) &&
        'anchor' in first
      )
    }

    const callShellCap = (cap, method, args = [], includeUserActivation = false) => {
      return new Promise((resolve, reject) => {
        if (!globalThis.parent || globalThis.parent === globalThis.window) {
          reject(new Error('No parent shell'))
          return
        }
        const id = `crux_cap_${Date.now().toString(36)}_${++capSeq}`
        const timer = setTimeout(() => {
          if (!pendingCapCalls.has(id)) return
          pendingCapCalls.delete(id)
          reject(new Error('Shell capability timeout'))
        }, 6000)
        pendingCapCalls.set(id, { resolve, reject, timer })
        try {
          const msg = { openArtifact: 'cap', id, cap, method, args, gen: capGen }
          const targetOrigin = getShellOrigin()
          if (includeUserActivation) {
            globalThis.parent.postMessage(msg, { targetOrigin, includeUserActivation: true })
          } else {
            globalThis.parent.postMessage(msg, targetOrigin)
          }
        } catch (err) {
          clearTimeout(timer)
          pendingCapCalls.delete(id)
          reject(err)
        }
      })
    }

    const isPendingCommentThread = (thread) => {
      if (!thread || thread.status !== 'open') return false
      if (!Array.isArray(thread.messages) || thread.messages.length === 0) return false
      const last = thread.messages[thread.messages.length - 1]
      if (!last || last.author?.kind !== 'person') return false
      return !thread.agent || thread.agent.status === 'replied'
    }

    const extractPendingComments = (threads) => {
      const pending = []
      for (let i = 0; i < threads.length; i += 1) {
        const t = threads[i]
        if (!isPendingCommentThread(t)) continue
        const last = t.messages[t.messages.length - 1]
        const text = typeof last?.text === 'string' ? last.text.trim() : ''
        if (!text) continue
        pending.push({
          id: String(t.id || ''),
          index: pending.length + 1,
          label: typeof t.label === 'string' && t.label.trim() ? t.label.trim().slice(0, 80) : '画布区域',
          text: text.slice(0, 400)
        })
      }
      return pending
    }

    const countOpenComments = (threads) => {
      let count = 0
      for (let i = 0; i < threads.length; i += 1) {
        if (threads[i]?.status === 'open') count += 1
      }
      return count
    }

    const updateToolbarCommentButtonVisual = () => {
      if (!toolbarCommentBtn) return
      const openCount = countOpenComments(nativeThreads)
      toolbarCommentBtn.setAttribute('aria-pressed', nativeCommentModeOn ? 'true' : 'false')
      const tip = nativeCommentModeOn
        ? '结束批注 (Esc)'
        : openCount > 0
          ? `批注 (C) · ${openCount} 条未解决`
          : '批注 (C)'
      toolbarCommentBtn.title = tip
      toolbarCommentBtn.setAttribute('aria-label', tip)
      const badge = toolbarCommentBtn.querySelector('.crux-native-comment-badge')
      if (badge instanceof HTMLElement) {
        const showBadge = !nativeCommentModeOn && openCount > 0
        badge.hidden = !showBadge
        badge.textContent = openCount > 99 ? '99+' : String(openCount)
      }
    }

    const emitNativeCommentsState = (force = false) => {
      const openCount = countOpenComments(nativeThreads)
      const pendingComments = extractPendingComments(nativeThreads)
      const digest = JSON.stringify({ commentMode: nativeCommentModeOn, openCount, pendingComments })
      updateToolbarCommentButtonVisual()
      if (!force && digest === lastNativeCommentsDigest) return
      lastNativeCommentsDigest = digest
      postToHost({
        kind: 'native_comments_state',
        commentMode: nativeCommentModeOn,
        openCount,
        pendingComments
      })
    }

    const refreshNativeComments = () => {
      if (!shellOrigin) return
      callShellCap('comments', 'list', [])
        .then((result) => {
          if (Array.isArray(result)) {
            nativeThreads = result
            emitNativeCommentsState()
          }
        })
        .catch(() => {
          // Ignore if comments capability is not granted for this artifact type
        })
    }

    const setNativeCommentMode = (next) => {
      const desired = Boolean(next)
      try {
        globalThis.parent?.postMessage({ openArtifact: 'request_comment_mode', on: desired }, getShellOrigin())
      } catch {
        // Fallback to native shortcut below
      }
      setTimeout(() => {
        const domOn = Boolean(document.querySelector('[data-comment-capture]'))
        if (domOn !== desired) {
          try {
            globalThis.dispatchEvent(new KeyboardEvent('keydown', {
              key: desired ? 'c' : 'Escape',
              code: desired ? 'KeyC' : 'Escape',
              bubbles: true,
              cancelable: true
            }))
          } catch {
            // Ignore synthetic key errors
          }
        }
      }, 90)
    }

    const createToolbarCommentButton = () => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'crux-native-comment-btn'
      btn.setAttribute('data-crux-native-comment-btn', 'true')
      btn.setAttribute('data-crux-i18n-ignore', '1')
      btn.setAttribute('aria-pressed', 'false')
      btn.innerHTML = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
        '<path d="M8 10h8"/>',
        '<path d="M8 14h5"/>',
        '</svg>',
        '<span class="crux-native-comment-badge" hidden>0</span>'
      ].join('')
      btn.addEventListener('pointerdown', (ev) => ev.stopPropagation())
      btn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        setNativeCommentMode(!nativeCommentModeOn)
      })
      return btn
    }

    const ensureToolbarCommentButton = () => {
      if (editorType !== 'design') return
      const toolbar = document.querySelector(
        'div[role="toolbar"][aria-label="Canvas tools"], div[role="toolbar"][aria-label="画布工具"]'
      )
      if (!toolbar) return
      if (!toolbarCommentBtn) toolbarCommentBtn = createToolbarCommentButton()
      if (toolbarCommentBtn.parentElement !== toolbar) {
        let askSlot = null
        const children = toolbar.children
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i]
          if (child === toolbarCommentBtn) continue
          const txt = (child.textContent || '').trim()
          if (/^(Ask\s|问\s)/i.test(txt)) {
            askSlot = child
            break
          }
        }
        if (askSlot) toolbar.insertBefore(toolbarCommentBtn, askSlot)
        else toolbar.appendChild(toolbarCommentBtn)
      }
      updateToolbarCommentButtonVisual()
    }

    const attachCommentShadowObservers = () => {
      const hosts = document.querySelectorAll('[data-comments-layer], [data-comments-button]')
      for (let i = 0; i < hosts.length; i += 1) {
        const sr = hosts[i].shadowRoot
        if (sr) observeShadowRoot(sr)
      }
    }

    globalThis.addEventListener('message', (event) => {
      const data = event.data
      if (!data || typeof data !== 'object') return

      // 1. Passive observation of messages from Open Artifact Shell (parent)
      if (event.source === globalThis.parent && typeof data.openArtifact === 'string') {
        if (event.origin && event.origin !== 'null') shellOrigin = event.origin
        if (data.openArtifact === 'cap_grant') {
          if (typeof data.gen === 'number') capGen = data.gen
          return
        }
        if (data.openArtifact === 'cap_rewired') {
          if (typeof data.gen === 'number') capGen = data.gen
          return
        }
        if (data.openArtifact === 'cap_r' && typeof data.id === 'string') {
          const entry = pendingCapCalls.get(data.id)
          if (entry) {
            pendingCapCalls.delete(data.id)
            clearTimeout(entry.timer)
            if (data.error) entry.reject(new Error(data.error.message || 'Capability failed'))
            else entry.resolve(data.result)
            return
          }
          if (!data.error && isCommentThreadArray(data.result)) {
            nativeThreads = data.result
            emitNativeCommentsState()
          }
          return
        }
        if (data.openArtifact === 'cap_ev' && data.cap === 'comments' && data.event === 'threads') {
          if (Array.isArray(data.data)) {
            nativeThreads = data.data
            emitNativeCommentsState()
          }
          return
        }
        if (data.openArtifact === 'chrome_cmd' && data.cmd === 'comments_mode') {
          nativeCommentModeOn = Boolean(data.on)
          emitNativeCommentsState()
        }
        return
      }

      // 2. Host commands forwarded from Crux top frame
      if (data.cruxHostCommand !== true) return
      if (data.kind === 'set_comment_mode') {
        setNativeCommentMode(Boolean(data.active))
      } else if (data.kind === 'mark_native_comments_sent') {
        const ids = Array.isArray(data.threadIds)
          ? data.threadIds.filter((id) => typeof id === 'string' && id.trim())
          : extractPendingComments(nativeThreads).map((item) => item.id)
        if (ids.length === 0 || !shellOrigin) return
        Promise.allSettled(ids.map((id) => callShellCap('comments', 'sendToAgent', [id], true)))
          .finally(() => {
            setTimeout(refreshNativeComments, 150)
          })
      } else if (data.kind === 'fit_canvas') {
        triggerFitCanvas(120)
      }
    })

    // Gently pull initial comments once after editor finishes its own boot (read-only list, never cap_want)
    setTimeout(() => {
      if (nativeThreads.length === 0) refreshNativeComments()
    }, 900)

    const inspectBridgeState = () => {
      ensureBridgeStyle()
      attachCommentShadowObservers()
      tryAutoSelectSinglePlayMenu()
      ensureToolbarCommentButton()

      // Sync native comment mode from live DOM capture surface (handles Esc / C shortcut)
      const domCommentOn = Boolean(document.querySelector('[data-comment-capture]'))
      if (domCommentOn !== nativeCommentModeOn) {
        nativeCommentModeOn = domCommentOn
        emitNativeCommentsState()
      }

      // 1. Auto-exit initial presentation-only focused mode ONCE on boot for Design artifacts
      if (editorType === 'design' && !exitedInitialFocus && !userInteracted && Date.now() - bootTime < 5000) {
        const backBtn = document.querySelector(
          'header button[aria-label="Back to canvas"], header button[aria-label="返回编辑"], header button[aria-label="返回画布"]'
        )
        if (backBtn instanceof HTMLElement) {
          exitedInitialFocus = true
          requestAnimationFrame(() => {
            if (!userInteracted && backBtn.isConnected) {
              backBtn.click()
              triggerFitCanvas(260)
            }
          })
        }
      }

      // 2. Intercept embedded Ask Agent composer and forward selection context to Crux unified composer
      const textarea = document.querySelector(
        'textarea[placeholder*="Describe the change"], textarea[placeholder*="No agent is connected"], textarea[placeholder*="当前未连接智能体"]'
      )
      const composerBox = textarea ? textarea.parentElement : null
      if (composerBox && !handledComposers.has(composerBox)) {
        handledComposers.add(composerBox)
        const headerSpan = composerBox.querySelector('div:first-child span')
        const target = normalizeTargetLabel(headerSpan?.textContent || '')
        const closeBtn = composerBox.querySelector('button[aria-label="Close"], button[aria-label="关闭"]')
        postToHost({ kind: 'ask_selection', target })
        queueMicrotask(() => {
          if (closeBtn instanceof HTMLElement && closeBtn.isConnected) {
            closeBtn.click()
          }
        })
      }

      // 3. Report docked side panel insets for accurate floating composer centering
      reportViewportInsets()
    }

    let bridgeRaf = 0
    const scheduleBridgeInspect = () => {
      if (bridgeRaf) return
      bridgeRaf = requestAnimationFrame(() => {
        bridgeRaf = 0
        inspectBridgeState()
      })
    }

    const startBridge = () => {
      inspectBridgeState()
      const target = document.body || document.documentElement
      if (!target) return
      const observer = new MutationObserver(scheduleBridgeInspect)
      observer.observe(target, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'aria-label']
      })
      globalThis.addEventListener('resize', () => {
        scheduleBridgeInspect()
        const vw = globalThis.innerWidth || 0
        const vh = globalThis.innerHeight || 0
        if (Math.abs(vw - lastFitWidth) >= 120 || Math.abs(vh - lastFitHeight) >= 120) {
          lastFitWidth = vw
          lastFitHeight = vh
          triggerFitCanvas(160)
        }
      })
      globalThis.addEventListener('pagehide', () => {
        postToHost({ kind: 'viewport_insets', left: 0, right: 0 })
      })
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startBridge, { once: true })
    } else {
      startBridge()
    }
  }

  installCruxHostBridge()
})()
