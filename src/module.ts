import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  addImports,
  addTypeTemplate,
  addPrerenderRoutes,
  addNitroPlugin,
  addServerHandler,
  createResolver,
  defineNuxtModule,
  hasNuxtModule,
  resolvePath,
  resolveServerVariant,
  tryResolveModule,
  useLogger
} from '@nuxt/kit'
import { defu } from 'defu'
import { dirname, join, resolve as resolveDir } from 'pathe'
import { decodePath, withLeadingSlash, withoutTrailingSlash } from 'ufo'
import { AGENT_USER_AGENTS, EXCLUDE_PREFIXES } from './defaults'
import { mcpExcludedGroups } from './runtime/shared/defaults'
import { SKILLS_INDEX, SKILLS_PREFIX, appBase, mcpEndpointRoute, withAppBase } from './runtime/shared/paths'
import { isValidRel } from './rels'
import { scanSkills } from './skills'
import { disableContentRawMarkdown, dropContentLlmsFeature, resolveContentPackage, resolveContentSource } from './build/content'
import { setupVercelPreset } from './presets/vercel'
import { createFenceTracker, formatLinkHeader, hasFileExtension, isExcluded, isNegotiablePath, isRawPath, matchRoute, negotiatedRawPath, normalizePathname, patternsOverlap, rawDestination, siteServesRaw, staticPrefix } from './runtime/shared/negotiation'
import type { Nuxt } from '@nuxt/schema'
import type { ModuleHooks as RobotsModuleHooks } from '@nuxtjs/robots'
import type { AgentMarkdownFormat, AgentResource, AgentRoute, DiscoveryLink, NegotiationConfig, SitemapSections, SkillEntry } from './runtime/shared/types'

export type { AgentContentSource, AgentIndex, AgentListEntry, AgentMarkdownFormat, AgentPage, AgentResource, AgentRoute, AgentSectionSelector, DiscoveryLink, NegotiationConfig, SitemapSections, SkillEntry } from './runtime/shared/types'

export interface McpServerCardOptions {
  /** MCP endpoint the card describes, e.g. `/mcp`. */
  endpoint: string
  name: string
  title?: string
  description?: string
  /** HTML documentation page for the server. */
  documentation?: string
  repository?: string
  license?: string
  version?: string
  /**
   * Definition groups kept off the public card, by subdirectory under
   * `server/mcp/tools`. Extends the default (`admin`) rather than replacing it.
   */
  excludeGroups?: string[]
}

export interface ModuleOptions {
  /** Canonical site URL, `app.baseURL` included or not. Resolved from the request host when empty. */
  siteUrl?: string
  /** Site name, used in `sitemap.md`, the generated `/raw/index.md` and the `llms.txt` landing link. */
  siteName?: string
  /** Prefix the raw markdown representations are served under. */
  rawPrefix?: string
  /**
   * Content adapter feeding the raw markdown route, `sitemap.md` and the
   * `nuxt-llms` bridge. `'auto'` detects `@nuxt/content`, v3 or v4, a path
   * points at a file exporting an `AgentContentSource`, `false` disables every
   * content-backed feature and leaves negotiation running against whatever
   * already serves the raw markdown.
   */
  source?: 'auto' | 'content' | false | string
  /** Page patterns markdown is negotiated for. `*` matches one segment, `**` one or more. */
  routes?: (string | AgentRoute)[]
  excludePrefixes?: {
    /** Extra prefixes on top of the defaults. */
    extend?: string[]
    /** Replaces the default list entirely. */
    replace?: string[]
  }
  userAgents?: {
    /** Extra user agents on top of the defaults. */
    extend?: string[]
    /** Replaces the default list entirely. */
    replace?: string[]
  }
  discovery?: {
    /** Emit the discovery `Link` header on `/`. */
    link?: boolean
    /** Serve `/.well-known/api-catalog` (RFC 9727). */
    apiCatalog?: boolean
    /** Advertise `/sitemap.xml` in the discovery links. */
    sitemapXml?: boolean
    /** Serve `/.well-known/mcp/server-card.json` for the given MCP server. */
    mcpServerCard?: false | McpServerCardOptions
    /** Site-specific discovery links: OpenAPI documents, service docs, ... */
    links?: DiscoveryLink[]
  }
  /** Answer errors with a markdown body when the client asked for markdown. */
  errors?: boolean
  /**
   * Answer a negotiated page with 406 when its `Accept` allows neither
   * representation (RFC 9110). Off by default: a client sending a narrow
   * `Accept` it did not mean would get an error instead of a page.
   */
  notAcceptable?: boolean
  /**
   * How MDC components come out in the raw markdown. `markdown/comark` writes
   * the `::component` block syntax the source files use, `markdown/html`
   * restores the HTML-style tags of earlier releases.
   */
  markdownFormat?: AgentMarkdownFormat
  sitemap?: {
    /** Serve `/sitemap.md`. Pass an object to control how pages are grouped into sections. */
    markdown?: boolean | Partial<SitemapSections>
  }
  llms?: {
    /**
     * Markdown blocks for the details section of `llms.txt`, the space
     * llmstxt.org reserves between the `>` blockquote and the first `##` for
     * whatever a site needs to say before the link lists. Headings are not
     * allowed there, since one would open a section.
     *
     * `nuxt-llms` renders the title and the description; this fills the gap it
     * leaves. Needs `llms.description` to be set, which is what the block
     * follows.
     */
    details?: string | string[]
  }
  robots?: {
    /**
     * Allow the agent user-agent list in `robots.txt`, through `@nuxtjs/robots`
     * when installed, otherwise through a generated `/robots.txt`.
     */
    aiPolicy?: boolean
    /** `Content-Signal` line for the wildcard group. `false` to omit. */
    contentSignal?: string | false
    /**
     * `Disallow` lines for the wildcard group. The per-agent `Allow` groups
     * exempt the listed agents from them.
     */
    disallow?: string[]
  }
  /**
   * Agent Skills served under `/.well-known/skills/` with a generated
   * `index.json`. Off when the directory does not exist.
   */
  skills?: false | {
    /** Directory holding one subdirectory per skill, relative to the root. */
    dir?: string
  }
}

/** What this module puts in `runtimeConfig`. */
interface AgentDiscoveryRuntimeConfig {
  agentDiscovery: NegotiationConfig
  agentDiscoveryMcp?: McpServerCardOptions & { toolkitRoutes?: string[] }
  agentDiscoveryRobots?: { contentSignal: string, disallow: string[] }
  agentDiscoverySkills?: { skills: SkillEntry[] }
}

/** What this module puts in `runtimeConfig.public`. */
interface AgentDiscoveryPublicRuntimeConfig {
  agentDiscovery: { siteUrl: string, siteName: string, rawPrefix: string, resources: AgentResource[] }
}

declare module '@nuxt/schema' {
  interface NuxtHooks {
    /**
     * Lets other modules add discovery links and agent user agents. Fires once,
     * possibly early from the `robots:config` pass of `@nuxtjs/robots`, so
     * register the listener during `setup()` and push onto `links` rather than
     * reading from it.
     */
    'agent-discovery:extend': (registry: { links: DiscoveryLink[], userAgents: string[] }) => void | Promise<void>
  }
  interface RuntimeConfig extends AgentDiscoveryRuntimeConfig {}
  interface PublicRuntimeConfig extends AgentDiscoveryPublicRuntimeConfig {}
}

