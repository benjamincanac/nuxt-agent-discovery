import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { nuxtCtx } from '@nuxt/kit'
import { defu } from 'defu'
import module from '../../src/module'
import { AGENT_USER_AGENTS, EXCLUDE_PREFIXES } from '../../src/defaults'
import { vercelMarkdownRoutes } from '../../src/presets/vercel'
import { prerenderTwin } from '../../src/runtime/shared/negotiation'
import type { ModuleOptions } from '../../src/module'
import type { AgentResource, NegotiationConfig } from '../../src/runtime/shared/types'

const rootDir = fileURLToPath(new URL('../fixtures/custom-source', import.meta.url))

/** The hooks the module calls, without pulling `hookable` in. */
function createHooks() {
  const registry = new Map<string, ((...args: never[]) => unknown)[]>()
  return {
    hook(name: string, callback: (...args: never[]) => unknown) {
      const listeners = registry.get(name) || []
      listeners.push(callback)
      registry.set(name, listeners)
    },
    async callHook(name: string, ...args: never[]) {
      for (const callback of registry.get(name) || []) {
        await callback(...args)
      }
    },
    addHooks() {}
  }
}

/**
 * Enough of a Nuxt instance for `setup()` to run end to end. `_installedModules`
 * carries `@nuxt/content` so the source resolves and the `/sitemap.md` handler
 * is registered, which is the branch that mutates `excludePrefixes`.
 */
function createNuxt(routeRules: Record<string, unknown> = {}) {
  const hooks = createHooks()
  return {
    _version: '4.5.2',
    hooks,
    hook: hooks.hook,
    callHook: hooks.callHook,
    options: {
      rootDir,
      srcDir: rootDir,
      buildDir: `${rootDir}/.nuxt`,
      dir: {},
      // `resolvePath()` reads these when the site points `source` at a file.
      extensions: ['.js', '.mjs', '.ts'],
      modulesDir: [fileURLToPath(new URL('../../node_modules', import.meta.url))],
      modules: [],
      _installedModules: [{ meta: { name: '@nuxt/content' } }] as { meta: { name: string, version?: string } }[],
      _requiredModules: {},
      experimental: {},
      build: { templates: [] },
      nitro: {} as { plugins?: string[], alias?: Record<string, string>, static?: boolean },
      alias: {} as Record<string, string>,
      serverHandlers: [] as { route?: string, handler: string, method?: string }[],
      routeRules,
      runtimeConfig: { public: {} } as Record<string, unknown> & { public: Record<string, unknown> }
    }
  }
}

type FakeNuxt = ReturnType<typeof createNuxt>

/**
 * One full module setup. `installLate` runs between `setup()` and
 * `modules:done`, which is where Nuxt installs a module's declarative
 * `moduleDependencies`. `nuxtOptions` is config another module owns, `llms` and
 * `nitro.static` above all, which a site writes in `nuxt.config` and `setup()`
 * reads back off `nuxt.options`.
 */
async function runModule(options: Partial<ModuleOptions> = {}, routeRules: Record<string, unknown> = {}, installLate?: (nuxt: FakeNuxt) => void, preInstall?: (nuxt: FakeNuxt) => void, nuxtOptions: Record<string, unknown> = {}): Promise<FakeNuxt> {
  const nuxt = createNuxt(routeRules)
  // Merged, not assigned: replacing `nitro` or `modules` wholesale would drop
  // whatever else the fixture puts there.
  Object.assign(nuxt.options, defu(nuxtOptions, nuxt.options))
  // Stands in for a module listed before this one: its hooks register first.
  preInstall?.(nuxt)
  // `set`, not `callAsync`: unctx only restores an async context in code the
  // Nuxt transform has processed, and this file is plain vitest.
  nuxtCtx.set(nuxt as never, true)
  try {
    await (module as unknown as (options: Partial<ModuleOptions>, nuxt: unknown) => Promise<unknown>)(options, nuxt)
    installLate?.(nuxt)
    await nuxt.hooks.callHook('modules:done' as never)
  } finally {
    nuxtCtx.unset()
  }
  return nuxt
}

/** The same, resolved through to the config the runtime reads. */
async function setupModule(options: Partial<ModuleOptions> = {}, routeRules: Record<string, unknown> = {}): Promise<NegotiationConfig> {
  const nuxt = await runModule(options, routeRules)
  return nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig
}

describe('module setup: notAcceptable', () => {
  // Off unless asked for. The strictly correct 406 breaks any client sending a
  // narrow `Accept` it did not mean, so a site has to opt into it.
  it('is off by default and carried into the runtime config when set', async () => {
    expect((await setupModule()).notAcceptable).toBe(false)
    expect((await setupModule({ notAcceptable: true })).notAcceptable).toBe(true)
  })
})

describe('module setup: skills', () => {
  // A fixture of its own: reaching into the `basic` e2e skills would tie these
  // exact lists to a directory another suite is free to grow.
  const dir = '../unit-skills/skills'

  const queued = [
    '/.well-known/skills/index.json',
    '/.well-known/skills/writing/SKILL.md',
    '/.well-known/skills/writing/references/style.md'
  ]

  function setupSkills(nuxtOptions: Record<string, unknown> = {}): Promise<FakeNuxt> {
    return runModule({ skills: { dir } }, {}, undefined, undefined, nuxtOptions)
  }

  async function prerendered(nuxt: FakeNuxt): Promise<string[]> {
    const routes = new Set<string>()
    await nuxt.hooks.callHook('prerender:routes' as never, { routes } as never)
    return [...routes].filter(route => route.startsWith('/.well-known/skills'))
  }

  it('prerenders the index and every skill file by default', async () => {
    expect(await prerendered(await setupSkills())).toEqual(queued)
  })

  it('prerenders when `llms` carries no `prerender`, and when it is on', async () => {
    expect(await prerendered(await setupSkills({ llms: {} }))).toEqual(queued)
    expect(await prerendered(await setupSkills({ llms: { prerender: true } }))).toEqual(queued)
  })

  it('queues nothing when `llms.prerender` is off, and still serves and advertises the skills', async () => {
    const nuxt = await setupSkills({ llms: { prerender: false } })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

    expect(await prerendered(nuxt)).toEqual([])
    expect(nuxt.options.serverHandlers.map(handler => handler.route)).toEqual(
      expect.arrayContaining(['/.well-known/skills/index.json', '/.well-known/skills/**'])
    )
    expect((nuxt.options.runtimeConfig.agentDiscoverySkills as { skills: { name: string }[] }).skills.map(skill => skill.name))
      .toEqual(['writing'])
    expect(config.links.map(link => link.href)).toEqual(
      expect.arrayContaining(['/.well-known/skills/index.json', '/.well-known/skills/writing/SKILL.md'])
    )
  })

  // `nuxt-llms` merges its inline module options over the config key, so a site
  // configuring it there leaves `nuxt.options.llms` unwritten and the config key
  // alone answers for a configuration nobody set.
  it('reads `prerender` off the inline `nuxt-llms` module options', async () => {
    expect(await prerendered(await setupSkills({ modules: [['nuxt-llms', { prerender: false }]] }))).toEqual([])
  })

  // `nuxt-llms` merges its inline options over the config key, so a site
  // setting both gets the answer that module acts on, not the other one.
  it('lets the inline module options win over the `llms` config key', async () => {
    expect(await prerendered(await setupSkills({ modules: [['nuxt-llms', { prerender: true }]], llms: { prerender: false } }))).toEqual(queued)
    expect(await prerendered(await setupSkills({ modules: [['nuxt-llms', { prerender: false }]], llms: { prerender: true } }))).toEqual([])
  })

  // A static build has no server to answer the routes the links keep
  // advertising, so the option cannot take the files out of the output.
  it('prerenders on a static build whatever `llms.prerender` says', async () => {
    expect(await prerendered(await setupSkills({ llms: { prerender: false }, nitro: { static: true } }))).toEqual(queued)
    expect(await prerendered(await setupSkills({ llms: { prerender: false }, _generate: true }))).toEqual(queued)
  })

  // The option is only settled once every module has installed: a theme listed
  // after this one still gets to set it.
  it('reads the option after every module has installed', async () => {
    const nuxt = await runModule({ skills: { dir } }, {}, (nuxt) => {
      (nuxt.options as { llms?: unknown }).llms = { prerender: false }
    })
    expect(await prerendered(nuxt)).toEqual([])
  })
})

