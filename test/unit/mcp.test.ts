import { describe, expect, it, vi } from 'vitest'
import type { AgentWebRequestEvent } from '../../src/runtime/shared/types'
import { setRuntimeConfig } from './nitro.stub'

const mockServers = vi.hoisted(() => ({
  mcp: {
    definitions: [
      { kind: 'tool' as const, name: 'search', description: 'Search docs.' },
      { kind: 'tool' as const, name: 'purge', description: 'Purge cache.', group: 'admin' },
      { kind: 'tool' as const, name: 'drop', description: 'Drop tenant.', group: 'admin/tenants' },
      { kind: 'tool' as const, name: 'admin-guide', description: 'Read admin docs.', group: 'admin-docs' },
      { kind: 'tool' as const, name: 'delete-page', description: 'Delete a page.', scopes: ['docs:write'] },
      { kind: 'resource' as const, name: 'index', uri: 'docs://index', description: 'Docs index.' },
      { kind: 'resource' as const, name: 'secret', uri: 'docs://secret', group: 'internal' },
      { kind: 'resource' as const, name: 'drafts', uri: 'docs://drafts', scopes: ['docs:read'] },
      { kind: 'prompt' as const, name: 'explain', description: 'Explain a topic.' },
      { kind: 'prompt' as const, name: 'triage', description: 'Triage reports.', scopes: ['reports:read'] },
      { kind: 'event' as const, name: 'doc.updated', description: 'Document updated.' }
    ]
  },
  mcpDocs: {
    definitions: [
      { kind: 'tool' as const, name: 'lookup', description: 'Lookup page.' }
    ]
  }
}))

vi.mock('@nuxtjs/mcp-toolkit/servers', () => mockServers)

const v1 = await import('../../src/runtime/server/mcp/definitions-v1')
const { mcpEndpointRoute } = await import('../../src/runtime/shared/paths')

vi.mock('#agent-discovery/mcp', () => ({
  listMcpDefinitions: v1.listMcpDefinitions
}))

const { mcpServerCard } = await import('../../src/runtime/server/utils/mcp-server-card')

function fakeEvent(url = 'https://example.com/.well-known/mcp/server-card.json'): AgentWebRequestEvent {
  return { req: new Request(url), url: new URL(url), res: { headers: new Headers() }, context: {} }
}

describe('mcpServerExportName', () => {
  it('matches `nitro-mcp-toolkit` route-to-export naming', () => {
    expect(v1.mcpServerExportName('/mcp')).toBe('mcp')
    expect(v1.mcpServerExportName('/mcp/')).toBe('mcp')
    expect(v1.mcpServerExportName('mcp')).toBe('mcp')
    expect(v1.mcpServerExportName('/mcp/admin')).toBe('mcpAdmin')
    expect(v1.mcpServerExportName('/api/v2/mcp')).toBe('apiV2Mcp')
    expect(v1.mcpServerExportName('https://example.com/mcp/docs?v=1#top')).toBe('mcpDocs')
    expect(v1.mcpServerExportName('/123')).toBe('_123')
    expect(v1.mcpServerExportName('/')).toBe('root')
  })
})

describe('listMcpDefinitions (1.x adapter)', () => {
  it('partitions tools, resources and prompts for the matching endpoint and skips events and scoped definitions', async () => {
    const result = await v1.listMcpDefinitions({ endpoint: '/mcp' })

    expect(result).toEqual({
      tools: [
        { name: 'search', description: 'Search docs.' },
        { name: 'purge', description: 'Purge cache.', group: 'admin' },
        { name: 'drop', description: 'Drop tenant.', group: 'admin/tenants' },
        { name: 'admin-guide', description: 'Read admin docs.', group: 'admin-docs' }
      ],
      resources: [
        { name: 'index', uri: 'docs://index', description: 'Docs index.' },
        { name: 'secret', uri: 'docs://secret', group: 'internal' }
      ],
      prompts: [
        { name: 'explain', description: 'Explain a topic.' }
      ]
    })
  })

  it('selects a named secondary server by endpoint', async () => {
    const result = await v1.listMcpDefinitions({ endpoint: '/mcp/docs' })

    expect(result).toEqual({
      tools: [{ name: 'lookup', description: 'Lookup page.' }],
      resources: [],
      prompts: []
    })
  })

  it('returns null when no mounted server matches the endpoint', async () => {
    expect(await v1.listMcpDefinitions({ endpoint: '/external-mcp' })).toBeNull()
  })

  it('rejects an absolute endpoint on another origin while matching a same-origin absolute endpoint', async () => {
    expect(await v1.listMcpDefinitions({ endpoint: 'https://other.example/mcp', siteUrl: 'https://example.com' })).toBeNull()
    expect(await v1.listMcpDefinitions({ endpoint: 'https://other.example/mcp' })).toBeNull()
    expect(await v1.listMcpDefinitions({ endpoint: 'https://example.com/mcp/docs', siteUrl: 'https://example.com' })).toEqual({
      tools: [{ name: 'lookup', description: 'Lookup page.' }],
      resources: [],
      prompts: []
    })
  })
})

