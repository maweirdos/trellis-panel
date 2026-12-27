import { ArrowLeft } from 'lucide-react'
import type { JSX } from 'react'
import { IntegrationSyncSteps } from '@/my/pages/integrations/IntegrationSections'
import { Button } from '@/my/ui'

export function JiraFlowHeader({ step, onBack }: { step: number; onBack: () => void }): JSX.Element {
  return <div className="space-y-5">
    <Button size="sm" variant="ghost" onClick={onBack}><ArrowLeft size={14} />返回 Jira</Button>
    <h2 className="text-my-xl font-medium">新建项目同步</h2>
    <IntegrationSyncSteps step={step} />
  </div>
}