describe('module setup: shared defaults', () => {
  it('never mutates the module-level defaults, however many instances run', async () => {
    const first = await setupModule()
    const second = await setupModule()

    // `/sitemap.md` is pushed onto the negotiation config once per instance.
    // Before the copy it landed on `EXCLUDE_PREFIXES` itself, so the second
    // Nuxt instance in the same process started from a polluted default.
    expect(EXCLUDE_PREFIXES).toEqual(['/_', '/api/', '/mcp/', '/.well-known/'])
    expect(EXCLUDE_PREFIXES).toHaveLength(4)

    for (const config of [first, second]) {
      expect(config.excludePrefixes).toEqual(['/_', '/api/', '/mcp/', '/.well-known/', '/sitemap.md'])
    }
    expect(first.excludePrefixes).not.toBe(second.excludePrefixes)
  })

  it('does not leak a site-specific exclusion into the next instance', async () => {
    const configured = await setupModule({ excludePrefixes: { extend: ['/openapi.json'] } })
    const plain = await setupModule()

    expect(configured.excludePrefixes).toContain('/openapi.json')
    // Exactly the defaults, so a second `/sitemap.md` cannot creep in either.
    expect(plain.excludePrefixes).toEqual([...EXCLUDE_PREFIXES, '/sitemap.md'])
  })

  it('appends what a site extends instead of concatenating the defaults twice', async () => {
    const config = await setupModule({ excludePrefixes: { extend: ['/api/', '/openapi.json'] } })

    // `/api/` is already a default. The whole default list used to be appended
    // to the site's, which doubled every alternative of the generated CDN
    // lookahead and left a site no way to drop one.
    expect(config.excludePrefixes).toEqual([...EXCLUDE_PREFIXES, '/openapi.json', '/sitemap.md'])
  })

  it('drops the defaults entirely for a `replace` list', async () => {
    const config = await setupModule({ excludePrefixes: { replace: ['/_'] } })

    expect(config.excludePrefixes).toEqual(['/_', '/sitemap.md'])
  })

  it('copies a `userAgents.replace` list rather than working on the site\'s array', async () => {
    const replace = ['ClaudeBot', 'GPTBot']
    const config = await setupModule({ userAgents: { replace } })

    expect(config.userAgents).toEqual(replace)
    expect(config.userAgents).not.toBe(replace)
  })

  it('leaves the default user agent list alone when a site extends it', async () => {
    const before = [...AGENT_USER_AGENTS]
    const config = await setupModule({ userAgents: { extend: ['MyBot'] } })

    expect(config.userAgents).toEqual([...before, 'MyBot'])
    expect(AGENT_USER_AGENTS).toEqual(before)
  })
})

describe('module setup: cached routes', () => {
  // The `routes` a site lists page patterns with, plus the ISR rules a Vercel
  // site puts on the documents it generates.
  const routes = ['/', '/tools', '/tools/**', '/compare', '/compare/**']
  const routeRules = {
    '/llms.txt': { isr: 3600 },
    '/llms-full.txt': { isr: 3600 },
    '/sitemap.xml': { isr: 3600 },
    '/tools': { isr: 3600 },
    '/tools/**': { isr: 3600 }
  }

  // Which route-rule shapes Nitro actually turns into a response cache. Pinned
  // because it is otherwise folklore about `deprecateSWR` and
  // `normalizeRouteRules`, and because guessing wrong in either direction is a
  // bug: a missed cache gets a rewrite that poisons it, a false positive costs
  // a redirect where a rewrite would have done.
  it('reads a route rule the way Nitro reads it', async () => {
    const cached = async (rule: Record<string, unknown>) => {
      const config = await setupModule({ routes: ['/docs/**'] }, { '/docs/**': rule })
      return config.cachedRoutes.includes('/docs/**')
    }

    expect(await cached({ isr: 3600 })).toBe(true)
    expect(await cached({ isr: true })).toBe(true)
    expect(await cached({ swr: 60 })).toBe(true)
    expect(await cached({ cache: { maxAge: 60 } })).toBe(true)
    // `deprecateSWR` turns `static` into `isr: !static`, so this really is ISR.
    expect(await cached({ static: false })).toBe(true)

    expect(await cached({ isr: false })).toBe(false)
    expect(await cached({ swr: false })).toBe(false)
    expect(await cached({ static: true })).toBe(false)
    expect(await cached({ prerender: true })).toBe(false)
    // An opt-out, which `'cache' in rule` used to read as a cache.
    expect(await cached({ cache: false })).toBe(false)
    // The Vercel builder skips a falsy `isr` outright, and `normalizeRouteRules`
    // only configures a cache for a truthy `swr`, so neither is one.
    expect(await cached({ isr: 0 })).toBe(false)
    expect(await cached({ swr: 0 })).toBe(false)
  })

  // A rule added inside a `nitro:config` hook only ever lands on Nitro's own
  // table: `createNitro` builds a fresh object, so `nuxt.options.routeRules`
  // never sees it. Missing it emits a URL-preserving rewrite onto a route that
  // really is cached, which is the one error in this area that poisons a cache.
  it('picks up a route rule that lands after `modules:done`', async () => {
    const nuxt = await runModule({ routes: ['/', '/**'] }, { '/tools': { isr: 3600 } })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

    expect(config.cachedRoutes).toEqual(['/tools'])

    // The runtime config Nitro carries is a deep clone taken at `createNitro`,
    // so the pass has to sync it as well as the module's own reference.
    const cloned = JSON.parse(JSON.stringify(config)) as NegotiationConfig
    const nitro = {
      options: {
        dev: false,
        preset: 'node-server',
        routeRules: { '/tools': { isr: 3600 }, '/docs/late': { isr: 60 } },
        runtimeConfig: { agentDiscovery: cloned }
      }
    }
    await nuxt.hooks.callHook('nitro:build:before' as never, nitro as never)

    expect(config.cachedRoutes).toEqual(['/tools', '/docs/late'])
    expect(cloned.cachedRoutes).toEqual(['/tools', '/docs/late'])
  })

  it('drops a rule a later snapshot flipped back to uncached', async () => {
    // Each snapshot is authoritative: a site or module overriding an earlier
    // `{ isr }` with `{ isr: false }` really uncaches the route, and keeping
    // the stale entry made the CDN 307 a route that serves uncached HTML.
    const nuxt = await runModule({ routes: ['/', '/**'] }, { '/tools': { isr: 3600 } })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

    expect(config.cachedRoutes).toEqual(['/tools'])

    const cloned = JSON.parse(JSON.stringify(config)) as NegotiationConfig
    const nitro = {
      options: {
        dev: false,
        preset: 'node-server',
        routeRules: { '/tools': { isr: false } },
        runtimeConfig: { agentDiscovery: cloned }
      }
    }
    await nuxt.hooks.callHook('nitro:build:before' as never, nitro as never)

    expect(config.cachedRoutes).toEqual([])
    expect(cloned.cachedRoutes).toEqual([])
  })

  // `experimental.inlineRouteRules` applies a page's `defineRouteRules({ isr })`
  // during the Nuxt build, after `nitro:build:before` too. The CDN table is
  // emitted late enough to honour it, and is the half that matters: the
  // rewrite-or-307 decision lives there.
  it('collects an inline rule when the Vercel preset emits its table', async () => {
    const nuxt = await runModule({ routes: ['/', '/**'] })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

    expect(config.cachedRoutes).toEqual([])

    const dir = mkdtempSync(join(tmpdir(), 'agent-discovery-vercel-'))
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ routes: [] }))
    const hooks: Record<string, () => Promise<void>> = {}
    // A distinct clone, the way `createNitro` really hands the runtime config
    // over, so the test can also pin that this pass does not sync it.
    const cloned = JSON.parse(JSON.stringify(config)) as NegotiationConfig
    const nitro = {
      options: {
        dev: false,
        static: false,
        preset: 'vercel',
        output: { dir },
        routeRules: {} as Record<string, unknown>,
        runtimeConfig: { agentDiscovery: cloned }
      },
      hooks: { hook: (name: string, callback: () => Promise<void>) => { hooks[name] = callback } }
    }
    await nuxt.hooks.callHook('nitro:init' as never, nitro as never)
    // What the inline rule does during the build: Nitro's table only.
    nitro.options.routeRules['/docs/**'] = { isr: 60 }
    await hooks['compiled']!()

    expect(config.cachedRoutes).toEqual(['/docs/**'])
    const written = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as { routes: { status?: number }[] }
    expect(written.routes.some(route => route.status === 307)).toBe(true)
    // The runtime config was inlined before `compiled`, so this pass reaches
    // the CDN table only. Benign: the leftover rewrite lands on `/raw/**.md`,
    // where the middleware never takes its 307 branch.
    expect(cloned.cachedRoutes).toEqual([])
  })

  it('only lists a rule the routes actually negotiate', async () => {
    const config = await setupModule({ routes }, routeRules)

    // `/llms.txt` overlaps `/` under `patternsOverlap`, because everything is
    // under `/`, but no pattern matches it: it is a document, not a page.
    expect(config.cachedRoutes).toEqual(['/tools', '/tools/**'])
  })

  it('never redirects a cached document to a raw twin that does not exist', async () => {
    const config = await setupModule({ routes }, routeRules)
    const locations = vercelMarkdownRoutes(config).map(route => route.headers?.Location || '')

    expect(locations.some(location => location.startsWith('/raw/llms'))).toBe(false)
    expect(locations.some(location => location.startsWith('/raw/sitemap'))).toBe(false)
    expect(locations.filter(Boolean)).toEqual(['/raw/tools.md', '/raw/tools.md', '/raw/tools/$1.md', '/raw/tools/$1.md'])
  })

  it('skips a cache under an excluded segment and keeps one beside it', async () => {
    const config = await setupModule({}, { '/api': { isr: true }, '/mcp/**': { isr: true }, '/mcp-guide/**': { isr: true } })

    expect(config.cachedRoutes).toEqual(['/mcp-guide/**'])
  })

  it('drops a dotted rule under the default catch-all pattern too', async () => {
    // `/**` does match `/llms.txt`, so `matchRoute` alone is not enough: a
    // dotted last segment is an asset, the same rule the runtime applies.
    const config = await setupModule({ routes: ['/', '/**'] }, routeRules)

    expect(config.cachedRoutes).not.toContain('/llms.txt')
    expect(config.cachedRoutes).not.toContain('/sitemap.xml')
    expect(config.cachedRoutes).toEqual(['/tools', '/tools/**'])
  })
})

