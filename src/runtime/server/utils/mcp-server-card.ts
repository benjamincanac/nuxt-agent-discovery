import type { H3Event } from 'h3'
import { callServerHook, useServerConfig } from '#agent-discovery/server'
import { listMcpDefinitions } from '#agent-discovery/mcp'
import { getAgentSiteUrl } from './agent-discovery'
import { absolutizeHref } from '../../shared/negotiation'
import { mcpExcludedGroups } from '../../shared/defaults'
import type { AgentRequestEvent } from '../../shared/types'

interface McpServerCardConfig {
  endpoint: string
  name: string
  title?: string
  description?: string
  documentation?: string
  repository?: string
  license?: string
  version?: string
  excludeGroups?: string[]
  /** Routes `@nuxtjs/mcp-toolkit` mounts its servers on, set at build time. */
  toolkitRoutes?: string[]
}

/** What the toolkit's listing API returns per definition, of what we use. */
interface McpDefinition {
  name: string
  description?: string
  uri?: string
  group?: string
}

function isExcludedGroup(group: string, excluded: Set<string>): boolean {
  if (excluded.has(group)) {
    return true
  }
  for (const prefix of excluded) {
    if (group.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

/**
 * MCP server card: the static half from `discovery.mcpServerCard`, the live
 * half from `@nuxtjs/mcp-toolkit` when the site runs it. Without the toolkit
 * the import resolves to a stub and the card is what config declares.
 * `agent-discovery:mcp-server-card` runs last, so a site can correct anything.
 */
export async function mcpServerCard(event: AgentRequestEvent): Promise<{ body: Record<string, unknown>, headers: Record<string, string> }> {
  const card = useServerConfig(event).agentDiscoveryMcp as McpServerCardConfig
  const siteUrl = getAgentSiteUrl(event)

  // No `$schema`: the released MCP spec has no server card, and the draft that
  // would define one is unmerged, so the URL it proposes 404s.
  const serverCard: Record<string, unknown> = {
    serverInfo: {
      name: card.name,
      ...(card.version ? { version: card.version } : {}),
      ...(card.title ? { title: card.title } : {}),
      ...(card.description ? { description: card.description } : {}),
      homepage: siteUrl,
      ...(card.documentation ? { documentation: absolutizeHref(card.documentation, siteUrl) } : {}),
      ...(card.license ? { license: card.license } : {}),
      ...(card.repository ? { repository: card.repository } : {})
    },
    endpoints: [
      {
        type: 'streamable-http',
        url: absolutizeHref(card.endpoint, siteUrl)
      }
    ],
    authentication: {
      required: false
    }
  }

  if (listMcpDefinitions) {
    const definitions = await listMcpDefinitions({ event: event as H3Event, endpoint: card.endpoint, siteUrl, routes: card.toolkitRoutes }) as {
      tools: McpDefinition[]
      resources: McpDefinition[]
      prompts: McpDefinition[]
    } | null
    if (definitions) {
      const { tools, resources, prompts } = definitions
      const excluded = mcpExcludedGroups(card.excludeGroups)
      const isPublic = (definition: McpDefinition) => !definition.group || !isExcludedGroup(definition.group, excluded)

      serverCard.capabilities = {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
        prompts: { listChanged: false },
        logging: {}
      }
      serverCard.tools = tools.filter(isPublic).map(tool => ({ name: tool.name, description: tool.description }))
      serverCard.resources = resources.filter(isPublic).map(resource => ({ name: resource.name, uri: resource.uri, description: resource.description }))
      serverCard.prompts = prompts.filter(isPublic).map(prompt => ({ name: prompt.name, description: prompt.description }))
    }
  }

  await callServerHook('agent-discovery:mcp-server-card', event, serverCard)

  return {
    body: serverCard,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      // Listed per request, so a shared cache would keep advertising a tool the
      // server has since dropped.
      'Cache-Control': 'no-cache'
    }
  }
}
