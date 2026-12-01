import { describe, it, expect } from 'vitest'
import { dropDuplicateLinkRoutes, dropHomepageLinkRule, joinAlternatives, setupVercelPreset, vercelMarkdownRoutes, vercelTwinLinkRoutes } from '../../src/presets/vercel'
import type { VercelHandle, VercelRoute } from '../../src/presets/vercel'
import { acceptsMarkdown, formatLinkHeader, negotiatedRawPath, notAcceptable, MARKDOWN_VARY } from '../../src/runtime/shared/negotiation'
import { EXCLUDE_PREFIXES } from '../../src/defaults'
import type { NegotiationConfig } from '../../src/runtime/shared/types'

function createConfig(overrides: Partial<NegotiationConfig> = {}): NegotiationConfig {
  return {
    siteUrl: 'https://example.com',
    siteName: 'Example',
    rawPrefix: '/raw',
    routes: [
      { path: '/', raw: '/raw/index.md' },
      { path: '/docs/**' }
    ],
    userAgents: ['ClaudeBot', 'GPTBot', 'curl/8.4'],
    excludePrefixes: ['/_', '/api/', '/mcp/', '/.well-known/'],
    links: [],
    linkHeader: true,
    cachedRoutes: [],
    sitemapSections: { expand: [], labels: {} },
    notAcceptable: false,
    ...overrides
  }
}

const LINKS = [
  { href: '/llms.txt', rel: 'describedby', type: 'text/plain', title: 'llms.txt' },
  { href: '/.well-known/api-catalog', rel: 'api-catalog' }
]

/** Everything a request would go through, in order, until one rewrites it. */
function rewrites(routes: VercelRoute[]): VercelRoute[] {
  return routes.filter(route => route.dest)
}

function matches(route: VercelRoute, path: string): boolean {
  return new RegExp(route.src).test(path)
}

function rewrite(route: VercelRoute, path: string): string {
  return path.replace(new RegExp(route.src), route.dest || '')
}

describe('vercelMarkdownRoutes: Vary', () => {
  const [vary] = vercelMarkdownRoutes(createConfig())

  it('comes first and keeps routing', () => {
    expect(vary?.continue).toBe(true)
    expect(vary?.dest).toBeUndefined()
    expect(vary?.headers).toEqual({ Vary: 'Accept, User-Agent' })
  })

  it('covers every negotiated page', () => {
    expect(matches(vary!, '/')).toBe(true)
    expect(matches(vary!, '/docs/foo')).toBe(true)
    expect(matches(vary!, '/docs/3.x/guide')).toBe(true)
  })

  it('skips the excluded prefixes', () => {
    expect(matches(vary!, '/api/x')).toBe(false)
    expect(matches(vary!, '/_nuxt/x')).toBe(false)
    expect(matches(vary!, '/raw/docs/foo')).toBe(false)
    expect(matches(vary!, '/blog/x')).toBe(false)
  })

  // This route labels the HTML half only. The markdown half is the next one,
  // so that each says why it is there.
  it('leaves the documents that never serve HTML alone', () => {
    const [exact] = vercelMarkdownRoutes(createConfig({ routes: [{ path: '/changelog' }] }))
    expect(matches(exact!, '/changelog')).toBe(true)
    expect(matches(exact!, '/changelog.md')).toBe(false)

    expect(matches(vary!, '/llms.txt')).toBe(false)
    expect(matches(vary!, '/robots.txt')).toBe(false)
    expect(matches(vary!, '/sitemap.xml')).toBe(false)
    expect(matches(vary!, '/logo.png')).toBe(false)
    expect(matches(vary!, '/docs/foo.md')).toBe(false)
  })
})

// A negotiated page rewrites or 307s to one of these, so this is the response
// a client keeps and a shared cache stores. Labelling only the page leaves the
// URL the hop lands on saying nothing about the pair behind it.
describe('vercelMarkdownRoutes: headers', () => {
  const routes = vercelMarkdownRoutes(createConfig({ links: LINKS, cachedRoutes: ['/docs/**'], notAcceptable: true }))

  it('sets `Vary` on the two leading routes, the redirects and the refusal, and nothing else but `Link`', () => {
    expect(routes.map(route => route.headers)).toEqual([
      // Every negotiated page, then every markdown representation.
      { Vary: MARKDOWN_VARY },
      { Vary: MARKDOWN_VARY },
      // The 406.
      { Vary: MARKDOWN_VARY },
      { Link: formatLinkHeader(LINKS) },
      // `/`: the `/index.md` alias, then rewritten for `Accept` and for the agents.
      undefined,
      undefined,
      undefined,
      // `/docs/**`: the `.md` alias, then the 307 pair of the cached pattern.
      undefined,
      { Location: '/raw/docs/$1.md', Vary: MARKDOWN_VARY },
      { Location: '/raw/docs/$1.md', Vary: MARKDOWN_VARY }
    ])
  })
})

describe('setupVercelPreset', () => {
  const nitro = (options: Partial<Parameters<typeof setupVercelPreset>[0]['options']>) => ({
    options: { dev: false, static: false, preset: 'vercel', baseURL: '/', output: { dir: '' }, routeRules: {}, ...options },
    hooks: { hook: () => {} }
  })

  it('tells the runtime the CDN routes are there', () => {
    const config = createConfig()
    setupVercelPreset(nitro({}), config)

    expect(config.cdnRoutes).toBe(true)
  })

  // The function applied the rule and the CDN added the `^/$` route on top,
  // so a server-rendered homepage answered with the link set twice.
  it('leaves the homepage `Link` to the CDN route, at runtime too', () => {
    const config = createConfig({ links: LINKS })
    const linkHeader = formatLinkHeader(LINKS)
    const routeRules: Record<string, object | undefined> = { '/': { headers: { Link: linkHeader } } }
    const runtimeRules: Record<string, object | undefined> = { '/': { headers: { Link: linkHeader } } }
    setupVercelPreset(nitro({ routeRules, runtimeConfig: { nitro: { routeRules: runtimeRules } } }), config)

    expect(routeRules['/']).toEqual({})
    expect(runtimeRules['/']).toEqual({})
  })

  it('keeps the rule where no CDN route replaces it', () => {
    const linkHeader = formatLinkHeader(LINKS)
    const routeRules: Record<string, object | undefined> = { '/': { headers: { Link: linkHeader } } }
    setupVercelPreset(nitro({ preset: 'node-server', routeRules }), createConfig({ links: LINKS }))

    expect(routeRules['/']).toEqual({ headers: { Link: linkHeader } })
  })

  it.each([
    ['another preset', { preset: 'node-server' }],
    ['dev', { dev: true }],
    ['a static build', { preset: 'vercel-static', static: true }],
    ['a base path, where no route is emitted', { baseURL: '/docs/' }]
  ])('leaves it unset on %s', (_name, options) => {
    const config = createConfig()
    setupVercelPreset(nitro(options), config)

    expect(config.cdnRoutes).toBeUndefined()
  })
})

