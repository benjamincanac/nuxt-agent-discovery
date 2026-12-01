import { defineEventHandler } from 'nuxt/server'
import { mcpServerCard } from '../utils/mcp-server-card'
import { answerDocumentMethod } from '../utils/server'

/** MCP server card, on `nuxt/server`. The card is built in `mcpServerCard()`. */
export default defineEventHandler(async (event) => {
  const answer = answerDocumentMethod(event)
  if (answer) {
    return answer
  }
  const { body, headers } = await mcpServerCard(event)
  for (const [name, value] of Object.entries(headers)) {
    event.res.headers.set(name, value)
  }
  return body
})