/**
 * Installed and not disabled. The companion modules return early from `setup()`
 * on `{ enabled: false }`, and `<configKey>: false` disables a module too.
 */
function hasActiveNuxtModule(nuxt: Nuxt, name: string, configKey: string): boolean {
  if (!hasNuxtModule(name, nuxt)) {
    return false
  }
  const moduleOptions = (nuxt.options as unknown as Record<string, false | { enabled?: boolean } | undefined>)[configKey]
  return moduleOptions !== false && moduleOptions?.enabled !== false
}

/**
 * Major version of the active `@nuxtjs/mcp-toolkit` module. Checked on the
 * installed module meta first so a workspace or monorepo override wins, then
 * read from `package.json` beside the resolved entry (the package exports no
 * `./package.json`).
 */
async function resolveMcpToolkitMajor(nuxt: Nuxt): Promise<number | undefined> {
  const installed = nuxt.options._installedModules?.find(module => module.meta?.name === '@nuxtjs/mcp-toolkit')
  const metaVersion = installed?.meta?.version
  if (typeof metaVersion === 'string') {
    const major = Number.parseInt(metaVersion, 10)
    if (!Number.isNaN(major)) {
      return major
    }
  }
  const entry = await tryResolveModule('@nuxtjs/mcp-toolkit', nuxt.options.modulesDir)
  if (!entry) {
    return undefined
  }
  for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      const { name, version } = JSON.parse(await readFile(manifest, 'utf8')) as { name?: string, version?: string }
      if (name === '@nuxtjs/mcp-toolkit' && version) {
        const major = Number.parseInt(version, 10)
        return Number.isNaN(major) ? undefined : major
      }
    }
  }
  return undefined
}

/** What this module reads off `@nuxtjs/mcp-toolkit`'s options, a subset of them. */
interface McpModuleOptions {
  enabled?: boolean
  route?: string
  servers?: Record<string, { route?: string } | undefined>
}

function mcpOptions(nuxt: Nuxt): McpModuleOptions {
  const entry = nuxt.options.modules?.find(module => Array.isArray(module) && module[0] === '@nuxtjs/mcp-toolkit')
  const inline = Array.isArray(entry) ? entry[1] as McpModuleOptions | undefined : undefined
  return defu(inline || {}, (nuxt.options as { mcp?: McpModuleOptions }).mcp || {})
}

/**
 * Whether `@nuxtjs/mcp-toolkit` mounts anything. `enabled: false` can sit in the
 * inline module options, which Nuxt Kit never copies to `nuxt.options.mcp`.
 */
function isMcpToolkitActive(nuxt: Nuxt): boolean {
  return hasActiveNuxtModule(nuxt, '@nuxtjs/mcp-toolkit', 'mcp') && mcpOptions(nuxt).enabled !== false
}

/**
 * Routes `@nuxtjs/mcp-toolkit` mounts its servers on, worked out the way the
 * toolkit does: `mcp.servers` when set, else one default server on `mcp.route`.
 */
function mcpToolkitRoutes(nuxt: Nuxt): string[] {
  if (!isMcpToolkitActive(nuxt)) {
    return []
  }
  const mcp = mcpOptions(nuxt)
  const baseRoute = mcp.route ?? '/mcp'
  return Object.entries(mcp.servers ?? { default: {} }).map(([key, server]) => {
    const trimmed = (server?.route ?? (key === 'default' ? baseRoute : `${baseRoute}/${key}`)).trim().replace(/\/+$/, '')
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  })
}

/** What this module reads off the `nuxt-llms` options, a subset of them. */
interface LlmsOptions {
  domain?: string
  description?: string
  full?: unknown
  prerender?: boolean
}

/**
 * The `nuxt-llms` options the way that module resolves them, which is
 * `defu(inlineOptions, nuxt.options.llms)`. Nuxt merges inline module options
 * back into the config key only for a module another module extended, so a site
 * writing `modules: [['nuxt-llms', { ... }]]` leaves `nuxt.options.llms` unset
 * and the key alone answers for a configuration nobody wrote. Call at
 * `modules:done`: a module installed after this one may set the key.
 */
function llmsOptions(nuxt: Nuxt): LlmsOptions {
  const entry = nuxt.options.modules?.find(module => Array.isArray(module) && module[0] === 'nuxt-llms')
  const inline = Array.isArray(entry) ? entry[1] as LlmsOptions | undefined : undefined
  return defu(inline || {}, (nuxt.options as { llms?: LlmsOptions }).llms || {})
}

/** What this module reads off `nuxt.options.i18n`, a subset of the `@nuxtjs/i18n` options. */
interface I18nOptions {
  locales?: (string | { code?: string })[]
  defaultLocale?: string
  strategy?: 'no_prefix' | 'prefix_except_default' | 'prefix' | 'prefix_and_default'
  differentDomains?: boolean
}

/**
 * The locale roots `@nuxtjs/i18n` serves as landing pages, read the way its
 * router does: every locale under `prefix` and `prefix_and_default`, every
 * locale but the default under `prefix_except_default` (its default, where the
 * default locale lives at `/`), none under `no_prefix` or across different
 * domains, where each locale has a root of its own.
 */
