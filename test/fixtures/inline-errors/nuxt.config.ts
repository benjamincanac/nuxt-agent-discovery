export default defineNuxtConfig({
  // Page errors rendered by the Nuxt renderer itself, the default under
  // `compatibilityVersion: 5`, where Nitro's error handlers never run for them.
  modules: ['../../../src/module'],
  devtools: { enabled: false },
  experimental: {
    inlineErrorRendering: true
  },
  compatibilityDate: '2026-01-01',
  agentDiscovery: {
    siteUrl: 'https://inline.example.com',
    siteName: 'Inline',
    source: '~~/server/agent-source'
  }
})
