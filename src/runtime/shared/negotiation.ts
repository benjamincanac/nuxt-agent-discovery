/** Negotiation core. Dependency-free: shared by build time, presets and runtime. */

import type { AgentRoute, DiscoveryLink, NegotiationConfig } from './types'

/** Request headers the markdown representation depends on. */
export const MARKDOWN_VARY = 'Accept, User-Agent'

/* --------------------------------- paths --------------------------------- */

/** Drops the query string and any trailing slash, keeping the root as `/`. */
export function normalizePathname(path: string): string {
  const pathname = (path || '/').split('?')[0]!.split('#')[0]!
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1)
  }
  return pathname || '/'
}

/**
 * A raw route slug as the content backends spell it: decoded, without a
 * trailing slash, and with `/index` folded into the directory it indexes.
 * Backends store decoded paths, so `/docs/caf%C3%A9` would have no twin.
 */
export function normalizeAgentRoute(route: string): string {
  let path = route
  try {
    path = decodeURIComponent(path)
  } catch {
    // Malformed escape: leave it as it came rather than turn a 404 into a 500.
  }
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1)
  }
  if (path.endsWith('/index')) {
    path = path.slice(0, -6) || '/'
  }
  return path === '/index' || path === '' ? '/' : path
}

/**
 * The inverse, for URLs this module emits. `encodeURI` leaves `#` and `?` in
 * place, where either one cuts a `Link` or `Location` header short. Not
 * `encodeURIComponent`: it escapes sub-delims the page's canonical keeps.
 */
export function encodeAgentRoute(path: string): string {
  return encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F')
}

/** Whether the last path segment is dotted: an asset, not a page. */
export function hasFileExtension(pathname: string): boolean {
  const segment = pathname.slice(pathname.lastIndexOf('/') + 1)
  return segment.includes('.')
}

/**
 * The same test on a request path, read before the trailing slash is dropped:
 * `/docs/3.x/` names a directory, which no asset is, as the CDN reads it too.
 * `/docs/x.md/` stays a twin URL.
 */
function isAssetPath(path: string): boolean {
  const pathname = (path || '/').split('?')[0]!.split('#')[0]!
  return pathname.endsWith('/') ? pathname.endsWith('.md/') : hasFileExtension(pathname)
}

/**
 * Whether an excluded prefix covers a pathname. A prefix ending in `/` names a
 * whole segment, so `/api/` covers `/api` and `/api/x` but not `/apis`. Any
 * other prefix is a plain string prefix, so `/_` covers `/_nuxt`.
 */
function excludedBy(prefix: string, pathname: string): boolean {
  return pathname.startsWith(prefix) || (prefix.length > 1 && prefix.endsWith('/') && pathname === prefix.slice(0, -1))
}

export function isExcluded(pathname: string, config: Pick<NegotiationConfig, 'excludePrefixes'>): boolean {
  return config.excludePrefixes.some(prefix => excludedBy(prefix, pathname))
}

/** The same for a path off the wire. Prefixes are spelled decoded like the patterns, so the path is too. */
function isRequestExcluded(pathname: string, config: Pick<NegotiationConfig, 'excludePrefixes'>): boolean {
  return isExcluded(decodeRequestPath(pathname), config)
}

/** The framework's own paths under `/_`, which Nuxt, Nitro and Vercel answer with JSON. */
const FRAMEWORK_PREFIXES = ['/_nuxt/', '/__nuxt', '/_nitro/', '/_vercel/']

/**
 * Whether an excluded path keeps the error it would get without the module.
 * `/_` keeps every framework path out of negotiation, but an unknown URL under
 * it, like an old `/_page` or a scanner's `/__probe`, is a page the site doesn't
 * have. So under `/_` only the framework's own paths keep their JSON errors.
 */
function keepsDefaultError(pathname: string, config: Pick<NegotiationConfig, 'excludePrefixes'>): boolean {
  return config.excludePrefixes.some(prefix => prefix === '/_'
    ? FRAMEWORK_PREFIXES.some(framework => excludedBy(framework, pathname))
    : excludedBy(prefix, pathname))
}

/* -------------------------------- patterns ------------------------------- */

const REGEX_SPECIALS = /[.+?^${}()|[\]\\]/

