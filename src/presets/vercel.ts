import { resolve } from 'pathe'
import { readFile, writeFile } from 'node:fs/promises'
import { useLogger } from '@nuxt/kit'
import { compilePattern, encodeAgentRoute, formatLinkHeader, isNegotiablePath, isRawPath, matchRoute, patternsOverlap, rawDestination, rootIndexTwin, ruleCoversPattern, staticPrefix, MARKDOWN_VARY } from '../runtime/shared/negotiation'
import { appBase } from '../runtime/shared/paths'
import type { NegotiationConfig } from '../runtime/shared/types'

/**
 * What the preset reads off the Nitro instance. Spelled out because the
 * `nitropack` and `nitro` instances both have it but type their hooks apart.
 */
interface PresetNitro {
  options: {
    dev: boolean
    static: boolean
    preset: string
    baseURL: string
    output: { dir: string }
    routeRules: Record<string, object | undefined>
    runtimeConfig?: { nitro?: { routeRules?: Record<string, object | undefined> } }
  }
  hooks: { hook: (name: 'compiled', fn: () => Promise<void>) => unknown }
}

export interface VercelRoute {
  src: string
  /** Rewrite destination. Mutually exclusive with `status` + `headers.Location`. */
  dest?: string
  /** Redirect status, for the cached-route strategy below. */
  status?: number
  headers?: Record<string, string>
  has?: RouteMatcher[]
  /** Negated matchers: the route applies only when none of them match. */
  missing?: RouteMatcher[]
  /** Methods the route applies to; absent means every method. */
  methods?: string[]
  check?: boolean
  continue?: boolean
  caseSensitive?: boolean
}

/** Opens a routing phase: every route after it in the table runs in that phase only. */
export interface VercelHandle {
  handle: 'filesystem' | 'resource' | 'miss' | 'rewrite' | 'hit' | 'error'
}

/** The negotiation middleware only answers GET/HEAD, so every emitted route carries the same restriction. */
const METHODS = ['GET', 'HEAD']

