import { defineEventHandler, setResponseHeaders } from 'h3'
import { apiCatalog } from '../utils/api-catalog'
import { answerDocumentMethod } from '../utils/server.legacy'

/** RFC 9727 api-catalog, on Nitro 2. The document is built in `apiCatalog()`. */
export default defineEventHandler((event) => {
  const answer = answerDocumentMethod(event)
  if (answer) {
    return answer
  }
  const { body, headers } = apiCatalog(event)
  setResponseHeaders(event, headers)
  return body
})
