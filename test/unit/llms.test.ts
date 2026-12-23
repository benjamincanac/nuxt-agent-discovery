import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContent, createContentHub } from 'comark-content'
import sqlite from 'comark-content/database/sqlite-node'
import sqlQuery from 'comark-content/plugins/sql-query'
import fs from 'comark-content/sources/fs'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createContentSource } from '../../src/runtime/server/sources/content-v4'
import type { AgentContentSource } from '../../src/runtime/shared/types'
import type { LlmsOptions } from '../../src/runtime/server/utils/llms'

/**
 * The bridge collects every raw twin `llms.txt` links into one
 * `x-nitro-prerender` header, which on a documentation site is hundreds of
 * paths. Only the prerender crawler ever reads it, so the predicate is pinned
 * here: emitting it under `nitro-dev` put a 350+ path header on every `/` and
 * `/llms.txt` response, and the Nuxt dev proxy never relayed those responses
 * at all. The server logged a 200 while the client hung.
 */
const { createLlmsBridge, emitsPrerenderHints } = await import('../../src/runtime/server/utils/llms')
const { listAgentPages } = await import('../../src/runtime/server/utils/pages')
const { setAgentContentSource } = await import('./source.stub')
const { setRuntimeConfig } = await import('./nitro.stub')

describe('llms bridge: prerender hint header', () => {
  it('emits it for the prerender crawler', () => {
    expect(emitsPrerenderHints('nitro-prerender')).toBe(true)
  })

  it('keeps it out of dev, where nothing consumes it and the proxy chokes on it', () => {
    expect(emitsPrerenderHints('nitro-dev')).toBe(false)
  })

  it('never emits it on a deployed runtime', () => {
    expect(emitsPrerenderHints('vercel')).toBe(false)
    expect(emitsPrerenderHints('node-server')).toBe(false)
    expect(emitsPrerenderHints(undefined)).toBe(false)
  })
})

const event = {} as never

const PAGES = [
  { route: '/docs/a', title: 'A', section: 'Docs' },
  { route: '/docs/b', title: 'B', section: 'Docs' },
  { route: '/api/secret', title: 'Secret', section: 'Docs' }
]

/** An adapter answering the `{ contentCollection: 'docs' }` selector with every page, an excluded one included. */
function createSource(overrides: Partial<AgentContentSource> = {}): AgentContentSource {
  return {
    list: async selector => selector ? ((selector as { contentCollection?: string }).contentCollection ? PAGES : null) : PAGES,
    get: async route => ({ markdown: `# ${route}\n`, title: route }),
    ...overrides
  }
}

beforeEach(() => {
  setRuntimeConfig({
    app: { baseURL: '/' },
    agentDiscovery: {
      siteUrl: 'https://example.com',
      siteName: 'Example',
      rawPrefix: '/raw',
      routes: [{ path: '/docs/**' }],
      excludePrefixes: ['/api/'],
      links: []
    }
  })
  setAgentContentSource(createSource())
})

const hrefs = (options: LlmsOptions) => options.sections.flatMap(section => (section.links || []).map(link => link.href))

