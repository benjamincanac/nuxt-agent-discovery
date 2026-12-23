import { withBase } from 'ufo'
import source from '#agent-discovery/source'
import type { AgentListEntry, AgentRequestEvent, NegotiationConfig } from '../../shared/types'
import { getAgentBase, getAgentSiteUrl, useAgentDiscoveryConfig } from './agent-discovery'
import { appendAgentResources, generatedIndexPage, getSourcePage } from './document'
import { normalizeAgentEntries } from './pages'
import { decodeRequestPath, encodeAgentRoute, hasFileExtension, isExcluded, isHomepage, isRawPath, matchRoute, normalizeAgentRoute, normalizePathname, rawDestination, siteServesRaw, twinPage } from '../../shared/negotiation'

type LlmsSection = {
  title: string
  description?: string
  links?: { title: string, description?: string, href: string }[]
}

export interface LlmsOptions {
  domain?: string
  /** The `llms.txt` blockquote, and what the details section follows. */
  description?: string
  sections: LlmsSection[]
}

/**
 * The URL `llms.txt` links resolve against. `llms.domain` is usually the bare
 * origin, while the pages of a site under a base path live below it.
 */
function llmsDomain(event: AgentRequestEvent, options: LlmsOptions): string {
  if (!options.domain) {
    return getAgentSiteUrl(event)
  }
  // A bare host fails to parse, which made every link read as foreign.
  const domain = (/^[a-z][a-z\d+.-]*:\/\//i.test(options.domain) ? options.domain : `https://${options.domain.replace(/^\/+/, '')}`).replace(/\/+$/, '')
  try {
    return new URL(domain).pathname === '/' ? `${domain}${getAgentBase(event)}` : domain
  } catch {
    return domain
  }
}

function toLocalUrl(href: string, domain: string): { pathname: string, suffix: string } | undefined {
  try {
    // Against the root with its trailing slash, so a path-relative href lands
    // below the base path rather than beside it.
    const url = new URL(href, `${domain.replace(/\/+$/, '')}/`)
    const site = new URL(domain)
    if (url.origin !== site.origin) {
      return undefined
    }
    // A root-relative href is a route, while an absolute one carries the base
    // path and points outside the site without it.
    let pathname = url.pathname
    const root = site.pathname.replace(/\/+$/, '')
    if (root && !/^\/(?!\/)/.test(href)) {
      if (pathname !== root && !pathname.startsWith(`${root}/`)) {
        return undefined
      }
      pathname = pathname.slice(root.length) || '/'
    }
    return { pathname: normalizePathname(pathname), suffix: url.search + url.hash }
  } catch {
    return undefined
  }
}

/** The page a raw twin stands for, so a curated link to `/raw/docs/a.md` counts as `/docs/a`. */
function twinRoute(config: NegotiationConfig, pathname: string): string | undefined {
  // `URL.pathname` is percent-encoded, the configured paths are not.
  const decoded = decodeRequestPath(pathname)
  const exact = config.routes.find(route => route.raw === decoded && !route.path.includes('*'))
  if (exact) {
    return exact.path
  }
  if (!pathname.endsWith('.md')) {
    return undefined
  }
  if (isRawPath(config, pathname)) {
    return normalizeAgentRoute(pathname.slice(config.rawPrefix.length, -3))
  }
  // The `.md` suffix on a page URL, which negotiates to the same twin. Not when
  // the URL itself is excluded: negotiation refuses it before reading the page,
  // and `/index.md` resolves to `/`, which the exclusion may not cover.
  if (isExcluded(pathname, config)) {
    return undefined
  }
  const twin = twinPage(config, pathname)
  return twin ? normalizeAgentRoute(twin.page) : undefined
}

/**
 * The page route a link points at, or `undefined` when it names something with no
 * markdown representation. Judged by exclusion and extension alone, not by
 * `routes`: a curated section may name pages outside the negotiated patterns, and
 * listing them is its call.
 */
function pageRoute(config: NegotiationConfig, href: string, domain: string): string | undefined {
  const local = toLocalUrl(href, domain)
  if (!local) {
    return undefined
  }
  const twin = twinRoute(config, local.pathname)
  // `URL.pathname` comes out percent-encoded while every backend stores decoded
  // paths, or a curated link to `/docs/café` resolves no page.
  const route = twin ?? normalizeAgentRoute(local.pathname)
  return !isExcluded(route, config) && (twin || route === '/' || !hasFileExtension(route)) ? route : undefined
}

/** At most this many adapter calls in flight, per fan-out. */
const CONCURRENCY = 8

/**
 * `Promise.all` with a bounded number of workers, results in input order. Firing
 * every `get()` at once turns `llms-full.txt` into a burst the backend absorbs whole.
 */
async function mapLimit<T, R>(items: T[], task: (item: T) => R | Promise<R>): Promise<R[]> {
  const results: R[] = []
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await task(items[index]!)
    }
  }))
  return results
}

