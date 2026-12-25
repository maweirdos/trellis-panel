import { resolve } from 'node:path'

export function createBrowserApiRedirect(root: string) {
  const rendererApi = resolve(root, 'src/renderer/src/api.ts').replaceAll('\\', '/')
  const browserApi = resolve(root, 'packages/team-web/src/crux-browser-api.ts').replaceAll('\\', '/')
  return (source: string, resolvedId: string): string | null => {
    if (source.includes('crux-browser-api')) return null
    return resolvedId.split('?', 1)[0].replaceAll('\\', '/') === rendererApi ? browserApi : null
  }
}
