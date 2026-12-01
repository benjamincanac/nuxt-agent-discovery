import { request as httpRequest } from 'node:http'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { fetch, setup, url } from '@nuxt/test-utils/e2e'
import { BROWSER_ACCEPT, CLAUDE_BOT, INDEX_RESOURCES, MARKDOWN_CONTENT_TYPE, MARKDOWN_VARY, SITE_URL } from './expected'
import { describeSharedDocuments } from './shared'

/**
 * A request `fetch()` cannot make. `Sec-Fetch-Mode` is a forbidden header
 * name, so undici replaces whatever is passed with `cors` and sends it on
 * every request, which is neither the navigation nor the bare non-browser
 * client the error rules are written against.
 */
function request(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: string }> {
  return new Promise((resolve, reject) => {
    httpRequest(url(path), { method, headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }))
    }).on('error', reject).end()
  })
}

/**
 * The `@nuxt/content` fixture, built and served on the Node preset. Covers the
 * acceptance criteria that don't need the edge: negotiation on a page, the
 * `.md` twin, `Vary`, the markdown 404, and the discovery documents.
 */
await setup({
  rootDir: fileURLToPath(new URL('../fixtures/basic', import.meta.url)),
  build: true,
  server: true,
  setupTimeout: 300000
})

describeSharedDocuments()

describe('content negotiation', () => {
  it('keeps HTML for a browser `Accept`', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: BROWSER_ACCEPT } })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('<!DOCTYPE html>')
  })

  it('keeps HTML when markdown is explicitly refused with `q=0`', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'text/markdown;q=0, text/html' } })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  it('keeps HTML when html outranks markdown', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'text/markdown;q=0.4, text/html;q=0.9' } })

    expect(response.headers.get('content-type')).toContain('text/html')
  })

  // HTML is the one representation this client refused, and markdown rates
  // through its wildcard, so there is nothing else left to answer with.
  it('serves markdown when html is refused and a wildcard permits it', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'text/html;q=0, */*;q=1' } })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(MARKDOWN_CONTENT_TYPE)
    expect(response.headers.get('vary')).toBe(MARKDOWN_VARY)
  })
})

// `notAcceptable: true` in this fixture. A page has an HTML and a markdown
// representation and nothing else, so an `Accept` allowing neither has nothing
// to be answered with.
// h3 v1 decodes `event.path`, where an escaped `#` or `?` reads as the real
// separator and the request lands on another page. Nitro 3 keeps the escape.
describe('encoded separators in the path', () => {
  it('does not cut a negotiated path at an escaped `#` or `?`', async () => {
    for (const path of ['/docs/getting-started%23zzz', '/docs/getting-started%3Fzzz']) {
      const response = await fetch(path, { headers: { Accept: 'text/markdown' } })

      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain('# Getting Started')
    }
  })

  it('does not cut a raw twin path at an escaped `#`', async () => {
    const response = await fetch('/raw/docs/getting-started.md%23zzz')

    expect(response.status).toBe(404)
  })
})

