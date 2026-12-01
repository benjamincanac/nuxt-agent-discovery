import { definePlugin } from 'nitro'
import { getRequestHeader } from 'nuxt/server'
import { getAgentSiteUrl, useAgentDiscoveryConfig } from '../utils/agent-discovery'
import { getRequestPath } from '../utils/server'
import { errorMarkdown, prefersMarkdownError, MARKDOWN_VARY } from '../../shared/negotiation'
import type { AgentWebRequestEvent } from '../../shared/types'

/** An h3 v2 middleware, spelled out since `h3` resolves to v1 for the type-check. */
type Middleware = ((event: AgentWebRequestEvent, next: () => Promise<unknown>) => unknown) & { __traced__?: boolean }

/** Set on a request whose error Nuxt's renderer is about to render itself. */
const RENDERED_ERROR = 'agentDiscovery:renderedError'

/**
 * The markdown error body for a page error the Nuxt renderer answers itself,
 * on Nitro 3. `inline-errors.legacy.ts` is the Nitro 2 twin. With inline error
 * rendering, the default under `compatibilityVersion: 5`, a page error never
 * reaches Nitro's error handlers, so `error.ts` cannot see it.
 */
export default definePlugin((nitroApp) => {
  if (!nitroApp.h3) {
    return
  }

  // The renderer reports the error it is about to render tagged `ssr` alone.
  // Every other error it reports carries a second tag, as the one
  // `useAsyncData` masks does. A page answering a 404 status of its own leaves
  // no such report and keeps its HTML.
  nitroApp.hooks.hook('error', (_error, { event, tags }) => {
    if (event && tags?.length === 1 && tags[0] === 'ssr') {
      ((event as unknown as AgentWebRequestEvent).context as Record<string, unknown>)[RENDERED_ERROR] = true
    }
  })

  const middleware: Middleware = async (event, next) => {
    const response = await next()
    if (!(response instanceof Response) || response.status < 400 || !(event.context as Record<string, unknown>)[RENDERED_ERROR] || !response.headers.get('content-type')?.includes('text/html')) {
      return response
    }

    const config = useAgentDiscoveryConfig(event)
    const path = getRequestPath(event)
    if (!prefersMarkdownError(config, {
      method: event.req.method,
      path,
      accept: getRequestHeader(event, 'accept'),
      userAgent: getRequestHeader(event, 'user-agent'),
      secFetchMode: getRequestHeader(event, 'sec-fetch-mode')
    })) {
      return response
    }

    const headers = new Headers(response.headers)
    headers.set('Content-Type', 'text/markdown; charset=utf-8')
    headers.set('Vary', MARKDOWN_VARY)
    headers.set('Cache-Control', 'no-cache')
    headers.delete('content-length')
    return new Response(errorMarkdown(config, { path, status: response.status, statusMessage: response.statusText, siteUrl: getAgentSiteUrl(event) }), {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  // First, so it wraps the whole chain and reads the response the renderer
  // built. Nitro drops the composed chain once the plugins have run.
  const stack = nitroApp.h3['~middleware'] as unknown as Middleware[]
  stack.unshift(middleware)
})