/**
 * Compiles a route pattern to a regex source with one capture group per
 * wildcard: `*` matches one segment, `**` one or more. A trailing slash is
 * matched but never captured, because the CDN tests this against the raw
 * request path and a captured slash rewrites `/docs/x/` to `/raw/docs/x/.md`.
 *
 * `capture: false` emits the same source with non-capturing groups, for the
 * lookaheads the Vercel preset embeds in another pattern's `src`, where a
 * capture of its own would shift the `$1` references in the destination.
 */
export function compilePattern(pattern: string, options: { capture?: boolean } = {}): { source: string, captures: number } {
  const open = options.capture === false ? '(?:' : '('
  let source = ''
  let captures = 0
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += `${open}.+?)`
        i++
      } else {
        source += `${open}[^/]+)`
      }
      // Counted only when it is really there, so the number always describes
      // the source that came back with it.
      if (options.capture !== false) {
        captures++
      }
    } else {
      source += REGEX_SPECIALS.test(char) ? `\\${char}` : char
    }
  }
  return { source: `^${source}/?$`, captures }
}

const patternCache = new Map<string, RegExp>()

function patternRegExp(pattern: string): RegExp {
  let regexp = patternCache.get(pattern)
  if (!regexp) {
    regexp = new RegExp(compilePattern(pattern).source)
    patternCache.set(pattern, regexp)
  }
  return regexp
}

/** First route whose pattern matches a decoded pathname, in declaration order. */
export function matchRoute(routes: AgentRoute[], pathname: string): AgentRoute | undefined {
  return routes.find(route => patternRegExp(route.path).test(pathname))
}

/**
 * A pathname off the wire, decoded once the way Nitro's router reads it: every
 * escape but `%2F`, so an encoded `/` stays data and `%3F` is a `?` in a slug.
 * Pass it the pathname alone, the query already cut off.
 */
export function decodeRequestPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname.replace(/%2F/gi, '%252F'))
  } catch {
    // Malformed escape: read it as it came.
    return pathname
  }
}

/** The same for a path off the wire. Patterns are spelled decoded, so the path is too. */
function matchRequestRoute(routes: AgentRoute[], pathname: string): AgentRoute | undefined {
  return matchRoute(routes, decodeRequestPath(pathname))
}

/**
 * Whether `/index.md` stands for `/`: the root's twin URL, as `/.md` is none
 * anyone writes. Only when no pattern covers `/index` already, which keeps the
 * wildcard sites on the twin that pattern names. Not when the site serves the
 * root's markdown at `/index.md` itself either: the request is already there,
 * and reading it as a twin would send it back to itself.
 */
export function rootIndexTwin(routes: AgentRoute[]): boolean {
  if (matchRoute(routes, '/index')) {
    return false
  }
  const root = matchRoute(routes, '/')
  return !!root && (!root.raw || normalizePathname(root.raw) !== '/index.md')
}

/**
 * The page an explicit `.md` URL is the twin of, with the route covering it,
 * or `undefined` when none does.
 */
export function twinPage(config: Pick<NegotiationConfig, 'routes'>, pathname: string): { page: string, route: AgentRoute } | undefined {
  // `/docs/x/.md` is the `/docs/x` twin, as the CDN never captures the slash.
  const base = normalizePathname(pathname.slice(0, -3))
  if (base.length <= 1) {
    return undefined
  }
  const page = base === '/index' && rootIndexTwin(config.routes) ? '/' : base
  const route = matchRequestRoute(config.routes, page)
  return route ? { page, route } : undefined
}

/** Everything before the first wildcard: `/docs/**` → `/docs/`, `/` → `/`. */
export function staticPrefix(pattern: string): string {
  return pattern.split('*')[0]!
}

/**
 * The static prefix cut back to a segment boundary, so a wildcard inside a
 * segment is compared from its parent: `/docs/v*` from `/docs/`.
 */
function segmentPrefix(pattern: string): string {
  const prefix = staticPrefix(pattern)
  return prefix === pattern || prefix.endsWith('/') ? prefix : prefix.slice(0, prefix.lastIndexOf('/') + 1)
}

function trimSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value
}

/** `path` is `prefix` or under it on a segment boundary: `/toolsx` is not. */
function isUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix === '/' ? '/' : `${prefix}/`)
}

/**
 * Whether two patterns can match the same path. Errs towards `true`, since a
 * false negative lets two representations share one route rule cache entry.
 */