/**
 * The adapter's listing normalized, deduped and filtered the way `listAgentPages`
 * does, so an adapter listing its homepage as `/index` lands on the same `/` the
 * landing-page checks key on, and no section advertises a page `sitemap.md`
 * hides. `llms.txt` and `llms-full.txt` share this one call.
 */
async function listPages(adapter: NonNullable<typeof source>, selector: Record<string, unknown> | undefined, event: AgentRequestEvent, config: NegotiationConfig): Promise<AgentListEntry[] | null> {
  const entries = await adapter.list?.(selector, event)
  return entries ? normalizeAgentEntries(entries).filter(entry => !isExcluded(entry.route, config)) : null
}

/**
 * Each section's pages, `null` for one carrying its own links or a selector the
 * adapter doesn't own. A section whose listing rejects is in `failed`, and left
 * out with a warning. `selected` is set once the adapter answered or failed a
 * selector: the site chose its pages, so the caller must not list every page in
 * their place.
 */
async function listSections(adapter: NonNullable<typeof source>, sections: LlmsSection[], event: AgentRequestEvent, config: NegotiationConfig) {
  let selected = false
  const failed = new Set<LlmsSection>()
  const resolved = await mapLimit(sections, section => section.links?.length
    ? null
    : listPages(adapter, section, event, config).then((entries) => {
        selected ||= !!entries
        return entries
      }, (error) => {
        selected = true
        failed.add(section)
        console.warn(`[nuxt-agent-discovery] Left the \`${section.title}\` section out of the llms documents, listing it failed:`, error)
        return null
      }))
  return { resolved, selected, failed }
}

function toLink(entry: AgentListEntry, domain: string) {
  return {
    title: entry.title || entry.route,
    description: entry.description,
    // Encoded like the `sitemap.md` links, or a `?` or `#` in the route reads
    // as a query or a fragment and the twin link drops it.
    href: withBase(encodeAgentRoute(entry.route), domain)
  }
}

/** Entries grouped by their `section` label, in first-seen order. */
function groupBySection(entries: AgentListEntry[]): Map<string, AgentListEntry[]> {
  const groups = new Map<string, AgentListEntry[]>()
  for (const entry of entries) {
    const key = entry.section || 'Documentation'
    const group = groups.get(key)
    if (group) {
      group.push(entry)
    } else {
      groups.set(key, [entry])
    }
  }
  return groups
}

/**
 * The `nuxt-llms` bridge, and the only place `llms.txt` gets its pages. The
 * Nitro 2 and Nitro 3 plugins register these on the `llms:generate` hooks.
 *
 * Sections and documents both come from the content adapter, so every backend
 * produces the same document and a site's `llms.sections` config keeps working:
 * the section is handed over, and the adapter reads the keys it declares.
 */
