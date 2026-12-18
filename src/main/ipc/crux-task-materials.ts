import { app } from 'electron'
import { profileRoot } from '@main/platform/storage-paths'
import { createCruxTaskMaterialsService } from '@main/services/crux/task-materials'
import { ipcInvoke } from '@shared/ipc-channels'
import { handle } from './registry'

export function registerCruxTaskMaterialsIpc(): void {
  const service = createCruxTaskMaterialsService(profileRoot(app))
  handle(ipcInvoke.cruxMaterials.sourcePart, (_event, input) => service.sourcePart(input))
  handle(ipcInvoke.cruxMaterials.list, (_event, input) => service.list(input))
  handle(ipcInvoke.cruxMaterials.read, (_event, input) => service.read(input))
  handle(ipcInvoke.cruxMaterials.versions, (_event, input) => service.versions(input))
  handle(ipcInvoke.cruxMaterials.submissions, (_event, input) => service.submissions(input))
  handle(ipcInvoke.cruxMaterials.command, (_event, input) => service.command(input))
  handle(ipcInvoke.cruxMaterials.pending, (_event, input) => service.pending(input))
  handle(ipcInvoke.cruxMaterials.reconcile, (_event, input) => service.reconcile(input))
  handle(ipcInvoke.cruxMaterials.retry, (_event, input) => service.retry(input))
}
