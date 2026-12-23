import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { H3Event } from 'h3'
import { createContentSource } from '../../src/runtime/server/sources/content-v4'
import * as server from '../../src/runtime/server/utils/server.legacy'
import type { AgentIndex } from '../../src/runtime/shared/types'

/**
 * `getAgentDocument()` is the resolver behind `/raw/**.md`, so the two must
 * agree on what exists. The exclusion cases are pinned here because they used
 * to disagree with every listing: `listAgentPages()`, `sitemap.md` and the
 * llms bridge all dropped excluded prefixes while the raw route kept serving
 * them, and a site migrating took the listings as the contract.
 */
const { getAgentDocument } = await import('../../src/runtime/server/utils/document')
const { setAgentContentSource } = await import('./source.stub')
const { setRuntimeConfig } = await import('./nitro.stub')

const event = {} as H3Event

beforeEach(() => {
  setAgentContentSource({
    async get(route) {
      return { title: route.slice(1), markdown: `# ${route.slice(1)}\n` }
    }
  })
  setRuntimeConfig({
    agentDiscovery: {
      siteUrl: 'https://example.com',
      rawPrefix: '/raw',
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      excludePrefixes: ['/_', '/api/', '/docs/5.x/'],
      links: []
    }
  })
})

describe('getAgentDocument: excluded prefixes', () => {
  it('resolves nothing under an excluded prefix, like every listing', async () => {
    await expect(getAgentDocument(event, '/docs/5.x/foo')).resolves.toBeNull()
  })

  it('still resolves the page next to it', async () => {
    const document = await getAgentDocument(event, '/docs/4.x/foo')

    expect(document).toMatchObject({ title: 'docs/4.x/foo' })
  })

  it('serves an excluded route to a caller that opts in', async () => {
    // The opt-in exists for MCP tools, which are exactly where a site serves
    // what it does not advertise: a nightly docs version stays out of
    // `sitemap.md` and `llms.txt` but stays reachable through `get-page`.
    const document = await getAgentDocument(event, '/docs/5.x/foo', { includeExcluded: true })

    expect(document).toMatchObject({
      title: 'docs/5.x/foo',
      canonicalUrl: 'https://example.com/docs/5.x/foo'
    })
  })

  it('checks the decoded route, the spelling the exclusion list is written in', async () => {
    await expect(getAgentDocument(event, '/docs/5%2Ex/foo')).resolves.toBeNull()
  })
})