export function patternsOverlap(a: string, b: string): boolean {
  const left = trimSlash(segmentPrefix(a))
  const right = trimSlash(segmentPrefix(b))
  if (!isUnder(left, right) && !isUnder(right, left)) {
    return false
  }
  if (!a.includes('*')) {
    return patternRegExp(b).test(a) || isUnder(a, right)
  }
  if (!b.includes('*')) {
    return patternRegExp(a).test(b) || isUnder(b, left)
  }
  return true
}

/**
 * Whether a `routeRules` key covers a path, read the way radix3 reads it: `**`
 * is zero or more segments, so `/docs/**` applies to `/docs` itself. The page
 * patterns compile `**` to one or more, which a cache rule does not mean.
 */
export function ruleMatchesPath(rule: string, pathname: string): boolean {
  if (rule.endsWith('**')) {
    return isUnder(pathname, trimSlash(staticPrefix(rule)))
  }
  return patternRegExp(rule).test(pathname)
}

/**
 * Whether a cached rule covers every path a pattern matches, the only case
 * where the pattern may be demoted from a rewrite to a 307. Errs towards
 * `false`: a pattern wrongly covered turns its pages into redirects.
 */
export function ruleCoversPattern(rule: string, pattern: string): boolean {
  if (rule === pattern) {
    return true
  }
  if (rule.endsWith('**')) {
    return isUnder(trimSlash(staticPrefix(pattern)), trimSlash(staticPrefix(rule)))
  }
  return !pattern.includes('*') && ruleMatchesPath(rule, pattern)
}

/**
 * `Vary` for the HTML half of a negotiated page. Behind CDN routes a cached
 * page is redirected to its twin before the cache is read, so its HTML only
 * reaches clients that get HTML. Vercel keys a function response on every
 * header `Vary` names, the one set here and not the one its routes add, so
 * `User-Agent` there stores a copy of the page per browser version. `Accept`
 * is part of that key already. Everywhere else this server answers both
 * halves from one URL and a cache in front of it needs both headers.
 */
export function pageVary(config: Pick<NegotiationConfig, 'cachedRoutes' | 'cdnRoutes'>, path: string): string {
  const pathname = normalizePathname(path)
  // `ruleMatchesPath` reads a rule with a wildcard before its `**` by its
  // static prefix, which errs towards cached. Here that is the unsafe side, so
  // such a rule is matched whole. Its section root stays out: the preset has
  // no redirect for a root holding a wildcard, so that page still reaches the
  // function for both halves.
  const cached = (rule: string) => rule.endsWith('**') && rule.slice(0, -2).includes('*')
    ? patternRegExp(rule).test(pathname)
    : ruleMatchesPath(rule, pathname)
  return config.cdnRoutes && config.cachedRoutes.some(cached) ? 'Accept' : MARKDOWN_VARY
}

/** The raw markdown destination for a page. `raw` is only honoured on exact patterns. */
export function rawDestination(config: NegotiationConfig, route: AgentRoute, pathname: string): string {
  if (route.raw && !route.path.includes('*')) {
    return route.raw
  }
  const base = pathname === '/' ? '/index' : pathname
  return `${config.rawPrefix}${base}.md`
}

/* --------------------------------- Accept -------------------------------- */

interface AcceptEntry {
  type: string
  q: number
}

/** Minimal `Accept` parser: media ranges with q-values, malformed q → 1. */
export function parseAccept(accept?: string | null): AcceptEntry[] {
  if (!accept) {
    return []
  }
  const entries: AcceptEntry[] = []
  for (const part of accept.split(',')) {
    const [range, ...params] = part.trim().split(';')
    const type = range?.trim().toLowerCase()
    if (!type) {
      continue
    }
    let q = 1
    for (const param of params) {
      const [key, value] = param.split('=')
      if (key?.trim().toLowerCase() === 'q') {
        const parsed = Number.parseFloat(value?.trim() || '')
        if (!Number.isNaN(parsed)) {
          q = Math.min(Math.max(parsed, 0), 1)
        }
      }
    }
    entries.push({ type, q })
  }
  return entries
}