function i18nHomepages(nuxt: Nuxt): string[] {
  if (!hasActiveNuxtModule(nuxt, '@nuxtjs/i18n', 'i18n')) {
    return []
  }
  const i18n = (nuxt.options as { i18n?: I18nOptions }).i18n
  const strategy = i18n?.strategy || 'prefix_except_default'
  if (!i18n?.locales?.length || strategy === 'no_prefix' || i18n.differentDomains) {
    return []
  }
  const codes = new Set(i18n.locales.map(locale => typeof locale === 'string' ? locale : locale.code))
  return [...codes]
    .filter((code): code is string => Boolean(code) && (strategy !== 'prefix_except_default' || code !== i18n.defaultLocale))
    .map(code => `/${code}`)
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'nuxt-agent-discovery',
    configKey: 'agentDiscovery',
    compatibility: {
      nuxt: '>=3.0.0'
    }
  },
  // Optional, so this never installs `@nuxt/content`. Declared because the
  // built-in source picks its adapter by major: v3 internals
  // (`@nuxt/content/server`, `#content/manifest`, `minimark/stringify`) on v3,
  // the server `content` instance through the comark adapter on v4. A major
  // neither path knows would break silently. Keep in step with `peerDependencies`.
  moduleDependencies: {
    '@nuxt/content': { version: '^3.7.0 || ^4.0.0', optional: true }
  },
  defaults: {
    siteUrl: '',
    siteName: '',
    rawPrefix: '/raw',
    source: 'auto',
    // Arrays merge by concatenation, so the routes default is applied in setup.
    routes: [],
    excludePrefixes: { extend: [] },
    userAgents: { extend: [] },
    discovery: {
      link: true,
      apiCatalog: true,
      sitemapXml: true,
      mcpServerCard: false,
      links: []
    },
    errors: true,
    notAcceptable: false,
    markdownFormat: 'markdown/comark',
    sitemap: { markdown: true },
    robots: { aiPolicy: true, contentSignal: 'search=yes, ai-train=yes, ai-input=yes' },
    skills: { dir: 'skills' }
  },
  async setup(options, nuxt) {
    const logger = useLogger('nuxt-agent-discovery')
    const { resolve } = createResolver(import.meta.url)

    // A file the server runs directly ships twice: `<name>.ts` on `nuxt/server`,
    // or on Nitro 3 where `nuxt/server` has no surface for it, and
    // `<name>.legacy.ts` on Nitro 2. The host runs the one it prefers.
    const serverVariant = <Api extends 'nuxt' | 'nitro3' = 'nuxt'>(path: string, api = 'nuxt' as Api) => ({
      [api]: resolve(`./runtime/server/${path}`),
      nitro2: resolve(`./runtime/server/${path}.legacy`)
    }) as Record<Api | 'nitro2', string>

    // Nuxt derives the `runtimeConfig` type from the site's resolved config,
    // which narrows `Record<string, string>` fields to that site's literal
    // keys. Assign through the module's own shape instead.
    const runtimeConfig = nuxt.options.runtimeConfig as unknown as AgentDiscoveryRuntimeConfig & { public: AgentDiscoveryPublicRuntimeConfig }

    const rawPrefix = withoutTrailingSlash(withLeadingSlash(options.rawPrefix || '/raw'))
    // A pattern without a leading slash never matches, so normalize rather than warn.
    const routes: AgentRoute[] = (options.routes?.length ? options.routes : ['/', '/**'])
      .map(route => typeof route === 'string' ? { path: route } : route)
      .map(route => ({ ...route, path: withLeadingSlash(route.path) }))
    // Exact routes this module appends at `modules:done` rather than the site
    // naming them, so a twin of theirs that 404s is skipped, not a build error.
    const detectedRoutes = new Set<string>()
    for (const [name, option] of [['userAgents', options.userAgents], ['excludePrefixes', options.excludePrefixes]] as const) {
      if (option?.replace && option.extend?.length) {
        logger.warn(`\`${name}\` has both \`replace\` and \`extend\`; \`replace\` wins and the extended entries are dropped.`)
      }
    }
    // Copied, not aliased: `agent-discovery:extend` pushes onto the list and a
    // `replace` array may be config shared between apps. The prefixes are
    // deduped too, since they become an alternation in the CDN lookahead.
    const userAgents = options.userAgents?.replace
      ? [...options.userAgents.replace]
      : [...AGENT_USER_AGENTS, ...(options.userAgents?.extend || [])]
    const excludePrefixes = [...new Set(options.excludePrefixes?.replace
      ? options.excludePrefixes.replace
      : [...EXCLUDE_PREFIXES, ...(options.excludePrefixes?.extend || [])])]

    // Mutated until `modules:done`, then read by the runtime and the presets.
    const config: NegotiationConfig = {
      siteUrl: (options.siteUrl || '').replace(/\/$/, ''),
      siteName: options.siteName || '',
      rawPrefix,
      routes,
      userAgents,
      excludePrefixes,
      links: [],
      linkHeader: options.discovery?.link !== false,
      notAcceptable: options.notAcceptable === true,
      markdownFormat: options.markdownFormat === 'markdown/html' ? 'markdown/html' : 'markdown/comark',
      cachedRoutes: [],
      sitemapSections: {
        expand: (typeof options.sitemap?.markdown === 'object' && options.sitemap.markdown.expand) || [],
        labels: (typeof options.sitemap?.markdown === 'object' && options.sitemap.markdown.labels) || {}
      }
    }

    // An exact route whose `raw` destination negotiates back into the
    // middleware proxies itself forever, directly or through other routes.
    // Walk the hops the runtime takes, with the request the middleware sends;
    // revisiting a pathname is the loop.
    const nextHop = (path: string) => negotiatedRawPath(config, path, { accept: 'text/markdown' })
    for (const route of routes) {
      if (!route.raw || route.path.includes('*')) {
        continue
      }
      const visited = new Set<string>()
      let hop = nextHop(route.raw)
      while (hop) {
        const pathname = normalizePathname(hop)
        if (visited.has(pathname)) {
          throw new Error(`[nuxt-agent-discovery] \`routes\`: the \`raw\` destination \`${route.raw}\` for \`${route.path}\` negotiates back to itself. Point it under \`${rawPrefix}\`, or exclude it through \`excludePrefixes\`.`)
        }
        visited.add(pathname)
        hop = nextHop(hop)
      }
    }

    // The discovery-link registry, assembled at `modules:done`.
    // `agent-discovery:extend` fires once, from whichever consumer needs it
    // first: `@nuxtjs/robots` snapshots the user agents from its own
    // `modules:done`, which runs before ours when it is listed first. Hook
    // contributions are appended after the module's own links either way.
    const links: DiscoveryLink[] = []
    const hookLinks: DiscoveryLink[] = []
    let extended: Promise<void> | undefined
    const extendRegistry = () => extended ??= Promise.resolve(nuxt.callHook('agent-discovery:extend', { links: hookLinks, userAgents }))

    /* ------------------------------- source ------------------------------- */

    // Read whatever the source, since only v3 has an llms feature to remove.
    const contentPackage = options.source === 'content' || hasNuxtModule('@nuxt/content') ? await resolveContentPackage(nuxt) : undefined
    const contentV4 = (contentPackage?.major ?? 0) >= 4

    let sourcePath: string | undefined
    let builtinContentSource = false
    let sourceAlias: Record<string, string> = {}
    if (options.source === 'content' || (options.source === 'auto' && hasNuxtModule('@nuxt/content'))) {
      const contentSource = await resolveContentSource(nuxt, resolve, contentPackage)
      sourcePath = contentSource.sourcePath
      sourceAlias = contentSource.alias
      builtinContentSource = true
    } else if (options.source === 'comark') {
      throw new Error('[nuxt-agent-discovery] comark sites construct their content instance themselves, so pass a source file instead: `source: \'~~/server/utils/agent-source\'`, exporting `createComarkSource(() => getContent())` from `#agent-discovery/comark`.')
    } else if (typeof options.source === 'string' && options.source !== 'auto') {
      sourcePath = await resolvePath(options.source)
    }

    // `@nuxtjs/mcp-toolkit` is detected, never depended on: the alias starts
    // on the stub and `modules:done` swaps it when a server card is enabled.
    const aliases = {
      '#agent-discovery/comark': resolve('./runtime/server/sources/comark'),
      '#agent-discovery/mcp': resolve('./runtime/server/mcp/none'),
      // The server API the shared helpers call, so only this layer is duplicated.
      // Every host runs one of the two.
      '#agent-discovery/server': resolveServerVariant(serverVariant('utils/server'))!,
      '#agent-discovery': resolve('./runtime/server/utils/agent-discovery')
    }
    nuxt.options.nitro.alias = defu(nuxt.options.nitro.alias, {
      ...sourceAlias,
      // Nitro-only: only server code imports it, and on v4 it re-exports a
      // virtual id that only Nitro resolves.
      '#agent-discovery/source': sourcePath || resolve('./runtime/server/sources/none'),
      ...aliases
    })
    // Also aliased app-side so a single-tsconfig site can typecheck a server
    // route importing `#agent-discovery`.
    nuxt.options.alias = defu(nuxt.options.alias, aliases)

    const staticBuild = Boolean(nuxt.options.nitro?.static) || (nuxt.options as { _generate?: boolean })._generate === true
    const base = appBase(nuxt.options.app?.baseURL)

    // Every companion module is detected at `modules:done`: one pulled in
    // through `moduleDependencies` (as `@nuxtjs/seo` does) installs after
    // every listed module's `setup()`. Nitro resolves the alias table later
    // still, so swapping the entry here lands.
    nuxt.hook('modules:done', async () => {
      // Only needed when serving the MCP server card. Under `nuxt generate` the
      // toolkit registers none of its virtual modules, and aliasing a live
      // adapter would fail the Nitro build.
      if (staticBuild || !options.discovery?.mcpServerCard || !isMcpToolkitActive(nuxt)) {
        return
      }

      const major = await resolveMcpToolkitMajor(nuxt)
      const definitions = resolve(major !== undefined && major >= 1
        ? './runtime/server/mcp/definitions-v1'
        : './runtime/server/mcp/definitions')
      const nitroAlias = nuxt.options.nitro.alias ||= {}
      nitroAlias['#agent-discovery/mcp'] = definitions
      nuxt.options.alias['#agent-discovery/mcp'] = definitions
      if (runtimeConfig.agentDiscoveryMcp) {
        runtimeConfig.agentDiscoveryMcp.toolkitRoutes = mcpToolkitRoutes(nuxt)
      }
    })

    /* ------------------------------- handlers ----------------------------- */

    // Kept so `siteRawRoutes` can tell this handler from a site-registered one.
    const rawHandler = resolveServerVariant(serverVariant('routes/raw'))
    if (sourcePath) {
      addServerHandler({ route: `${rawPrefix}/**`, handler: serverVariant('routes/raw') })
      if (options.sitemap?.markdown) {
        addServerHandler({ route: '/sitemap.md', handler: serverVariant('routes/sitemap.md') })
      }
    }
    if (options.discovery?.apiCatalog) {
      addServerHandler({ route: '/.well-known/api-catalog', handler: serverVariant('routes/api-catalog') })
    }
    if (options.discovery?.mcpServerCard) {
      runtimeConfig.agentDiscoveryMcp = {
        ...options.discovery.mcpServerCard,
        excludeGroups: [...mcpExcludedGroups(options.discovery.mcpServerCard.excludeGroups)]
      }
      addServerHandler({ route: '/.well-known/mcp/server-card.json', handler: serverVariant('routes/mcp-server-card') })
    }

    // `source: false` means something else serves the raw markdown. `'auto'`
    // resolving to nothing means no adapter at all, and rewriting every page
    // to a prefix nothing serves would answer agents with a 404.
    const negotiates = Boolean(sourcePath) || options.source === false
    if (!negotiates) {
      logger.warn('No content source resolved, so markdown negotiation is off. Install `@nuxt/content`, point `agentDiscovery.source` at a file exporting an `AgentContentSource`, or set `source: false` if another route already serves the raw markdown.')
    }

    if (negotiates) {
      addServerHandler({ middleware: true, handler: serverVariant('middleware/negotiate') })

      // Nitro puts its static handler ahead of every handler a module can
      // register, so on a host serving the prerendered files itself the
      // middleware above never sees those pages. The plugin runs it ahead of
      // that handler, for the pages written at prerender only: everything else
      // keeps its place behind the site's own middleware.
      addNitroPlugin(serverVariant('plugins/prerendered', 'nitro3'))
      const prerenderedPages = new Set<string>()
      let serveStatic = false
      // On the config rather than on the instance, which the prerenderer is
      // not: it is created from the config. A function, so the server build
      // after prerender reads the set filled in by then. Empty where a CDN
      // serves the files, not Nitro.
      nuxt.hook('nitro:config', (nitroConfig) => {
        nitroConfig.virtual ||= {}
        nitroConfig.virtual['#agent-discovery-virtual/prerendered'] = () => {
          return `export default new Set(${JSON.stringify(serveStatic && !nuxt.options.dev ? [...prerenderedPages] : [])})`
        }
      })
      nuxt.hook('nitro:init', (nitro) => {
        serveStatic = Boolean(nitro.options.serveStatic)
        nitro.hooks.hook('prerender:route', (route) => {
          // Written to `fileName`, the path below `app.baseURL` the static
          // handler resolves the request to.
          if (route.skip || route.error || !route.contentType?.includes('text/html') || !route.fileName?.endsWith('.html')) {
            return
          }
          const page = route.fileName.replace(/(?:\/index)?\.html$/, '') || '/'
          // An index file is a directory, so `/docs/3.x/index.html` is the page `/docs/3.x/`.
          const directory = page !== '/' && route.fileName.endsWith('/index.html')
          if (isNegotiablePath(config, directory ? `${page}/` : page)) {
            // Cut first and decoded after, as the plugins read a request: `%3F` is part of a slug.
            prerenderedPages.add(decodePath(normalizePathname(page)))
          }
        })
      })
    }

    // A Nitro error handler, so there is no `nuxt/server` variant to fall back on.
    const errorHandler = options.errors ? resolveServerVariant(serverVariant('error', 'nitro3')) : undefined
    if (errorHandler) {
      nuxt.hook('nitro:config', (nitroConfig) => {
        const handlers = nitroConfig.errorHandler
          ? (Array.isArray(nitroConfig.errorHandler) ? nitroConfig.errorHandler : [nitroConfig.errorHandler])
          : []
        nitroConfig.errorHandler = [errorHandler, ...handlers]
      })
      // With inline error rendering the renderer answers a page error itself and
      // the handler above never sees it, so a plugin rewrites that answer.
      // Read at `modules:done`, once a module could still have set the flag.
      nuxt.hook('modules:done', () => {
        if ((nuxt.options.experimental as { inlineErrorRendering?: boolean } | undefined)?.inlineErrorRendering) {
          addNitroPlugin(serverVariant('plugins/inline-errors', 'nitro3'))
        }
      })
      // Prepending is not enough: a module registered later whose
      // `nitro:config` hook also prepends lands ahead (evlog does, and ends
      // agent errors as JSON). Re-sort once every hook has run; the markdown
      // handler passes other requests through, so going first costs nothing.
      nuxt.hook('nitro:init', (nitro) => {
        const handlers = nitro.options.errorHandler as unknown
        if (Array.isArray(handlers)) {
          const index = handlers.indexOf(errorHandler)
          if (index > 0) {
            handlers.splice(index, 1)
            handlers.unshift(errorHandler)
          }
        }
      })
    }

    addImports([
      { name: 'useCanonical', from: resolve('./runtime/app/composables/useCanonical') },
      { name: 'useAgentResources', from: resolve('./runtime/app/composables/useAgentResources') }
    ])

    // Declares the server runtime hooks so a site's server code needs no cast:
    // on Nitro's hook table for Nitro 2, on the one `useServerHooks()` reads
    // for `nuxt/server`. `nitro` adds it to the server type program, which
    // Nuxt 5 checks apart from the Nitro `tsConfig` below.
    const hookDeclaration = resolveServerVariant({
      nuxt: { event: `import type { NuxtRequestEvent as H3Event } from 'nuxt/schema'`, module: 'nuxt/schema', name: 'NuxtServerHooks' },
      nitro2: { event: `import type { H3Event } from 'h3'`, module: 'nitropack/types', name: 'NitroRuntimeHooks' }
    })!
    const hookTypes = addTypeTemplate({
      filename: 'agent-discovery/hooks.d.ts',
      getContents: () => `
${hookDeclaration.event}
import type { AgentIndex } from ${JSON.stringify(resolve('./runtime/shared/types'))}

declare module '${hookDeclaration.module}' {
  interface ${hookDeclaration.name} {
    /**
     * Transforms a page before the content adapter stringifies it. The page is
     * whatever the adapter works on, a minimark tree for \`@nuxt/content\` v3
     * and comark's \`ContentFile\` for v4 and \`comark-content\`.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    'agent-discovery:document': (event: H3Event, page: any) => void | Promise<void>
    /**
     * Fills in the generated \`/raw/index.md\` for a site whose landing page is
     * a Vue page. Set \`title\` and \`description\`, push markdown blocks onto \`body\`.
     */
    'agent-discovery:index': (event: H3Event, index: AgentIndex) => void | Promise<void>
    /** Enriches the served MCP server card with live tools, resources and prompts. */
    'agent-discovery:mcp-server-card': (event: H3Event, card: Record<string, unknown>) => void | Promise<void>
    /**
     * Adds to \`sitemap.md\` before it is rendered. Keys are the first path
     * segment of the grouped routes (\`docs\`, \`blog\`, \`pages\` for top-level
     * ones), with \`sitemap.markdown.labels\` applied at render.
     */
    'agent-discovery:sitemap': (event: H3Event, sections: Map<string, { title: string, href: string }[]>) => void | Promise<void>
  }
}

export {}
`,
      write: true
    }, { node: true, nitro: true }).dst

    nuxt.options.nitro.typescript = defu(nuxt.options.nitro.typescript, { tsConfig: { include: [hookTypes] } })

    /* ------------------------------- robots ------------------------------- */

    if (options.robots?.aiPolicy) {
      // Fed into `@nuxtjs/robots` through its hook rather than
      // `nuxt.options.robots`, which that module reads during its own setup.
      // Registered unconditionally: the hook never fires without the module,
      // and it fires from that module's `modules:done`, before ours when it is
      // listed first.
      const contentSignal = options.robots.contentSignal
      const disallow = options.robots.disallow || []
      // Typed with the hook signature `@nuxtjs/robots` exports so a group shape
      // change fails this build. The cast only covers the hook name.
      const onRobotsConfig = nuxt.hook as unknown as (
        name: 'robots:config',
        cb: RobotsModuleHooks['robots:config']
      ) => void
      onRobotsConfig('robots:config', async (robotsConfig) => {
        // The groups snapshot the user-agent list, so extend it first.
        await extendRegistry()
        // `Content-Signal` and `disallow` go on the wildcard group, as in this
        // module's own `robots.txt` route. A UA-specific group exempts its agent
        // from the wildcard rules, so the agent groups repeat the signal and
        // what the site disallowed itself, like a cart or an account. Not this
        // module's `disallow` nor a blanket `Disallow: /`, which only keep
        // search engines out. The site's `Allow` exceptions come along, or a
        // `Disallow: /docs/` would also close the `/docs/public/` it reopens.
        const siteAllow = new Set<string>(['/'])
        const siteDisallow = new Set<string>()
        for (const group of robotsConfig.groups) {
          const groupAgents = Array.isArray(group.userAgent) ? group.userAgent : [group.userAgent]
          if (!groupAgents.includes('*')) {
            continue
          }
          if (contentSignal) {
            group.contentSignal = [contentSignal]
          }
          for (const path of Array.isArray(group.allow) ? group.allow : (group.allow ? [group.allow] : [])) {
            if (path) {
              siteAllow.add(path)
            }
          }
          const existing = Array.isArray(group.disallow) ? group.disallow : (group.disallow ? [group.disallow] : [])
          for (const path of existing) {
            if (path && path !== '/') {
              siteDisallow.add(path)
            }
          }
          if (disallow.length) {
            group.disallow = [...existing, ...disallow.filter(path => !existing.includes(path))]
          }
        }
        robotsConfig.groups.push(...userAgents.map(userAgent => ({
          userAgent: [userAgent],
          allow: [...siteAllow],
          disallow: [...siteDisallow],
          ...(contentSignal ? { contentSignal: [contentSignal] } : {}),
          comment: []
        })))
      })

      nuxt.hook('modules:done', () => {
        // A disabled robots module registers no `/robots.txt` route.
        if (hasActiveNuxtModule(nuxt, '@nuxtjs/robots', 'robots')) {
          return
        }
        if (nuxt.options.serverHandlers.some(handler => handler.route === '/robots.txt')) {
          logger.warn('Another module already serves `/robots.txt`, so the AI robots policy is not applied to it. Contribute the `agentDiscovery.userAgents` list through that module instead.')
          return
        }
        // Nuxt resolves `dir.public` to an absolute path already, which `resolve` keeps as is.
        if (existsSync(join(resolveDir(nuxt.options.rootDir, nuxt.options.dir?.public || 'public'), 'robots.txt'))) {
          logger.warn('A static `public/robots.txt` exists, so the AI robots policy is not applied to it. Align its agent list with `agentDiscovery.userAgents` or remove the file.')
          return
        }
        runtimeConfig.agentDiscoveryRobots = { contentSignal: contentSignal || '', disallow }
        addServerHandler({ route: '/robots.txt', handler: serverVariant('routes/robots.txt') })
      })
    }

    /* ------------------------------- sitemap ------------------------------ */

    // The raw twins are alternate representations, not pages, so they must
    // stay out of `sitemap.xml`. Through the runtime hook rather than
    // `sitemap.exclude`, which `@nuxtjs/sitemap` bakes into a virtual module
    // during its own setup.
    nuxt.hook('modules:done', () => {
      if (hasActiveNuxtModule(nuxt, '@nuxtjs/sitemap', 'sitemap')) {
        addNitroPlugin(serverVariant('plugins/sitemap', 'nitro3'))
      }
    })

    /* ------------------------------- skills ------------------------------- */

    const skillsDir = join(nuxt.options.rootDir, (options.skills && options.skills.dir) || 'skills')
    const skills: SkillEntry[] = options.skills === false ? [] : await scanSkills(skillsDir, logger)

    if (skills.length) {
      logger.info(`Found ${skills.length} agent skill${skills.length > 1 ? 's' : ''}: ${skills.map(skill => skill.name).join(', ')}`)
      runtimeConfig.agentDiscoverySkills = { skills }

      nuxt.hook('nitro:config', (nitroConfig) => {
        nitroConfig.serverAssets ||= []
        nitroConfig.serverAssets.push({ baseName: 'agentSkills', dir: skillsDir })
      })

      addServerHandler({ route: SKILLS_INDEX, handler: serverVariant('routes/skills-index') })
      // Server assets are Nitro's, so this one is written against Nitro 3.
      addServerHandler({ route: `${SKILLS_PREFIX}**`, handler: serverVariant('routes/skills-files', 'nitro3') })

      // The skill files follow `llms.prerender`, so one switch covers them and
      // `llms.txt` together. The raw twins and `/sitemap.md` keep their own rule
      // below, where the built-in source fixes the content at build time
      // anyway. A static build has no server to answer these per request, so
      // there everything advertised is prerendered whatever the option says,
      // the same invariant the raw twins hold. At `modules:done`, since the
      // option is only settled once every module has installed.
      nuxt.hook('modules:done', () => {
        if (llmsOptions(nuxt).prerender === false && !staticBuild) {
          return
        }
        addPrerenderRoutes([
          SKILLS_INDEX,
          ...skills.flatMap(skill => skill.files.map(file => `${SKILLS_PREFIX}${skill.name}/${file}`))
        ])
      })
    }

    /* ---------------------------- nuxt-llms bridge ------------------------- */

    const hasLlms = hasNuxtModule('nuxt-llms')
    if (hasLlms && sourcePath) {
      disableContentRawMarkdown(nuxt)
    }

    // Content v3 declares its own section types. v4 defaults to v3 queries but drops the llms feature.
    if (hasLlms && sourcePath && (contentV4 || !builtinContentSource)) {
      const { content } = nuxt.options as { content?: { compatibilityVersion?: number } }
      const collections = builtinContentSource && content?.compatibilityVersion !== 4
      const sectionTypes = addTypeTemplate({
        filename: 'agent-discovery/llms.d.ts',
        getContents: () => `declare module 'nuxt-llms' {
  interface LLMsSection {
    /** Navigation path whose subtree the section lists, e.g. \`/getting-started\`. */
    navigation?: string${collections
      ? `
    contentCollection?: string
    contentFilters?: Array<{
      field: string
      operator: '=' | '>=' | '<=' | '>' | '<' | '<>' | 'IN' | 'NOT IN' | 'BETWEEN' | 'NOT BETWEEN' | 'IS NULL' | 'IS NOT NULL' | 'LIKE' | 'NOT LIKE'
      value?: string
    }>`
      : ''}
  }
}

export {}
`
      }, { node: true }).dst
      nuxt.options.nitro.typescript = defu(nuxt.options.nitro.typescript, { tsConfig: { include: [sectionTypes] } })
    }

    // Blocks rendered between the `llms.txt` blockquote and its first `##`.
    // Normalized here so the runtime joins a list it can trust.
    let llmsDetails = (typeof options.llms?.details === 'string' ? [options.llms.details] : options.llms?.details || [])
      .map(block => block.trim())
      .filter(Boolean)
    if (llmsDetails.length) {
      const fenced = createFenceTracker()
      let heading: string | undefined
      // Scanned to the last line whatever turns up, so the fence state below
      // reflects the whole block rather than wherever a heading stopped it.
      for (const line of llmsDetails.join('\n\n').split('\n')) {
        if (!fenced(line) && !heading && /^#{1,6}\s/.test(line)) {
          heading = line.trim()
        }
      }
      // A blank line neither opens nor closes a fence, so the tracker reads it
      // as fenced only while one is still open. An unclosed fence runs to the
      // end of the document and renders every section after it as code, so the
      // details are dropped rather than shipped breaking `llms.txt`.
      if (fenced('')) {
        logger.warn('`llms.details` leaves a code fence unclosed, which would swallow every `llms.txt` section after it. The details section is left out until the fence is closed.')
        llmsDetails = []
      } else if (heading) {
        // A heading opens a section, which moves every link list under it and
        // leaves the details reading as that section's prose.
        logger.warn(`\`llms.details\` carries a heading (\`${heading}\`), which opens a section in \`llms.txt\`. The details section is prose only; put the heading in \`llms.sections\` instead.`)
      }
    }

    // Route-rule patterns with a response cache that a negotiated pattern
    // reaches; the CDN redirects there instead of rewriting. Collected three
    // times because rules keep arriving: at `modules:done` from
    // `nuxt.options.routeRules`, at `nitro:build:before` from Nitro's own
    // table (the only place a rule added in `nitro:config` lands), and when
    // the Vercel preset emits its table (for a page-level
    // `defineRouteRules({ isr })`). Rebuilt from scratch on every pass so a
    // rule flipped back to `{ isr: false }` drops off.
    const collectCachedRoutes = (routeRules?: Record<string, { isr?: unknown, swr?: unknown, cache?: unknown, static?: unknown } | undefined>) => {
      const previous = config.cachedRoutes.splice(0, config.cachedRoutes.length)
      for (const [key, rule] of Object.entries(routeRules || {})) {
        // Read the way Nitro reads it: `isr: 0` and `swr: 0` are not caches,
        // `cache: false` is an opt-out, and the legacy `static: false` is ISR.
        const cached = rule && (rule.isr || rule.swr || rule.cache
          || ('static' in rule && !(rule as { static?: boolean | number }).static))
        if (!cached) {
          continue
        }
        // Excluded prefixes never negotiate, so their caches are safe. A
        // wildcard key is excluded only when every path it matches is.
        const prefix = staticPrefix(key)
        const excluded = prefix === key ? isExcluded(key, config) : config.excludePrefixes.some(entry => prefix.startsWith(entry))
        if (excluded || prefix.startsWith(`${rawPrefix}/`)) {
          continue
        }
        // For an exact rule the question is whether the path negotiates, not
        // whether it overlaps a pattern: `/llms.txt` overlaps `/**` but is not a page.
        const negotiable = key.includes('*')
          ? routes.some(route => patternsOverlap(key, route.path))
          : Boolean(matchRoute(routes, key)) && !hasFileExtension(key)
        if (negotiable) {
          config.cachedRoutes.push(key)
          if (!previous.includes(key)) {
            logger.info(`Route rule \`${key}\` has a response cache: request-time markdown negotiation is disabled there, and the CDN routes redirect to the raw markdown instead of rewriting.`)
          }
        }
      }
      for (const key of previous) {
        if (!config.cachedRoutes.includes(key)) {
          logger.info(`Route rule \`${key}\` no longer has a response cache: the CDN routes rewrite it again instead of redirecting.`)
        }
      }
    }

    nuxt.hook('modules:done', async () => {
      const llms = llmsOptions(nuxt)

      // Prerendered documents bake the site URL in, so resolve it from the
      // site config or the llms domain. Request-time responses still fall
      // back to the incoming host.
      const siteOptions = nuxt.options as { site?: { url?: string, name?: string } }
      if (!config.siteUrl) {
        // `llms.domain` is often a bare host, which the `llms.txt` bridge reads as https.
        const domain = llms.domain && !/^[a-z][a-z\d+.-]*:\/\//i.test(llms.domain) ? `https://${llms.domain}` : llms.domain
        config.siteUrl = (siteOptions.site?.url || domain || '').replace(/\/$/, '')
      }
      if (!config.siteName) {
        config.siteName = siteOptions.site?.name || ''
      }

      // `siteUrl` is the URL of the app root, which a route appends to, so
      // under a base path it carries `app.baseURL`. Either spelling is accepted,
      // since `site.url` is written both ways. `site.url` is also commonly
      // written without a scheme, and `new URL()` then throws a bare `Invalid URL`.
      if (config.siteUrl) {
        let parsed: URL
        try {
          parsed = new URL(config.siteUrl)
        } catch {
          throw new Error(`[nuxt-agent-discovery] \`siteUrl\` is not a valid URL (${config.siteUrl}). Give it a scheme, as in \`https://example.com\`.`)
        }
        const path = parsed.pathname.replace(/\/+$/, '')
        if (!path) {
          config.siteUrl = `${config.siteUrl.replace(/\/+$/, '')}${base}`
        } else if (path !== base) {
          // Kept as written: it may be the public URL of a site a proxy serves
          // from a prefix. Only the absolute URLs follow it.
          logger.warn(`\`siteUrl\` carries a path (${config.siteUrl}) that is not \`app.baseURL\` (${nuxt.options.app?.baseURL || '/'}). Absolute URLs are built under the \`siteUrl\` path, while the \`Link\` header and the redirects stay under \`app.baseURL\`.`)
        }
      }

      // The prerenderer sends no host header, so an empty value becomes
      // `http://localhost` in every prerendered URL.
      if (!config.siteUrl && nuxt.options.nitro.static) {
        logger.warn('No `siteUrl`: set it, or `site.url`, or `llms.domain`. Prerendered documents resolve it from the request, which is `localhost` at build time.')
      }

      // This plugin builds `llms.txt` from the adapter, replacing the llms
      // feature of `@nuxt/content`.
      if (hasLlms && sourcePath) {
        // v4 has no llms feature, so nothing registered a route or plugin.
        if (!contentV4) {
          dropContentLlmsFeature(nuxt)
        }
        addNitroPlugin(serverVariant('plugins/llms', 'nitro3'))

        if (llmsDetails.length) {
          // The details follow the blockquote, so without one there is nothing
          // for them to follow and `nuxt-llms` renders neither.
          if (llms.description) {
            config.llmsDetails = llmsDetails
          } else {
            logger.warn('`llms.details` needs `llms.description`, which is the blockquote the details section follows. Set it, or move the prose into a `llms.sections` entry.')
          }
        }
      } else if (llmsDetails.length) {
        logger.warn('`llms.details` does nothing without the `nuxt-llms` bridge, which needs `nuxt-llms` installed and a content source resolved.')
      }

      /* ------------------------------ homepages ----------------------------- */

      // On an i18n site `/` only redirects and the landing documents live at the
      // locale roots, which is where `llms.txt` sends agents, so those count as
      // homepages too: negotiated as an exact route where no pattern covers
      // them already, their twin prerendered and wrapped with the resources
      // block like `/raw/index.md` either way. Detected here like the other
      // companions, so a site pulling `@nuxtjs/i18n` in through a layer is covered.
      const homepages = i18nHomepages(nuxt)
      for (const homepage of homepages) {
        if (!matchRoute(routes, homepage)) {
          routes.push({ path: homepage })
          detectedRoutes.add(homepage)
        }
      }
      if (homepages.length) {
        config.homepages = homepages
      }

      /* ------------------------------ registry ----------------------------- */

      // Advertised only when something serves it: this module does not
      // generate `sitemap.xml`.
      if (options.discovery?.sitemapXml !== false && hasActiveNuxtModule(nuxt, '@nuxtjs/sitemap', 'sitemap')) {
        links.push({ href: '/sitemap.xml', rel: 'sitemap', type: 'application/xml', title: 'Sitemap (XML)' })
      }
      if (sourcePath && options.sitemap?.markdown) {
        links.push({ href: '/sitemap.md', rel: 'sitemap', type: 'text/markdown', title: 'Sitemap (Markdown): every page on the site' })
      }
      // Advertised only once something would be in it: the catalog lists the
      // `service-desc`/`service-doc` links carrying an `anchor`. Registered
      // after the hook so contributed links count.
      const catalogLink: DiscoveryLink = { href: '/.well-known/api-catalog', rel: 'api-catalog', type: 'application/linkset+json', title: 'API catalog: every service document this site publishes' }
      if (options.discovery?.mcpServerCard) {
        const card = options.discovery.mcpServerCard
        const endpoint = card.endpoint.startsWith('/') ? `${config.siteUrl}${card.endpoint}` : card.endpoint
        links.push({ href: '/.well-known/mcp/server-card.json', rel: 'service-desc', type: 'application/json', title: `MCP server card: MCP endpoint at ${endpoint}`, anchor: card.endpoint })
        // The endpoint itself, reachable without fetching the card first.
        links.push({ href: card.endpoint, rel: 'service', title: 'MCP endpoint (streamable HTTP)', header: false })
        if (card.documentation) {
          links.push({ href: card.documentation, rel: 'service-doc', type: 'text/html', anchor: card.endpoint, header: false })
        }
      }
      if (hasLlms) {
        links.push(
          { href: '/llms.txt', rel: 'describedby', type: 'text/plain', title: 'llms.txt: index of the site for LLMs' },
          { href: '/llms.txt', rel: 'service-desc', type: 'text/plain', anchor: '/', header: false }
        )
        if (llms.full) {
          links.push(
            { href: '/llms-full.txt', rel: 'describedby', type: 'text/plain', title: 'llms-full.txt: every page as a single file' },
            { href: '/llms-full.txt', rel: 'service-desc', type: 'text/plain', anchor: '/', header: false }
          )
        }
      }
      if (skills.length) {
        links.push({ href: SKILLS_INDEX, rel: 'index', type: 'application/json', title: 'Agent skills index: every skill published by this site' })
        // Only the index goes in the `Link` header.
        for (const skill of skills) {
          links.push({ href: `${SKILLS_PREFIX}${skill.name}/SKILL.md`, rel: 'service-doc', type: 'text/markdown', title: `Agent skill: ${skill.name}`, anchor: '/', header: false })
        }
      }
      if (matchRoute(routes, '/')) {
        links.push({ href: '/', rel: 'alternate', type: 'text/markdown' })
      }
      links.push(...(options.discovery?.links || []))

      await extendRegistry()
      links.push(...hookLinks)

      if (options.discovery?.apiCatalog && links.some(link => link.anchor && (link.rel === 'service-desc' || link.rel === 'service-doc'))) {
        links.unshift(catalogLink)
      }

      // Layer configs concatenate, so a layer and the app both declaring
      // `/llms.txt` would double it. First one wins.
      const seen = new Set<string>()
      for (const link of links) {
        if (!isValidRel(link.rel)) {
          throw new Error(`[nuxt-agent-discovery] \`rel="${link.rel}"\` (${link.href}) is not an IANA-registered link relation. Use a registered rel or an absolute URI extension relation.`)
        }
        const key = `${link.rel} ${link.href}`
        if (!seen.has(key)) {
          seen.add(key)
          config.links.push(link)
        }
      }

      // `/sitemap.md` is not a page twin: without this a catch-all pattern
      // rewrites it under `rawPrefix`. Keyed on the registered link rather than
      // on this module owning the route, so a site serving its own through
      // `discovery.links` gets the exclusion too.
      if (config.links.some(link => link.href === '/sitemap.md') && !config.excludePrefixes.includes('/sitemap.md')) {
        config.excludePrefixes.push('/sitemap.md')
      }

      // `/mcp/` covers the default endpoint, so a server mounted elsewhere
      // (via `mcp.route`, `mcp.servers.*.route`, or `discovery.mcpServerCard`)
      // would otherwise negotiate as a page and rewrite to a 404 raw twin.
      const cardRoute = options.discovery?.mcpServerCard ? mcpEndpointRoute(options.discovery.mcpServerCard.endpoint, config.siteUrl) : undefined
      for (const route of [...mcpToolkitRoutes(nuxt), ...(cardRoute ? [cardRoute] : [])]) {
        if (route !== '/' && !isExcluded(route, config)) {
          config.excludePrefixes.push(`${route}/`)
        }
      }

      /* ----------------------------- route rules ---------------------------- */

      // Only the `Link` header, and only on `/`. `Vary` comes from whatever
      // negotiated the response, the middleware or the Vercel routes: a route
      // rule would also label a prerendered `/` that a CDN host serves as is.
      if (config.linkHeader && config.links.length) {
        nuxt.options.routeRules = defu(nuxt.options.routeRules, {
          '/': { headers: { Link: formatLinkHeader(config.links.map(link => ({ ...link, href: withAppBase(link.href, base) }))) } }
        })
      }

      // A cached response cannot vary on Accept/User-Agent, so request-time
      // negotiation is off there. The CDN rewrites run before the cache.
      collectCachedRoutes(nuxt.options.routeRules)

      /* ---------------------------- runtime config --------------------------- */

      runtimeConfig.agentDiscovery = config
      runtimeConfig.public.agentDiscovery = {
        siteUrl: config.siteUrl,
        siteName: config.siteName,
        rawPrefix,
        // Only the renderable links, the ones the error bodies and the homepage
        // block already list. The rest are anchors and header flags no page can
        // show, and this rides the payload of every page on the site.
        resources: config.links
          .filter((link): link is DiscoveryLink & { title: string } => Boolean(link.title))
          .map(link => ({ href: link.href, rel: link.rel, title: link.title, ...(link.type ? { type: link.type } : {}) }))
      }
    })

    /* ------------------------------ prerender ------------------------------ */

    // The route patterns of every handler the site serves under the raw
    // prefix: module-registered handlers (this module's own excepted) and
    // scanned `server/routes` files in every layer, mapped from their filename
    // the way Nitro maps them (`raw/[...slug].md.get.ts` to `/raw/**:slug.md`).
    // Patterns rather than paths, since a wildcard route has no build-time
    // list of twins; the runtime asks `siteServesRaw()` per path.
    const rawSegments = rawPrefix.split('/').filter(Boolean)
    const coversRawPrefix = (pattern: string): boolean => {
      const segments: string[] = []
      for (const segment of pattern.split('/').filter(Boolean)) {
        if (/[:*]/.test(segment)) {
          break
        }
        segments.push(segment)
      }
      return segments.slice(0, rawSegments.length).every((segment, index) => segment === rawSegments[index])
    }
    const scannedRawRoutes = (serverDir: string): string[] => {
      const dir = join(serverDir, 'routes', ...rawSegments)
      if (!existsSync(dir)) {
        return []
      }
      const patterns: string[] = []
      for (const file of readdirSync(dir, { recursive: true }) as string[]) {
        if (!/\.(?:js|mjs|cjs|ts|mts|cts|tsx|jsx)$/.test(file) || !statSync(join(dir, file)).isFile()) {
          continue
        }
        let route = file
          .replace(/\\/g, '/')
          .replace(/\.[a-z]+$/i, '')
          .replace(/\(([^(/]+)\)\//g, '')
          .replace(/\[\.{3}\]/g, '**')
          .replace(/\[\.{3}(\w+)\]/g, '**:$1')
          .replace(/\[([^/\]]+)\]/g, ':$1')
        const suffix = route.match(/(\.(?<method>connect|delete|get|head|options|patch|post|put|trace))?(\.(?<env>dev|prod|prerender))?$/)
        if (suffix?.index !== undefined && suffix[0]) {
          route = route.slice(0, suffix.index)
        }
        // No GET means no twin, and a `.dev` handler is not in the build.
        const method = suffix?.groups?.method
        if ((method && method !== 'get' && method !== 'head') || suffix?.groups?.env === 'dev') {
          continue
        }
        route = route.replace(/\/index$/, '')
        patterns.push(withoutTrailingSlash(`${rawPrefix}/${route}`))
      }
      return patterns
    }
    const siteRawRoutes = (): string[] => {
      const patterns = new Set<string>()
      for (const handler of nuxt.options.serverHandlers) {
        // Kit records the method uppercase on Nitro 3.
        const method = handler.method?.toLowerCase()
        const answersGet = !method || method === 'get' || method === 'head'
        if (handler.handler !== rawHandler && handler.route && answersGet && coversRawPrefix(handler.route)) {
          patterns.add(handler.route)
        }
      }
      const layers = nuxt.options._layers || []
      const serverDirs = new Set([
        (nuxt.options as { serverDir?: string }).serverDir || join(nuxt.options.srcDir, 'server'),
        ...layers.map(layer => layer.config?.serverDir || join(layer.cwd, 'server'))
      ])
      for (const serverDir of serverDirs) {
        for (const pattern of scannedRawRoutes(serverDir)) {
          patterns.add(pattern)
        }
      }
      return [...patterns]
    }

    // Behind a server only the built-in source prerenders; a custom adapter
    // reads content at request time. A static build has no server, so
    // everything advertised is prerendered whatever the source. At
    // `modules:done` so handlers registered by later modules are visible: a
    // twin the site serves itself must not be frozen at build.
    // Twins queued for exact patterns stay build errors when they 404, since
    // the site named them.
    const queuedRawRoutes = new Set<string>()
    nuxt.hook('modules:done', () => {
      config.ownRawRoutes = siteRawRoutes()

      if (sourcePath && (builtinContentSource || staticBuild)) {
        for (const route of routes) {
          if (!route.path.includes('*')) {
            const raw = rawDestination(config, route, route.path)
            if (!siteServesRaw(config, raw)) {
              addPrerenderRoutes(raw)
              // A detected locale root may have no landing document, and its
              // twin then answers a 404 the site never asked to be written.
              if (!detectedRoutes.has(route.path)) {
                queuedRawRoutes.add(raw)
              }
            }
          }
        }
        // A locale root a pattern covers has no exact entry of its own, and its
        // twin is a homepage all the same: queued like `/raw/index.md` rather
        // than left to whether the site prerenders the landing page, and never
        // a build error, since the site named neither.
        for (const homepage of config.homepages || []) {
          const route = detectedRoutes.has(homepage) ? undefined : matchRoute(routes, homepage)
          if (route) {
            const raw = rawDestination(config, route, homepage)
            if (!siteServesRaw(config, raw)) {
              addPrerenderRoutes(raw)
            }
          }
        }
        if (options.sitemap?.markdown) {
          addPrerenderRoutes('/sitemap.md')
        }
      }
    })

    /* ------------------------------- presets ------------------------------- */

    if (negotiates) {
      // Rules another module added in `nitro:config` exist only in Nitro's
      // table, and the runtime config was deep-cloned at `createNitro`, so
      // sync the copy rollup stringifies later.
      nuxt.hook('nitro:build:before', (nitro) => {
        collectCachedRoutes(nitro.options.routeRules)
        const runtime = nitro.options.runtimeConfig.agentDiscovery as NegotiationConfig | undefined
        if (runtime) {
          runtime.cachedRoutes = [...config.cachedRoutes]
          // Set by the preset at `nitro:init`, after the clone.
          if (config.cdnRoutes) {
            runtime.cdnRoutes = true
          }
        }
      })
      nuxt.hook('nitro:init', (nitro) => {
        // The preset collects once more when it emits its table, late enough
        // to see an inline `defineRouteRules({ isr })`.
        setupVercelPreset(nitro, config, collectCachedRoutes)

        // Every queued twin passes here before Nitro writes it. One the site
        // serves itself is never frozen. One that answered a redirect or a 404
        // is dropped rather than written or reported, except the twins queued
        // for exact patterns, which the site named.
        nitro.hooks.hook('prerender:generate', (route) => {
          if (!isRawPath(config, route.route)) {
            return
          }
          if (siteServesRaw(config, route.route)) {
            route.skip = true
            route.error = undefined
            return
          }
          if (route.error) {
            // Nitro 3 names it `status`.
            const status = route.error.statusCode ?? (route.error as { status?: number }).status
            if (status === 404 && !queuedRawRoutes.has(route.route)) {
              route.skip = true
              route.error = undefined
            }
            return
          }
          if (!route.contentType?.includes('markdown')) {
            route.skip = true
          }
        })
      })
    }
  }
})