describe('getAgentDocument: homepage', () => {
  const configure = (links: { href: string, rel: string, title?: string }[]) => setRuntimeConfig({
    agentDiscovery: {
      siteUrl: 'https://example.com',
      rawPrefix: '/raw',
      routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
      excludePrefixes: [],
      links
    }
  })

  beforeEach(() => {
    configure([
      { href: '/sitemap.md', rel: 'sitemap', title: 'Sitemap (Markdown): every page on the site' },
      { href: '/llms.txt', rel: 'describedby', title: 'llms.txt: index of the site for LLMs' },
      { href: '/', rel: 'alternate' }
    ])
  })

  it('renders the index hook for a Content v4 page collection backed by index.yml', async () => {
    const file = {
      meta: { kind: 'document', type: '', collectionType: 'page' },
      data: { title: 'YAML landing' },
      nodes: []
    }
    setAgentContentSource(createContentSource(() => ({ get: async () => file, navigation: async () => [] })))
    using hook = vi.spyOn(server, 'callServerHook')
    hook.mockImplementationOnce(async (name, _, index) => {
      expect(name).toBe('agent-discovery:index')
      const page = index as AgentIndex
      page.title = 'Nuxt UI'
      page.body.push('Build your first app.')
    })

    await expect(getAgentDocument(event, '/')).resolves.toMatchObject({
      title: 'Nuxt UI',
      markdown: expect.stringContaining('# Nuxt UI\n\nBuild your first app.\n\n## Resources for Agents')
    })
  })

  it('still serves the Content v4 pages navigation lists that are not `.md` files', async () => {
    const files: Record<string, object> = {
      '/plain': { meta: { kind: 'document', type: '', extension: '.markdown', collectionType: 'page' }, data: { title: 'Plain' }, nodes: [] },
      '/enterprise': { meta: { kind: 'document', type: '', extension: '.yml', collectionType: 'page' }, data: { title: 'Enterprise' }, nodes: [] }
    }
    setAgentContentSource(createContentSource(() => ({ get: async (key: string) => files[key] as never, navigation: async () => [] })))

    await expect(getAgentDocument(event, '/plain')).resolves.toMatchObject({ title: 'Plain' })
    await expect(getAgentDocument(event, '/enterprise')).resolves.toMatchObject({ title: 'Enterprise' })
  })

  it('appends the resources block between the body and the sitemap footer', async () => {
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\n\nWelcome.\n' } : null
      }
    })

    await expect(getAgentDocument(event, '/')).resolves.toMatchObject({
      markdown: `---
title: "Home"
canonical_url: "https://example.com"
---
# Home

Welcome.

## Resources for Agents

- [Sitemap (Markdown): every page on the site](https://example.com/sitemap.md)
- [llms.txt: index of the site for LLMs](https://example.com/llms.txt)


## Sitemap

See the full [sitemap](https://example.com/sitemap.md) for all pages.
`
    })
  })

  it('leaves a body that already carries the heading alone', async () => {
    // A homepage that rendered the registry by hand before the module did,
    // through `renderAgentResources()` in a hook or a list typed into
    // `content/index.md`, is not listed twice.
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\n\n## Resources for Agents\n\n- [Sitemap](https://example.com/sitemap.md)\n' } : null
      }
    })

    const document = await getAgentDocument(event, '/') as { markdown: string }

    expect(document.markdown.match(/Resources for Agents/g)).toHaveLength(1)
    expect(document.markdown).not.toContain('llms.txt')
  })

  it('still appends when the heading only appears inside a code block', async () => {
    // A homepage quoting the block it expects, say a page documenting this
    // module, has not rendered it.
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\n\n```md\n## Resources for Agents\n\n- [x](https://example.com/x)\n```\n' } : null
      }
    })

    const document = await getAgentDocument(event, '/') as { markdown: string }

    expect(document.markdown.match(/Resources for Agents/g)).toHaveLength(2)
    expect(document.markdown).toContain('llms.txt')
  })

  it('reads a fence line with an info string inside a block as content, not its end', async () => {
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\n\n````md\n```not-a-closing-fence\n## Resources for Agents\n```\n````\n' } : null
      }
    })

    const document = await getAgentDocument(event, '/') as { markdown: string }

    expect(document.markdown.match(/Resources for Agents/g)).toHaveLength(2)
    expect(document.markdown).toContain('llms.txt')
  })

  it('reads CRLF line endings the same way', async () => {
    // A fence closed on a `\r\n` line has to close, and a heading ending in
    // `\r` has to count, or a CRLF homepage gets the block twice.
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\r\n\r\n```md\r\nquoted\r\n```\r\n\r\n## Resources for Agents\r\n\r\n- [Sitemap](https://example.com/sitemap.md)\r\n' } : null
      }
    })

    const document = await getAgentDocument(event, '/') as { markdown: string }

    expect(document.markdown.match(/Resources for Agents/g)).toHaveLength(1)
    expect(document.markdown).not.toContain('llms.txt')
  })

  it('reads indentation and closing hashes the way CommonMark does', async () => {
    const homepage = (markdown: string) => setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown } : null
      }
    })
    const render = async () => (await getAgentDocument(event, '/') as { markdown: string }).markdown

    // Three spaces still make a heading, and so does a closing run of hashes
    // after a space.
    homepage('# Home\n\n   ## Resources for Agents ##\n\n- [x](https://example.com/x)\n')
    expect(await render()).not.toContain('llms.txt')
    // A hash glued to the text is part of it: not the heading.
    homepage('# Home\n\n## Resources for Agents#\n')
    expect(await render()).toContain('llms.txt')
    // Four spaces make an indented code block, not a fence, so the heading
    // after it is a real one.
    homepage('# Home\n\n    ```\n## Resources for Agents\n\n- [x](https://example.com/x)\n    ```\n')
    expect(await render()).not.toContain('llms.txt')
    // And a four-space line inside a fence closes nothing.
    homepage('# Home\n\n```\n    ```\n## Resources for Agents\n```\n')
    expect(await render()).toContain('llms.txt')
    // A backtick in a backtick fence's info string makes it text, so the
    // heading after it is a real one; a tilde fence allows it.
    homepage('# Home\n\n```js`x\n## Resources for Agents\n\n- [x](https://example.com/x)\n')
    expect(await render()).not.toContain('llms.txt')
    homepage('# Home\n\n~~~js`x\n## Resources for Agents\n~~~\n')
    expect(await render()).toContain('llms.txt')
  })

  it('leaves every other page without the block', async () => {
    setAgentContentSource({
      async get(route) {
        return { title: route.slice(1), markdown: `# ${route.slice(1)}\n` }
      }
    })

    const document = await getAgentDocument(event, '/docs/foo') as { markdown: string }

    expect(document.markdown).not.toContain('Resources for Agents')
  })

  it('leaves an empty body empty rather than serving a headless block', async () => {
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '' } : null
      }
    })

    await expect(getAgentDocument(event, '/')).resolves.toMatchObject({
      markdown: '---\ntitle: "Home"\ncanonical_url: "https://example.com"\n---\n\n\n## Sitemap\n\nSee the full [sitemap](https://example.com/sitemap.md) for all pages.\n'
    })
  })

  it('leaves the document alone when the registry has no titled links', async () => {
    configure([{ href: '/', rel: 'alternate' }])
    setAgentContentSource({
      async get(route) {
        return route === '/' ? { title: 'Home', markdown: '# Home\n\nWelcome.\n' } : null
      }
    })

    await expect(getAgentDocument(event, '/')).resolves.toMatchObject({
      markdown: '---\ntitle: "Home"\ncanonical_url: "https://example.com"\n---\n# Home\n\nWelcome.\n\n'
    })
  })

  it('generates the landing page when the adapter has no `/` entry, byte for byte', async () => {
    // Pinned exactly: the adapter-served `/` carries a resources block of its
    // own, and this branch must not move with it.
    setAgentContentSource({
      async get() {
        return null
      }
    })

    await expect(getAgentDocument(event, '/')).resolves.toMatchObject({
      markdown: `---
title: "example.com"
canonical_url: "https://example.com"
---
# example.com

## Resources for Agents

- [Sitemap (Markdown): every page on the site](https://example.com/sitemap.md)
- [llms.txt: index of the site for LLMs](https://example.com/llms.txt)

Every page on this site is available as raw markdown: append \`.md\` to its
URL or send \`Accept: text/markdown\`.
`
    })
  })
})