describe('module setup: companion modules', () => {
  /** What Nuxt does with `@nuxtjs/seo`'s declarative `moduleDependencies`. */
  const installLate = (name: string, version?: string) => (nuxt: FakeNuxt) => {
    nuxt.options._installedModules.push({ meta: { name, ...(version ? { version } : {}) } })
  }

  const robots = { robots: { aiPolicy: true, contentSignal: 'search=yes' } }

  it('serves `/robots.txt` itself when nothing else does', async () => {
    const nuxt = await runModule(robots)

    expect(nuxt.options.runtimeConfig.agentDiscoveryRobots).toEqual({ contentSignal: 'search=yes', disallow: [] })
    expect(nuxt.options.serverHandlers.some(handler => handler.route === '/robots.txt')).toBe(true)
  })

  it('leaves `/robots.txt` to a static file in the public directory', async () => {
    // Nuxt resolves `dir.public` to an absolute path, so it must not be joined onto the root again.
    const publicDir = join(mkdtempSync(join(tmpdir(), 'nad-public-')), 'public')
    mkdirSync(publicDir)
    writeFileSync(join(publicDir, 'robots.txt'), 'User-agent: *\n')
    const nuxt = await runModule(robots, {}, undefined, undefined, { dir: { public: publicDir } })

    expect(nuxt.options.serverHandlers.some(handler => handler.route === '/robots.txt')).toBe(false)
  })

  it('leaves `/robots.txt` to a companion installed after `setup()`', async () => {
    // `@nuxtjs/seo` pulls `@nuxtjs/robots` in through `moduleDependencies`, so
    // it is invisible during this module's `setup()`. Registering a handler
    // then is dead code: the robots module wins the route at runtime, and its
    // `robots.txt` carries none of the agent groups.
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'))

    expect(nuxt.options.runtimeConfig.agentDiscoveryRobots).toBeUndefined()
    expect(nuxt.options.serverHandlers.some(handler => handler.route === '/robots.txt')).toBe(false)
  })

  it('serves `/robots.txt` itself when the companion is installed but disabled', async () => {
    // `@nuxtjs/robots` returns early from its own setup on `enabled: false`,
    // registering no route, so deferring to it would serve nobody the policy.
    const nuxt = await runModule(robots, {}, (nuxt) => {
      installLate('@nuxtjs/robots')(nuxt)
      Object.assign(nuxt.options, { robots: { enabled: false } })
    })

    expect(nuxt.options.serverHandlers.some(handler => handler.route === '/robots.txt')).toBe(true)
  })

  it('extends the user agents before an earlier robots module snapshots them', async () => {
    // `@nuxtjs/robots` listed first registers its `modules:done` before this
    // module's and fires `robots:config` from it, so the groups it builds
    // snapshot the user agents at that moment. The extend hook has to have
    // run by then or an agent added through it never reaches `robots.txt`.
    const groups: { userAgent: string[] }[] = []
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'), (nuxt) => {
      nuxt.hook('modules:done', (async () => {
        await nuxt.hooks.callHook('robots:config' as never, { groups } as never)
      }) as never)
      nuxt.hook('agent-discovery:extend', ((registry: { userAgents: string[], links: { href: string, rel: string, title?: string }[] }) => {
        registry.userAgents.push('MyCorpBot')
        registry.links.push({ href: '/corp.txt', rel: 'describedby', title: 'Corp' })
      }) as never)
    })

    expect(groups.some(group => group.userAgent.includes('MyCorpBot'))).toBe(true)

    // Even fired early, hook links slot in after the module's own.
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig
    const hrefs = config.links.map(link => link.href)
    expect(hrefs.indexOf('/corp.txt')).toBeGreaterThan(hrefs.indexOf('/sitemap.md'))
  })

  it('contributes to `robots:config` whenever that module ends up installed', async () => {
    // Registered in `setup()`, before detection can say either way: the robots
    // module fires this from its own `modules:done`, which runs first when a
    // site lists it first.
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'))
    const config = { groups: [{ userAgent: ['*'], allow: [], disallow: [''], comment: [] }] }
    await nuxt.hooks.callHook('robots:config' as never, config as never)

    expect(config.groups[0]).toMatchObject({ userAgent: ['*'], contentSignal: ['search=yes'] })
    expect(config.groups.map(group => group.userAgent[0])).toContain('ClaudeBot')
  })

  it('carries the configured `Disallow` lines into the generated route', async () => {
    const nuxt = await runModule({ robots: { aiPolicy: true, contentSignal: 'search=yes', disallow: ['/docs/5.x/'] } })

    expect(nuxt.options.runtimeConfig.agentDiscoveryRobots).toEqual({ contentSignal: 'search=yes', disallow: ['/docs/5.x/'] })
  })

  it('contributes the `Disallow` lines to the robots module\'s wildcard group', async () => {
    // Same reason the `Content-Signal` goes through the hook: config written
    // against the generated route must not silently vanish the moment a site
    // adds `@nuxtjs/robots`.
    const nuxt = await runModule({ robots: { aiPolicy: true, contentSignal: 'search=yes', disallow: ['/docs/5.x/', '/admin/'] } }, {}, installLate('@nuxtjs/robots'))
    const config = { groups: [{ userAgent: ['*'], allow: ['/'], disallow: ['/admin/'], comment: [] }] }
    await nuxt.hooks.callHook('robots:config' as never, config as never)

    expect(config.groups[0]!.disallow).toEqual(['/admin/', '/docs/5.x/'])
    // A UA-specific group exempts its agent from the wildcard rules, so the
    // agent groups repeat the site's own `/admin/` but not this module's
    // `disallow` (search stays out of the nightly docs, the named agents are
    // still served them).
    const agents = config.groups.filter(group => !group.userAgent.includes('*'))
    expect(agents.length).toBeGreaterThan(0)
    expect(agents.every(group => group.disallow.join() === '/admin/')).toBe(true)
  })

  it('keeps the site\'s own wildcard rules and the signal in every agent group', async () => {
    // Without them an agent group reopens the cart or the account the site
    // closed: a crawler follows only the most specific group (RFC 9309).
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'))
    const config = { groups: [{ userAgent: ['*'], allow: [], disallow: ['/cart', '/account', ''], comment: [] }] }
    await nuxt.hooks.callHook('robots:config' as never, config as never)

    const claude = config.groups.find(group => group.userAgent[0] === 'ClaudeBot')
    expect(claude).toMatchObject({ allow: ['/'], disallow: ['/cart', '/account'], contentSignal: ['search=yes'] })
  })

  it('keeps the site\'s `Allow` exceptions next to its rules in every agent group', async () => {
    // `Disallow: /docs/` alone would also close what the site reopened.
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'))
    const config = { groups: [{ userAgent: ['*'], allow: ['/docs/public/'], disallow: ['/docs/'], comment: [] }] }
    await nuxt.hooks.callHook('robots:config' as never, config as never)

    const claude = config.groups.find(group => group.userAgent[0] === 'ClaudeBot')
    expect(claude).toMatchObject({ allow: ['/', '/docs/public/'], disallow: ['/docs/'] })
  })

  it('leaves a blanket `Disallow: /` out of the agent groups', async () => {
    // Shutting search engines out is what the AI policy opts the agents back into.
    const nuxt = await runModule(robots, {}, installLate('@nuxtjs/robots'))
    const config = { groups: [{ userAgent: ['*'], allow: [], disallow: ['/'], comment: [] }] }
    await nuxt.hooks.callHook('robots:config' as never, config as never)

    const claude = config.groups.find(group => group.userAgent[0] === 'ClaudeBot')
    expect(claude?.disallow).toEqual([])
  })

  it('excludes the raw twins through the sitemap module\'s own hook', async () => {
    // Not `nuxt.options.sitemap.exclude`: `@nuxtjs/sitemap` reads its options
    // during its own setup, so that only lands when a site happens to list
    // this module first.
    const nuxt = await runModule({}, {}, installLate('@nuxtjs/sitemap'))
    const plugins = nuxt.options.nitro.plugins || []

    expect(plugins.some(plugin => String(plugin).includes('plugins/sitemap'))).toBe(true)
  })

  it('warns instead of registering a dead `/robots.txt` behind another module', async () => {
    const nuxt = await runModule(robots, {}, (nuxt) => {
      nuxt.options.serverHandlers.push({ route: '/robots.txt', handler: '/somewhere/robots.ts' })
    })

    expect(nuxt.options.runtimeConfig.agentDiscoveryRobots).toBeUndefined()
    expect(nuxt.options.serverHandlers.filter(handler => handler.route === '/robots.txt')).toHaveLength(1)
  })

  it('adds no sitemap plugin when that module is not installed', async () => {
    const nuxt = await runModule()

    expect((nuxt.options.nitro.plugins || []).some(plugin => String(plugin).includes('plugins/sitemap'))).toBe(false)
  })

  it('treats a sitemap module installed but disabled as absent', async () => {
    // The same early return as the robots and MCP companions: `enabled: false`
    // leaves the module installed while it serves nothing, so the plugin would
    // filter a sitemap that never builds and the advertised `/sitemap.xml`
    // would 404.
    const enabled = await runModule({}, {}, installLate('@nuxtjs/sitemap'))
    const enabledLinks = (enabled.options.runtimeConfig.agentDiscovery as NegotiationConfig).links

    expect(enabledLinks.some(link => link.href === '/sitemap.xml')).toBe(true)

    const disabled = await runModule({}, {}, (nuxt) => {
      installLate('@nuxtjs/sitemap')(nuxt)
      Object.assign(nuxt.options, { sitemap: { enabled: false } })
    })
    const disabledLinks = (disabled.options.runtimeConfig.agentDiscovery as NegotiationConfig).links

    expect((disabled.options.nitro.plugins || []).some(plugin => String(plugin).includes('plugins/sitemap'))).toBe(false)
    expect(disabledLinks.some(link => link.href === '/sitemap.xml')).toBe(false)
  })

  const mcpCard = { discovery: { mcpServerCard: { endpoint: '/mcp', name: 'Basic' } } }

  it('resolves the MCP definitions for a toolkit installed after `setup()`', async () => {
    // Same `moduleDependencies` timing as the robots case. Deciding during
    // `setup()` left the alias on the stub, so the card went out listing no
    // tools rather than failing, which is the worse of the two.
    const nuxt = await runModule(mcpCard, {}, installLate('@nuxtjs/mcp-toolkit'))

    expect(nuxt.options.nitro.alias?.['#agent-discovery/mcp']).toMatch(/mcp\/definitions$/)
    expect(nuxt.options.alias['#agent-discovery/mcp']).toMatch(/mcp\/definitions$/)
  })

  it('resolves the 1.x MCP definitions adapter when `@nuxtjs/mcp-toolkit` 1.x is active', async () => {
    for (const version of ['1.0.0-beta.2', '1.0.0-beta.6', '1.0.0']) {
      const nuxt = await runModule(mcpCard, {}, installLate('@nuxtjs/mcp-toolkit', version))

      expect(nuxt.options.nitro.alias?.['#agent-discovery/mcp']).toMatch(/mcp\/definitions-v1$/)
      expect(nuxt.options.alias['#agent-discovery/mcp']).toMatch(/mcp\/definitions-v1$/)
    }
  })

  it('keeps the 0.x MCP definitions adapter when `@nuxtjs/mcp-toolkit` 0.x is active', async () => {
    const nuxt = await runModule(mcpCard, {}, installLate('@nuxtjs/mcp-toolkit', '0.24.5'))

    expect(nuxt.options.nitro.alias?.['#agent-discovery/mcp']).toMatch(/mcp\/definitions$/)
    expect(nuxt.options.alias['#agent-discovery/mcp']).toMatch(/mcp\/definitions$/)
  })

  it('keeps the MCP stub when `discovery.mcpServerCard` is disabled', async () => {
    // A site using `@nuxtjs/mcp-toolkit` without the legacy server card (for
    // instance with the toolkit's own SEP-2127 discovery) never imports the
    // toolkit through `#agent-discovery/mcp`.
    const withoutOption = await runModule({}, {}, installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6'))
    const disabledCard = await runModule({ discovery: { mcpServerCard: false } }, {}, installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6'))

    expect(withoutOption.options.nitro.alias?.['#agent-discovery/mcp']).toContain('mcp/none')
    expect(withoutOption.options.alias['#agent-discovery/mcp']).toContain('mcp/none')
    expect(disabledCard.options.nitro.alias?.['#agent-discovery/mcp']).toContain('mcp/none')
    expect(disabledCard.options.alias['#agent-discovery/mcp']).toContain('mcp/none')
  })

  it('keeps the MCP stub when the toolkit is not installed', async () => {
    const nuxt = await runModule(mcpCard)

    expect(nuxt.options.nitro.alias?.['#agent-discovery/mcp']).toContain('mcp/none')
  })

  it('merges the default excluded MCP group into the card config', async () => {
    // `excludeGroups` extends the `admin` default rather than replacing it: a
    // site naming its own private group should not silently start publishing
    // its admin tools.
    const nuxt = await runModule({ discovery: { mcpServerCard: { endpoint: '/mcp', name: 'Basic', excludeGroups: ['internal'] } } })

    expect((nuxt.options.runtimeConfig.agentDiscoveryMcp as { excludeGroups?: string[] }).excludeGroups).toEqual(['admin', 'internal'])
  })

  it('keeps the MCP stub when the toolkit is installed but disabled', async () => {
    // It registers none of the virtual modules the definitions re-export
    // imports in that state, so aliasing them would fail the Nitro build.
    const nuxt = await runModule(mcpCard, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit')(nuxt)
      Object.assign(nuxt.options, { mcp: { enabled: false } })
    })

    expect(nuxt.options.nitro.alias?.['#agent-discovery/mcp']).toContain('mcp/none')
  })

  it('auto-excludes custom MCP routes from markdown negotiation', async () => {
    const customSingle = await runModule({}, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6')(nuxt)
      Object.assign(nuxt.options, { mcp: { route: '/ai' } })
    })
    const singleConfig = customSingle.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(singleConfig.excludePrefixes).toContain('/ai/')

    const multiServer = await runModule({}, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6')(nuxt)
      Object.assign(nuxt.options, {
        mcp: {
          servers: {
            default: {},
            docs: { route: '/docs-mcp' }
          }
        }
      })
    })
    const multiConfig = multiServer.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(multiConfig.excludePrefixes).toContain('/docs-mcp/')
    // `/mcp/` already covers the default server without duplicating it.
    expect(multiConfig.excludePrefixes.filter(prefix => prefix === '/mcp/')).toHaveLength(1)

    const cardOnly = await runModule({
      discovery: { mcpServerCard: { endpoint: '/custom-mcp', name: 'Custom' } }
    })
    const cardConfig = cardOnly.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(cardConfig.excludePrefixes).toContain('/custom-mcp/')

    const disabled = await runModule({}, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6')(nuxt)
      Object.assign(nuxt.options, { mcp: { enabled: false, route: '/ai' } })
    })
    const disabledConfig = disabled.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(disabledConfig.excludePrefixes).not.toContain('/ai/')

    // Inline module options never reach `nuxt.options.mcp`.
    const disabledInline = await runModule(mcpCard, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6')(nuxt)
      Object.assign(nuxt.options, { modules: [['@nuxtjs/mcp-toolkit', { enabled: false, route: '/docs' }]] })
    })
    const disabledInlineConfig = disabledInline.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(disabledInlineConfig.excludePrefixes).not.toContain('/docs/')
    expect(disabledInline.options.nitro.alias?.['#agent-discovery/mcp']).toContain('mcp/none')

    const externalCard = await runModule({
      discovery: { mcpServerCard: { endpoint: 'https://mcp.example.com/ai', name: 'External' } }
    })
    const externalConfig = externalCard.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(externalConfig.excludePrefixes).not.toContain('/ai/')

    const sameOriginCard = await runModule({
      siteUrl: 'https://example.com',
      discovery: { mcpServerCard: { endpoint: 'https://example.com/custom-mcp', name: 'Custom' } }
    })
    const sameOriginConfig = sameOriginCard.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(sameOriginConfig.excludePrefixes).toContain('/custom-mcp/')
  })

  it('hands the server card the routes the toolkit mounts', async () => {
    const nuxt = await runModule(mcpCard, {}, (nuxt) => {
      installLate('@nuxtjs/mcp-toolkit', '1.0.0-beta.6')(nuxt)
      Object.assign(nuxt.options, { mcp: { route: '/ai', servers: { default: {}, docs: {}, admin: { route: 'admin-mcp/' } } } })
    })

    expect((nuxt.options.runtimeConfig.agentDiscoveryMcp as { toolkitRoutes?: string[] }).toolkitRoutes).toEqual(['/ai', '/ai/docs', '/admin-mcp'])
  })
})