export function createLlmsBridge() {
  /** The raw twins `llms.txt` links, for the prerender crawler. */
  const prerenderPaths = new Set<string>()

  async function generate(event: AgentRequestEvent, options: LlmsOptions): Promise<void> {
    const config = useAgentDiscoveryConfig(event)
    const domain = llmsDomain(event, options)

    // The details section llmstxt.org reserves between the blockquote and the
    // first `##`. `nuxt-llms` has no field for it, and the description is the
    // only lever a hook has: the generator emits it as `> ${description}` and
    // joins the document's blocks with a blank line, so everything after the
    // first blank line lands outside the quote. The `basic` e2e suite pins the
    // rendered header byte for byte, which turns a change upstream into a
    // failing build here rather than a broken `llms.txt` on every site.
    if (config.llmsDetails?.length && options.description) {
      options.description = [options.description, ...config.llmsDetails].join('\n\n')
    }

    // Pushed to below, so a hook handing over no sections gets an array.
    options.sections ||= []

    if (source) {
      const adapter = source

      // A section that already carries links owns its curation and is left alone.
      const { resolved, selected, failed } = await listSections(adapter, options.sections, event, config)

      const unresolved: LlmsSection[] = []
      for (const [index, section] of options.sections.entries()) {
        if (section.links?.length) {
          continue
        }
        const entries = resolved[index]
        if (entries?.length) {
          section.links = entries.map(entry => toLink(entry, domain))
        } else if (!section.description || failed.has(section)) {
          // Neither links nor prose renders as a dangling heading, and a
          // failed listing must not keep the prose around a missing list.
          unresolved.push(section)
        }
      }
      for (const section of unresolved) {
        options.sections.splice(options.sections.indexOf(section), 1)
      }

      // Only a link the site serves markdown for counts as a page: the
      // "Documentation Sets" section `nuxt-llms` contributes points at
      // `llms-full.txt`, and API endpoints are not documentation either.
      const hasPageLinks = options.sections.some(section => section.links?.some(link => pageRoute(config, link.href, domain)))
      if (!hasPageLinks && !selected) {
        for (const [title, group] of groupBySection((await listPages(adapter, undefined, event, config)) || [])) {
          options.sections.push({
            title,
            description: 'Every page below is available as raw markdown.',
            links: group.map(entry => toLink(entry, domain))
          })
        }
      }
    }

    // An adapter whose homepage is a Vue page has no `/` entry, yet the module
    // still serves `/raw/index.md` for it.
    const linked = options.sections.some(section => section.links?.some(link => toLocalUrl(link.href, domain)?.pathname === '/'))
    if (source && !linked && !isExcluded('/', config) && matchRoute(config.routes, '/')) {
      options.sections.unshift({
        title: 'Overview',
        links: [{ title: config.siteName || 'Landing page', href: withBase('/', domain) }]
      })
    }

    for (const section of options.sections) {
      if (!section.links) {
        continue
      }
      section.links = section.links.map((link) => {
        const local = toLocalUrl(link.href, domain)
        if (!local) {
          return link
        }
        const { pathname, suffix } = local

        // A link already naming a twin stands for its page, so the twin is hinted
        // like any other: it may be the only link the crawler gets to it.
        const twin = twinRoute(config, pathname)
        const page = twin ?? pathname

        // A same-origin link comes out absolute, since `llms.txt` is read detached
        // from the site. An excluded path has no raw twin to rewrite it to.
        const route = (twin || page === '/' || !hasFileExtension(page)) && !isExcluded(page, config)
          ? matchRoute(config.routes, decodeRequestPath(page))
          : undefined
        if (!route) {
          return { ...link, href: withBase(pathname + suffix, domain) }
        }

        // `twinRoute` hands the page back decoded, while `pathname` is still
        // encoded. The link and the crawler hint both need the encoded spelling.
        const raw = rawDestination(config, route, twin ? encodeAgentRoute(twin) : pathname)
        // Prerendering a twin the site serves with its own handler freezes live
        // data at build. The link still points there, the handler answers it.
        if (!siteServesRaw(config, raw)) {
          prerenderPaths.add(raw)
        }
        return { ...link, href: withBase(raw + suffix, domain) }
      })
    }
  }

  async function generateFull(event: AgentRequestEvent, options: LlmsOptions, contents: string[]): Promise<void> {
    if (!source) {
      return
    }
    const adapter = source
    const config = useAgentDiscoveryConfig(event)
    const domain = llmsDomain(event, options)

    // The full document follows the sections the site declared. Rendering every
    // route instead pulls in a showcase, a template gallery, a landing page.
    const routes: string[] = []
    const seen = new Set<string>()
    const add = (route: string) => {
      if (!seen.has(route)) {
        seen.add(route)
        routes.push(route)
      }
    }

    // Selectors resolved together, then added in section order: the dedupe keeps
    // the first route it sees, so declaration order is the document's order.
    const sections = options.sections || []
    const { resolved, selected } = await listSections(adapter, sections, event, config)
    for (const [index, section] of sections.entries()) {
      for (const entry of resolved[index] || []) {
        add(entry.route)
      }
      // A section's other links name data or another site, so no page to render.
      for (const link of section.links || []) {
        const route = pageRoute(config, link.href, domain)
        if (route) {
          add(route)
        }
      }
    }
    // No section named a page, so render them all, matching what `llms.txt` lists.
    if (!routes.length && !selected) {
      for (const entry of (await listPages(adapter, undefined, event, config)) || []) {
        add(entry.route)
      }
    }

    // Mirrors the index hook: `llms.txt` links `/` whenever no section names it,
    // so the full document has to hold the page it advertises.
    if (!seen.has('/') && !isExcluded('/', config) && matchRoute(config.routes, '/')) {
      routes.unshift('/')
    }

    // The same `get()` the raw route calls, so a page reads identically whether an
    // agent fetches `/raw/**.md` or the full document. The homepages carry the
    // resources block like their twins do, and `/` alone has a fallback.
    const pages = await mapLimit(routes, async (route) => {
      // One page failing to render, in the adapter or a document hook, costs that
      // page and not the whole document.
      try {
        const page = await getSourcePage(route, event)
        if (page) {
          return isHomepage(config, route) ? { ...page, markdown: appendAgentResources(event, page.markdown) } : page
        }
        return route === '/' ? await generatedIndexPage(event) : null
      } catch (error) {
        console.warn(`[nuxt-agent-discovery] Left ${route} out of llms-full.txt, rendering it failed:`, error)
        return null
      }
    })
    for (const page of pages) {
      if (page?.markdown) {
        contents.push(page.markdown)
      }
    }
  }

  return { prerenderPaths, generate, generateFull }
}

/**
 * Whether the hint header goes out at all. Widening this is not free: with
 * `nitro-dev` in the list, a docs site's hundreds of twin paths land in one header
 * on every `/` response, which the Nuxt dev proxy never relays. The server logs a
 * 200 and the client hangs.
 */
export function emitsPrerenderHints(preset: unknown): boolean {
  return preset === 'nitro-prerender'
}