describe('406 on a page whose representations were all refused', () => {
  it('refuses an `Accept` that rules out both, and says which they are', async () => {
    const response = await request('/docs/getting-started', { Accept: 'application/xml' })

    expect(response.status).toBe(406)
    expect(response.headers.vary).toBe(MARKDOWN_VARY)
    expect(response.headers['content-type']).toBe(MARKDOWN_CONTENT_TYPE)
    expect(response.body).toContain('# 406 Not Acceptable')
    expect(response.body).toContain('`text/html` and `text/markdown`')
  })

  // A browser `fetch()` keeps the JSON error it was written against, the same
  // rule that already governs every other status.
  it('refuses a browser `fetch()` too, in the shape that client expects', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'application/xml' } })

    expect(response.status).toBe(406)
    expect(response.headers.get('vary')).toBe(MARKDOWN_VARY)
    expect(response.headers.get('content-type')).toContain('application/json')
  })

  it('refuses markdown explicitly refused with no html to fall back on', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'text/markdown;q=0' } })

    expect(response.status).toBe(406)
  })

  // The only range here is JSON. A supported type sitting inside a parameter
  // value is not an offer, which the edge matcher has to agree on.
  it('does not read a representation out of a parameter value', async () => {
    const response = await fetch('/docs/getting-started', { headers: { Accept: 'application/json;profile="text/html"' } })

    expect(response.status).toBe(406)
  })

  // A mangled header is not an unacceptable one, so a proxy rewriting `Accept`
  // cannot take a page down.
  it('serves the page for a half-mangled `Accept`', async () => {
    for (const accept of ['text/', '/html', 'text/html/extra']) {
      const response = await fetch('/docs/getting-started', { headers: { Accept: accept } })
      expect(response.status, accept).toBe(200)
    }
  })

  it('keeps serving every client that sends a wildcard', async () => {
    for (const accept of [BROWSER_ACCEPT, '*/*', 'text/*']) {
      const response = await fetch('/docs/getting-started', { headers: { Accept: accept } })
      expect(response.status).toBe(200)
    }
  })

  it('never refuses a navigation', async () => {
    const response = await request('/docs/getting-started', {
      'Accept': 'application/xml',
      'Sec-Fetch-Mode': 'navigate'
    })

    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toContain('text/html')
  })

  it('never refuses a known agent', async () => {
    const response = await fetch('/docs/getting-started', {
      headers: { 'Accept': 'application/xml', 'User-Agent': CLAUDE_BOT }
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(MARKDOWN_CONTENT_TYPE)
  })

  // Only the pages negotiate, so only the pages can refuse them all.
  it('leaves the single-representation URLs alone', async () => {
    for (const path of ['/docs/getting-started.md', '/raw/docs/getting-started.md', '/llms.txt', '/sitemap.md']) {
      const response = await fetch(path, { headers: { Accept: 'application/xml' } })
      expect(response.status, path).toBe(200)
    }
  })
})

describe('errors', () => {
  it('answers an unknown page with HTML for a browser', async () => {
    const response = await fetch('/docs/nonexistent', {
      headers: { 'Accept': BROWSER_ACCEPT, 'Sec-Fetch-Mode': 'navigate' }
    })

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  it('offers the HTML 404 the same recovery links the markdown one carries', async () => {
    const html = await (await fetch('/docs/nonexistent', {
      headers: { 'Accept': BROWSER_ACCEPT, 'Sec-Fetch-Mode': 'navigate' }
    })).text()
    const markdown = await (await fetch('/docs/nonexistent', { headers: { 'User-Agent': CLAUDE_BOT } })).text()

    // The fixture's `error.vue` renders `useAgentResources()`, so the two
    // bodies list the same registry rather than a hand-kept copy of it. The
    // markdown side absolutizes; the page keeps the hrefs a browser wants.
    const recovery = markdown.split('## Where to look next')[1]!.split('\n##')[0]!
    const titled = [...recovery.matchAll(/^- \[([^\]]+)\]\(([^)]+)\)$/gm)]
    expect(titled.length).toBe(INDEX_RESOURCES.length)
    for (const [, title, href] of titled) {
      expect(html).toContain(`>${title}</a>`)
      expect(html).toContain(`href="${href!.replace(SITE_URL, '')}"`)
    }
  })
})

describe('@nuxt/content source', () => {
  it('strips the highlighter `<style>` node instead of exposing its CSS', async () => {
    const body = await (await fetch('/raw/docs/components/badge.md')).text()

    // The stringifier only drops a `<style>` node while it is last in the
    // tree, so appending the related links above would otherwise dump the
    // per-document shiki CSS variables into the markdown agents read.
    expect(body).not.toMatch(/^<style>$/m)
    expect(body).not.toContain('--shiki-')
    expect(body).toContain('```ts\nconst label = \'Badge\'\n```')
  })
})

describe('discovery documents', () => {
  it('emits the discovery `Link` header and `Vary` on the homepage', async () => {
    const response = await fetch('/')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('vary')).toBe(MARKDOWN_VARY)

    const link = response.headers.get('link') || ''
    expect(link).toContain('</llms.txt>; rel="describedby"; type="text/plain"')
    expect(link).toContain('</>; rel="alternate"; type="text/markdown"')
    expect(link).toContain('</.well-known/api-catalog>; rel="api-catalog"')
  })

  it('serves the RFC 9727 api-catalog', async () => {
    const response = await fetch('/.well-known/api-catalog')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/linkset+json')
    // Built once from the discovery registry, so it never changes between
    // builds and has no business costing a function invocation per request.
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')

    const linkset = (await response.json()) as { linkset: { 'anchor': string, 'service-desc'?: { href: string, type?: string }[] }[] }
    expect(linkset.linkset.length).toBeGreaterThan(0)

    const root = linkset.linkset.find(entry => entry.anchor === `${SITE_URL}/`)
    expect(root).toBeDefined()
    expect(root!['service-desc']).toContainEqual({ href: `${SITE_URL}/llms.txt`, type: 'text/plain' })
  })

  it('serves a `robots.txt` allowing the shared agent list', async () => {
    const response = await fetch('/robots.txt')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/plain')
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')

    const body = await response.text()
    expect(body).toContain('User-agent: ClaudeBot')
    expect(body).toContain('User-agent: GPTBot')
    expect(body).toContain('Content-Signal: search=yes, ai-train=yes, ai-input=yes')
  })
})

