import { defineEventHandler, setResponseHeaders } from 'h3'
import { skillsIndex } from '../utils/skills'
import { answerDocumentMethod } from '../utils/server.legacy'

/** The Agent Skills catalog, on Nitro 2. */
export default defineEventHandler((event) => {
  const answer = answerDocumentMethod(event)
  if (answer) {
    return answer
  }
  const { body, headers } = skillsIndex(event)
  setResponseHeaders(event, headers)
  return body
})