it('resolves Content v4 collection filters in both llms documents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-discovery-llms-'))
  mkdirSync(join(root, 'docs/getting-started'), { recursive: true })
  mkdirSync(join(root, 'guides'))
  writeFileSync(join(root, 'docs/getting-started/install.md'), '---\ntoString: public\n---\n# Install')
  writeFileSync(join(root, 'docs/getting-started/redirect.md'), '---\nto: /elsewhere\n---\n# Redirect')
  writeFileSync(join(root, 'docs/other.md'), '# Other')
  writeFileSync(join(root, 'guides/theme.md'), '---\nseo:\n  title: Theme guide\n  og:\n    image: /theme.png\n---\n# Theme')
  const plugins = [sqlQuery({ database: sqlite() })]
  const hub = createContentHub([
    createContent('docs', { source: fs(join(root, 'docs'), { prefix: '/docs' }), plugins }),
    createContent('guides', { source: fs(join(root, 'guides'), { prefix: '/docs/templates' }), plugins })
  ])
  const source = createContentSource(() => hub as never)
  setAgentContentSource(source)
  const sections = [
    { title: 'Start', contentCollection: 'docs', contentFilters: [
      { field: 'path', operator: 'LIKE', value: '/docs/getting-started%' },
      { field: 'to', operator: 'IS NULL' }
    ] },
    { title: 'Guides', contentCollection: 'guides' },
    { title: 'Manual', contentCollection: 'docs', links: [{ title: 'External', href: 'https://nuxt.com' }] }
  ]
  const options = { sections: structuredClone(sections) }
  const bridge = createLlmsBridge()
  await bridge.generate(event, options)
  expect(options.sections.map(section => section.title)).toEqual(['Start', 'Guides', 'Manual'])
  expect(hrefs(options)).toEqual(['https://example.com/raw/docs/getting-started/install.md', 'https://example.com/raw/docs/templates/theme.md', 'https://nuxt.com'])
  const contents: string[] = []
  await bridge.generateFull(event, { sections }, contents)
  expect(contents.map(page => page.trim())).toEqual(['# Install', '# Theme'])

  const entries = await source.list!({ contentCollection: 'docs', contentFilters: [{ field: 'toString', operator: '=', value: 'public' }] }, event)
  expect(entries?.map(entry => entry.route)).toEqual(['/docs/getting-started/install'])

  const routes = async (contentFilters: unknown[]) => (await source.list!({ contentCollection: 'guides', contentFilters }, event))?.map(entry => entry.route)
  // v3 stored the extension without its dot.
  expect(await routes([{ field: 'extension', operator: '=', value: 'md' }])).toEqual(['/docs/templates/theme'])
  // No guide sets `to`, so the index has no column for it.
  expect(await routes([{ field: 'to', operator: 'IS NULL' }])).toEqual(['/docs/templates/theme'])
  expect(await routes([{ field: 'to', operator: '=', value: '/elsewhere' }])).toEqual([])
  expect(await routes([{ field: 'constructor', operator: 'IS NOT NULL' }])).toEqual([])
  // The index flattens one level of frontmatter into `data.seo.title`.
  expect(await routes([{ field: 'seo.title', operator: '=', value: 'Theme guide' }])).toEqual(['/docs/templates/theme'])
  expect(await routes([{ field: 'seo.description', operator: 'IS NULL' }])).toEqual(['/docs/templates/theme'])

  // A section that matches nothing, or whose query fails, lists no other page in either document.
  const empty = async (section: object) => {
    const sections = [section] as LlmsOptions['sections']
    const options = { sections: structuredClone(sections) }
    await bridge.generate(event, options)
    expect(options.sections).toEqual([])
    const emptyContents: string[] = []
    await bridge.generateFull(event, { sections }, emptyContents)
    expect(emptyContents).toEqual([])
  }
  await empty({ title: 'Redirects', contentCollection: 'guides', contentFilters: [{ field: 'to', operator: '=', value: '/elsewhere' }] })
  // Deeper frontmatter has no column, so the query fails.
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await empty({ title: 'Images', contentCollection: 'guides', contentFilters: [{ field: 'seo.og.image', operator: '=', value: '/theme.png' }] })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0]![0])).toContain('Images')
  } finally {
    warn.mockRestore()
  }
})

it('reads Content v4 object fields and `.markdown` pages as v3 did', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-discovery-llms-'))
  writeFileSync(join(root, 'icon.md'), '---\nnavigation:\n  icon: i-lucide-x\n---\n# Icon')
  writeFileSync(join(root, 'hidden.md'), '---\nnavigation: false\n---\n# Hidden')
  writeFileSync(join(root, 'plain.markdown'), '# Plain')
  const source = createContentSource(() => createContentHub([
    createContent('docs', { source: fs(root), plugins: [sqlQuery({ database: sqlite() })] })
  ]) as never)
  setAgentContentSource(source)

  // The index has a `data.navigation` column, NULL wherever the field is an object.
  const routes = async (contentFilters: unknown[]) => (await source.list!({ contentCollection: 'docs', contentFilters }, event))?.map(entry => entry.route)
  expect(await routes([])).toEqual(['/hidden', '/icon', '/plain'])
  expect(await routes([{ field: 'navigation', operator: '<>', value: 'false' }])).toEqual(['/icon'])
  expect(await routes([{ field: 'navigation', operator: 'IS NOT NULL' }, { field: 'path', operator: 'LIKE', value: '/i%' }])).toEqual(['/icon'])
  expect(await routes([{ field: 'navigation', operator: 'LIKE', value: '%lucide%' }])).toEqual(['/icon'])
  await expect(routes([{ field: 'navigation', operator: '>', value: 'a' }])).rejects.toThrow('`>` is not supported')

  // A failed section is left out even when it carries prose.
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const options: LlmsOptions = { sections: [
      { title: 'Broken', description: 'Never shown.', contentCollection: 'docs', contentFilters: [{ field: 'navigation', operator: '>', value: 'a' }] },
      { title: 'Empty', description: 'Kept.', contentCollection: 'docs', contentFilters: [{ field: 'navigation', operator: '=', value: 'true' }] }
    ] as never }
    await createLlmsBridge().generate(event, options)
    expect(options.sections.map(section => section.title)).toEqual(['Empty'])
  } finally {
    warn.mockRestore()
  }
})