describe('methods on the document routes', () => {
  it('refuses any other method with a 405 naming the ones it answers', async () => {
    for (const path of ['/raw/docs/getting-started.md', '/sitemap.md', '/.well-known/api-catalog', '/robots.txt', '/.well-known/mcp/server-card.json', '/.well-known/skills/index.json', '/.well-known/skills/basic-site/SKILL.md']) {
      const response = await fetch(path, { method: 'POST' })

      expect(response.status, path).toBe(405)
      expect(response.headers.get('allow'), path).toBe('GET, HEAD, OPTIONS')
      expect(await response.text(), path).not.toContain('# Getting Started')
    }
  })

  it('answers OPTIONS with an empty 204 naming the methods', async () => {
    for (const path of ['/raw/docs/getting-started.md', '/sitemap.md', '/.well-known/api-catalog', '/robots.txt', '/.well-known/mcp/server-card.json', '/.well-known/skills/index.json', '/.well-known/skills/basic-site/SKILL.md']) {
      const response = await fetch(path, { method: 'OPTIONS', headers: { 'Origin': 'https://app.example.com', 'Access-Control-Request-Method': 'GET' } })

      expect(response.status, path).toBe(204)
      expect(response.headers.get('allow'), path).toBe('GET, HEAD, OPTIONS')
      expect(await response.text(), path).toBe('')
    }
  })

  it('renders the 405 through the error page like any other error', async () => {
    const response = await request('/raw/docs/getting-started.md', { 'Accept': BROWSER_ACCEPT, 'Sec-Fetch-Mode': 'navigate' }, 'POST')

    expect(response.status).toBe(405)
    expect(response.headers['content-type']).toContain('text/html')
    expect(response.body).toContain('<!DOCTYPE html>')
  })

  it('still answers HEAD', async () => {
    const response = await fetch('/raw/docs/getting-started.md', { method: 'HEAD' })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(MARKDOWN_CONTENT_TYPE)
  })
})

describe('sitemap.md sections', () => {
  it('expands the configured prefix into a section per area, with label overrides', async () => {
    const body = await (await fetch('/sitemap.md')).text()

    // `expand: ['/docs']` splits `/docs/**` by its second segment...
    expect(body).toContain('## UI Components')
    // ...and `labels` renames one of them, the rest deriving from the segment.
    expect(body).not.toContain('## Docs')
    // Top-level pages share one section.
    expect(body).toContain('## Pages')
    expect(body).toContain(`[Basic](${SITE_URL}/raw/index.md)`)
  })

  it('orders sections the way the navigation does, not by path', async () => {
    const body = await (await fetch('/sitemap.md')).text()

    // `1.getting-started.md` sorts before `2.components/`, though `/docs/components`
    // sorts before `/docs/getting-started`.
    for (const heading of ['## Pages', '## Getting started', '## UI Components']) {
      expect(body).toContain(heading)
    }
    expect(body.indexOf('## Pages')).toBeLessThan(body.indexOf('## Getting started'))
    expect(body.indexOf('## Getting started')).toBeLessThan(body.indexOf('## UI Components'))
  })
})

