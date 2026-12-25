import { cruxWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { CruxTaskMaterialsService } from './procedures/service'

export function createCruxTaskMaterialsService(dataDir: string): CruxTaskMaterialsService {
  return new CruxTaskMaterialsService(dataDir, { workspaceStatus: cruxWorkspaceStatus, workspaceGeneration: cruxWorkspaceGeneration, withService: withDesktopTeamService })
}
