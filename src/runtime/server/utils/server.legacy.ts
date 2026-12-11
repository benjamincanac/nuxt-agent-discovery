import type { H3Event } from 'h3'
import { createError, getRequestURL, setResponseHeader } from 'h3'
import { useNitroApp, useRuntimeConfig } from 'nitropack/runtime'
import { DOCUMENT_ALLOW, documentOptions, isDocumentMethod } from './methods'
import { withoutAppBase } from '../../shared/paths'
import type { AgentRequestEvent, AgentWebRequestEvent } from '../../shared/types'

/**
 * The server API the shared helpers reach through `#agent-discovery/server`, on
 * Nitro 2. `server.ts` is the same surface on `nuxt/server`, and the module
 * points the alias at whichever the host runs.
 */

/**
 * `@nuxtjs/mcp-toolkit` 1.x hands tool handlers an h3 v2 web event even on
 * Nitro 2, so reading `event.url` avoids touching `event.node` when absent.
 */
function isWebEvent(event: AgentRequestEvent): event is AgentWebRequestEvent {
  return 'url' in event && event.url instanceof URL
}

function hasNitroContext(event: AgentRequestEvent): boolean {
  const context = (event as { context?: { nitro?: unknown } }).context
  return Boolean(context && typeof context === 'object' && context.nitro)
}

/** The runtime config, the per-request copy when there is a request. */
export function useServerConfig(event?: AgentRequestEvent): Record<string, unknown> {
  if (!event) {
    return useRuntimeConfig()
  }
  return useRuntimeConfig(!isWebEvent(event) || hasNitroContext(event) ? event as H3Event : undefined)
}

/** Origin of the incoming request. */
export function getRequestOrigin(event: AgentRequestEvent): string {
  return isWebEvent(event) ? event.url.origin : getRequestURL(event as H3Event).origin
}

/**
 * Path and query of the request below `app.baseURL`, escapes kept, as
 * `server.ts` reads them. Not `event.path`: h3 decodes it, so an escaped `#` or
 * `?` would read as the separator and cut the path short.
 */
export function getRequestPath(event: AgentRequestEvent): string {
  if (isWebEvent(event)) {
    const baseURL = (useServerConfig(event).app as { baseURL?: string } | undefined)?.baseURL
    return withoutAppBase(event.url.pathname, baseURL) + event.url.search
  }
  const h3Event = event as H3Event
  // Parsed against a fixed origin, since only the path is read and a malformed
  // `Host` would make the request's own URL throw.
  const { pathname, search } = new URL((h3Event.node.req.originalUrl || h3Event.path).replace(/^[/\\]+/, '/'), 'http://localhost')
  const baseURL = (useRuntimeConfig(h3Event).app as { baseURL?: string } | undefined)?.baseURL
  return withoutAppBase(pathname, baseURL) + search
}

/**
 * The answer to a method a document route has no document for, which the
 * route returns as is: the empty 204 for `OPTIONS`, a thrown 405 for the rest.
 * Nothing for GET and HEAD.
 */
export function answerDocumentMethod(event: AgentRequestEvent): Response | undefined {
  const h3Event = event as H3Event
  if (isDocumentMethod(h3Event.method)) {
    return
  }
  const options = documentOptions(h3Event.method)
  if (options) {
    return options
  }
  setResponseHeader(h3Event, 'Allow', DOCUMENT_ALLOW)
  throw createError({ statusCode: 405, statusMessage: 'Method Not Allowed' })
}

/** Calls a server runtime hook, the `agent-discovery:*` ones a site registers from a Nitro plugin. */
export async function callServerHook(name: string, ...args: unknown[]): Promise<void> {
  const hooks = useNitroApp().hooks as unknown as { callHook: (name: string, ...args: unknown[]) => Promise<void> }
  await hooks.callHook(name, ...args)
}