describe('mcp server card', () => {
  it('serves the configured card, listing what the MCP server exposes', async () => {
    const response = await fetch('/.well-known/mcp/server-card.json')

    expect(response.status).toBe(200)
    // The one discovery document a cache must not hold: the tool list is read
    // per request and `agent-discovery:mcp-server-card` runs after it.
    expect(response.headers.get('cache-control')).toBe('no-cache')

    const card = (await response.json()) as {
      serverInfo: Record<string, string>
      endpoints: unknown[]
      capabilities: Record<string, unknown>
      tools: { name: string, description?: string }[]
    }
    expect(card.serverInfo.name).toBe('Basic')
    expect(card.serverInfo.documentation).toBe(`${SITE_URL}/docs/getting-started`)
    expect(card.endpoints).toEqual([{ type: 'streamable-http', url: `${SITE_URL}/mcp` }])

    // Read off `@nuxtjs/mcp-toolkit`, not hand-maintained, so the card cannot
    // advertise a tool the server dropped.
    expect(card.capabilities).toHaveProperty('tools')
    expect(card.tools).toContainEqual({ name: 'search', description: 'Search the fixture.' })
  })

  it('keeps an admin group off the public card', async () => {
    const card = (await (await fetch('/.well-known/mcp/server-card.json')).json()) as { tools: { name: string }[] }

    // `server/mcp/tools/admin/purge.ts` is on the server and reachable with
    // the right credentials; the card is a public document.
    expect(card.tools.map(tool => tool.name)).not.toContain('purge')
  })

  it('still lets the site add to the card through the hook', async () => {
    const card = (await (await fetch('/.well-known/mcp/server-card.json')).json()) as { tools: { name: string }[] }

    expect(card.tools.map(tool => tool.name)).toContain('external')
  })
})

describe('rawUrl', () => {
  it('maps a page to its raw twin and leaves everything else alone', async () => {
    const body = await (await fetch('/raw-urls.json')).json() as Record<string, string>

    expect(body.page).toBe(`${SITE_URL}/raw/docs/getting-started.md`)
    expect(body.home).toBe(`${SITE_URL}/raw/index.md`)
    expect(body.query).toBe(`${SITE_URL}/raw/docs/getting-started.md?x=1#y`)
    // Not a page: no route matches, so it only becomes absolute.
    expect(body.asset).toBe(`${SITE_URL}/openapi.json`)
    // Off-site links are never rewritten.
    expect(body.external).toBe('https://example.com/docs/x')
  })
})

/**
 * `sitemap.md` lists every page unfiltered and the raw route always asks for
 * whole documents, so the options an MCP tool reaches for are only covered
 * from a fixture route.
 */
describe('agent tooling helpers', () => {
  const load = async () => await (await fetch('/agent-pages.json')).json() as {
    all: string[]
    prefixed: string[]
    everyTerm: string[]
    oneTermMisses: string[]
    combined: string[]
    entry: { route: string, title: string, description: string, section?: string, url: string, rawUrl: string }
    sectioned: string
    unmatchedSections: string
    index: string
  }

  it('lists every page with both URLs an agent might want', async () => {
    const body = await load()

    expect(body.all).toEqual(expect.arrayContaining(['/', '/docs/getting-started', '/docs/components/badge', '/docs/components/button']))
    // Resolved through `rawUrl()`, so the twin cannot drift from the rewrites.
    expect(body.entry).toMatchObject({
      route: '/docs/components/badge',
      title: 'Badge',
      url: `${SITE_URL}/docs/components/badge`,
      rawUrl: `${SITE_URL}/raw/docs/components/badge.md`
    })
  })

  it('narrows by prefix', async () => {
    const body = await load()

    expect(body.prefixed.sort()).toEqual(['/docs/components/badge', '/docs/components/button'])
    expect(body.prefixed).not.toContain('/docs/getting-started')
  })

  it('requires every search term to match, across title, path and description', async () => {
    const body = await load()

    // `button` is in the title and path, `nested` only in the description.
    expect(body.everyTerm).toEqual(['/docs/components/button'])
    // Matching any term would have returned the button page here.
    expect(body.oneTermMisses).toEqual([])
    expect(body.combined).toEqual(['/docs/components/badge'])
  })

  it('returns the same bytes for `/` as the raw route serves', async () => {
    const body = await load()
    const raw = await (await fetch('/raw/index.md')).text()

    expect(body.index).toBe(raw)
  })

  it('narrows a document to the sections asked for, and hands back the whole one otherwise', async () => {
    const body = await load()

    expect(body.sectioned).toContain('## Usage')
    expect(body.sectioned).toContain('# Badge')
    // Frontmatter survives the narrowing, so the document still identifies itself.
    expect(body.sectioned.startsWith('---')).toBe(true)
    expect(body.sectioned.length).toBeLessThan(body.unmatchedSections.length)
    // Nothing matched, so the whole document answers rather than a bare title.
    expect(body.unmatchedSections).toContain('## Usage')
    expect(body.unmatchedSections).toContain('const label')
  })
})

