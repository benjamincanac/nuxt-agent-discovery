import * as servers from '@nuxtjs/mcp-toolkit/servers'
import { mcpEndpointRoute } from '../../shared/paths'

export interface McpDefinitionEntry {
  name: string
  description?: string
  uri?: string
  group?: string
}

export interface McpDefinitionsList {
  tools: McpDefinitionEntry[]
  resources: McpDefinitionEntry[]
  prompts: McpDefinitionEntry[]
}

export interface McpV1DefinitionSummary {
  kind: 'tool' | 'resource' | 'prompt' | 'event'
  name: string
  description?: string
  uri?: string
  group?: string
  scopes?: string[]
}

interface McpServerLike {
  definitions?: readonly McpV1DefinitionSummary[]
}

/**
 * Matches `nitro-mcp-toolkit`'s `exportName(slugify(route))` mapping so the
 * server card reads the definitions of the server mounted on `endpoint`.
 */
export function mcpServerExportName(endpoint: string): string {
  const raw = URL.canParse(endpoint) ? new URL(endpoint).pathname : endpoint.split(/[?#]/, 1)[0] || ''
  const trimmed = raw.trim().replace(/\/+$/, '')
  const route = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const slug = route.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'root'
  const camel = slug.replace(/-([a-z0-9])/gi, (_, character: string) => character.toUpperCase())
  return /^[a-z_$]/i.test(camel) ? camel : `_${camel}`
}

/**
 * Partitions a `@nuxtjs/mcp-toolkit` 1.x server's flat `definitions` catalog
 * into the `{ tools, resources, prompts }` shape `mcpServerCard()` reads.
 * Definitions that require OAuth scopes stay off the public card, since the
 * static catalog cannot apply the per-caller `enabled(event)` filter 0.x had.
 */
export function groupMcpDefinitions(definitions: readonly McpV1DefinitionSummary[]): McpDefinitionsList {
  const tools: McpDefinitionEntry[] = []
  const resources: McpDefinitionEntry[] = []
  const prompts: McpDefinitionEntry[] = []

  for (const definition of definitions) {
    if (definition.scopes?.length) {
      continue
    }
    const entry: McpDefinitionEntry = {
      name: definition.name,
      ...(definition.description !== undefined ? { description: definition.description } : {}),
      ...(definition.group !== undefined ? { group: definition.group } : {})
    }
    if (definition.kind === 'tool') {
      tools.push(entry)
    } else if (definition.kind === 'resource') {
      resources.push(definition.uri !== undefined ? { ...entry, uri: definition.uri } : entry)
    } else if (definition.kind === 'prompt') {
      prompts.push(entry)
    }
  }

  return { tools, resources, prompts }
}

/**
 * `@nuxtjs/mcp-toolkit` 1.x adapter behind `#agent-discovery/mcp`.
 * Reads the mounted server's `definitions` off `@nuxtjs/mcp-toolkit/servers`,
 * since 1.x removed `listMcpDefinitions` from `@nuxtjs/mcp-toolkit/server`.
 */
export async function listMcpDefinitions(options?: { endpoint?: string, siteUrl?: string, routes?: string[] }): Promise<McpDefinitionsList | null> {
  const route = mcpEndpointRoute(options?.endpoint || '/mcp', options?.siteUrl)
  // Export names are lossy, `/mcp-docs` and `/mcp/docs` both map to `mcpDocs`,
  // so the route has to be one the toolkit actually mounts.
  if (!route || (options?.routes && !options.routes.includes(route))) {
    return null
  }
  const name = mcpServerExportName(route)
  if (!Object.hasOwn(servers, name)) {
    return null
  }
  const handler = (servers as Record<string, McpServerLike | undefined>)[name]
  if (!handler || !Array.isArray(handler.definitions)) {
    return null
  }
  return groupMcpDefinitions(handler.definitions)
}