describe('getAgentDocument: locale homepages', () => {
  // On an i18n site `/` only redirects and the landing documents live at the
  // locale roots, where `llms.txt` and the redirect send agents. The module
  // lists those in `homepages`, and they wrap like `/` does.
  const links = [
    { href: '/sitemap.md', rel: 'sitemap', title: 'Sitemap (Markdown): every page on the site' },
    { href: '/llms.txt', rel: 'describedby', title: 'llms.txt: index of the site for LLMs' }
  ]

  beforeEach(() => {
    setRuntimeConfig({
      agentDiscovery: {
        siteUrl: 'https://example.com',
        rawPrefix: '/raw',
        routes: [{ path: '/', raw: '/raw/index.md' }, { path: '/**' }],
        excludePrefixes: [],
        links,
        homepages: ['/en', '/fr']
      }
    })
    setAgentContentSource({
      async get(route) {
        return route === '/en' || route === '/en/docs/guide' ? { title: route.slice(1), markdown: `# ${route.slice(1)}\n\nWelcome.\n` } : null
      },
      async firstLeaf(route) {
        return route === '/fr' ? '/fr/docs/guide' : null
      }
    })
  })

  it('wraps a locale root the way it wraps `/`, footer included', async () => {
    await expect(getAgentDocument(event, '/en')).resolves.toMatchObject({
      canonicalUrl: 'https://example.com/en',
      markdown: `---
title: "en"
canonical_url: "https://example.com/en"
---
# en

Welcome.

## Resources for Agents

- [Sitemap (Markdown): every page on the site](https://example.com/sitemap.md)
- [llms.txt: index of the site for LLMs](https://example.com/llms.txt)


## Sitemap

See the full [sitemap](https://example.com/sitemap.md) for all pages.
`
    })
  })

  it('leaves the pages under the locale without the block', async () => {
    const document = await getAgentDocument(event, '/en/docs/guide') as { markdown: string }

    expect(document.markdown).not.toContain('Resources for Agents')
  })

  it('keeps the generated index for `/` alone: a locale root with no document redirects like a section', async () => {
    await expect(getAgentDocument(event, '/fr')).resolves.toEqual({ redirect: '/fr/docs/guide' })
  })

  it('reads a config with no locale roots as `/` alone', async () => {
    setRuntimeConfig({
      agentDiscovery: { siteUrl: 'https://example.com', rawPrefix: '/raw', routes: [{ path: '/**' }], excludePrefixes: [], links }
    })

    const document = await getAgentDocument(event, '/en') as { markdown: string }

    expect(document.markdown).not.toContain('Resources for Agents')
  })
})

describe('getAgentDocument: adapter event', () => {
  it('hands the adapter the event it was called with, which an adapter typed for Nitro 2 still accepts', async () => {
    // Typed with `H3Event` on purpose: the contract takes either server's
    // event, and `pnpm typecheck` fails if it stops accepting this one.
    let received: H3Event | undefined
    setAgentContentSource({
      async get(_route: string, event: H3Event) {
        received = event
        return { markdown: '# Page\n' }
      }
    })

    await getAgentDocument(event, '/page')
    expect(received).toBe(event)
  })
})