describe('agent resources block', () => {
  it('renders the discovery registry as markdown', async () => {
    const body = await (await fetch('/agent-resources.md')).text()

    expect(body).toContain('## Resources for Agents')
    expect(body).toContain(`- [llms.txt: index of the documentation for LLMs](${SITE_URL}/llms.txt)`)
    expect(body).toContain(`- [Agent skills index: every skill published by this site](${SITE_URL}/.well-known/skills/index.json)`)
    // Only titled resources are listed, so untitled registry entries stay internal.
    expect(body).not.toContain('](/')
  })
})

describe('openapi fragments', () => {
  it('describes the negotiated routes and their raw twins from the route config', async () => {
    const doc = (await (await fetch('/openapi.json')).json()) as { paths: Record<string, { get: { parameters?: { name: string }[], responses: Record<string, { content: Record<string, unknown>, headers: Record<string, unknown> }> } }> }

    // Default `routes` is ['/', '/**'], so both the page and its twin appear.
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining([
      '/', '/raw/index.md', '/{path}', '/raw/{path}.md'
    ]))
    // The wildcard becomes a path parameter rather than being enumerated.
    expect(doc.paths['/{path}']!.get.parameters?.[0]).toMatchObject({ name: 'path', in: 'path', required: true })
    expect(doc.paths['/']!.get.responses['200']!.content).toHaveProperty('text/markdown')
    expect(doc.paths['/']!.get.responses['200']!.headers.Vary).toEqual({ $ref: '#/components/headers/Vary' })
    // The twin and `/sitemap.md` carry the header too, so the document has to
    // say so or it understates what the raw route returns.
    for (const path of ['/raw/index.md', '/raw/{path}.md', '/sitemap.md']) {
      expect(doc.paths[path]!.get.responses['200']!.headers.Vary, path).toEqual({ $ref: '#/components/headers/Vary' })
    }
  })

  it('names every operation, so a generated client keeps its method names', async () => {
    // The MCP endpoint is the one `post`, so read whichever the path carries.
    const doc = (await (await fetch('/openapi.json')).json()) as { paths: Record<string, { get?: { operationId: string }, post?: { operationId: string } }> }
    const ids = Object.fromEntries(Object.entries(doc.paths).map(([path, item]) => [path, (item.get || item.post)!.operationId]))

    expect(ids).toMatchObject({
      '/': 'getHomepage',
      '/raw/index.md': 'getHomepageMarkdown',
      // The fixture's own `/api/pages.json` took `getPage` and handed it over
      // through `paths`, so the pattern that derives the same name gives way.
      '/api/pages.json': 'getPage',
      '/{path}': 'getPage2',
      '/raw/{path}.md': 'getPageMarkdown',
      '/sitemap.md': 'getSitemapMarkdown',
      '/llms.txt': 'getLlmsTxt',
      '/llms-full.txt': 'getLlmsFullTxt',
      '/.well-known/api-catalog': 'getApiCatalog',
      '/mcp': 'callMcpServer',
      '/.well-known/mcp/server-card.json': 'getMcpServerCard',
      '/.well-known/skills/index.json': 'getSkillsIndex'
    })
    // A client generator turns these into method names, so a duplicate would
    // silently drop an operation.
    expect(new Set(Object.values(ids)).size).toBe(Object.values(ids).length)
  })

  // `notAcceptable: true` in this fixture, so the pages can answer 406 and the
  // document has to say so or a generated client will not handle it.
  it('describes the 406 where the site turned strict negotiation on', async () => {
    const doc = (await (await fetch('/openapi.json')).json()) as {
      paths: Record<string, { get: { responses: Record<string, unknown> } }>
      components: { responses: Record<string, { content: Record<string, unknown>, headers: Record<string, unknown> }> }
    }

    expect(doc.paths['/']!.get.responses['406']).toEqual({ $ref: '#/components/responses/NotAcceptable' })
    expect(doc.paths['/{path}']!.get.responses['406']).toEqual({ $ref: '#/components/responses/NotAcceptable' })
    // Only the pages negotiate, so only the pages can refuse them all.
    expect(doc.paths['/raw/index.md']!.get.responses).not.toHaveProperty('406')
    expect(doc.paths['/sitemap.md']!.get.responses).not.toHaveProperty('406')

    const response = doc.components.responses.NotAcceptable!
    expect(response.headers.Vary).toEqual({ $ref: '#/components/headers/Vary' })
    expect(Object.keys(response.content)).toEqual(['text/markdown', 'application/json'])
  })

  it('only describes the discovery documents this site actually serves', async () => {
    const doc = (await (await fetch('/openapi.json')).json()) as { paths: Record<string, unknown>, components: { schemas: Record<string, unknown> } }

    for (const path of ['/sitemap.md', '/llms.txt', '/llms-full.txt', '/.well-known/api-catalog', '/mcp', '/.well-known/mcp/server-card.json', '/.well-known/skills/index.json']) {
      expect(doc.paths).toHaveProperty([path])
    }
    // Schemas ride along with the documents that reference them.
    expect(doc.components.schemas).toHaveProperty('Linkset')
    expect(doc.components.schemas).toHaveProperty('SkillsIndex')
  })
})