/** Quality of an exact media type entry, ignoring wildcards. 0 when absent. */
function explicitQuality(entries: AcceptEntry[], target: string): number {
  let q = 0
  for (const entry of entries) {
    if (entry.type === target) {
      q = Math.max(q, entry.q)
    }
  }
  return q
}

/** Quality of a media type per RFC 9110 precedence: exact, then partial, then full wildcard. */
export function acceptQuality(entries: AcceptEntry[], target: string): number {
  const type = target.split('/')[0]
  let specificity = 0
  let q = 0
  for (const entry of entries) {
    const entrySpecificity = entry.type === target ? 3 : entry.type === `${type}/*` ? 2 : entry.type === '*/*' ? 1 : 0
    if (!entrySpecificity) {
      continue
    }
    if (entrySpecificity > specificity) {
      specificity = entrySpecificity
      q = entry.q
    } else if (entrySpecificity === specificity) {
      q = Math.max(q, entry.q)
    }
  }
  return q
}

/**
 * Whether the client explicitly asked for markdown: a literal `text/markdown`
 * entry with a non-zero q-value that html does not outrank. A wildcard alone
 * never counts, so browsers and `fetch()` keep HTML. The exception is a client
 * that refused html outright, where markdown is the only answer left.
 */
export function acceptsMarkdown(accept?: string | null): boolean {
  const entries = parseAccept(accept)
  const html = acceptQuality(entries, 'text/html')
  const markdown = explicitQuality(entries, 'text/markdown')
  if (markdown) {
    return markdown >= html
  }
  return html === 0 && acceptQuality(entries, 'text/markdown') > 0
}

/**
 * Case-insensitive, so it agrees with the CDN `has` matchers. Lowered per call
 * because Nitro clones the runtime config per request, so a cache keyed on the
 * list's identity could never hit across requests.
 */
export function isAgentUserAgent(config: NegotiationConfig, userAgent?: string | null): boolean {
  if (!userAgent) {
    return false
  }
  const haystack = userAgent.toLowerCase()
  return config.userAgents.some(agent => haystack.includes(agent.toLowerCase()))
}

/* ------------------------------- negotiation ------------------------------ */

/**
 * The raw markdown destination a request should be served from, or `undefined`
 * when it is not asking for markdown. Mirrors the deploy-preset rewrites.
 */
export function negotiatedRawPath(config: NegotiationConfig, path: string, options: { accept?: string | null, userAgent?: string | null } = {}): string | undefined {
  const pathname = normalizePathname(path)

  if (isRawPath(config, pathname)) {
    return undefined
  }

  if (isRequestExcluded(pathname, config)) {
    return undefined
  }

  // An explicit `.md` twin is a markdown request whatever the headers say. Not
  // routed through `negotiableRoute`, which would read the suffix as an asset.
  if (pathname.endsWith('.md')) {
    const twin = twinPage(config, pathname)
    return twin ? rawDestination(config, twin.route, twin.page) : undefined
  }

  if (!acceptsMarkdown(options.accept) && !isAgentUserAgent(config, options.userAgent)) {
    return undefined
  }

  const route = negotiableRoute(config, path)
  return route ? rawDestination(config, route, pathname) : undefined
}

/**
 * The twin a page hands Nitro's prerender crawler while it renders, or
 * `undefined` for a single-representation URL and for a twin the site serves
 * itself. Emitted from the page's own HTML response: Nitro drops
 * `x-nitro-prerender` on a `text/plain` one, and `/` is not always prerendered.
 */
export function prerenderTwin(config: NegotiationConfig, path: string): string | undefined {
  const pathname = normalizePathname(path)
  const route = negotiableRoute(config, path)
  if (!route) {
    return undefined
  }
  const raw = rawDestination(config, route, pathname)
  return siteServesRaw(config, raw) ? undefined : raw
}

/**
 * Whether the site answers a raw twin with a handler of its own, so nothing
 * may prerender it. Matched on handler patterns, since a page under a wildcard
 * route has no build-time list of twins.
 */
export function siteServesRaw(config: Pick<NegotiationConfig, 'ownRawRoutes'>, raw: string): boolean {
  return config.ownRawRoutes?.some(pattern => handlerRouteMatches(pattern, raw)) ?? false
}

