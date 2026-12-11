import { describe, it, expect } from 'vitest'
import type { H3Event } from 'h3'
import { createApp, defineEventHandler, setResponseHeaders, toWebHandler } from 'h3'

/**
 * The request path the `nuxt/server` variants read. Nitro 3 keeps a build-time
 * `app.baseURL` on the request URL where Nitro 2's `event.path` had it
 * stripped, so a page under the base would otherwise miss every route pattern.
 */
const { answerDocumentMethod, getRequestPath } = await import('../../src/runtime/server/utils/server')
const { setRuntimeConfig } = await import('./nitro.stub')

function path(url: string, baseURL?: string): string {
  setRuntimeConfig({ app: { baseURL } })
  return getRequestPath({ req: new Request(url), url: new URL(url), res: { headers: new Headers() }, context: {} })
}

describe('getRequestPath', () => {
  it('strips the base and keeps the query', () => {
    expect(path('https://example.com/docs/guide?x=1', '/docs/')).toBe('/guide?x=1')
    expect(path('https://example.com/docs', '/docs/')).toBe('/')
    expect(path('https://example.com/docs/', '/docs/')).toBe('/')
  })

  it('leaves a path outside the base, or one only sharing its prefix, alone', () => {
    expect(path('https://example.com/docsearch', '/docs/')).toBe('/docsearch')
    expect(path('https://example.com/other', '/docs/')).toBe('/other')
  })

  it('reads the path as is without a base, or with a relative one', () => {
    expect(path('https://example.com/guide.md', '/')).toBe('/guide.md')
    expect(path('https://example.com/guide.md')).toBe('/guide.md')
    expect(path('https://example.com/guide.md', './')).toBe('/guide.md')
  })
})

/**
 * The Nitro 2 twin. h3 v1 decodes `event.path`, so the path is read off the
 * request URL as it came in, where `%23` and `%3F` are still escapes.
 */
const legacy = await import('../../src/runtime/server/utils/server.legacy')

function legacyPath(originalUrl: string, decoded: string, baseURL?: string): string {
  setRuntimeConfig({ app: { baseURL } })
  return legacy.getRequestPath({ path: decoded, node: { req: { originalUrl, url: decoded } } } as unknown as H3Event)
}

describe('getRequestPath on Nitro 2', () => {
  it('keeps an escaped `#` or `?` that `event.path` reads as a separator', () => {
    expect(legacyPath('/docs/getting-started%23zzz', '/docs/getting-started#zzz')).toBe('/docs/getting-started%23zzz')
    expect(legacyPath('/docs/what%3F?x=1', '/docs/what??x=1')).toBe('/docs/what%3F?x=1')
  })

  it('strips the base and keeps the query, like the `nuxt/server` variant', () => {
    expect(legacyPath('/docs/guide?x=1', '/guide?x=1', '/docs/')).toBe('/guide?x=1')
    expect(legacyPath('/docs', '/', '/docs/')).toBe('/')
    expect(legacyPath('/guide.md', '/guide.md', '/')).toBe('/guide.md')
  })

  it('reads a leading `//` as a path, not a host', () => {
    expect(legacyPath('//evil.example/docs', '//evil.example/docs')).toBe('/evil.example/docs')
  })

  it('reads an h3 v2 web event without touching `event.node`', () => {
    // `@nuxtjs/mcp-toolkit` 1.x passes an h3 v2 event to tool handlers even on
    // Nitro 2, where `event.node` is absent in test clients and edge runtimes.
    setRuntimeConfig({ app: { baseURL: '/docs/' }, agentDiscovery: { siteUrl: '' } })
    const webEvent = {
      req: new Request('https://example.com/docs/guide?x=1'),
      url: new URL('https://example.com/docs/guide?x=1'),
      res: { headers: new Headers() },
      context: {}
    }

    expect(legacy.getRequestOrigin(webEvent)).toBe('https://example.com')
    expect(legacy.getRequestPath(webEvent)).toBe('/guide?x=1')
    expect(legacy.useServerConfig(webEvent)).toMatchObject({ app: { baseURL: '/docs/' } })
  })

  it('preserves per-request runtime config on an h3 v2 web event carrying Nitro context', () => {
    setRuntimeConfig({ app: { baseURL: '/' }, agentDiscovery: { siteUrl: 'https://shared.example' } })
    const webEvent = {
      req: new Request('https://tenant.example/tenant/guide?x=1'),
      url: new URL('https://tenant.example/tenant/guide?x=1'),
      res: { headers: new Headers() },
      context: {
        nitro: {
          runtimeConfig: {
            app: { baseURL: '/tenant/' },
            agentDiscovery: { siteUrl: 'https://tenant.example' }
          }
        }
      }
    }

    expect(legacy.useServerConfig(webEvent)).toMatchObject({ agentDiscovery: { siteUrl: 'https://tenant.example' } })
    expect(legacy.getRequestPath(webEvent)).toBe('/guide?x=1')
  })
})

/**
 * The methods a document route answers besides GET and HEAD. Nitro hands a
 * route without a method every one of them, a CORS preflight included when the
 * route rule only sets the headers.
 */
function method(name: string): Response | undefined {
  const url = 'https://example.com/sitemap.md'
  return answerDocumentMethod({ req: new Request(url, { method: name }), url: new URL(url), res: { headers: new Headers() }, context: {} })
}

describe('answerDocumentMethod', () => {
  it('answers OPTIONS with an empty 204 naming the methods', () => {
    const answer = method('OPTIONS')

    expect(answer?.status).toBe(204)
    expect(answer?.body).toBeNull()
    expect(answer?.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
  })

  it('leaves GET and HEAD to the route', () => {
    expect(method('GET')).toBeUndefined()
    expect(method('HEAD')).toBeUndefined()
  })
})

describe('answerDocumentMethod on Nitro 2', () => {
  // The app as Nitro 2 builds it: the route rules set their headers, then the
  // route runs whatever the method.
  const app = createApp()
  app.use(defineEventHandler((event) => {
    setResponseHeaders(event, { 'access-control-allow-origin': '*' })
  }))
  app.use('/sitemap.md', defineEventHandler(event => legacy.answerDocumentMethod(event) || '# Sitemap'))
  const handle = toWebHandler(app)

  function send(name: string, headers: Record<string, string> = {}): Promise<Response> {
    return handle(new Request('http://localhost/sitemap.md', { method: name, headers }))
  }

  it('answers a CORS preflight with an empty 204, keeping the headers a route rule set', async () => {
    const response = await send('OPTIONS', { 'origin': 'https://app.example.com', 'access-control-request-method': 'GET' })

    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('refuses any other method with a 405 naming the same methods', async () => {
    const response = await send('POST')

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
  })

  it('leaves GET and HEAD to the route', async () => {
    expect(await send('GET').then(response => response.text())).toBe('# Sitemap')
    expect((await send('HEAD')).status).toBe(200)
  })
})
