import type { JSX } from 'react'
import { KnowledgeWorkspace } from '../knowledge/v2/KnowledgeWorkspace'

export function SpecPage({ navigation: _navigation }: { navigation?: JSX.Element }): JSX.Element {
  return <KnowledgeWorkspace initialMode="spec" />
}