describe('vercelMarkdownRoutes: Vary on the markdown representations', () => {
  const config = createConfig({ links: [{ href: '/sitemap.md', rel: 'sitemap', type: 'text/markdown' }] })
  const markdown = vercelMarkdownRoutes(config)[1]

  it('comes second and keeps routing, ahead of the rewrites below it', () => {
    expect(markdown?.continue).toBe(true)
    expect(markdown?.dest).toBeUndefined()
    expect(markdown?.headers).toEqual({ Vary: MARKDOWN_VARY })
  })

  it('covers the raw prefix, the `.md` twins and `/sitemap.md`', () => {
    expect(matches(markdown!, '/raw/index.md')).toBe(true)
    expect(matches(markdown!, '/raw/docs/foo.md')).toBe(true)
    expect(matches(markdown!, '/docs/foo.md')).toBe(true)
    expect(matches(markdown!, '/docs/3.x/guide.md')).toBe(true)
    expect(matches(markdown!, '/sitemap.md')).toBe(true)
  })

  it('leaves the pages and the other documents alone', () => {
    expect(matches(markdown!, '/docs/foo')).toBe(false)
    expect(matches(markdown!, '/')).toBe(false)
    expect(matches(markdown!, '/llms.txt')).toBe(false)
    expect(matches(markdown!, '/sitemap.xml')).toBe(false)
    expect(matches(markdown!, '/logo.png')).toBe(false)
  })

  it('covers the twin of an exact pattern, and `/index.md` for the root', () => {
    const [, exact] = vercelMarkdownRoutes(createConfig({ routes: [{ path: '/' }, { path: '/changelog' }] }))
    expect(matches(exact!, '/changelog.md')).toBe(true)
    expect(matches(exact!, '/index.md')).toBe(true)
    expect(matches(exact!, '/.md')).toBe(false)
  })

  it('follows `rawPrefix`', () => {
    const [, moved] = vercelMarkdownRoutes(createConfig({ rawPrefix: '/md' }))
    expect(matches(moved!, '/md/docs/foo.md')).toBe(true)
    expect(matches(moved!, '/raw/docs/foo.md')).toBe(false)
  })

  // Keyed on the registered link: a site serving its own through
  // `discovery.links` needs the label just as much as one using the route.
  it('skips `/sitemap.md` when no link registers it', () => {
    const [, none] = vercelMarkdownRoutes(createConfig())
    expect(matches(none!, '/sitemap.md')).toBe(false)
  })
})

// The edge half of the opt-in 406. A prerendered page is answered off the
// filesystem and never reaches the middleware, so without this the option
// would be on for the pages Nitro renders and off for the rest of the site.
describe('vercelMarkdownRoutes: 406', () => {
  const strict = createConfig({ notAcceptable: true })
  const refusal = vercelMarkdownRoutes(strict).find(route => route.status === 406)!
  const matcher = (route: VercelRoute, key: string, list: 'has' | 'missing') =>
    route[list]?.find(entry => entry.key === key)?.value
  /** The `missing` `Accept` matcher, read the way the edge reads it: anchored and case-sensitive. */
  const accepts = (route: VercelRoute) => (header: string) =>
    new RegExp(`^(?:${matcher(route, 'accept', 'missing')})$`).test(header)

  it('is absent unless the site turns it on', () => {
    expect(vercelMarkdownRoutes(createConfig()).some(route => route.status === 406)).toBe(false)
    expect(refusal).toBeDefined()
  })

  it('answers the status itself, on the negotiated pages only', () => {
    expect(refusal.dest).toBeUndefined()
    expect(refusal.continue).toBeUndefined()
    expect(refusal.headers).toEqual({ Vary: MARKDOWN_VARY })
    expect(matches(refusal, '/docs/foo')).toBe(true)
    expect(matches(refusal, '/docs/foo.md')).toBe(false)
    expect(matches(refusal, '/api/x')).toBe(false)
    expect(matches(refusal, '/logo.png')).toBe(false)
  })

  // The middleware's guards, as matchers: an `Accept` has to be there and
  // carry a media range, must not offer a representation, and a navigation or
  // a known agent is never refused.
  it('carries the same guards the middleware applies', () => {
    const offers = accepts(refusal)
    expect(offers('text/html,application/xhtml+xml,*/*;q=0.8')).toBe(true)
    expect(offers('*/*')).toBe(true)
    expect(offers('text/*')).toBe(true)
    expect(offers('text/markdown')).toBe(true)
    expect(offers('application/xml')).toBe(false)
    expect(offers('image/png, application/pdf')).toBe(false)
    // Media types are case-insensitive, and the runtime lowercases them.
    expect(offers('Text/HTML, application/json')).toBe(true)
    expect(offers('TEXT/*')).toBe(true)

    // Present and carrying a media range, so a mangled header cannot refuse.
    // Both halves have to be there, or the edge would 406 what the origin
    // serves, which is the one divergence this route cannot have.
    const present = new RegExp(`^(?:${matcher(refusal, 'accept', 'has')})$`)
    expect(present.test('application/xml')).toBe(true)
    expect(present.test('image/png, application/pdf')).toBe(true)
    expect(present.test('Application/XML')).toBe(true)
    expect(present.test('garbage')).toBe(false)
    expect(present.test('text/')).toBe(false)
    expect(present.test('/html')).toBe(false)
    expect(present.test('text/html/extra')).toBe(false)

    expect(matcher(refusal, 'sec-fetch-mode', 'missing')).toBe('navigate')
    expect(new RegExp(matcher(refusal, 'user-agent', 'missing') || '$^').test('ClaudeBot/1.0')).toBe(true)
  })

  // A bare substring matched a supported type inside a parameter value, so
  // `application/json;profile="text/html"` read as offering HTML when the only
  // range in it is JSON. Anchored at media-range boundaries the same way the
  // rewrite matcher already was.
  it('does not read a supported type out of a parameter value', () => {
    const offers = accepts(refusal)
    expect(offers('application/json;profile="text/html"')).toBe(false)
    expect(offers('application/json;profile="text/markdown", image/png')).toBe(false)
    expect(offers('text/htmlish')).toBe(false)
    // The real range still counts wherever it sits in the list.
    expect(offers('application/json;profile="x", text/html')).toBe(true)
  })

  // A comma inside a quoted value is not a list separator, so the fragment
  // after it is not the head of a new media range. Reading it as one put the
  // quoted `text/html` at the front of an entry and skipped the refusal.
  it('does not split the header on a comma inside a quoted value', () => {
    const offers = accepts(refusal)
    expect(offers('application/json;profile="x,text/html;q=0"')).toBe(false)
    expect(offers('application/json;profile="a,text/markdown"')).toBe(false)
    // A separator outside the quotes still separates.
    expect(offers('application/json;profile="a,b", text/html')).toBe(true)
  })

  // A matcher is a plain regex over the raw header, so a representation
  // offered and then refused at `q=0` still reads as offered. The edge serves
  // the page where the origin answers 406, which is the fail-safe direction.
  it('is lenient about `q=0` where the runtime is strict', () => {
    expect(accepts(refusal)('text/markdown;q=0')).toBe(true)
  })

  it('drops the user-agent guard when the site emptied the agent list', () => {
    const none = vercelMarkdownRoutes(createConfig({ notAcceptable: true, userAgents: [] })).find(route => route.status === 406)!
    expect(none.missing?.some(entry => entry.key === 'user-agent')).toBe(false)
  })
})

describe('vercelMarkdownRoutes: Link', () => {
  it('emits a continue route on the homepage when links exist', () => {
    const config = createConfig({ links: LINKS })
    const link = vercelMarkdownRoutes(config).find(route => route.src === '^/$' && route.continue)
    expect(link).toBeDefined()
    expect(link?.headers).toEqual({ Link: formatLinkHeader(LINKS) })
  })

  it('is absent without links', () => {
    const routes = vercelMarkdownRoutes(createConfig())
    // The canonical/alternate pairs on the twins stay; only the homepage
    // discovery route is keyed on the registry.
    expect(routes.filter(route => route.src === '^/$' && route.headers?.Link)).toHaveLength(0)
  })
})