describe('llms bridge: llms.txt', () => {
  it('skips excluded pages in a section the adapter resolves', async () => {
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Docs', contentCollection: 'docs' } as never] }
    await createLlmsBridge().generate(event, options)

    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md', 'https://example.com/raw/docs/b.md'])
  })

  it('reads a domain without a scheme as https', async () => {
    const options: LlmsOptions = { domain: 'example.com', sections: [{ title: 'Docs', contentCollection: 'docs' } as never] }
    await createLlmsBridge().generate(event, options)

    expect(options.sections.map(section => section.title)).toEqual(['Docs'])
    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md', 'https://example.com/raw/docs/b.md'])
  })

  it('counts a curated link to a raw twin as its page', async () => {
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [{ title: 'A', href: 'https://example.com/raw/docs/a.md' }] }] }
    await createLlmsBridge().generate(event, options)

    expect(options.sections.map(section => section.title)).toEqual(['Curated'])
    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md'])
  })

  it('counts a curated link to the `.md` URL of an encoded page as its page', async () => {
    setRuntimeConfig({
      app: { baseURL: '/' },
      agentDiscovery: { siteUrl: 'https://example.com', siteName: 'Example', rawPrefix: '/raw', routes: [{ path: '/docs/café' }], excludePrefixes: ['/api/'], links: [] }
    })
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [{ title: 'Café', href: 'https://example.com/docs/caf%C3%A9.md' }] }] }
    await createLlmsBridge().generate(event, options)

    expect(options.sections.map(section => section.title)).toEqual(['Curated'])
  })

  it('reads a curated `/index.md` link as the root twin', async () => {
    setRuntimeConfig({
      app: { baseURL: '/' },
      agentDiscovery: { siteUrl: 'https://example.com', siteName: 'Example', rawPrefix: '/raw', routes: [{ path: '/' }, { path: '/docs/**' }], excludePrefixes: ['/api/'], links: [] }
    })
    const bridge = createLlmsBridge()
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [{ title: 'Home', href: 'https://example.com/index.md' }] }] }
    await bridge.generate(event, options)

    const curated = options.sections.find(section => section.title === 'Curated')!
    expect(curated.links?.map(link => link.href)).toEqual(['https://example.com/raw/index.md'])
    expect(bridge.prerenderPaths.has('/raw/index.md')).toBe(true)
  })

  it('leaves a curated `/index.md` link alone when the URL is excluded', async () => {
    setRuntimeConfig({
      app: { baseURL: '/' },
      agentDiscovery: { siteUrl: 'https://example.com', siteName: 'Example', rawPrefix: '/raw', routes: [{ path: '/' }, { path: '/docs/**' }], excludePrefixes: ['/api/', '/index'], links: [] }
    })
    const bridge = createLlmsBridge()
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [{ title: 'Home', href: 'https://example.com/index.md' }] }] }
    await bridge.generate(event, options)

    const curated = options.sections.find(section => section.title === 'Curated')!
    expect(curated.links?.map(link => link.href)).toEqual(['https://example.com/index.md'])
  })

  it('hints the crawler at the twin a curated link names, either spelling', async () => {
    const bridge = createLlmsBridge()
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [
      { title: 'A', href: 'https://example.com/raw/docs/a.md' },
      { title: 'B', href: 'https://example.com/docs/b.md' }
    ] }] }
    await bridge.generate(event, options)

    expect([...bridge.prerenderPaths]).toEqual(['/raw/docs/a.md', '/raw/docs/b.md'])
    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md', 'https://example.com/raw/docs/b.md'])
  })

  it('keeps a curated twin link percent-encoded, either spelling', async () => {
    // The page a twin stands for is read decoded. Left that way, `what%3F.md`
    // went out as `what?.md`, which names another URL.
    const twins = [
      'https://example.com/raw/docs/what%3F.md',
      'https://example.com/raw/docs/a%20b.md',
      'https://example.com/raw/docs/c%23.md',
      'https://example.com/raw/docs/caf%C3%A9.md',
      // A literal `%` in the route, encoded once and no more.
      'https://example.com/raw/docs/100%25.md'
    ]
    const bridge = createLlmsBridge()
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Curated', links: [
      ...twins.map(href => ({ title: href, href })),
      { title: 'Suffix', href: 'https://example.com/docs/why%3F.md' }
    ] }] }
    await bridge.generate(event, options)

    expect(hrefs(options)).toEqual([...twins, 'https://example.com/raw/docs/why%3F.md'])
    expect([...bridge.prerenderPaths]).toEqual([
      '/raw/docs/what%3F.md',
      '/raw/docs/a%20b.md',
      '/raw/docs/c%23.md',
      '/raw/docs/caf%C3%A9.md',
      '/raw/docs/100%25.md',
      '/raw/docs/why%3F.md'
    ])
  })

  it('links a listed route the way `sitemap.md` does', async () => {
    // A `?` or `#` left bare in the link reads as a query or a fragment, so
    // `/docs/what?` was linked as `/raw/docs/what.md`, a 404.
    setAgentContentSource(createSource({
      list: async () => [{ route: '/docs/what?' }, { route: '/docs/c#' }, { route: '/docs/café' }, { route: '/docs/a b' }, { route: '/docs/100%' }]
    }))
    const options: LlmsOptions = { domain: 'https://example.com', sections: [] }
    await createLlmsBridge().generate(event, options)

    expect(hrefs(options)).toEqual([
      'https://example.com/raw/docs/what%3F.md',
      'https://example.com/raw/docs/c%23.md',
      'https://example.com/raw/docs/caf%C3%A9.md',
      'https://example.com/raw/docs/a%20b.md',
      'https://example.com/raw/docs/100%25.md'
    ])
    expect(hrefs(options)).toEqual((await listAgentPages(event)).map(page => page.rawUrl))
  })

  it('lists every page when the adapter owns no section selector', async () => {
    const options: LlmsOptions = { domain: 'https://example.com', sections: [{ title: 'Guide', navigation: '/guide' } as never] }
    await createLlmsBridge().generate(event, options)

    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md', 'https://example.com/raw/docs/b.md'])
  })

  it('survives options with no sections', async () => {
    const options = { domain: 'https://example.com' } as LlmsOptions
    await createLlmsBridge().generate(event, options)

    expect(hrefs(options)).toEqual(['https://example.com/raw/docs/a.md', 'https://example.com/raw/docs/b.md'])
  })
})

