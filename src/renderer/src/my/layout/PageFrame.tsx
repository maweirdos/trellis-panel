import type { JSX, ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { getPageNavigation, navigationScopeLabel, type ToolView } from '@/my/navigation'
import { useMy } from '@/my/store'
import { useApp, type Page } from '@/store'
import { PAGE_LAYOUTS, PageBody, PageContent, PageHeader, PageLayout, PageNotice } from './PageLayout'

/** Framed pages that fill the window: fixed bands above one internal scroll owner. */
const LOCKED_PAGES: readonly Page[] = ['devtools', 'crux', 'creations', 'machines', 'integrations']
const TOOLS: ReadonlyArray<{ id: ToolView; label: string; page: Page }> = [
  { id: 'git', label: 'Git', page: 'devtools' },
  { id: 'run', label: '运行', page: 'devtools' }
]

/** Page identity belongs here; project identity belongs only to the window header. */
export function PageFrame({ page, children }: { page: Page; children: ReactNode }): JSX.Element {
  const setPage = useApp((state) => state.setPage)
  const { toolView, setToolView } = useMy(useShallow((s) => ({ toolView: s.toolView, setToolView: s.setToolView })))
  const navigation = getPageNavigation(page)
  const variant = PAGE_LAYOUTS[page]
  const tools = page === 'devtools'
  const selfOwnedHeader = navigation.domain === 'knowledge' || page === 'crux' || page === 'creations' || page === 'machines' || page === 'integrations'
  const title = tools ? '工具' : navigation.title

  return (
    <PageLayout variant={variant}>
      {!selfOwnedHeader && (
        <PageHeader>
          <h1 className="my-text-balance text-my-md font-medium text-my-primary">{title}</h1>
          {navigation.scope !== 'project' && <span className="my-chip bg-my-layer-1 text-my-secondary">{navigationScopeLabel(navigation.scope)}</span>}
          {tools && (
            <nav aria-label="工具类型" className="ml-auto flex flex-wrap items-center gap-1">
              {TOOLS.map((item) => {
                const selected = toolView === item.id
                return <button key={item.id} type="button" aria-current={selected ? 'page' : undefined} onClick={() => { setToolView(item.id); setPage(item.page) }} className={`my-control my-control-sm ${selected ? 'bg-my-layer-1-active text-my-primary' : 'text-my-tertiary hover:bg-my-layer-transparent-hover'}`}>{item.label}</button>
              })}
            </nav>
          )}
        </PageHeader>
      )}
      {!selfOwnedHeader && navigation.scopeNote && <PageNotice>{navigation.scopeNote}</PageNotice>}
      <PageBody className={LOCKED_PAGES.includes(page) ? 'my-locked-body' : undefined}>
        {variant === 'centered' ? <PageContent>{children}</PageContent> : children}
      </PageBody>
    </PageLayout>
  )
}
