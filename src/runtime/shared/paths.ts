/** The Agent Skills well-known prefix, shared by every surface that names it. */
export const SKILLS_PREFIX = '/.well-known/skills/'

/** The generated skills index document. */
export const SKILLS_INDEX = `${SKILLS_PREFIX}index.json`

/**
 * `app.baseURL` without its trailing slash, so a path appends straight to it.
 * Empty at the root, and for a relative base, which has no fixed prefix.
 */
export function appBase(baseURL?: string): string {
  return !baseURL || baseURL.startsWith('.') ? '' : baseURL.replace(/\/+$/, '')
}

/**
 * Prefixes a root-relative href with `app.baseURL`, leaving others alone.
 * The registry and the raw prefix are written from the app root, like routes.
 */
export function withAppBase(href: string, baseURL?: string): string {
  const base = appBase(baseURL)
  return base && href.startsWith('/') && !href.startsWith('//') ? `${base}${href}` : href
}

/** A pathname below `app.baseURL` as a route, or unchanged when it is not below it. */
export function withoutAppBase(pathname: string, baseURL?: string): string {
  const base = appBase(baseURL)
  return base && (pathname === base || pathname.startsWith(`${base}/`)) ? pathname.slice(base.length) || '/' : pathname
}

/**
 * The route an MCP endpoint names on this site, the way `@nuxtjs/mcp-toolkit`
 * spells its mounted routes. A root-relative endpoint is already a route. An
 * absolute one counts only on the `siteUrl` origin and below its path, which
 * carries `app.baseURL`. `undefined` for anything else.
 */
export function mcpEndpointRoute(endpoint: string, siteUrl?: string): string | undefined {
  let pathname = endpoint
  if (URL.canParse(endpoint)) {
    if (!siteUrl || !URL.canParse(siteUrl)) {
      return undefined
    }
    const url = new URL(endpoint)
    const site = new URL(siteUrl)
    const sitePath = site.pathname.replace(/\/+$/, '')
    if (url.origin !== site.origin || (sitePath && url.pathname !== sitePath && !url.pathname.startsWith(`${sitePath}/`))) {
      return undefined
    }
    pathname = url.pathname.slice(sitePath.length)
  } else if (endpoint.startsWith('//')) {
    return undefined
  }
  const trimmed = (pathname.split(/[?#]/, 1)[0] || '').trim().replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}