describe('dropHomepageLinkRule', () => {
  const linkHeader = formatLinkHeader(LINKS)

  it('takes our copy off the `/` rule and keeps the rest of it', () => {
    const routeRules: Record<string, object | undefined> = { '/': { headers: { 'Link': linkHeader, 'X-Custom': '1' }, cache: { maxAge: 60 } } }
    dropHomepageLinkRule(routeRules, linkHeader)

    expect(routeRules['/']).toEqual({ headers: { 'X-Custom': '1' }, cache: { maxAge: 60 } })
  })

  it('drops the headers it leaves empty', () => {
    const routeRules: Record<string, object | undefined> = { '/': { headers: { link: linkHeader } } }
    dropHomepageLinkRule(routeRules, linkHeader)

    expect(routeRules['/']).toEqual({})
  })

  it('keeps a `Link` the site set itself', () => {
    const routeRules: Record<string, object | undefined> = { '/': { headers: { Link: '</humans.txt>; rel="author"' } } }
    dropHomepageLinkRule(routeRules, linkHeader)

    expect(routeRules['/']).toEqual({ headers: { Link: '</humans.txt>; rel="author"' } })
  })
})

describe('dropDuplicateLinkRoutes', () => {
  const linkHeader = formatLinkHeader(LINKS)

  /** What Nitro emits for the `/` route rule the module sets. */
  function table(): (VercelRoute | VercelHandle)[] {
    return [
      { src: '/', headers: { Link: linkHeader, Vary: MARKDOWN_VARY } },
      { handle: 'filesystem' }
    ]
  }

  it('leaves the homepage answering with the link set once', () => {
    const routes = table()
    dropDuplicateLinkRoutes(routes, linkHeader)
    routes.unshift(...vercelMarkdownRoutes(createConfig({ links: LINKS })))

    const carrying = routes.filter(route => !('handle' in route) && route.headers?.Link === linkHeader) as VercelRoute[]
    expect(carrying).toHaveLength(1)
    expect(carrying[0]!.continue).toBe(true)
  })

  // Nitro 2.14 anchors the source, so it reads exactly like the preset route.
  it('drops the duplicate when Nitro anchors its source', () => {
    const routes: (VercelRoute | VercelHandle)[] = [{ src: '^/$', headers: { Link: linkHeader }, continue: true }]
    dropDuplicateLinkRoutes(routes, linkHeader)

    expect(routes).toHaveLength(0)
  })

  it('keeps the rest of the route rule it came from', () => {
    const routes = table()
    dropDuplicateLinkRoutes(routes, linkHeader)

    const rule = routes.find(route => !('handle' in route) && route.src === '/') as VercelRoute
    expect(rule.headers).toEqual({ Vary: MARKDOWN_VARY })
  })

  it('removes a route the duplicate leaves empty', () => {
    const routes: (VercelRoute | VercelHandle)[] = [{ src: '/', headers: { Link: linkHeader } }]
    dropDuplicateLinkRoutes(routes, linkHeader)

    expect(routes).toHaveLength(0)
  })

  it('leaves a site\'s own homepage `Link` alone', () => {
    const own = '</feed.xml>; rel="alternate"'
    const routes: (VercelRoute | VercelHandle)[] = [{ src: '/', headers: { Link: own } }]
    dropDuplicateLinkRoutes(routes, linkHeader)

    expect(routes).toEqual([{ src: '/', headers: { Link: own } }])
  })

  it('does nothing when the header is off', () => {
    const routes = table()
    const before = structuredClone(routes)
    dropDuplicateLinkRoutes(routes, '')

    expect(routes).toEqual(before)
  })
})

describe('vercelMarkdownRoutes: route count', () => {
  it('emits 3 rewrites per glob pattern and 3 for the exact root, behind the two `Vary` routes', () => {
    const routes = vercelMarkdownRoutes(createConfig())
    expect(rewrites(routes).filter(route => route.dest === '/raw/docs/$1.md')).toHaveLength(3)
    expect(rewrites(routes).filter(route => route.dest === '/raw/index.md')).toHaveLength(3)
    // 8 rewrites/headers. The 3 canonical Link routes on the twins sit in the
    // `hit` phase, see `vercelTwinLinkRoutes`.
    expect(routes).toHaveLength(8)
    expect(vercelTwinLinkRoutes(createConfig())).toHaveLength(3)
  })

  it('emits 3 rewrites for an exact pattern that is not the root', () => {
    const routes = vercelMarkdownRoutes(createConfig({ routes: [{ path: '/changelog' }] }))
    expect(rewrites(routes).filter(route => route.dest === '/raw/changelog.md')).toHaveLength(3)
    // 5 rewrites/headers, and 3 canonical Link routes in the `hit` phase: the
    // page twin, the raw twin, and the root twin the generated index serves on
    // every config.
    expect(routes).toHaveLength(5)
    expect(vercelTwinLinkRoutes(createConfig({ routes: [{ path: '/changelog' }] }))).toHaveLength(3)
  })

  it('stays O(patterns), never O(pages)', () => {
    const base = createConfig()
    const many = createConfig({ routes: [...base.routes, { path: '/blog/**' }, { path: '/*/docs/**' }] })
    expect(vercelMarkdownRoutes(base)).toHaveLength(8)
    expect(vercelTwinLinkRoutes(base)).toHaveLength(3)
    // Each extra glob pattern adds 3 rewrites and 2 canonical Link routes.
    expect(vercelMarkdownRoutes(many)).toHaveLength(8 + 3 + 3)
    expect(vercelTwinLinkRoutes(many)).toHaveLength(3 + 2 + 2)
    // Nothing in either table depends on the pages behind a pattern.
    expect(JSON.stringify([...vercelMarkdownRoutes(base), ...vercelTwinLinkRoutes(base)])).not.toContain('foo')
  })
})

describe('vercelMarkdownRoutes: negotiated rewrites', () => {
  const routes = vercelMarkdownRoutes(createConfig())
  const docs = rewrites(routes).filter(route => route.dest === '/raw/docs/$1.md')
  const twin = docs.find(route => !route.has)
  const negotiated = docs.filter(route => route.has)

  it('pairs an Accept matcher and a User-Agent matcher on one source', () => {
    expect(negotiated).toHaveLength(2)
    expect(negotiated[0]?.src).toBe(negotiated[1]?.src)
    expect(negotiated.every(route => route.check)).toBe(true)
    expect(negotiated[0]?.has?.[0]).toMatchObject({ type: 'header', key: 'accept' })
    expect(negotiated[1]?.has?.[0]?.key).toBe('user-agent')
  })

  // The matcher has to agree with `acceptsMarkdown`, so it is asserted through
  // headers rather than through its source. `text/markdown` has to head a media
  // range: as a bare substring it also matched inside a parameter value.
  it('matches `Accept` the way the negotiation core does', () => {
    const accept = (header: string) => new RegExp(`^(?:${negotiated[0]!.has![0]!.value})$`).test(header)

    expect(accept('text/markdown')).toBe(true)
    expect(accept('text/markdown;q=0.9')).toBe(true)
    expect(accept('text/html, text/markdown')).toBe(true)
    expect(accept('Text/Markdown')).toBe(true)
    expect(accept('text/html;profile="text/markdown"')).toBe(false)
    expect(accept('text/html')).toBe(false)
  })

  it('matches pages, not .md URLs, assets or excluded prefixes', () => {
    const route = negotiated[0]!
    expect(matches(route, '/docs/foo')).toBe(true)
    expect(matches(route, '/docs/3.x/guide')).toBe(true)
    expect(matches(route, '/docs/foo.md')).toBe(false)
    expect(matches(route, '/docs/foo/_payload.json')).toBe(false)
    expect(matches(route, '/api/x')).toBe(false)
    expect(matches(route, '/raw/docs/foo')).toBe(false)
  })

  it('rewrites a page to its raw markdown twin', () => {
    expect(rewrite(negotiated[0]!, '/docs/foo')).toBe('/raw/docs/foo.md')
    expect(rewrite(negotiated[0]!, '/docs/3.x/guide')).toBe('/raw/docs/3.x/guide.md')
  })

  it('rewrites an explicit .md URL with no matcher at all', () => {
    expect(twin?.has).toBeUndefined()
    expect(twin?.check).toBeUndefined()
    expect(rewrite(twin!, '/docs/foo.md')).toBe('/raw/docs/foo.md')
    expect(matches(twin!, '/api/foo.md')).toBe(false)
  })

  it('rewrites the exact root through its explicit raw destination', () => {
    const root = rewrites(routes).filter(route => route.dest === '/raw/index.md' && route.has)
    expect(root).toHaveLength(2)
    expect(root.every(route => matches(route, '/'))).toBe(true)
    expect(root.every(route => route.check)).toBe(true)
    expect(matches(root[0]!, '/docs/foo')).toBe(false)
  })

  it('rewrites `/index.md` as the root twin', () => {
    const alias = rewrites(routes).find(route => route.dest === '/raw/index.md' && !route.has)
    expect(alias?.check).toBeUndefined()
    expect(matches(alias!, '/index.md')).toBe(true)
    expect(matches(alias!, '/index.md/')).toBe(true)
    expect(matches(alias!, '/.md')).toBe(false)
    expect(matches(alias!, '/docs/index.md')).toBe(false)
  })

  it('leaves `/index.md` to a pattern covering `/index`', () => {
    const wildcard = rewrites(vercelMarkdownRoutes(createConfig({ routes: [{ path: '/', raw: '/raw/home.md' }, { path: '/**' }] })))
    expect(wildcard.some(route => matches(route, '/index.md') && route.dest === '/raw/home.md')).toBe(false)
  })

  it('rewrites a locale pattern through both wildcards', () => {
    const locale = rewrites(vercelMarkdownRoutes(createConfig({ routes: [{ path: '/*/docs/**' }] })))
    expect(locale.every(route => route.dest === '/raw/$1/docs/$2.md')).toBe(true)
    const localeTwin = locale.find(route => !route.has)!
    const localeNegotiated = locale.find(route => route.has)!
    expect(rewrite(localeTwin, '/fr/docs/guide.md')).toBe('/raw/fr/docs/guide.md')
    expect(rewrite(localeNegotiated, '/fr/docs/guide')).toBe('/raw/fr/docs/guide.md')
    expect(matches(localeNegotiated, '/docs/guide')).toBe(false)
  })
})

