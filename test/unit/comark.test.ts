import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createContent, createContentHub } from 'comark-content'
import fs from 'comark-content/sources/fs'
import { BADGE_BODY, BUTTON_BODY, GETTING_STARTED_BODY, INDEX_BODY, SITE_URL } from '../e2e/expected'
import { createComarkSource } from '../../src/runtime/server/sources/comark'
import { createContentSource } from '../../src/runtime/server/sources/content-v4'
import type { AgentContentSource } from '../../src/runtime/shared/types'

/**
 * The comark adapter against the documents the `@nuxt/content` one produces.
 *
 * This is the migration insurance from the design, run without a Nuxt build:
 * both fixtures hold the same source markdown, so a divergence in either
 * renderer shows up here as a diff on the exact bytes rather than as a failing
 * e2e assertion twenty seconds into a build.
 *
 * The two module-level dependencies of the adapter are stubbed rather than
 * booted. `getAgentSiteUrl` reads runtime config off a request, and the
 * document hook needs a Nitro app; neither is what this file is testing.
 */
vi.mock('../../src/runtime/server/utils/agent-discovery', () => ({
  getAgentSiteUrl: () => SITE_URL,
  getAgentMarkdownFormat: () => 'markdown/comark'
}))

vi.mock('nitropack/runtime', () => ({
  useNitroApp: () => ({ hooks: { callHook: async () => {} } })
}))

const contentDir = fileURLToPath(new URL('../fixtures/comark/content', import.meta.url))

// Stands in for a request. Nothing reads it: `getAgentSiteUrl` is mocked and
// the accessor ignores it, but `get()` requires one to be passed.
const event = {} as never

const content = createContent({ source: fs(contentDir) })
const source = createComarkSource(() => content as never)

/** A one-document content instance, for trees the fixture cannot express. */
function createStubSource(document: unknown): AgentContentSource {
  return createComarkSource(() => ({
    get: async () => document,
    navigation: async () => []
  }) as never)
}

describe('comark source', () => {
  it('renders the same documents the `@nuxt/content` adapter does', async () => {
    expect((await source.get('/', event))?.markdown).toBe(INDEX_BODY)
    expect((await source.get('/docs/getting-started', event))?.markdown).toBe(GETTING_STARTED_BODY)
    expect((await source.get('/docs/components/button', event))?.markdown).toBe(BUTTON_BODY)
  })

  it('appends the related links from frontmatter', async () => {
    expect((await source.get('/docs/components/badge', event))?.markdown).toBe(BADGE_BODY)
  })

  it('carries the title and description off the frontmatter', async () => {
    const page = await source.get('/docs/getting-started', event)

    expect(page?.title).toBe('Getting Started')
    expect(page?.description).toBe('How to get started with the fixture.')
  })

  it('resolves `/index` to the same document as `/`', async () => {
    const index = await source.get('/index', event)

    expect(index?.markdown).toBe(INDEX_BODY)
  })

  it('404s an unknown route', async () => {
    expect(await source.get('/nope', event)).toBe(null)
  })

  it('does not mutate the document it was handed', async () => {
    // The adapter absolutizes links in place and pushes the title and the
    // related links onto the tree. Handing back comark's own object would let
    // a second request see the first request's origin baked into every href.
    const first = await source.get('/docs/components/badge', event)
    const second = await source.get('/docs/components/badge', event)

    expect(second?.markdown).toBe(first?.markdown)
  })

  it('drops a `style` node instead of rendering it', async () => {
    // comark declares `removeLastStyle` and reads it nowhere, so a
    // highlighter's per-document CSS would otherwise land in the markdown.
    const withStyle = {
      meta: { kind: 'document' },
      data: { title: 'Styled' },
      nodes: [['p', {}, 'Body.'], ['style', {}, '.shiki { --shiki-foo: red }']]
    }
    const styled = createStubSource(withStyle)

    const page = await styled.get('/styled', event)

    expect(page?.markdown).not.toContain('shiki')
    expect(page?.markdown).toBe('# Styled\n\nBody.\n')
  })

  it('renders a numeric title and a boolean description instead of throwing', async () => {
    const page = await createStubSource({
      meta: { kind: 'document' },
      data: { title: 404, description: true },
      nodes: [['p', {}, 'Body.']]
    }).get('/404', event)

    expect(page?.markdown).toBe('# 404\n\n> true\n\nBody.\n')
    expect(page?.title).toBe('404')
    expect(page?.description).toBe('true')
  })

  it('escapes the title and the description the way the `@nuxt/content` adapter does', async () => {
    const page = await createStubSource({
      meta: { kind: 'document' },
      data: { title: '<NuxtLink> *x* [y]', description: '# not heading\n- dash' },
      nodes: [['p', {}, 'Body']]
    }).get('/escaped', event)

    // The same bytes `test/unit/stringify.test.ts` pins for minimark.
    expect(page?.markdown).toBe('# \\<NuxtLink> \\*x\\* \\[y\\]\n\n> \\# not heading\n> \\- dash\n\nBody\n')
  })

  it('encodes a related link target holding a space', async () => {
    const page = await createStubSource({
      meta: { kind: 'document' },
      data: { links: [{ label: 'Spaced', to: '/x y' }] },
      nodes: [['p', {}, 'Body']]
    }).get('/spaced', event)

    expect(page?.markdown).toBe(`Body\n\n---\n\n- [Spaced](${SITE_URL}/x%20y)\n`)
  })

  it('absolutizes site-relative links, including component props', async () => {
    const relative = {
      meta: { kind: 'document' },
      data: { title: 'Links' },
      nodes: [
        ['p', {}, ['a', { href: '/docs/getting-started' }, 'Guide']],
        ['my-card', { to: '/docs/components/button', src: 'https://cdn.example.com/a.png' }, 'Card']
      ]
    }
    const page = await createStubSource(relative).get('/links', event)

    expect(page?.markdown).toContain(`${SITE_URL}/docs/getting-started`)
    expect(page?.markdown).toContain(`to="${SITE_URL}/docs/components/button"`)
    // Already absolute, so it is left alone.
    expect(page?.markdown).toContain('https://cdn.example.com/a.png')
  })
})

