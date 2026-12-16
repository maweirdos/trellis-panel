import type { JSX } from 'react'
import { RuntimeUpdateDock } from '../my/layout/RuntimeUpdateCard'
import { KnowledgeWorkspace } from '../knowledge/v2/KnowledgeWorkspace'

export function KnowledgePage({ navigation: _navigation }: { navigation?: JSX.Element }): JSX.Element {
  return <KnowledgeWorkspace sidebarFooter={<RuntimeUpdateDock className="mt-auto" />} />
}
