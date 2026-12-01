/** The methods a document route answers, as its `Allow` header lists them. */
export const DOCUMENT_ALLOW = 'GET, HEAD, OPTIONS'

/**
 * Whether a document route serves its document for the method. Nitro registers
 * a route without a method for every one, so the route answers the others
 * itself. A missing method reads as GET, as `notAcceptable` reads it.
 */
export function isDocumentMethod(method?: string): boolean {
  const upper = (method || 'GET').toUpperCase()
  return upper === 'GET' || upper === 'HEAD'
}

/**
 * The answer to `OPTIONS` on a document route, an empty 204 naming the
 * methods, and nothing for any other method. A CORS preflight reaches the
 * handler when a route rule only sets the headers, as `cors` does on Nitro 2,
 * and a browser reads a 405 as a failed one.
 */
export function documentOptions(method?: string): Response | undefined {
  if (method?.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { Allow: DOCUMENT_ALLOW } })
  }
}