describe('comark listing', () => {
  it('lists every page in the navigation', async () => {
    const routes = ((await source.list!(undefined, event)) || []).map(entry => entry.route)

    expect(routes).toContain('/')
    expect(routes).toContain('/about')
    expect(routes).toContain('/docs/getting-started')
    expect(routes).toContain('/docs/components/button')
  })

  it('carries the title and the navigation group into the listing', async () => {
    const entries = await source.list!(undefined, event)
    const button = entries?.find(entry => entry.route === '/docs/components/button')

    expect(button?.title).toBe('Button')
    expect(button?.section).toBeTruthy()
  })

  it('scopes a listing to the subtree a `navigation` selector names', async () => {
    const entries = await source.list!({ navigation: '/docs' }, event)

    expect(entries?.length).toBeGreaterThan(0)
    expect(entries?.every(entry => entry.route.startsWith('/docs'))).toBe(true)
  })

  it('titles the directories `sitemap.md` groups pages under', async () => {
    const titles = await source.sectionTitles!(event)

    expect(Object.keys(titles)).toContain('/docs')
    expect(titles['/docs']).toBeTruthy()
  })

  it('returns null for a selector belonging to another adapter', async () => {
    // A site swapping backend keeps its `llms.sections` config, so the
    // `@nuxt/content` keys arrive here. Claiming them would list the wrong
    // pages; the bridge drops the section instead.
    expect(await source.list!({ contentCollection: 'docs' }, event)).toBe(null)
  })

  it('resolves a section path to its first document', async () => {
    const leaf = await source.firstLeaf?.('/docs', event)

    expect(leaf).toBeTruthy()
    expect(leaf).not.toBe('/docs')
    expect(await source.get(leaf!, event)).toBeTruthy()
  })
})

/**
 * Where the two backends agree, and where they stop.
 *
 * The rest of this file, and `test/e2e/shared.ts`, assert that comark and
 * `@nuxt/content` serve the same bytes. On the default `markdown/comark`
 * format that holds for prose and for component blocks alike, which is what
 * lets a comark site full of MDC swap backend without a diff. On
 * `markdown/html` it holds for prose only: the two stringifiers put different
 * blank lines around a component's children. Both parse back to the same
 * document, so the divergence is pinned here rather than papered over.
 *
 * Pinned, not asserted as correct. If either stringifier changes its spacing
 * this fails, which is the point: it should surface here and not halfway
 * through migrating a site.
 */
describe('comark vs minimark: the known divergence', () => {
  const nodes = [['callout', { type: 'warning' }, ['p', {}, 'Careful.']]] as never[]

  it('agrees on prose', async () => {
    const { render } = await import('comark/render')
    const { stringify } = await import('minimark/stringify')
    const prose = [['p', {}, 'Just prose.']] as never[]

    expect(await render({ nodes: prose }, { format: 'markdown/comark' }))
      .toBe(stringify({ type: 'minimark', value: prose }, { format: 'markdown/mdc' }))
    expect(await render({ nodes: prose }, { format: 'markdown/html' }))
      .toBe(stringify({ type: 'minimark', value: prose }, { format: 'markdown/html' }))
  })

  it('agrees on a component block in the default `::` syntax', async () => {
    const { render } = await import('comark/render')
    const { stringify } = await import('minimark/stringify')
    const expected = '::callout{type="warning"}\nCareful.\n::\n'

    expect(await render({ nodes }, { format: 'markdown/comark' })).toBe(expected)
    expect(stringify({ type: 'minimark', value: nodes }, { format: 'markdown/mdc' })).toBe(expected)
  })

  it('differs on the blank lines inside a component block as html', async () => {
    const { render } = await import('comark/render')
    const { stringify } = await import('minimark/stringify')

    expect(await render({ nodes }, { format: 'markdown/html' }))
      .toBe('<callout type="warning">\n\nCareful.\n\n</callout>\n')
    expect(stringify({ type: 'minimark', value: nodes }, { format: 'markdown/html' }))
      .toBe('<callout type="warning">\n\nCareful.\n\n\n\n</callout>\n')
  })
})