/** Whether a handler route covers a path: `:name` and `*` match one segment, `**` the rest. */
export function handlerRouteMatches(pattern: string, path: string): boolean {
  if (!/[:*]/.test(pattern)) {
    return pattern === path
  }
  const patternSegments = pattern.split('/').filter(Boolean)
  const pathSegments = path.split('/').filter(Boolean)
  for (const [index, segment] of patternSegments.entries()) {
    if (segment.startsWith('**')) {
      return true
    }
    if (index >= pathSegments.length) {
      return false
    }
    if (segment !== '*' && !segment.startsWith(':') && segment !== pathSegments[index]) {
      return false
    }
  }
  return patternSegments.length === pathSegments.length
}

/**
 * The route a path negotiates through, whatever the client asked for.
 * `undefined` when the URL has a single representation.
 */
function negotiableRoute(config: NegotiationConfig, path: string): AgentRoute | undefined {
  const pathname = normalizePathname(path)
  if (isRawPath(config, pathname)) {
    return undefined
  }
  if (isRequestExcluded(pathname, config)) {
    return undefined
  }
  if (isAssetPath(path)) {
    return undefined
  }
  return matchRequestRoute(config.routes, pathname)
}

/** Whether a normalized pathname is the raw prefix itself or sits under it. */
export function isRawPath(config: Pick<NegotiationConfig, 'rawPrefix'>, pathname: string): boolean {
  return isUnder(pathname, config.rawPrefix)
}

/**
 * Whether a URL has both an HTML and a markdown representation. This is what
 * `Vary` is set from, derived here because a `routeRules` key cannot express
 * the negative pattern that keeps the API surface and the assets out.
 */
export function isNegotiablePath(config: NegotiationConfig, path: string): boolean {
  return Boolean(negotiableRoute(config, path))
}

/** The media types a negotiated page has, in the order the 406 body lists them. */
export const REPRESENTATIONS = ['text/html', 'text/markdown']

/**
 * A media range as RFC 9110 spells one. `text/` and `/html` are a mangled
 * header, not a range: an unacceptable range is a 406, a mangled one ignored.
 */
const MEDIA_RANGE = /^[a-z0-9!#$%&'*+.^_|~-]+\/[a-z0-9!#$%&'*+.^_|~-]+$/

/**
 * Whether a negotiated page has to answer 406: the `Accept` rules out both of
 * its representations, as RFC 9110 asks. Off unless a site turns it on, and
 * narrow when it is, because a false positive turns a page that renders into
 * an error. A missing `Accept`, a navigation, a known agent and an unparseable
 * header all keep their page. `text/markdown;q=0` does not, zero is a refusal.
 */
export function notAcceptable(config: NegotiationConfig, options: {
  method?: string
  path: string
  accept?: string | null
  userAgent?: string | null
  secFetchMode?: string | null
}): boolean {
  if (!config.notAcceptable) {
    return false
  }

  const method = (options.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return false
  }

  if (!options.accept?.trim()) {
    return false
  }

  // Only a URL with more than one representation can refuse them all.
  if (!isNegotiablePath(config, options.path)) {
    return false
  }

  if (isAgentUserAgent(config, options.userAgent)) {
    return false
  }

  if (options.secFetchMode && options.secFetchMode.toLowerCase() === 'navigate') {
    return false
  }

  // RFC 9110 says to ignore what cannot be parsed, so `application/xml, text/`
  // is still a refusal of both while `text/` on its own is unreadable.
  const entries = parseAccept(options.accept)
  if (!entries.some(entry => MEDIA_RANGE.test(entry.type))) {
    return false
  }

  return REPRESENTATIONS.every(type => acceptQuality(entries, type) === 0)
}

/**
 * Whether an error response should be rendered as markdown rather than the
 * HTML error page or Nitro's JSON fallback.
 */
export function prefersMarkdownError(config: NegotiationConfig, options: {
  method?: string
  path: string
  accept?: string | null
  userAgent?: string | null
  secFetchMode?: string | null
}): boolean {
  const method = (options.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return false
  }

  const pathname = normalizePathname(options.path)

  if (isRawPath(config, pathname)) {
    return true
  }

  // The API and framework surfaces keep their JSON errors, `.md` or not.
  // Decoded as the exclusion check reads it, so both agree on an encoded path.
  if (keepsDefaultError(decodeRequestPath(pathname), config)) {
    return false
  }

  if (pathname.endsWith('.md')) {
    return true
  }

  if (isAssetPath(options.path)) {
    return false
  }

  if (acceptsMarkdown(options.accept)) {
    return true
  }

  if (isAgentUserAgent(config, options.userAgent)) {
    return true
  }

  const entries = parseAccept(options.accept)
  if (explicitQuality(entries, 'text/html') > 0) {
    return false
  }

  if (explicitQuality(entries, 'application/json') > 0) {
    return false
  }

  // A browser `fetch()` of any mode keeps the HTML or JSON error it expects.
  // Only navigations fall through.
  if (options.secFetchMode && options.secFetchMode.toLowerCase() !== 'navigate') {
    return false
  }

  // curl and any other non-browser client asking for a page gets markdown.
  return true
}

/* ------------------------------ markdown links ---------------------------- */

/** Link destinations in prose: `](/x)` and `]: /x`. */
const MARKDOWN_LINK = /(\]\(|\]:[ \t]*)(\/(?!\/)[^\s)>]*)/g

