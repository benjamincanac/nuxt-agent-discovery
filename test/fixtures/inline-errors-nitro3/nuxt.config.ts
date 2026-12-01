import { fileURLToPath } from 'node:url'

// The same app on Nitro 3: Nuxt 4.7 picks it when the project declares `nitro`,
// which the `package.json` next to this file does.
export default defineNuxtConfig({
  extends: ['../inline-errors'],
  agentDiscovery: {
    // `~~` is this app's root, and the source lives in the layer.
    source: fileURLToPath(new URL('../inline-errors/server/agent-source', import.meta.url))
  }
})
