import { hostPaths } from '@main/platform/host-env'
import { atomicWriteText } from '@main/services/local-task/prd'

export function accessEndpointPath(): string {
  return hostPaths().endpoint
}

/** Discovery contains no credentials; the installed client reads the sibling token file. */
export function writeAccessEndpoint(running: boolean, port: number | null, enabled: boolean): void {
  atomicWriteText(accessEndpointPath(), JSON.stringify({
    version: 1,
    enabled,
    running,
    endpoint: running && port ? `http://127.0.0.1:${port}/tpap/v1` : null,
    updatedAt: Date.now()
  }))
}
