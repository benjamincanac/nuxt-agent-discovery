import { fileURLToPath } from 'node:url'
import { setup } from '@nuxt/test-utils/e2e'
import { describeInlineErrors } from './inline-errors'

await setup({
  rootDir: fileURLToPath(new URL('../fixtures/inline-errors-nitro3', import.meta.url)),
  build: true,
  server: true,
  setupTimeout: 300000
})

describeInlineErrors(3)