describe('module setup: i18n homepages', () => {
  // On a site running `@nuxtjs/i18n` the landing documents live at the locale
  // roots and `/` only redirects, so `/raw/en.md` is the homepage agents are
  // actually sent to. Detected at `modules:done` like the other companions,
  // off the module's own config key.
  const i18n = (options: Record<string, unknown>) => (nuxt: FakeNuxt) => {
    nuxt.options._installedModules.push({ meta: { name: '@nuxtjs/i18n' } })
    Object.assign(nuxt.options, { i18n: options })
  }
  const locales = [{ code: 'en', name: 'English' }, 'fr']
  const resolved = (nuxt: FakeNuxt) => nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

  it('appends the locale roots as exact routes and wraps them as homepages', async () => {
    const config = resolved(await runModule({ routes: ['/', '/*/docs/**'] }, {}, i18n({ locales, defaultLocale: 'en', strategy: 'prefix' })))

    expect(config.routes.map(route => route.path)).toEqual(['/', '/*/docs/**', '/en', '/fr'])
    expect(config.homepages).toEqual(['/en', '/fr'])
  })

  it('leaves a locale root a pattern already covers to that pattern', async () => {
    // The default `/**` negotiates `/en` already; a second entry would only pad
    // the CDN table. The twin still gets the block through `homepages`, and is
    // still queued for prerender like `/raw/index.md` rather than left to
    // whether the site prerenders `/en` itself.
    const nuxt = await runModule({}, {}, i18n({ locales, strategy: 'prefix' }))
    const config = resolved(nuxt)

    expect(config.routes.map(route => route.path)).toEqual(['/', '/**'])
    expect(config.homepages).toEqual(['/en', '/fr'])

    const ctx = { routes: new Set<string>() }
    await nuxt.hooks.callHook('prerender:routes' as never, ctx as never)
    expect(ctx.routes).toContain('/raw/index.md')
    expect(ctx.routes).toContain('/raw/en.md')
    expect(ctx.routes).toContain('/raw/fr.md')
  })

  it('leaves a covered locale twin the site serves itself alone', async () => {
    const nuxt = await runModule({}, {}, (nuxt) => {
      i18n({ locales, strategy: 'prefix' })(nuxt)
      nuxt.options.serverHandlers.push({ route: '/raw/fr.md', handler: '/site/server/raw-fr.ts' })
    })
    const ctx = { routes: new Set<string>() }
    await nuxt.hooks.callHook('prerender:routes' as never, ctx as never)

    expect(ctx.routes).toContain('/raw/en.md')
    expect(ctx.routes).not.toContain('/raw/fr.md')
  })

  it('skips the default locale under `prefix_except_default`, where it lives at `/`', async () => {
    // That module's own default, so an unset strategy reads the same way.
    for (const strategy of ['prefix_except_default', undefined]) {
      const config = resolved(await runModule({}, {}, i18n({ locales, defaultLocale: 'en', strategy })))
      expect(config.homepages, String(strategy)).toEqual(['/fr'])
    }
  })

  it('keeps the default locale under `prefix_and_default`, where both roots serve it', async () => {
    const config = resolved(await runModule({}, {}, i18n({ locales, defaultLocale: 'en', strategy: 'prefix_and_default' })))

    expect(config.homepages).toEqual(['/en', '/fr'])
  })

  it('detects nothing without prefixes, without locales, or across domains', async () => {
    for (const options of [
      { locales, strategy: 'no_prefix' },
      { locales: [], strategy: 'prefix' },
      { strategy: 'prefix' },
      { locales, strategy: 'prefix', differentDomains: true }
    ]) {
      const config = resolved(await runModule({}, {}, i18n(options)))
      expect(config.homepages, JSON.stringify(options)).toBeUndefined()
      expect(config.routes.map(route => route.path)).toEqual(['/', '/**'])
    }
  })

  it('ignores an `i18n` key with no module behind it', async () => {
    const config = resolved(await runModule({}, {}, (nuxt) => {
      Object.assign(nuxt.options, { i18n: { locales, strategy: 'prefix' } })
    }))

    expect(config.homepages).toBeUndefined()
  })

  it('prerenders the locale twins without making a missing landing a build error', async () => {
    // Detected rather than named by the site, whether appended as an exact
    // route or covered by a pattern: a locale with docs but no landing document
    // answers 404 on its twin, skipped the way a Vue page's twin is. The root
    // twin the site did name keeps failing the build.
    type Route = { route: string, contentType?: string, error?: Error & { statusCode: number, statusMessage: string }, skip?: boolean }
    const failed = () => Object.assign(new Error('[404]'), { statusCode: 404, statusMessage: '' })

    for (const routes of [['/', '/*/docs/**'], ['/', '/**']]) {
      const nuxt = await runModule({ routes }, {}, i18n({ locales, strategy: 'prefix' }))
      const ctx = { routes: new Set<string>() }
      await nuxt.hooks.callHook('prerender:routes' as never, ctx as never)
      expect(ctx.routes).toContain('/raw/en.md')
      expect(ctx.routes).toContain('/raw/fr.md')

      const hooks: Record<string, (route: Route) => void> = {}
      const nitro = {
        options: { dev: false, static: false, preset: 'node-server', routeRules: {}, runtimeConfig: { agentDiscovery: {} } },
        hooks: { hook: (name: string, callback: (route: Route) => void) => { hooks[name] = callback } }
      }
      await nuxt.hooks.callHook('nitro:init' as never, nitro as never)

      const missing: Route = { route: '/raw/fr.md', contentType: 'text/markdown; charset=utf-8', error: failed() }
      hooks['prerender:generate']!(missing)
      expect(missing.skip, routes.join(' ')).toBe(true)
      expect(missing.error).toBeUndefined()

      const root: Route = { route: '/raw/index.md', contentType: 'text/markdown; charset=utf-8', error: failed() }
      hooks['prerender:generate']!(root)
      expect(root.skip).toBeUndefined()
      expect(root.error?.statusCode).toBe(404)
    }
  })
})

