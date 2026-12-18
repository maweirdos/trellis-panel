import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { CruxGovernanceService } from './service'

export { CruxGovernanceService } from './service'
export function createCruxGovernanceService(dataDir: string): CruxGovernanceService {
  return new CruxGovernanceService(dataDir, { workspaceStatus: cruxWorkspaceStatus, workspaceGeneration: cruxStableWorkspaceGeneration, withService: withDesktopTeamService })
}