/**
 * The `</x>` autolink form. The path has to carry a second `/` or a `.`, or
 * `</div>` and `</Callout>` match too and rewriting them destroys the markup.
 */
const MARKDOWN_AUTOLINK = /<(\/(?!\/)[^\s<>]*)>/g

/** A second `/` or a `.` past the leading slash: a path, not a tag name. */
const AUTOLINK_PATH = /[/.]/

/** Runs of backticks and everything between them: an inline code span. */
const INLINE_CODE = /(`+)[\s\S]*?\1/g

const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})/

/**
 * A closing fence carries no info string, so a nested ` ```js ` line is content.
 * The trailing `\r` is a CRLF document split on `\n`.
 */
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/

/**
 * Feed it a document's lines in order; it answers whether the line just fed
 * belongs to a fenced block, the fence lines themselves included.
 */
export function createFenceTracker(): (line: string) => boolean {
  let fence: string | undefined
  return (line) => {
    if (fence) {
      const closing = CLOSE_FENCE.exec(line)?.[1]
      if (closing && closing.startsWith(fence[0]!) && closing.length >= fence.length) {
        fence = undefined
      }
      return true
    }
    const opening = OPEN_FENCE.exec(line)?.[1]
    if (opening) {
      fence = opening
      return true
    }
    return false
  }
}

function absolutizeProse(text: string, siteUrl: string): string {
  return text
    .replace(MARKDOWN_LINK, (_match, prefix: string, path: string) => `${prefix}${siteUrl}${path}`)
    .replace(MARKDOWN_AUTOLINK, (match, path: string) => AUTOLINK_PATH.test(path.slice(1)) ? `<${siteUrl}${path}>` : match)
}

function absolutizeLine(line: string, siteUrl: string): string {
  let result = ''
  let index = 0
  INLINE_CODE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_CODE.exec(line))) {
    result += absolutizeProse(line.slice(index, match.index), siteUrl) + match[0]
    index = match.index + match[0].length
  }
  return result + absolutizeProse(line.slice(index), siteUrl)
}

/**
 * Rewrites site-relative markdown links to absolute ones, since the document
 * is read detached from its site. Fenced blocks and code spans are left alone.
 */
export function absolutizeMarkdownLinks(markdown: string, siteUrl: string): string {
  const base = siteUrl.replace(/\/$/, '')
  const inFence = createFenceTracker()

  return markdown.split('\n').map(line => inFence(line) ? line : absolutizeLine(line, base)).join('\n')
}

/** Prefixes a site-relative href with the site origin, leaving others alone. */
export function absolutizeHref(href: string, siteUrl: string): string {
  return href.startsWith('/') && !href.startsWith('//') ? `${siteUrl}${href}` : href
}

const LINK_PROPS = ['href', 'src', 'to']

