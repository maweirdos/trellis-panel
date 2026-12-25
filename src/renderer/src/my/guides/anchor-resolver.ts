import type { GuideAnchorId } from './anchors'
import type { GuideStepDefinition } from './types'

export interface GuideAnchorResolution {
  element: HTMLElement | null
  resolvedAnchorId: GuideAnchorId | null
  /** true 表示步骤声明了锚点但在超时内未找到可见目标，应平滑降级为浮动卡片。 */
  degraded: boolean
}

export interface WaitForGuideAnchorOptions {
  timeoutMs?: number
  signal?: AbortSignal
  root?: ParentNode | null
}

const DEFAULT_TIMEOUT_MS = 650

function resolveSearchRoot(root?: ParentNode | null): ParentNode {
  if (root) return root
  if (typeof document === 'undefined') return null as unknown as ParentNode
  return document.querySelector<HTMLElement>('.my-root') ?? document
}

/**
 * 判断元素当前是否真正可见且可交互：
 * 忽略被 PageBody 保活隐藏（hidden / inert / aria-hidden）或尺寸为 0 的离屏节点。
 */
export function isGuideElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false
  if (element.closest('[inert], [hidden], [aria-hidden="true"]')) return false
  if (typeof window !== 'undefined') {
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false
    }
  }
  if (typeof element.checkVisibility === 'function') {
    try {
      if (!element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) {
        return false
      }
    } catch {
      // 某些运行环境下回退到几何检查
    }
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

/** 按优先级收集某一步骤的全部候选锚点（主锚点优先，随后按序尝试降级锚点）。 */
export function collectStepAnchorIds(
  step: Pick<GuideStepDefinition, 'anchor' | 'fallbackAnchors'>
): GuideAnchorId[] {
  const list: GuideAnchorId[] = []
  if (step.anchor) list.push(step.anchor)
  if (step.fallbackAnchors) {
    for (const id of step.fallbackAnchors) {
      if (!list.includes(id)) list.push(id)
    }
  }
  return list
}

/** 同步查找第一个可见的语义锚点元素。 */
export function findVisibleGuideAnchor(
  ids: readonly GuideAnchorId[],
  root?: ParentNode | null
): { element: HTMLElement; resolvedAnchorId: GuideAnchorId } | null {
  if (ids.length === 0 || typeof document === 'undefined') return null
  const scope = resolveSearchRoot(root)
  if (!scope) return null

  for (const id of ids) {
    const candidates = scope.querySelectorAll<HTMLElement>(`[data-guide-id="${id}"]`)
    for (const candidate of candidates) {
      if (isGuideElementVisible(candidate)) {
        return { element: candidate, resolvedAnchorId: id }
      }
    }
  }
  return null
}

/**
 * 异步等待目标锚点出现并可见（适配路由懒加载、True Crossfade 与侧栏展开过渡）：
 * - 优先等待首选主锚点（ids[0]）挂载可见，避免路由切换首帧误命中已常驻的降级锚点（如侧栏/rail）；
 * - 主锚点在超时内仍未可见时，再按序尝试降级锚点（ids.slice(1)）；
 * - 全部不可见时不抛错，返回 `{ element: null, resolvedAnchorId: null, degraded: true }` 供 UI 平滑降级。
 */
export function waitForGuideAnchor(
  ids: readonly GuideAnchorId[],
  options: WaitForGuideAnchorOptions = {}
): Promise<GuideAnchorResolution> {
  if (ids.length === 0) {
    return Promise.resolve({ element: null, resolvedAnchorId: null, degraded: false })
  }
  if (typeof document === 'undefined') {
    return Promise.resolve({ element: null, resolvedAnchorId: null, degraded: true })
  }
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, root } = options
  if (signal?.aborted) {
    return Promise.resolve({ element: null, resolvedAnchorId: null, degraded: false })
  }

  const primaryIds: readonly GuideAnchorId[] = [ids[0]]
  const fallbackIds: readonly GuideAnchorId[] = ids.slice(1)

  const immediatePrimary = findVisibleGuideAnchor(primaryIds, root)
  if (immediatePrimary) {
    return Promise.resolve({
      element: immediatePrimary.element,
      resolvedAnchorId: immediatePrimary.resolvedAnchorId,
      degraded: false
    })
  }

  return new Promise<GuideAnchorResolution>((resolve) => {
    let settled = false
    let rafId: number | null = null
    let timerId: number | null = null
    let observer: MutationObserver | null = null

    const finish = (result: GuideAnchorResolution): void => {
      if (settled) return
      settled = true
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (timerId !== null) window.clearTimeout(timerId)
      observer?.disconnect()
      signal?.removeEventListener('abort', handleAbort)
      resolve(result)
    }

    const handleAbort = (): void => {
      finish({ element: null, resolvedAnchorId: null, degraded: false })
    }

    const probePrimary = (): void => {
      if (settled) return
      const hit = findVisibleGuideAnchor(primaryIds, root)
      if (hit) {
        finish({
          element: hit.element,
          resolvedAnchorId: hit.resolvedAnchorId,
          degraded: false
        })
      }
    }

    const scheduleProbe = (): void => {
      if (settled || rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        probePrimary()
      })
    }

    signal?.addEventListener('abort', handleAbort, { once: true })

    const observeTarget = root instanceof Node
      ? root
      : document.querySelector<HTMLElement>('.my-root') ?? document.body

    if (observeTarget && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(scheduleProbe)
      observer.observe(observeTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'inert', 'aria-hidden', 'data-guide-id', 'class', 'style']
      })
    }

    // 下一帧立即再测一次，捕获刚提交但尚未触发属性变更的布局
    scheduleProbe()

    timerId = window.setTimeout(() => {
      const lastPrimary = findVisibleGuideAnchor(primaryIds, root)
      if (lastPrimary) {
        finish({
          element: lastPrimary.element,
          resolvedAnchorId: lastPrimary.resolvedAnchorId,
          degraded: false
        })
        return
      }
      if (fallbackIds.length > 0) {
        const fallbackHit = findVisibleGuideAnchor(fallbackIds, root)
        if (fallbackHit) {
          finish({
            element: fallbackHit.element,
            resolvedAnchorId: fallbackHit.resolvedAnchorId,
            degraded: false
          })
          return
        }
      }
      finish({ element: null, resolvedAnchorId: null, degraded: true })
    }, Math.max(50, timeoutMs))
  })
}