describe('vercelMarkdownRoutes: cached routes', () => {
  // Everything under `/docs` is ISR, the root is prerendered.
  const config = createConfig({ cachedRoutes: ['/docs/**'] })
  const routes = vercelMarkdownRoutes(config)
  const docs = routes.filter(route => route.headers?.Location === '/raw/docs/$1.md')
  const root = routes.filter(route => route.dest === '/raw/index.md' && route.has)

  it('redirects instead of rewriting on a cached pattern', () => {
    expect(docs).toHaveLength(2)
    for (const route of docs) {
      expect(route.status).toBe(307)
      expect(route.dest).toBeUndefined()
      expect(route.check).toBeUndefined()
      expect(route.headers?.Vary).toBe(MARKDOWN_VARY)
    }
    expect(docs[0]?.has?.[0]?.key).toBe('accept')
    expect(docs[1]?.has?.[0]?.key).toBe('user-agent')
  })

  it('expands the wildcard captures into `Location`', () => {
    const route = docs[0]!
    expect(matches(route, '/docs/foo')).toBe(true)
    expect('/docs/3.x/guide'.replace(new RegExp(route.src), route.headers!.Location!)).toBe('/raw/docs/3.x/guide.md')
  })

  it('leaves the query string to the CDN, which re-attaches it itself', () => {
    // Vercel matches `src` against the pathname excluding the querystring and
    // passes the incoming query on to the destination, so a `Location` of its
    // own would end up duplicating it. `/compare?tools=cursor,zed` reaches
    // `/raw/compare.md?tools=cursor,zed`, which is what the middleware builds
    // by hand on the presets that have no CDN in front of them.
    for (const route of routes) {
      expect(route.headers?.Location || '').not.toContain('?')
      expect(route.dest || '').not.toContain('?')
    }
    expect('/docs/compare'.replace(new RegExp(docs[0]!.src), docs[0]!.headers!.Location!)).toBe('/raw/docs/compare.md')
  })

  it('leaves the uncached patterns rewriting', () => {
    expect(root).toHaveLength(2)
    expect(root.every(route => route.check && !route.status)).toBe(true)
  })

  it('keeps the `.md` twin a rewrite: one variant per URL, nothing to poison', () => {
    const twin = routes.find(route => route.dest === '/raw/docs/$1.md')
    expect(twin).toBeDefined()
    expect(twin!.has).toBeUndefined()
    expect(twin!.status).toBeUndefined()
    expect(rewrite(twin!, '/docs/foo.md')).toBe('/raw/docs/foo.md')
  })

  it('still labels cached pages with `Vary` through the leading continue route', () => {
    expect(routes[0]?.continue).toBe(true)
    expect(matches(routes[0]!, '/docs/foo')).toBe(true)
  })

  /** Where the first 307 matching a path sends it, the way the CDN reads the table. */
  const redirect = (table: VercelRoute[], path: string) => {
    const route = table.find(route => route.status === 307 && matches(route, path))
    return route && path.replace(new RegExp(route.src), route.headers!.Location!)
  }

  it('redirects only the pages a pattern matches under a rule wider than the patterns', () => {
    // `/fr/pricing` has no twin: no pattern matches it, so the runtime serves
    // its HTML and a 307 built from the rule alone would land on a 404.
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/*/docs/**' }],
      cachedRoutes: ['/fr/**']
    }))

    expect(redirect(site, '/fr/docs/guide')).toBe('/raw/fr/docs/guide.md')
    expect(redirect(site, '/fr/docs/guide/')).toBe('/raw/fr/docs/guide.md')
    expect(redirect(site, '/fr/pricing')).toBeUndefined()
    expect(redirect(site, '/fr/docs')).toBeUndefined()
    expect(redirect(site, '/fr')).toBeUndefined()
  })

  it('leaves an exact pattern under a cached rule to its own redirect, which knows its `raw`', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/blog/pinned', raw: '/custom/pinned.md' }, { path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/blog/**']
    }))

    expect(redirect(site, '/blog/pinned')).toBe('/custom/pinned.md')
    expect(redirect(site, '/blog/pinned/')).toBe('/custom/pinned.md')
    expect(redirect(site, '/blog/other')).toBe('/raw/blog/other.md')
    expect(site.filter(route => route.status === 307 && matches(route, '/blog/pinned'))).toHaveLength(2)
  })

  it('redirects a cached path a wildcard inside a segment matches', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/docs/v*/**' }, { path: '/*/docs/**' }],
      cachedRoutes: ['/docs/v1/**']
    }))
    const rewrite = site.find(route => route.dest && route.has && matches(route, '/docs/v1/guide'))

    expect(redirect(site, '/docs/v1/guide')).toBe('/raw/docs/v1/guide.md')
    expect(rewrite).toBeUndefined()
  })

  it('reads a configured path as written, a literal `%` included', () => {
    // `/blog/a%20b` is a decoded path holding a `%`; decoded again it would
    // read as `/blog/a b` and lose its own redirect to the wildcard pair.
    const config = createConfig({
      routes: [{ path: '/blog/a%20b', raw: '/custom/pinned.md' }, { path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/blog/**']
    })

    expect(redirect(vercelMarkdownRoutes(config), '/blog/a%2520b')).toBe('/custom/pinned.md')
    expect(negotiatedRawPath(config, '/blog/a%2520b', { accept: 'text/markdown' })).toBe('/custom/pinned.md')
  })

  it('emits no pair for a rule whose only pages are exact patterns', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/blog/pinned' }, { path: '/docs/**' }],
      cachedRoutes: ['/blog/**']
    }))

    expect(redirect(site, '/blog/pinned')).toBe('/raw/blog/pinned.md')
    expect(redirect(site, '/blog/other')).toBeUndefined()
    expect(site.filter(route => route.status === 307)).toHaveLength(2)
  })

  it('adds no lookahead where a pattern covers the whole rule', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/docs/**']
    }))
    const pair = site.filter(route => route.headers?.Location === '/raw/docs/$1.md')

    expect(pair).toHaveLength(2)
    expect(pair[0]!.src).not.toContain('(?=')
  })

  // A rule only demotes a pattern it covers *entirely*. Comparing static-prefix
  // lengths instead tied `/` with `/**`, so one cached page took the whole site
  // down to redirects with it.
  it('does not let a cached `/` demote every other pattern', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/']
    }))

    const home = site.filter(route => route.headers?.Location === '/raw/index.md')
    expect(home).toHaveLength(2)
    expect(home.every(route => route.status === 307)).toBe(true)

    const rest = site.filter(route => route.dest === '/raw/$1.md' && route.has)
    expect(rest).toHaveLength(2)
    expect(rest.every(route => route.check && !route.status)).toBe(true)
  })

  // radix3 reads `**` as zero or more segments, so `/docs/**` caches `/docs`
  // itself. Reading the rule with `compilePattern`, one or more, left the
  // section root rewriting onto a cache that really exists.
  it('treats a section root as cached by its own `**` rule', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/docs' }],
      cachedRoutes: ['/docs/**']
    }))

    const docs = site.filter(route => route.headers?.Location === '/raw/docs.md')
    expect(docs).toHaveLength(2)
    expect(docs.every(route => route.status === 307)).toBe(true)
    expect(site.some(route => route.dest === '/raw/docs.md' && route.has)).toBe(false)
  })

  it('emits one redirect per path, never two', () => {
    const site = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/docs/**' }],
      cachedRoutes: ['/docs/**', '/docs/api/**']
    }))

    for (const path of ['/', '/docs/guide', '/docs/api/x']) {
      const hit = site.filter(route => route.status === 307 && matches(route, path))
      expect(hit.length).toBeLessThanOrEqual(2)
      const targets = new Set(hit.map(route => path.replace(new RegExp(route.src), route.headers!.Location!)))
      expect(targets.size).toBeLessThanOrEqual(1)
    }
  })

  it('matches a route rule by static prefix, whatever the wildcards are', () => {
    // `/docs/**` the rule, `/docs/*/api` the pattern: same prefix, still cached.
    const nested = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/docs/*/api' }],
      cachedRoutes: ['/docs/**']
    }))
    expect(nested.filter(route => route.status === 307)).toHaveLength(2)
  })

  it('does not redirect a pattern that no rule overlaps', () => {
    const other = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/blog/**' }],
      cachedRoutes: ['/docs/**']
    }))
    expect(other.filter(route => route.status === 307)).toHaveLength(0)
  })

  it('does not demote a broad pattern because one narrow rule is cached', () => {
    // The default route set with a single ISR section. Marking `/**` cached
    // would turn every page on the site into a redirect.
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/docs/**']
    }))

    const catchAll = routes.filter(route => route.dest === '/raw/$1.md')
    expect(catchAll.every(route => !route.status)).toBe(true)
    expect(routes.filter(route => route.dest === '/raw/index.md').every(route => !route.status)).toBe(true)

    // The cached section gets its own redirect pair, ahead of that rewrite,
    // and a second one for the root the wildcard cannot reach.
    const cached = routes.filter(route => route.status === 307)
    expect(cached).toHaveLength(4)
    expect(cached.filter(route => route.headers?.Location === '/raw/docs/$1.md')).toHaveLength(2)
    expect(cached.filter(route => route.headers?.Location === '/raw/docs.md')).toHaveLength(2)
    expect(routes.indexOf(cached[0]!)).toBeLessThan(routes.indexOf(catchAll[0]!))
    expect(matches(cached[0]!, '/docs/guide')).toBe(true)
    expect(matches(cached[0]!, '/about')).toBe(false)
  })

  // `vercel build` regroups the table it deploys and hoists a `check: true`
  // rewrite above the plain redirects, so the catch-all used to swallow every
  // cached page: `check` found no static twin, the request fell through to the
  // function, and its 307 was cached under the path alone. The rewrite has to
  // refuse those paths itself rather than trusting its position in the array.
  it('keeps the catch-all rewrite off the paths a cached rule redirects', () => {
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/docs/**', '/changelog']
    }))

    const catchAll = routes.filter(route => route.dest === '/raw/$1.md' && route.has)
    expect(catchAll).toHaveLength(2)
    for (const route of catchAll) {
      for (const path of ['/docs', '/docs/guide', '/docs/api/x', '/changelog']) {
        expect(matches(route, path)).toBe(false)
      }
      // Everything else still rewrites, and the lookahead leaves `$1` alone.
      expect(matches(route, '/about')).toBe(true)
      expect(rewrite(route, '/about')).toBe('/raw/about.md')
      expect(rewrite(route, '/blog/hello')).toBe('/raw/blog/hello.md')
    }

    // Each of those paths still has a redirect of its own to fall on. The bare
    // section root included: refusing it in the rewrite without answering it
    // here would put it back on the origin, which is what this refusal is for.
    for (const path of ['/docs', '/docs/guide', '/docs/api/x', '/changelog']) {
      expect(routes.some(route => route.status === 307 && matches(route, path))).toBe(true)
    }
  })

  // `**` is zero or more segments to the rule matcher, so `/docs/**` caches
  // `/docs`, while the pattern its redirect compiles wants a segment after the
  // slash. The root needs an entry of its own or it falls between the two.
  it('redirects the root of a cached section', () => {
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/docs/**']
    }))

    for (const path of ['/docs', '/docs/']) {
      const hit = routes.filter(route => route.status === 307 && matches(route, path))
      expect(hit).toHaveLength(2)
      expect(hit.every(route => route.headers?.Location === '/raw/docs.md')).toBe(true)
    }
  })

  // The lookahead spells the trailing slash, so a redirect that does not is a
  // path both halves refuse, which lands on the origin the pair exists to
  // spare. comark-docs writes an exact rule beside the wildcard for every
  // content section, so that is a section root per section.
  it('redirects an exact cached rule with or without its trailing slash', () => {
    const alone = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/changelog']
    }))

    for (const path of ['/changelog', '/changelog/']) {
      const hit = alone.filter(route => matches(route, path))
      expect(hit.filter(route => route.dest), path).toHaveLength(0)
      const redirects = hit.filter(route => route.status === 307)
      expect(redirects, path).toHaveLength(2)
      expect(redirects.every(route => route.headers?.Location === '/raw/changelog.md'), path).toBe(true)
    }
  })

  it('redirects a section root with or without its trailing slash', () => {
    // The exact rule answers the root here, so the wildcard beside it must not
    // add a second pair on either spelling.
    const paired = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/docs', '/docs/**']
    }))

    for (const path of ['/docs', '/docs/']) {
      const hit = paired.filter(route => matches(route, path))
      expect(hit.filter(route => route.dest), path).toHaveLength(0)
      const redirects = hit.filter(route => route.status === 307)
      expect(redirects, path).toHaveLength(2)
      expect(redirects.every(route => route.headers?.Location === '/raw/docs.md'), path).toBe(true)
    }
  })

  it('leaves a section root that is answered already', () => {
    // An exact rule beside the wildcard, which is how a site that lists its
    // sections writes them, and the root must not collect two redirects.
    const paired = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/docs', '/docs/**']
    }))
    expect(paired.filter(route => route.status === 307 && matches(route, '/docs'))).toHaveLength(2)

    // No route matches the root, so there is no twin to send it to. No rewrite
    // claims it either, since both compile from the same patterns.
    const unrouted = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }],
      cachedRoutes: ['/docs/**']
    }))
    expect(unrouted.filter(route => matches(route, '/docs') && (route.status === 307 || route.dest))).toHaveLength(0)

    // An excluded root serves HTML only, so neither half should claim it.
    const skipped = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      excludePrefixes: ['/_', '/api/', '/mcp', '/.well-known/', '/docs'],
      cachedRoutes: ['/docs/**']
    }))
    expect(skipped.filter(route => matches(route, '/docs') && (route.status === 307 || route.dest))).toHaveLength(0)
  })

  it('leaves the raw prefix out of the section roots', () => {
    // A site caching its own twins writes `routeRules['/raw/**']`, whose root is
    // the raw prefix itself. It is not an excluded prefix, and redirected it
    // would send `/raw` to `/raw/raw.md`, a twin of a page that does not exist.
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/raw/**']
    }))

    expect(routes.filter(route => route.status === 307 && matches(route, '/raw'))).toHaveLength(0)
  })

  it('leaves a dotted section root alone', () => {
    // `/docs/3.x` reads as an asset to the runtime, which negotiates neither
    // half of it, so no redirect may claim it either.
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/' }, { path: '/**' }],
      cachedRoutes: ['/docs/3.x/**']
    }))

    expect(routes.filter(route => route.status === 307 && matches(route, '/docs/3.x'))).toHaveLength(0)
  })

  it('leaves the rewrite alone when no cached rule overlaps it', () => {
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/blog/**' }],
      cachedRoutes: ['/docs/**']
    }))

    const catchAll = routes.filter(route => route.dest === '/raw/blog/$1.md' && route.has)
    expect(catchAll).toHaveLength(2)
    expect(catchAll.every(route => !route.src.includes('(?!(?:'))).toBe(true)
    expect(rewrite(catchAll[0]!, '/blog/hello')).toBe('/raw/blog/hello.md')
  })

  it('redirects the whole pattern when the rule covers it', () => {
    const routes = vercelMarkdownRoutes(createConfig({
      routes: [{ path: '/docs/**' }],
      cachedRoutes: ['/**']
    }))

    expect(routes.filter(route => route.status === 307)).toHaveLength(2)
    expect(routes.filter(route => route.dest === '/raw/docs/$1.md')).toHaveLength(1)
  })

  it('keeps every route under Vercel\'s 4096 characters with a rule per locale', () => {
    // Each locale cached on its own, like a store with a market per country
    const locales = ['de', 'en', 'es', 'fr', 'it'].flatMap(language => ['au', 'ca', 'de', 'es', 'fr', 'gb', 'it', 'jp', 'us'].map(country => `${language}-${country}`))
    const sections = ['/products/**', '/collections/**', '/pages/**', '/policies/**', '/blogs', '/blogs/**']
    const routes = vercelMarkdownRoutes(createConfig({
      routes: ['', '/*'].flatMap(prefix => ['/index', '/search', '/products/*', '/collections/*', '/blogs', '/blogs/*'].map(path => ({ path: `${prefix}${path}` }))).concat({ path: '/' }),
      cachedRoutes: ['/', ...sections, ...locales.flatMap(locale => [`/${locale}`, ...sections.map(section => `/${locale}${section}`)])]
    }))

    expect(Math.max(...routes.map(route => route.src.length))).toBeLessThanOrEqual(4096)

    // A cached page of a locale still goes to its 307, never to a rewrite
    for (const path of ['/de-de/products/sweatpants', '/fr-fr/blogs', '/products/sweatpants']) {
      expect(rewrites(routes).filter(route => matches(route, path)), path).toHaveLength(0)
      expect(routes.filter(route => route.status === 307 && matches(route, path)).length, path).toBeGreaterThan(0)
    }

    // A page no rule caches is still rewritten
    expect(rewrites(routes).filter(route => matches(route, '/de-de/search')).length).toBeGreaterThan(0)
  })

  it('never makes the alternatives longer than they were', () => {
    // One-letter heads with a tail each save less than the group costs
    const sources = 'abc'.split('').flatMap(head => [`/${head}/${head}x`, `/${head}/${head}y`])
    expect(joinAlternatives(sources)).toBe(sources.join('|'))
    expect(joinAlternatives(['/de-de/products/(?:.+?)', '/fr-fr/products/(?:.+?)'])).toBe('/(?:de-de|fr-fr)/products/(?:.+?)')
  })

  it('keeps the table the same size either way', () => {
    expect(routes.length).toBe(vercelMarkdownRoutes(createConfig()).length)
  })
})

describe('vercelMarkdownRoutes: user-agent matcher', () => {
  const config = createConfig()
  const uaRoute = vercelMarkdownRoutes(config).find(route => route.has?.[0]?.key === 'user-agent')
  const value = uaRoute?.has?.[0]?.value || ''

  it('escapes regex specials and folds the case', () => {
    expect(value).toBe('.*([cC][lL][aA][uU][dD][eE][bB][oO][tT]|[gG][pP][tT][bB][oO][tT]|[cC][uU][rR][lL]/8\\.4).*')
    expect(new RegExp(value).test('curl/8x4')).toBe(false)
  })

  it('includes every configured agent', () => {
    for (const agent of config.userAgents) {
      expect(new RegExp(value).test(`Mozilla/5.0 (compatible; ${agent}/1.0)`)).toBe(true)
    }
    expect(new RegExp(value).test('Mozilla/5.0 (Macintosh) Chrome/131.0')).toBe(false)
  })

  it('matches case-insensitively, like the runtime', () => {
    // Spelled into the pattern, `[qQ]`-style: the origin lowercases both
    // sides, and whether the edge's `has` matching is case-insensitive is an
    // observation nothing may depend on.
    expect(new RegExp(value).test('claudebot/1.0')).toBe(true)
    expect(new RegExp(value).test('GPTBOT')).toBe(true)
  })
})

describe('vercelMarkdownRoutes: explicit markdown refusal', () => {
  const routes = vercelMarkdownRoutes(createConfig())
  const accept = routes.filter(route => route.has?.[0]?.key === 'accept')
  const userAgent = routes.filter(route => route.has?.[0]?.key === 'user-agent')

  /** How Vercel evaluates a matcher value: RE2, anchored on the whole header. */
  const refuses = (header: string) => new RegExp(`^(?:${accept[0]!.missing![0]!.value})$`).test(header)

  it('guards every `Accept` route and no other', () => {
    expect(accept.length).toBeGreaterThan(0)
    for (const route of accept) {
      expect(route.missing).toEqual([{ type: 'header', key: 'accept', value: expect.any(String) }])
    }
    // A known agent user agent gets markdown whatever its `Accept` says, the
    // same as `negotiatedRawPath`.
    for (const route of userAgent) {
      expect(route.missing).toBeUndefined()
    }
  })

  it('matches the headers that refuse markdown', () => {
    for (const header of [
      'text/markdown;q=0',
      'text/markdown;q=0, text/html',
      'text/markdown; q=0',
      'text/markdown;Q=0',
      'Text/Markdown;q=0',
      'text/markdown;q=0.0',
      'text/markdown;q=0.000',
      'text/html, text/markdown;q=0'
    ]) {
      expect(refuses(header), header).toBe(true)
      // The whole point: the runtime says no too, so edge and origin agree.
      expect(acceptsMarkdown(header), header).toBe(false)
    }
  })

  it('leaves every real quality alone', () => {
    for (const header of [
      'text/markdown',
      'text/markdown;q=1',
      'text/markdown;q=0.5',
      'text/markdown;q=0.05',
      'text/markdown, text/html;q=0.9',
      'text/html;q=0, text/markdown'
    ]) {
      expect(refuses(header), header).toBe(false)
      expect(acceptsMarkdown(header), header).toBe(true)
    }
  })

  it('cannot express full q-value precedence, a known divergence', () => {
    // `text/html` outranks markdown, so the origin returns HTML while the edge
    // rewrites. Nothing a regex matcher can say, so it stays documented rather
    // than half-solved.
    expect(acceptsMarkdown('text/markdown;q=0.1, text/html;q=0.9')).toBe(false)
    expect(refuses('text/markdown;q=0.1, text/html;q=0.9')).toBe(false)
  })
})

describe('vercelMarkdownRoutes: methods', () => {
  it('scopes every route to GET/HEAD, matching the middleware', () => {
    // The negotiation middleware returns early for anything but GET/HEAD, so
    // an unscoped edge route 406ed or rewrote a POST the origin would serve.
    const config = createConfig({ notAcceptable: true, cachedRoutes: ['/docs/**'], links: LINKS })

    for (const route of [...vercelMarkdownRoutes(config), ...vercelTwinLinkRoutes(config)]) {
      if (route.src === '^/$' && route.headers?.Link) {
        // The homepage Link route stands in for the `/` route rule, which the
        // origin applies to every method.
        expect(route.methods).toBeUndefined()
      } else {
        expect(route.methods, route.src).toEqual(['GET', 'HEAD'])
      }
    }
  })
})

describe('vercelTwinLinkRoutes: canonical Link on the twins', () => {
  // Emitted in the `hit` phase, which only runs once a static file matched:
  // the pair reaches every prerendered twin and no function answer, so the
  // raw handler keeps setting its own and a missing twin's 404 advertises no
  // page. The phase accepts nothing but header routes carrying `continue`.
  const linkRoutes = vercelTwinLinkRoutes(createConfig())

  it('stays out of the leading table and header-only, as the `hit` phase requires', () => {
    expect(vercelMarkdownRoutes(createConfig()).some(route => route.headers?.Link?.includes('rel="canonical"'))).toBe(false)
    expect(linkRoutes.length).toBeGreaterThan(0)
    for (const route of linkRoutes) {
      expect(route.continue, route.src).toBe(true)
      expect(route.dest, route.src).toBeUndefined()
      expect(route.status, route.src).toBeUndefined()
      expect(route.headers?.Link, route.src).toContain('rel="canonical"')
    }
  })

  it('labels both twin URL spaces of a wildcard pattern', () => {
    // A prerendered twin is answered off the filesystem, so the handler that
    // sets this header never runs and the table has to say it instead.
    for (const path of ['/docs/button.md', '/raw/docs/button.md']) {
      const route = linkRoutes.find(candidate => matches(candidate, path))
      expect(route, path).toBeDefined()
      const link = path.replace(new RegExp(route!.src), route!.headers!.Link!)
      expect(link).toBe(formatLinkHeader([
        { href: 'https://example.com/docs/button', rel: 'canonical' },
        { href: 'https://example.com/docs/button', rel: 'alternate', type: 'text/html' }
      ]))
    }
  })

  it('maps an exact raw override to its page, not to the capture', () => {
    const index = linkRoutes.filter(route => matches(route, '/raw/index.md'))

    expect(index).toHaveLength(1)
    expect(index[0]!.headers!.Link).toContain('<https://example.com>; rel="canonical"')
    expect(index[0]!.headers!.Link).not.toContain('/index')
  })

  it('skips a raw destination the site serves itself', () => {
    // An exact `raw` under an excluded prefix is the site's own document: no
    // entry for it, and no garbage sliced into the wildcard's lookahead.
    const routes = vercelTwinLinkRoutes(createConfig({
      routes: [{ path: '/design', raw: '/design.md' }, { path: '/**' }],
      excludePrefixes: ['/_', '/api/', '/design.md']
    }))
    const links = routes

    expect(links.some(route => matches(route, '/design.md'))).toBe(false)
    expect(routes.some(route => route.src.includes('(?:ign'))).toBe(false)
    expect(links.filter(route => matches(route, '/raw/index.md'))).toHaveLength(1)
  })

  it('maps the root twin to the site URL when only a wildcard covers `/`', () => {
    const routes = vercelTwinLinkRoutes(createConfig({ routes: [{ path: '/**' }] }))
    const links = routes
    const index = links.filter(route => matches(route, '/raw/index.md'))

    expect(index).toHaveLength(1)
    expect(index[0]!.headers!.Link).toContain('<https://example.com>; rel="canonical"')
    expect(index[0]!.headers!.Link).not.toContain('/index')
  })

  it('leaves an index-shaped twin to its frontmatter', () => {
    // `/docs/index.md` folds to `/docs` at the origin, so a capture-derived
    // header would advertise a page URL the handler never serves. No pair
    // beats a wrong one: the document still carries `canonical_url`.
    for (const path of ['/index.md', '/docs/index.md', '/raw/docs/index.md']) {
      expect(linkRoutes.some(route => matches(route, path)), path).toBe(false)
    }
  })

  it('keeps the root twin entry when `/` negotiates through another raw', () => {
    // The guard is keyed on the twin having an owner, not on a `/` route
    // existing: with a `raw` override the route no longer names
    // `/raw/index.md`, which the origin serves regardless.
    const routes = vercelTwinLinkRoutes(createConfig({ routes: [{ path: '/', raw: '/raw/home.md' }, { path: '/**' }] }))
    const links = routes
    const index = links.filter(route => matches(route, '/raw/index.md'))

    expect(index).toHaveLength(1)
    expect(index[0]!.headers!.Link).toContain('<https://example.com>; rel="canonical"')
    expect(links.filter(route => matches(route, '/raw/home.md'))).toHaveLength(1)
  })

  it('collapses routes naming the same twin into one entry', () => {
    // `/` and `/index` both map to `/raw/index.md`: two entries would stack
    // two conflicting headers on one response, and the origin folds `/index`
    // into `/` anyway.
    const routes = vercelTwinLinkRoutes(createConfig({ routes: [{ path: '/' }, { path: '/index' }, { path: '/**' }] }))
    const links = routes
    const index = links.filter(route => matches(route, '/raw/index.md'))

    expect(index).toHaveLength(1)
    expect(index[0]!.headers!.Link).toContain('<https://example.com>; rel="canonical"')
    expect(links.some(route => matches(route, '/index.md'))).toBe(false)
  })

  it('folds an index-shaped exact route in its static entry', () => {
    // The origin folds `/docs/index` into `/docs`, so the twin's static
    // entry has to advertise the folded URL, the one that answers.
    const routes = vercelTwinLinkRoutes(createConfig({ routes: [{ path: '/docs/index' }, { path: '/**' }] }))
    const links = routes
    const entry = links.filter(route => matches(route, '/raw/docs/index.md'))

    expect(entry).toHaveLength(1)
    expect(entry[0]!.headers!.Link).toContain('<https://example.com/docs>; rel="canonical"')
  })

  it('emits nothing without a configured site URL', () => {
    // The value embeds the page URL and the edge cannot know the request
    // host at build time, so the origin-rendered responses keep the header
    // and the prerendered twins go without, the pre-existing behavior.
    expect(vercelTwinLinkRoutes(createConfig({ siteUrl: '' }))).toHaveLength(0)
  })
})

describe('vercelMarkdownRoutes: non-ASCII exact patterns', () => {
  const config = createConfig({ routes: [{ path: '/文档' }, { path: '/docs/**' }] })
  const routes = vercelMarkdownRoutes(config)

  it('rewrites the encoded twin URL and the encoded negotiated page', () => {
    const twin = rewrites(routes).find(route => matches(route, '/%E6%96%87%E6%A1%A3.md'))
    expect(twin?.dest).toBe('/raw/%E6%96%87%E6%A1%A3.md')

    const page = rewrites(routes).find(route => matches(route, '/%E6%96%87%E6%A1%A3'))
    expect(page?.dest).toBe('/raw/%E6%96%87%E6%A1%A3.md')
  })

  it('encodes a non-ASCII raw prefix in the wildcard destinations too', () => {
    // The exact destinations encode the whole `rawDestination`, so a decoded
    // prefix here would ship half-encoded rewrites for the same site.
    const prefixed = vercelMarkdownRoutes(createConfig({ rawPrefix: '/原始', routes: [{ path: '/docs/**' }] }))
    const twin = rewrites(prefixed).find(route => matches(route, '/docs/guide.md'))

    expect(twin?.dest).toBe('/%E5%8E%9F%E5%A7%8B/docs/$1.md')
  })

  it('keeps the canonical Link header ASCII-clean', () => {
    // The raw handler encodes `canonicalUrl` before it reaches a header;
    // the edge pair has to spell it the same way, and a raw UTF-8 header
    // value is invalid at the CDN anyway.
    const pairs = vercelTwinLinkRoutes(config)
    const twinPair = pairs.find(route => new RegExp(route.src).test('/raw/%E6%96%87%E6%A1%A3.md'))
    expect(twinPair?.headers?.Link).toContain('<https://example.com/%E6%96%87%E6%A1%A3>; rel="canonical"')
  })
})

describe('vercelMarkdownRoutes: case', () => {
  it('matches every path the way the runtime does, case included', () => {
    const config = createConfig({
      routes: [{ path: '/blog/pinned', raw: '/custom/pinned.md' }, { path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      cachedRoutes: ['/blog/**']
    })

    expect(vercelMarkdownRoutes(config).every(route => route.caseSensitive)).toBe(true)
    expect(vercelTwinLinkRoutes(config).every(route => route.caseSensitive)).toBe(true)
  })
})

describe('vercelMarkdownRoutes: parity with the runtime', () => {
  type Headers = Record<string, string>

  /**
   * The answer of the first route that ends routing, read the way the edge
   * reads the table: `has` and `missing` values anchored and case-sensitive.
   */
  function edge(config: NegotiationConfig, path: string, headers: Headers): string | undefined {
    const matcher = (entry: { key: string, value: string }) =>
      headers[entry.key] !== undefined && new RegExp(`^(?:${entry.value})$`).test(headers[entry.key]!)
    for (const route of vercelMarkdownRoutes(config)) {
      const src = new RegExp(route.src)
      if (!src.test(path) || route.continue || (route.has && !route.has.every(matcher)) || route.missing?.some(matcher)) {
        continue
      }
      if (route.status === 406) {
        return '406'
      }
      return path.replace(src, route.status ? route.headers!.Location! : route.dest!)
    }
    return undefined
  }

  function origin(config: NegotiationConfig, path: string, headers: Headers): string | undefined {
    const options = { path, accept: headers.accept, userAgent: headers['user-agent'] }
    return negotiatedRawPath(config, path, options) ?? (notAcceptable(config, options) ? '406' : undefined)
  }

  const config = createConfig({ routes: [{ path: '/' }, { path: '/**' }], excludePrefixes: EXCLUDE_PREFIXES, notAcceptable: true })
  const agent = { 'user-agent': 'ClaudeBot/1.0' }
  const markdown = { accept: 'text/markdown' }

  const expectParity = (site: NegotiationConfig, cases: [string, Headers][]) => {
    for (const [path, headers] of cases) {
      expect(edge(site, path, headers), `${path} ${JSON.stringify(headers)}`).toBe(origin(site, path, headers))
    }
  }

  it('excludes the same prefixes', () => {
    const paths = ['/mcp', '/mcp/', '/mcp/x', '/mcp-guide', '/mcp-toolkit/setup', '/api', '/api/', '/api/x', '/apis', '/_nuxt/x', '/.well-known/api-catalog']
    expectParity(config, paths.flatMap(path => [[path, agent], [path, markdown]] as [string, Headers][]))
  })
  it('reads a dotted last segment the same way', () => {
    const paths = ['/docs/3.x', '/docs/3.x/', '/docs/3.x/guide', '/logo.png', '/llms.txt']
    expectParity(config, paths.flatMap(path => [[path, agent], [path, markdown]] as [string, Headers][]))
  })
  it('matches a pattern spelled with characters the encoder rewrites', () => {
    const site = createConfig({ routes: [{ path: '/café/**' }, { path: '/x y/**' }], excludePrefixes: EXCLUDE_PREFIXES })
    const paths = ['/caf%C3%A9/x', '/caf%C3%A9/x.md', '/x%20y/z', '/x%20y/z.md']
    expectParity(site, paths.flatMap(path => [[path, agent], [path, markdown], [path, {}]] as [string, Headers][]))
  })
  it('matches a percent escape in either hex case', () => {
    const site = createConfig({ routes: [{ path: '/café' }, { path: '/café/**' }], excludePrefixes: [...EXCLUDE_PREFIXES, '/café/privé'] })
    const paths = ['/caf%c3%a9', '/caf%c3%a9.md', '/caf%c3%A9/x', '/caf%c3%a9/x.md', '/caf%c3%a9/priv%c3%a9/x', '/CAF%C3%A9/x']
    // Compared decoded: the edge spells the destination as the pattern does, the runtime as the request did.
    const decoded = (path?: string) => path && decodeURI(path)
    for (const path of paths) {
      for (const headers of [agent, markdown, {}]) {
        expect(decoded(edge(site, path, headers)), `${path} ${JSON.stringify(headers)}`).toBe(decoded(origin(site, path, headers)))
      }
    }
    expect(edge(site, '/caf%c3%a9/x', agent)).toBe('/raw/caf%C3%A9/x.md')
    expect(edge(site, '/caf%c3%a9/priv%c3%a9/x', agent)).toBeUndefined()
    expect(edge(site, '/CAF%C3%A9/x', agent)).toBeUndefined()
  })
  it('reads `Accept` in any case', () => {
    const strict = createConfig({ routes: [{ path: '/' }, { path: '/**' }], excludePrefixes: EXCLUDE_PREFIXES, notAcceptable: true })
    const headers = ['Text/Markdown', 'TEXT/MARKDOWN;q=0.5', 'Text/HTML, application/json', 'TEXT/*', 'Application/JSON']
    expectParity(strict, headers.map(accept => ['/docs/guide', { accept }] as [string, Headers]))
  })
  it('reads the raw prefix and the `.md` suffix the same way', () => {
    const exact = createConfig({ routes: [{ path: '/' }, { path: '/changelog' }, { path: '/docs/**' }], excludePrefixes: EXCLUDE_PREFIXES })
    const paths = ['/raw', '/raw/', '/raw/docs/x.md', '/docs/x.md', '/docs/x.md/', '/docs/x/.md', '/docs/.md', '/changelog.md', '/changelog.md/', '/changelog/.md', '/.md', '/index.md', '/index.md/', '/index/.md', '/docs/index.md']
    for (const site of [config, exact]) {
      expectParity(site, paths.flatMap(path => [[path, agent], [path, markdown], [path, {}]] as [string, Headers][]))
    }
  })
  it('leaves a root served from `/index.md` the same way', () => {
    const site = createConfig({ routes: [{ path: '/', raw: '/index.md' }, { path: '/docs/**' }], excludePrefixes: EXCLUDE_PREFIXES })
    expectParity(site, ['/index.md', '/index/.md', '/'].flatMap(path => [[path, agent], [path, markdown], [path, {}]] as [string, Headers][]))
    expect(edge(site, '/index.md', {})).toBeUndefined()
  })
  it('refuses an excluded `/index.md` the same way', () => {
    const site = createConfig({ routes: [{ path: '/' }, { path: '/docs/**' }], excludePrefixes: [...EXCLUDE_PREFIXES, '/index'] })
    expectParity(site, ['/index.md', '/index/.md'].map(path => [path, {}] as [string, Headers]))
    expect(negotiatedRawPath(site, '/index.md')).toBeUndefined()
  })
})