describe('mcpEndpointRoute', () => {
  it('reads a root-relative endpoint as a route', () => {
    expect(mcpEndpointRoute('/mcp/')).toBe('/mcp')
    expect(mcpEndpointRoute('/mcp/docs?v=1#top')).toBe('/mcp/docs')
    expect(mcpEndpointRoute('//other.example/mcp')).toBeUndefined()
  })

  it('reads a same-origin absolute endpoint below the `siteUrl` path', () => {
    expect(mcpEndpointRoute('https://example.com/mcp', 'https://example.com')).toBe('/mcp')
    expect(mcpEndpointRoute('https://example.com/project/mcp', 'https://example.com/project')).toBe('/mcp')
    expect(mcpEndpointRoute('https://example.com/mcp', 'https://example.com/project')).toBeUndefined()
    expect(mcpEndpointRoute('https://other.example/mcp', 'https://example.com')).toBeUndefined()
    expect(mcpEndpointRoute('https://example.com/mcp')).toBeUndefined()
  })
})

describe('listMcpDefinitions route checks (1.x adapter)', () => {
  it('only reads a server the toolkit mounts on that route', async () => {
    // `/mcp-docs` and `/mcp/docs` share the `mcpDocs` export name.
    expect(await v1.listMcpDefinitions({ endpoint: '/mcp-docs', routes: ['/mcp', '/mcp/docs'] })).toBeNull()
    expect(await v1.listMcpDefinitions({ endpoint: '/mcp/docs', routes: ['/mcp', '/mcp/docs'] })).toEqual({
      tools: [{ name: 'lookup', description: 'Lookup page.' }],
      resources: [],
      prompts: []
    })
  })

  it('drops the `app.baseURL` from a same-origin absolute endpoint', async () => {
    const result = await v1.listMcpDefinitions({ endpoint: 'https://example.com/project/mcp/docs', siteUrl: 'https://example.com/project', routes: ['/mcp/docs'] })

    expect(result?.tools).toEqual([{ name: 'lookup', description: 'Lookup page.' }])
  })
})

describe('mcpServerCard with 1.x adapter', () => {
  it('leaves capabilities unset when the card points to an external origin even if the path matches locally', async () => {
    setRuntimeConfig({
      agentDiscovery: { siteUrl: 'https://example.com' },
      agentDiscoveryMcp: {
        endpoint: 'https://other.example/mcp',
        name: 'External'
      }
    })

    const { body } = await mcpServerCard(fakeEvent())

    expect(body.endpoints).toEqual([{ type: 'streamable-http', url: 'https://other.example/mcp' }])
    expect(body).not.toHaveProperty('capabilities')
    expect(body).not.toHaveProperty('tools')
  })
  it('publishes definitions and hides excluded groups including nested subdirectories', async () => {
    setRuntimeConfig({
      agentDiscovery: { siteUrl: 'https://example.com' },
      agentDiscoveryMcp: {
        endpoint: '/mcp',
        name: 'Example',
        excludeGroups: ['internal']
      }
    })

    const { body } = await mcpServerCard(fakeEvent())

    expect(body.capabilities).toHaveProperty('tools')
    expect(body.tools).toEqual([
      { name: 'search', description: 'Search docs.' },
      { name: 'admin-guide', description: 'Read admin docs.' }
    ])
    expect(body.resources).toEqual([
      { name: 'index', uri: 'docs://index', description: 'Docs index.' }
    ])
    expect(body.prompts).toEqual([
      { name: 'explain', description: 'Explain a topic.' }
    ])
  })

  it('leaves capabilities and lists unset when the endpoint is not served by the toolkit', async () => {
    setRuntimeConfig({
      agentDiscovery: { siteUrl: 'https://example.com' },
      agentDiscoveryMcp: {
        endpoint: '/external-mcp',
        name: 'External'
      }
    })

    const { body } = await mcpServerCard(fakeEvent())

    expect(body).not.toHaveProperty('capabilities')
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('resources')
    expect(body).not.toHaveProperty('prompts')
  })
})