describe('agent skills', () => {
  it('generates the skills index from the directory on disk', async () => {
    const response = await fetch('/.well-known/skills/index.json')

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')

    const body = (await response.json()) as { skills: { name: string, description: string, files: string[] }[] }
    expect(body.skills).toHaveLength(1)
    expect(body.skills[0]).toEqual({
      name: 'basic-site',
      description: 'Fixture agent skill used to test the skills catalog and file serving.',
      // Generated from disk, `SKILL.md` first, so it cannot drift from what is served.
      files: ['SKILL.md', 'references/conventions.md']
    })
  })

  it('serves each file of a skill with a useful content type', async () => {
    const skill = await fetch('/.well-known/skills/basic-site/SKILL.md')
    expect(skill.status).toBe(200)
    expect(skill.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await skill.text()).toContain('# Basic site')

    const reference = await fetch('/.well-known/skills/basic-site/references/conventions.md')
    expect(reference.status).toBe(200)
    expect(await reference.text()).toContain('# Conventions')
  })

  it('ignores a directory without a `SKILL.md` and refuses to escape the skill', async () => {
    expect((await fetch('/.well-known/skills/not-a-skill/README.md')).status).toBe(404)
    expect((await fetch('/.well-known/skills/basic-site/../../../nuxt.config.ts')).status).not.toBe(200)
  })

  it('advertises the skills index in the discovery registry', async () => {
    const link = (await fetch('/')).headers.get('link') || ''
    expect(link).toContain('</.well-known/skills/index.json>; rel="index"; type="application/json"')

    // The skill itself reaches the api-catalog, not the `Link` header.
    expect(link).not.toContain('/.well-known/skills/basic-site/SKILL.md')
    const linkset = (await (await fetch('/.well-known/api-catalog')).json()) as { linkset: { 'anchor': string, 'service-doc'?: { href: string }[] }[] }
    const root = linkset.linkset.find(entry => entry.anchor === `${SITE_URL}/`)
    expect(root!['service-doc']).toContainEqual({ href: `${SITE_URL}/.well-known/skills/basic-site/SKILL.md`, type: 'text/markdown' })
  })

  it('keeps skills out of markdown negotiation', async () => {
    const response = await fetch('/.well-known/skills/basic-site/SKILL.md', { headers: { 'User-Agent': CLAUDE_BOT } })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
  })
})

describe('pages without a markdown body', () => {
  it('404s the raw twin of a structured page', async () => {
    // `data.yml` is a page collection entry carrying data, not prose. It has
    // no markdown representation, so serving an empty document would be worse
    // than saying so.
    expect((await fetch('/raw/data.md')).status).toBe(404)
  })

  it('keeps it out of `llms-full.txt` instead of crashing on it', async () => {
    const response = await fetch('/llms-full.txt')

    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain('Structured')
  })
})