interface RouteMatcher {
  type: string
  key: string
  value: string
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Vercel matches `src` against the percent-encoded request path while the
 * config spells routes decoded. Wildcards survive the encoder untouched.
 */
const escapeEncoded = (path: string) => escapeRegExp(encodeAgentRoute(path))

/**
 * A literal matched in any case, letter by letter, for the `has` and
 * `missing` values: only `src` documents `caseSensitive`.
 */
const caseless = (value: string) => escapeRegExp(value).replace(/[a-z]/gi, letter => `[${letter.toLowerCase()}${letter.toUpperCase()}]`)

/**
 * `Accept` values that refuse markdown with `q=0`, used as a `missing` matcher
 * because a regex over the raw header cannot express "markdown, but not at
 * q=0". `[qQ]` since only `src` documents `caseSensitive`, `(\.0+)?` to keep a
 * real `q=0.05` out, and the space before the boundary since RFC 9110 allows
 * one around a list separator.
 */
const REFUSES_MARKDOWN = String.raw`.*${caseless('text/markdown')}\s*;\s*[qQ]=0(\.0+)?(\s*[;,].*)?`

/** A media range half: a non-empty RFC 9110 token, which `*` is one of. */
const TOKEN = String.raw`[a-zA-Z0-9!#$%&'*+.^_|~-]+`

/**
 * `Accept` values leaving a negotiated page something to serve, as the
 * `missing` matcher for the 406 route. Anchored at media-range boundaries, and
 * a comma inside a quoted value must not split the header, since a bare
 * substring matches inside a parameter value too. It ranks no q-values, so a
 * range refused with `q=0` reads as offered and the edge serves the page.
 */
const ACCEPTS_A_REPRESENTATION = String.raw`(([^"]|"[^"]*")*,)?\s*(${caseless('text/')}(${caseless('html')}|${caseless('markdown')}|\*)|\*/\*)\s*([;,].*)?`

/**
 * An `Accept` carrying at least one media range. Both halves have to be there:
 * the runtime ignores a mangled range like `text/` rather than refusing over
 * it, and a looser test would 406 at the edge what the origin serves.
 */
const ANY_MEDIA_RANGE = String.raw`(.*,)?\s*${TOKEN}/${TOKEN}\s*([;,].*)?`

/**
 * `has` matcher for the user agent, which the Build Output API anchors.
 * Case-folded letter by letter because only `src` documents `caseSensitive`.
 */
function agentUserAgentPattern(config: NegotiationConfig): string {
  return `.*(${config.userAgents.map(caseless).join('|')}).*`
}

/**
 * Vercel matches `src` without regard to case unless told otherwise, while the
 * runtime patterns are case-sensitive, so `/DOCS/x` would negotiate at the edge only.
 * The hex digits of a percent escape are the exception: `%c3%a9` and `%C3%A9`
 * are the same bytes, which the runtime decodes before it matches.
 */
const caseSensitive = (route: VercelRoute): VercelRoute => ({
  ...route,
  src: route.src.replace(/%[0-9A-F]{2}/g, escape => escape.replace(/[A-F]/g, digit => `[${digit}${digit.toLowerCase()}]`)),
  caseSensitive: true
})

/** Pattern wildcards replaced by their capture references: `/docs/**` → `/docs/$1`. */
function patternDest(pattern: string): string {
  let capture = 0
  return pattern.replace(/\*\*|\*/g, () => `$${++capture}`)
}

/**
 * Keeps the excluded prefixes out of a wildcard match, mirroring `isExcluded`:
 * a prefix ending in `/` covers the bare segment too, so `/api/` refuses `/api`.
 */
function excludeLookahead(config: NegotiationConfig): string {
  const prefixes = [`${config.rawPrefix}/`, ...config.excludePrefixes].map(prefix => prefix.length > 1 && prefix.endsWith('/')
    ? `${escapeEncoded(prefix.slice(0, -1))}(?:/|$)`
    : escapeEncoded(prefix))
  return `(?!${prefixes.join('|')})`
}

/**
 * The runtime's dotted-asset rule: a dot in the last segment means asset,
 * `/docs/3.x/` stays negotiable, and `/docs/x.md/` is a twin URL.
 */
const NO_DOTTED_LAST_SEGMENT = String.raw`(?!.*\.(?:[^/]*|md/)$)`

/**
 * The alternatives of a lookahead, with the sources that differ only by a
 * literal first segment written once. A site caching each locale on its own,
 * `/de-de/products/**`, `/fr-fr/products/**` and so on, otherwise lists every
 * pattern once per locale, and Vercel refuses a route longer than 4096
 * characters. `/de-de/products/(?:.+?)` and `/fr-fr/products/(?:.+?)` become
 * `/(?:de-de|fr-fr)/products/(?:.+?)`, and the tails sharing the same segments
 * are joined behind them. The sources stay as they are when that is shorter.
 */
export function joinAlternatives(sources: string[]): string {
  const headsByTail = new Map<string, string[]>()
  const joined: string[] = []
  for (const source of sources) {
    const match = /^\/((?:[\w-]|\\\.)+)(\/.+)$/.exec(source)
    if (!match) {
      joined.push(source)
      continue
    }
    const heads = headsByTail.get(match[2]!) ?? []
    headsByTail.set(match[2]!, [...heads, match[1]!])
  }
  const tailsByHeads = new Map<string, string[]>()
  for (const [tail, heads] of headsByTail) {
    const key = [...new Set(heads)].sort().join('|')
    tailsByHeads.set(key, [...tailsByHeads.get(key) ?? [], tail])
  }
  for (const [heads, tails] of tailsByHeads) {
    const head = heads.includes('|') ? `(?:${heads})` : heads
    joined.push(`/${head}${tails.length > 1 ? `(?:${tails.join('|')})` : tails[0]}`)
  }
  // Grouping a few short heads can cost more characters than it saves
  const grouped = joined.join('|')
  const plain = sources.join('|')
  return grouped.length < plain.length ? grouped : plain
}

/**
 * One negotiated route: a rewrite on a prerendered page, a 307 on a cached one.
 * A rewrite keeps the page URL, but a response cache keyed on the request path
 * alone ignores `Vary`, so rewriting an `isr`/`swr` page would let its HTML and
 * markdown variants overwrite each other under one key. `Location` carries no
 * query of its own, since the CDN re-attaches the incoming one.
 */
function negotiatedRoute(src: string, dest: string, has: RouteMatcher[], cached: boolean, missing?: RouteMatcher[]): VercelRoute {
  if (cached) {
    return { src, status: 307, headers: { Location: dest, Vary: MARKDOWN_VARY }, has, ...(missing ? { missing } : {}), methods: METHODS }
  }
  // `check: true` looks the destination up in the filesystem, where prerendered raw files live.
  return { src, dest, has, ...(missing ? { missing } : {}), methods: METHODS, check: true }
}

/**
 * Routes prepended to `.vercel/output/config.json` (Build Output API v3) to
 * serve markdown through content negotiation at the edge, where prerendered
 * pages never reach Nitro. One entry per route pattern, never one per page.
 *
 * The two `Vary` routes come first and carry `continue: true`: Nitro emits its
 * own `routeRules` header routes after these and without `continue`, so they
 * never run for a request that gets rewritten to a prerendered file. The
 * canonical pair on the twins is the one header kept out of here, see
 * `vercelTwinLinkRoutes`.
 */
export function vercelMarkdownRoutes(config: NegotiationConfig): VercelRoute[] {
  // Anchored at a media-range boundary: a bare substring also matches inside a
  // parameter value, so `Accept: text/html;profile="text/markdown"` reads as markdown.
  const acceptMarkdown = { type: 'header', key: 'accept', value: String.raw`(.*,)?\s*${caseless('text/markdown')}\s*([;,].*)?` }
  // Only on the `Accept` routes: a known agent gets markdown whatever its `Accept` says.
  const refusesMarkdown = [{ type: 'header', key: 'accept', value: REFUSES_MARKDOWN }]
  // An empty list has no matcher: `.*().*` matches every user agent there is.
  const agentUserAgent = config.userAgents.length
    ? { type: 'header', key: 'user-agent', value: agentUserAgentPattern(config) }
    : undefined
  const excluded = excludeLookahead(config)
  const indexTwin = rootIndexTwin(config.routes)

  const routes: VercelRoute[] = []

  /** The `Accept` route, then the agent one, which a site with no user agents left does without. */
  const pushNegotiated = (src: string, dest: string, cached: boolean) => {
    routes.push(negotiatedRoute(src, dest, [acceptMarkdown], cached, refusesMarkdown))
    if (agentUserAgent) {
      routes.push(negotiatedRoute(src, dest, [agentUserAgent], cached))
    }
  }

  // Tell CDNs the response depends on `Accept` / `User-Agent`, then keep routing.
  // The dotted-segment lookahead keeps this off single-representation documents
  // like `/llms.txt`, whose shared cache would fragment per user agent.
  const varySources = config.routes.map(route => compilePattern(encodeAgentRoute(route.path)).source.slice(1, -1))
  routes.push({
    src: `^${NO_DOTTED_LAST_SEGMENT}${excluded}(?:${varySources.join('|')})$`,
    headers: { Vary: MARKDOWN_VARY },
    methods: METHODS,
    continue: true
  })

  // The markdown representations themselves. A prerendered file never reaches
  // the handler that sets the header, and a negotiated page rewrites or 307s to
  // one of these, so the pair has to carry `Vary` end to end.
  const twinSources = config.routes.flatMap((route) => {
    if (route.path.includes('*')) {
      return [`${excluded}${compilePattern(encodeAgentRoute(route.path)).source.slice(1, -1)}\\.md/?`]
    }
    // `/`'s twin URL is `/index.md`, matching the rewrite loop below.
    if (route.path === '/') {
      return indexTwin ? [`${excluded}/index/?\\.md/?`] : []
    }
    return [`${escapeEncoded(route.path)}/?\\.md/?`]
  })
  // Keyed on the registered link, not on this module serving the route: a site
  // serving its own `/sitemap.md` through `discovery.links` needs the label too.
  const markdownSources = [
    `${escapeEncoded(config.rawPrefix)}/.*`,
    ...twinSources,
    ...(config.links.some(link => link.href === '/sitemap.md') ? [String.raw`/sitemap\.md`] : [])
  ]
  routes.push({
    src: `^(?:${markdownSources.join('|')})$`,
    headers: { Vary: MARKDOWN_VARY },
    methods: METHODS,
    continue: true
  })

  // Opt-in: a negotiated page has exactly two representations, so an `Accept`
  // allowing neither is a 406 per RFC 9110. Emitted here as well as in the
  // middleware because a prerendered page never reaches it, which would leave
  // the option on for the pages Nitro renders and off for the rest of the site.
  if (config.notAcceptable) {
    routes.push({
      src: `^${NO_DOTTED_LAST_SEGMENT}${excluded}(?:${varySources.join('|')})$`,
      status: 406,
      headers: { Vary: MARKDOWN_VARY },
      has: [{ type: 'header', key: 'accept', value: ANY_MEDIA_RANGE }],
      missing: [
        { type: 'header', key: 'accept', value: ACCEPTS_A_REPRESENTATION },
        { type: 'header', key: 'sec-fetch-mode', value: 'navigate' },
        ...(agentUserAgent ? [agentUserAgent] : [])
      ],
      methods: METHODS
    })
  }

  // The `/` routeRule carries the same `Link` header, but a homepage request
  // rewritten below never reaches it. Method-agnostic like the rule it stands in for.
  const linkHeader = config.linkHeader ? formatLinkHeader(config.links) : ''
  if (linkHeader) {
    routes.push({
      src: '^/$',
      headers: { Link: linkHeader },
      continue: true
    })
  }

  // Whether a rule covers a whole pattern, so the pattern itself is demoted to a redirect.
  const patternCached = (pattern: string) => config.cachedRoutes.some(rule => ruleCoversPattern(rule, pattern))

  // A cached rule narrower than the pattern covering it, `routeRules['/docs/**']`
  // under the default `/**`, gets its own 307 pair ahead of that pattern's
  // rewrite. Marking the whole pattern cached would demote every page on the site.
  const redirectedRules = config.cachedRoutes.filter((rule) => {
    // An exact rule is only negotiable through the route it matches: without one
    // there is no twin, and an invented `rawPrefix + rule + '.md'` 307s to a 404.
    const wildcard = rule.includes('*')

    // This filter handles what a rule caches beyond the patterns it fully covers,
    // which are demoted wholesale below, or a path collects two redirects.
    if (wildcard) {
      return config.routes.some(route => patternsOverlap(rule, route.path) && !patternCached(route.path))
    }
    const matched = matchRoute(config.routes, rule)
    return Boolean(matched) && !patternCached(matched!.path)
  })

  /**
   * `**` is zero or more segments to the rule matcher, so `/docs/**` caches
   * `/docs` itself, while the pattern its pair compiles needs a segment after
   * the slash. Left out, the section root is refused by the rewrites below and
   * matched by no redirect, which puts it back on the origin this route table
   * exists to keep it off.
   *
   * A root already answered elsewhere is skipped rather than answered twice: by
   * an exact rule of its own, which sites pairing `/docs` with `/docs/**`
   * write, or by a cached pattern the loop over `config.routes` demotes whole.
   *
   * The runtime's own predicate rather than the excluded prefixes alone: a
   * `routeRules['/raw/**']`, which sites caching their twins write, has the raw
   * prefix itself for a root, and that is not an excluded prefix. Redirected, it
   * would send `/raw` to a twin of itself the raw handler has no page for.
   */
  const exactRules = new Set(redirectedRules.filter(rule => !rule.includes('*')))
  const sectionRoots: string[] = []
  for (const rule of redirectedRules) {
    const root = rule.endsWith('/**') ? rule.slice(0, -3) : ''
    if (!root || exactRules.has(root) || sectionRoots.includes(root) || !isNegotiablePath(config, root)) {
      continue
    }
    // No route matching it means no twin to send it to, and no rewrite claiming
    // it either, since both compile from the same patterns.
    const matched = matchRoute(config.routes, root)
    if (matched && !patternCached(matched.path)) {
      sectionRoots.push(root)
    }
  }

  /**
   * Every path this function answers with a 307, as a lookahead a rewrite can
   * carry. `vercel build` rewrites the table it deploys: routes are regrouped
   * by kind, and a `check: true` rewrite is hoisted above the plain redirects
   * of the same phase. That put the catch-all rewrite in front of the 307 pair
   * of every cached rule under it, so a cached page was rewritten instead,
   * `check` found no static file for the twin, and the request fell through to
   * the function, whose own 307 the response cache then stored under the path
   * alone. Naming the redirected paths inside the rewrite keeps the split
   * correct however the table is ordered.
   */
  const redirected = [...redirectedRules, ...sectionRoots, ...config.routes.filter(route => patternCached(route.path)).map(route => route.path)]
  const redirectLookahead = (pattern: string) => {
    const overlapping = redirected.filter(entry => patternsOverlap(entry, pattern))
    if (!overlapping.length) {
      return ''
    }
    // Non-capturing, or the lookahead's own groups would shift `$1` in the
    // destination. `^body/?$` without the anchors or the trailing slash the
    // alternation adds back once for all of them.
    const sources = overlapping.map(entry => compilePattern(encodeAgentRoute(entry), { capture: false }).source.slice(1, -3))
    return `(?!(?:${joinAlternatives(sources)})/?$)`
  }

  // What the pair of a wildcard rule has to leave alone, as lookaheads on its
  // `src`. A rule caches paths, not pages, so it can reach further than the
  // patterns do: `/fr/**` over a site negotiating `/*/docs/**` covers
  // `/fr/pricing`, which has no twin, and a 307 compiled from the rule alone
  // sends every agent there to a 404. Its destination is also the one a
  // wildcard pattern derives, which an exact pattern with a `raw` of its own
  // does not share. `undefined` when nothing is left for the pair to answer.
  const ruleGuards = (rule: string): string | undefined => {
    const overlapping = config.routes.filter(route => patternsOverlap(rule, route.path))
    // Answered by the 307 pair the loop over `config.routes` emits for them,
    // where the runtime resolves them the same way: first match wins.
    const exact = overlapping.filter(route => !route.path.includes('*') && patternCached(route.path) && matchRoute(config.routes, route.path) === route)
    const wildcards = overlapping.filter(route => route.path.includes('*'))
    if (!wildcards.length) {
      return undefined
    }
    const own = exact.length ? `(?!(?:${exact.map(route => escapeEncoded(route.path)).join('|')})/?$)` : ''
    // A pattern that is a plain prefix over the rule matches everything the
    // rule does, the default `/**` most of all, and needs no lookahead.
    const covered = wildcards.some((route) => {
      const prefix = route.path.slice(0, -2)
      return route.path.endsWith('**') && !prefix.includes('*') && staticPrefix(rule).startsWith(prefix)
    })
    if (covered) {
      return own
    }
    // Non-capturing, so the rule's own groups keep their `$1`.
    const sources = wildcards.map(route => compilePattern(encodeAgentRoute(route.path), { capture: false }).source.slice(1, -1))
    return `${own}(?=(?:${sources.join('|')})$)`
  }

  for (const rule of redirectedRules) {
    const wildcard = rule.includes('*')
    const matched = wildcard ? undefined : matchRoute(config.routes, rule)
    const guards = wildcard ? ruleGuards(rule) : ''
    if (guards === undefined) {
      continue
    }

    // The trailing slash is optional on the exact form for the same reason the
    // lookahead above spells it: what a rewrite refuses, a redirect has to
    // answer, or the one spelling neither side claims goes to the origin.
    const src = wildcard
      ? `^${NO_DOTTED_LAST_SEGMENT}${excluded}${guards}${compilePattern(encodeAgentRoute(rule)).source.slice(1, -1)}$`
      : `^${escapeEncoded(rule)}/?$`
    const dest = matched
      ? encodeAgentRoute(rawDestination(config, matched, rule))
      : `${encodeAgentRoute(config.rawPrefix)}${patternDest(encodeAgentRoute(rule))}.md`

    pushNegotiated(src, dest, true)
  }

  // The section roots the pairs above cannot reach, each through the route that
  // matches it, so the twin is the one that route would have rewritten to.
  for (const root of sectionRoots) {
    const matched = matchRoute(config.routes, root)!
    pushNegotiated(`^${escapeEncoded(root)}/?$`, encodeAgentRoute(rawDestination(config, matched, root)), true)
  }

  for (const route of config.routes) {
    // Cached only when a rule covers the pattern itself; a narrower rule was
    // handled above. The `.md` twins stay rewrites: that URL serves one variant.
    const cached = patternCached(route.path)

    // A 307 needs no exclusion: it *is* what the redirected paths get.
    const notRedirected = cached ? '' : redirectLookahead(route.path)

    if (route.path.includes('*')) {
      const body = compilePattern(encodeAgentRoute(route.path)).source.slice(1, -1)
      const dest = `${encodeAgentRoute(config.rawPrefix)}${patternDest(encodeAgentRoute(route.path))}.md`
      // The runtime reads the twin URL normalized, so a slash on either side of the suffix is the same twin.
      routes.push({
        src: `^${excluded}${body}\\.md/?$`,
        dest,
        methods: METHODS
      })
      pushNegotiated(`^${NO_DOTTED_LAST_SEGMENT}${excluded}${notRedirected}${body}$`, dest, cached)
    } else {
      const dest = encodeAgentRoute(rawDestination(config, route, route.path))
      if (route.path !== '/') {
        routes.push({ src: `^${escapeEncoded(route.path)}/?\\.md/?$`, dest, methods: METHODS })
      } else if (indexTwin) {
        // Behind the exclusions like the wildcard twins: the runtime refuses an excluded `/index.md`.
        routes.push({ src: `^${excluded}/index/?\\.md/?$`, dest, methods: METHODS })
      }
      // The same two guards as the wildcard branch: `/faq.html` reads as an asset
      // and `/mcp` sits behind an excluded prefix, both refused by the runtime.
      pushNegotiated(`^${NO_DOTTED_LAST_SEGMENT}${excluded}${notRedirected}${escapeEncoded(route.path)}/?$`, dest, cached)
    }
  }

  return routes.map(caseSensitive)
}

/**
 * The canonical/alternate `Link` pair the raw handler sets, for the prerendered
 * twins the CDN answers off the filesystem. Emitted in the `hit` phase of the
 * Build Output table, which only runs once a static file has been matched, so
 * the pair never lands on a function answer: the handler keeps setting it on the
 * twins it renders, and a missing twin's 404 advertises no page. The value
 * embeds the page URL, so it needs a configured site URL: the edge cannot know
 * the request host at build time. Both twin URL spaces stay listed: the phase
 * matches whichever path the `.md` alias rewrite left the request at.
 */
export function vercelTwinLinkRoutes(config: NegotiationConfig): VercelRoute[] {
  const routes: VercelRoute[] = []
  if (!config.siteUrl) {
    return routes
  }
  const excluded = excludeLookahead(config)
  const canonicalLink = (href: string) => formatLinkHeader([
    { href, rel: 'canonical' },
    { href, rel: 'alternate', type: 'text/html' }
  ])
  // Twins with a static entry of their own: exact patterns whose raw
  // destination sits under `rawPrefix`, plus the root twin, whose wildcard
  // capture would otherwise mis-derive the page as `/index`.
  const isRaw = (raw: string) => isRawPath(config, raw)
  const rootTwin = `${config.rawPrefix}/index.md`
  const statics: { raw: string, href: string }[] = []
  for (const route of config.routes) {
    if (route.path.includes('*')) {
      continue
    }
    const raw = rawDestination(config, route, route.path)
    // Two exact routes can name the same twin, `/` and `/index` both mapping to
    // the root one: one entry per `src`, or two conflicting headers.
    if (!isRaw(raw) || statics.some(entry => entry.raw === raw)) {
      continue
    }
    // The origin folds a trailing `/index` into the directory it indexes, so
    // `/docs/index`'s twin advertises `/docs`, the URL that answers.
    const page = route.path.endsWith('/index') ? route.path.slice(0, -6) || '/' : route.path
    statics.push({ raw, href: page === '/' || raw === rootTwin ? config.siteUrl : `${config.siteUrl}${encodeAgentRoute(page)}` })
  }
  if (!statics.some(entry => entry.raw === rootTwin)) {
    // `/raw/index.md` folds to `/` at the origin whatever the patterns say, so
    // the wildcard capture must never read it as `/index`.
    statics.push({ raw: rootTwin, href: config.siteUrl })
  }
  // The wildcard capture must not also match a statically-mapped twin.
  const rawExclusion = statics.length ? `(?!(?:${statics.map(entry => escapeEncoded(entry.raw.slice(config.rawPrefix.length))).join('|')})$)` : ''
  // A trailing `/index` folds away at the origin, so a capture reading
  // `/docs/index.md` would advertise a page URL the handler never serves.
  const noIndex = String.raw`(?!.*/index\.md$)`
  for (const route of config.routes) {
    if (route.path.includes('*')) {
      const body = compilePattern(encodeAgentRoute(route.path)).source.slice(1, -1)
      const link = canonicalLink(`${config.siteUrl}${patternDest(encodeAgentRoute(route.path))}`)
      routes.push({ src: `^${excluded}${noIndex}${body}\\.md$`, headers: { Link: link }, methods: METHODS, continue: true })
      routes.push({ src: `^${escapeEncoded(config.rawPrefix)}${rawExclusion}${noIndex}${body}\\.md$`, headers: { Link: link }, methods: METHODS, continue: true })
    } else if (route.path !== '/' && !route.path.endsWith('/index') && isRaw(rawDestination(config, route, route.path))) {
      // An index-shaped exact path folds the same way, so its twin gets no entry.
      routes.push({ src: `^${escapeEncoded(route.path)}\\.md$`, headers: { Link: canonicalLink(`${config.siteUrl}${encodeAgentRoute(route.path)}`) }, methods: METHODS, continue: true })
    }
  }
  for (const entry of statics) {
    routes.push({ src: `^${escapeEncoded(entry.raw)}$`, headers: { Link: canonicalLink(entry.href) }, methods: METHODS, continue: true })
  }

  return routes.map(caseSensitive)
}

/**
 * Nitro turns the `/` route rule this module sets into a header route of its
 * own, and the CDN applies it on top of the `^/$` route above, so the homepage
 * answers with the whole link set twice. The preset route is the one that stays:
 * a homepage rewritten to its raw twin never reaches the route rule.
 *
 * Runs on Nitro's table before the preset routes go in, since Nitro 2.14
 * anchors its source to the same `^/$`. Only an exact copy of our own header
 * goes, so a site setting a `Link` of its own on `/` keeps it.
 */
export function dropDuplicateLinkRoutes(routes: (VercelRoute | VercelHandle)[], linkHeader: string): void {
  if (!linkHeader) {
    return
  }
  for (let index = routes.length - 1; index >= 0; index--) {
    const route = routes[index]!
    if ('handle' in route || route.headers?.Link !== linkHeader) {
      continue
    }
    delete route.headers.Link
    // A rule carrying nothing but the duplicate leaves an inert route behind.
    if (!Object.keys(route.headers).length && !route.dest && !route.status) {
      routes.splice(index, 1)
    }
  }
}

/**
 * The function applies the `/` route rule itself, and the CDN adds the `^/$`
 * route on top of its response, so a server-rendered homepage carried the link
 * set twice in one header. The preset route covers every response on `/`, the
 * redirects, the rewrites and the HTML, so the rule loses its copy. Same exact
 * match as `dropDuplicateLinkRoutes`.
 */
export function dropHomepageLinkRule(routeRules: Record<string, object | undefined> | undefined, linkHeader: string): void {
  const rule = routeRules?.['/'] as { headers?: Record<string, string> } | undefined
  if (!linkHeader || !rule?.headers) {
    return
  }
  const headers = Object.fromEntries(Object.entries(rule.headers)
    .filter(([name, value]) => name.toLowerCase() !== 'link' || value !== linkHeader))
  if (Object.keys(headers).length) {
    rule.headers = headers
  } else {
    delete rule.headers
  }
}

/**
 * Patches the Vercel Build Output config after Nitro compiles. We edit
 * `.vercel/output/config.json` (Build Output API v3), not `vercel.json`, which
 * has a different schema. https://vercel.com/docs/build-output-api/configuration
 */
export function setupVercelPreset(nitro: PresetNitro, config: NegotiationConfig, collectCachedRoutes?: (routeRules: PresetNitro['options']['routeRules']) => void) {
  // `nuxt generate` resolves the `vercel-static` preset, whose name contains
  // "vercel" but which emits no function routes to fall through to.
  if (nitro.options.dev || nitro.options.static || !nitro.options.preset.includes('vercel')) {
    return
  }
  // Every source and destination below is written from the domain root.
  if (appBase(nitro.options.baseURL)) {
    useLogger('nuxt-agent-discovery').warn(`The Vercel routes are not emitted under a base path (\`${nitro.options.baseURL}\`), so a prerendered page does not negotiate. Pages rendered by the server still do.`)
    return
  }
  // The runtime labels a cached page's HTML for the routes emitted below.
  config.cdnRoutes = true
  // Nitro 2 hands the runtime its own reference to the rules, Nitro 3 bundles
  // them from the options, so both lose the copy.
  const linkHeader = config.linkHeader ? formatLinkHeader(config.links) : ''
  dropHomepageLinkRule(nitro.options.routeRules, linkHeader)
  dropHomepageLinkRule(nitro.options.runtimeConfig?.nitro?.routeRules, linkHeader)
  nitro.hooks.hook('compiled', async () => {
    // The last read of the rule table before it decides rewrite or 307: an
    // inline `defineRouteRules({ isr })` only lands on it during the Nuxt build,
    // after every module hook has run.
    collectCachedRoutes?.(nitro.options.routeRules)
    const vcJSON = resolve(nitro.options.output.dir, 'config.json')
    const vcConfig = JSON.parse(await readFile(vcJSON, 'utf8')) as { routes: (VercelRoute | VercelHandle)[] }
    dropDuplicateLinkRoutes(vcConfig.routes, config.linkHeader ? formatLinkHeader(config.links) : '')
    vcConfig.routes.unshift(...vercelMarkdownRoutes(config))
    // Nitro emits no `hit` phase of its own, so the pair opens one at the end of
    // the table. A phase is a position in the array, so one already there takes
    // the routes instead of a second marker.
    const twinLinks = vercelTwinLinkRoutes(config)
    if (twinLinks.length) {
      const hit = vcConfig.routes.findIndex(route => 'handle' in route && route.handle === 'hit')
      if (hit === -1) {
        vcConfig.routes.push({ handle: 'hit' }, ...twinLinks)
      } else {
        vcConfig.routes.splice(hit + 1, 0, ...twinLinks)
      }
    }
    await writeFile(vcJSON, JSON.stringify(vcConfig, null, 2), 'utf8')
  })
}