/** Rewrites the link props of an object and of every object nested in it. Returns whether any changed. */
function absolutizeLinkProps(value: unknown, base: string): boolean {
  if (Array.isArray(value)) {
    return value.reduce((changed: boolean, item) => absolutizeLinkProps(item, base) || changed, false)
  }
  if (!value || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  let changed = false
  for (const [key, prop] of Object.entries(record)) {
    if (LINK_PROPS.includes(key) && typeof prop === 'string' && prop.startsWith('/') && !prop.startsWith('//')) {
      record[key] = base + prop
      changed = true
    } else if (typeof prop === 'object') {
      changed = absolutizeLinkProps(prop, base) || changed
    }
  }
  return changed
}

/**
 * The same rewrite on the document tree, before it is stringified. Both
 * backends hand back `[tag, props, ...children]` nodes, so one walker serves
 * both. Preferred over the string pass: it sees MDC component props and never
 * touches prose that merely looks like a link.
 */
export function absolutizeTreeLinks(nodes: unknown[], siteUrl: string): void {
  const base = siteUrl.replace(/\/$/, '')

  for (const node of nodes) {
    if (!Array.isArray(node)) {
      continue
    }
    const props = node[1] as Record<string, unknown> | undefined
    if (props && typeof props === 'object') {
      absolutizeLinkProps(props, base)
      // `@nuxt/content` stores an array or object prop as JSON under a
      // `:`-prefixed key, so the links inside it are a string away.
      for (const [key, value] of Object.entries(props)) {
        if (!key.startsWith(':') || typeof value !== 'string' || !/^[[{]/.test(value)) {
          continue
        }
        try {
          const parsed = JSON.parse(value)
          if (absolutizeLinkProps(parsed, base)) {
            props[key] = JSON.stringify(parsed)
          }
        } catch {
          // Not JSON after all, so not a prop this rewrite understands.
        }
      }
    }
    absolutizeTreeLinks(node.slice(2), siteUrl)
  }
}

/**
 * Whether a normalized route is wrapped as the agent homepage: `/`, or one of
 * the locale roots `homepages` carries on an i18n site. The resources block
 * lands on these and nowhere else.
 */
export function isHomepage(config: Pick<NegotiationConfig, 'homepages'>, route: string): boolean {
  return route === '/' || (config.homepages?.includes(route) ?? false)
}

/* ------------------------------- Link header ------------------------------ */

/** RFC 8288 serialization of the discovery links, relative hrefs kept as-is. */
export function formatLinkHeader(links: DiscoveryLink[]): string {
  return links
    .filter(link => link.header !== false)
    .map((link) => {
      let value = `<${link.href}>; rel="${link.rel}"`
      if (link.type) {
        value += `; type="${link.type}"`
      }
      return value
    })
    .join(', ')
}

/* ------------------------------- error body ------------------------------- */

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Page Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  410: 'Gone',
  429: 'Too Many Requests'
}

/**
 * Short markdown body for an error response, pointing agents at the discovery
 * resources they can recover from. Links are absolute: the body travels.
 */
export function errorMarkdown(config: NegotiationConfig, options: { path: string, status?: number, statusMessage?: string, siteUrl: string }): string {
  const status = options.status || 404
  const siteUrl = options.siteUrl.replace(/\/$/, '')
  // The pathname is attacker-chosen and lands in a code span of a document an
  // agent will act on, so drop anything that could close the span and smuggle
  // markdown in. Newlines most of all, since a host may hand the path over decoded.
  const pathname = normalizePathname(options.path).replace(/[`\\\r\n]+/g, '').slice(0, 200)
  // Server errors never surface their message.
  const statusMessage = status < 500
    ? options.statusMessage?.replace(/[\r\n\t`\\]+/g, ' ').trim()
    : undefined
  const title = status === 404
    ? STATUS_TEXT[404]!
    : statusMessage || STATUS_TEXT[status] || (status < 500 ? 'Request Error' : 'Server Error')

  // RFC 9110 asks a 406 body to list the available representations.
  const intro = status === 404
    ? `The page \`${pathname}\` does not exist on ${siteUrl}.`
    : status === 406
      ? `\`${pathname}\` is available as ${REPRESENTATIONS.map(type => `\`${type}\``).join(' and ')}, and the request's \`Accept\` header allows neither.`
      : `The request for \`${pathname}\` failed with status ${status}.`

  const links = config.links
    .filter(link => link.title)
    .map(link => `- [${link.title}](${absolutizeHref(link.href, siteUrl)})`)

  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    `status: ${status}`,
    '---',
    '',
    `# ${status} ${title}`,
    '',
    intro,
    '',
    '## Where to look next',
    '',
    ...links,
    '',
    '## Fetching markdown',
    '',
    'Any documentation page is available as markdown: append `.md` to its URL',
    'or send `Accept: text/markdown`.',
    ''
  ].join('\n')
}