describe('module setup: inline error rendering', () => {
  const hasPlugin = (nuxt: FakeNuxt) => (nuxt.options.nitro.plugins || []).some(plugin => String(plugin).includes('plugins/inline-errors'))

  it('rewrites the error pages the renderer answers itself only when it does', async () => {
    expect(hasPlugin(await runModule({}, {}, undefined, undefined, { experimental: { inlineErrorRendering: true } }))).toBe(true)
    expect(hasPlugin(await runModule())).toBe(false)
  })

  it('leaves them alone with markdown errors off', async () => {
    expect(hasPlugin(await runModule({ errors: false }, {}, undefined, undefined, { experimental: { inlineErrorRendering: true } }))).toBe(false)
  })
})

describe('module setup: error handler ordering', () => {
  /** What `nitro:config` collected, resolved the way `resolveErrorOptions` does. */
  const resolveNitro = (nitroConfig: { errorHandler?: string | string[] }) => ({
    options: {
      // Read by the Vercel preset's own `nitro:init` hook, which fires too.
      dev: false,
      static: false,
      preset: 'node-server',
      errorHandler: [
        ...(nitroConfig.errorHandler ? [nitroConfig.errorHandler].flat() : []),
        '/nitropack/runtime/internal/error/prod'
      ]
    },
    hooks: { hook: () => {} }
  })

  it('prepends the markdown handler ahead of an existing one', async () => {
    const nuxt = await runModule()
    const nitroConfig: { errorHandler?: string | string[] } = { errorHandler: '/site/error-handler' }
    await nuxt.hooks.callHook('nitro:config' as never, nitroConfig as never)

    expect([nitroConfig.errorHandler].flat()[0]).toContain('runtime/server/error')
  })

  it('stays first past a later module that also prepends', async () => {
    // evlog does exactly this: registered after this module, its
    // `nitro:config` hook runs later and prepends a handler that serializes
    // agent errors as JSON and ends the response, so the markdown 404 bodies
    // never fired unless the site reordered `modules`. The final order is
    // enforced on the resolved options, after every hook has run.
    const nuxt = await runModule({}, {}, (nuxt) => {
      nuxt.hook('nitro:config', ((nitroConfig: { errorHandler?: string | string[] }) => {
        nitroConfig.errorHandler = ['/site/evlog-error-handler', ...(nitroConfig.errorHandler ? [nitroConfig.errorHandler].flat() : [])]
      }) as never)
    })
    const nitroConfig: { errorHandler?: string | string[] } = {}
    await nuxt.hooks.callHook('nitro:config' as never, nitroConfig as never)

    const nitro = resolveNitro(nitroConfig)
    await nuxt.hooks.callHook('nitro:init' as never, nitro as never)

    expect(nitro.options.errorHandler[0]).toContain('runtime/server/error')
    expect(nitro.options.errorHandler).toContain('/site/evlog-error-handler')
    // Nitro's own resolver appends the builtin last, and it has to stay there.
    expect(nitro.options.errorHandler.at(-1)).toBe('/nitropack/runtime/internal/error/prod')
  })

  it('leaves the chain alone with `errors` off', async () => {
    const nuxt = await runModule({ errors: false })
    const nitroConfig: { errorHandler?: string | string[] } = { errorHandler: '/site/error-handler' }
    await nuxt.hooks.callHook('nitro:config' as never, nitroConfig as never)

    const nitro = resolveNitro(nitroConfig)
    await nuxt.hooks.callHook('nitro:init' as never, nitro as never)

    expect(nitro.options.errorHandler).toEqual(['/site/error-handler', '/nitropack/runtime/internal/error/prod'])
  })
})