/**
 * `@nuxt/content` v4 in v3 compatibility mode: one instance per collection,
 * composed into a hub. Laid out like Docus, whose landing and docs collections
 * share the `/en` prefix.
 */
describe('Content v4 listing', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-discovery-content-v4-'))
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  write('landing/index.md', '---\ntitle: Write beautiful docs\n---\n\n# Write beautiful docs\n')
  write('docs/1.getting-started/1.installation.md', '---\ntitle: Installation\n---\n\n# Installation\n')
  write('docs/2.essentials/1.components.md', '---\ntitle: Markdown Components\nnavigation:\n  title: Components\n---\n\n# Markdown Components\n')

  const hub = createContentHub([
    createContent('landing_en', { source: fs(join(root, 'landing'), { prefix: '/en' }) }),
    createContent('docs_en', { source: fs(join(root, 'docs'), { prefix: '/en' }) })
  ])
  const v4 = createContentSource(() => hub as never)

  it('titles pages from their frontmatter and groups them by collection, as on v3', async () => {
    expect(await v4.list!(undefined, event)).toEqual([
      { route: '/en', title: 'Write beautiful docs', description: undefined, section: 'Landing En' },
      { route: '/en/getting-started/installation', title: 'Installation', description: undefined, section: 'Docs En' },
      { route: '/en/essentials/components', title: 'Markdown Components', description: undefined, section: 'Docs En' }
    ])
  })

  it('keeps the page title under a `navigation` selector', async () => {
    const entries = await v4.list!({ navigation: '/en/essentials' }, event)

    expect(entries?.find(entry => entry.route === '/en/essentials/components')?.title).toBe('Markdown Components')
  })
})

/**
 * A v3 `data` collection holding Markdown. v4 tags its files with
 * `meta.collectionType`, which the wrapper below stands in for.
 */
describe('Content v4 data collections', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-discovery-content-v4-data-'))
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  write('docs/index.md', '---\ntitle: Home\n---\n\n# Home\n')
  write('docs/guide/install.md', '---\ntitle: Install\n---\n\n# Install\n')
  write('authors/ada.md', '---\nname: Ada\n---\n\nAda bio.\n')
  write('authors/index.md', '---\nname: Team\n---\n\nThe team.\n')
  write('docs/authors/joining.md', '---\ntitle: Joining\n---\n\n# Joining\n')

  // What v4's `v3-file-meta` plugin leaves on every file of a collection.
  type File = { meta: Record<string, unknown> }
  const tag = <T extends File | null | undefined>(file: T, type: string): T => file ? { ...file, meta: { ...file.meta, collectionType: type } } : file
  const docs = createContent('docs', { source: fs(join(root, 'docs')) })
  const authors = createContent('authors', { source: fs(join(root, 'authors'), { prefix: '/authors' }) })
  const hub = createContentHub([docs, authors])
  const types: [typeof docs | typeof authors, string][] = [[docs, 'page'], [authors, 'data']]
  const tagged = {
    navigation: () => hub.navigation(),
    get: async (key: string) => {
      for (const [instance, type] of types) {
        const file = await instance.get(key)
        if (file) {
          return tag(file as File, type)
        }
      }
      return null
    },
    instances: types.map(([instance, type]) => ({
      name: instance.name,
      list: async () => (await instance.list() as File[]).map(file => tag(file, type))
    }))
  }
  const v4 = createContentSource(() => tagged as never)

  it('lists no data file, with or without a selector', async () => {
    expect((await v4.list!(undefined, event))?.map(entry => entry.route)).toEqual(['/', '/authors/joining', '/guide/install'])
    expect((await v4.list!({ navigation: '/authors' }, event))?.map(entry => entry.route)).toEqual(['/authors/joining'])
  })

  it('serves no data file, and a data index over pages stays their folder', async () => {
    expect(await v4.get('/authors/ada', event)).toBeNull()
    expect(await v4.get('/guide/install', event)).toMatchObject({ title: 'Install' })
    expect(await v4.get('/authors', event)).toBeNull()
    expect(await v4.firstLeaf!('/authors', event)).toBe('/authors/joining')
  })
})

/** A native v4 site: one `server/content.ts` source, so a single instance. */
describe('Content v4 single source', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-discovery-content-v4-single-'))
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  write('index.md', '---\ntitle: Home\n---\n\n# Home\n')
  write('1.guide/1.install.md', '---\ntitle: Installation\nnavigation:\n  title: Install\n---\n\n# Installation\n')
  write('2.api/1.config.md', '---\ntitle: Config\n---\n\n# Config\n')

  const v4 = createContentSource(() => createContent('content', { source: fs(root) }) as never)

  it('groups pages by their top-level navigation node and titles them from their frontmatter', async () => {
    expect(await v4.list!(undefined, event)).toEqual([
      { route: '/guide/install', title: 'Installation', description: undefined, section: 'Guide' },
      { route: '/api/config', title: 'Config', description: undefined, section: 'Api' },
      { route: '/', title: 'Home', description: undefined, section: undefined }
    ])
  })
})
