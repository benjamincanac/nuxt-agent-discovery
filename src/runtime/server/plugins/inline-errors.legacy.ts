import type { H3Event } from 'h3'
import { getRequestHeader, getResponseHeader, getResponseStatus, getResponseStatusText, removeResponseHeader, setResponseHeader } from 'h3'
import type { NitroApp } from 'nitropack/types'
import { defineNitroPlugin } from 'nitropack/runtime'
import { getAgentSiteUrl, useAgentDiscoveryConfig } from '../utils/agent-discovery'
import { getRequestPath } from '../utils/server.legacy'
import { errorMarkdown, prefersMarkdownError, MARKDOWN_VARY } from '../../shared/negotiation'

/** Set on a request whose error Nuxt's renderer is about to render itself. */
const RENDERED_ERROR = 'agentDiscovery:renderedError'

/**
 * The markdown error body for a page error the Nuxt renderer answers itself,
 * on Nitro 2. `inline-errors.ts` is the Nitro 3 twin. With inline error
 * rendering, the default under `compatibilityVersion: 5`, a page error never
 * reaches Nitro's error handlers, so `error.legacy.ts` cannot see it.
 */
export default defineNitroPlugin((nitroApp: NitroApp) => {
  // The renderer reports the error it is about to render tagged `ssr` alone.
  // Every other error it reports carries a second tag, as the one
  // `useAsyncData` masks does. A page answering a 404 status of its own leaves
  // no such report and keeps its HTML.
  nitroApp.hooks.hook('error', (_error, { event, tags }) => {
    // Nitro 2 types `tags` loosely, though it passes the array through.
    if (event && Array.isArray(tags) && tags.length === 1 && tags[0] === 'ssr') {
      event.context[RENDERED_ERROR] = true
    }
  })

  nitroApp.hooks.hook('beforeResponse', (event: H3Event, response: { body?: unknown }) => {
    const status = getResponseStatus(event)
    if (!event.context[RENDERED_ERROR] || status < 400 || !String(getResponseHeader(event, 'content-type') || '').includes('text/html')) {
      return
    }

    const config = useAgentDiscoveryConfig(event)
    const path = getRequestPath(event)
    if (!prefersMarkdownError(config, {
      method: event.method,
      path,
      accept: getRequestHeader(event, 'accept'),
      userAgent: getRequestHeader(event, 'user-agent'),
      secFetchMode: getRequestHeader(event, 'sec-fetch-mode')
    })) {
      return
    }

    setResponseHeader(event, 'Content-Type', 'text/markdown; charset=utf-8')
    setResponseHeader(event, 'Vary', MARKDOWN_VARY)
    setResponseHeader(event, 'Cache-Control', 'no-cache')
    // Measured on the HTML it replaces, if anything set it.
    removeResponseHeader(event, 'Content-Length')
    response.body = errorMarkdown(config, { path, status, statusMessage: getResponseStatusText(event), siteUrl: getAgentSiteUrl(event) })
  })
})
