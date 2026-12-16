import type { JSX } from 'react'
import { KnowledgeWorkspace } from '../knowledge/v2/KnowledgeWorkspace'

export function KnowledgePage({ navigation: _navigation }: { navigation?: JSX.Element }): JSX.Element {
  return <KnowledgeWorkspace />
}