describe('module setup: routes', () => {
  it('refuses a raw destination outside the raw prefix', async () => {
    // The middleware would proxy `/about` to `/about.md`, which negotiates
    // straight back into the middleware, forever.
    await expect(runModule({ routes: [{ path: '/about', raw: '/about.md' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('refuses a raw destination whose query string hides the fixpoint', async () => {
    // The middleware forwards the query, but the inner request negotiates on
    // the pathname alone, so `/about.md?variant=1` re-enters as `/about.md`.
    await expect(runModule({ routes: [{ path: '/about', raw: '/about.md?variant=1' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('refuses a raw destination whose trailing slash hides the fixpoint', async () => {
    // `normalizePathname` folds `/about.md/` into `/about.md` on the inner
    // request, so the trailing slash loops all the same.
    await expect(runModule({ routes: [{ path: '/about', raw: '/about.md/' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('refuses a raw cycle through another route', async () => {
    // `/a` proxies to `/b.md`, which negotiates through `/b` back to `/a.md`,
    // forever, and neither hop is a one-step fixpoint.
    await expect(runModule({ routes: [{ path: '/a', raw: '/b.md' }, { path: '/b', raw: '/a.md' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('refuses a raw destination a dotted directory hides', async () => {
    // `/docs/3.x/` is a page, so the middleware fetching it negotiates again.
    await expect(runModule({ source: false, routes: [{ path: '/docs/3.x', raw: '/docs/3.x/' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('refuses a raw destination without an extension', async () => {
    // `/x` negotiates markdown for itself: the middleware fetches `/x` from
    // `/x`, forever. The `.md` spelling is not what loops, the negotiation is.
    await expect(runModule({ routes: [{ path: '/x', raw: '/x' }] }))
      .rejects.toThrow('negotiates back to itself')
  })

  it('accepts a root served from `/index.md`', async () => {
    // `/index.md` is the root's twin URL, but here it is the destination too:
    // the middleware proxies `/` there and the request goes no further.
    const config = await setupModule({ routes: [{ path: '/', raw: '/index.md' }, '/docs/**'] })

    expect(config.routes[0]).toEqual({ path: '/', raw: '/index.md' })
  })

  it('accepts a chain that terminates', async () => {
    // `/a.md` negotiates through `/a`, whose own destination sits under the
    // raw prefix: one extra hop, then done.
    const config = await setupModule({ routes: [{ path: '/a', raw: '/raw/a.md' }, { path: '/b', raw: '/a.md' }] })

    expect(config.routes[1]).toEqual({ path: '/b', raw: '/a.md' })
  })

  it('accepts a raw destination under an excluded prefix', async () => {
    // `isExcluded` runs before the `.md` branch in `negotiatedRawPath`, so an
    // excluded destination never negotiates and cannot loop. A site serving
    // its own markdown there worked before the validation and keeps working.
    const config = await setupModule({
      routes: [{ path: '/docs/x', raw: '/docs/x.md' }, '/**'],
      excludePrefixes: { extend: ['/docs/x.md'] }
    })

    expect(config.routes[0]).toEqual({ path: '/docs/x', raw: '/docs/x.md' })
  })

  it('ignores a raw destination on a wildcard pattern', async () => {
    // `rawDestination` never reads `raw` on a wildcard, so the value is inert
    // and must not fail the build.
    const config = await setupModule({ routes: [{ path: '/docs/**', raw: '/docs-md' }] })

    expect(config.routes[0]).toEqual({ path: '/docs/**', raw: '/docs-md' })
  })

  it('accepts a raw destination no pattern negotiates', async () => {
    // The inner request for the destination matches no route, so the
    // middleware never proxies onto itself and the chain terminates.
    const config = await setupModule({ routes: [{ path: '/docs/x', raw: '/elsewhere/x.md' }] })

    expect(config.routes[0]).toEqual({ path: '/docs/x', raw: '/elsewhere/x.md' })
  })

  it('accepts a raw destination under the raw prefix', async () => {
    const config = await setupModule({ routes: [{ path: '/', raw: '/raw/index.md' }, '/**'] })

    expect(config.routes[0]).toEqual({ path: '/', raw: '/raw/index.md' })
  })
})

describe('module setup: prerender', () => {
  const prerendered = async (options: Partial<ModuleOptions>, preInstall?: (nuxt: FakeNuxt) => void) => {
    const nuxt = await runModule(options, {}, undefined, preInstall)
    const ctx = { routes: new Set<string>() }
    await nuxt.hooks.callHook('prerender:routes' as never, ctx as never)
    return ctx.routes
  }

  it('prerenders the twins and `/sitemap.md` for the built-in source', async () => {
    const routes = await prerendered({ routes: ['/', '/**'] })

    expect(routes.has('/raw/index.md')).toBe(true)
    expect(routes.has('/sitemap.md')).toBe(true)
  })

  it('keeps a custom source request-time on a server build', async () => {
    const routes = await prerendered({ routes: ['/', '/**'], source: '~~/server/agent-source' })

    expect(routes.has('/sitemap.md')).toBe(false)
  })

  it('prerenders a custom source on a fully static build', async () => {
    // `nuxt generate` has no server behind the advertised URLs, so every
    // discovery document and twin must exist as a file or it 404s.
    const routes = await prerendered({ routes: ['/', '/**'], source: '~~/server/agent-source' }, (nuxt) => {
      nuxt.options.nitro.static = true
    })

    expect(routes.has('/raw/index.md')).toBe(true)
    expect(routes.has('/sitemap.md')).toBe(true)
  })

  it('leaves a twin alone when a handler registered for it serves live data', async () => {
    // `{ path: '/modules', raw: '/raw/modules.md' }` backed by an swr handler
    // reading a live API: prerendering the twin freezes it at build, and the
    // site's only recourse was a blanket `nitro.prerender.ignore` that also
    // opted out the twins that benefit.
    const nuxt = await runModule({ routes: [{ path: '/modules', raw: '/raw/modules.md' }, '/', '/**'] }, {}, (nuxt) => {
      nuxt.options.serverHandlers.push({ route: '/raw/modules.md', handler: '/site/server/api/raw-modules.ts' })
    })
    const ctx = { routes: new Set<string>() }
    await nuxt.hooks.callHook('prerender:routes' as never, ctx as never)

    expect(ctx.routes.has('/raw/modules.md')).toBe(false)
    expect(ctx.routes.has('/raw/index.md')).toBe(true)

    // The llms bridge skips its crawler hint for the same twin, through the
    // shared config, or the crawler would fetch and freeze it all the same.
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig
    expect(config.ownRawRoutes).toContain('/raw/modules.md')
  })

  it('detects a scanned `server/routes` file owning the twin', async () => {
    // Nitro's file-based routes never appear in `serverHandlers`, so the
    // check has to look at the filesystem: the fixture carries
    // `server/routes/raw/dynamic.md.get.ts`.
    const routes = await prerendered({ routes: [{ path: '/dynamic', raw: '/raw/dynamic.md' }, '/', '/**'] })

    expect(routes.has('/raw/dynamic.md')).toBe(false)
    expect(routes.has('/raw/index.md')).toBe(true)
  })

  it('reads a dynamic handler pattern as owning the twins it matches', async () => {
    // `/raw/:name` serves every single-segment twin at runtime (it is more
    // specific than the module's own catch-all), but the exact string compare
    // read it as unowned and the prerender froze the twins anyway.
    const routes = await prerendered({ routes: [{ path: '/modules', raw: '/raw/modules.md' }, '/', '/**'] }, (nuxt) => {
      nuxt.options.serverHandlers.push({ route: '/raw/:name', handler: '/site/server/raw-name.ts' })
    })

    expect(routes.has('/raw/modules.md')).toBe(false)
    expect(routes.has('/raw/index.md')).toBe(false)
    // Not under the handler's pattern, so it keeps its prerender.
    expect(routes.has('/sitemap.md')).toBe(true)
  })

  it('reads a site-registered catch-all as owning every twin, but never its own', async () => {
    // The module's own `${rawPrefix}/**` handler matches every twin too, and
    // counting it would turn the skip into "prerender nothing". The positive
    // assertions in the tests above are what pin that exclusion; here a
    // site's own catch-all on the same route owns the lot.
    const routes = await prerendered({ routes: [{ path: '/modules', raw: '/raw/modules.md' }, '/', '/**'] }, (nuxt) => {
      nuxt.options.serverHandlers.push({ route: '/raw/**', handler: '/site/server/raw-catchall.ts' })
    })

    expect(routes.has('/raw/modules.md')).toBe(false)
    expect(routes.has('/raw/index.md')).toBe(false)
  })

  it('detects a layer\'s scanned twin file', async () => {
    // A layer's `server/routes` is scanned by Nitro like the root's, and
    // reaches neither `serverHandlers` nor the root server dir: the fixture
    // layer carries `layers/docs/server/routes/raw/layered.md.get.ts`.
    const routes = await prerendered({ routes: [{ path: '/layered', raw: '/raw/layered.md' }, '/', '/**'] }, (nuxt) => {
      Object.assign(nuxt.options, { _layers: [{ cwd: rootDir, config: {} }, { cwd: join(rootDir, 'layers/docs'), config: {} }] })
    })

    expect(routes.has('/raw/layered.md')).toBe(false)
    expect(routes.has('/raw/index.md')).toBe(true)
  })

  it('reads a scanned dynamic twin file as the pattern Nitro registers', async () => {
    // `raw/live/[...slug].md.get.ts` serves every twin under `/raw/live/`, and
    // the pages behind them are matched by a wildcard route, so no build-time
    // list of twins exists to skip: the pattern goes to the runtime instead.
    const layer = mkdtempSync(join(tmpdir(), 'agent-discovery-layer-'))
    mkdirSync(join(layer, 'server/routes/raw/live'), { recursive: true })
    writeFileSync(join(layer, 'server/routes/raw/live/[...slug].md.get.ts'), 'export default defineEventHandler(() => "")')
    writeFileSync(join(layer, 'server/routes/raw/live/index.post.ts'), 'export default defineEventHandler(() => "")')
    writeFileSync(join(layer, 'server/routes/raw/live/debug.md.get.dev.ts'), 'export default defineEventHandler(() => "")')
    const nuxt = await runModule({ routes: ['/', '/**'] }, {}, (nuxt) => {
      Object.assign(nuxt.options, { _layers: [{ cwd: rootDir, config: {} }, { cwd: layer, config: {} }] })
      nuxt.options.serverHandlers.push({ route: '/raw/submit.md', handler: '/site/server/submit.ts', method: 'post' })
    })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig

    expect(config.ownRawRoutes).toContain('/raw/live/**:slug.md')
    // A handler answering no GET serves no twin, and a `.dev` file is not in
    // the build at all.
    expect(config.ownRawRoutes).not.toContain('/raw/live')
    expect(config.ownRawRoutes).not.toContain('/raw/submit.md')
    expect(config.ownRawRoutes).not.toContain('/raw/live/debug.md')
    expect(prerenderTwin(config, '/live/status')).toBeUndefined()
    expect(prerenderTwin(config, '/docs/guide')).toBe('/raw/docs/guide.md')
  })

  it('decides per queued twin before Nitro writes it', async () => {
    type Route = { route: string, contentType?: string, error?: Error & { statusCode: number, statusMessage: string }, skip?: boolean }
    const failed = (statusCode: number) => Object.assign(new Error(`[${statusCode}]`), { statusCode, statusMessage: '' })
    const nuxt = await runModule({ routes: [{ path: '/modules', raw: '/raw/modules.md' }, '/', '/**'] }, {}, (nuxt) => {
      nuxt.options.serverHandlers.push({ route: '/raw/live/**', handler: '/site/server/raw-live.ts' })
    })
    const hooks: Record<string, (route: Route) => void> = {}
    const nitro = {
      options: { dev: false, static: false, preset: 'node-server', routeRules: {}, runtimeConfig: { agentDiscovery: {} } },
      hooks: { hook: (name: string, callback: (route: Route) => void) => { hooks[name] = callback } }
    }
    await nuxt.hooks.callHook('nitro:init' as never, nitro as never)
    const run = (route: Route) => {
      hooks['prerender:generate']!(route)
      return route
    }

    // A page's twin, answered as markdown: written as it came.
    expect(run({ route: '/raw/docs/guide.md', contentType: 'text/markdown; charset=utf-8' })).toEqual({ route: '/raw/docs/guide.md', contentType: 'text/markdown; charset=utf-8' })
    // A section's twin answers a redirect, whose body is HTML: not stored in
    // place of the 302.
    expect(run({ route: '/raw/docs.md', contentType: 'text/html' }).skip).toBe(true)
    // A page with no document behind it: skipped, not a failed route.
    const missing = run({ route: '/raw/showcase.md', contentType: 'text/markdown; charset=utf-8', error: failed(404) })
    expect(missing.skip).toBe(true)
    expect(missing.error).toBeUndefined()
    // The twin of an exact pattern the site named: a 404 there stays one.
    const exact = run({ route: '/raw/index.md', contentType: 'text/markdown; charset=utf-8', error: failed(404) })
    expect(exact.skip).toBeUndefined()
    expect(exact.error?.statusCode).toBe(404)
    // A server error stays one whichever pattern queued the twin.
    expect(run({ route: '/raw/docs/broken.md', error: failed(500) }).error?.statusCode).toBe(500)
    // A site-owned twin under a wildcard route: never written, whatever it
    // answered, and never a failed route either.
    const owned = run({ route: '/raw/live/status.md', error: failed(500) })
    expect(owned.skip).toBe(true)
    expect(owned.error).toBeUndefined()
    // Not a twin at all: left to Nitro.
    expect(run({ route: '/docs/guide', contentType: 'text/html' }).skip).toBeUndefined()
  })
})

describe('module setup: prerendered pages', () => {
  type Route = { route: string, fileName?: string, contentType?: string, error?: Error, skip?: boolean }

  /** The page list the plugin reads, after Nitro wrote `routes` on a preset that does or does not serve them. */
  const prerendered = async (routes: Route[], serveStatic: boolean) => {
    const nuxt = await runModule({ excludePrefixes: { extend: ['/admin'] } })
    const nitroConfig: { virtual?: Record<string, () => string> } = {}
    await nuxt.hooks.callHook('nitro:config' as never, nitroConfig as never)
    const hooks: Record<string, (route: Route) => void> = {}
    const nitro = {
      options: { dev: false, static: false, preset: 'node-server', serveStatic, routeRules: {}, runtimeConfig: { agentDiscovery: {} } },
      hooks: { hook: (name: string, callback: (route: Route) => void) => { hooks[name] = callback } }
    }
    await nuxt.hooks.callHook('nitro:init' as never, nitro as never)
    for (const route of routes) {
      hooks['prerender:route']!(route)
    }
    const code = nitroConfig.virtual!['#agent-discovery-virtual/prerendered']!()
    return JSON.parse(code.match(/new Set\((.*)\)/)![1]!) as string[]
  }

  const html = 'text/html;charset=utf-8'

  it('lists the negotiable pages Nitro wrote as HTML', async () => {
    expect(await prerendered([
      { route: '/', fileName: '/index.html', contentType: html },
      { route: '/docs/guide', fileName: '/docs/guide/index.html', contentType: html },
      { route: '/docs/caf%C3%A9', fileName: '/docs/caf%C3%A9/index.html', contentType: html },
      // A dotted directory is a page, its index file says so.
      { route: '/docs/3.x/', fileName: '/docs/3.x/index.html', contentType: html },
      // An escaped `?` in a slug is part of the page, as the plugin reads it.
      { route: '/docs/what%3F', fileName: '/docs/what%3F/index.html', contentType: html },
      // Not pages, or not written.
      { route: '/docs/guide/_payload.json', fileName: '/docs/guide/_payload.json', contentType: 'application/json' },
      { route: '/raw/docs/guide.md', fileName: '/raw/docs/guide.md', contentType: 'text/markdown; charset=utf-8' },
      { route: '/docs/broken', fileName: '/docs/broken/index.html', contentType: html, error: new Error('[500]') },
      { route: '/docs/skipped', fileName: '/docs/skipped/index.html', contentType: html, skip: true },
      // Written, but never negotiated.
      { route: '/admin/panel', fileName: '/admin/panel/index.html', contentType: html }
    ], true)).toEqual(['/', '/docs/guide', '/docs/café', '/docs/3.x', '/docs/what?'])
  })

  it('lists nothing where the CDN serves the files', async () => {
    expect(await prerendered([{ route: '/docs/guide', fileName: '/docs/guide/index.html', contentType: html }], false)).toEqual([])
  })

  it('leaves `Vary` on `/` to whatever negotiated the response', async () => {
    // A route rule would also label a prerendered `/` a CDN serves as is.
    const nuxt = await runModule()
    const headers = (nuxt.options.routeRules as Record<string, { headers: Record<string, string> }>)['/']!.headers

    expect(headers.Link).toContain('rel="sitemap"')
    expect(headers).not.toHaveProperty('Vary')
  })
})

describe('module setup: sitemap.md exclusion', () => {
  const link = { href: '/sitemap.md', rel: 'sitemap', type: 'text/markdown', title: 'Sitemap' }

  it('excludes the path when the site serves `/sitemap.md` itself', async () => {
    // `sitemap.markdown` off, the route served by the site's own handler and
    // advertised through `discovery.links`. Without the exclusion the
    // negotiation middleware reads it as the `.md` twin of a page called
    // `/sitemap`, rewrites to `/raw/sitemap.md` and 404s.
    const config = await setupModule({ sitemap: { markdown: false }, discovery: { links: [link] } })

    expect(config.excludePrefixes).toContain('/sitemap.md')
  })

  it('still excludes it when the module owns the route', async () => {
    const config = await setupModule()

    expect(config.excludePrefixes.filter(prefix => prefix === '/sitemap.md')).toHaveLength(1)
  })

  it('leaves `/sitemap` negotiable when nothing serves a markdown sitemap', async () => {
    // No link, so a real page at `/sitemap` keeps its `.md` twin.
    const config = await setupModule({ sitemap: { markdown: false } })

    expect(config.excludePrefixes).not.toContain('/sitemap.md')
  })

  it('does not add it twice when the site already listed it', async () => {
    const config = await setupModule({ excludePrefixes: { replace: ['/_', '/sitemap.md'] } })

    expect(config.excludePrefixes.filter(prefix => prefix === '/sitemap.md')).toHaveLength(1)
  })
})

describe('module setup: content source', () => {
  it('points a site at the comark factory instead of guessing an instance', async () => {
    // A comark instance is per-site state: its sources, plugins, cache and,
    // in production, the commit it is pinned to. There is no instance the
    // module could construct, so the option is a dead end with directions
    // rather than a silent fallback to the `@nuxt/content` adapter.
    await expect(runModule({ source: 'comark' })).rejects.toThrow(/createComarkSource/)
  })

  it('aliases the comark factory whatever source a site configured', async () => {
    // Aliased unconditionally: the factory is imported by the site's own
    // adapter file, which the module resolves as an opaque path.
    const nuxt = await runModule({ source: '~~/server/agent-source' })

    expect(nuxt.options.nitro.alias?.['#agent-discovery/comark']).toMatch(/sources[\\/]comark$/)
    expect(nuxt.options.nitro.alias?.['#agent-discovery/source']).toMatch(/agent-source$/)
  })

  function contentV4Modules() {
    const modulesDir = join(mkdtempSync(join(tmpdir(), 'agent-discovery-content-v4-')), 'node_modules')
    const contentDir = join(modulesDir, '@nuxt', 'content')
    mkdirSync(join(contentDir, 'dist'), { recursive: true })
    writeFileSync(join(contentDir, 'package.json'), JSON.stringify({ name: '@nuxt/content', version: '4.0.0', type: 'module', exports: './dist/module.mjs' }))
    writeFileSync(join(contentDir, 'dist', 'module.mjs'), 'export default {}\n')
    return [modulesDir]
  }

  it('types collection sections only in Content v4 compatibility mode', async () => {
    const modulesDir = contentV4Modules()
    const ts = await import('typescript')
    for (const content of [{}, { compatibilityVersion: 4 }]) {
      const nuxt = await runModule({}, {}, undefined, (nuxt) => {
        nuxt.options._installedModules.push({ meta: { name: 'nuxt-llms' } })
      }, { modulesDir, content })
      const templates = nuxt.options.build.templates as { filename: string, getContents: () => string }[]
      const types = templates.find(t => t.filename === 'agent-discovery/llms.d.ts')!.getContents()
      const file = join(modulesDir[0]!, '..', 'sections.ts')
      writeFileSync(file, `${types}
import type { LLMsSection } from 'nuxt-llms'
const sections: LLMsSection[] = [
  { title: 'Docs', navigation: '/docs' },
  ${content.compatibilityVersion === 4 ? '// @ts-expect-error' : ''}
  { title: 'Start', contentCollection: 'docs', contentFilters: [{ field: 'path', operator: 'LIKE', value: '/docs/getting-started%' }, { field: 'to', operator: 'IS NULL' }] },
  // @ts-expect-error
  { title: 'Invalid', contentCollection: 'docs', contentFilters: [{ field: 'path', operator: 'INVALID' }] }
]`)
      const program = ts.createProgram([file], { paths: { 'nuxt-llms': [join(process.cwd(), 'node_modules/nuxt-llms/dist/module.d.mts')] }, skipLibCheck: true, types: [] })
      expect(program.getSemanticDiagnostics(program.getSourceFile(file)).map(d => d.messageText)).toEqual([])
    }
  })

  it('keeps the v4 source out of the aliases Nuxt writes to the tsconfig paths', async () => {
    const nuxt = await runModule({}, {}, undefined, undefined, { modulesDir: contentV4Modules() })

    expect(nuxt.options.nitro.alias?.['#agent-discovery/source']).toMatch(/sources[\\/]content-v4-entry$/)
    expect(nuxt.options.alias).not.toHaveProperty('#agent-discovery/source')
  })
})

describe('module setup: api-catalog', () => {
  // The catalog groups links carrying an `anchor` with a `service-desc` or
  // `service-doc` rel. A site with no `nuxt-llms`, no skills and no MCP card
  // has none, so the route answered `{"linkset":[]}` while the `Link` header
  // on `/` still pointed agents at it.
  it('is not advertised when nothing would be in it', async () => {
    const config = await setupModule()

    expect(config.links.some(link => link.href === '/.well-known/api-catalog')).toBe(false)
  })

  it('is advertised once a site contributes an anchored service link', async () => {
    const config = await setupModule({
      discovery: { links: [{ href: '/openapi.json', rel: 'service-desc', anchor: '/', title: 'OpenAPI' }] }
    })

    expect(config.links.some(link => link.href === '/.well-known/api-catalog')).toBe(true)
  })
})

describe('module setup: base path', () => {
  const resolve = async (siteUrl: string, baseURL = '/project/') => {
    const nuxt = await runModule({ siteUrl }, {}, undefined, undefined, { app: { baseURL } })
    return nuxt.options
  }

  // `siteUrl` is the URL a route appends to, so it carries the base whichever
  // way it was written: GitLab's `CI_PAGES_URL` includes the project path.
  it('takes the site URL with or without the base', async () => {
    expect((await resolve('https://example.com')).runtimeConfig.agentDiscovery).toMatchObject({ siteUrl: 'https://example.com/project' })
    expect((await resolve('https://example.com/project/')).runtimeConfig.agentDiscovery).toMatchObject({ siteUrl: 'https://example.com/project' })
  })

  it('keeps a site URL whose path is not the base rather than failing the build', async () => {
    expect((await resolve('https://example.com/docs')).runtimeConfig.agentDiscovery).toMatchObject({ siteUrl: 'https://example.com/docs' })
    expect((await resolve('https://example.com/docs', '/')).runtimeConfig.agentDiscovery).toMatchObject({ siteUrl: 'https://example.com/docs' })
  })

  it('reads a bare `llms.domain` host as https', async () => {
    const nuxt = await runModule({}, {}, undefined, undefined, { llms: { domain: 'example.com' } })

    expect(nuxt.options.runtimeConfig.agentDiscovery).toMatchObject({ siteUrl: 'https://example.com' })
  })

  it('puts the base on the `Link` header hrefs of `/`', async () => {
    const { routeRules } = await resolve('https://example.com')
    const link = (routeRules as Record<string, { headers: { Link: string } }>)['/']!.headers.Link

    expect(link).toContain('</project/sitemap.md>; rel="sitemap"')
    expect(link).not.toMatch(/<\/(?!project\/)/)
  })
})

describe('module setup: app-side resources', () => {
  const publicResources = async (options: Partial<ModuleOptions> = {}) => {
    const nuxt = await runModule(options)
    return (nuxt.options.runtimeConfig.public.agentDiscovery as { resources: AgentResource[] }).resources
  }

  it('carries the titled registry links, in registry order', async () => {
    const nuxt = await runModule({
      discovery: { links: [{ href: '/openapi.json', rel: 'service-desc', type: 'application/json', anchor: '/', title: 'OpenAPI' }] }
    })
    const config = nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig
    const resources = (nuxt.options.runtimeConfig.public.agentDiscovery as { resources: AgentResource[] }).resources

    // Same set, same order as `renderAgentResources()` and the error bodies,
    // which filter the very same way: nothing for a site to hardcode.
    expect(resources.map(resource => resource.href)).toEqual(config.links.filter(link => link.title).map(link => link.href))
    expect(resources).toContainEqual({ href: '/openapi.json', rel: 'service-desc', type: 'application/json', title: 'OpenAPI' })
  })

  it('drops the untitled links and the fields only the build reads', async () => {
    const resources = await publicResources({
      discovery: { links: [{ href: '/internal.json', rel: 'service-desc', anchor: '/mcp' }] }
    })

    // An untitled link has nothing to show, and `anchor`/`header` steer the
    // catalog and the `Link` header rather than a page. Both ride the payload
    // of every page on the site, so neither is worth carrying.
    expect(resources.some(resource => resource.href === '/internal.json')).toBe(false)
    for (const resource of resources) {
      expect(resource).toEqual({ href: resource.href, rel: resource.rel, title: resource.title, ...(resource.type ? { type: resource.type } : {}) })
    }
  })

  it('includes what `agent-discovery:extend` contributed', async () => {
    const nuxt = await runModule({}, {}, undefined, (nuxt) => {
      nuxt.hook('agent-discovery:extend', ((registry: { links: { href: string, rel: string, title?: string }[] }) => {
        registry.links.push({ href: '/corp.txt', rel: 'describedby', title: 'Corp' })
      }) as never)
    })
    const resources = (nuxt.options.runtimeConfig.public.agentDiscovery as { resources: AgentResource[] }).resources

    expect(resources).toContainEqual({ href: '/corp.txt', rel: 'describedby', title: 'Corp' })
  })
})

describe('module setup: llms details', () => {
  /** `nuxt-llms` visible from `setup()`, which is when the bridge is decided. */
  const withLlms = (llms: Record<string, unknown> = { description: 'Docs' }) => (nuxt: FakeNuxt) => {
    nuxt.options._installedModules.push({ meta: { name: 'nuxt-llms' } })
    Object.assign(nuxt.options, { llms })
  }

  it('normalizes a string, a list and the blank entries into blocks', async () => {
    const one = await runModule({ llms: { details: 'When to use this' } }, {}, undefined, withLlms())
    const many = await runModule({ llms: { details: ['  When to use this  ', '', '  And how  '] } }, {}, undefined, withLlms())

    expect((one.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails).toEqual(['When to use this'])
    expect((many.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails).toEqual(['When to use this', 'And how'])
  })

  it('drops the block when a code fence is left unclosed', async () => {
    // An unclosed fence runs to the end of `llms.txt` and renders every
    // section after it as code, so shipping the details breaks the document.
    for (const fence of ['```sh', '~~~sh']) {
      const nuxt = await runModule({ llms: { details: `${fence}\ncurl https://example.com/docs.md` } }, {}, undefined, withLlms())

      expect((nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails, fence).toBeUndefined()
    }
  })

  it('keeps a closed fence, headings inside it included', async () => {
    for (const fence of ['```md', '~~~md']) {
      const details = `${fence}\n# Not a section\n${fence.slice(0, 3)}`
      const nuxt = await runModule({ llms: { details } }, {}, undefined, withLlms())

      expect((nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails, fence).toEqual([details])
    }
  })

  it('is left off without a description for the block to follow', async () => {
    // `nuxt-llms` renders no blockquote without one, so the details would open
    // the document where the description belongs.
    const nuxt = await runModule({ llms: { details: 'When to use this' } }, {}, undefined, withLlms({ title: 'Docs' }))

    expect((nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails).toBeUndefined()
  })

  it('is left off without the bridge that renders it', async () => {
    const nuxt = await runModule({ llms: { details: 'When to use this' } })

    expect((nuxt.options.runtimeConfig.agentDiscovery as NegotiationConfig).llmsDetails).toBeUndefined()
  })
})
