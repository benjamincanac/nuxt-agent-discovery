import { createError, defineEventHandler, sendRedirect, setResponseHeader } from 'h3'
import source from '#agent-discovery/source'
import { getAgentBase, useAgentDiscoveryConfig } from '../utils/agent-discovery'
import { getAgentDocument } from '../utils/document'
import { answerDocumentMethod, getRequestPath } from '../utils/server.legacy'
import { encodeAgentRoute, formatLinkHeader, normalizePathname, MARKDOWN_VARY } from '../../shared/negotiation'

/**
 * Serves the raw markdown representation of a page. `getAgentDocument()` builds
 * the document, this handler is the HTTP part.
 *
 * `Vary` is on the document and redirect responses: a negotiated page redirects
 * here, so this is the response the client keeps and a shared cache stores.
 */
export default defineEventHandler(async (event) => {
  const answer = answerDocumentMethod(event)
  if (answer) {
    return answer
  }
  const config = useAgentDiscoveryConfig(event)
  const path = getRequestPath(event)
  const pathname = normalizePathname(path)
  const slug = pathname.slice(config.rawPrefix.length)

  if (!source || !slug.endsWith('.md')) {
    throw createError({ statusCode: 404, statusMessage: 'Page Not Found', data: { path } })
  }

  // Left unnormalized: `getAgentDocument` owns that, and decoding here as well
  // would decode a doubly-encoded path twice.
  const route = slug.slice(0, -3)
  const document = await getAgentDocument(event, route)

  if (!document) {
    throw createError({ statusCode: 404, statusMessage: 'Page Not Found', data: { path: route } })
  }

  setResponseHeader(event, 'Vary', MARKDOWN_VARY)

  // Without a configured site URL the body embeds the request origin, so it
  // must not enter a shared cache.
  if (!config.siteUrl) {
    setResponseHeader(event, 'Cache-Control', 'no-cache')
  }

  if ('redirect' in document) {
    return sendRedirect(event, `${getAgentBase(event)}${config.rawPrefix}${encodeAgentRoute(document.redirect)}.md`, 302)
  }

  setResponseHeader(event, 'Content-Type', 'text/markdown; charset=utf-8')

  // The Vercel table stamps the same pair on prerendered twins, in its `hit`
  // phase, so a response this handler renders never carries it twice.
  setResponseHeader(event, 'Link', formatLinkHeader([
    { href: document.canonicalUrl, rel: 'canonical' },
    { href: document.canonicalUrl, rel: 'alternate', type: 'text/html' }
  ]))

  return document.markdown
})
