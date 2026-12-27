import { createServer } from 'node:http'
import { IntegrationError } from '@main/services/integrations/types'

const DEFAULT_SUCCESS_HTML = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>crux</title><h1>已收到授权回调</h1><p>请返回 crux 查看结果。可以关闭此页面。</p></html>'

export interface LoopbackCallbackOptions {
  readonly redirectUri: string
  readonly expectedState: string
  readonly signal: AbortSignal
  readonly abortMessage: string
  readonly portErrorMessage?: string
  readonly successHtml?: string
  /** Optional parameter validator; returning a non-null string replies HTTP 400 without settling the listener. */
  readonly validateParams?: (callback: URL) => string | null
  /** Wait for HTTP response flush before resolving (used when callers do not need immediate code exchange). */
  readonly waitForResponseFlush?: boolean
  /** Invoked once the loopback listener is bound and armed. Returning a rejected promise aborts the listener. */
  readonly onListening?: () => void | Promise<void>
}

/** Shared single-shot loopback OAuth callback receiver on 127.0.0.1 with strict Host/CSP/state checks. */
export class LoopbackOAuthServer {
  receive(options: LoopbackCallbackOptions): Promise<URL> {
    return new Promise((resolve, reject) => {
      const redirect = new URL(options.redirectUri)
      if (redirect.hostname !== '127.0.0.1' || !redirect.port) {
        reject(new IntegrationError('本机授权回调地址无效', 'invalid'))
        return
      }
      const port = Number(redirect.port)
      const portError = options.portErrorMessage ?? `无法监听本机授权端口 ${port}，请关闭其他授权窗口或检查端口占用`
      let settled = false
      let received = false

      const finish = (error?: IntegrationError, callback?: URL): void => {
        if (settled) return
        settled = true
        options.signal.removeEventListener('abort', abort)
        server.close()
        server.closeAllConnections()
        if (error) reject(error)
        else if (callback) resolve(callback)
      }

      const abort = (): void => finish(new IntegrationError(options.abortMessage, 'denied'))

      const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('Referrer-Policy', 'no-referrer')
        response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.setHeader('Connection', 'close')

        let callback: URL
        try {
          callback = new URL(request.url || '/', redirect.origin)
        } catch {
          response.writeHead(400).end('Invalid callback')
          return
        }

        const hostCount = request.rawHeaders.filter(
          (_, index) => index % 2 === 0 && request.rawHeaders[index].toLowerCase() === 'host'
        ).length
        if (
          request.method !== 'GET' ||
          hostCount !== 1 ||
          request.headers.host !== redirect.host ||
          callback.origin !== redirect.origin ||
          callback.pathname !== redirect.pathname ||
          callback.hash ||
          request.url?.split('?')[0] !== redirect.pathname
        ) {
          response.writeHead(404).end('Not found')
          return
        }

        if (settled || received) {
          response.writeHead(409).end('Authorization already received')
          return
        }

        if (
          callback.searchParams.getAll('state').length !== 1 ||
          callback.searchParams.get('state') !== options.expectedState ||
          [...callback.searchParams.keys()].some((key) => callback.searchParams.getAll(key).length !== 1)
        ) {
          response.writeHead(400).end('Invalid authorization state or parameters')
          return
        }

        if (options.validateParams) {
          const invalidMessage = options.validateParams(callback)
          if (invalidMessage) {
            response.writeHead(400).end(invalidMessage)
            return
          }
        }

        received = true
        const html = options.successHtml ?? DEFAULT_SUCCESS_HTML
        if (options.waitForResponseFlush) {
          response.end(html, () => finish(undefined, callback))
        } else {
          response.end(html)
          finish(undefined, callback)
        }
      })

      server.headersTimeout = 10000
      server.requestTimeout = 10000
      server.maxConnections = 16
      server.setTimeout(10000, (socket) => socket.destroy())
      server.once('error', () => finish(new IntegrationError(portError, 'io')))

      if (options.signal.aborted) {
        abort()
        return
      }
      options.signal.addEventListener('abort', abort, { once: true })

      server.listen(port, '127.0.0.1', () => {
        server.unref()
        if (options.signal.aborted || settled) {
          server.close()
          server.closeAllConnections()
          return
        }
        if (options.onListening) {
          void Promise.resolve()
            .then(() => options.onListening?.())
            .catch((error: unknown) => {
              finish(error instanceof IntegrationError ? error : new IntegrationError('无法打开系统浏览器，请检查默认浏览器设置', 'io'))
            })
        }
      })
    })
  }
}

export const sharedLoopbackOAuthServer = new LoopbackOAuthServer()