describe('llms bridge: llms-full.txt', () => {
  it('skips excluded pages in a section the adapter resolves', async () => {
    const contents: string[] = []
    await createLlmsBridge().generateFull(event, { domain: 'https://example.com', sections: [{ title: 'Docs', contentCollection: 'docs' } as never] }, contents)

    expect(contents).toEqual(['# /docs/a\n', '# /docs/b\n'])
  })

  it('renders only the page a curated twin link names', async () => {
    const contents: string[] = []
    await createLlmsBridge().generateFull(event, { domain: 'https://example.com', sections: [{ title: 'Curated', links: [{ title: 'A', href: 'https://example.com/raw/docs/a.md' }] }] }, contents)

    expect(contents).toEqual(['# /docs/a\n'])
  })

  it('skips a page whose `get()` rejects and keeps the others', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setAgentContentSource(createSource({
      get: async (route) => {
        if (route === '/docs/a') {
          throw new Error('boom')
        }
        return { markdown: `# ${route}\n` }
      }
    }))
    const contents: string[] = []
    try {
      await createLlmsBridge().generateFull(event, { domain: 'https://example.com', sections: [] }, contents)

      expect(contents).toEqual(['# /docs/b\n'])
      expect(warn).toHaveBeenCalledOnce()
      expect(String(warn.mock.calls[0]![0])).toContain('/docs/a')
    } finally {
      warn.mockRestore()
    }
  })
})
