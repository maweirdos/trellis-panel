import { DaemonError } from '@main/platform/errors'
import { getHostUiLoginItemCapabilities, isPackagedApp } from '@main/platform/host-env'
import { fastGetWindowsLoginItem, fastSetWindowsLoginItem } from '@main/platform/win32-fast'
import type { DaemonContext } from './context'
import type { StartupRegistration } from './repository'

/** An independent named Windows login entry; never overwrites the GUI's autoStart value. */
export class WindowsDaemonStartup {
  constructor(private readonly context: DaemonContext) {}
  assertAvailable(): void {
    if (process.platform !== 'win32' || !isPackagedApp()) throw new DaemonError('E_UNAVAILABLE', 'Daemon login startup is available only in the installed Windows application. Use client or manual mode in development.')
  }
  private name(): string { return `Crux.Daemon.${this.context.identity.profileId}` }
  private args(): string[] { return ['--trellis-role=daemon', `--trellis-user-data-base64=${Buffer.from(this.context.userData).toString('base64')}`] }
  descriptor(): StartupRegistration { return { executable: process.execPath, args: this.args(), name: this.name(), installationId: this.context.identity.installationId } }
  verify(enabled: boolean): boolean {
    return this.verifyOriginal(this.descriptor(), enabled)
  }
  verifyOriginal(registration: StartupRegistration, enabled: boolean): boolean {
    this.assertAvailable()
    if (registration.name !== this.name()) throw new DaemonError('E_DENIED', 'The original startup entry belongs to a different profile.')
    const snapshot = fastGetWindowsLoginItem(registration.name)
      ?? getHostUiLoginItemCapabilities()?.getLoginItem?.(registration.name, registration.executable, registration.args)
    if (!snapshot) {
      throw new DaemonError('E_UNAVAILABLE', 'Windows startup registration inspection is unavailable.')
    }
    if (!enabled) return !snapshot.present
    return snapshot.present
      && snapshot.enabled
      && snapshot.path.toLowerCase() === registration.executable.toLowerCase()
      && JSON.stringify(snapshot.args) === JSON.stringify(registration.args)
  }
  apply(enabled: boolean): void {
    this.assertAvailable()
    const args = this.args()
    const name = this.name()
    const applied = fastSetWindowsLoginItem({ name, enabled, path: process.execPath, args })
    if (applied === undefined) {
      const uiFallback = getHostUiLoginItemCapabilities()?.setLoginItem
      if (!uiFallback) {
        throw new DaemonError('E_UNAVAILABLE', 'Windows startup registration is unavailable in this host process.')
      }
      uiFallback({ openAtLogin: enabled, enabled, path: process.execPath, args, name })
    } else if (!applied) {
      throw new DaemonError('E_UNKNOWN', 'Windows did not confirm the daemon login entry. Inspect startup settings and reconcile the original command.', 'unknown')
    }
    if (!this.verify(enabled)) throw new DaemonError('E_UNKNOWN', 'Windows did not confirm the daemon login entry. Inspect startup settings and reconcile the original command.', 'unknown')
  }
}
