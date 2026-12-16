/**
 * `@nuxt/content`'s collection manifest, declared but not typed. Only the
 * module's own type-check sees this, since a site resolves the real declaration.
 */
declare module '#content/manifest' {
  const collections: unknown
  export default collections
}

declare module '#agent-discovery/source' {
  const source: import('./shared/types').AgentContentSource | null
  export default source
}

/** The built-in source on `@nuxt/content` v4, generated at build. */
declare module '#nuxt-agent-discovery/content-source' {
  const source: import('./shared/types').AgentContentSource
  export default source
}

/**
 * Pages written at prerender that the host's Nitro serves from disk, as
 * normalized paths below `app.baseURL`. Empty in dev and on CDN presets.
 */
declare module '#agent-discovery-virtual/prerendered' {
  const pages: Set<string>
  export default pages
}

/** `@nuxtjs/mcp-toolkit`'s listing API when the site runs it, `null` otherwise. */
declare module '#agent-discovery/mcp' {
  export const listMcpDefinitions: ((options?: { event?: import('h3').H3Event, endpoint?: string, siteUrl?: string, routes?: string[] }) => Promise<{
    tools: { name: string, description?: string, group?: string }[]
    resources: { name: string, uri?: string, description?: string, group?: string }[]
    prompts: { name: string, description?: string, group?: string }[]
  } | null>) | null
}

/**
 * `@nuxtjs/mcp-toolkit` 1.x's generated server barrel, declared for the
 * module's own type-check when devDependencies pin 0.x. A 1.x site resolves
 * the real declaration from the toolkit.
 */
declare module '@nuxtjs/mcp-toolkit/servers' {
  export const mcp: {
    definitions?: readonly {
      kind: 'tool' | 'resource' | 'prompt' | 'event'
      name: string
      description?: string
      uri?: string
      group?: string
    }[]
  }
}

declare module 'comark/render' {
  export function render(document: { nodes: unknown[] }, options?: Record<string, unknown>): Promise<string>
  export function renderMarkdown(document: { nodes: unknown[], frontmatter?: unknown }, options?: Record<string, unknown>): Promise<string>
}