describe('nuxt-llms bridge', () => {
  it('renders only the pages the declared sections name', async () => {
    const body = await (await fetch('/llms-full.txt')).text()

    // `/pages/standalone` is a page collection no section selects. Rendering
    // every route would pull it in alongside the documentation.
    expect(body).toContain('# Getting Started')
    expect(body).not.toContain('deliberately outside the documentation sections')

    // ...while it is still reachable as raw markdown on its own.
    expect((await fetch('/raw/pages/standalone.md')).status).toBe(200)
  })

  it('still serves `llms-full.txt`', async () => {
    const response = await fetch('/llms-full.txt')

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('# Getting Started')
  })

  it('resolves `contentCollection` / `contentFilters` sections through the adapter', async () => {
    // `@nuxt/content`'s llms feature owned these two keys. The module removes
    // that feature, so a site's existing `llms.sections` has to keep working.
    const body = await (await fetch('/llms.txt')).text()

    const components = body.split('## Components')[1]!.split('\n## ')[0]!
    expect(components).toContain(`${SITE_URL}/raw/docs/components/button.md`)
    expect(components).toContain(`${SITE_URL}/raw/docs/components/badge.md`)
    // The filter is applied, so the section is not just every page again.
    expect(components).not.toContain(`${SITE_URL}/raw/docs/getting-started.md`)

    const everything = body.split('## Everything')[1]!.split('\n## ')[0]!
    expect(everything).toContain(`${SITE_URL}/raw/docs/getting-started.md`)
  })

  it('leaves a hand-written section its own links, still rewritten to raw twins', async () => {
    const body = await (await fetch('/llms.txt')).text()
    const handwritten = body.split('## Handwritten')[1]!.split('\n## ')[0]!

    expect(handwritten).toContain(`[Getting Started](${SITE_URL}/raw/docs/getting-started.md)`)
    expect(handwritten.split('\n').filter(line => line.startsWith('- '))).toHaveLength(1)
  })

  it('renders `llms.details` between the blockquote and the first section', async () => {
    const body = await (await fetch('/llms.txt')).text()
    const header = body.split('\n## ')[0]!

    // Byte-exact on purpose. `nuxt-llms` has no details field, so the module
    // rides the description: it emits `> ${description}` and joins the
    // document's blocks with a blank line, which puts everything after the
    // first blank line outside the quote. A change to either upstream fails
    // here rather than silently folding every site's details into its
    // blockquote.
    expect(header).toBe([
      '# Basic',
      '',
      '> Fixture site for the nuxt-agent-discovery e2e tests.',
      '',
      'Fetch any page as markdown by appending `.md` to its URL.',
      '',
      '```sh',
      'curl https://basic.example.com/docs/getting-started.md',
      '```',
      // The blank line `nuxt-llms` joins the next section on.
      ''
    ].join('\n'))
  })

  it('emits each section once: `@nuxt/content`\'s llms plugin is gone', async () => {
    const body = await (await fetch('/llms.txt')).text()
    const headings = body.split('\n').filter(line => line.startsWith('## '))

    expect(headings).toEqual([...new Set(headings)])
    // The auto-generated fallback must stay out once sections resolve.
    expect(headings).not.toContain('## Docs')
  })

  it('renders `llms-full.txt` through the same adapter as `/raw/**.md`', async () => {
    // The divergence that motivated the takeover: the same page rendered by two
    // pipelines. Both call `source.get()` now, so the bodies have to match.
    const raw = await (await fetch('/raw/docs/getting-started.md')).text()
    const full = await (await fetch('/llms-full.txt')).text()

    // The raw route wraps the body in frontmatter and a sitemap footer.
    const body = raw.split('---\n')[2]!.split('\n\n## Sitemap')[0]!
    expect(full).toContain(body.trim())
  })

  it('carries the homepage with its resources block, matching the raw route', async () => {
    const raw = await (await fetch('/raw/index.md')).text()
    const full = await (await fetch('/llms-full.txt')).text()

    const body = raw.split('---\n')[2]!.split('\n\n## Sitemap')[0]!
    expect(body).toContain('## Resources for Agents')
    expect(full).toContain(body)
  })
})

// `@nuxtjs/sitemap` owns `sitemap.xml`. The raw twins are alternate
// representations of pages it already lists, not pages of their own, so the
// module drops them through that module's own `sitemap:input` hook.
describe('@nuxtjs/sitemap handoff', () => {
  it('lists the pages and none of their raw twins', async () => {
    const xml = await fetch('/sitemap.xml').then(response => response.text())

    expect(xml).toContain('<loc>')
    expect(xml).toContain('/docs/getting-started')
    // The filter is what keeps these out: they are prerendered, so the sitemap
    // sources see them like any other route.
    expect(xml).not.toContain('/raw/')
  })
})
