import { defineEventHandler, setResponseHeaders } from 'h3'
import { sitemapMarkdown } from '../utils/sitemap-markdown'
import { answerDocumentMethod } from '../utils/server.legacy'

/** Markdown index of every page, on Nitro 2. The document is built in `sitemapMarkdown()`. */
export default defineEventHandler(async (event) => {
  const answer = answerDocumentMethod(event)
  if (answer) {
    return answer
  }
  const { body, headers } = await sitemapMarkdown(event)
  setResponseHeaders(event, headers)
  return body
})
